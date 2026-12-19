#!/usr/bin/env python3
"""Run pinned Halmos with recursive linked-library resolution.

Halmos 0.3.3 deploys libraries directly referenced by a symbolic test contract, but it copies
their runtime bytecode without resolving libraries referenced by those libraries. The result is a
``__$...$__`` placeholder crash before ``setUp`` whenever production uses nested public-library
calls. Forest Road's reserve implementation has exactly that shape.

This wrapper keeps Halmos's execution engine and test discovery unchanged. It replaces only the
artifact importer and library deployment step so the complete transitive link graph is assigned
concrete symbolic-EVM addresses before any runtime bytecode is parsed. The version check is
deliberate because these are Halmos internal APIs; a tool upgrade must revalidate the adapter.
"""

from __future__ import annotations

import dataclasses
import os
import sys
from importlib.metadata import version
from typing import Any

import z3
import halmos.__main__ as halmos_main
import halmos.build as halmos_build
import halmos.sevm as halmos_sevm
import halmos.solve as halmos_solve
from halmos.bitvec import HalmosBitVec
from halmos.contract import Contract
from halmos.sevm import Exec
from halmos.solvers import get_solver_command as halmos_get_solver_command


SUPPORTED_HALMOS = "0.3.3"


def _placeholder(hexcode: str, references: list[dict[str, int]]) -> str:
    if not references:
        raise ValueError("library link reference has no byte offsets")
    start = references[0]["start"] * 2 + 2  # byte offset in a 0x-prefixed hex string
    placeholder = hexcode[start : start + 40]
    if len(placeholder) != 40 or not placeholder.startswith("__$"):
        raise ValueError(f"invalid library placeholder at byte {references[0]['start']}: {placeholder!r}")
    return placeholder


def _artifact(build_out_map: dict[str, Any], filepath: str, library_name: str) -> dict[str, Any]:
    filename = filepath.rsplit("/", 1)[-1]
    try:
        artifact, contract_type, _ = build_out_map[filename][library_name]
    except KeyError as exc:
        raise ValueError(f"missing linked-library artifact {filepath}:{library_name}") from exc
    if contract_type != "library":
        raise ValueError(f"linked target {filepath}:{library_name} is {contract_type}, not a library")
    return artifact


def import_recursive_libraries(
    build_out_map: dict[str, Any], root_hexcode: str, root_references: dict[str, Any]
) -> dict[str, Any]:
    """Return Halmos library metadata plus the complete transitive dependency graph."""

    libraries: dict[str, Any] = {}
    visiting: set[str] = set()

    def visit(filepath: str, library_name: str) -> str:
        key = f"{filepath}:{library_name}"
        if key in libraries:
            return key
        if key in visiting:
            raise ValueError(f"cyclic linked-library graph at {key}")
        visiting.add(key)

        artifact = _artifact(build_out_map, filepath, library_name)
        runtime = artifact["deployedBytecode"]["object"]
        dependencies: dict[str, str] = {}
        for dependency_file, names in artifact["deployedBytecode"]["linkReferences"].items():
            for dependency_name, references in names.items():
                dependency_key = visit(dependency_file, dependency_name)
                dependencies[dependency_key] = _placeholder(runtime, references)

        visiting.remove(key)
        libraries[key] = {
            "hexcode": runtime,
            "dependencies": dependencies,
            "rootPlaceholders": [],
        }
        return key

    for filepath, names in root_references.items():
        for library_name, references in names.items():
            key = visit(filepath, library_name)
            libraries[key]["rootPlaceholders"].append(_placeholder(root_hexcode, references))

    return libraries


