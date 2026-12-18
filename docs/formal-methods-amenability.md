# Formal methods: proved properties and limits

**Status:** current engineering assessment and release-gate specification (updated 18 December 2026;
audited LMV Stage 2 candidate `ee9b228a` live on Ethereum mainnet 6 December 2026; YieldNetworkVault
v5.0 live on Ethereum mainnet 16 December 2026).

CLAUDE.md §1.5 names the loss cascade and backing invariant as candidates for symbolic
or SMT-based checking. Forest Road Vault now pairs real-bytecode Halmos 0.3.3 symbolic proofs across
9 suites (62 properties, 2,813 paths, zero truncated loop bounds, `bounds: []`) with self-contained
Lean 4.14.0 algebraic proofs (89 public theorems, zero `sorry`, zero custom axioms) and Foundry
differential fuzz binding (11 tests, 20,011 runs) for the core credit, accrual, vault-fee,
settlement, and YieldNetworkVault math libraries. This document states exactly what those artifacts
prove and, equally importantly, what they do not.

Nothing in this repository should be described as "the whole protocol is formally verified."

---

## 1. CI gates

Two CI jobs enforce the formal math verification layer:

1. **Real-bytecode Halmos symbolic job (`symbolic`)**: pins Halmos `0.3.3` and runs all 9 symbolic
   suites via `python ../tools/run-halmos-symbolic.py` (which adds recursive linked-library
   resolution plus exact bit-preserving SMT simplifications for OpenZeppelin `Math.mulDiv`,
   `Math.min`, and `Math.max`), followed by the isolated anti-vacuity mutation gate
   `node tools/check-symbolic-vacuity.mjs`.
   - `check_`-prefixed functions are intentionally ignored by ordinary `forge test`.
   - Every new symbolic suite includes companion `test_witness_*` Foundry tests proving that every
     `check_*` precondition is non-vacuously satisfiable.
   - Any failure, timeout, truncated loop bound, or unkilled vacuity mutation fails the `symbolic` job.
2. **Path-gated Lean 4 algebraic proof job (`lean-math`)**: triggered when `contracts/**`,
   `formal/lean/**`, `tools/run-halmos-symbolic.py`, `tools/ci-contract-changes.mjs`, or
   `.github/workflows/**` changes. Installs SHA-256-verified Elan `v4.5.0` and pinned `Lean 4.14.0`
   from `formal/lean/lean-toolchain` (zero external packages) and runs
   `node formal/lean/check-provenance.mjs --with-lean`, checking `lake build`, full `#print axioms`
   audit across every public theorem, zero `sorry` / custom axioms, and exact SHA-256 provenance
   against modeled Solidity and runner sources.

---

## 2. Real-bytecode Halmos 0.3.3 theorem ledger (9 suites, 62 properties)

All 62 symbolic properties execute compiled Solc `0.8.30` bytecode with zero failures, zero
truncated loop bounds (`num_bounded_loops == 0`, enforced fail-closed by
`tools/run-halmos-symbolic.py`), and zero dynamic-parameter bounds (`bounds: []`, 2,813 explored
paths total). All 54 new properties have passing concrete Foundry witnesses (`14` witness tests
across the 6 new suites), and `tools/check-symbolic-vacuity.mjs` injects `7` deliberate mathematical
bugs directly into isolated temporary copies of `contracts/src/` across all 6 new suites and confirms
Halmos produces a concrete `[FAIL]` + `Counterexample:` model for `7/7`.

### 2.1 Core reserve and protocol transition suites (baseline 3 suites, 8 properties)

- **`BackingSymbolic`** (`contracts/test/symbolic/BackingSymbolic.t.sol`, 5 properties, `bounds: []`):
  Deploys shipped `MintRedeemController` and `ReserveManager` implementations through ERC-1967
  proxies for 4 properties (idle-to-deployed funding plus fee capitalization; aggregate USDfr loss
  burn; principal repayment, interest recognition, and yield mint; principal write-down paired with
  loss burn), proving `USDfr.totalSupply() <= ReserveManager.totalBackingValue()`, view agreement,
  custody bounds, and `totalBacking == idle + deployed`. The 5th property proves the full 256-bit
  user mint/redeem induction lemma (`supply <= backing => supply + x - y <= backing + x - y`).
