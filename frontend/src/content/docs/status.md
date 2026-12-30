# Live Deployment Status

**Updated 29 December 2026.** Forest Road Vault V2 is live on Ethereum mainnet and lending to
real borrowers. Bootstrap administration has been surrendered to timelocked governance. On **6
December 2026 at 05:35:59 UTC** (block `26,569,101`,
[`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3)),
timelocked **LMV Stage 2 governance proposal `0x9392…3c1a` executed on Ethereum mainnet**, upgrading
all 11 core UUPS proxies to audited commit `ee9b228a`, activating `ConservativeExitImpairmentSource`
(`0x4385…e8CC`), and **closing `LMV-09`, `LMV-14`, and `LMV-18` on live proxies** (`sUSDfr` share
price `$1.049204` and `$8,042,032.80` vault assets at block `26,569,114`, zero exchange-rate
discontinuity). The same morning, `FRV-BASE-02` Part 2 executed on Base (`3,000,000` compose gas,
Base block `66,725,330`), and later on 6 December the Corrovera-cleared Core Ethereum Keeper Upgrade
Wave (`GO_FOR_MERGE`, `0 C / 0 H / 0 M`) rolled out live with distinct-origin secondary RPC failover
active across the core Ethereum keepers. On **7 December 2026**, timelocked proposals
**`FRV-BASE-02` Part 1** (`300,000` ETH-to-Base rate-feed gas, block `26,576,462`) and
**`FRV-BSC-REDEEM-01`** (unpausing `BscRedeemComposer` and granting `EXECUTOR_ROLE`, block
`26,576,465`) executed on Ethereum mainnet, all three BSC off-chain keepers entered active send
mode, and Digital Assets pilot **Facility #1 (`20 USDfr`) was repaid in full** (bringing the book to
**15 active performing facilities** out of 16 originated). On **8 December 2026**, **`FRV-SOL-01`**
executed on Ethereum (block `26,583,510`, `05:37 UTC`) and **Solana Squads `#3`** executed at slot
`478,881,445` (`05:55 UTC`), unpausing `susdfr_oft` and the three pausable Ethereum Solana
composers (`SolanaCctpDepositComposer`, `SolanaCctpBuyComposer`, and `SolanaRedeemComposer`,
alongside non-pausable `SolanaRateSender`), completing Squads v4 Vault application-owner
(`OftStore`/`RateState`) acceptance (following the 2 December native program loader upgrade
authority handoff), and launching all four Solana keepers in active send mode with verified
LayerZero V2 ETH-to-Solana rate pushes (`RateState` fresh at `$1.050142`).
On **13 December 2026 at `06:36:35 UTC`** (block `26,619,580`, tx `0xcbbf4b7d...5e97`), all three
post-Stage-2 Ethereum governance proposals executed atomically on mainnet: **`FRV-30360-01`** (US
30/360 period-exact linearized accrual, upgrading `ClaimBridge`, `ReserveManager`, `WaterfallEngine`,
and `DefaultManager`), **`FRV-YN-STEP0-01`** (upgrading `sUSDfr` to `0x00Be...A3f2` with live
`accountingIndices()`), and **`FRV-YN-EXEMPT-01`**. Following execution, the BSC 1:1 Primary Mint
policy was re-pinned to the upgraded `ReserveManager` and `sUSDfr` implementations (`PR #146`), and
**Yield Network Vault v5.0 Option A** (one-way 90-day floor with 100% upside
pass-through) completed **Corrovera Round-2 Re-Audit `GO` (`0 C / 0 H / 0 M / 0 L`, `11/11` prior
findings closed on `0023e07c`)**, merged onto `main` (`PR #149`, `acfb8fec`), and **deployed LIVE on
Ethereum mainnet on 13 December 2026** (`YieldNetworkVaultMath` `0x891c...49C1` at block `26,622,820`,
`YieldNetworkVault` `0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5` at block `26,622,821`, superseding
the permanently dormant v4.5 vault `0xfA44...B6d7` at `tvlCapUsdc = 0`). The same day, the AWS KMS
policy signer and Railway `yn-checkpoint-keeper` entered active send mode targeting `0xc995...DEd5`,
`OperationsSafe` enabled compliance and depositor allowlisting (`allowlistEnabled = true`),
`TreasurySafe` set the initial `$100,000,000 USDC` TVL cap and proposed `FRV-YN-EXEMPT-02`, which
**executed on Ethereum mainnet on 20 December 2026 at `04:52:23 UTC`** (block `26,669,316`,
[`0x34ab…2783`](https://etherscan.io/tx/0x34ab77c7738bb598ea34ad3cae99ed2cd66209add3ff81c14bd139ee11b82783)),
setting `ComplianceRegistry.isProtocolExempt(0xc995…DEd5) = true` and retiring custody points to
`0`. Following Ethereum PoS finality, **[/yn](/yn) transitioned to Option A Phase 2**
(`YN_POINTS_ENABLED=true`, with Yield Network depositor points live from Day 0). On **20–21 December
2026**, Forest Road deployed **Equity-Carry Vaults (`frQQQ` `0x2d77…116a` for Nasdaq-100 / `QQQx`
and `frSPY` `0xFa45…465c` for S&P 500 / `SPYx`, upgrade authority locked to the 48-hour
`ForestRoadTimelock`)**, activated 24/7 slippage-gated AWS KMS keepers (`100 bps` max slippage
collar; first live mainnet `frQQQ` settlement at block `26,672,804` and 2-part ComposableCoW TWAP
equity fill of `1.005730 QQQx`), deployed and Etherscan-verified `4/4` permissionless Uniswap v4
`USDC → USDfr → sUSDfr` deposit routes (`DexUSDfrStakeSUSDfrRoute`: `frQQQ` `0x4b9f…eD1d`, `frSPY`
`0xEFEd…38e6`; Corrovera Crucible Fix-Check #1 **`GO`**, `0 C / 0 H / 0 M / 0 L`), deactivated
primary mint Route `0`, and opened permissionless public deposits (`allowlistEnabled = false`) on
both vaults at block `26,679,446` (zero primary `USDfr` minting; see the
[Equity-Carry Vaults guide](/docs/equity-carry)). On **26–28 December 2026**, `FRV-ECV-EXEMPT-01`
(block `26,712,842`) and **`FRV-ECV-OPTION3-01`** (block `26,728,640`,
[`0xc46c…413c`](https://etherscan.io/tx/0xc46c5c5c9c26153861671d576d8a419a93f8370caaa899a274d8c8b001d2413c))
executed atomically on mainnet, upgrading both `frQQQ` and `frSPY` to audited Option 3 two-bucket
implementation `0xcFEC…5971` (reactivating primary Route `0` for KYC-allowlisted deposits while
keeping non-KYC deposits strictly DEX-only via Uniswap v4 Route `2`), and the Track 1 Uniswap v4
Instant Liquidity stack (`frQQQ` `EquityCarryDiscountHook` `0xD5ce…2888` seeded with `$25,000 USDC`
at block `26,731,477`, `frSPY` Hook `0x9515…e888` deployed unfunded, and zero-custody shared
`EquityCarryDiscountRouter` `0x37C4…22ae`) launched live and verified on Etherscan. On **29 December
2026**, immutable **`SUSDfrExitValueOracleV2`** (`0x346C…09eE`, block `26,735,470`) and staged
next-release upgrade implementations were deployed and verified on Etherscan and Sourcify ahead of
timelocked governance and staged Morpho V2 market migration (live proxy implementations remain
unchanged pending governance).
All protocol, loan-book, collateral, queue, and Morpho figures below reflect a single pinned
Ethereum mainnet snapshot at **block `26,627,169` (`07:57:59 UTC`, 14 December 2026)**:
`11,280,282.11 USDfr` live minted supply, `11,309,565.40 USDfr` total recognized backing
(`11,096,144.93 USDfr` deployed credit face plus `213,420.47 USDC` idle reserve),
`8,348,271.10 USDfr` in `sUSDfr` vault assets (`$1.052918` share price), USD 37.03 million Gross
Collateral & Reserves (`333.73%` of loans), `0.00%` net default rate, and the Ethereum Morpho
USDC/sUSDfr market live with `50,009.87 USDC` supplied (`42,246.59 USDC` borrowed,
`7,763.27 USDC` available liquidity). On **11 December 2026**, **BNB Smart Chain** opened live on
`forestroadvault.com` with the seeded Curve `sUSDfr/USDT` pool (`0x0926...27ec`,
`25,205.77 USDT` + `51,687.65 sUSDfr`), cross-chain Buy, 1:1 Primary Mint (re-pinned 13 Dec),
1:1 Redeem, and Morpho Blue USDT Lending active (BNB Chain Morpho Borrowing remains held OFF
pending borrower/liquidation liquidity). Base and Solana website switches remain held OFF pending
final web sign-off. The [transparency dashboard](/transparency) shows protocol figures live, and
the [deployed-addresses page](/docs/addresses) lists every contract.

Minting USDfr and redeeming it directly for USDC require a KYC-verified address. Holding,
transferring and staking are open to any wallet that is not sanctions- or jurisdiction-blocked.

## The loan book

Fifteen active facilities (16 originated; Digital Assets pilot Facility #1 of `20 USDfr` principal
and `0.527730 USDfr` accrued interest, `20.527730 USDfr` total face, was repaid in full on 7
December 2026) remain outstanding. Three distinct principal/balance bases are reported separately
so portfolio tables reconcile without ambiguity at **block `26,627,169` (`14 December 2026, 07:57:59 UTC`)**:

1. **Cumulative original funded principal (all 16 originated facilities):** `10,826,596.91 USDfr`;
2. **Live contractual principal (incl. 30 Sep capitalized PIK on loans 2, 4, 6, 8, 10 minus repaid Facility #1):** `10,833,421.53 USDfr`;
3. **Deployed credit face (incl. uncapitalized accrued interest):** `11,096,144.93 USDfr` (`+262,723.40 USDfr` above live contractual principal, `+269,548.02 USDfr` above cumulative original funded principal).

All active facilities are performing, every payment due so far has been made (including the first
quarterly Renewables payment date on 30 September and Facility #1's full payoff on 7 December), and
past-due exposure is zero.

| Sector | Facilities | Live contractual principal (incl. capitalized PIK, 14 Dec) | Deployed credit face (incl. uncapitalized accrued interest, 14 Dec) | Rate | Loan-to-value | Next payment | Maturity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Renewables | 12: five USD 1m tranches to one borrower (each booked as a cash leg and a PIK leg, with 30 Sep PIK interest capitalized), one USD 176,577 mixed cash+PIK facility (9.00% cash / 7.75% PIK), and one USD 500,000 mixed cash+PIK facility (related party, 6.00% cash / 9.00% PIK, funded 30 Nov) | 5,683,422 | 5,863,955 | 16.60% blended fixed (16.75% on USD 5.18m; 15.00% on USD 0.50m) | 55% on USD 5.18m; 4.25% on USD 0.50m | 31 Dec 2026 (30 Sep paid), then every 92 days (first cash interest on mixed facility 16 due 30 Jan 2027) | 30 Nov 2028 (USD 0.50m) and 29 May 2029 (USD 5.18m) |
| Digital Assets (related party) | 3 active (4 originated; USD 20 pilot Facility #1 repaid in full 7 Dec): USD 2.4m, USD 2.0m and USD 0.75m cash-pay facilities | 5,150,000 | 5,232,190 | 12.5% fixed | 33.48%: collateral valued at USD 15.63m on 14 Dec (01:22 UTC) | 24 Jan, 26 Jan and 2 Feb 2027 (USD 5.15m tranches), then every 90 days | 26 Oct to 4 Nov 2027 |

**Concentration denominator (admission floor vs. actual book).** On-chain admission checks in
`CollateralRegistry` measure concentration against `max(totalBookExposure, USD 100 million bootstrap floor)`.
The global per-borrower default limit is 15% (`USD 15 million` at floor). Governance proposal
`FRV-010` (`0xfe9a…ee3`, executed 29 November 2026 in
[`0x5ff3…5f7c`](https://etherscan.io/tx/0x5ff34e9f50e3b0c016845104c6da87ad77caca50d6e0cf506669a42d7c8c5f7c))
set 35% (`USD 35 million` at floor) borrower-limit overrides for the two existing borrowers and
lifted Digital Assets class concentration from 20% to 35%. Divided by **actual outstanding book**
at block `26,627,169` (`$11.10M`), Renewables accounts for `52.85%` and Digital Assets for `47.15%`
of the live book (above the 35% class parameters), whereas against the `$100M` admission-floor
denominator enforced on-chain those classes stand at `5.86%` and `5.23%`, leaving substantial
admission headroom under the configured 35% caps.

**Related party.** The digital-assets sector lends to Forest Road's own trading subsidiary, and
Renewables facility 16 (`USD 500,000` mixed cash+PIK) is also a related-party facility, so Forest
Road is originator, servicer and an affiliate of those borrowers. The digital-assets facilities are
for cash management: originations take time, and rather than leave depositor funds idle while they
complete, the protocol can lend them to the trading business against liquid digital-asset
collateral. Forest Road's digital-assets business has a strong record of deploying capital
profitably while staying liquid.

Digital-asset collateral is valued daily with 2-of-n attester signatures. Healthy daily marks are
screened off-chain against LTV thresholds and submitted directly to `AttestationOracle.attest()`
(which records the signed valuation without running on-chain LTV threshold checks; daily healthy
valuations continue to settle through direct `AttestationOracle.attest()`, most recently attested
on **14 December 2026 at `01:22:12 UTC`**). When a mark breaches the class's margin-call (`82.5%`
LTV under executed `FRV-010`) or liquidation (`90%` under `FRV-010`) threshold (or cures an open
margin call), keepers relay the signed valuation through the separate `MtmAtomicExecutor.execute()`
route, which attests the mark and executes liquidation, margin call, or cure atomically in the
same transaction (and intentionally reverts on a healthy mark with no open call). New lending in
the class may start at no more than 75% loan-to-value. On **14 December 2026 (`01:22:12 UTC`)**,
attested collateral across the three active Digital Assets facilities stood at **USD 15,628,374**
against **USD 5,232,190** of principal and accrued interest (**`33.48%` loan-to-value**). Any
amount lent to these facilities is no longer idle cash, so until it is repaid it lowers the daily
exit capacity described under Exits.

## Where the yield comes from

The sUSDfr exchange rate rose from `1.049699` to `1.052918` USDfr over the seven days to
**14 December 2026** (blocks `26,576,769` to `26,627,169`, `7.031` elapsed days), a `0.31%` gain
(`0.3067%`). That is about `15.9%` a year simple (`15.92%`), or `17.2%` compounded (`17.23%`),
consistent with the live continuous-accrual rate on `/api/yield` (`17.10%` gross senior APY /
`15.39%` net senior APY as of 14 December). Both the Morpho sUSDfr/USDC market oracle and Pendle
SY track this same exchange rate (`1.052918`), and Pendle shows this realized rate as the
underlying APY. It is a past rate, not a forecast, and it excludes any value from the points
program.

Three things set it:

1. The performing loans carry a nominal contractual coupon of `14.64%` p.a. weighted by live
   contractual principal (`16.60%` blended on `USD 5,683,422` of Renewables contractual principal
   and `12.50%` on `USD 5,150,000` of Digital Assets contractual principal = `14.64886%`, truncated
   to whole basis points as `14.64%` on-chain; weighting instead by deployed credit face incl.
   accrued interest of `USD 5.86m` / `USD 5.23m` gives `~14.67%`), alongside `USD 213,420` of
   idle USDC reserve (`USD 11.31` million total recognized backing). Contractual coupon figures
   are nominal annualized projections before protocol and vault fees, not guaranteed or realized
   cash returns.
2. `74.0%` (`74.01%`) of minted USDfr is staked (`8,348,271` of `11,280,282 USDfr`). Unstaked
   USDfr earns nothing, so sUSDfr holders receive the interest on the whole `USD 11.10` million
   loan book, about `1.33` times their own capital.
3. A 10% protocol fee on interest and a 10% performance fee on vault gains above the high-water
   mark come out first.

The rate moves with each of these. With all USDfr staked, the same book would produce about `11.4%`
simple. The leverage works the same way on losses: a credit loss beyond the protection layers
below falls on sUSDfr holders alone.

The rate reflects interest as it is earned, before cash arrives. On 30 September the Renewables
cash legs paid 7,948.59 USDC of interest for the period since funding, Digital Assets pilot Facility
#1 repaid in full on 7 December 2026, and the next coupons are due on 31 December 2026 (Renewables),
24 January, 26 January and 2 February 2027 (the USD 5.15 million Digital Assets tranches), and 30
January 2027 (first cash interest on Renewables facility 16). Of total current principal, 21.4% sits
in pure PIK legs and 27.7% includes the two mixed cash+PIK facilities (USD 176,577 at 9.00% cash /
7.75% PIK and USD 500,000 at 6.00% cash / 9.00% PIK, whose PIK portions are added to principal rather
than paid in cash).

## Loss protection

Ordinary facility credit losses fall first on that loan's own class curator first-loss pool, then
on the shared sGROVE coverage reserve, and only then on sUSDfr holders. By contrast, reserve
custody incidents (`CuratorModule.absorbGlobalLoss`) and impaired direct USDfr-to-USDC exit draws
can draw globally across all curator classes rather than being confined to one class.

| Layer | Capital (14 Dec, block `26,627,169`) | Requirement & target | How it works |
| --- | --- | --- | --- |
| 1. Curator first-loss, posted by Forest Road | Class 2 Renewables: `500,000.00 USDfr`; Class 5 Digital Assets: `1.00 USDfr` (Classes 1, 3, 4: `0 USDfr`) | Renewables: `5,863,955 USDfr` required / `10,000,000 USDfr` target (`0` headroom); Digital Assets: `5,232,190 USDfr` required / `10,000,000 USDfr` target (`0` headroom) | Absorbs ordinary facility credit losses in its own class only; reserve custody incidents (`absorbGlobalLoss`) and impaired direct exits can draw globally across classes |
| 2. sGROVE coverage reserve | `10,000 USDfr` | Shared across all classes | Shared by every class; a single loss can use all of it |
| 3. sUSDfr holders | `8,348,271 USDfr` of vault assets | Residual senior absorber | Bears every loss the first two layers do not cover, bounded by vested `sUSDfr.totalAssets()` |

In Renewables, Forest Road's own first-loss capital equals 8.8% of current principal (`500,000`
USDfr against `5,683,422` USDfr), at least an order of magnitude more than the default rate we
expect on these facilities. Digital Assets relies mainly on its daily-attested liquid collateral,
described above (`33.48%` current loan-to-value), rather than its `1.00 USDfr` class pool.

**Vested-loss ceiling.** If a realized credit loss exceeds curator capital, sGROVE coverage, and
the vault's vested `sUSDfr.totalAssets()`, `DefaultManager.realizeLoss` reverts rather than
silently impairing unstaked `USDfr`. Governance may then invoke
`ReserveManager.recognizePrincipalImpairment` to recognize the unabsorbable residual on-chain,
reducing recognized backing below `USDfr` supply and making direct `USDfr`-to-`USDC` redemptions
sub-par pro-rata while closing 1:1 minting.

Forest Road deposited the 10,000 USDfr in the coverage reserve on 14 October
([transaction](https://etherscan.io/tx/0xb04a7d0c16a1b677834cf783fe0e6e8bd554562e380e5c7b2e3dcc7ec5d2ad76)).
The reserve earns nothing and can only be drawn to cover a loss.

## Exits

sUSDfr exits run only through the redemption queue, which settles in **USDfr** (converting claimed
USDfr to **USDC** through `MintRedeemController.redeem` is a separate, KYC-gated step):

- Each request waits out a **21-day minimum** admission hold (`RedemptionQueue.redeemCooldown`,
  configurable by timelocked governance between **21 and 180 days**, currently **21 days** from
  `requestedAt`, and applied dynamically to already-irrevocable pending requests) and cannot be cancelled.
- After the hold, requests fill strictly first in, first out in **USDfr**.
- Settlement can distribute at most **1.67% of settlement-qualified idle USDC**
  (`ReserveManager.settlementLiquidity()`) in each one-day window: **`2,562.12 USDfr`** on
  **14 December 2026**, from **`153,420.47 USDC`** of seasoned idle reserves (out of
  `213,420.47 USDC` total idle reserves, with `60,000.00 USDC` of recent primary mint inflows
  currently in its 21-day seasoning window). Separately from the request hold above, newly
  deposited primary USDC seasons for **21 days** before entering `settlementLiquidity()`, whereas
  verified borrower servicing receipts qualify immediately.
- Each request is priced in USDfr at the conservative share value when it settles, not when it is made.

On **14 December 2026** (block `26,627,169`), **`103,879.49 sUSDfr`** was queued across **9 open
requests** (`18` earlier requests have already completed out of `27` total requests submitted).

Because the daily cap is `1.67%` of remaining settlement-qualified idle reserves, each day's
allowance decays multiplicatively (`remaining_t = remaining_0 × (1 - 0.0167)^t`) rather than
stopping abruptly at day 60. Once all `213,420.47 USDC` of current idle reserves is seasoned,
assuming every daily USDfr payout is redeemed for USDC with no new cash inflows, cumulative 60-day
settlements reach `~135,725 USDfr` (`63.6%`), leaving `~77,696 USDC` idle after day 60 and a
day-61 settlement budget of `~1,297.52 USDfr` (`1.67% × 77,695.96`; from the currently seasoned
`153,420.47 USDC` alone, 60-day cumulative settlements are `~97,568 USDfr`). Larger exits
therefore depend on new cash inflows: deposits, scheduled coupons (starting 31 December 2026 and
late January / early February 2027), and principal repayments (with final Renewables maturity in
May 2029). Direct USDfr-to-USDC redemption by KYC-verified holders is instant but draws on the
same idle USDC reserve.

In a large exit, waits would run to months. The queue exists so that no holder can force a fire
sale or overtake another.

USDfr and sUSDfr holders can also sell directly on secondary AMM pools at the
market price, which can differ from par or the vault's exchange rate:
- [USDfr/USDC Uniswap v4 pool (Ethereum)](https://app.uniswap.org/explore/pools/ethereum/0x72ef9130b1c7bd2daa49405e618b7ad27eb90e03c893629ba1d28a4562fc7b55)
- [sUSDfr/USDC Uniswap v4 pool (Ethereum)](https://app.uniswap.org/explore/pools/ethereum/0x1d8694445872d16931c729de06086ccbdc4089875ee73fb6119963a922c92d5a)
- [sUSDfr/USDT Curve StableSwap-NG pool (BNB Smart Chain)](https://bscscan.com/address/0x0926404f90Cb0368b6a1f8bcAC6c9247F12427ec) (instant non-KYC USDT liquidity, paired with cross-chain 1:1 Ethereum FIFO Queue redemptions via `BscRedeemComposer` on [/app](/app))

Forest Road intends to keep USDfr as liquid as is feasible while still earning a high rate for
sUSDfr holders. Separately, [/markets](/markets) hosts both the live Ethereum Morpho Blue
USDC/sUSDfr market (`50,009.87 USDC` total supplied, `42,246.59 USDC` borrowed, and
`7,763.27 USDC` available liquidity on 14 December 2026) and the live BNB Smart Chain Morpho Blue
USDT/sUSDfr market (`0x4392…de8d`, USDT lending live since 11 December 2026 with `0.00 USDT`
supplied/borrowed; borrowing held off pending liquidity).

## Security findings in the deployed contracts

On **6 December 2026 at 05:35:59 UTC** (Ethereum block `26,569,101`,
[`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3)),
timelocked **LMV Stage 2 governance upgraded all 11 core Ethereum mainnet proxies** to audited
commit `ee9b228a` (`ee9b228ad05e5a5888c1aa496ea53318036d37a3`), **closing `LMV-09`, `LMV-14`, and
`LMV-18` on live contracts** well ahead of the next scheduled cash coupon due date (31 December
2026 for Renewables, following Facility #1's full payoff on 7 December 2026) and earliest scheduled
past-due date (21 January 2027). Neither finding caused any loss prior to remediation, and every
payment due so far has been made.

**Upgrade status (6 December 2026).** Both LMV-09 and LMV-18, together with the contract findings
from Corrovera Security's November reviews, were remediated in audited commit `ee9b228a`, which
passed Corrovera's independent re-audit (`PASS` on the delta remediation, 24 November 2026) and
full hosted CI security gates (`66/66`), with all components finalized on Ethereum mainnet and
verified `exact_match` on Sourcify.

Both timelocked governance stages are now **EXECUTED**:

1. **Stage 1 (Preliminary release monitor) - EXECUTED (29 November 2026).** Proposal
   `0xd14e120817bfd084d717dd230118014889c4909d51eb01ec3694a4255c102ce1` was executed at Ethereum
   block `26,523,513`
   ([execution tx](https://etherscan.io/tx/0x8344b5c3c541ea7b97a29b2518f69e080cb7739fd26690984f1a90c044a16b3e)),
   upgrading `ReserveManager` to the Stage 1 release-history monitor.
2. **Stage 2 (Core LMV proxy upgrades) - EXECUTED (6 December 2026, `05:35:59 UTC`).** Proposal
   `0x9392f41bd0ea00e3190576a76a2fce93262323cf4b16678045728d1875373c1a` (submitted 30 Nov
   [`0x6f4d…1719`](https://etherscan.io/tx/0x6f4d05b8e61dcea66b2159c936fff929710afb71d95b80c137d2ef66c2671719),
   voted **FOR** with `1,000,000,000 GROVE` 1 Dec
   [`0x3783…284a`](https://etherscan.io/tx/0x37832e6cbfbfab4e4fe66ae46dca82effd1fafae3821a5ef29263aed0507284a))
   executed at Ethereum block `26,569,101`
   ([execution tx](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3)),
   upgrading all 11 core UUPS proxies (`USDfr`, `sUSDfr`, `ReserveManager`, `RedemptionQueue`,
   `ClaimBridge`, `WaterfallEngine`, `DefaultManager`, `CollateralRegistry`, `CuratorModule`,
   `PointsModule`, `AssessedImpairmentSource`), activating `ConservativeExitImpairmentSource`
   (`0x43854EE26D293D9f5E4B01045ED4C2013964e8CC`), and verifying `currentExchangeRate() ==
   previewRedeem(1e24)` (`1.049204900630120581`) with zero discontinuity.

Off-chain keeper, web-app, and points readiness for Stage 2 completed ahead of execution (including
the 5 December `/api/rpc` allowlist update for `ConservativeExitImpairmentSource`), and on
6 December the Corrovera-cleared Core Ethereum Keeper Upgrade Wave (`GO_FOR_MERGE`, `0 C / 0 H /
0 M`) rolled out across the Ethereum keeper stack with distinct-origin secondary RPC failover active
across the core Ethereum keepers. `FRV-NEW-02` in the [audit register](/docs/audit)
remains labelled **Open** pending independent Corrovera confirmation (and no live on-chain
liquidation transaction is executed while no position is liquidatable).

| Finding | Relevant only if | Earliest on today's book | Status |
| --- | --- | --- | --- |
| LMV-09 | A borrower misses a payment and the loan is marked past due | 21 January 2027 (Renewables; 14 February+ for the USD 5.15m Digital Assets tranches) | **Remediated on live proxies (6 Dec 2026).** Fixed in audited `ee9b228a`; Stage 1 executed 29 Nov ([`0x8344…6b3e`](https://etherscan.io/tx/0x8344b5c3c541ea7b97a29b2518f69e080cb7739fd26690984f1a90c044a16b3e)) and Stage 2 executed 6 Dec ([`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3), block `26,569,101`). |
| LMV-14 | A Pending facility is funded after cancellations or parameter cuts raise its concentration share | New Pending facility funding | **Remediated on live proxies (6 Dec 2026).** Funding-time concentration recheck (`BridgeFundingLib.checkFunding`) fixed in audited `ee9b228a` and activated in Stage 2 ([`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3), block `26,569,101`). |
| LMV-18 | A facility defaults and a loss is realized | Next scheduled cash coupon date is 31 December 2026 (Renewables); separately, an authorized servicer with 2-of-n `DefaultDeclared` / `LossRealized` attestations may record a credit event prior to a scheduled coupon date if warranted by independent default evidence. No facility has defaulted or taken a loss. | **Remediated on live proxies (6 Dec 2026).** Fixed in audited `ee9b228a` and activated in Stage 2 ([`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3), block `26,569,101`). |

A governance upgrade takes at least five days from proposal: a one-day delay, a two-day vote and a
two-day Timelock. Other open, accepted and deferred findings, with their exact conditions, are in
the [audit register](/docs/audit).

## Changes since 14 October

| Date | Change |
| --- | --- |
| 20–21 Dec | **Equity-Carry Vaults (`frQQQ` & `frSPY`) deployed LIVE on Ethereum mainnet with permissionless Uniswap v4 deposits (`allowlistEnabled = false`):** deployed `frQQQ` (`0x2d77…116a`, Nasdaq-100 / `QQQx`) and `frSPY` (`0xFa45…465c`, S&P 500 / `SPYx`) with upgrade authority locked to the 48-hour `ForestRoadTimelock` (`0x28B3…120E`, verified at finalized block `26,669,824`), activated 24/7 slippage-gated AWS KMS keepers (`100 bps` max collar; first live mainnet `frQQQ` batch settled at block `26,672,804` and 2-part ComposableCoW TWAP buy filled `1.005730 QQQx`), deployed and Etherscan-verified `4/4` Option 2 Uniswap v4 `USDC → USDfr → sUSDfr` deposit routes (`DexUSDfrStakeSUSDfrRoute`: `frQQQ` `0x4b9f…eD1d`, `frSPY` `0xEFEd…38e6`; Corrovera Crucible Fix-Check #1 **`GO`**, `0 C / 0 H / 0 M / 0 L`), deactivated primary mint Route `0`, opened permissionless public deposits (`allowlistEnabled = false`, zero primary `USDfr` minting) at block `26,679,446`, and launched [/equity-carry](/equity-carry) live on `forestroadvault.com` (see [Equity-Carry Vaults guide](/docs/equity-carry) and [Audit Record](/docs/audit/2026-12-20-equity-carry-vault-reviews)). |
| 20 Dec | **`FRV-YN-EXEMPT-02` executed on Ethereum mainnet and [/yn](/yn) cut over to Option A Phase 2:** executed at `04:52:23 UTC` (block `26,669,316`, [`0x34ab…2783`](https://etherscan.io/tx/0x34ab77c7738bb598ea34ad3cae99ed2cd66209add3ff81c14bd139ee11b82783)), setting `ComplianceRegistry.isProtocolExempt(0xc995…DEd5) = true` and retiring wrapper custody points to `0` (`trackedBalances == (0, 0)`, `pointsOfWallet == 0`). Following Ethereum PoS finality, updated `1-yield-network-vault-mainnet.json` to `"preExemptionLaunch": false`, pinned the Phase-2 manifest SHA-256 (`d16b3207…ad2d`), and enabled `YN_POINTS_ENABLED=true` on `forestroadvault.com`. |
| 18 Dec | **Core Smart-Contract Math Formal Verification merged (`PR #195`, `30ead8da`, plus `PR #199` review remediation) and published** ([Formal Math Report](/docs/audit/2026-12-18-formal-math-verification)): machine-checked proofs across unmodified live Ethereum V2 core math libraries and `YieldNetworkVaultMath v5.0` recorded **0 math defects** (`0` changes to `contracts/src/`), verified green in live hosted CI Run `50397580468`: **68/68** Halmos `0.3.3` real-bytecode symbolic properties across 9 suites (`3,122` paths via patched Halmos `0.3.3` + `cvc5-int`, `0` bounded loops, in-repo wrapper soundness gate `6/6` controls, `14/14` witness tests, `10/10` vacuity-gate mutations caught), **89/89** Lean `4.14.0` algebraic theorems (`879` kernel declarations, `0` `sorry`, `0` custom axioms, `12` SHA-256 provenance locks), **14** Foundry differential fuzz/regression tests against a line-by-line verified Solidity transcription of the Lean definitions (`22,003` local / `11,267` CI runs, `0` divergences), 8 internal adversarial rounds plus remediation of all 4 Medium and 11 Low items from an independent internal proof review (recheck pending), and continuous CI enforcement (`lean-math` + `symbolic`). |
| 16–17 Dec | **`FRV-YN-EXEMPT-02` queued on Ethereum mainnet** (Timelock ETA `2026-12-18T20:56:23Z` ahead of Yield Network Vault v5.0 Phase-2 retroactive points cutover). Deployed website reliability and UX updates to `forestroadvault.com`: automatic wallet chain switching across multi-chain tabs, expandable FIFO redemption queue diagnostics and guardian-pause handling on `/app` and `/transparency`, live APY stale-if-error backoff hardening, and direct single-call pre-flight simulation for external institutional Safes on `/markets`. |
| 14 Dec | **Corrovera Core Smart-Contract & 4-Chain Verification Brief published** ([Audit Register entry](/docs/audit/2026-12-14-core-verification-brief-corrovera) and public repo `audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md`): automated verification across live production core contracts, `YieldNetworkVault v5.0`, `sGROVE`, and 4-chain LayerZero v2 bridge recorded `0 C / 0 H / 0 M`, `42` stateful invariants + `15` ACL/queue regression tests (`1,378,304` calls including `2,048` live Ethereum mainnet fork calls at block `26,626,822`, `0` reverts), exact `0`-wei 4-chain `sUSDfr` bridge conservation (`100,787.172802 sUSDfr`), `17/17` runtime bytecode parity, `48h` Ethereum / `5-day` Solana timelocks, and `0/4` deployer admin roles. |
| 13 Dec | **`FRV-30360-01`, `FRV-YN-STEP0-01`, and `FRV-YN-EXEMPT-01` executed on Ethereum mainnet** (`06:36:35 UTC`, block `26,619,580`), activating US 30/360 linearized accrual across `ClaimBridge`, `ReserveManager`, `WaterfallEngine`, and `DefaultManager` and upgrading `sUSDfr` (`0x00Be...A3f2`) with live `accountingIndices()`. BSC 1:1 Primary Mint re-pinned post-upgrade (`PR #146`). **Yield Network Vault v5.0 Option A deployed LIVE on Ethereum mainnet and opened on [/yn](/yn) (Phase 1):** cleared Corrovera Round-2 `GO` (`0 C / 0 H / 0 M / 0 L`, `11/11` closed on `0023e07c`), deployed `YieldNetworkVaultMath` (`0x891c...49C1`, block `26,622,820`, [`0xa77f...a92a`](https://etherscan.io/tx/0xa77fbe8d78c9609e3177c3056700d0ef0123484cabd4737bbdbce43a7263a92a)) and `YieldNetworkVault` (`0xc995...DEd5`, block `26,622,821`, [`0xb29c...977f`](https://etherscan.io/tx/0xb29ca1afed92aab59d09b3d708101580e22e0fcfbee2ea76f899c7089aea977f)), launched `yn-checkpoint-keeper` in active send mode, enabled compliance and depositor allowlisting ([`0x9ffb...d859a`](https://etherscan.io/tx/0x9ffb78e04aa6cd97bb50d1bbf84bc54fd13107b91f90170b34b4c0355a3d859a)), proposed `FRV-YN-EXEMPT-02` ([`0x0688...f7da8`](https://etherscan.io/tx/0x0688141b244fe1102b9baf6dd1e818d968d359a69eba069222b259dd1adf7da8), voting opens 14 Dec `17:41:23 UTC`, earliest execute 18 Dec `17:41:24 UTC`), set the initial `$100,000,000 USDC` TVL cap ([`0x74af...afa5`](https://etherscan.io/tx/0x74af0362c0e90aafde2a164ced88c3ba4a0d652fee44c6fa9d6012a0ec63afa5)), and enabled `/yn` in Phase 1 (`YN_POINTS_ENABLED=false` until Day-5 retroactive points cutover). |
| 11 Dec | **BNB Smart Chain LIVE on `forestroadvault.com`:** Seeded the native BSC Curve `sUSDfr/USDT` pool (`0x0926…27ec`, `25,205.77 USDT` + `51,687.65 sUSDfr`), activated the Phase 2 BSC deployment manifest, and enabled BNB Chain Buy, Curve instant swaps, 1:1 Primary Mint, 1:1 Redeem (`BscRedeemComposer`), and Morpho Blue USDT Lending (`0x4392…de8d`; Morpho Borrowing held off pending USDT liquidity). All three 12-13 December governance proposals (`FRV-30360-01`, `FRV-YN-STEP0-01`, `FRV-YN-EXEMPT-01`) are queued on-chain. |
| 10 Dec | **`FRV-30360-01` queued on-chain** via `FRGovernor` (`proposalEta` `2026-12-12T09:34:23Z`), while `FRV-YN-STEP0-01` and `FRV-YN-EXEMPT-01` conclude their voting windows ahead of queueing for conditional 12 December execution. Off-chain keeper gas-optimization release rolled out across Ethereum, Base, BSC, and Solana keepers (priority-fee floor calibration, quiet-gas deferral, and LayerZero rate-push cooldown hardening). |
| 8 Dec | **Solana Native Bridge live on-chain:** `FRV-SOL-01` executed on Ethereum (`05:37 UTC`, block `26,583,510`, [`0xbd02…c96c`](https://etherscan.io/tx/0xbd02bceb24ab413b499d43423b8c3472ad666e638dccdfabdf570f9baa94c96c)) and **Solana Squads `#3`** executed at slot `478,881,445` (`05:55 UTC`), unpausing `susdfr_oft` and the three pausable Ethereum Solana composers (`SolanaCctpDepositComposer`, `SolanaCctpBuyComposer`, `SolanaRedeemComposer`, alongside non-pausable `SolanaRateSender`), executing Squads v4 Vault (`4GTK…zk4P7`) application-owner (`OftStore`/`RateState`) acceptance (separate from the 2 Dec native program loader upgrade authority move), and launching all four Solana keepers in active send mode with verified LayerZero V2 ETH-to-Solana rate pushes (`RateState` fresh at `$1.050142`). `yn-checkpoint-keeper` AWS KMS signer provisioned, funded, and wired live in watch mode ahead of conditional 12 December `YieldNetworkVault` v4.5 launch. Base, BSC, Solana, and `/yn` website switches remain OFF pending final web sign-off. |
| 7 Dec | **`FRV-BASE-02` Part 1** (`300,000` ETH-to-Base rate-feed gas, block `26,576,462`, [`0x30c0…75e6`](https://etherscan.io/tx/0x30c0e4d4ea2536e26885ba0bca9e7015b43abb2bffaaa0fe42f79df4237e75e6)) and **`FRV-BSC-REDEEM-01`** (unpausing `BscRedeemComposer` `0x3bbe…530C` and granting `EXECUTOR_ROLE`, block `26,576,465`, [`0x7633…88d3`](https://etherscan.io/tx/0x763336a523a835389b75a44e6091f37f5716baa236fcee060c8ab1c4d73a88d3)) executed on Ethereum mainnet, and the BSC redemption executor transitioned to active send mode alongside the BSC rate pusher and liquidation bot. Digital Assets pilot **Facility #1 (`20 USDfr` principal / `20.527730 USDfr` full face) repaid in full**, leaving 15 active performing facilities. Three post-Stage-2 proposals (`FRV-30360-01` US 30/360 accrual, `FRV-YN-STEP0-01` v4.5 ReserveManager/sUSDfr prep, and `FRV-YN-EXEMPT-01` `YieldNetworkVault` protocol-exemption) entered governance (`Pending` at block `26,584,271`, `Active` at block `26,587,146`) with earliest conditional execution on 12 December 2026. |
| 6 Dec | **LMV Stage 2 (`0x9392…3c1a`) executed on Ethereum mainnet** at `05:35:59 UTC` (block `26,569,101`, [`0xdd4b…00f3`](https://etherscan.io/tx/0xdd4bcfe4969c984d72182919285c9cd09788b84f65368db4e3b17184933600f3)), upgrading all 11 core UUPS proxies to `ee9b228a`, activating `ConservativeExitImpairmentSource` (`0x4385…e8CC`), and closing `LMV-09`, `LMV-14`, and `LMV-18` on live proxies. `FRV-BASE-02` Part 2 executed on Base ([`0xb91c…c43c`](https://basescan.org/tx/0xb91c79aada7a6ab1fb5cc51cb1d44d9401d1ae15d069c6424f9cbb896f19c43c), raising compose gas to `3,000,000`), and `FRV-SOL-01` was queued on Ethereum ([`0x3e01…f48b`](https://etherscan.io/tx/0x3e01b58a4d4f3458fb631009099ac8dc369ababb39da27abdc2911d0f311f48b), unlocks 8 Dec `05:36 UTC`). Frontend dependency advisory pins deployed to `forestroadvault.com` (`e07e96b4`), and the Corrovera-cleared Core Ethereum Keeper Upgrade Wave (`GO_FOR_MERGE`, `0 C / 0 H / 0 M`) rolled out live with distinct-origin secondary RPC failover active across the core Ethereum keepers. |
| 5 Dec | `forestroadvault.com` deployed the Stage 2 `ConservativeExitImpairmentSource` (`0x4385…e8CC`) `/api/rpc` allowlist update (`7563bee7`) ahead of Stage 2 cutover. |
| 4 Dec | `FRV-BASE-02` Part 1 ([`0x811d…793d`](https://etherscan.io/tx/0x811dfd7ecf9dc322328093eeb8cbcf370e2cab6597161a0bd1cedc6bf42f793d)) and `FRV-BSC-REDEEM-01` ([`0x0aef…0ec3`](https://etherscan.io/tx/0x0aefbf7b533928166727daefa39bd456c485458c4327289ecd7e7fce24a00ec3)) queued on Ethereum mainnet (earliest execution 6 Dec `21:31–21:32 UTC`). |
| 3–4 Dec | Multi-chain website security remediation rounds (`PRs #93–#100`) deployed to `forestroadvault.com` while holding all Base, BSC, and Solana switches OFF pending final Corrovera website sign-off. |
| 2 Dec | Base & BSC native Curve pool and multi-venue smart routing deployed to `forestroadvault.com` (`0e6a2575`, all Base/BSC switches held OFF pending post-Stage-2 execution windows). Operations Safe executed compliance allowlist updates for `BscRedeemComposer` ([`0x69f0…35cf`](https://etherscan.io/tx/0x69f0bed93485e5c1cde5ebe37ea1c9c8670e18efcf591bba88f028edf66135cf)) and Solana Day-0 Deposit & Redeem composers ([`0x731d…b397`](https://etherscan.io/tx/0x731dee8391f97c47e2ea3970279b10de4de3d5154d825ecc53209d07ee8fb397)). Solana Day-0 native bridge programs (`susdfr_rate_receiver` `3aGd4sDx…`, paused `susdfr_oft` `9sdSA6pd…`, SPL `sUSDfr` mint `9NEJopis…`, with native program loader upgrade authority transferred on 2 Dec to 5-day Squads v4 Vault `4GTKuxTk…zk4P7`) and four Ethereum Solana-bridge contracts: three paused composers (`SolanaCctpDepositComposer` `0xca76…74CC`, `SolanaCctpBuyComposer` `0x4b02…B266`, `SolanaRedeemComposer` `0x3e81…7b0F`) plus non-pausable `SolanaRateSender` (`0x4703…0347`), all Sourcify-verified, deployed ahead of timelocked governance `FRV-SOL-01`. |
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
- **Oracle signature quorums:** `AttestationOracle` enforces `2-of-n` signatures for all eight
  financial and risk kinds (`CreditIssued`, `Valuation`, `PaymentReceived`, `DefaultDeclared`,
  `LossRealized`, `PastDueCured`, `TermsAmended`, and `AccrualOpening`), and `1-of-n` for the two
  documentary perfection kinds (`AssignmentExecuted` and `UCCFiled`). Already-accepted standing
  facts do not require re-signing; if either attester is unavailable for new `2-of-n` facts,
  attested servicing waits until governance replaces it.
- **Rounding correction & separate operational conditions:** An extreme loss that exhausts every
  layer can leave a sub-USDC-unit rounding remainder; value-sensitive operations then fail closed
  until a funded, rate-limited worker supplies the exact whole-USDC correction. Facility funding,
  whole-USDC rounding recapitalization, and post-recovery reconciliation checks are separate
  conditions governed independently on-chain.
- The module-wide Guardian pause has been rehearsed on a fork but not yet run as a live drill.

Reviews reduce risk; they do not prove that software, custody, governance, keepers, signers or
real-world loan facts cannot fail.
