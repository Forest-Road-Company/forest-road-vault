# Protocol Overview

Forest Road Vault is an on-chain credit protocol for specialty finance receivables. It
records the Vault's loans under a single reserve across three sectors:
Media (tax credits and contracted receivables), Renewables, and a
marked-to-market Digital Assets sector. The on-chain CollateralRegistry also carries
life-sciences and real-estate collateral classes that are not currently marketed as
sectors.

> The application shows which network and deployment it reads. Yield is variable.
> It is the book's actual performance, nothing more. Token characterization and eligibility
> are matters for the definitive legal materials and counsel.

## The two tokens

- **USDfr**: minted 1:1 by depositing canonical USDC. Every mint checks the backing
  invariant. An extreme loss that exhausts all three loss-bearing layers can leave a
  sub-USDC-unit rounding remainder; value-sensitive operations then fail closed until an
  exact, rate-limited recapitalization restores the inequality.
- **sUSDfr**: the staked ERC-4626 vault share. Deposit USDfr, receive sUSDfr at
  the current exchange rate. Earned cash and PIK interest stream into NAV before receipt;
  explicit credit losses and evented fee-share mints can lower the per-share rate. Holder
  redemption of sUSDfr uses an epoch-based FIFO queue.

The reserve ledger is deliberately conservative. An unsolicited USDC transfer cannot
inflate backing, while `ReserveManager.recognizedBackingValue()` dynamically subtracts any
physical USDC custody shortfall (`idleCustodyShortfall()`) and anyone may call
`reconcileIdleUSDC()` to emit an on-chain observation (`IdleUSDCObserved`) without modifying
recorded custody. That permissionless check cannot move funds or create a shortfall; it prevents
an operator from hiding one. During an active custody shortfall, value-sensitive paths fail closed, and the incident follows a
four-stage on-chain lifecycle in `ReserveManager`:
1. **Guardian arm (`armReserveLossFreeze`):** `GUARDIAN_ROLE` arms an incident freeze bound to an
   evidence hash, locking exits and curator withdrawals while custody is investigated.
2. **Unratified cancel (`cancelUnratifiedArm`):** before any write-down is ratified (for example,
   if missing USDC is physically returned and cures `idleCustodyShortfall()`), timelocked
   governance may cancel the unratified arm.
3. **Ratified write-down (`ratifyAndOpen`):** timelocked `RESERVE_ADMIN_ROLE` ratifies the live
   canonical shortfall up to a governance-approved loss ceiling, reducing the idle ledger and
   absorbing the loss through the global cascade (`absorbGlobalLoss` → sGROVE → sUSDfr).
4. **Post-ratification recovery (`creditRecoveredIdleUSDC`):** after a write-down has been
   ratified, physically recovered USDC cannot silently restore backing via an ordinary transfer; it
   is credited only through `RESERVE_ADMIN_ROLE` `creditRecoveredIdleUSDC(armId, evidenceHash)`
   against the bound incident's recovery capacity.

## Identified-per-asset collateral

Every facility is a specific, identified asset, represented on-chain by a **Loan NFT** that
mints only when every required off-chain fact has been attested by authorized attesters **and**
every on-chain condition holds. Receivable facilities are assigned, lien-perfected (UCC-1) and
escrowed off-chain; digital-asset facilities are secured by collateral that is marked to market.
Escrow cannot release before the NFT exists. This is not a blind pool.

## The three-layer loss cascade

Credit losses are absorbed in a strict, non-invertible order:

1. **Curator first-loss**: subordinated capital posted per collateral class.
2. **sGROVE backstop**: a USDfr coverage reserve held by the sGROVE contract and funded
   through `fundCoverage()`. It is not staked GROVE. Staking moves GROVE and never touches
   the coverage reserve; the two pools are held apart by the
   `invariant_sgrove_usdfrCustodyExact` invariant.
3. **sUSDfr depositor principal**: only after both junior layers are exhausted.

Senior depositors are never subordinated to junior capital, and the cascade can never be
paused.

## How value moves

Deposit USDC → mint USDfr → stake to sUSDfr → earned interest streams into the exchange
rate → request sUSDfr redemption through the queue. A USDfr holder may also redeem USDfr
directly through the controller, subject to its current price, KYC and safety gates. On the credit side: originate a facility through the
attestation gate → fund (an origination fee applies) → the borrower services it →
earned cash and PIK interest is allocated continuously (protocol interest fee first, then
the senior leg), while actual repayments flow through the waterfall without recognizing the
same income twice. The vault crystallizes any global-HWM performance and time-based management
fees through transparent share dilution. On default, earning stops, the remedy process runs and
any realized loss cascades through the three layers.

