#!/usr/bin/env python3
"""Independent soundness test for the Halmos engine patches in tools/run-halmos-symbolic.py.

v2 (PR #195, bcb171d6) adds: F. DIV/MOD constant-plus-small shortcuts; G. boolean-indicator MUL;
H. branchless-XOR cancellation; I. MULMOD exactly as the opcode calls it, proved against the EVM spec
for every modulus kind; analyser rules for OR/XOR and the f_evm_* abstractions (interpreted with
Halmos's own refinement, i.e. real EVM semantics).

Usage: <halmos-venv>/bin/python -I soundness_test_v2.py <path-to-wrapper.py> [seed] [scale] [sections, e.g. F,G]

Imports the wrapper under test as a module (main() is not run) and checks:
  A. _z3_max_active_bits: for random z3 bit-vector expressions at small widths, z3 PROVES
     expr < 2^bound whenever the analyser returns bound < width. Any sat model is a soundness bug.
  B. Same analyser at width 256/512: the claim is checked on many concrete assignments
     (random and extreme), plus z3 proofs for expressions without multiply/divide.
  C. mulmod_mersenne_exact vs Halmos's original mulmod at widths 8/12/16 (and 32 spot proofs):
     z3 PROVES the two results equal for every input, on random structured operands, with
     modulus 2^w - 1 (patched paths) and other moduli (pass-through).
  D. Width 256 exactly as Halmos calls it (f_mul[512]/f_mod[512] abstractions): refine the
     uninterpreted functions the way halmos.solve.refine does, then compare with exact Python
     arithmetic (x*y) % (2^256-1) on many assignments.
Exit code 0 only if no check failed. Unknown (solver timeout) results are reported, not hidden.
"""
from __future__ import annotations

import importlib.util
import random
import sys
import time

import z3

WRAPPER = sys.argv[1]
SEED = int(sys.argv[2]) if len(sys.argv) > 2 else 20261218
SCALE = float(sys.argv[3]) if len(sys.argv) > 3 else 1.0

spec = importlib.util.spec_from_file_location("wrapper_under_test", WRAPPER)
W = importlib.util.module_from_spec(spec)
spec.loader.exec_module(W)

import halmos.sevm as S  # noqa: E402
from halmos.bitvec import HalmosBitVec as B  # noqa: E402

BITS = W._z3_max_active_bits
PATCH = W.mulmod_mersenne_exact
ORIG = W._ORIG_BITVEC_MULMOD
rng = random.Random(SEED)

SMALL = [4, 7, 8, 12, 14, 16, 24, 32, 48]
EVM_DIV: dict[int, z3.FuncDeclRef] = {256: S.f_div}
for _w in SMALL:
    S.f_mul.setdefault(_w, z3.Function(f"f_evm_bvmul_{_w}", z3.BitVecSort(_w), z3.BitVecSort(_w), z3.BitVecSort(_w)))
    S.f_mod.setdefault(_w, z3.Function(f"f_evm_bvurem_{_w}", z3.BitVecSort(_w), z3.BitVecSort(_w), z3.BitVecSort(_w)))
    EVM_DIV[_w] = z3.Function(f"f_evm_bvudiv_{_w}", z3.BitVecSort(_w), z3.BitVecSort(_w), z3.BitVecSort(_w))


def refine_evm(e):
    """Exactly halmos.solve.refine: mul -> bvmul; udiv/urem -> ite(y == 0, 0, op)."""
    pairs = []
    for f in list(S.f_mul.values()):
        d = f.domain(0)
        pairs.append((f, z3.Var(0, d) * z3.Var(1, d)))
    for table, op in ((S.f_mod, z3.URem), (EVM_DIV, z3.UDiv)):
        for f in list(table.values()):
            d = f.domain(0)
            v0, v1 = z3.Var(0, d), z3.Var(1, d)
            pairs.append((f, z3.If(v1 == 0, z3.BitVecVal(0, d.size()), op(v0, v1))))
    return z3.substitute_funs(e, *pairs)


def evm_uf(w: int, kind: str):
    """The EVM abstraction for this width, created on demand under Halmos's naming so refine_evm handles it."""
    table, name = {"mul": (S.f_mul, "f_evm_bvmul"), "urem": (S.f_mod, "f_evm_bvurem"),
                   "udiv": (EVM_DIV, "f_evm_bvudiv")}[kind]
    if w not in table:
        table[w] = z3.Function(f"{name}_{w}", z3.BitVecSort(w), z3.BitVecSort(w), z3.BitVecSort(w))
    return table[w]

failures: list[str] = []
stats: dict[str, int] = {}


def bump(k: str, n: int = 1) -> None:
    stats[k] = stats.get(k, 0) + n


def fail(msg: str) -> None:
    failures.append(msg)
    print("FAIL:", msg[:600], flush=True)


# ---------------------------------------------------------------- expression generator
_vars: dict[int, list] = {}
_ufs: dict[int, z3.FuncDeclRef] = {}


def var(w: int):
    lst = _vars.setdefault(w, [z3.BitVec(f"v{w}_{i}", w) for i in range(3)])
    return rng.choice(lst)


def uf(w: int):
    if w not in _ufs:
        _ufs[w] = z3.Function(f"u{w}", z3.BitVecSort(w), z3.BitVecSort(w), z3.BitVecSort(w))
    return _ufs[w]


def const(w: int):
    m = (1 << w) - 1
    k = rng.randrange(w + 1)
    c = rng.choice([0, 1, m, (1 << k) - 1 if k else 0, (1 << min(k, w - 1)), rng.getrandbits(w),
                    rng.getrandbits(max(1, k)), m ^ ((1 << k) - 1 if k else 0)])
    return z3.BitVecVal(c & m, w)


def mask_const(w: int):
    k = rng.randrange(w + 1)
    return z3.BitVecVal((1 << k) - 1, w)