- **`CascadeSymbolic`** (`contracts/test/symbolic/CascadeSymbolic.t.sol`, 1 property, `bounds: []`):
  Proves full 256-bit loss-split conservation (`absorbed + covered + depositorLoss == loss`), layer
  capacity bounds, and strict waterfall ordering matching `DefaultManager.realizeLoss` (ADR-0035).
- **`ReserveIncidentSymbolic`** (`contracts/test/symbolic/ReserveIncidentSymbolic.t.sol`, 2 properties,
  `bounds: []`): Executes real `ReserveIncidentLib` arm/close bytecode, proving monotonic incident IDs,
  evidence-hash persistence, and replay-protection preservation.

### 2.2 Smart-contract math library suites (6 new suites, 54 properties)

| Suite (`contracts/test/symbolic/`) | Target `contracts/src/` libraries | Properties | Key proved real-bytecode properties | Vacuity mutation killed |
|---|---|---:|---|---|
| `AccrualMathSymbolic.t.sol` | `AccrualMath`, `AccrualIndex`, `AccrualSegments` | 15 | Monotonicity of `earnedInterest` in basis, rate, and time (Actual/360 and Actual/365); `linearEarned` bounds and `linearDelta` exact telescoping; `periodAmount` cap, grid multiple, and monotonicity; `periodAmountLinearized` exact endpoint match; `AccrualIndex` `addRate`/`removeRate` conservation, checkpoint splitting over rate and time, and `closeSegment` exact recovery across all 7 coprime mod-7 residue classes; `AccrualSegments.plan` uncapped and capped bounds including `H-1/H` boundary insertion and exact `capHit` minimality | `accrual-math-omit-cap`: removing cap clamp in `AccrualMath.periodAmount` killed with concrete counterexample (`basis2=0x64`, `cap=0`) |
| `CivilDate30360Symbolic.t.sol` | `CivilDate30360` | 12 | Exhaustive Howard Hinnant Gregorian bijection (`daysFromCivil(civilFromDays(z)) == z` and inverse) over all 84,371 days in `1970..2200`; NASD US 30/360 `+2` day excess forward (`Feb 27 -> Mar 1 == 4` attained, `Feb 29 -> Mar 1 == 1`) and backward; Jan 30->31 zero-nominal day and full-day sub-day window (including next-day midnight boundary); `us30360Seconds` sub-day `+2 days` upper bound varying start and end across all 86,400 UTC seconds; monthly EOM leap/non-leap `nextDate` roll and quarterly/semi-annual/annual/7d cadences; uncapped and capped depth-3 exhaustive `planThirty360` binary search (`capHit` exact minimality) | `civil-date-omit-d2-31-rule`: omitting `d2 == 31 && d1 == 30` rule in `us30360Days` killed on Jan 30 (`startRemLow=0`, `endRemLow=1`) |
| `VaultFeeAndStreamSymbolic.t.sol` | `VaultFeeMath`, `VaultStreamLib`, `LossProtectionLib` | 10 | Zero performance fee at or below hurdle; above-hurdle depositor-favorable performance-asset bps bound (`performanceShares` rounding with symbolic denominator is proved universally in Lean 4 and differential-fuzzed); `isDegenerate` boundary conditions (`< par/100` collapsed rate, `>= 3x` stranded yield); `adjustForAssetFlow` deposit and withdraw never setting HWM below marked rate, asset carry, or pro-rata carry (`newHwm * effBefore >= hurdleBefore * shareUnit`); `VaultStreamLib.unvested` monotonicity in time and amount, cap conservation, and `notify`/`setPeriod` never extending an active deadline; `LossProtectionLib.sync` exact ceil HWM bump and zero-supply no-op | `vault-fee-ceil-rounding`: flipping `VaultFeeMath.calculate` performance assets from `Floor` to `Ceil` killed (`markedAssets=0xd3c21bcecceda1000009`) |
| `SettlementAndRoundingSymbolic.t.sol` | `SettlementLiquidityLib`, `ReserveRoundingLib`, `DefaultReliefLib`, `PastDueReliefIndex` | 6 | `SettlementLiquidityLib` qualified-cash cap (`available <= idle`), unseasoned primary inflow exclusion, protocol receipt immediate qualification, LIFO unseasoned outflow ordering, and full post-cooldown release; `ReserveRoundingLib.consumeBurn` single-use replay rejection; `PastDueReliefIndex` single-episode, cross-epoch two-loan aggregation, and close; `DefaultReliefLib.pending` junior absorption, executable vault-asset cap, and exact `prepare()` cache equivalence | `reserve-rounding-allow-replay` (`r.ready = true` killed, `amount=1`) and `default-relief-drop-executable-cap` (`Math.min -> Math.max` killed) |
| `MixedInterestSymbolic.t.sol` | `BridgeMixedInterestLib`, `WaterfallAccrualLib` | 4 | `BridgeMixedInterestLib` `setCashDue` and `setPikDue` strict monotonicity and exact aggregate `min(cashDue, effectivePik)` tracking; `clearPreparedOrigination` commitment rotation preventing stale-hash replay; `WaterfallAccrualLib.pendingLegacyPik` two-sided bounds (`coupon < 1e12` vs `>= 1e12`) | `mixed-interest-flip-aggregate-min`: flipping `<` to `>` in `_aggregate` killed (`cashDue=0x70000000`, `pikDue=0x40000000`) |
| `YieldNetworkLeavesSymbolic.t.sol` | `YieldNetworkVaultMath` | 7 | `floorFactorAt` monotonicity, `maxFloorFactor` upper bound, and strict tier slope ordering (`14% > 13% > 12%`); `settleUserAt` exact `cumReq18`, `cumActSigned18`, and `owedUsdcSnapshot` conservation across symbolic balances, floor factors, and signed yield deltas (zero-loss-event path); `reservedSubsidyObligationUsdc >= previewUserShortfall.totalAccruedUsdc` across symbolic floor factors, principals, and `NEW-01` negative-yield drawdowns (`accNetYieldPerShare < maxAccNetYieldSeen`) | `yield-network-halve-neg-yield-reserve`: halving `negYieldReserveUsdc` killed (`prevOwedUsdc=1`, `yieldDropWad=0x1c9c380`) |