Accrual uses a frozen facility basis, supporting both actual-second schedules and period-exact
linearized US 30/360 (NASD / 30U/360) schedules (`FRV-30360-01`, live since 13 December 2026).
PIK can be earned continuously without changing contractual principal every block; it capitalizes
into principal only at the facility's scheduled compounding boundary. Keeper checkpoints make
those boundaries and other lifecycle changes explicit, while the read path remains constant-time.
Since 13 December 2026 (`FRV-YN-STEP0-01`), `sUSDfr` also exposes passive `accountingIndices()`
(`feeDilutionIndexRay` and `exitForfeitureIndexRay`) so partner wrappers can isolate genuine
credit or custody losses from protocol fee dilution and exit forfeiture.

At launch, the Waterfall fee is 10% of earned gross interest, the vault performance
fee is 10% of profit above one conservative protocol-wide high-water mark, and the
management fee is 0%. Timelocked governance may vary the performance fee prospectively
up to a hard 20% cap and the management fee prospectively up to 2% per 365-day year.
Each change crystallizes the old rate first. The HWM is global, not personal: someone
entering during a drawdown shares fee-free recovery to the protocol's old peak and can
share a later fee on pre-entry gains that were deferred by performance impairment.
That exposure can exist while queued-exit impairment is zero. Performance-fee NAV
excludes temporary curator and sGROVE capital, even when that capital improves the
current redemption mark; the Stake panel compares it with the live global hurdle.

Queued exits are marked before final loss realization. The zero-recovery calculation in
`DefaultManager` applies curator and sGROVE protection before calculating any sUSDfr impairment.
Since LMV Stage 2 executed on **6 December 2026** (block `26,569,101`), `sUSDfr.impairmentSource()`
points to immutable `ConservativeExitImpairmentSource` (`0x4385…e8CC`), which:
- holds share-destroying exits whenever unresolved past-due exposure is non-zero; and
- **always** returns `DefaultManager`'s zero-recovery mark for `pendingSeniorImpairment()` (queued
  exit pricing).

A governance-published recovery assessment in `AssessedImpairmentSource` (`0x171e…00EB`) does **not**
reduce queued exit impairment after the 6 December 2026 Stage 2 cutover (pre-Stage-2 deployments
previously allowed assessed exit marks). Instead, `AssessedImpairmentSource` feeds **strictly**
`performanceFeeImpairment()` (floored at the conservative senior exit mark) for performance-fee
accounting, bound to the revisioned risk snapshot and automatically falling back to zero-recovery
after any default, past-due, recovery, realization, curator-capacity change, backstop decrease, or
30-day expiry (a backstop increase is tolerated because it only adds junior protection). The
displayed queue value is therefore an estimate at the current block, not a guaranteed settlement
quote. The recovery top-up distributor is not deployed or wired in V2; no top-up or airdrop is
promised, automatic, or included in the redemption preview.

## Partner vaults: Yield Network Vault v5.0 (`/yn`)

On **13 December 2026**, Forest Road deployed **Yield Network Vault v5.0 Option A**
(`0xc995…DEd5`), an immutable standalone partner wrapper over canonical `USDfr`, `sUSDfr`, and the
`RedemptionQueue`. Allowlisted partner depositors deposit USDC into the vault, which mints and
stakes `sUSDfr` on their behalf and provides a one-way 90-day cumulative yield floor (`14%` days
1-30, `13%` days 31-60, `12%` days 61-90 p.a.) funded strictly from Sylva's isolated USDC subsidy
escrow while passing through **100% of all `sUSDfr` upside above the floor**. Core `sUSDfr`
remains strictly variable-yield pass-through with zero fixed-rate obligation on Forest Road
Vault's credit book; redemptions continue to clear through the canonical FIFO `RedemptionQueue`.

## Structured vaults: Equity-Carry Vaults (`/equity-carry`)

On **20–21 December 2026**, Forest Road launched **Equity-Carry Vaults** — **frQQQ**
(`0x2d77…116a`, Nasdaq-100 / `QQQx`) and **frSPY** (`0xFa45…465c`, S&P 500 / `SPYx`), UUPS
ERC-7540 vaults on Ethereum mainnet with upgrade authority locked to the 48-hour
`ForestRoadTimelock`. Open-access public deposits route USDC through Uniswap v4
(`USDC → USDfr → sUSDfr` via `DexUSDfrStakeSUSDfrRoute`, with zero primary `USDfr` minting), post
`98%` as `sUSDfr` collateral on Morpho Blue (`2%` USDC buffer), borrow USDC at a conservative `70%`
target LTV, and acquire tokenized equity exposure automatically inside a `100 bps` on-chain
slippage shield. See the [Equity-Carry Vaults app](/equity-carry) and the
[Equity-Carry Vaults guide](/docs/equity-carry).

Ethereum V2 is live and lending. See [Live deployment status](/docs/status) for the current
loan book, what has run on mainnet, and the operating limits that apply, and the
[how-to guide](/docs/how-to) to use the app.

See [How it works](/how-it-works) for the full depositor and borrower flows,
[Protocol guarantees](/docs/guarantees) for the safety spec,
[Roles & governance](/docs/roles-and-governance) for the trust model, and
[Security & testing](/docs/security) for the review posture.