def gen(w: int, d: int):
    if d <= 0 or w < 1:
        return var(w) if rng.random() < 0.6 else const(w)
    ops = ["var", "const", "concat", "zext", "zext", "concat", "and_mask", "and", "or", "xor",
           "ite", "add", "add", "mul", "mul", "sub", "udiv", "urem", "lshr_c", "lshr_c", "lshr_v",
           "shl_c", "ashr_c", "sext", "extract", "not", "neg", "uf", "evm", "evm"]
    op = rng.choice(ops)
    g = lambda ww: gen(ww, d - 1)  # noqa: E731
    if op == "var":
        return var(w)
    if op == "const":
        return const(w)
    if op == "concat" and w >= 2:
        nparts = rng.choice([2, 2, 3]) if w >= 3 else 2
        cuts = sorted(rng.sample(range(1, w), nparts - 1))
        widths = [b - a for a, b in zip([0] + cuts, cuts + [w])]
        parts = [z3.BitVecVal(0, pw) if rng.random() < 0.45 else g(pw) for pw in widths]
        return z3.Concat(*parts)
    if op == "zext" and w >= 2:
        k = rng.randrange(1, w)
        return z3.ZeroExt(w - k, g(k))
    if op == "sext" and w >= 2:
        k = rng.randrange(1, w)
        return z3.SignExt(w - k, g(k))
    if op == "extract":
        extra = rng.randrange(1, 9)
        lo = rng.randrange(extra + 1)
        return z3.Extract(lo + w - 1, lo, g(w + extra))
    if op == "and_mask":
        return g(w) & mask_const(w) if rng.random() < 0.5 else mask_const(w) & g(w)
    if op == "and":
        return g(w) & g(w)
    if op == "or":
        return g(w) | g(w)
    if op == "xor":
        return g(w) ^ g(w)
    if op == "ite":
        c = rng.choice([lambda: z3.ULT(g(w), g(w)), lambda: g(w) == const(w)])()
        return z3.If(c, g(w), g(w))
    if op == "add":
        return g(w) + g(w)
    if op == "mul":
        return g(w) * g(w)
    if op == "sub":
        return g(w) - g(w)
    if op == "udiv":
        return z3.UDiv(g(w), g(w))
    if op == "urem":
        return z3.URem(g(w), g(w))
    if op == "lshr_c":
        return z3.LShR(g(w), z3.BitVecVal(rng.randrange(w + 3), w))
    if op == "lshr_v":
        return z3.LShR(g(w), g(w))
    if op == "shl_c":
        return g(w) << z3.BitVecVal(rng.randrange(w + 1), w)
    if op == "ashr_c":
        return g(w) >> z3.BitVecVal(rng.randrange(w + 1), w)
    if op == "not":
        return ~g(w)
    if op == "neg":
        return -g(w)
    if op == "uf":
        return uf(w)(g(w), g(w))
    if op == "evm":
        f = evm_uf(w, rng.choice(["mul", "udiv", "urem"]))
        return f(g(w), g(w)) if f is not None else g(w) * g(w)
    return var(w)


def bgen(w: int, d: int):
    """Expressions the analyser can bound: exercises every rule, not just the leaves."""
    if d <= 0 or w < 2:
        k = rng.randrange(0, w)
        leaf = rng.choice([
            lambda: z3.ZeroExt(w - k, var(k)) if k else z3.BitVecVal(0, w),
            lambda: var(w) & z3.BitVecVal((1 << k) - 1, w),
            lambda: z3.LShR(var(w), z3.BitVecVal(w - k, w)),
            lambda: z3.Concat(z3.BitVecVal(0, w - k), var(k)) if k else z3.BitVecVal(0, w),
            lambda: z3.BitVecVal(rng.getrandbits(max(k, 1)), w),
        ])
        return leaf()
    g = lambda: bgen(w, d - 1)  # noqa: E731
    op = rng.choice(["add", "add3", "mul", "mul3", "ite", "and", "lshr", "zext", "concat", "mix",
                     "or", "xor", "evm_mul", "evm_udiv", "evm_urem", "evm_urem2"])
    if op in ("evm_mul", "evm_udiv", "evm_urem", "evm_urem2") and evm_uf(w, "mul") is None:
        op = "mul"
    if op == "or":
        return g() | g()
    if op == "xor":
        return g() ^ g()
    if op == "evm_mul":
        return evm_uf(w, "mul")(g(), g())
    if op == "evm_udiv":
        return evm_uf(w, "udiv")(g(), gen(w, 2))
    if op == "evm_urem":
        return evm_uf(w, "urem")(g(), gen(w, 2))
    if op == "evm_urem2":
        return evm_uf(w, "urem")(gen(w, 2), g())
    if op == "add":
        return g() + g()
    if op == "add3":
        return z3.simplify(g() + g() + g())
    if op == "mul":
        return g() * g()
    if op == "mul3":
        return z3.simplify(g() * g() * g())
    if op == "ite":
        return z3.If(z3.ULT(g(), gen(w, 1)), g(), g())
    if op == "and":
        return g() & gen(w, 2)
    if op == "lshr":
        return z3.LShR(rng.choice([g, lambda: gen(w, 2)])(), z3.BitVecVal(rng.randrange(w + 2), w))
    if op == "zext":
        k = rng.randrange(1, w)
        return z3.ZeroExt(w - k, bgen(k, d - 1))
    if op == "concat":
        k = rng.randrange(1, w)
        hi = z3.BitVecVal(0, w - k) if rng.random() < 0.7 else bgen(w - k, d - 1)
        return z3.Concat(hi, bgen(k, d - 1))
    return gen(w, d)


def maybe_simplify(e):
    # z3.simplify produces the n-ary bvadd/bvmul/concat shapes that Halmos expressions carry.
    return z3.simplify(e) if rng.random() < 0.5 else e


def walk(e):
    seen, stack = set(), [e]
    while stack:
        t = stack.pop()
        if t.get_id() in seen:
            continue
        seen.add(t.get_id())
        yield t
        stack.extend(c for c in t.children() if z3.is_bv(c))


def prove_bound(e, w: int, b: int, timeout_ms: int, tag: str) -> None:
    e = refine_evm(e)
    s = z3.Solver()
    s.set("timeout", timeout_ms)
    s.add(z3.UGE(e, z3.BitVecVal(1 << b, w)))
    r = s.check()
    if r == z3.sat:
        fail(f"[{tag}] analyser claims {e.sexpr()[:300]} < 2^{b} (w={w}) but model gives "
             f"{s.model().eval(e, model_completion=True)}")
    elif r == z3.unsat:
        bump(f"{tag}.proved")
    else:
        bump(f"{tag}.unknown")


