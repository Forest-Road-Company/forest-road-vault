# Live Deployment Status

**Updated 2 December 2026.** Forest Road Vault V2 is live on Ethereum mainnet and lending to
real borrowers. Bootstrap administration has been surrendered to timelocked governance. Detailed
loan-book, queue, collateral and Morpho figures below were read from Ethereum mainnet at finalized
block 26,530,474 (20:25 UTC, 30 November 2026): `11,198,150 USDfr` supply, USD 37.88 million Gross
Collateral & Reserves (`343.22%` of loans), `0.00%` net default rate, and the Morpho USDC/sUSDfr
market live with `50,009.87 USDC` lent and `7,763.27 USDC` available liquidity. On **1 December
2026**, LMV Stage 2 core governance upgrade proposal (`0x9392…3c1a`) was voted **FOR** with
`1,000,000,000 GROVE` (block `26,537,666`,
[`0x3783…284a`](https://etherscan.io/tx/0x37832e6cbfbfab4e4fe66ae46dca82effd1fafae3821a5ef29263aed0507284a)),
and companion cross-chain proposals `FRV-BASE-02` Part 1 (`0x488d…35db`) and `FRV-BSC-REDEEM-01`
(`0xa3c6…21b4`) were submitted. On **2 December 2026**, Base and BSC multi-venue smart routing
deployed to `forestroadvault.com` (all Base/BSC switches held OFF pending post-Stage-2 activation
windows), and Solana Day-0 paused native bridge contracts deployed on Solana and Ethereum mainnet
ahead of timelocked proposal `FRV-SOL-01`. The [transparency dashboard](/transparency) shows
protocol figures live, and the [deployed-addresses page](/docs/addresses) lists every contract.

Minting USDfr and redeeming it directly for USDC require a KYC-verified address. Holding,
transferring and staking are open to any wallet that is not sanctions- or jurisdiction-blocked.

## The loan book

Sixteen active facilities hold USD 11.04 million (`11,037,070 USDfr`) of principal and accrued
interest (`10,833,442 USDfr` current principal). All are performing, every payment due so far has
been made (including the first quarterly Renewables payment date on 30 September), and past-due
exposure is zero.

| Sector | Facilities | Current principal (USDfr) | Outstanding with accrued interest | Rate | Loan-to-value | Next payment | Maturity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Renewables | 12: five USD 1m tranches to one borrower (each booked as a cash leg and a PIK leg, with 30 Sep PIK interest capitalized), one USD 176,577 mixed cash+PIK facility (9.00% cash / 7.75% PIK), and one USD 500,000 mixed cash+PIK facility (related party, 6.00% cash / 9.00% PIK, funded 30 Nov) | 5,683,422 | 5,828,635 | 16.60% blended fixed (16.75% on USD 5.18m; 15.00% on USD 0.50m) | 55% on USD 5.18m; 4.25% on USD 0.50m | 31 Dec 2026 (30 Sep paid), then every 92 days (first cash interest on mixed facility 16 due 30 Jan 2027) | 30 Nov 2028 (USD 0.50m) and 29 May 2029 (USD 5.18m) |
| Digital Assets (related party) | 4: USD 20, USD 2.4m, USD 2.0m and USD 0.75m cash-pay facilities | 5,150,020 | 5,208,435 | 12.5% fixed | 31.58%: collateral valued at USD 16.49m on 30 Nov (01:58 UTC) | 20 Dec 2026 (USD 20 facility); 24 Jan, 26 Jan and 2 Feb 2027 (USD 5.15m tranches), then every 90 days | 21 Sep to 4 Nov 2027 |

The global per-borrower limit is 15%, measured against the larger of the book and a USD 100 million
bootstrap floor (allowing up to USD 15 million per borrower by default). Governance proposal
`FRV-010` (`0xfe9a…ee3`, executed 29 November 2026 in
[`0x5ff3…5f7c`](https://etherscan.io/tx/0x5ff34e9f50e3b0c016845104c6da87ad77caca50d6e0cf506669a42d7c8c5f7c))
set 35% (`USD 35 million` at floor) borrower-limit overrides for the two existing borrowers and
lifted Digital Assets class concentration from 20% to 35%.

**Related party.** The digital-assets sector lends to Forest Road's own trading subsidiary, and
Renewables facility 16 (`USD 500,000` mixed cash+PIK) is also a related-party facility, so Forest
Road is originator, servicer and an affiliate of those borrowers. The digital-assets facilities are
for cash management: originations take time, and rather than leave depositor funds idle while they
complete, the protocol can lend them to the trading business against liquid digital-asset
collateral. Forest Road's digital-assets business has a strong record of deploying capital
profitably while staying liquid.

Digital-asset collateral is valued daily, each valuation is signed by two attesters, and each is
checked against the class's margin-call (82.5% loan-to-value under executed `FRV-010`) and
liquidation (90% under `FRV-010`) thresholds in the same transaction. New lending in the class may
start at no more than 75% loan-to-value. On 30 November (01:58 UTC), attested collateral across the
four Digital Assets facilities stood at USD 16,489,259 against USD 5,208,435 of principal and
accrued interest (`31.58%` loan-to-value). Any amount lent to these facilities is no longer idle
cash, so until it is repaid it lowers the daily exit capacity described under Exits.

## Where the yield comes from

The sUSDfr exchange rate rose from 1.043584 to 1.046707 USDfr in the seven days to 30 November
(blocks 26,480,074 to 26,530,474), a 0.30% gain (`0.2992%`). That is about 15.6% a year simple
(`15.60%`), or 16.9% compounded (`16.86%`). Both the Morpho sUSDfr/USDC market oracle and Pendle
SY track this same exchange rate (`1.046707`), and Pendle shows this realized rate as the
underlying APY. It is a past rate, not a forecast, and it excludes any value from the points
program.

Three things set it:

1. The loans earn a blended 14.6% a year (`14.64%`: `16.60%` blended on USD 5.83 million of
   Renewables and `12.5%` on USD 5.21 million of Digital Assets), alongside USD 203,400 of idle
   USDC reserve (`USD 11.24` million total backing).
2. 71.3% (`71.29%`) of USDfr is staked (`7,982,693` of `11,198,150 USDfr`). Unstaked USDfr earns
   nothing, so sUSDfr holders receive the interest on the whole USD 11.04 million loan book, about
   1.38 times their own capital.
3. A 10% protocol fee on interest and a 10% performance fee on vault gains above the high-water
   mark come out first.

The rate moves with each of these. With all USDfr staked, the same book would produce about 11.6%
simple. The leverage works the same way on losses: a credit loss beyond the protection layers
below falls on sUSDfr holders alone.

The rate reflects interest as it is earned, before cash arrives. On 30 September the Renewables
cash legs paid 7,948.59 USDC of interest for the period since funding, and the next coupons are
due on 20 December 2026 (USD 20 Digital Assets facility), 31 December 2026 (Renewables), 24 January,
26 January and 2 February 2027 (the USD 5.15 million Digital Assets tranches), and 30 January 2027
(first cash interest on Renewables facility 16). Of total current principal, 21.4% sits in pure PIK
legs and 27.7% includes the two mixed cash+PIK facilities (USD 176,577 at 9.00% cash / 7.75% PIK
and USD 500,000 at 6.00% cash / 9.00% PIK, whose PIK portions are added to principal rather than
paid in cash).

## Loss protection

Losses fall first on curator first-loss capital, then on the sGROVE coverage reserve, and only
then on sUSDfr holders.

| Layer | Capital on 30 November | How it works |
| --- | --- | --- |
| 1. Curator first-loss, posted by Forest Road | 500,000 USDfr in Renewables; 1 USDfr in Digital Assets | Absorbs losses in its own class only |
| 2. sGROVE coverage reserve | 10,000 USDfr | Shared by every class; a single loss can use all of it |
| 3. sUSDfr holders | 7,982,693 USDfr of vault assets | Bears every loss the first two layers do not cover |

In Renewables, Forest Road's own first-loss capital equals 8.8% of current principal (`500,000`
USDfr against `5,683,422` USDfr), at least an order of magnitude more than the default rate we
expect on these facilities. Digital Assets relies mainly on its daily-attested liquid collateral,
described above (`31.58%` current loan-to-value).

Forest Road deposited the 10,000 USDfr in the coverage reserve on 14 October
([transaction](https://etherscan.io/tx/0xb04a7d0c16a1b677834cf783fe0e6e8bd554562e380e5c7b2e3dcc7ec5d2ad76)).
The reserve earns nothing and can only be drawn to cover a loss.

## Exits

sUSDfr exits run only through the redemption queue:

- Each request waits out a 21-day minimum hold and cannot be cancelled.
- After the hold, requests fill strictly first in, first out.
- Settlement can pay out at most 1.67% of idle USDC in each one-day window: 3,397 USDC on 30
  November, from 203,400 USDC idle.
- Each request is paid at the share value when it settles, not when it is made.

On 30 November, 8,843.15 sUSDfr was queued across seven open requests (`15` earlier requests have
already completed).

The cap is a share of idle cash, so it shrinks as cash goes out. With no new deposits or
repayments, about 129,000 USDC could be paid out in the first 60 days. Beyond that, exits wait
for new cash: deposits, coupons (starting 20 and 31 December 2026 and late January / early
February 2027) and principal, with final Renewables maturity in May 2029. Direct USDfr-to-USDC
redemption by verified holders is instant but draws on the same idle reserve.

In a large exit, waits would run to months. The queue exists so that no holder can force a fire
sale or overtake another.

USDfr and sUSDfr holders can also sell directly for USDC on third-party Uniswap v4 pools at the
market price, which can differ from par or the vault's exchange rate:
- [USDfr/USDC Uniswap v4 pool](https://app.uniswap.org/explore/pools/ethereum/0x72ef9130b1c7bd2daa49405e618b7ad27eb90e03c893629ba1d28a4562fc7b55)
- [sUSDfr/USDC Uniswap v4 pool](https://app.uniswap.org/explore/pools/ethereum/0x1d8694445872d16931c729de06086ccbdc4089875ee73fb6119963a922c92d5a)

Forest Road intends to keep USDfr as liquid as is feasible while still earning a high rate for
sUSDfr holders. Separately, the live Morpho Blue USDC/sUSDfr market on [/markets](/markets)
supports USDC lending and sUSDfr-collateralized USDC borrowing (`50,009.87 USDC` total supplied
and `7,763.27 USDC` available liquidity on 30 November 2026).

## Security findings in the deployed contracts

The currently active Ethereum mainnet proxies have not yet been upgraded for the LMV Stage 2
remediation release, so the deployed contracts still carry open findings from Corrovera Security's
reviews and from our continuous testing on mainnet forks. None has caused a loss. The two most
relevant to depositors, LMV-09 and LMV-18, could only cause one if a borrower stopped paying:

- LMV-09 needs a borrower to miss a payment and the loan to be marked past due, which the
  contracts allow only 21 days after the missed date. The resulting mark must also exceed the
  first-loss capital and coverage reserve in front of depositors; until it does, it does not lower
  exit prices at all. On top of that, LMV-09 needs about USD 6 million of capital, aged queue
  positions, a particular keeper ordering, and a KYC-approved address.
- LMV-18 needs a facility to default and a loss to be realized.

Every payment due so far has been made, and no payment falls due before 20 December 2026 (for the
USD 20 digital-assets facility), 31 December 2026 (for Renewables), or 24 January 2027 (for the
USD 5.15 million digital-assets tranches). So no borrower can miss a payment before then, and no
loan can be marked past due before 10 January 2027 (for the USD 20 facility) or 21 January 2027
(for Renewables). A default for any other reason, such as insolvency, would need Forest Road's
servicer and both attesters to declare it.

**Upgrade status (2 December 2026).** Both LMV-09 and LMV-18, together with the contract
findings from Corrovera Security's November reviews, are fixed in audited commit `ee9b228a`
(`ee9b228ad05e5a5888c1aa496ea53318036d37a3`), which passed Corrovera's independent re-audit
(`PASS` on the delta remediation, 24 November 2026) and full hosted CI security gates (`66/66`).
All 15 Stage 1 release-monitor components, all 38 Stage 2 contracts and libraries from `ee9b228a`
(alongside 4 reused audited components), and the post-Facility-16 `LMVReleaseGuardV2`
(`0xF0797B1014f147f9a76a261b373b6b3313eeAb88`, deployed 30 November in
[`0xf307…9cc14`](https://etherscan.io/tx/0xf3079018dfcb58d35f3d930ac9233f561605d917976bbcc27ea5bd6433a9cc14))
are finalized on Ethereum mainnet and verified `exact_match` on Sourcify.

The upgrade runs in two timelocked governance stages:

1. **Stage 1 (Preliminary release monitor) - EXECUTED (29 November 2026).** Proposal
   `0xd14e120817bfd084d717dd230118014889c4909d51eb01ec3694a4255c102ce1` was executed at Ethereum
   block `26,523,513`
   ([execution tx](https://etherscan.io/tx/0x8344b5c3c541ea7b97a29b2518f69e080cb7739fd26690984f1a90c044a16b3e)),
   upgrading `ReserveManager` to the Stage 1 release-history monitor.
2. **Stage 2 (Core LMV proxy upgrades) - ACTIVE (`1,000,000,000 GROVE FOR`).**
   Submitted on **30 November 2026 at 20:30 UTC** at Ethereum block `26,530,495`
   ([submission tx](https://etherscan.io/tx/0x6f4d05b8e61dcea66b2159c936fff929710afb71d95b80c137d2ef66c2671719),
   proposal ID `0x9392f41bd0ea00e3190576a76a2fce93262323cf4b16678045728d1875373c1a`) under
   `LMVReleaseGuardV2` (`0xF079…Ab88`, opening settlement liquidity `153,399.94 USDC`), and voted
   **FOR** on **1 December 2026 at 20:30 UTC** at Ethereum block `26,537,666`
   ([vote tx](https://etherscan.io/tx/0x37832e6cbfbfab4e4fe66ae46dca82effd1fafae3821a5ef29263aed0507284a)).
   Voting closes and the proposal can queue permissionlessly from **3 December 2026 (20:30 UTC)**,
   with earliest execution from **5 December 2026 (20:30 UTC)**.
   **Until Stage 2 executes, the live proxies remain on their pre-LMV implementations and LMV-09 /
   LMV-18 remain Open on chain.**

Off-chain keeper, web-app, and points readiness for Stage 1 and Stage 2 was completed on
25 November 2026: the audited `ee9b228a` liquidation bot (`HV-01` cold-block `stateOverride` gas
estimation and `JO-08` per-marked-leg gas scaling) and the updated 147-contract activity keeper
were rolled out and live-verified alongside the queue keeper; `forestroadvault.com` added
fail-closed exit-freeze detection (`JO-04`/`LC-03`/`KF-01`) and `HV-09` cold-relief gas headroom;
and `points.forestroadvault.com` was updated to allowlist both pre-Stage-2 and Stage 2
`PointsModule` implementations. `FRV-NEW-02` in the [audit register](/docs/audit) remains labelled
**Open** pending independent Corrovera confirmation (and no live on-chain liquidation transaction
is executed while no position is liquidatable).

| Finding | Relevant only if | Earliest on today's book | Status and plan |
| --- | --- | --- | --- |
| LMV-09 | A borrower misses a payment and the loan is marked past due | 21 January 2027 (10 January for the USD 20 facility; 14 February+ for the USD 5.15m Digital Assets tranches) | Open on live proxies. Fixed and Corrovera re-audited (`ee9b228a`); Stage 1 executed 29 Nov ([`0x8344…6b3e`](https://etherscan.io/tx/0x8344b5c3c541ea7b97a29b2518f69e080cb7739fd26690984f1a90c044a16b3e)); Stage 2 proposal `0x9392…3c1a` submitted 30 Nov ([`0x6f4d…1719`](https://etherscan.io/tx/0x6f4d05b8e61dcea66b2159c936fff929710afb71d95b80c137d2ef66c2671719), earliest execution **5 Dec 2026, 20:30 UTC**) |
| LMV-18 | A facility defaults and a loss is realized | No payment can be missed before 20 December 2026 (31 December for Renewables), and no facility has defaulted or taken a loss | Open on live proxies. Same fix, verification and Stage 2 execution schedule (**5 Dec 2026, 20:30 UTC**) |

A governance upgrade takes at least five days from proposal: a one-day delay, a two-day vote and a
two-day Timelock. Other open, accepted and deferred findings, with their exact conditions, are in
the [audit register](/docs/audit).

## Changes since 14 October

| Date | Change |
| --- | --- |
| 2 Dec | Base & BSC native Curve pool and multi-venue smart routing deployed to `forestroadvault.com` (`0e6a2575`, all Base/BSC switches held OFF pending post-Stage-2 execution windows). Operations Safe executed compliance allowlist updates for `BscRedeemComposer` ([`0x69f0…35cf`](https://etherscan.io/tx/0x69f0bed93485e5c1cde5ebe37ea1c9c8670e18efcf591bba88f028edf66135cf)) and Solana Day-0 Deposit & Redeem composers ([`0x731d…b397`](https://etherscan.io/tx/0x731dee8391f97c47e2ea3970279b10de4de3d5154d825ecc53209d07ee8fb397)). Solana Day-0 native bridge programs (`susdfr_rate_receiver` `3aGd4sDx…`, paused `susdfr_oft` `9sdSA6pd…`, SPL `sUSDfr` mint `9NEJopis…`, handed off to 5-day Squads v4 Vault `4GTKuxTk…zk4P7`) and four paused Ethereum Solana-bridge contracts (`0x4703…0347`, `0xca76…74CC`, `0x4b02…B266`, `0x3e81…7b0F`, Sourcify-verified) deployed ahead of timelocked governance `FRV-SOL-01`. |
| 1 Dec | LMV Stage 2 core upgrade proposal `0x9392…3c1a` voted **FOR** (`1,000,000,000 GROVE`, [`0x3783…284a`](https://etherscan.io/tx/0x37832e6cbfbfab4e4fe66ae46dca82effd1fafae3821a5ef29263aed0507284a); earliest queue 3 Dec 20:30 UTC, earliest execute 5 Dec 20:30 UTC). Cross-chain proposals `FRV-BASE-02` Part 1 (`0x488d…35db`, [`0xfb8c…de38`](https://etherscan.io/tx/0xfb8cd3ce2835832dcb50510e0764b21940069c042a4b76777db4005a1118de38)) and `FRV-BSC-REDEEM-01` (`0xa3c6…21b4`, [`0x2da1…d35e`](https://etherscan.io/tx/0x2da17e982f2f248e72ca8765df64ae437bc5c99ce72da3a67113cf75dee5d35e)) submitted on Ethereum mainnet (earliest execution 6 Dec 20:32 UTC). Corrovera Security completed independent fix-check review of the post-Stage-2 US 30/360 accrual candidate (`0 C / 0 H / 0 M / 0 L`, held until after LMV Stage 2). |
| 30 Nov | Renewables facility 16 originated and funded (`500,000 USDfr` mixed `6.00%` cash / `9.00%` PIK at `4.25%` LTV, maturing 30 November 2028, [`0x12ea…77f5`](https://etherscan.io/tx/0x12eac4a56e87f8de4d2fd00074aedc3fc608a91619484ba81440f3c32fc477f5)). Post-Facility-16 `LMVReleaseGuardV2` (`0xF079…Ab88`) deployed and Sourcify-verified `exact_match` ([`0xf307…9cc14`](https://etherscan.io/tx/0xf3079018dfcb58d35f3d930ac9233f561605d917976bbcc27ea5bd6433a9cc14)), and LMV Stage 2 core upgrade proposal `0x9392…3c1a` submitted on Ethereum mainnet ([`0x6f4d…1719`](https://etherscan.io/tx/0x6f4d05b8e61dcea66b2159c936fff929710afb71d95b80c137d2ef66c2671719); voting opens 1 Dec 20:30 UTC, earliest execution 5 Dec 20:30 UTC). |
| 29 Nov | All three queued Ethereum governance proposals executed: Stage 1 release-history monitor ([`0x8344…6b3e`](https://etherscan.io/tx/0x8344b5c3c541ea7b97a29b2518f69e080cb7739fd26690984f1a90c044a16b3e)), `FRV-BASE-01` Ethereum↔Base LayerZero bridge activation ([`0x54f5…c94d`](https://etherscan.io/tx/0x54f50185989deb70979f0519e46cb3e168850133fe2035ecc6910404227dc94d)), and `FRV-010` Digital Assets LTV and borrower-concentration updates ([`0x5ff3…5f7c`](https://etherscan.io/tx/0x5ff34e9f50e3b0c016845104c6da87ad77caca50d6e0cf506669a42d7c8c5f7c)). Global continuous live APY display deployed to `forestroadvault.com`. |
| 25 Nov | Stage 1 governance proposal `0xd14e…2ce1` voted **FOR** (`1,000,000,000 GROVE`, [`0x1b3b...cd78`](https://etherscan.io/tx/0x1b3bfc20a54b8e57cde1dfb9d35d351cdcaa943c2a8ae896bd1cd1b92311cd78)). Pre-Stage-2 off-chain updates deployed and live-verified across all surfaces: audited `ee9b228a` liquidation bot (`HV-01` cold-relief `stateOverride` + `JO-08`; `FRV-NEW-02` retained Open in register pending independent Corrovera confirmation), activity-keeper catalog covering all 38 Stage 2 runtimes and 11 proxy transitions, queue keeper confirmed ready (`MAX_REQUESTS=10`, 8M settlement gas limit), `forestroadvault.com` Stage 2 fail-closed exit-freeze & cold-relief gas headroom, and `points.forestroadvault.com` Stage 2 `PointsModule` dual-implementation allowlist. |
| 24 Nov | Stage 1 governance proposal submitted on Ethereum mainnet ([`0x83a8...f698`](https://etherscan.io/tx/0x83a86e829acec35568c6a1040f57dc4ebcb0dbe99f49d524232fc4044948f698)). All 38 new Stage 2 contracts and libraries from audited commit `ee9b228a` deployed and Sourcify-verified (`exact_match`). Live proxies remain unchanged until governance executes. |
| 24 Nov | Corrovera Security completed independent delta re-audit of commit `ee9b228a` (`PASS` on delta remediation), and exact-commit hosted CI security gates completed `66/66` green. |
| 20 Nov | All 15 Stage 1 preliminary release-monitor components deployed and verified on Ethereum mainnet. |
| 17 Nov | Renewables facility 15 originated and funded (`176,577 USDfr` mixed cash+PIK facility at 16.75% fixed: 9.00% cash / 7.75% PIK, maturing 29 May 2029). |
| 4 Nov | Digital Assets facility 14 originated and funded (`750,000 USDfr` at 12.5% fixed, maturing 4 November 2027). |
| 28 Oct | Digital Assets facility 13 originated and funded (`2,000,000 USDfr` at 12.5% fixed, maturing 28 October 2027). |
| 26 Oct | Digital Assets facility 12 originated and funded (`2,400,000 USDfr` at 12.5% fixed, maturing 26 October 2027). |
| 21 Oct | Morpho sUSDfr/USDC borrowing and lending page ([/markets](/markets)) deployed to production; lending, borrowing and Treasury supply switches are live (`50,009.87 USDC` lent / `7,763.27 USDC` available liquidity on 30 Nov). |

## Limits and operating assumptions

- The USD 100 million value is a bootstrap concentration floor, not a deposit cap. It does not
  authorize minting USDfr without USDC and waives no concentration check.
- Two attesters must both sign each credit fact. If either is unavailable, attested servicing
  waits until governance replaces it.
- An extreme loss that exhausts every layer can leave a sub-USDC-unit rounding remainder.
  Value-sensitive operations then fail closed until a funded, rate-limited worker supplies the
  exact correction.
- The module-wide Guardian pause has been rehearsed on a fork but not yet run as a live drill.

Reviews reduce risk; they do not prove that software, custody, governance, keepers, signers or
real-world loan facts cannot fail.
