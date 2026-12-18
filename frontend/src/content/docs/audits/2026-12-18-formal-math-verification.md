# Core Smart-Contract Math Formal Verification (Halmos 0.3.3 + Lean 4.14.0) (18 December 2026)

## Result

Forest Road completed an internal machine-checked formal mathematical verification program across the deployed Ethereum V2 core accounting libraries and `YieldNetworkVault v5.0` math library (`PR #195`, commit `30ead8dacf8f1ad06266fa7076381239ed3aaefb`), paired with continuous CI enforcement and an 8-round internal adversarial proof audit.

Within this strictly scoped live production smart-contract math boundary:

- **0 mathematical bugs or counterexamples** were discovered in any deployed contract (`0` changes to `contracts/src/`).
- **62 of 62 real-bytecode Halmos `0.3.3` symbolic properties PASS** across **9 suites** (`2,813` paths, fail-closed `num_bounded_loops == 0`, `bounds: []`, `0` failures, `0` timeouts), backed by **14 of 14 concrete non-vacuity witness tests** and **7 of 7 deliberate math bugs killed** with concrete counterexamples in isolated temporary copies of `contracts/src/`.
- **89 of 89 Lean `4.14.0` algebraic theorems PASS** (`879` kernel declarations across `5` modules audited directly via the Lean `4.14.0` kernel `Environment`, `0` `sorry`, `0` custom axioms, `0` unsafe/opaque/extern bypasses, standard axioms `propext`/`Quot.sound`/`Classical.choice` only), locked via **12 SHA-256 + line-range provenance bindings** (`formal/lean/PROVENANCE.json`) and cross-checked against live compiled Solidity bytecode via **11 Foundry differential fuzz tests (`20,011` runs, `0` divergences)**.
- **8 internal adversarial proof-audit rounds** specifically hunted for vacuous preconditions, over-constrained `vm.assume()` bounds, Lean-to-Solidity semantic mismatches, and axiom/comment/provenance bypasses, converging in Round 8 to **0 Critical, 0 High, 0 Medium, 0 Low**.

## Phase 1: Real-Bytecode Halmos `0.3.3` Symbolic Proofs

All 9 suites execute against unmodified compiled `solc 0.8.30` (`cancun`, `optimizer_runs = 100`) EVM bytecode via `tools/run-halmos-symbolic.py` with fail-closed `num_bounded_loops == 0` enforcement:

| Suite | Target Libraries / Contracts | Properties | Paths | Result |
| --- | --- | :---: | ---: | :---: |
| `BackingSymbolic` | Core `MintRedeemController` + `ReserveManager` proxy solvency transitions + induction lemma | 5/5 | 159 | PASS |
| `CascadeSymbolic` | 3-layer loss cascade conservation and strict ordering model | 1/1 | 9 | PASS |
| `ReserveIncidentSymbolic` | Reserve custody-loss arm/ratify identity bounds | 2/2 | 4 | PASS |
| `AccrualMathSymbolic` | `AccrualMath`, `AccrualIndex`, `AccrualSegments` | 15/15 | 479 | PASS |
| `CivilDate30360Symbolic` | `CivilDate30360` Gregorian bijection, NASD US 30/360 rules, February 2-day excess bound, `planThirty360` binary search | 12/12 | 1,292 | PASS |
| `VaultFeeAndStreamSymbolic` | `VaultFeeMath`, `VaultStreamLib`, `LossProtectionLib` | 10/10 | 397 | PASS |
| `SettlementAndRoundingSymbolic` | `SettlementLiquidityLib`, `ReserveRoundingLib`, `DefaultReliefLib`, `PastDueReliefIndex` | 6/6 | 146 | PASS |
| `MixedInterestSymbolic` | `BridgeMixedInterestLib`, `WaterfallAccrualLib` | 4/4 | 53 | PASS |
| `YieldNetworkLeavesSymbolic` | `YieldNetworkVaultMath` leaf functions (`floorFactorAt`, `previewUserShortfall`, `reservedSubsidyObligationUsdc`, `_settleUserAt` accounting) | 7/7 | 274 | PASS |
| **Total** | **Live Ethereum V2 core math + `YieldNetworkVaultMath` v5.0** | **62/62** | **2,813** | **100% PASS** |

### Anti-vacuity & counterexample controls

A symbolic proof that passes only because its preconditions are impossible provides zero assurance. Every new suite passed two independent anti-vacuity checks:

1. **Satisfiable concrete witnesses (`contracts/test/symbolic/*.t.sol`):** `14/14` non-vacuity witness tests pass in Foundry while ordinary `forge test` continues to ignore `check_*` functions.
2. **Deliberate math-bug mutation gate (`tools/check-symbolic-vacuity.mjs`):** `7/7` injected mathematical defects (such as `Floor` to `Ceil` rounding flips, strict vs non-strict threshold flips, and removing the US 30/360 February 2-day margin) in isolated temporary copies of `contracts/src/` produced real Halmos `[FAIL]` verdicts with concrete counterexample models (`0` mutations survived; working tree untouched).

