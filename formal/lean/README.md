# Forest Road Vault Lean 4 Algebraic Verification (`formal/lean/`)

Self-contained Lean 4.14.0 (`Init` only, zero external packages, zero network required) algebraic proofs for Forest Road Vault's nonlinear `Math.mulDiv` arithmetic and unbounded-loop invariants.

## Modules

- `ForestRoadMath/MulDiv.lean` (41 theorems): Exact natural-number models of OpenZeppelin `Math.mulDiv` (`Floor` / `Ceil`), `Math.ceilDiv`, `AccrualCeiling._mulUp`, `floor(x + y) - floor(x) <= ceil(y)`, nested floor-grid migration bounds, superadditivity of floor division over arbitrary lists, compounding transitivity, and exact Mersenne `MULMOD(x, y, B - 1)` reduction (`mulmod_mersenne_exact`, `mulmod_mersenne_single_sub`) backing `tools/run-halmos-symbolic.py`.
- `ForestRoadMath/AccrualCeiling.lean` (18 theorems): Universal Gregorian NASD US 30/360 February 2-day excess theorem across all valid dates `(y1, m1, d1) <= (y2, m2, d2)` (`us30360_feb_two_day_excess_exact`), bilinear sub-day `us30360Seconds` +2 days upper bound (`us30360Seconds_bilinear_two_day_bound`), exact `AccrualIndex.closeSegment` recovery for arbitrary natural `amount, duration > 0`, strong-induction exponentiation-by-squaring soundness (`powMulUp_sound`), and unbounded-`n` `AccrualCeiling.pik` soundness (`pik_ceiling_sound`, including unused-step stub absorption for multi-31-day calendar-month schedules).
- `ForestRoadMath/VaultFeeHWM.lean` (14 theorems): `VaultFeeMath.calculate`, `VaultFeeMath.adjustForAssetFlow`, and `LossProtectionLib.sync` proofs covering zero fee at or below hurdle, depositor-favorable bps and share rounding, <= 1 wei rounding gap per conversion, deposit dollar-hurdle preservation, nonlinear 3-step `Math.mulDiv` withdrawal HWM non-decrease (`adjustForAssetFlow_withdraw_never_lowers_hwm`), zero double-charging on watermarked gains, and multi-step inductive trace invariants.
- `ForestRoadMath/YieldNetworkAccounting.lean` (16 theorems): Multi-segment `floorFactorAt` monotonicity and upper bound, exact `simulateGlobalCheckpoint == checkpointGlobal` equivalence and idempotence (under stationary non-zero accounting indices), unbounded multi-user global-to-user floor conservation (`multi_user_floor_conservation`), multi-user `reservedSubsidyObligationUsdc` solvency across arbitrary positive/negative yield drawdowns (`NEW-01`) and arbitrary user orderings (`multi_user_reserved_upper_bounds_all_owed`, zero-loss-event scope), inductive per-step escrow claim solvency (`escrow_solvency_arbitrary_claim_order` with `AllClaimsCovered`), and `CRV-YN5-03` `_retireExitedYield` bit-exact conservation (with explicit non-underflow bounds under `activeClaimed <= cumReq`).
- `ForestRoadMath/AxiomCheck.lean`: Mechanical `#print axioms` audit across all 89 public theorems (12 SHA-256 provenance bindings in `PROVENANCE.json`; standard Lean axioms only: `propext`, `Quot.sound`, `Classical.choice`; zero `sorryAx`, zero custom axioms).

## Verification Commands

```bash
# 1. Build all Lean 4 modules (zero sorry, zero custom axioms)
cd formal/lean
lake build

# 2. Run provenance SHA-256 drift check + zero-sorry scan + full Lean kernel axiom audit
node check-provenance.mjs --with-lean
```

## Trust Boundary

Lean 4 proofs operate on pure natural/integer mathematical models rather than EVM bytecode directly. Semantic alignment with compiled Solidity bytecode is enforced by:
1. Exact file + line-slice SHA-256 bindings in `PROVENANCE.json` (`check-provenance.mjs`),
2. Real-bytecode Halmos symbolic proofs in `contracts/test/symbolic/`, and
3. Foundry differential fuzz tests in `contracts/test/formal/LeanMathDifferential.t.sol`.
