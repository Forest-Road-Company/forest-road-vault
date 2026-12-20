# Invariant Specification, Forest Road Vault

**Audience:** external auditors and reviewers. **Status (updated 20 December 2026):** the
invariants below are encoded as stateful fuzzing (Foundry) with handlers and hold at the
configured run counts (`heavy` profile: 10k fuzz runs; invariants runs ≥ 512, depth ≥ 256); the
core credit, accrual, vault-fee, settlement, backing, cascade, and YieldNetworkVault math layers
additionally carry 68 real-bytecode Halmos 0.3.3 symbolic proofs across 9 suites, 89 zero-`sorry`
Lean 4.14.0 algebraic theorems, and 14 Foundry differential fuzz/regression tests. This document
covers live Ethereum V2 through LMV Stage 2 (6 December 2026), `FRV-30360-01` (US 30/360 accrual)
and `FRV-YN-STEP0-01` (`sUSDfr.accountingIndices()`, 13 December 2026), and standalone
`YieldNetworkVault` v5.0 Option A (deployed 13 December 2026; `FRV-YN-EXEMPT-02` Phase 2 live 20
December 2026). It is the protocol's **safety spec**,
mapping each core safety property to (a) the mechanism that enforces it on-chain and (b) the
named test(s) that prove it.

Run: `FOUNDRY_PROFILE=heavy forge test` (from `contracts/`). Ethereum V2 is also
rehearsed against canonical Ethereum-mainnet USDC and the exact deployed proxy addresses on forks.

> Convention: an invariant is a property that must hold **across all reachable states**.
> If one cannot be made to hold: that is a genuine-problem STOP. We surface it rather
> than weaken the assertion.

---

## 1. Backing invariant (ADR-0012)

**Property.** `USDfr.totalSupply()` ≤ backing value, where backing is accounted canonical USDC at
par plus outstanding deployed value, including earned cash and PIK interest recognized by the
continuous-accrual ledger. Ethereum V2 has no generic reserve-asset registry or reserve-instrument
mark.

One bounded exception is disclosed rather than hidden: after all three loss-bearing layers are
fully exhausted, sub-USDC-unit interpolation can leave a remainder smaller than one USDC base
unit. The resulting interlock closes minting and value-sensitive exits until an exact
recapitalization restores the inequality. A funded, rate-limited worker operates that correction.

**Enforcement.** User mints atomically pull canonical USDC before minting USDfr.
Origination fees are capitalized only when principal is deployed. Continuous accrual updates the
aggregate recognized claim from a frozen basis; repayment and PIK-capitalization checkpoints
remove accrued value as they post the corresponding receipt or principal without counting it
twice. Repayments atomically pull the attested payer's USDC before reducing principal or routing
interest. Every supply-increasing path asserts backing after the mint; write-downs are atomically
paired with the loss-cascade burns. Direct USDC donations never become recognized backing:
`recognizedBackingValue()` dynamically nets any physical USDC custody shortfall
(`idleCustodyShortfall()`), and permissionless `reconcileIdleUSDC()` emits an observational
event (`IdleUSDCObserved`) without inflating recorded custody.

**Tests and symbolic checks.** `invariant_backing_supplyNeverExceedsBacking`
(CreditInvariants, TokenLayerInvariants), `invariant_backing_holdsThroughQueueTraffic`
(RedemptionQueueInvariants), `invariant_supply_fullyAccounted`, and the five Halmos
properties in `test/symbolic/BackingSymbolic.t.sol`. Four execute the real
controller/reserve implementations through proxies; the user mint/redeem equal-delta
identity is a full-domain arithmetic lemma bound to production by unit, fork and
differential stateful tests.

## 2. Value conservation in the waterfall

**Property.** Every unit of earned or received interest is fully and correctly allocated:
`protocol fee + senior leg + withheld == gross interest` (`WaterfallEngine.sol:34-42`). `withheld`
is non-zero whenever interest is retained as backing rather than minted (for example under the
headroom clamp or senior-impairment fee withholding, each emitting its own log event); nothing is
destroyed or lost. Posting a receipt or capitalizing PIK removes the matching accrued value, and the
principal leg reduces deployed principal exactly. Nothing is recognized twice; senior (`sUSDfr`) is
never subordinated to junior (curator).

**Enforcement.** The accrual engine applies the interest split continuously, and materialization
delivers each authorized leg once. `_routeInterest` applies the same economics at receipt.
`distribute` consumes a single-use `PaymentReceived` attestation committing to
the exact facility, payment id, payer, interest, principal and next due date, then pulls
the exact USDC amount. Ethereum V2 has no DSRA. Performance/management fees mint
`sUSDfr` shares and therefore do not alter this cash-conservation equation.

