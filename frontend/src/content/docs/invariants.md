# Invariant Specification, Forest Road Vault

**Audience:** external auditors and reviewers. **Status:** the invariants below are encoded
as stateful fuzzing (Foundry) with handlers and hold at the configured run counts
(`heavy` profile: 10k fuzz runs; invariants runs ≥ 512, depth ≥ 256); the backing and
cascade sections additionally have Halmos transition/arithmetic proofs. This document is
the protocol's **safety spec**. It maps each core safety property to (a) the
mechanism that enforces it on-chain and (b) the named test(s) that prove it.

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
`protocol fee + senior leg == gross interest`. Posting a receipt or capitalizing PIK removes the
matching accrued value, and the principal leg reduces deployed principal exactly. Nothing is
recognized twice; senior (`sUSDfr`) is never subordinated to junior (curator).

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
assertion never observes an intermediate violation. The cascade path is **never pausable**.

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
settlement is bounded by a snapshotted budget (rounding always favors the pool);
`assetsClaimable` is zeroed before transfer (no double-claim); dust requests that convert
to 0 assets are rejected (audit R3 N-1); a zero-distribution settlement with requests
queued reverts rather than consuming the epoch (audit R2 A1; anti-DoS).

**Tests.** `invariant_queue_fifoHolds`, `invariant_queue_internalAggregateMatchesItems`,
`invariant_exchangeRate_neverFallsFromQueueOps`.

## 6. Concentration limits

**Property.** Per-vertical / per-state / per-borrower exposure limits are never exceeded
by an origination.

**Enforcement.** `CollateralRegistry` checks the limits atomically at origination and
records the exposure increase; `recordExposureDecrease` on write-down keeps the ledger
exact. Since LMV Stage 2 execution on 6 December 2026 (block `26,569,101`, `0xdd4b…00f3`),
funding-time concentration rechecks (`LMV-14`, via `BridgeFundingLib.checkFunding` ->
`CollateralRegistry.checkFundingConcentration`) are active on live Ethereum proxies;
see [Live deployment status](/docs/status).

**Tests.** `invariant_concentration_limitsHold`, `invariant_exposure_reconciles`.

## 7. sUSDfr fee-net exchange-rate integrity

**Property.** Absent credit loss or a protocol fee becoming economically due, the
fee-net `sUSDfr` exchange rate does not decrease from yield accrual alone. Credit
losses enter **only** via the cascade; due fees are reflected deterministically in
contract previews and crystallized through explicit events.

**Enforcement.** Yield arrives as USDfr minted into the vault (rate up). A cascade
burn is paired with a recorded loss. ERC-4626 conversions simulate fee shares due now,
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
`test/integration/RecoveryAssessmentFlow.t.sol`. A full-cure property asserts that no
performance shares mint regardless of intervening junior-capacity writes. The queue
campaign fuzzes independent redemption/performance NAVs and checks the post-flow
hurdle against a pre-flow reference law.

## 8. Access control

**Property.** No privileged action is reachable by an unauthorized role in any state.

**Enforcement.** OpenZeppelin `AccessControl` on every privileged function; a flat
role-admin graph (all roles admin'd by `DEFAULT_ADMIN_ROLE`, no self-granting loop);
UUPS `_authorizeUpgrade` is gated by `UPGRADER_ROLE` (the timelock) on role-based
modules; `FRGovernor` is separately gated by `onlyGovernance`. See
[Roles and governance](/docs/roles-and-governance).

**Tests.** Exhaustive per-function unit tests (authorized + unauthorized caller for every
role-gated function; 100% branch), plus `Validate.s.sol` and `ValidateMainnetProductionV2.s.sol`
assert the live role topology (positive AND negative holdings).

## 9. USDC reserve accounting

**Property.** Accounted idle USDC plus deployed principal reconciles exactly to the
protocol's backing ledger. Unsolicited transfers cannot increase backing, and a custody
shortfall cannot be reversed by a later donation.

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

Sending USDC directly to the contract cannot undo a ratified write-down or silently inflate
recorded backing above the ledger. Durable idle write-downs require guardian
`armReserveLossFreeze` followed by timelocked `RESERVE_ADMIN_ROLE` `ratifyAndOpen`, and
physically recovered USDC is accounted through `RESERVE_ADMIN_ROLE`
`creditRecoveredIdleUSDC(armId, evidenceHash)` after independent verification of custody, supply,
and backing.

**Tests.** `invariant_reserves_reconcile`, `invariant_idleReserve_independentRecompute`,
`invariant_supply_fullyAccounted`, and `ReserveManagerTest`.

---

## Additional encoded invariants

| Invariant | Property |
|---|---|
| `invariant_sgrove_groveCustodyExact` | sGROVE holds exactly the active-staked GROVE (unbonding excluded). |
| `invariant_sgrove_usdfrCustodyExact` | sGROVE USDfr balance == coverage reserve + (rewards notified − claimed); coverage and reward pools never bleed into each other. |
| `invariant_sgrove_rewardsConserve` | Claimed + streamed-pending rewards never exceed what was notified (holds under the new streaming model; audit R4-EC1/M-1). |
| `invariant_oracle_ghostParity` | The real EIP-712 oracle's satisfied/consumed state matches an independent ghost model (differential check). |
| `invariant_tracking_reconcilesToParticipantBalances` | PointsModule tracked totals (shares / USDfr / curator) reconcile to the sum of live per-wallet positions. |
| `invariant_exemptModulesNeverAccrue` | Protocol-exempt addresses (vault, controller, treasury…) never accrue points. No sink earns. |
| `invariant_points_monotonicPerWallet` | Points never decrease for a wallet from accrual alone (per-wallet, not identity-keyed; points-v2 anti-Sybil is the maturity-ramp reset). |
| `invariant_noFreePoints_idleWallet` | A same-block track/untrack accrues exactly 0 (no flash-farming). |

---

## Formal / differential notes

- **Differential model:** the attestation oracle runs against an independent ghost model
  (`invariant_oracle_ghostParity`); reward accounting is cross-checked by
  `invariant_sgrove_rewardsConserve` against notified/claimed ghosts.
- **Symbolic:** Halmos proves eight properties: five backing-transition properties (four
  against the real controller/reserve implementations, one full-domain user-flow lemma), the
  modeled cascade arithmetic across nine paths, and two reserve custody-incident properties
  that execute the real linked incident helper. Exact scope and trust boundaries are documented
  in [Security](/docs/security) and the repository's formal-methods specification; this supplements,
  rather than replaces, the integrated backing and cascade campaigns.
- **Gas snapshots:** `forge snapshot` tracked; regressions flagged in review.

*This spec is a living document. Any new value-moving path must add its invariant here and
its encoding test before the module is considered done.*
