# Recovery assessments and redemption top-ups

> **Ethereum V2 status (updated 10 December 2026; ADR-0030 & ADR-0047):** Since **LMV Stage 2**
> executed on Ethereum mainnet on 6 December 2026 (block `26,569,101`, `0xdd4b...00f3`),
> `sUSDfr.impairmentSource()` points to immutable `ConservativeExitImpairmentSource`
> (`0x43854EE26D293D9f5E4B01045ED4C2013964e8CC`), which holds share-destroying exits whenever
> unresolved past-due exposure is non-zero and **always routes `pendingSeniorImpairment()` (queued
> exit pricing) directly to `DefaultManager`'s zero-recovery mark**. It wraps
> `AssessedImpairmentSource` (`0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB`) strictly for
> **`performanceFeeImpairment()`** (floored at the conservative senior exit mark); published
> recovery assessments do **not** lower queued exit impairment after the 6 December 2026 cutover.
> `RecoveryTopUpDistributor` remains optional source-only tooling: it is not deployed, wired,
> advertised, or promised on Ethereum mainnet. Historical Sepolia deployments deployed both tools
> for testing and do not represent mainnet topology.

## What the queue price means

sUSDfr deposits mint at the realized vault NAV. Queue exits use a separate redemption NAV so an
investor cannot leave at an unimpaired price after a default is already known.

The default engine first calculates a zero-recovery case and applies protection in this order:

1. curator first-loss capital for the affected collateral class;
2. reachable sGROVE coverage; then
3. sUSDfr principal.

Only the third amount reduces the sUSDfr redemption NAV. Idle protocol reserves are not added to
the sUSDfr denominator: they also back unstaked USDfr, whose holders do not receive the credit
yield and are not the residual credit-loss tranche.

## Professional recovery assessment (performance-fee accounting only post-Stage 2)

Prior to the 6 December 2026 Stage 2 cutover, `AssessedImpairmentSource` could supply a lower
assessed senior mark for exits. Since **6 December 2026**, `ConservativeExitImpairmentSource`
permanently routes queued exit pricing (`pendingSeniorImpairment()`) to `DefaultManager`'s
zero-recovery mark regardless of any published assessment. Governance may still publish a
time-limited `assessedSeniorImpairment` through `AssessedImpairmentSource` strictly for
**performance-fee accounting (`performanceFeeImpairment()`, floored at the conservative senior
exit mark)**. The amount must be calculated from a signed professional recovery memorandum:

1. estimate recoverable cash from collateral, remedies, guarantees, and the borrower;
2. subtract that recovery from the facility's outstanding principal;
3. apply the curator and sGROVE protection to the expected loss; and
4. submit only the residual loss expected to reach sUSDfr.

The contract rejects an assessed amount above the zero-recovery result, and
`ConservativeExitImpairmentSource.performanceFeeImpairment()` floors the fee mark at
`DefaultManager.pendingSeniorImpairment()`. Every assessment includes an evidence hash and expires
within 30 days. Expiry automatically restores zero-recovery fee pricing. This makes stale or
missing judgment conservative.

Every assessment is also bound to the exact revisioned impairment snapshot standing when it is
published:

- A new declared default, past-due mark, recovery, realized loss, backstop replacement, or change
  in curator first-loss capacity invalidates the assessment immediately—even if equal-and-offsetting
  changes leave the headline impairment amount unchanged.
- **sGROVE backstop capacity is compared directionally (not by exact match):** a backstop
  *decrease* invalidates the assessment immediately, whereas a backstop *increase* (for example,
  via permissionless `SGrove.fundCoverage`) does **not** invalidate it, because adding coverage can
  only make a published assessment more conservative and prevents a dust donation from voiding a
  valid assessment.
- Under continuous past-due interest accrual (ADR-0038), rising unpaid past-due exposure adjusts
  the underlying zero-recovery ceiling monotonically rather than requiring an assessment to be
  invalidated on every second of elapsed time; any assessment remains capped at the live
  zero-recovery result and still expires within 30 days.

Whenever an assessment is invalidated or expires, pricing reverts automatically to the full live
zero-recovery result until governance publishes a new assessment backed by an updated memorandum.

The assessment can therefore change or become inactive before a queued request settles. The
frontend preview is an estimate at the current block, not a guaranteed settlement quote.

## Later top-ups

Ethereum V2 has no deployed recovery-top-up contract. If actual recoveries are better than an assessment
used for an earlier fill, any later distribution requires a new governance/design decision,
funding source, legal review, deployment, and audit. The retained optional
`RecoveryTopUpDistributor` source illustrates a fully funded Merkle design, but no current user
has a contractual or on-chain entitlement to such a payment.

A future top-up, if separately approved and deployed:

- is discretionary and may never happen;
- is not included in `previewRedeem` or the amount shown at queue settlement;
- is not a claim against current sUSDfr holders;
- cannot be minted by the distributor;
- must be fully funded before the round is published; and
- cannot exceed the documented allocation in that round.

The operating team must publish the round's funding source, allocation file, evidence hash, and a
reconciliation from queue fill events to every payment. The cumulative amount allocated to a
request should never exceed its documented realized-NAV settlement discount, net of earlier
top-ups.

## Worked example

Suppose:

- defaulted outstanding is 6,000 USDfr;
- curator protection is 3,000 USDfr;
- reachable sGROVE protection is 1,500 USDfr; and
- sUSDfr vault assets are 21,100 USDfr.

At zero recovery, 1,500 USDfr reaches seniors and the redemption multiplier is approximately:

`(21,100 − 1,500) / 21,100 = 92.89%`

If a professional assessment instead supports 3,000 USDfr of recovery, expected gross loss is
3,000 USDfr (covered by the curator layer). Under post-Stage-2 `ConservativeExitImpairmentSource`
rules (live since 6 December 2026), **queued exits still price at the 92.89% zero-recovery mark
(1,500 USDfr senior impairment)**; the published assessment reduces only the gross performance-fee
impairment base (`performanceFeeImpairment()`), floored at the 1,500 USDfr conservative senior
exit mark so fee accounting never prices above queued exits.

That assessment is not a promise of recovery. If the final outcome is worse, the ordinary
curator → sGROVE → sUSDfr realized-loss cascade still applies.