**Tests.** `invariant_waterfall_conservesValue`, `invariant_reserves_and_pools_reconcile`, the
continuous-accrual reference-model campaigns and the long randomized checkpoint-drift tests.

## 3. Loss-cascade ordering (three-layer)

**Property.** Losses absorb **curator first-loss → sGROVE backstop → sUSDfr depositor
principal**, in that order, never skipping or inverting a layer.

**Enforcement.** `DefaultManager.realizeLoss` consults the layers in fixed sequence:
`curator.absorbLoss` (layer 1) → `sGrove.coverShortfall` on the residual (layer 2, with a
strict `received == covered` equality check; audit R1 fix L) → depositor burn on what
remains (layer 3), then the write-down is paired atomically with the burns so the backing
assertion never observes an intermediate violation. Loss allocation itself (`DefaultManager.realizeLoss`,
`AttestationOracle.consume`, `absorbLoss`, `coverShortfall`, `burnLoss`, and
`recordPrincipalWritedown`) is **never pausable**, so any already-accepted `LossRealized` fact
remains executable; submitting a **new** `LossRealized` attestation through
`AttestationOracle.attest` requires `AttestationOracle` to be unpaused (`whenNotPaused`).

**Tests and symbolic checks.** `invariant_cascade_orderingHolds`,
`invariant_curator_subordinationRespected`, and the nine-path Halmos arithmetic proof in
`test/symbolic/CascadeSymbolic.t.sol`.

## 4. NFT mint gate

**Property.** A Loan NFT cannot mint unless **all** required attestation kinds for its
class are satisfied AND on-chain conditions hold; escrow release is contractually
conditioned on the NFT's existence.

**Enforcement.** `ClaimBridge.originate` iterates the class's
`requiredMintAttestations` bitmask and requires each kind satisfied for the new
`tokenId`. Credit terms, valuations, payments, defaults, cures, amendments and realized
losses are payload-bound; high-value facts require **m-of-n ≥ 2** signatures. Funding
uses the signed recipient and exact principal. Receivable masks include `CreditIssued`,
so documentary facts without matching signed terms cannot mint.

**Tests.** `invariant_mintGate_neverBypassed`.

## 5. Redemption queue

**Property.** The queue never distributes more than available liquidity; FIFO ordering
holds; no double-claim.

**Enforcement.** Epoch FIFO by `requestId`; `head` advances only on a full fill;
settlement is bounded by a snapshotted budget: the aggregate redemption rounds down and stays within
the remaining budget, earlier fills receive their individual floored quotes, and the final selected
fill receives the residual whole base units of the batch receipt (at most `n − 1` raw wei across an
`n`-fill batch). `assetsClaimable` is zeroed before transfer (no double-claim). Admission enforces
the configurable `minRedemptionValue` floor (`1 USDfr` as of block `26,584,271`; timelocked
governance may adjust or disable this admission floor, including setting it to `0`), distinct from
the non-configurable zero-distribution settlement guard that reverts rather than consuming an epoch
when queued requests would distribute zero (audit R2 A1; anti-DoS).

**Tests.** `invariant_queue_fifoHolds`, `invariant_queue_internalAggregateMatchesItems` (scoped to
queue-mediated flows; direct unsolicited ERC-20 transfers to `RedemptionQueue` raise physical token
custody above claimant liabilities without creating claimant rights and are flagged separately as a
custody reconciliation surplus), `invariant_exchangeRate_neverFallsFromQueueOps`.

## 6. Concentration limits

**Property.** Per-class, per-borrower, and (for Class 1 Film Tax Credits) per-state exposure limits
are never exceeded by an origination or funding against the configured on-chain admission
denominator.

**Enforcement.** `CollateralRegistry` checks limits atomically at origination against
`max(totalBookExposure, concentrationFloor)` (where `concentrationFloor` is a `USD 100 million`
bootstrap admission floor, distinct from actual-book portfolio shares — for example, at block
`26,584,271` Renewables is `52.83%` and Digital Assets is `47.16%` of actual `$11.07M` book vs.
`5.85%` and `5.22%` against the `$100M` admission floor). On-chain per-state geographic limits apply
**strictly to Class 1 (Film Tax Credits / Media)** (`ClaimBridge.sol:518`); all other classes carry
`stateId = 0x00…00`, bypass on-chain state limits, and require off-chain data for geographic
reporting. `recordExposureDecrease` on write-down keeps the ledger exact. Since LMV Stage 2
execution on 6 December 2026 (block `26,569,101`, `0xdd4b…00f3`), funding-time concentration
rechecks (`LMV-14`, via `BridgeFundingLib.checkFunding` ->
`CollateralRegistry.checkFundingConcentration`) are active on live Ethereum proxies;
see [Live deployment status](/docs/status).

