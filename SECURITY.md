# Security Policy

> **Live Ethereum mainnet deployment (V2, chain 1, deployed block 26,006,832, September 2026;
> LMV Stage 2 executed 6 December 2026 at block 26,569,101).**
> Forest Road Vault V2 is live on Ethereum mainnet and holds real capital across active borrower
> facilities, a live Morpho Blue USDC/sUSDfr market, Uniswap v4 liquidity pools, and live
> Ethereum↔BNB Smart Chain, Ethereum↔Base, and Ethereum↔Solana LayerZero V2 `SUSDfrOFT` token
> bridges and rate feeds (website multi-chain switches remain default OFF pending final web
> sign-off). Primary USDfr minting and direct USDC redemption are KYC-gated; holding, transferring,
> staking (`sUSDfr`), swaps and Morpho lending/borrowing are open to non-blocked addresses. Treat
> every defect affecting deployed contracts, bridges, keepers or the web interface as live.
>
> **Upgrade & open-finding status (10 December 2026):** **LMV Stage 1** (29 November 2026,
> `0x8344...6b3e`) and **LMV Stage 2** (6 December 2026, block `26,569,101`, `0xdd4b...00f3`) have
> **executed on Ethereum mainnet**, upgrading all 11 core UUPS proxies to Corrovera re-audited
> commit `ee9b228a`, activating `ConservativeExitImpairmentSource` (`0x4385...e8CC`), and
> **closing `LMV-09`, `LMV-14`, and `LMV-18` on live proxies**. Off-chain liquidation-bot update
> **`FRV-NEW-02`** (`ee9b228a` with `HV-01` and `JO-08`) was rolled out and live-verified on
> 25 November 2026, upgraded 6 December with batched scans and RPC failover, and is retained
> **Open** in the register pending independent Corrovera confirmation. See
> [Live Deployment Status](https://forestroadvault.com/docs/status) and the
> [Audit Register](https://forestroadvault.com/docs/audit) before reporting.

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
| **In scope (Live Ethereum V2)** | Core protocol contracts (`USDfr`, `sUSDfr`, `MintRedeemController`, `ReserveManager`, `RedemptionQueue`, `ClaimBridge`, `WaterfallEngine`, `DefaultManager`, `CollateralRegistry`, `AttestationOracle`, `ComplianceRegistry`, `CuratorModule`, `GROVE`, `sGROVE`, `FRGovernor`, `Timelock`, `PointsModule`, `AssessedImpairmentSource`, `ConservativeExitImpairmentSource`, `MtmAtomicExecutor`, `SUSDfrExitValueOracle`) verified on Etherscan/Sourcify and published at [Deployed Addresses](https://forestroadvault.com/docs/addresses). |
| **In scope (Cross-chain & preview)** | Live Ethereum↔BSC, Ethereum↔Base, and Ethereum↔Solana LayerZero V2 `SUSDfrOFTAdapter` / `SUSDfrOFT` token bridges, composers, and rate feeds (website routes remain default OFF pending web sign-off); Solana curator subscription vault program (devnet preview `3ZPRvNDUDRZuZ8Hug873JtSDJueA8D7PEVE21uLLAvwh` — not yet on Solana mainnet). |
| **In scope (Web interface & APIs)** | `frontend/` (`https://forestroadvault.com`) where a defect could mislead a user about on-chain state, leak credentials, bypass RPC/rate protections or construct a harmful transaction. |
| **In scope (Withheld off-chain services)** | Deployment scripts, settlement/MTM/valuation/activity/bridge/checkpoint keepers, Morpho liquidation bots and operational tooling are withheld from the public repository. If you believe you have found a defect affecting them, please still report it. |
| **Not live on mainnet** | The separate BNB Smart Chain credit protocol (`bsc/`), the Solana curator vault mainnet deployment, `YieldNetworkVault` v4.5 (awaiting 12 December 2026 governance & CREATE2 deployment), and any parked/disabled routes are not live on mainnet. |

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

Before reporting, check the [audit register](https://forestroadvault.com/docs/audit) and
[live status page](https://forestroadvault.com/docs/status): remediated findings (including
`LMV-09`, `LMV-14`, and `LMV-18`, closed on live Ethereum proxies on 6 December 2026) and open,
accepted, and deferred findings (including `FRV-NEW-02` and accepted economic/governance tradeoffs)
are published there with their exact conditions and triggers. Independent confirmation of a
published finding is still welcome — particularly evidence that one is reachable under weaker
conditions or has greater impact than recorded.