---

## 3. Lean 4.14.0 algebraic proofs & differential binding (`formal/lean/`)

Properties involving unbounded loops (`AccrualCeiling.pik` exponentiation by squaring over arbitrary
`n` periods, multi-user sums over arbitrary `List UserState`), arbitrary-century Gregorian calendar
arithmetic, or multi-step nonlinear `Math.mulDiv` composition are proved algebraically in pure
Lean `4.14.0` (`Init` only, zero external packages).

### 3.1 Theorem ledger (4 modules, 89 public theorems, zero `sorry`, zero custom axioms)

Verified mechanically via `lake build` and `node formal/lean/check-provenance.mjs --with-lean`:
all **89/89** public theorems pass `#print axioms` using ONLY standard Lean 4 core axioms
`{"propext": 79, "Quot.sound": 69, "Classical.choice": 1}` (1 theorem uses standard
`Classical.choice`, zero `sorryAx`, zero `Lean.ofReduceBool`, zero custom axioms), bound by **12**
exact full-file and line-slice SHA-256 entries in `formal/lean/PROVENANCE.json`.

| Lean module (`formal/lean/ForestRoadMath/`) | Theorems | Modeled production code | Principal proved theorems |
|---|---:|---|---|
| `MulDiv.lean` | 41 | OpenZeppelin `Math.mulDiv` (`Floor`/`Ceil`), `Math.ceilDiv`, `AccrualCeiling._mulUp`, `tools/run-halmos-symbolic.py:360-436` | `floor_add_sub_floor_le_ceil`, `nested_floor_migration_bound`, `mulDivCeil_sub_mulDivFloor_le_one`, `list_sum_div_le_div_sum`, `mulUp_comp_bound`, `mulDivFloor_le_mulUp_of_factor_ge`, `mulmod_mersenne_exact`, `mulmod_mersenne_single_sub` (formally proving the 512-to-256-bit Mersenne `MULMOD` rewrite and single-subtraction normalization used in `tools/run-halmos-symbolic.py`) |
| `AccrualCeiling.lean` | 18 | `AccrualCeiling.sol:42-106`, `AccrualMath.sol:81-101`, `AccrualIndex.sol:57-128`, `CivilDate30360.sol:67-192` | `us30360_feb_two_day_excess_exact` (universal across all valid Gregorian dates `(y1, m1, d1) <= (y2, m2, d2)` in history) and tightness witness `us30360_feb_two_day_excess_attained` (`2025-02-27 -> 2025-03-01`); `us30360Seconds_bilinear_two_day_bound`; `accrualIndex_closeSegment_exact` (unbounded `Nat`); strong-induction `powMulUp_sound`; `single_simple_step_le_factor`; `stepFactor_mul_febFactor_dominates`; unbounded-`n` `pik_ceiling_sound` covering migration cutoffs, `n` compounded coupons, US 30/360 Feb-crossing factors, and final stubs (including unused-step stub absorption for multi-31-day calendar-month schedules) |
| `VaultFeeHWM.lean` | 14 | `VaultFeeMath.sol:50-207`, `LossProtectionLib.sol:82-107` | `fee_zero_at_or_below_hurdle`, `fee_depositor_favorable_bps`, `feeShares_depositor_favorable` (non-underflowing domain `feeAssets <= markedAssets`), `vaultFee_one_wei_rounding_bound` (`<= 1 wei` per conversion), `adjustForAssetFlow_deposit_bounds` + `no_spurious_fee_after_deposit`, 3-step nonlinear `adjustForAssetFlow_withdraw_never_lowers_hwm` (`oldHwm <= newHwm`), `lossProtectionSync_hurdle_conservation`, `no_double_charge_on_watermarked_gains`, and inductive `multi_step_nonDeposit_trace_hwm_monotone` |
| `YieldNetworkAccounting.lean` | 16 | `YieldNetworkVaultMath.sol:22-43, 185-223, 474-627, 665-730, 813-843` | `floorFactorAt_monotone`, `floorFactorAt_le_max`, `simulate_eq_checkpoint`, `checkpoint_idempotent` (stationary non-zero accounting indices), unbounded multi-user `multi_user_floor_conservation`, multi-user `multi_user_reserved_upper_bounds_all_owed` (covering positive/negative `NEW-01` yield drawdowns and arbitrary user settlement orderings under zero-loss-event scope), per-step inductive `escrow_solvency_arbitrary_claim_order` (`AllClaimsCovered`), and `CRV-YN5-03` `full_exit_retire_conserves_shortfall_exact` + `partial_exit_retire_positive_preserves_unpaid_exact` (with explicit non-underflow bounds under `activeClaimed <= cumReq`) |