**Tests.** `invariant_concentration_limitsHold`, `invariant_exposure_reconciles`.

## 7. sUSDfr fee-net exchange-rate integrity

**Property.** Absent credit loss or a protocol fee becoming economically due, the
fee-net `sUSDfr` exchange rate does not decrease from yield accrual alone. Credit
losses enter **only** via the cascade; due fees are reflected deterministically in
contract previews and crystallized through explicit events.

**Enforcement.** Yield arrives as USDfr minted into the vault (rate up) under continuous
per-second accrual (including period-exact linearized US 30/360 accrual via `CivilDate30360.sol`,
activated 13 December 2026 via `FRV-30360-01`). Since `FRV-YN-STEP0-01` (13 December 2026),
`sUSDfr` also exposes passive `accountingIndices()` (`feeDilutionIndexRay`,
`exitForfeitureIndexRay` in `1e27` RAY scale) so external wrappers can separate genuine credit or
custody losses from protocol fee dilution and exit forfeiture without altering ERC-4626
conversions. A cascade burn is paired with a recorded loss. ERC-4626 conversions simulate fee shares due now,
so a pre-transaction quote matches the checkpointed state; the later fee event/mint
leaves assets unchanged and does not create a second price jump. With management
enabled: the fee-net view can decline predictably with elapsed time before
crystallization. Every queue entry/settlement/exit path checkpoints before pricing.

**Tests.** `invariant_exchangeRate_neverFallsWithoutLossOrFee`,
`invariant_exchangeRate_neverFallsFromQueueOps`, plus
`test/unit/SUSDfrFees.t.sol`.

### Fee-accounting corollary (ADR-0031)

The performance fee launches at 10% of performance-fee NAV profit above a
**global** post-fee high-water mark and may change prospectively up to a hard 20%
cap. Investment losses never lower the hurdle. A deposit carries `H + assets`; an exit
carries the greater of the old hurdle less assets paid and the old hurdle's remaining
effective-supply fraction. This protects stayers in a drawdown and prevents a leaver
priced on junior-supported redemption NAV from shedding deferred fee exposure.
Junior-capacity changes never mutate the hurdle: they may improve
the redemption mark but are removed from performance-fee NAV because contributed
loss protection is not investment profit. *(Deployment status note: LMV Stage 2 executed
on 6 December 2026 at block `26,569,101`, `0xdd4b…00f3`, upgrading live Ethereum proxies
to audited commit `ee9b228a` and closing `LMV-18`, where consumed junior protection during
`realizeLoss` could previously inflate performance-fee profit; see
[Live deployment status](/docs/status).)* The management fee starts at
0%, is prospective, and is capped
at 2% per 365-day year. Both setters crystallize the old rate first. Management
is charged first; neither fee removes backing assets; recovery below an old peak is fee-free;
the same profit cannot be charged twice; and management retention on an unchanged fee
base is materially checkpoint-frequency neutral.

This is not personal cost-basis accounting. A depositor entering in a drawdown shares
the protocol's fee-free recovery to its old peak and can share a later fee on
pre-entry gains that were deferred by performance impairment, even when current
queued-exit impairment is zero.

**Tests.** `test/unit/SUSDfrFees.t.sol`,
`test/integration/FeeStackFlow.t.sol`, and
`test/integration/RecoveryAssessmentFlow.t.sol`. A full-cure property asserts that, absent new
investment gain above the global high-water mark, no performance shares mint regardless of
intervening junior-capacity writes (genuine investment earnings accrued during cure above the global
high-water mark still incur the ordinary 10% performance fee). The queue
campaign fuzzes independent redemption/performance NAVs and checks the post-flow
hurdle against a pre-flow reference law.

## 8. Access control

**Property.** No privileged action is reachable by an unauthorized role in any state.

**Enforcement.** OpenZeppelin `AccessControl` on every privileged function; a flat
role-admin graph with no `_setRoleAdmin` override anywhere (all non-admin roles are admin'd by
`DEFAULT_ADMIN_ROLE` and cannot grant themselves; under standard OpenZeppelin `AccessControl`,
`DEFAULT_ADMIN_ROLE` — held exclusively by the governance timelock on mainnet — is its own role
admin across all 17 contracts);
UUPS `_authorizeUpgrade` is gated by `UPGRADER_ROLE` (the timelock) on role-based
modules; `FRGovernor` is separately gated by `onlyGovernance`. See
[Roles and governance](/docs/roles-and-governance).