## Phase 2: Lean `4.14.0` Algebraic Proofs & Differential Binding

Symbolic EVM solvers cannot prove unbounded-iteration loops or arbitrary nonlinear 512-bit `Math.mulDiv` compositions directly. A self-contained Lean `4.14.0` proof package (`formal/lean/`, `Init` only, zero external packages) covers those nonlinear and unbounded-loop theorems:

| Lean Module | Public Theorems | Mathematical Properties Proved |
| --- | ---: | --- |
| `ForestRoadMath/MulDiv.lean` | 41 | Exact floor/ceil `mulDiv` inequalities, plus `mulmod_mersenne_exact` and `mulmod_mersenne_single_sub` justifying the bit-exact 512-bit `mulDiv` helper in `tools/run-halmos-symbolic.py`. |
| `ForestRoadMath/AccrualCeiling.lean` | 18 | Universal Gregorian `us30360_feb_two_day_excess_exact`, `us30360Seconds_bilinear_two_day_bound`, `accrualIndex_closeSegment_exact`, `powMulUp_sound`, and unbounded-`n` `pik_ceiling_sound` (exponentiation-by-squaring, migration cutoffs, and calendar-month stub absorption). |
| `ForestRoadMath/VaultFeeHWM.lean` | 14 | Depositor-favorable fee and share rounding (`<= 1 wei`), deposit dollar-hurdle preservation, 3-step nonlinear withdraw HWM monotonicity, `LossProtectionLib.sync`, zero double-charging on watermarked gains, and multi-step trace monotonicity. |
| `ForestRoadMath/YieldNetworkAccounting.lean` | 16 | `floorFactorAt` bounds, `simulate_eq_checkpoint`, `checkpoint_idempotent` aligned to `_applyIntervalStep`, unbounded multi-user floor conservation and `reservedSubsidyObligationUsdc` solvency under zero-loss-event scope, inductive per-step `AllClaimsCovered` escrow solvency across arbitrary claim orders, and `CRV-YN5-03` `_retireExitedYield` full/partial exit conservation with explicit non-underflow bounds. |
| **Total (`AxiomCheck.lean`)** | **89** | **879 kernel declarations audited via Lean `4.14.0` kernel `Environment`; `0` `sorry`; `0` custom axioms (`{"propext":79,"Quot.sound":69,"Classical.choice":1}`).** |

- **Provenance locking (`formal/lean/PROVENANCE.json`):** `12/12` Solidity/runner file and line-range SHA-256 digests are mechanically checked on every build so any drift in modeled production code fails closed.
- **Differential fuzz binding (`contracts/test/formal/LeanMathDifferential.t.sol`):** `11/11` tests executed **20,011 runs** (`--fuzz-runs 2000` plus an explicit `2025-03-31 -> 2025-08-30` regression) comparing the Lean formulas directly against live compiled Solidity bytecode with **0 divergences**. (During development, differential fuzzing caught an early modeling mismatch in draft Lean tier constants vs live `1400/1300/1200` bps in `YieldNetworkVaultMath.sol:31-33`, which was corrected and SHA-256 pinned.)

## Phase 3: Continuous CI Enforcement

Both proof layers are wired into `.github/workflows/ci.yml` on `main` (`30ead8da`):

- **`lean-math` job (path-gated):** Installs SHA-256-verified Elan `v4.5.0` and Lean `4.14.0`, runs `lake build`, verifies all 12 SHA-256 provenance locks, and runs the direct Lean kernel `Environment` audit (`node formal/lean/check-provenance.mjs --with-lean`). Verified **PASS** in live hosted CI Run `50370054079`.
- **`symbolic` job:** Executes all 9 Halmos real-bytecode suites plus `tools/check-symbolic-vacuity.mjs` (`7/7` mutation counterexample gate).

## Methodology Limits & Honest Boundaries

- **Internal machine-checked engineering review:** This verification was authored and adversarially audited internally by Forest Road engineering. Although SMT solvers and the Lean `4.14.0` kernel check every theorem mechanically without trusting prose, this program complements rather than replaces independent third-party human audits.
- **Residual formal scope (Phase 4 candidate):** Full multi-contract bytecode composition (real `SafeERC20` transfers across `MintRedeemController.mint`/`redeem`, live cross-contract `DefaultManager.realizeLoss` / `ReserveManager.ratifyAndOpen` orchestration, universal sum-over-mapping invariants across all 13 ERC-7201 storage namespaces, and formal bytecode-to-Lean translation validation) is documented in `docs/formal-methods-amenability.md` and scoped for optional Phase 4 whole-contract verification (Certora CVL 2 / Kontrol).
- **Outside mathematical proof:** Exogenous USDC custody loss or issuer blocklisting, off-chain attestation truthfulness (`IAttestationOracle`), legal enforceability of credit facilities, and governance/guardian key security lie outside any smart-contract proof. Forest Road Vault should never be described as "completely formally verified."