### 3.2 Foundry differential binding (`contracts/test/formal/LeanMathDifferential.t.sol`)

Because Lean 4 proves theorems over mathematical models (`Nat`/`Int`) rather than EVM bytecode,
`contracts/test/formal/LeanMathDifferential.t.sol` runs 11 differential fuzz and regression suites
directly against unmodified compiled Solidity bytecode (`20,011` local runs at `--fuzz-runs 2000`,
zero divergences), checking bit-exact agreement for `AccrualCeiling.pik` (Actual/360, Actual/365,
`rateBps == 0`, `nextCapitalization == 0`, and real `CivilDate30360.nextDate` calendar-month
schedules including `2025-03-31 -> 2025-08-30`), `CivilDate30360` (independent Gregorian/leap/EOM,
`us30360Days`, and `us30360Seconds` including `spanDays == 0`), `AccrualIndex.closeSegment`,
`VaultFeeMath.calculate` (nonzero `managementFeeBps`/`elapsed`, distinct `performanceMarkedAssets`,
zero-supply/zero-HWM/zero-marked edges), `VaultFeeMath.adjustForAssetFlow` (deposit and withdraw
with nonzero `uncheckpointedGain`), `LossProtectionLib.sync` (positive and zero supply),
`YieldNetworkVaultMath.floorFactorAt`, 3-user `reservedSubsidyObligationUsdc` vs live `settleUserAt`
with heterogeneous per-user `yieldIndexPaid`, active `simulateGlobalCheckpoint == checkpointGlobal`
equivalence and stationary-spot idempotence, and live `executeWithdraw` (`_retireExitedYield`) full
and partial exit conservation.

---

## 4. Explicit trust boundaries and what is NOT proved

This verification package proves core library arithmetic and isolated transitions; it is NOT a
whole-contract or whole-protocol formal equivalence proof. Explicit residual boundaries:

1. **Lean-to-EVM semantic gap:** Lean 4 operates on unbounded mathematical `Nat`/`Int` models.
   EVM `uint256`/`uint64` overflow reverts, storage-slot packing, ABI encoding, `delegatecall`
   routing, and compiler codegen are NOT proved by Lean 4; they are guarded by `PROVENANCE.json`
   SHA-256 pinning, real-bytecode Halmos checks, and `LeanMathDifferential.t.sol` fuzzing.