**Tests.** Exhaustive per-function unit tests (authorized + unauthorized caller for every
role-gated function; 100% branch), plus `Validate.s.sol` and `ValidateMainnetProductionV2.s.sol`
assert the live role topology (positive AND negative holdings).

## 9. USDC reserve accounting

**Property.** Accounted idle USDC plus deployed principal reconciles exactly to the
protocol's backing ledger. Unsolicited transfers cannot inflate recognized backing above the
recorded idle ledger, and once a custody write-down is ratified via `ratifyAndOpen`, a later direct
USDC transfer cannot undo that write-down.

**Enforcement.** `ReserveManager` is canonical-USDC-specific. Deposit, redemption,
deployment and repayment paths move USDC and accounting atomically. Recognized backing
(`recognizedBackingValue()`) dynamically deducts any physical custody shortfall
(`idleCustodyShortfall()`); principal write-downs are durable and facility-bounded.

**Why custody observation is permissionless.** Calling `reconcileIdleUSDC()` cannot remove
funds, invent a loss, or alter the recorded idle ledger: it compares live canonical-USDC custody
against the recorded idle balance and emits `IdleUSDCObserved(recorded, live, shortfall)` so any
observer can anchor a live shortfall on-chain. Simultaneously, `recognizedBackingValue()` and
`MintRedeemController.backingInvariantHolds()` automatically enforce the lower conservative
figure, failing closed on minting and value-sensitive exits instead of letting early exits race a
deficit.

**Pre-ratification vs. post-ratification USDC inflows.** Before governance executes
`ratifyAndOpen`, an ordinary physical USDC inflow into `ReserveManager` raises live custody and
therefore reduces or cures `idleCustodyShortfall()` and restores `recognizedBackingValue()` up to
(never above) the recorded idle ledger; an unratified guardian arm can then be cleared via
`cancelUnratifiedArm`. Once timelocked `RESERVE_ADMIN_ROLE` executes `ratifyAndOpen` (after
guardian `armReserveLossFreeze`), the recorded idle ledger is durably written down: after
ratification, an ordinary USDC transfer cannot undo the write-down or inflate recorded backing, and
physically recovered USDC is accounted strictly through `RESERVE_ADMIN_ROLE`
`creditRecoveredIdleUSDC(armId, evidenceHash)` after independent verification of custody, supply,
and backing.

**Tests.** `invariant_reserves_reconcile`, `invariant_idleReserve_independentRecompute`,
`invariant_supply_fullyAccounted`, and `ReserveManagerTest`.

## 10. US 30/360 period-exact linearized accrual (`FRV-30360-01`)

**Property.** For facilities on the US 30/360 (NASD / 30U/360) convention (activated on live
Ethereum V2 on 13 December 2026), nominal duration is exact on midnight-to-midnight period
boundaries, continuous and monotone in both start and end timestamps, universally bounded by
`us30360Seconds(start, end) <= (end - start) + 2 days`, and never over-accrues beyond the
contractual period ceiling.

**Enforcement.** `CivilDate30360.sol` computes Gregorian civil dates, NASD 30/360 day counts,
end-of-month schedule steps, and linearized period ceilings in pure O(1) arithmetic with no
storage, clock reads, external calls, or loops proportional to period duration.

**Tests.** `test/unit/CivilDate30360.t.sol` (`testFuzz_us30360SecondsMonotonicInStartAndEndAndBounded`,
`testFuzz_us30360SecondsMonotonicAcrossFebAndDay31Boundaries`,
`testFuzz_cumulativeThirty360IsMonotonicAndExactAtEffectiveEnd`,
`testFuzz_planThirty360CapHitLocatesExactFirstGridCapSecond`).

## 11. Standalone partner wrapper: `YieldNetworkVault` v5.0 Option A

**Property.** `YieldNetworkVault` (`0xc995...DEd5`, deployed 13 December 2026) provides allowlisted
depositors a one-way 90-day cumulative floor (`14%` / `13%` / `12%` p.a. across three 30-day
tiers) funded strictly from Sylva's isolated USDC subsidy escrow, while passing through 100% of
all `sUSDfr` yield above the floor. Core `sUSDfr` remains strictly variable-yield pass-through
with zero fixed-rate obligation on Forest Road Vault's credit book. Across all reachable states,
summed user active shares, principal, and principal-floor products equal vault totals; vault
`sUSDfr` balance covers all active user shares; Sylva withdrawals cannot impair open floor
obligations or finalized shortfall claims; and genuine credit/custody losses scale via
`lossScaleWad` (using `sUSDfr.accountingIndices()` to isolate credit losses from fee dilution and
exit forfeiture).

