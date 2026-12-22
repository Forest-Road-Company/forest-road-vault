# Core Smart-Contract Math Formal Verification (Halmos 0.3.3 + Lean 4.14.0) (18 December 2026)

## Result

Forest Road completed an internal machine-checked formal mathematical verification program across the deployed Ethereum V2 core accounting libraries and `YieldNetworkVault v5.0` math library (`PR #195`, commit `30ead8da`, followed by independent review remediation on 18 December 2026), paired with continuous CI enforcement.

Within this strictly scoped live production smart-contract math boundary:

- **0 mathematical bugs or counterexamples** were discovered in any deployed contract (`0` changes to `contracts/src/`).
- **68 of 68 real-bytecode Halmos `0.3.3` symbolic properties PASS** across **9 suites** (`3,122` paths verified green in live hosted CI Run `50397580468` via our patched Halmos `0.3.3` runner `tools/run-halmos-symbolic.py` with `cvc5-int`, fail-closed `num_bounded_loops == 0`, `bounds: []`, `0` failures, `0` timeouts), backed by the in-repo wrapper soundness gate (`tools/test-halmos-wrapper-soundness.py`: `0` failures, `6/6` seeded wrapper bug controls caught in hosted CI), **14 of 14 concrete non-vacuity witness tests**, and **10 of 10 vacuity-gate mutations killed** with concrete counterexamples in isolated temporary copies of `contracts/src/`.
- **89 of 89 Lean `4.14.0` algebraic theorems PASS** (`879` kernel declarations across `5` modules audited directly via the Lean `4.14.0` kernel `Environment`, `0` `sorry`, `0` custom axioms, `0` unsafe/opaque/extern bypasses, standard axioms `propext`/`Quot.sound`/`Classical.choice` only), locked via **12 SHA-256 + line-range provenance bindings** (`formal/lean/PROVENANCE.json`) and cross-checked against compiled Solidity bytecode via **14 Foundry differential fuzz and regression tests** against a line-by-line verified Solidity transcription of the Lean definitions (**22,003 local runs** at `--fuzz-runs 2000`; **11,267 CI runs** at `foundry.toml`'s default `1,024` runs; **0 divergences**).
- **Review & remediation history:** 8 internal adversarial proof-audit rounds (`0 C / 0 H / 0 M / 0 L`) were followed by an independent internal proof review on 18 December 2026 that confirmed `0` bugs in live `contracts/src/`, clean Lean `4.14.0` proofs, and sound Halmos wrapper arithmetic while flagging `4` coverage/CI Medium findings (`M-2` both-ends-February EOM rule, `M-3` `CivilDate30360.advanceDate`, `M-7` `WaterfallAccrualLib.planLegacyPik`, and `M-9` hosted `VaultFeeAndStreamSymbolic` timeout in earlier Run `50370054079` where `44` properties passed before `1` timed out at the prior `15s` assertion limit and `17` were skipped) plus `11` Low coverage/disclosure items. All `4` Mediums, the in-repo wrapper soundness test (`M-1`), the `AccrualMath_BasisTooLarge` boundary test (`L-1`), and the scope disclosures (`M-4`, `M-6`, `M-8`, `L-1`..`L-8`) were remediated in code and verified in CI (independent recheck pending).

## Beyond testing: what this program adds

Tests and audits are the usual standard for smart contracts. Forest Road does both, then adds mathematical proof. A test checks the examples someone thought to try. A proof covers **every** input in its stated range, and a machine checks each step.

| Layer | What was done | Result |
| --- | --- | --- |
| Proofs on compiled contract code | 68 properties across 9 suites, 3,122 execution paths | 68 of 68 pass |
| Algebraic proofs in Lean | 89 theorems, including results for any number of users or periods | 89 of 89 pass, no gaps or added assumptions |
| Proofs of connected transactions | Three redemption-to-loss sequences, described below | Every end state in range proved |
| Second solver | cvc5 rechecked every solver decision in those sequences | All agree |
| Deliberate bugs | 33 controls that run the checks on code altered to be wrong: 10 in the published suites, 23 for the sequences | 33 of 33 caught |
| Separate second review | Recalculated the money movements at 12,126 recorded steps and confirmed that the proved paths cover every input in range | All match, no accounting error found |
| Compiled code compared with the Lean definitions | 22,003 randomized local runs | 0 differences |
| External stress testing by Corrovera | 1,378,304 calls, including 2,048 on a fork of live Ethereum ([brief](/docs/audit/2026-12-14-core-verification-brief-corrovera)) | 0 reverts, 0 Critical, High or Medium accounting defects |

The deliberate bugs matter as much as the proofs. They show that the checks fail when the code is wrong.

### Following the money across transactions (21 December 2026)

The hardest accounting question in a credit protocol is what happens when one event changes the starting point for the next. Forest Road proved this for its loss protection: a holder redeems while a loan is impaired, first-loss protection absorbs part of the cost, and the loan later takes a loss.

Across every input in the tested range, the proofs show that:

- **Protection used by the redemption is not charged again by the later loss.** It is credited against that loss, up to the loan's recorded impairment and the size of the loss. Any unused credit stays on the books.
- **Every balance carries forward exactly.** The five first-loss balances left by the redemption are the ones the later loss draws on. Lean proves that none falls below zero or rises above its opening balance, and that together they equal the opening total less the amount drawn.
- **The order of losses holds.** First-loss protection is used before the shared reserve, and the shared reserve before senior capital.
- **Partial releases and repayments do not break it.** The same results hold when either happens between the redemption and the loss.

The three sequences reached 339, 339 and 843 distinct end states. The largest alone took 141,599 solver decisions. Each end state was also replayed as a concrete example in Foundry. A separate second review, by a reviewer who did not write the proofs, re-solved the final check for all of them with no failures. It also asked for stricter automatic checks on how the evidence is collected, which Forest Road will complete before publishing the scripts. **No accounting error was found.**

These sequence proofs use the compiled contracts on a test fixture with two loans. They cover set input ranges, one loss, on the first loan, and fixed roles and timing. Full releases, full payoffs and failing protection sources come next. The scripts for this stage are not yet public.

## Phase 1: Real-Bytecode Halmos `0.3.3` Symbolic Proofs

All 9 suites execute against unmodified compiled `solc 0.8.30` (`cancun`, `optimizer_runs = 100`) EVM bytecode via `tools/run-halmos-symbolic.py` (patched Halmos `0.3.3` with `cvc5-int` across all 6 math suites, fail-closed `num_bounded_loops == 0` enforcement, and CI-gated by `tools/test-halmos-wrapper-soundness.py`):

| Suite | Target Libraries / Contracts | Properties | Paths | Result |
| --- | --- | :---: | ---: | :---: |
| `BackingSymbolic` | Core `MintRedeemController` + `ReserveManager` proxy solvency transitions + induction lemma | 5/5 | 214 | PASS |
| `CascadeSymbolic` | 3-layer loss cascade conservation and strict ordering model | 1/1 | 9 | PASS |
| `ReserveIncidentSymbolic` | Reserve custody-loss arm/ratify identity bounds | 2/2 | 4 | PASS |
| `AccrualMathSymbolic` | `AccrualMath`, `AccrualIndex`, `AccrualSegments` | 15/15 | 483 | PASS |
| `CivilDate30360Symbolic` | `CivilDate30360` Gregorian bijection, NASD US 30/360 rules (incl. both-ends-Feb EOM), Feb 2-day excess bound, `nextDate`, `advanceDate`, `planThirty360` binary search | 15/15 | 1,597 | PASS |
| `VaultFeeAndStreamSymbolic` | `VaultFeeMath` (`elapsed == 0` + deposit/withdraw HWM), `VaultStreamLib`, `LossProtectionLib` | 11/11 | 284 | PASS |
| `SettlementAndRoundingSymbolic` | `SettlementLiquidityLib` (`initialize`), `ReserveRoundingLib`, `DefaultReliefLib`, `PastDueReliefIndex` | 6/6 | 165 | PASS |
| `MixedInterestSymbolic` | `BridgeMixedInterestLib`, `WaterfallAccrualLib` (`pendingLegacyPik` + `planLegacyPik` grid/catch-up/reverts) | 6/6 | 90 | PASS |
| `YieldNetworkLeavesSymbolic` | `YieldNetworkVaultMath` single-user leaf functions (`floorFactorAt`, `previewUserShortfall`, `reservedSubsidyObligationUsdc`, `_settleUserAt` accounting) | 7/7 | 276 | PASS |
| **Total** | **Live Ethereum V2 core math + `YieldNetworkVaultMath` v5.0 (hosted CI Run `50397580468`)** | **68/68** | **3,122** | **100% PASS** |

### Anti-vacuity & counterexample controls

A symbolic proof that passes only because its preconditions are impossible provides zero assurance. Every new suite passed three independent anti-vacuity and runner-soundness controls:

1. **In-repo Halmos wrapper soundness gate (`tools/test-halmos-wrapper-soundness.py`):** Validates the patched `Math.mulDiv`/`Math.min`/`Math.max` SMT rewrites and solver-refinement logic in `tools/run-halmos-symbolic.py` (`0` failures, `6/6` seeded wrapper bug controls caught).
2. **Satisfiable concrete witnesses (`contracts/test/symbolic/*.t.sol`):** `14/14` single-point concrete non-vacuity witness tests pass in Foundry while ordinary `forge test` continues to ignore `check_*` functions.
3. **Deliberate math-bug mutation gate (`tools/check-symbolic-vacuity.mjs`):** `10/10` vacuity-gate mutations injected directly into isolated temporary copies of `contracts/src/` (including `Floor` to `Ceil` rounding flips, dropping the US 30/360 `d2 == 31` rule, dropping the both-ends-February EOM rule, omitting `advanceDate` carry, and dropping `planLegacyPik` backlog preservation) produced real Halmos `[FAIL]` verdicts with concrete counterexample models (`0` gate mutations survived; working tree untouched). Additional calendar day-31 mutants (making `d2 == 31` unconditional or dropping `d1 == 31`) are deterministically killed by `LeanMathDifferential.t.sol`.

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
- **Differential fuzz binding (`contracts/test/formal/LeanMathDifferential.t.sol`):** `14/14` tests compare compiled Solidity bytecode against a hand-written Solidity transcription of the Lean definitions (checked line by line against `formal/lean/ForestRoadMath/*.lean`), passing **22,003 local runs** (`--fuzz-runs 2000` plus 3 deterministic regressions covering `2025-03-31 -> 2025-08-30`, both-ends-February EOM pairs, and the `AccrualMath_BasisTooLarge` overflow guard; CI executes **11,267 runs** at `foundry.toml`'s default `1,024` runs) with **0 divergences**. (During development, differential fuzzing caught an early modeling mismatch in draft Lean tier constants vs live `1400/1300/1200` bps in `YieldNetworkVaultMath.sol:31-33`, which was corrected and SHA-256 pinned.)

## Phase 3: Continuous CI Enforcement

Both proof layers are wired into `.github/workflows/ci.yml`:

- **`lean-math` job (path-gated):** Installs SHA-256-verified Elan `v4.5.0` and Lean `4.14.0`, runs `lake build`, verifies all 12 SHA-256 provenance locks, and runs the direct Lean kernel `Environment` audit (`node formal/lean/check-provenance.mjs --with-lean`). Verified **PASS** in live hosted CI Run `50397580468`.
- **`symbolic` job:** Runs `tools/test-halmos-wrapper-soundness.py` (`0.25` scale, `0` failures, `6/6` wrapper controls), executes all 9 Halmos real-bytecode suites (`68/68` properties, `3,122` paths, `0` failures, `0` timeouts with `cvc5-int` `--solver-timeout-branching 100ms --solver-timeout-assertion 60s`), and enforces `tools/check-symbolic-vacuity.mjs` (`10/10` vacuity-gate mutations killed). Verified **PASS** in live hosted CI Run `50397580468`.

## Methodology Limits & Honest Boundaries

- **Internal machine-checked engineering review:** This verification was authored and reviewed internally by Forest Road engineering. Although SMT solvers and the Lean `4.14.0` kernel check every theorem mechanically without trusting prose, this program complements rather than replaces independent third-party human audits.
- **Explicit proof-domain limits (disclosed in `docs/formal-methods-amenability.md`):**
  - Halmos fee checks evaluate at `elapsed == 0`; nonzero-`elapsed` management fees are covered by Lean's fee-share inequalities plus `LeanMathDifferential.t.sol` (Solady `powWad` transcendental error is not formally proved).
  - Halmos `YieldNetworkLeavesSymbolic` checks single-user settlement/reserve leaves; unbounded multi-user solvency is proved in `YieldNetworkAccounting.lean` under zero-loss-event scope (`lossEvents.length == 0`) assuming stored aggregates equal per-user sums, `floorFactorAt` is non-decreasing, and principal/shares are zero or non-zero together.
  - `AccrualMathSymbolic` bounds symbolic bases to `uint128`/`uint96` (the `type(uint256).max / 10_000` `AccrualMath_BasisTooLarge` revert guard is explicitly tested in `LeanMathDifferential.t.sol`); `capHit` minimality proofs fix concrete basis/rate/year; and `SettlementAndRoundingSymbolic` exercises `initialize` only (not live `initializeMonitored`/`initializeLegacy`).
  - All Halmos proofs run on patched Halmos `0.3.3` + `cvc5-int` (`tools/run-halmos-symbolic.py`), whose arithmetic rewrites are checked by Lean 4 and `tools/test-halmos-wrapper-soundness.py`; Z3/cvc5/Yices binaries remain part of the trusted computing base.
- **Residual formal scope (Phase 4 candidate):** Beyond the bounded sequences of 21 December 2026 described above, full multi-contract bytecode composition (real `SafeERC20` transfers across `MintRedeemController.mint`/`redeem`, live cross-contract `DefaultManager.realizeLoss` / `ReserveManager.ratifyAndOpen` orchestration, universal sum-over-mapping invariants across all 13 ERC-7201 storage namespaces, and formal bytecode-to-Lean translation validation) is documented in `docs/formal-methods-amenability.md` and scoped for optional Phase 4 whole-contract verification (Certora CVL 2 / Kontrol).
- **Outside mathematical proof:** Exogenous USDC custody loss or issuer blocklisting, off-chain attestation truthfulness (`IAttestationOracle`), legal enforceability of credit facilities, and governance/guardian key security lie outside any smart-contract proof. Forest Road Vault should never be described as "completely formally verified."