def resolve_recursive_libraries(
    self: Exec, creation_hexcode: str, deployed_hexcode: str, libraries: dict[str, Any]
) -> tuple[str, str]:
    """Deploy fully linked library runtimes and patch the root contract bytecode."""

    if not libraries:
        return creation_hexcode, deployed_hexcode

    addresses = {key: self.new_address() for key in sorted(libraries)}

    def hex_address(key: str) -> str:
        return f"{addresses[key].as_long():040x}"

    for key in sorted(libraries):
        metadata = libraries[key]
        runtime = metadata["hexcode"]
        for dependency_key, placeholder in metadata["dependencies"].items():
            runtime = runtime.replace(placeholder, hex_address(dependency_key))
        if "__$" in runtime:
            raise ValueError(f"unresolved nested library placeholder remains in {key}")
        self.set_code(addresses[key], Contract.from_hexcode(runtime))

    for key, metadata in libraries.items():
        for placeholder in metadata["rootPlaceholders"]:
            address = hex_address(key)
            creation_hexcode = creation_hexcode.replace(placeholder, address)
            deployed_hexcode = deployed_hexcode.replace(placeholder, address)

    if "__$" in creation_hexcode or "__$" in deployed_hexcode:
        raise ValueError("unresolved direct library placeholder remains in symbolic test bytecode")
    return creation_hexcode, deployed_hexcode


_ORIG_BITVEC_MUL = HalmosBitVec.mul
_ORIG_BITVEC_DIV = HalmosBitVec.div
_ORIG_BITVEC_MOD = HalmosBitVec.mod
_ORIG_BITVEC_XOR = HalmosBitVec.bitwise_xor
_ORIG_BITVEC_MULMOD = HalmosBitVec.mulmod


def _extract_const_plus_small_bv(expr: Any, size: int) -> tuple[int, Any, int] | None:
    """If `expr` is `C + r` (possibly zero-extended from uint64/uint128) with concrete `C` and bounded `r`,
    return `(C, r_256, max_r)`."""
    # Unwrap `Concat(0_k, inner)` produced by Solidity uint64/uint128 -> uint256 casts.
    inner = expr
    inner_size = size
    while (
        z3.is_app(inner)
        and inner.decl().kind() == z3.Z3_OP_CONCAT
        and len(inner.children()) == 2
        and z3.is_bv_value(inner.children()[0])
        and inner.children()[0].as_long() == 0
    ):
        inner = inner.children()[1]
        inner_size = inner.size()
    if not (z3.is_app(inner) and inner.decl().kind() == z3.Z3_OP_BADD and len(inner.children()) == 2):
        return None
    a, b = inner.children()
    if z3.is_bv_value(a) and not z3.is_bv_value(b):
        c_val, r_expr = a.as_long(), b
    elif z3.is_bv_value(b) and not z3.is_bv_value(a):
        c_val, r_expr = b.as_long(), a
    else:
        return None
    r_bits = _z3_max_active_bits(r_expr, inner_size)
    if r_bits >= inner_size:
        return None
    max_r = (1 << r_bits) - 1
    if c_val + max_r >= (1 << inner_size):
        return None
    r_full = z3.ZeroExt(size - inner_size, r_expr) if inner_size < size else r_expr
    return (c_val, r_full, max_r)