**Enforcement.** Immutable contract linking `YieldNetworkVaultMath` via `DELEGATECALL`. Depositor
withdrawals, claims, and permissionless `checkpoint()` / `settleUsers()` are never pausable;
`SYLVA_ROLE` is self-administered so admin roles cannot redirect Sylva's subsidy escrow.

**Tests.** `test/YieldNetworkVault.t.sol` (`YieldNetworkVaultInvariantTest::invariant_algebraicAccountingAndEscrowSolvency`)
and `test/fork/YieldNetworkVaultFork.t.sol`.

---

## Additional encoded invariants

| Invariant | Property |
|---|---|
| `invariant_sgrove_groveCustodyExact` | For staking-mediated flows, physical GROVE held by `SGrove` equals active voting stake (`totalStaked`) plus pending unbonds (`totalUnbonding`); `totalStaked` alone excludes pending unbonds. |
| `invariant_sgrove_usdfrCustodyExact` | For recorded coverage and reward flows, `SGrove` USDfr custody equals `coverageReserve + (rewards notified − claimed)` so coverage and reward pools never bleed into each other; unsolicited direct ERC-20 USDfr transfers create unclassified surplus reconciled separately. |
| `invariant_sgrove_rewardsConserve` | Claimed + streamed-pending rewards never exceed what was notified (holds under the streaming model; audit R4-EC1/M-1). If a running reward stream spans an interval with `totalStaked == 0`, accrual is skipped while time runs (Synthetix semantics, `SGrove.sol:530-537`), leaving that unallocated USDfr slice inside `SGrove` rather than distributing it retroactively (zero reward notifications occurred historically through block `26,584,271`). |
| `invariant_oracle_ghostParity` | The real EIP-712 oracle's satisfied/consumed state matches an independent ghost model (differential check). |
| `invariant_tracking_reconcilesToParticipantBalances` | PointsModule tracked `sUSDfr` share and `USDfr` totals reconcile to the sum of live balances across tested participants (scoped to share/USDfr tracking; excludes curator totals). |
| `invariant_exemptModulesNeverAccrue` | Tested protocol-exempt addresses (the two fixed exempt addresses exercised in the invariant harness) never accrue points. |
| `invariant_points_monotonicPerWallet` | Points never decrease for a wallet from accrual alone (per-wallet, not identity-keyed; points-v2 anti-Sybil is the maturity-ramp reset). |
| `invariant_noFreePoints_idleWallet` | The never-funded sentinel wallet observed by the invariant harness accrues exactly 0 points (alongside same-block track/untrack unit checks). |

---

## Formal / differential notes

- **Differential model:** the attestation oracle runs against an independent ghost model
  (`invariant_oracle_ghostParity`); reward accounting is cross-checked by
  `invariant_sgrove_rewardsConserve` against notified/claimed ghosts.
- **Symbolic and algebraic proofs:** 68 of 68 Halmos `0.3.3` real-bytecode symbolic properties
  across 9 suites (`BackingSymbolic` 5, `CascadeSymbolic` 1 across nine paths,
  `ReserveIncidentSymbolic` 2, `AccrualMathSymbolic` 15, `CivilDate30360Symbolic` 15,
  `VaultFeeAndStreamSymbolic` 11, `SettlementAndRoundingSymbolic` 6, `MixedInterestSymbolic` 6, and
  `YieldNetworkLeavesSymbolic` 7; `3,122` paths verified green in hosted CI Run `50397580468`, zero
  truncated loop bounds, `14/14` witness tests, and `10/10` vacuity-gate mutations killed), paired
  with 89 of 89 Lean `4.14.0` algebraic theorems (`879` kernel declarations, `0` `sorry`, `0` custom
  axioms, `12` SHA-256 Solidity provenance bindings) and 14 Foundry differential fuzz and regression
  tests (`22,003` local / `11,267` CI runs, `0` divergences). Exact scope and trust boundaries are
  documented in [Security](/docs/security), the
  [18 December 2026 Formal Math Verification Report](/docs/audit/2026-12-18-formal-math-verification),
  and the repository's formal-methods specification; this supplements, rather than replaces, the
  integrated backing and cascade campaigns.
- **Gas snapshots:** `forge snapshot` tracked; regressions flagged in review.

*This spec is a living document. Any new value-moving path must add its invariant here and
its encoding test before the module is considered done.*
