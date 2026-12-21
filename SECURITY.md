# Security Policy

> **Live Ethereum mainnet deployment (V2, chain 1, deployed block 26,006,832, September 2026;
> LMV Stage 2 executed 6 December 2026 at block 26,569,101; `FRV-30360-01`, `FRV-YN-STEP0-01`, and
> `YieldNetworkVault v5.0` live 13 December 2026; Equity-Carry Vaults `frQQQ` & `frSPY` deployed
> 20 December 2026 and permissionless Uniswap v4 public deposits live 21 December 2026).**
> Forest Road Vault V2 is live on Ethereum mainnet and holds real capital across active borrower
> facilities, `YieldNetworkVault v5.0` (`0xc995...DEd5`), Equity-Carry Vaults (`frQQQ`
> `0x2d77...116a` & `frSPY` `0xFa45...465c`), a live Morpho Blue USDC/sUSDfr market,
> Uniswap v4 liquidity pools, and live Ethereum↔BNB Smart Chain, Ethereum↔Base, and
> Ethereum↔Solana LayerZero V2 `SUSDfrOFT` token bridges and rate feeds (BNB Smart Chain web routes
> and `/equity-carry` are live on `https://forestroadvault.com`; Base and Solana website switches
> remain default OFF pending final web sign-off). Primary USDfr minting and direct USDC redemption
> are KYC-gated; holding, transferring, staking (`sUSDfr`), swaps, Morpho lending/borrowing, and
> Equity-Carry Vault Uniswap v4 deposits (`allowlistEnabled = false`, Route `0` deactivated) are
> open to non-blocked addresses. Treat every defect affecting deployed contracts, bridges, keepers
> or the web interface as live.
>
> **Audit & open-finding status (21 December 2026):**
> - **Latest full-system V2 audit:** **21 November 2026** (Corrovera 22-workstream review of
>   `1a26a72b`, `0 C / 0 H`), followed by Corrovera delta re-audit **`PASS`** (**24 November 2026**,
>   `ee9b228a`, `66/66` CI Run #753). **LMV Stage 1** (29 Nov, `0x8344...6b3e`) and **LMV Stage 2**
>   (6 Dec, block `26,569,101`, `0xdd4b...00f3`) executed on Ethereum mainnet, upgrading all 11 core
>   UUPS proxies, activating `ConservativeExitImpairmentSource` (`0x4385...e8CC`), and **closing
>   `LMV-09`, `LMV-14`, `LMV-18`, `FRV-NEW-01`, and `FRV-NEW-03..07` on live proxies**.
> - **December 2026 live contract releases & verification:** US 30/360 accrual (`FRV-30360-01`,
>   `0 C / 0 H / 0 M / 0 L`) and `sUSDfr` Step 0 (`FRV-YN-STEP0-01`, `0x00Be...A3f2`) executed live
>   on **13 December 2026** (block `26,619,580`, `0xcbbf...5e97`). **Yield Network Vault v5.0 Option
>   A** (`0xc995...DEd5` / `0x891c...49C1`) cleared Corrovera Round-2 **`GO`** (`0 C / 0 H / 0 M /
>   0 L`, `11/11` closed on `0023e07c`) and deployed live on **13 December 2026**. On **14 December
>   2026**, the Corrovera Core Smart-Contract & 4-Chain Verification Brief recorded `0 C / 0 H / 0 M`
>   across `1,378,304` stateful invariant calls (including `2,048` live mainnet-fork calls at block
>   `26,626,822`) and exact `0`-wei 4-chain bridge conservation. See [`audit-reports/`](audit-reports/README.md).
> - **Formal mathematical verification (18 December 2026, internal machine-checked proof suite):**
>   `0` mathematical bugs across deployed Ethereum V2 core accounting libraries and
>   `YieldNetworkVaultMath v5.0` (`PR #195` `30ead8da` + `PR #199` review remediation, verified
>   green in live hosted CI Run `50397580468`, `0` changes to `contracts/src/`): `68/68` Halmos
>   `0.3.3` real-bytecode symbolic properties (`3,122` paths via patched Halmos `0.3.3` + `cvc5-int`,
>   `0` bounded loops, wrapper soundness gate `6/6` controls, `10/10` vacuity-gate mutations
>   caught), `89/89` Lean `4.14.0` algebraic theorems (`879` kernel declarations, `0` `sorry`, `0`
>   custom axioms, `12` SHA-256 source locks), and `14` Foundry differential fuzz/regression tests
>   (`22,003` local / `11,267` CI runs, `0` divergences), enforced continuously in CI. See
>   [Formal Math Verification Report](https://forestroadvault.com/docs/audit/2026-12-18-formal-math-verification).
> - **Equity-Carry Vaults (`frQQQ` & `frSPY`, live 20–21 December 2026):** `0 C / 0 H / 0 M` open
>   across frozen smart contracts (`3cb93cd2`), Option 2 Uniswap v4 deposit routing
>   (`DexUSDfrStakeSUSDfrRoute` + `UniswapV4DexSwapAdapter`, Corrovera Crucible Fix-Check #1 **`GO`**
>   `0 C / 0 H / 0 M / 0 L / 2 I` on `74880769`, `4/4` Etherscan verified), AWS KMS policy signers
>   (`GO`, `217/217` tests), and `equity-carry-keeper/` (`94/94` tests). See
>   [Equity-Carry Vault Reviews](https://forestroadvault.com/docs/audit/2026-12-20-equity-carry-vault-reviews).
> - **Sole live V2 structured Open item (`FRV-NEW-02`):** Off-chain Ethereum Morpho liquidation-bot
>   update (`ee9b228a` with `HV-01` and `JO-08`) was rolled out and live-verified on 25 November
>   2026, upgraded 6 December with batched scans and RPC failover, and is retained **Open** in the
>   register pending independent Corrovera confirmation. See
>   [Live Deployment Status](https://forestroadvault.com/docs/status) and the
>   [Audit Register](https://forestroadvault.com/docs/audit) before reporting.

## Reporting a vulnerability

Email **jevans@forestroad.com**. Please do not open a public issue for anything that affects the
safety of deployed contracts, off-chain infrastructure or user funds.

Include the affected contract, endpoint or component, the exact preconditions required to reach
it, and the impact you believe it has. A reproducible proof-of-concept test (for example, a
Foundry fork test) is the most useful thing you can send. If you would rather establish a private
channel before sending details, say so and we will.

## What happens next

We will acknowledge receipt, tell you plainly whether we consider it a finding and at what
severity, and agree disclosure timing with you.

Findings that survive validation are published on the
[audit register](https://forestroadvault.com/docs/audit) with their severity and disposition —
**including findings we accept or defer rather than fix**. Reproduction detail is withheld while
a mechanism is live and unremediated, which is a deliberate exception to publishing in full.
Reporters are credited unless they ask not to be.

There is no bug bounty at this stage.

## Scope

| Category | Scope |
|---|---|
| **In scope (Live Ethereum V2)** | Core protocol contracts (`USDfr`, `sUSDfr` impl `0x00Be...A3f2`, `MintRedeemController`, `ReserveManager`, `RedemptionQueue`, `ClaimBridge`, `WaterfallEngine`, `DefaultManager`, `CollateralRegistry`, `AttestationOracle`, `ComplianceRegistry`, `CuratorModule`, `GROVE`, `sGROVE`, `FRGovernor`, `Timelock`, `PointsModule`, `AssessedImpairmentSource`, `ConservativeExitImpairmentSource`, `MtmAtomicExecutor`, `SUSDfrExitValueOracle`), live `YieldNetworkVault v5.0 Option A` (`0xc995...DEd5` + `YieldNetworkVaultMath` `0x891c...49C1`), and live Equity-Carry Vaults (`frQQQ` `0x2d77...116a` & `frSPY` `0xFa45...465c`, `BestExecutionRouter`, `EquityCarryOracle`, `CowOrderEscrow`, `DexUSDfrStakeSUSDfrRoute`, `UniswapV4DexSwapAdapter`, and `PythAggregatorV3Adapter`), verified on Etherscan/Sourcify and published at [Deployed Addresses](https://forestroadvault.com/docs/addresses). |
| **In scope (Cross-chain & preview)** | Live Ethereum↔BSC, Ethereum↔Base, and Ethereum↔Solana LayerZero V2 `SUSDfrOFTAdapter` / `SUSDfrOFT` token bridges, composers, and rate feeds (BNB Smart Chain web routes are live; Base and Solana website switches remain default OFF pending final web sign-off); Solana curator subscription vault program (devnet preview `3ZPRvNDUDRZuZ8Hug873JtSDJueA8D7PEVE21uLLAvwh` — not yet on Solana mainnet). |
| **In scope (Web interface & APIs)** | `frontend/` (`https://forestroadvault.com`, including `/app`, `/markets`, `/equity-carry`, `/yn`, `/api/rpc`, and `/api/equity-carry/*`) where a defect could mislead a user about on-chain state, leak credentials, bypass RPC/rate protections or construct a harmful transaction. |
| **In scope (Withheld off-chain services)** | Deployment scripts, settlement/MTM/valuation/activity/bridge/checkpoint keepers, Morpho liquidation bots and operational tooling are withheld from the public repository. If you believe you have found a defect affecting them, please still report it. |
| **Not live on mainnet** | The separate BNB Smart Chain credit protocol (`bsc/`), the Solana curator vault mainnet deployment, the retired dormant `YieldNetworkVault` v4.5 (`0xfA44...B6d7`, `tvlCapUsdc = 0`), and any parked/disabled routes are not live on mainnet. |

Historical Sepolia testnet deployments retain bootstrap admin privileges, use a mock stablecoin
and run with open concentration limits; findings that depend solely on testnet configuration are
expected rather than production vulnerabilities. If you are unsure whether something is
configuration or a defect, report it and let us make that call.

## Good-faith research

We have no interest in pursuing good-faith security research, and nothing in this policy waives
any right. Please test against your own local deployment or a local mainnet fork rather than live
mainnet or production infrastructure, do not access or modify data that is not yours, and do not
degrade the service for other users.

## Known and published

Before reporting, check the [audit register](https://forestroadvault.com/docs/audit),
[`audit-reports/`](audit-reports/README.md), and
[live status page](https://forestroadvault.com/docs/status): remediated findings (including
`LMV-09`, `LMV-14`, and `LMV-18`, closed on live Ethereum proxies on 6 December 2026) and open,
accepted, and deferred findings (including `FRV-NEW-02` and accepted economic/governance tradeoffs)
are published there with their exact conditions and triggers. Independent confirmation of a
published finding is still welcome — particularly evidence that one is reachable under weaker
conditions or has greater impact than recorded.
