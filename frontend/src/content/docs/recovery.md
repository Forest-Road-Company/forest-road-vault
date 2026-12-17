# Recovery assessments and redemption top-ups

> Since LMV Stage 2 executed on **6 December 2026** (block `26,569,101`), `sUSDfr` uses immutable
> `ConservativeExitImpairmentSource` (`0x4385…e8CC`) wrapping `DefaultManager` (base) and
> `AssessedImpairmentSource` (`0x171e…00EB`). Share-destroying exits are held whenever unresolved
> past-due exposure is non-zero, and **`ConservativeExitImpairmentSource.pendingSeniorImpairment()`
> always returns `DefaultManager`'s zero-recovery mark for queued exits**. Published recovery
> assessments in `AssessedImpairmentSource` apply **strictly to `performanceFeeImpairment()`**
> (floored at the conservative senior mark) — they do **not** lower queued exit impairment after
> the 6 December 2026 cutover. Ethereum V2 does not deploy or wire `RecoveryTopUpDistributor`.

## Why an exit can be marked down

sUSDfr deposits mint at realized NAV. Queue exits use a default-aware redemption NAV so an investor
cannot leave at an unimpaired price after a loss is already known.

The zero-recovery calculation applies protection in strict order: curator first-loss capital,
then reachable sGROVE coverage, then sUSDfr principal. Only the residual expected to reach sUSDfr
reduces the queue price. Idle protocol reserves are not part of the sUSDfr denominator because they
also back unstaked USDfr, which does not receive credit yield or bear the residual credit loss.

## Professional recovery marks (performance-fee accounting only post-Stage 2)

Prior to the 6 December 2026 Stage 2 cutover, `AssessedImpairmentSource` could supply a lower
assessed senior mark for exits. Since **6 December 2026**, `ConservativeExitImpairmentSource`
permanently routes queued exit pricing (`pendingSeniorImpairment()`) to `DefaultManager`'s
zero-recovery mark regardless of any published assessment. Governance may still publish a
time-limited professional assessment in `AssessedImpairmentSource` strictly for
**performance-fee accounting (`performanceFeeImpairment()`, floored at the conservative senior
exit mark)**. That assessment:

- can reduce only the gross performance-fee impairment base (never below `DefaultManager`'s
  conservative senior mark, and never lowering queued exit impairment);
- is linked to a published recovery memorandum by an evidence hash;
- is bound to the exact revisioned default, past-due and curator first-loss state standing when
  it is published, and to the sGROVE backstop capacity available at that moment;
- lasts no more than 30 days; and
- automatically returns to the zero-recovery fee mark if it expires or that risk state changes.

A new default, past-due mark, recovery, realized loss or change in curator first-loss makes the
assessment inactive immediately. This still happens if offsetting changes leave the headline
impairment number unchanged. A fresh professional memorandum and governance assessment are
required before the fee assessment can apply again.

Earned interest on the assessed past-due cohort does not make the memorandum expire merely because
one second passes. The assessment records the relevant accrued exposure and ratchets its fee mark
by the same increase. This keeps the assessed fee accounting conservative without giving an
outside caller a permissionless one-second invalidation lever.

Backstop capacity is treated directionally rather than as an exact match. A **fall** in sGROVE
backstop capacity invalidates the assessment, because less junior protection stands behind the
senior layer than the memorandum assumed. A **rise** does not, because more junior protection can
only make an already-published assessment more conservative than it needed to be. Anyone can add
backstop coverage without permission, so an exact-match rule let an outside party cancel an
assessment at negligible cost.

Because queued exit pricing always uses `DefaultManager`'s zero-recovery mark and both defaults and
junior protection can change before a queue request settles, the amount shown in the app is always
the current on-chain preview, not a guaranteed future quote.

## A later payment is possible, not promised

If actual recovery is better than the zero-recovery mark used for an earlier queued fill, governance may fund a
separate USDfr top-up distribution for affected request IDs. The distributor cannot mint USDfr or
withdraw assets from sUSDfr; each round must be fully funded before it is published.

No top-up or airdrop is guaranteed, automatic, or included in the redemption preview. A round may
never be created. If one is created, its allocation root, evidence, funding source, and
reconciliation to queue fills should be published so recipients can independently verify it.