# ---------------------------------------------------------------- A. analyser, proofs at small widths
def test_a() -> None:
    t0 = time.time()
    n = int(4000 * SCALE)
    for i in range(n):
        w = rng.choice([4, 7, 8, 12, 16, 24])
        e = maybe_simplify((bgen if rng.random() < 0.5 else gen)(w, rng.choice([1, 2, 3, 4, 5])))
        b = BITS(e, w)
        bump("A.total")
        if not (0 <= b <= w):
            fail(f"[A] bound {b} outside [0,{w}] for {e.sexpr()[:200]}")
            continue
        if b < w:
            bump("A.nontrivial")
            root = e.decl().name() if z3.is_app(e) else "?"
            bump(f"A.root.{root}")
            for sub in walk(e):
                if z3.is_app(sub) and sub.num_args() > 0:
                    sw = sub.size()
                    if BITS(sub, sw) < sw:
                        nm = sub.decl().name()
                        bump(f"A.rule_bounded.{nm.rsplit('_', 1)[0] if nm.startswith('f_evm_') else nm}")
            prove_bound(e, w, b, 20000, "A")
    # Hand-written edge cases: every rule at its boundary.
    x8, y8 = z3.BitVecs("ex8 ey8", 8)
    edge = [
        (z3.Concat(z3.BitVecVal(0, 4), z3.BitVecVal(0, 4)), 8),
        (z3.Concat(z3.BitVecVal(0, 3), x8, z3.BitVecVal(0, 5)), 16),
        (z3.Concat(x8, z3.BitVecVal(0, 8)), 16),
        (z3.Concat(z3.BitVecVal(1, 4), z3.BitVecVal(0, 4)), 8),
        (z3.ZeroExt(8, z3.LShR(x8, z3.BitVecVal(9, 8))), 16),
        (z3.ZeroExt(4, z3.ZeroExt(4, x8)), 16),
        (z3.ZeroExt(8, x8) + z3.ZeroExt(8, y8), 16),
        (z3.ZeroExt(8, x8) * z3.ZeroExt(8, y8), 16),
        (z3.ZeroExt(7, z3.Extract(8, 0, z3.ZeroExt(1, x8) + z3.ZeroExt(1, y8))) * z3.ZeroExt(8, x8), 16),
        (z3.simplify(z3.ZeroExt(12, z3.Extract(3, 0, x8)) * z3.ZeroExt(12, z3.Extract(3, 0, y8)) * z3.ZeroExt(12, z3.Extract(3, 0, x8))), 16),
        (z3.simplify(z3.ZeroExt(10, z3.Extract(5, 0, x8)) + z3.ZeroExt(10, z3.Extract(5, 0, y8)) + z3.ZeroExt(10, z3.Extract(5, 0, x8))), 16),
        (z3.If(x8 == 3, z3.ZeroExt(8, x8), z3.BitVecVal(0xFFFF, 16)), 16),
        (z3.ZeroExt(8, x8) & z3.BitVecVal(0xFFFF, 16), 16),
        (z3.BitVecVal(0, 8), 8),
        (z3.LShR(z3.BitVecVal(0xFF, 8), z3.BitVecVal(200, 8)), 8),
        (z3.ZeroExt(8, x8) - z3.ZeroExt(8, y8), 16),           # wraps: must not be bounded
        (-z3.ZeroExt(8, x8), 16),                               # wraps: must not be bounded
        (z3.ZeroExt(8, x8) << z3.BitVecVal(4, 16), 16),
        (z3.SignExt(8, x8), 16),
        (uf(16)(z3.ZeroExt(8, x8), z3.ZeroExt(8, y8)), 16),
        (z3.ZeroExt(8, x8) | z3.ZeroExt(12, z3.Extract(3, 0, y8)), 16),
        (z3.ZeroExt(8, x8) ^ z3.ZeroExt(8, y8), 16),
        (S.f_mul[16](z3.ZeroExt(8, x8), z3.ZeroExt(8, y8)), 16),          # 255*255 < 2^16
        (S.f_mul[16](z3.ZeroExt(8, x8), z3.ZeroExt(7, z3.Extract(8, 0, z3.ZeroExt(1, y8) + 1))), 16),
        (EVM_DIV[16](z3.ZeroExt(8, x8), z3.BitVec("ed16", 16)), 16),      # includes divisor 0 -> 0
        (S.f_mod[16](z3.ZeroExt(8, x8), z3.BitVec("em16", 16)), 16),      # includes modulus 0 -> 0
        (S.f_mod[16](z3.BitVec("en16", 16), z3.ZeroExt(12, z3.Extract(3, 0, x8))), 16),
    ]
    for e, w in edge:
        b = BITS(e, w)
        bump("A.edge")
        if b < w:
            prove_bound(e, w, b, 30000, "A.edge")
    # Depth cutoff: a long ZeroExt/LShR chain must stay sound past depth 12.
    e = z3.BitVec("deep", 8)
    w = 8
    for k in range(16):
        e = z3.ZeroExt(1, z3.LShR(e, z3.BitVecVal(1, w)))
        w += 1
        prove_bound(e, w, BITS(e, w), 20000, "A.deep") if BITS(e, w) < w else bump("A.deep.full")
    print(f"A done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- B. analyser at 256/512 bits
def eval_at(e, assignment):
    return z3.simplify(z3.substitute(e, *assignment)).as_long() if assignment else z3.simplify(e).as_long()



def has_uf(e) -> bool:
    """True if an uninterpreted function application survives (it cannot be evaluated exactly)."""
    seen, stack = set(), [e]
    while stack:
        t = stack.pop()
        if t.get_id() in seen:
            continue
        seen.add(t.get_id())
        if z3.is_app(t):
            if t.decl().kind() == z3.Z3_OP_UNINTERPRETED and t.num_args() > 0:
                return True
            stack.extend(t.children())
    return False

def assignments(e, k: int):
    vs = sorted({str(v): v for v in collect_vars(e)}.items())
    out = []
    for j in range(k):
        a = []
        for _, v in vs:
            w = v.size()
            pick = j % 5
            val = [(1 << w) - 1, 0, rng.getrandbits(w), (1 << w) - 1 - rng.getrandbits(w // 2 or 1), 1 << (w - 1)][pick]
            a.append((v, z3.BitVecVal(val, w)))
        out.append(a)
    return out


def collect_vars(e):
    seen, stack, out = set(), [e], []
    while stack:
        t = stack.pop()
        if t.get_id() in seen:
            continue
        seen.add(t.get_id())
        if z3.is_const(t) and t.decl().kind() == z3.Z3_OP_UNINTERPRETED:
            out.append(t)
        stack.extend(t.children())
    return out


def has_ufs_or_hard(e) -> bool:
    hard = {z3.Z3_OP_BMUL, z3.Z3_OP_BUDIV, z3.Z3_OP_BUREM, z3.Z3_OP_BUDIV_I, z3.Z3_OP_BUREM_I,
            z3.Z3_OP_BSDIV, z3.Z3_OP_BSREM, z3.Z3_OP_BSMOD, z3.Z3_OP_BSDIV_I, z3.Z3_OP_BSREM_I}
    stack, seen = [e], set()
    while stack:
        t = stack.pop()
        if t.get_id() in seen:
            continue
        seen.add(t.get_id())
        if z3.is_app(t):
            k = t.decl().kind()
            if k in hard or (k == z3.Z3_OP_UNINTERPRETED and t.num_args() > 0):
                return True
        stack.extend(t.children())
    return False


def test_b() -> None:
    t0 = time.time()
    n = int(800 * SCALE)
    for i in range(n):
        w = rng.choice([256, 256, 512])
        e = maybe_simplify((bgen if rng.random() < 0.5 else gen)(w, rng.choice([2, 3, 4])))
        b = BITS(e, w)
        bump("B.total")
        if not (0 <= b <= w):
            fail(f"[B] bound {b} outside [0,{w}]")
            continue
        if b == w:
            continue
        bump("B.nontrivial")
        if has_ufs_or_hard(e):
            if any(z3.is_app(t) and t.decl().kind() == z3.Z3_OP_UNINTERPRETED and t.num_args() > 0
                   for t in [e]):
                pass
            # Concrete evaluation: UF applications cannot be evaluated, so give them a random interpretation.
            try:
                for a in assignments(e, 25):
                    ee = refine_evm(z3.substitute(e, *a) if a else e)
                    if _ufs:
                        ee = z3.substitute_funs(ee, *[(f, (z3.Var(0, f.domain(0)) * 3 + z3.Var(1, f.domain(1)) * 7) ^ z3.BitVecVal(rng.getrandbits(f.domain(0).size()), f.domain(0).size())) for f in _ufs.values()])
                    v = z3.simplify(ee)
                    if not z3.is_bv_value(v):
                        bump("B.eval.skipped")
                        continue
                    bump("B.eval.points")
                    if v.as_long() >= (1 << b):
                        fail(f"[B] analyser claims < 2^{b} (w={w}) but evaluates to {v.as_long()} for {e.sexpr()[:300]}")
                        break
            except z3.Z3Exception as ex:  # pragma: no cover
                bump("B.eval.z3error")
        else:
            prove_bound(e, w, b, 15000, "B")
    print(f"B done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- C. patched vs original MULMOD, proofs
def hbv(e, w):
    return B(e.as_long(), size=w) if z3.is_bv_value(e) else B(e, size=w)


def as_term(x: B, w: int):
    return z3.BitVecVal(x.value, w) if x.is_concrete else x.as_z3()


def operand(w: int):
    r = rng.random()
    if r < 0.15:
        return z3.BitVecVal(rng.choice([0, 1, 2, (1 << w) - 1, 1 << (w - 1), rng.getrandbits(w)]), w)
    if r < 0.35:
        return var(w)
    k = rng.randrange(1, w)
    shapes = [
        lambda: z3.ZeroExt(w - k, var(k)),
        lambda: var(w) & z3.BitVecVal((1 << k) - 1, w),
        lambda: z3.LShR(var(w), z3.BitVecVal(w - k, w)),
        lambda: z3.Concat(z3.BitVecVal(0, w - k), var(k)),
        lambda: maybe_simplify(gen(w, 2)),
        lambda: z3.ZeroExt(w - k, var(k)) + z3.ZeroExt(w - k, var(k)),
    ]
    return rng.choice(shapes)()


def test_c() -> None:
    t0 = time.time()
    n = int(400 * SCALE)
    for i in range(n):
        w = rng.choice([8, 12, 16])
        xe, ye = operand(w), operand(w)
        x, y = hbv(xe, w), hbv(ye, w)
        mersenne = rng.random() < 0.8
        if mersenne:
            m = B((1 << w) - 1, size=w)
        else:
            m = rng.choice([B(rng.randrange(1, (1 << w) - 1), size=w), B(var(w), size=w), B((1 << w) - 2, size=w), B(0, size=w)])
        p_exc = o_exc = None
        try:
            p = PATCH(x, y, m, mul_abstraction=None, mod_abstraction=None)
        except Exception as ex:
            p_exc = ex
        try:
            o = ORIG(x, y, m, mul_abstraction=None, mod_abstraction=None)
        except Exception as ex:
            o_exc = ex
        if p_exc or o_exc:
            if (o_exc and not p_exc and isinstance(o_exc, ZeroDivisionError) and m.is_concrete and m.value == 0
                    and p.is_concrete and p.value == 0):
                bump("C.original_crash_patch_returns_evm_zero")
            elif p_exc and o_exc and type(p_exc) is type(o_exc):
                bump(f"C.both_raise_same.{type(o_exc).__name__}")  # pre-existing Halmos behaviour, unchanged by the patch
            else:
                fail(f"[C] patch/original disagree on exceptions: patch={p_exc!r} original={o_exc!r} x={xe} y={ye} m={m}")
            continue
        bump("C.total")
        if mersenne:
            fast = (not (x.is_concrete and y.is_concrete)) and not ((x.is_concrete and x.value == 0) or (y.is_concrete and y.value == 0)) \
                and W._bitvec_max_active_bits(x) + W._bitvec_max_active_bits(y) <= w - 1
            bump("C.mersenne.fastpath" if fast else "C.mersenne.other")
        else:
            bump("C.passthrough")
        if p.size != w:
            fail(f"[C] result size {p.size} != {w}")
            continue
        # Compare under real EVM semantics (Halmos's own refinement of the f_evm_* placeholders). Without
        # this, z3 may give a placeholder a value the EVM never produces (e.g. 0 / 0 = 4030) and report a
        # difference no real execution can reach. Fixed after the 18 Dec full run flagged exactly that case.
        pt, ot = refine_evm(as_term(p, w)), refine_evm(as_term(o, w))
        s = z3.Solver()
        s.set("timeout", 30000)
        s.add(pt != ot)
        r = s.check()
        if r == z3.sat:
            mdl = s.model()
            fail(f"[C] patched != original (w={w}) x={xe} y={ye} m={m}: model {mdl} patched={mdl.eval(pt, True)} original={mdl.eval(ot, True)}")
        elif r == z3.unsat:
            bump("C.proved")
        else:
            bump("C.unknown")
    print(f"C done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- D. width 256 as Halmos calls it
def refine_like_halmos(e):
    pairs = []
    for f in list(S.f_mul.values()):
        dom = f.domain(0)
        pairs.append((f, z3.Var(0, dom) * z3.Var(1, dom)))
    for f in list(S.f_mod.values()):
        dom = f.domain(0)
        v0, v1 = z3.Var(0, dom), z3.Var(1, dom)
        pairs.append((f, z3.If(v1 == 0, z3.BitVecVal(0, dom.size()), z3.URem(v0, v1))))
    return z3.substitute_funs(e, *pairs)


def test_d() -> None:
    t0 = time.time()
    w = 256
    M = (1 << w) - 1
    n = int(500 * SCALE)
    for i in range(n):
        xe, ye = operand(w), operand(w)
        # keep operands free of foreign UFs so they can be evaluated exactly
        if "u256" in xe.sexpr():
            xe = var(w)
        if "u256" in ye.sexpr():
            ye = var(w)
        # v2 generator can also emit placeholders Halmos never refines at this width; such an operand has no
        # exact value, so replace it (counted) rather than crash. Fixed after the 18 Dec full run hit one.
        if has_uf(refine_evm(xe)):
            xe = var(w); bump("D.operand_replaced_unrefinable_uf")
        if has_uf(refine_evm(ye)):
            ye = var(w); bump("D.operand_replaced_unrefinable_uf")
        x, y = hbv(xe, w), hbv(ye, w)
        mm = B(M, size=w)
        p = PATCH(x, y, mm, mul_abstraction=S.f_mul[2 * w], mod_abstraction=S.f_mod[2 * w])
        o = ORIG(x, y, mm, mul_abstraction=S.f_mul[2 * w], mod_abstraction=S.f_mod[2 * w])
        fast = (not (x.is_concrete and y.is_concrete)) and not ((x.is_concrete and x.value == 0) or (y.is_concrete and y.value == 0)) \
            and W._bitvec_max_active_bits(x) + W._bitvec_max_active_bits(y) <= w - 1
        bump("D.fastpath" if fast else "D.other")
        if fast and not p.is_concrete:
            # the fast path must reuse the exact same f_mul[256] term the MUL opcode produces
            mul_term = x.mul(y, abstraction=S.f_mul[w])
            same = (mul_term.is_concrete and p.is_concrete and mul_term.value == p.value) or \
                   (not mul_term.is_concrete and z3.eq(mul_term.as_z3(), p.as_z3()))
            bump("D.fastpath.same_term" if same else "D.fastpath.different_term")
        pt = refine_evm(as_term(p, w))
        ot = refine_evm(as_term(o, w))
        xt, yt = refine_evm(as_term(x, w)), refine_evm(as_term(y, w))
        if has_uf(pt) or has_uf(ot):
            fail(f"[D] result keeps an unrefinable placeholder: x={xe.sexpr()[:120]} y={ye.sexpr()[:120]}")
            continue
        for a in assignments(z3.Concat(xt, yt), 12):
            xv = eval_at(xt, a)
            yv = eval_at(yt, a)
            want = (xv * yv) % M
            pv = eval_at(pt, a)
            ov = eval_at(ot, a)
            bump("D.points")
            if pv != want or ov != want:
                fail(f"[D] w=256 x={xe.sexpr()[:120]} y={ye.sexpr()[:120]} xv={xv} yv={yv}: patched={pv} original={ov} exact={want}")
                break
    print(f"D done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- E. general reduction, PROOF at width 256
def test_e() -> None:
    """Prove the patched general-case MULMOD result is the exact remainder, at the real width.

    The patch's output depends on x, y only through the 2w-bit product P. Replace that product
    with a free variable and prove, for every P whose high word is at most 2^w - 2 (true of every
    product of two w-bit numbers, checked below), that P = q*m + r with r < m, m = 2^w - 1.
    By uniqueness of division, r is then exactly P mod m. Linear arithmetic only, so z3 finishes.
    """
    t0 = time.time()
    for w in (8, 64, 256):
        m = (1 << w) - 1
        assert ((m * m) >> w) == m - 1, "high word of the largest product"
        x, y = z3.BitVecs(f"ex{w} ey{w}", w)
        r = PATCH(B(x, size=w), B(y, size=w), B(m, size=w)).as_z3()
        prods = [t for t in walk(r) if z3.is_app(t) and t.decl().kind() == z3.Z3_OP_BMUL and t.size() == 2 * w]
        if len(prods) != 1:
            fail(f"[E] expected one {2*w}-bit product in the patched output, found {len(prods)}")
            continue
        P = z3.BitVec(f"P{w}", 2 * w)
        L = z3.BitVec(f"L{w}", w)
        # Halmos's constructor simplifies Extract(w-1, 0, zext(x)*zext(y)) to the w-bit x*y.
        # Name that term L and constrain L == low word of P (the low word of a product is the
        # product mod 2^w), so the proof still quantifies over every product value.
        lows = [t for t in walk(r) if z3.is_app(t) and t.decl().kind() == z3.Z3_OP_BMUL and t.size() == w]
        subs = [(prods[0], P)] + [(t, L) for t in lows]
        rP = z3.substitute(r, *subs)
        bump(f"E.w{w}.low_word_terms_{len(lows)}")
        leftover = {str(v) for v in collect_vars(rP)} & {f"ex{w}", f"ey{w}"}
        if leftover:
            fail(f"[E] patched output still depends on {leftover} outside the product")
            continue
        W2 = 2 * w + 8
        hi = z3.Extract(2 * w - 1, w, P)
        lo = z3.Extract(w - 1, 0, P)
        ssum = z3.ZeroExt(W2 - w, lo) + z3.ZeroExt(W2 - w, hi)
        q = z3.ZeroExt(W2 - w, hi) + z3.If(z3.UGE(ssum, z3.BitVecVal(m, W2)), z3.BitVecVal(1, W2), z3.BitVecVal(0, W2))
        rhs = (q << w) - q + z3.ZeroExt(W2 - w, rP)  # q*m + r without a multiplier
        sol = z3.Solver()
        sol.set("timeout", 120000)
        sol.add(z3.ULE(hi, z3.BitVecVal(m - 1, w)))
        sol.add(L == lo)
        sol.add(z3.Not(z3.And(z3.ZeroExt(8, P) == rhs, z3.ULT(rP, z3.BitVecVal(m, w)))))
        res = sol.check()
        bump(f"E.w{w}.{res}")
        if res == z3.sat:
            fail(f"[E] w={w}: reduction is not the remainder for P={sol.model().eval(P)}")
        # Control: the proof must FAIL for a deliberately broken reduction (no final subtraction).
        broken = z3.Extract(w - 1, 0, ssum)
        rhs_b = (q << w) - q + z3.ZeroExt(W2 - w, broken)
        ctl = z3.Solver()
        ctl.set("timeout", 120000)
        ctl.add(z3.ULE(hi, z3.BitVecVal(m - 1, w)))
        ctl.add(z3.Not(z3.And(z3.ZeroExt(8, P) == rhs_b, z3.ULT(broken, z3.BitVecVal(m, w)))))
        cres = ctl.check()
        bump(f"E.w{w}.control_broken_found_counterexample" if cres == z3.sat else f"E.w{w}.control_{cres}")
        if cres != z3.sat:
            fail(f"[E] w={w}: control did not catch a broken reduction ({cres}); the proof would be vacuous")
    print(f"E done in {time.time() - t0:.0f}s", flush=True)


# ================================================================ v2 sections: the engine as main() patches it
import inspect  # noqa: E402

DIVP = getattr(W, "div_euclidean_const_exact", None)
MODP = getattr(W, "mod_euclidean_const_exact", None)
MULP = getattr(W, "mul_bool_ite_exact", None)
XORP = getattr(W, "bitwise_xor_ite_exact", None)
_SAVED = {k: getattr(B, k) for k in ("mul", "div", "mod", "bitwise_xor", "mulmod")}


def install_patches() -> None:
    """Mirror main(): the five HalmosBitVec replacements, so the shortcuts compose as in a real run."""
    B.mul, B.div, B.mod, B.bitwise_xor, B.mulmod = MULP, DIVP, MODP, XORP, PATCH


def restore_patches() -> None:
    for k, v in _SAVED.items():
        setattr(B, k, v)


def check_eq(a, b, timeout_ms: int = 30000):
    # Both sides under Halmos's refinement: operands may themselves contain f_evm_* abstractions.
    a, b = refine_evm(a), refine_evm(b)
    s = z3.Solver()
    s.set("timeout", timeout_ms)
    s.add(a != b)
    r = s.check()
    return r, (s.model() if r == z3.sat else None)


def prove_eq(a, b, tag: str, info: str, timeout_ms: int = 30000) -> str:
    a, b = refine_evm(a), refine_evm(b)
    r, mdl = check_eq(a, b, timeout_ms)
    if r == z3.sat:
        fail(f"[{tag}] patched result differs from EVM semantics: {info}; model {mdl}; "
             f"patched={mdl.eval(a, True)} spec={mdl.eval(b, True)}")
        return "sat"
    bump(f"{tag}.{'proved' if r == z3.unsat else 'unknown'}")
    return str(r)


def mutant(fn, old: str, new: str):
    """A copy of fn with one source edit, compiled in the wrapper's globals (for vacuity controls)."""
    src = inspect.getsource(fn)
    assert src.count(old) == 1, f"mutation anchor not unique in {fn.__name__}: {old}"
    ns = dict(W.__dict__)
    exec(compile(src.replace(old, new), f"<mutant {fn.__name__}>", "exec"), ns)
    return ns[fn.__name__]


# ---------------------------------------------------------------- F. DIV / MOD constant-plus-small shortcuts
def cpr_case(w: int, mode: str | None = None):
    """x = C + r (optionally zero-extended as Concat(0, .)) and a concrete divisor d, chosen so the
    shortcut's precondition holds ('fire'), sits exactly one past its boundary ('edge'), or is random."""
    iw = rng.choice([w, w, max(3, w // 2), max(3, w - rng.randrange(1, max(2, w // 2)))])
    k = rng.randrange(1, iw)
    tight = True
    pick = rng.random()
    if pick < 0.3:
        r = z3.ZeroExt(iw - k, var(k))
    elif pick < 0.5:
        r = var(iw) & z3.BitVecVal((1 << k) - 1, iw)
    elif pick < 0.65:
        r = z3.LShR(var(iw), z3.BitVecVal(iw - k, iw))
    else:
        r, tight = bgen(iw, 2), False
    rb = BITS(r, iw)
    maxr = (1 << rb) - 1
    mode = mode or rng.choice(["fire", "fire", "edge", "random"])
    top = 1 << iw
    if mode == "random" or maxr + 2 >= top:
        d = rng.choice([2, 3, 10, 86400, 360, 30, rng.randrange(2, 1 << w), (1 << w) - 1]) % (1 << w)
        d = max(d, 2)
        C = rng.getrandbits(iw)
        mode = "random"
    else:
        d = rng.randrange(maxr + 2, min(top, 1 << w)) if maxr + 2 < min(top, 1 << w) else maxr + 2
        c = rng.randrange(0, d - maxr) if mode == "fire" else d - maxr      # edge: c + maxr == d
        qmax = max(0, (top - 1 - maxr - c) // d)
        C = rng.randrange(0, qmax + 1) * d + c
        if C + maxr >= top or C >= top:
            C, mode = rng.getrandbits(iw), "random"
    inner = (z3.BitVecVal(C, iw) + r) if rng.random() < 0.5 else (r + z3.BitVecVal(C, iw))
    if iw < w:
        x = z3.Concat(z3.BitVecVal(0, w - iw), inner) if rng.random() < 0.8 else z3.ZeroExt(w - iw, inner)
    else:
        x = inner
    return x, d, mode, tight


def run_divmod(w: int, x, d: int, divf, modf, use_abs: bool):
    xb, db = hbv(x, w), B(d, size=w)
    out = []
    for kind, fn, op, table in (("div", divf, z3.UDiv, EVM_DIV), ("mod", modf, z3.URem, S.f_mod)):
        ab = table.get(w) if use_abs else None
        res = fn(xb, db, abstraction=ab)
        out.append((kind, res, op(x, z3.BitVecVal(d, w))))
    return out


def test_f() -> None:
    if DIVP is None:
        bump("F.absent")
        return
    t0 = time.time()
    n = int(700 * SCALE)
    for i in range(n):
        w = rng.choice([8, 12, 16, 24])
        x, d, mode, _ = cpr_case(w)
        for kind, res, spec in run_divmod(w, x, d, DIVP, MODP, rng.random() < 0.5):
            orig = (W._ORIG_BITVEC_DIV if kind == "div" else W._ORIG_BITVEC_MOD)(hbv(x, w), B(d, size=w), abstraction=None)
            fired = not z3.eq(z3.simplify(refine_evm(as_term(res, w))), z3.simplify(as_term(orig, w)))
            bump(f"F.{kind}.{mode}.{'shortcut' if fired else 'unchanged'}")
            prove_eq(refine_evm(as_term(res, w)), spec, f"F.{kind}", f"w={w} x={x.sexpr()[:160]} d={d}")
    # symbolic divisor: the patch must defer to Halmos unchanged
    for i in range(int(100 * SCALE)):
        w = rng.choice([8, 12])
        x, _, _, _ = cpr_case(w)
        dv = var(w)
        for kind, fn, orig, table in (("div", DIVP, W._ORIG_BITVEC_DIV, EVM_DIV), ("mod", MODP, W._ORIG_BITVEC_MOD, S.f_mod)):
            a = fn(hbv(x, w), B(dv, size=w), abstraction=table[w])
            o = orig(hbv(x, w), B(dv, size=w), abstraction=table[w])
            same = z3.eq(as_term(a, w), as_term(o, w))
            bump(f"F.symbolic_divisor.{kind}.{'identical' if same else 'DIFFERENT'}")
            if not same:
                prove_eq(refine_evm(as_term(a, w)), refine_evm(as_term(o, w)), f"F.symdiv.{kind}", f"w={w}")
    # width 256 as Halmos calls it (f_div / f_mod[256]), exact Python arithmetic
    for i in range(int(300 * SCALE)):
        w = 256
        x, d, mode, _ = cpr_case(w)
        xr = refine_evm(x)
        if has_uf(xr):                    # a random uninterpreted function cannot be evaluated exactly
            bump("F256.skipped_foreign_uf")
            continue
        for kind, res, _spec in run_divmod(w, x, d, DIVP, MODP, True):
            rt = refine_evm(as_term(res, w))
            for a in assignments(xr, 8):
                xv = eval_at(xr, a)
                want = xv // d if kind == "div" else xv % d
                got = eval_at(rt, a)
                bump(f"F256.{kind}.points")
                if got != want:
                    fail(f"[F256] {kind} x={x.sexpr()[:160]} d={d} xv={xv}: patched={got} exact={want}")
                    break
    print(f"F done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- G. boolean-indicator MUL
def cond(w: int):
    return rng.choice([lambda: z3.ULT(gen(w, 1), gen(w, 1)), lambda: gen(w, 1) == const(w),
                       lambda: z3.UGE(var(w), const(w))])()


def test_g() -> None:
    if MULP is None:
        bump("G.absent")
        return
    t0 = time.time()
    for i in range(int(400 * SCALE)):
        w = rng.choice([8, 12, 16, 24])
        x = maybe_simplify(gen(w, rng.choice([1, 2, 3])))
        tv, fv = rng.choice([(1, 0), (0, 1), (1, 0), (0, 1), (2, 0), (1, 1), (0, 0), (3, 1), (0, 2)])
        ind = z3.If(cond(w), z3.BitVecVal(tv, w), z3.BitVecVal(fv, w))
        a, b = (x, ind) if rng.random() < 0.5 else (ind, x)
        ab = S.f_mul.get(w) if rng.random() < 0.5 else None
        res = MULP(hbv(a, w), hbv(b, w), abstraction=ab)
        matched = (tv, fv) in ((1, 0), (0, 1))
        bump(f"G.{'indicator' if matched else 'other'}")
        prove_eq(refine_evm(as_term(res, w)), a * b, "G", f"w={w} a={a.sexpr()[:120]} b={b.sexpr()[:120]}")
    print(f"G done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- H. branchless XOR (OpenZeppelin min/max/ternary)
def test_h() -> None:
    if XORP is None:
        bump("H.absent")
        return
    t0 = time.time()
    for i in range(int(500 * SCALE)):
        w = rng.choice([8, 12, 16, 24])
        a, b2, other = gen(w, 2), gen(w, 2), gen(w, 2)
        c = cond(w)
        z, one = z3.BitVecVal(0, w), z3.BitVecVal(1, w)
        shape, ite = rng.choice([
            ("t=a^b", lambda: z3.If(c, a ^ b2, z)), ("t=b^a", lambda: z3.If(c, b2 ^ a, z)),
            ("f=a^b", lambda: z3.If(c, z, a ^ b2)), ("f=b^a", lambda: z3.If(c, z, b2 ^ a)),
            ("t=b", lambda: z3.If(c, b2, z)), ("t=b,f=1", lambda: z3.If(c, b2, one)),
            ("t=a^b,f=1", lambda: z3.If(c, a ^ b2, one)), ("t=b^o", lambda: z3.If(c, b2 ^ other, z)),
            ("t=a", lambda: z3.If(c, a, z)), ("plain", lambda: other),
        ])
        ite = ite()
        first, second = (a, ite) if rng.random() < 0.5 else (ite, a)
        res = XORP(hbv(first, w), hbv(second, w))
        bump(f"H.shape.{shape}")
        prove_eq(as_term(res, w), first ^ second, "H", f"w={w} shape={shape}")
        # the full OpenZeppelin pattern a ^ ((a ^ b) * toUint(c)), through both patched operations
        if i % 3 == 0:
            ind = z3.If(c, one, z) if rng.random() < 0.5 else z3.If(z3.Not(c), z, one)
            t = MULP(hbv(a ^ b2, w), hbv(ind, w), abstraction=S.f_mul.get(w))
            r = XORP(hbv(a, w), t)
            spec = a ^ ((a ^ b2) * ind)
            rt = refine_evm(as_term(r, w))
            eliminated = "f_evm_bvmul" not in rt.sexpr() and "bvmul" not in as_term(r, w).sexpr()
            bump(f"H.oz_pattern.{'mul_eliminated' if eliminated else 'mul_kept'}")
            prove_eq(rt, spec, "H.oz", f"w={w}")
    print(f"H done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- I. MULMOD as the opcode calls it, vs the EVM spec
def evm_mulmod(x, y, n, w: int):
    p = z3.ZeroExt(w, x) * z3.ZeroExt(w, y)
    return z3.If(n == 0, z3.BitVecVal(0, w), z3.Extract(w - 1, 0, z3.URem(p, z3.ZeroExt(w, n))))


def mulmod_case(w: int):
    m = (1 << w) - 1
    kind = rng.choice(["mersenne", "mersenne", "zero", "one", "two", "pow2", "random", "random",
                       "var", "var_small", "multiple_x", "multiple_y"])
    xe, ye = operand(w), operand(w)
    if kind == "mersenne":
        ne = z3.BitVecVal(m, w)
    elif kind == "zero":
        ne = z3.BitVecVal(0, w)
    elif kind == "one":
        ne = z3.BitVecVal(1, w)
    elif kind == "two":
        ne = z3.BitVecVal(2, w)
    elif kind == "pow2":
        ne = z3.BitVecVal(1 << rng.randrange(1, w), w)
    elif kind in ("random", "multiple_x", "multiple_y"):
        nv = rng.randrange(2, m)
        ne = z3.BitVecVal(nv, w)
        if kind != "random":
            mult = z3.BitVecVal(nv * rng.randrange(0, max(1, m // nv) + 1) % (m + 1), w)
            if (mult.as_long() % nv) == 0:
                xe, ye = (mult, ye) if kind == "multiple_x" else (xe, mult)
    elif kind == "var":
        ne = var(w)
    else:
        ne = z3.ZeroExt(w - (k := rng.randrange(1, w)), var(k))
    return kind, xe, ye, ne


def test_i() -> None:
    t0 = time.time()
    for i in range(int(500 * SCALE)):
        w = rng.choice([8, 8, 12, 16])
        kind, xe, ye, ne = mulmod_case(w)
        if w == 16 and kind in ("var", "var_small"):
            w_ok = False  # 32-bit division by a symbolic modulus is too slow to prove; covered at 8/12 and 256
            kind, xe, ye, ne = mulmod_case(12)
            w = 12
        x, y, n = hbv(xe, w), hbv(ye, w), hbv(ne, w)
        res = PATCH(x, y, n, mul_abstraction=S.f_mul[2 * w], mod_abstraction=S.f_mod[2 * w])
        bump(f"I.kind.{kind}")
        xt, yt, nt = (refine_evm(as_term(v, w)) for v in (x, y, n))
        prove_eq(refine_evm(as_term(res, w)), evm_mulmod(xt, yt, nt, w), "I", f"w={w} kind={kind} x={xe} y={ye} n={ne}", 60000)
    # width 256 with f_mul[512]/f_mod[512], every modulus kind, exact Python arithmetic
    for i in range(int(400 * SCALE)):
        w = 256
        kind, xe, ye, ne = mulmod_case(w)
        xe = var(w) if has_uf(refine_evm(xe)) else xe
        ye = var(w) if has_uf(refine_evm(ye)) else ye
        x, y, n = hbv(xe, w), hbv(ye, w), hbv(ne, w)
        res = PATCH(x, y, n, mul_abstraction=S.f_mul[512], mod_abstraction=S.f_mod[512])
        rt = refine_evm(as_term(res, w))
        xt, yt, nt = (refine_evm(as_term(v, w)) for v in (x, y, n))
        for a in assignments(z3.Concat(xt, yt, nt), 10):
            xv, yv, nv = eval_at(xt, a), eval_at(yt, a), eval_at(nt, a)
            want = 0 if nv == 0 else (xv * yv) % nv
            bump(f"I256.points")
            if eval_at(rt, a) != want:
                fail(f"[I256] kind={kind} xv={xv} yv={yv} nv={nv}: patched={eval_at(rt, a)} exact={want}")
                break
    print(f"I done in {time.time() - t0:.0f}s", flush=True)


# ---------------------------------------------------------------- J. vacuity controls: seeded bugs must be caught
def test_j() -> None:
    """Each control installs a one-character-class bug in a copy of a patch and requires the same
    checks to find a counterexample. A control that is not caught means the checks above are too weak."""
    t0 = time.time()
    controls = []
    if DIVP is not None:
        controls += [
            ("div boundary < -> <=", "div", mutant(DIVP, "(c_val % d_val) + max_r < d_val", "(c_val % d_val) + max_r <= d_val")),
            ("mod boundary < -> <=", "mod", mutant(MODP, "if c_rem + max_r < d_val:", "if c_rem + max_r <= d_val:")),
        ]
    if MULP is not None:
        controls.append(("mul indicator branches swapped", "mul",
                         mutant(MULP, "z3.If(cond, xv, zero) if one_on_true else z3.If(cond, zero, xv)",
                                "z3.If(cond, zero, xv) if one_on_true else z3.If(cond, xv, zero)")))
    if XORP is not None:
        controls.append(("xor cancel returns wrong side", "xor",
                         mutant(W._xor_cancel, "        if z3.eq(u, a):\n            return v", "        if z3.eq(u, a):\n            return u")))
    controls.append(("mulmod no-overflow bound off by one", "mulmod",
                     mutant(PATCH, "    if b_self + b_other <= size:", "    if b_self + b_other <= size + 1:")))
    controls.append(("mulmod tiny-modulus rule widened", "mulmod",
                     mutant(PATCH, "if modulus.value <= 1:", "if modulus.value <= 2:")))
    for name, target, fn in controls:
        caught = False
        for i in range(400):
            w = rng.choice([8, 12])
            if target in ("div", "mod"):
                x, d, mode, tight = cpr_case(w, "edge")
                if not tight:
                    continue
                divf = fn if target == "div" else DIVP
                modf = fn if target == "mod" else MODP
                for kind, res, spec in run_divmod(w, x, d, divf, modf, False):
                    if kind == target and check_eq(refine_evm(as_term(res, w)), spec)[0] == z3.sat:
                        caught = True
            elif target == "mul":
                x = var(w)
                ind = z3.If(cond(w), z3.BitVecVal(1, w), z3.BitVecVal(0, w))
                res = fn(hbv(x, w), hbv(ind, w), abstraction=None)
                caught = check_eq(as_term(res, w), x * ind)[0] == z3.sat
            elif target == "xor":
                saved = W._xor_cancel
                W._xor_cancel = fn
                XORP.__globals__["_xor_cancel"] = fn
                try:
                    a, b2 = var(w), z3.BitVec(f"xb{w}", w)
                    ite = z3.If(cond(w), a ^ b2, z3.BitVecVal(0, w))
                    res = XORP(hbv(a, w), hbv(ite, w))
                    caught = check_eq(as_term(res, w), a ^ ite)[0] == z3.sat
                finally:
                    W._xor_cancel = saved
                    XORP.__globals__["_xor_cancel"] = saved
            else:
                kind, xe, ye, ne = mulmod_case(w)
                if "off by one" in name:
                    k1 = rng.randrange(2, w)          # operand widths summing to w + 1: one bit of overflow
                    k2 = w + 1 - k1
                    xe, ye = z3.ZeroExt(w - k1, var(k1)), z3.ZeroExt(w - k2, z3.BitVec(f"my{w}_{k2}", k2))
                    ne = z3.BitVecVal(rng.randrange(2, (1 << w) - 2), w)
                else:
                    ne = z3.BitVecVal(2, w)
                x, y, n = hbv(xe, w), hbv(ye, w), hbv(ne, w)
                res = fn(x, y, n, mul_abstraction=S.f_mul[2 * w], mod_abstraction=S.f_mod[2 * w])
                xt, yt, nt = (refine_evm(as_term(v, w)) for v in (x, y, n))
                caught = check_eq(refine_evm(as_term(res, w)), evm_mulmod(xt, yt, nt, w), 60000)[0] == z3.sat
            if caught:
                break
        bump(f"J.control_caught.{name}" if caught else f"J.control_MISSED.{name}")
        if not caught:
            fail(f"[J] seeded bug not caught: {name}; the checks would miss a real bug of this kind")
    print(f"J done in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    start = time.time()
    only = set(sys.argv[4].split(",")) if len(sys.argv) > 4 else None
    plan = [("E", test_e), ("A", test_a), ("B", test_b), ("C", test_c), ("D", test_d)]
    for name, fn in plan:
        if only is None or name in only:
            fn()
    if DIVP is not None:
        install_patches()  # as main() does: shortcuts compose exactly as in a real Halmos run
    try:
        for name, fn in [("F", test_f), ("G", test_g), ("H", test_h), ("I", test_i), ("J", test_j)]:
            if only is None or name in only:
                fn()
    finally:
        restore_patches()
    print("---- stats")
    for k in sorted(stats):
        print(f"  {k}: {stats[k]}")
    print(f"---- {len(failures)} failure(s); seed {SEED}; scale {SCALE}; {time.time() - start:.0f}s")
    sys.exit(1 if failures else 0)