2. **Whole-contract SafeERC20 and multi-contract composition:**
   - In `BackingSymbolic`, canonical USDC and USDfr are minimal exact token models, and the user
     mint/redeem path is proved as a 256-bit arithmetic induction lemma rather than symbolic
     SafeERC20 execution.
   - `CascadeSymbolic` proves a pure arithmetic model of `DefaultManager.realizeLoss` rather than
     executing `realizeLoss` bytecode directly.
   - `VaultFeeMath.managementFeeAssets` calls Solady `FixedPointMathLib.powWad`; the Lean and
     Halmos fee theorems take `managementAssets` as an input or evaluate at `elapsed == 0` and do
     not formally prove `powWad`'s transcendental approximation error. Likewise, Halmos proves
     `VaultFeeMath.calculate` performance-asset bps rounding on real bytecode while nonlinear
     symbolic-denominator `performanceShares` Floor rounding is proved universally in Lean 4
     (`feeShares_depositor_favorable`) and differential-fuzzed across live bytecode.
   - `AccrualCeiling.pik` assumes the protocol calendar-month schedule invariant enforced by
     `AccrualLoans` (`anchor == CivilDate30360.anchorDayOf(firstEnd)`).
   - `YieldNetworkAccounting.lean`'s `multi_user_reserved_upper_bounds_all_owed` and
     `YieldNetworkLeavesSymbolic.t.sol`'s `settleUserAt` proofs apply to the zero-loss-event path
     (`$.lossEvents.length == 0`, i.e., `lossScaleWad == 1e18` with no Layer-3 burnLoss epoch
     replay); Layer-3 `_applyLossScaling` and multi-epoch replay remain verified by Foundry unit,
     invariant, and fork tests.
   - `YieldNetworkAccounting.lean`'s `checkpoint_idempotent` models `_applyIntervalStep` via an
     explicit stationary-spot contract with non-zero accounting indices rather than symbolically
     executing external `sUSDfr` calls.
   - `tools/run-halmos-symbolic.py` patches Halmos `0.3.3` with exact algebraic simplifications
     (`mulmod_mersenne_exact` and `mulmod_mersenne_single_sub` are machine-checked in Lean 4; the
     Z3 AST pattern matchers and `cvc5-int`/`yices` solver invocations remain part of the trusted
     computing base).
3. **Non-mathematical and operational trust boundaries:**
   - Exogenous canonical-USDC custody loss is outside the backing preservation theorem;
     `reconcileIdleUSDC` reveals under-backing and triggers incident response and loss recognition.
   - Off-chain attestation truth, borrower legal enforceability, Safe signer operational security,
     timelocked upgrade governance, and keeper liveness are outside mathematical proof.

These boundaries are why the repository retains heavy stateful invariants
(`test/invariant/*.t.sol`), fork suites, static-analysis gates, deployment rehearsals, and
independent external audits alongside the formal math proofs.

---

## 5. Complementary stateful evidence

`test/invariant/BackingFocusedInvariants.t.sol` remains the narrow, deep search over the
real composed credit system at the heavy profile. Wider credit, token-layer, queue, and Yield
Network invariant suites exercise multi-contract composition.

The correct assurance statement is therefore:

> Core reserve transitions, loss cascade arithmetic, reserve-incident identity lifecycles, and six
> production math library suites (`AccrualMath`/`AccrualIndex`/`AccrualSegments`,
> `CivilDate30360`, `VaultFeeMath`/`VaultStreamLib`/`LossProtectionLib`,
> `SettlementLiquidityLib`/`ReserveRoundingLib`/`DefaultReliefLib`/`PastDueReliefIndex`,
> `BridgeMixedInterestLib`/`WaterfallAccrualLib`, and `YieldNetworkVaultMath`) have 62 passing
> real-bytecode Halmos 0.3.3 symbolic properties (`2,813` paths, `num_bounded_loops == 0`,
> `bounds: []`, 14 Foundry non-vacuity witnesses, 7/7 mutation counterexamples); nonlinear `Math.mulDiv`, unbounded-period
> `AccrualCeiling.pik`, multi-step HWM, and unbounded multi-user Yield Network solvency properties
> have 89 Lean 4.14.0 theorems (standard Lean axioms only, zero `sorry`, zero custom axioms, 12
> SHA-256 provenance bindings, and 20,011 Foundry differential fuzz runs across 11 tests). Composed
> multi-contract execution with real SafeERC20 and external token/oracle boundaries remains
> verified by heavy stateful, fork, and external audit campaigns rather than whole-protocol formal
> equivalence.