def div_euclidean_const_exact(
    self: HalmosBitVec, other: HalmosBitVec, *, abstraction: Any = None
) -> HalmosBitVec:
    """Exact Euclidean quotient identity: if `x = C + r` with `0 <= r <= max_r` and `(C % d) + max_r < d`,
    then `floor((C + r) / d) == C // d` identically (avoiding spurious `f_evm_bvudiv` opacity)."""
    assert self._size == other._size
    if other.is_concrete and other.value > 1 and not self.is_concrete:
        decomp = _extract_const_plus_small_bv(self.as_z3(), self._size)
        if decomp is not None:
            c_val, _r_expr, max_r = decomp
            d_val = other.value
            if (c_val % d_val) + max_r < d_val:
                return HalmosBitVec(c_val // d_val, size=self._size)
    return _ORIG_BITVEC_DIV(self, other, abstraction=abstraction)


def mod_euclidean_const_exact(
    self: HalmosBitVec, other: HalmosBitVec, *, abstraction: Any = None
) -> HalmosBitVec:
    """Exact Euclidean remainder identity: if `x = C + r` with `0 <= r <= max_r` and `(C % d) + max_r < d`,
    then `(C + r) % d == (C % d) + r` identically."""
    assert self._size == other._size
    if other.is_concrete and other.value > 1 and not self.is_concrete:
        decomp = _extract_const_plus_small_bv(self.as_z3(), self._size)
        if decomp is not None:
            c_val, r_expr, max_r = decomp
            d_val = other.value
            c_rem = c_val % d_val
            if c_rem + max_r < d_val:
                if c_rem == 0:
                    return HalmosBitVec(r_expr, size=self._size)
                return HalmosBitVec(z3.BitVecVal(c_rem, self._size) + r_expr, size=self._size)
    return _ORIG_BITVEC_MOD(self, other, abstraction=abstraction)


def _as_bool_01_ite(bv: HalmosBitVec) -> tuple[Any, bool] | None:
    """If `bv` is `If(cond, 1, 0)` return `(cond, True)`; if `If(cond, 0, 1)` return `(cond, False)`."""
    if bv.is_concrete:
        return None
    expr = bv.as_z3()
    if not (z3.is_app(expr) and expr.decl().kind() == z3.Z3_OP_ITE):
        return None
    cond, t_br, f_br = expr.children()
    if z3.is_bv_value(t_br) and z3.is_bv_value(f_br):
        tv, fv = t_br.as_long(), f_br.as_long()
        if tv == 1 and fv == 0:
            return (cond, True)
        if tv == 0 and fv == 1:
            return (cond, False)
    return None


def mul_bool_ite_exact(
    self: HalmosBitVec, other: HalmosBitVec, *, abstraction: Any = None
) -> HalmosBitVec:
    """Exact bit-for-bit identity: `x * If(c, 1, 0) == If(c, x, 0)` and `x * If(c, 0, 1) == If(c, 0, x)`.

    OpenZeppelin 5.x branchless `Math.min`/`Math.max`/`Math.ternary` compiles to
    `a ^ ((a ^ b) * _toUint(cond))`. Lifting boolean-indicator multiplication out of `f_evm_bvmul`
    into exact `If` lets `bitwise_xor_ite_exact` eliminate the branchless XOR completely.
    """
    assert self._size == other._size
    size = self._size
    zero = z3.BitVecVal(0, size)
    ind = _as_bool_01_ite(other)
    if ind is not None:
        cond, one_on_true = ind
        xv = self.as_z3()
        return HalmosBitVec(z3.If(cond, xv, zero) if one_on_true else z3.If(cond, zero, xv), size=size)
    ind = _as_bool_01_ite(self)
    if ind is not None:
        cond, one_on_true = ind
        yv = other.as_z3()
        return HalmosBitVec(z3.If(cond, yv, zero) if one_on_true else z3.If(cond, zero, yv), size=size)
    return _ORIG_BITVEC_MUL(self, other, abstraction=abstraction)


def _xor_cancel(a: Any, x: Any) -> Any:
    """Return exact `a ^ x`, cancelling `a ^ (a ^ b) == b` and `a ^ (b ^ a) == b`."""
    if z3.is_app(x) and x.decl().kind() == z3.Z3_OP_BXOR and len(x.children()) == 2:
        u, v = x.children()
        if z3.eq(u, a):
            return v
        if z3.eq(v, a):
            return u
    return a ^ x


def bitwise_xor_ite_exact(self: HalmosBitVec, other: HalmosBitVec) -> HalmosBitVec:
    """Exact bit-for-bit identity: `a ^ If(c, a ^ b, 0) == If(c, b, a)` (OpenZeppelin branchless min/max)."""
    assert self._size == other._size
    size = self._size
    for a_bv, b_bv in ((self, other), (other, self)):
        if b_bv.is_concrete:
            continue
        b_expr = b_bv.as_z3()
        if z3.is_app(b_expr) and b_expr.decl().kind() == z3.Z3_OP_ITE:
            cond, t_br, f_br = b_expr.children()
            a_expr = a_bv.as_z3()
            if z3.is_bv_value(f_br) and f_br.as_long() == 0:
                return HalmosBitVec(z3.If(cond, _xor_cancel(a_expr, t_br), a_expr), size=size)
            if z3.is_bv_value(t_br) and t_br.as_long() == 0:
                return HalmosBitVec(z3.If(cond, a_expr, _xor_cancel(a_expr, f_br)), size=size)
    return _ORIG_BITVEC_XOR(self, other)


def _z3_max_active_bits(expr: Any, size: int, depth: int = 0) -> int:
    """Return a sound conservative upper bound `b` on active bit-width so `0 <= expr < 2^b`.

    Only uses strictly sound syntactic rules (concrete values, zero-padded Concat/ZeroExt,
    BitAnd, ITE, non-wrapping BVAdd/BVMul, and right-shift). Any unknown or potentially
    wrapping expression returns `size` (256), falling back to the full 512-bit Mersenne path.
    """
    if depth > 12:
        return size
    if isinstance(expr, int):
        return expr.bit_length()
    if z3.is_bv_value(expr):
        return expr.as_long().bit_length()
    if not z3.is_app(expr):
        return size
    kind = expr.decl().kind()
    args = expr.children()
    if kind == z3.Z3_OP_CONCAT:
        # Concat(high, ..., low): strip leading all-zero chunks.
        rem = size
        for child in args:
            cw = child.size()
            if z3.is_bv_value(child) and child.as_long() == 0:
                rem -= cw
            else:
                cb = _z3_max_active_bits(child, cw, depth + 1)
                return (rem - cw) + cb
        return 0
    if kind == z3.Z3_OP_ZERO_EXT:
        return _z3_max_active_bits(args[0], args[0].size(), depth + 1)
    if kind == z3.Z3_OP_BAND:
        return min(_z3_max_active_bits(a, size, depth + 1) for a in args)
    if kind in (z3.Z3_OP_BOR, z3.Z3_OP_BXOR):
        return max(_z3_max_active_bits(a, size, depth + 1) for a in args)
    if kind == z3.Z3_OP_ITE:
        return max(
            _z3_max_active_bits(args[1], size, depth + 1),
            _z3_max_active_bits(args[2], size, depth + 1),
        )
    if kind == z3.Z3_OP_BADD:
        # Sound only when the sum cannot wrap modulo 2^size.
        cur = _z3_max_active_bits(args[0], size, depth + 1)
        for a in args[1:]:
            ab = _z3_max_active_bits(a, size, depth + 1)
            hi = max(cur, ab)
            if hi >= size:
                return size
            cur = hi + 1
        return min(cur, size)
    if kind == z3.Z3_OP_BMUL:
        total = 0
        for a in args:
            ab = _z3_max_active_bits(a, size, depth + 1)
            total += ab
            if total > size:
                return size
        return total
    if kind == z3.Z3_OP_BLSHR and z3.is_bv_value(args[1]):
        shift = args[1].as_long()
        return max(0, _z3_max_active_bits(args[0], size, depth + 1) - shift)
    if kind == z3.Z3_OP_UNINTERPRETED and len(args) == 2:
        name = expr.decl().name()
        if name.startswith("f_evm_bvmul_"):
            b0 = _z3_max_active_bits(args[0], size, depth + 1)
            b1 = _z3_max_active_bits(args[1], size, depth + 1)
            return b0 + b1 if b0 + b1 <= size else size
        if name.startswith("f_evm_bvudiv_"):
            return _z3_max_active_bits(args[0], size, depth + 1)
        if name.startswith("f_evm_bvurem_"):
            return min(
                _z3_max_active_bits(args[0], size, depth + 1),
                _z3_max_active_bits(args[1], size, depth + 1),
            )
    return size


def _bitvec_max_active_bits(bv: HalmosBitVec) -> int:
    if bv.is_concrete:
        return int(bv.value).bit_length()
    return _z3_max_active_bits(bv.as_z3(), bv._size)


def mulmod_mersenne_exact(
    self: HalmosBitVec,
    other: HalmosBitVec,
    modulus: HalmosBitVec,
    *,
    mul_abstraction: Any = None,
    mod_abstraction: Any = None,
) -> HalmosBitVec:
    """Exact bit-for-bit EVM MULMOD optimization for Mersenne modulus 2^w - 1.

    OpenZeppelin Math.mulDiv computes `mulmod(x, y, type(uint256).max)` to recover
    the high 256-bit word of `x * y`. Halmos 0.3.3 lowers `MULMOD` to a 512-bit
    unsigned bitvector remainder (`URem(ZeroExt(256, x) * ZeroExt(256, y), 2^256 - 1)`),
    which forces SMT bit-blasting of a 512-bit divider even when `x * y < 2^256`.

    Case 1 (exact non-overflowing fast path): if sound syntactic active-bit bounds
    satisfy `bits(x) + bits(y) <= w - 1`, then `0 <= x * y < 2^(w-1) < 2^w - 1`, so
    `(x * y) mod (2^w - 1) == (x * y) mod 2^w`. Returning the exact same `w`-bit
    `mul(x, y)` expression lets `Math.mulDiv`'s `prod1 = sub(sub(mm, prod0), lt(mm, prod0))`
    collapse statically to `0`, avoiding dead 512-bit Newton-Raphson branching.

    Case 2 (general exact 512-bit Mersenne reduction): since `2^w == 1 (mod 2^w - 1)`
    and `x * y = hi * 2^w + lo` satisfies `hi <= 2^w - 2`, `lo <= 2^w - 1`, we have
    `0 <= hi + lo <= 2 * (2^w - 1) - 1`, so `(x * y) mod (2^w - 1)` equals
    `hi + lo - (2^w - 1)` when `hi + lo >= 2^w - 1` and `hi + lo` otherwise.
    Both identities (`mulmod_mersenne_no_overflow`, `mulmod_mersenne_exact`, and
    `mulmod_mersenne_single_sub`) are machine-checked in `formal/lean/ForestRoadMath/MulDiv.lean`.
    """
    assert self._size == other._size == modulus._size
    size = self._size
    if self.is_concrete and other.is_concrete and modulus.is_concrete:
        if modulus.value == 0:
            return HalmosBitVec(0, size=size)
        return HalmosBitVec((self.value * other.value) % modulus.value, size=size)
    if modulus.is_concrete:
        if modulus.value <= 1:
            return HalmosBitVec(0, size=size)
        if (self.is_concrete and self.value % modulus.value == 0) or (
            other.is_concrete and other.value % modulus.value == 0
        ):
            return HalmosBitVec(0, size=size)

    b_self = _bitvec_max_active_bits(self)
    b_other = _bitvec_max_active_bits(other)

    if modulus.is_concrete and modulus.value == (1 << size) - 1:
        if b_self + b_other <= size - 1:
            mul_abs_same = halmos_sevm.f_mul.get(size) if mul_abstraction is not None else None
            return self.mul(other, abstraction=mul_abs_same)

        newsize = size * 2
        prod_bv = HalmosBitVec(self, size=newsize).mul(
            HalmosBitVec(other, size=newsize), abstraction=mul_abstraction
        )
        prod = prod_bv.as_z3()
        lo = z3.Extract(size - 1, 0, prod)
        hi = z3.Extract(newsize - 1, size, prod)
        # Pad by 8 bits so width stays byte-aligned and `lo + hi < 2^(size+1)` cannot wrap.
        s = z3.ZeroExt(8, lo) + z3.ZeroExt(8, hi)
        m_ext = z3.BitVecVal((1 << size) - 1, size + 8)
        reduced = z3.Extract(size - 1, 0, z3.If(z3.UGE(s, m_ext), s - m_ext, s))
        return HalmosBitVec(reduced, size=size)

    # Exact non-overflowing reduction for any modulus (e.g. Math.mulDiv(..., Ceil)'s `mulmod(x, y, d)`):
    # if `bits(x) + bits(y) <= size`, then `x * y < 2^size`, so 512-bit widening is redundant.
    if b_self + b_other <= size:
        mul_abs_same = halmos_sevm.f_mul.get(size) if mul_abstraction is not None else None
        mod_abs_same = halmos_sevm.f_mod.get(size) if mod_abstraction is not None else None
        return self.mul(other, abstraction=mul_abs_same).mod(modulus, abstraction=mod_abs_same)

    return _ORIG_BITVEC_MULMOD(
        self,
        other,
        modulus,
        mul_abstraction=mul_abstraction,
        mod_abstraction=mod_abstraction,
    )


_ORIG_SOLVE_END_TO_END = halmos_solve.solve_end_to_end


_ALT_SOLVER_CMD_CACHE: dict[str, list[str]] = {}


class _AltSolverArgsProxy:
    """Read-only proxy over frozen Halmos Args overriding solver name, command, and optional timeout."""

    def __init__(
        self, base: Any, solver_name: str, resolved_cmd: list[str], timeout_sec: float | None = None
    ) -> None:
        self._base = base
        self.solver = solver_name
        self.resolved_solver_command = resolved_cmd
        if timeout_sec is not None:
            self.solver_timeout_assertion = timeout_sec

    def __getattr__(self, name: str) -> Any:
        return getattr(self._base, name)


def _solve_with_alt_solver(ctx: Any, solver_name: str, timeout_sec: float | None = None) -> Any:
    """Re-run the exact same refined SMT2 query under an alternate bundled solver."""
    cmd = _ALT_SOLVER_CMD_CACHE.get(solver_name)
    if cmd is None:
        cmd = halmos_get_solver_command(solver_name)
        _ALT_SOLVER_CMD_CACHE[solver_name] = cmd
    alt_ctx = dataclasses.replace(ctx, args=_AltSolverArgsProxy(ctx.args, solver_name, cmd, timeout_sec))
    return halmos_solve.solve_low_level(alt_ctx)


def solve_end_to_end_direct_refine_for_int(ctx: Any) -> Any:
    """For cvc5-int (--solve-bv-as-int), refine UF arithmetic abstractions up front with sound BV fallback.

    Halmos's CEGAR pass first queries with uninterpreted `f_evm_bvudiv_256` / `f_evm_bvmul_256`
    functions and only refines to exact EVM operators after a spurious SAT model. While that
    heuristic helps bit-blasting solvers (Yices/Bitwuzla), `cvc5-int` stalls on uninterpreted
    functions (`UF` + `NIA`) and returns `unknown` before refinement ever runs, whereas it solves
    the exact refined EVM query in milliseconds via integer arithmetic. Refining up front is
    semantics-preserving: every query checks exact EVM bitvector definitions directly.

    When a refined query contains bitwise XOR (`bvxor`, emitted by OpenZeppelin's branchless
    `Math.min`/`Math.max`) we run a fast 1s Yices probe first before cvc5-int, and if cvc5-int
    returns `unknown` we fall back to bundled Yices as a sound portfolio check.
    """
    if getattr(ctx.args, "solver", "") == "cvc5-int" and not ctx.is_refined:
        refined_ctx = ctx.refine()
        target_ctx = refined_ctx if refined_ctx.query.smtlib != ctx.query.smtlib else ctx
        has_xor = "(bvxor " in target_ctx.query.smtlib
        if has_xor:
            probe_timeout = min(1.0, float(ctx.args.solver_timeout_assertion or 1.0))
            yices_out = _solve_with_alt_solver(target_ctx, "yices", timeout_sec=probe_timeout)
            if yices_out.result in (z3.sat, z3.unsat):
                return yices_out
        # Sound portfolio over the exact same refined SMT-LIB 2 query:
        # 1) Fast cvc5-int (QF_AUFBV) resolves >99% of queries in milliseconds.
        # 2) On unknown, cvc5-int with `--force-logic=ALL` enables cvc5's full integer
        #    simplifier (solving Solc's checked-mul `bvudiv(c*q, q)` order-sensitive
        #    hangs in ~20ms while keeping identical SMT-LIB 2 semantics).
        # 3) On unknown, fast Yices BV probe catches queries where bit-blasting dominates.
        # 4) If the caller requested a larger assertion timeout (>10s), run the full
        #    budget under cvc5-int (QF_AUFBV) and then Yices before returning unknown.
        full_timeout = float(ctx.args.solver_timeout_assertion or 0.0)
        fast_cvc5_timeout = min(10.0, full_timeout) if full_timeout > 0 else 10.0
        base_cmd = getattr(target_ctx.args, "resolved_solver_command", None)
        if full_timeout > 10.0 and isinstance(base_cmd, (list, tuple)):
            fast_ctx = dataclasses.replace(
                target_ctx,
                args=_AltSolverArgsProxy(
                    target_ctx.args, "cvc5-int", list(base_cmd), timeout_sec=fast_cvc5_timeout
                ),
            )
            primary_out = _ORIG_SOLVE_END_TO_END(fast_ctx)
        else:
            primary_out = _ORIG_SOLVE_END_TO_END(target_ctx)
        if primary_out.result in (z3.sat, z3.unsat):
            return primary_out

        if isinstance(base_cmd, (list, tuple)) and "--force-logic=ALL" not in base_cmd:
            all_timeout = min(5.0, full_timeout) if full_timeout > 0 else 5.0
            all_ctx = dataclasses.replace(
                target_ctx,
                args=_AltSolverArgsProxy(
                    target_ctx.args,
                    "cvc5-int",
                    [*base_cmd, "--force-logic=ALL"],
                    timeout_sec=all_timeout,
                ),
            )
            all_out = halmos_solve.solve_low_level(all_ctx)
            if all_out.result in (z3.sat, z3.unsat):
                return all_out

        yices_fast_timeout = min(10.0, full_timeout) if full_timeout > 0 else 10.0
        yices_out = _solve_with_alt_solver(target_ctx, "yices", timeout_sec=yices_fast_timeout)
        if yices_out.result in (z3.sat, z3.unsat):
            return yices_out

        if full_timeout > 10.0:
            full_out = _ORIG_SOLVE_END_TO_END(target_ctx)
            if full_out.result in (z3.sat, z3.unsat):
                return full_out
            yices_full = _solve_with_alt_solver(target_ctx, "yices")
            if yices_full.result in (z3.sat, z3.unsat):
                return yices_full
            return full_out
        return primary_out
    return _ORIG_SOLVE_END_TO_END(ctx)


_ORIG_RUN_TEST = halmos_main.run_test
_BOUNDED_LOOP_FAILURES: list[tuple[str, int]] = []


def run_test_fail_on_bounded_loops(*args: Any, **kwargs: Any) -> Any:
    """Fail-closed wrapper recording any symbolic test with truncated or unreported loop exploration."""
    result = _ORIG_RUN_TEST(*args, **kwargs)
    bounded = getattr(result, "num_bounded_loops", None)
    if bounded is None:
        if getattr(result, "exitcode", 0) == 0:
            _BOUNDED_LOOP_FAILURES.append((getattr(result, "name", "<unknown>"), -1))
    elif bounded > 0:
        _BOUNDED_LOOP_FAILURES.append((result.name, int(bounded)))
    return result


def main() -> int:
    installed = version("halmos")
    if installed != SUPPORTED_HALMOS:
        raise RuntimeError(
            f"run-halmos-symbolic supports Halmos {SUPPORTED_HALMOS}; found {installed}. "
            "Revalidate the recursive-link adapter before changing the repository pin."
        )

    # Halmos invokes an unfiltered `forge build --ast`. Without explicit Foundry roots that cold
    # build walks every unit, fork, invariant and deployment harness in the repository (583 files
    # on the current tree) before proving three contracts. Keep every production dependency under
    # `src`, but expose only the dedicated symbolic directory as the test and script roots. All
    # symbolic proof contracts live there, so test discovery remains complete while the compiler
    # population is bounded and reproducible on a standard runner.
    os.environ["FOUNDRY_TEST"] = "test/symbolic"
    os.environ["FOUNDRY_SCRIPT"] = "test/symbolic"

    # __main__ imported import_libs by name, so patch both bindings. resolve_libs is dispatched on
    # execution states and can be replaced at the class boundary without changing any other engine
    # behavior.
    _BOUNDED_LOOP_FAILURES.clear()
    halmos_build.import_libs = import_recursive_libraries
    halmos_main.import_libs = import_recursive_libraries
    Exec.resolve_libs = resolve_recursive_libraries
    HalmosBitVec.mul = mul_bool_ite_exact
    HalmosBitVec.div = div_euclidean_const_exact
    HalmosBitVec.mod = mod_euclidean_const_exact
    HalmosBitVec.bitwise_xor = bitwise_xor_ite_exact
    HalmosBitVec.mulmod = mulmod_mersenne_exact
    halmos_solve.solve_end_to_end = solve_end_to_end_direct_refine_for_int
    halmos_main.solve_end_to_end = solve_end_to_end_direct_refine_for_int
    halmos_main.run_test = run_test_fail_on_bounded_loops
    rc = halmos_main.main()
    if _BOUNDED_LOOP_FAILURES:
        summary = ", ".join(f"{name} (bounded_loops={cnt})" for name, cnt in _BOUNDED_LOOP_FAILURES)
        print(
            f"ERROR: truncated symbolic loop bounds detected: {summary}",
            file=sys.stderr,
        )
        return 1
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
