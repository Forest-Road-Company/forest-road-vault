# Forest Road Vault

Forest Road Vault is a real-world-credit protocol. On Ethereum it accepts canonical USDC, issues
USDfr against recognized backing, and routes earned interest to the sUSDfr vault (24 decimals).
Identified off-chain facilities sit behind a three-layer loss cascade: curator first-loss capital,
sGROVE coverage, then senior principal.

Off-chain facts enter through an m-of-n attestation oracle. The contracts enforce quorum, payload
binding, expiry and replay protection; they cannot independently verify legal documents or
real-world payments.

> **Regulatory notice (Directive 6):** Nothing in this repository is a securities-law
> representation or an offer to sell any instrument; token characterization is a matter for counsel.

## Current deployment status (21 December 2026)

**Ethereum V2 is live on mainnet** (deployed block `26,006,832`, September 2026; **LMV Stage 2
executed 6 December 2026** at block `26,569,101`; **`FRV-30360-01` US 30/360 and `FRV-YN-STEP0-01`
executed 13 December 2026** at block `26,619,580`; **Equity-Carry Vaults `frQQQ` & `frSPY`
deployed 20 December 2026** and **permissionless Uniswap v4 deposits opened 21 December 2026**)
with continuous cash and PIK interest accrual active from genesis and bootstrap administration
surrendered to timelocked governance.

| Surface | Status (21 December 2026) |
| --- | --- |
| **Ethereum V2 core** | Live on mainnet: 15 active performing facilities (16 originated; Digital Assets Facility #1 `20 USDfr` repaid in full 7 Dec; at block `26,627,169` on 14 Dec `USDfr` supply was `11,280,282.11 USDfr`, total recognized backing `11,309,565.40 USDfr`, idle `213,420.47 USDC`, `sUSDfr` vault assets `$8,348,271.10` at share price `$1.052918`, `0.00%` net default rate). |
| **Morpho Blue market** | Live USDC/sUSDfr market (`https://forestroadvault.com/markets`, lending/borrowing/Treasury switches ON; `50,009.87 USDC` supplied, `42,246.59 USDC` borrowed, `7,763.27 USDC` available liquidity on 14 Dec). |
| **Uniswap v4 & Pendle** | Live `USDfr/USDC` and `sUSDfr/USDC` Uniswap v4 pools plus Pendle SY wrappers (`SY-sUSDfr`, `SY-USDfr`). |
| **Base Mainnet stack** | `FRV-BASE-01` executed 29 Nov (`0x54f5...c94d`), `FRV-BASE-02` Part 2 (`3.0M` compose gas) executed 6 Dec (`0xb91c...c43c`, Base block `66,725,330`), and `FRV-BASE-02` Part 1 (`300k` ETH-to-Base rate gas) executed 7 Dec (`0x30c0...75e6`, Ethereum block `26,576,462`); Base `SUSDfrOFT`, rate feed, Curve StableSwap-NG pool (`0xe2E0...D240`), Morpho Blue 86% market (`0xfd1b...826e`), and all 3 Base keepers are live on chain. All Base frontend switches remain OFF pending final web sign-off. |
| **BNB Smart Chain** | **LIVE on `forestroadvault.com` (11 December 2026, re-pinned 13 December 2026):** Phase 1 LayerZero `SUSDfrOFT` token bridge (`SUSDfrOFTAdapter` <-> `SUSDfrOFT`, `ADR-0045`), Phase 2 `BscRedeemComposer` (`0x3bbe...530C`, unpaused 7 Dec via `FRV-BSC-REDEEM-01`), seeded Curve `sUSDfr/USDT` pool (`0x0926...27ec`, `25.2k USDT` + `51.7k sUSDfr`), Morpho Blue 86% market (`0x4392...de8d`), and all 3 BSC keepers + `bsc-watch` are live; Buy, Curve, 1:1 Primary Mint (re-pinned post-upgrade on 13 Dec via PR #146), 1:1 Redeem, and Morpho Lending are ON on `forestroadvault.com` (Morpho Borrowing held OFF pending USDT seed and liquidation float). The separate BSC credit protocol (`ADR-0037`) is **not deployed** on BSC mainnet. |
| **Solana Mainnet (Native Bridge LIVE) & curator vault** | **Two distinct surfaces:** (1) **Solana Native Stack LIVE ON-CHAIN (8 December 2026):** `FRV-SOL-01` executed on Ethereum (`05:37 UTC`, block `26,583,510`, tx `0xbd02...4c96c`) and Solana Squads `#3` executed at slot `478,881,445` (`05:55 UTC`), unpausing `susdfr_oft` (`9sdSA6pd...`) and the three pausable Ethereum composers (`SolanaCctpDepositComposer`, `SolanaCctpBuyComposer`, `SolanaRedeemComposer`, alongside non-pausable `SolanaRateSender`), completing 5-day Squads v4 Vault (`4GTKuxTk...zk4P7`) authority handoff, and launching all 4 Solana keepers in active send mode with live LayerZero V2 ETH-to-Solana rate delivery (`RateState` fresh at `$1.050142`); all Solana frontend switches remain OFF pending final web sign-off. (2) The separate Solana curator subscription vault (`3ZPRvNDUDRZuZ8Hug873JtSDJueA8D7PEVE21uLLAvwh`, ELF SHA-256 `c3f365f8...`) remains devnet-only. |
| **LMV Stage 2, US 30/360 & Yield Network Vault v5.0** | **LMV Stage 2 LIVE (6 Dec, block `26,569,101`), `FRV-30360-01` / `FRV-YN-STEP0-01` LIVE (13 Dec, block `26,619,580`, tx `0xcbbf4b7d...5e97`), & Yield Network Vault v5.0 Option A Phase 2 LIVE (deployed 13 Dec, blocks `26,622,820`–`26,622,821`; `FRV-YN-EXEMPT-02` executed 20 Dec, block `26,669,316`, tx `0x34ab77c7...2783`).** All 11 core proxies upgraded to `ee9b228a` (`LMV-09`/`14`/`18` closed), and 5 proxies upgraded on 13 Dec for US 30/360 accrual (`ClaimBridge`, `ReserveManager`, `WaterfallEngine`, `DefaultManager`) and `sUSDfr.accountingIndices()` (`0x00Be...A3f2`). **Yield Network Vault v5.0 Option A** cleared Corrovera Round-2 **`GO`** (`0 C / 0 H / 0 M / 0 L`, `11/11` closed on `0023e07c`), merged to `main` (`PR #149` `acfb8fec`), deployed LIVE (`YieldNetworkVaultMath` `0x891c...49C1`, `YieldNetworkVault` `0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5`, `allowlistEnabled = true`, `$100M` initial TVL cap), and completed `FRV-YN-EXEMPT-02` protocol exemption + custody-point retirement on 20 Dec (`isProtocolExempt = true`, `pointsOfWallet = 0`); earlier deployed v4.5 (`0xfA44...B6d7`) stays permanently dormant (`tvlCapUsdc = 0`). |
| **Equity-Carry Vaults (`frQQQ` & `frSPY`)** | **LIVE ON ETHEREUM MAINNET (deployed 20 Dec 2026, blocks `26,669,715` / `26,669,729`; Option 2 Uniswap v4 deposit routes & permissionless public deposits LIVE 21 Dec 2026, block `26,679,446`).** ERC-7540 UUPS vaults (`frQQQ` `0x2d77...116a` for Nasdaq-100 / `QQQx`, `frSPY` `0xFa45...465c` for S&P 500 / `SPYx`; sole `UPGRADER_ROLE` locked to 48h `ForestRoadTimelock`) pairing `sUSDfr` private-credit collateral on Morpho Blue (`98%` collateral + `2%` USDC cash buffer, `70%` target LTV, `10%` max open borrow APR, `100 bps` max slippage collar) with automated tokenized equity acquisition via DEX and ComposableCoW TWAP. Option 2 (`DexUSDfrStakeSUSDfrRoute`: `frQQQ` `0x4b9f...eD1d`, `frSPY` `0xEFEd...38e6`; `UniswapV4DexSwapAdapter`: `0xE743...B3b9`, `0x6a42...Bb3C`, `4/4` Etherscan verified) cleared Corrovera Crucible Fix-Check #1 **`GO`** (`0 C / 0 H / 0 M / 0 L / 2 I`, PR #218/#219); Route `0` (`PrimarySUSDfrMintRoute`) is deactivated and `allowlistEnabled = false` on both vaults so any non-blocked wallet can deposit via Uniswap v4 `USDC → USDfr → sUSDfr` with zero primary `USDfr` minting. Guide: `https://forestroadvault.com/docs/equity-carry`. |
| **Off-chain keepers** | All production Railway keeper services healthy (`200 /healthz`): core Ethereum keeper upgrade wave (Corrovera Fix-Check #3 `GO_FOR_MERGE`, `0 C / 0 H / 0 M`) live since 6 Dec and gas-optimization rollout live since 10 Dec, alongside 3 Base keepers, 4 BSC services, 4 Solana keepers live in send mode, `yn-checkpoint-keeper` live in active `BOT_MODE=send` targeting `0xc995...DEd5`, and both Equity-Carry Vault keepers (`equity-carry-keeper` for `frQQQ` and `frSPY`, PR #210/#211/#217, `AUTO_SETTLE_DEPOSITS_ENABLED=true`, `AUTO_BUY_EQUITY_ENABLED=true`, `COW_DELEVERAGE_ENABLED=false`) live in active `BOT_MODE=send` via dedicated AWS KMS policy signers. |
| **Addresses & live ops** | Live addresses: `https://forestroadvault.com/docs/addresses` (and private-repo manifests `contracts/deployments/1-production-v2.json` and `contracts/deployments/1-equity-carry-vaults-mainnet.json`). Operations manual (private repo): `docs/operations/OPERATIONS_MANUAL.md`. |
| **Website** | Production deploys from `main` via Vercel Git integration (`https://forestroadvault.com`), bound to `VERCEL_GIT_COMMIT_SHA` via `/api/revision` and routing browser JSON-RPC through `/api/rpc`. BNB Smart Chain routes (Buy, Curve, 1:1 Primary Mint, 1:1 Redeem, Morpho Lending), Yield Network Vault v5.0 (`/yn`, Phase 2 with `YN_POINTS_ENABLED=true`), and Equity-Carry Vaults (`/equity-carry` live app, `/docs/equity-carry`, `/docs/addresses`, `/docs/audit/2026-12-20-equity-carry-vault-reviews`) are live on `https://forestroadvault.com`; Base and Solana frontend switches remain default OFF pending final web sign-off. |

The configured **USD 100 million value is a bootstrap concentration floor, not a deposit cap**.
While the real credit book is smaller, it supplies the reference size for borrower, state and
class exposure limits. It does not permit unbacked minting or bypass a concentration check.

## Continuous interest accounting

Ethereum V2 recognizes earned but unreceived cash and PIK interest continuously from each
facility's frozen basis (ADR-0038), with mixed cash+PIK support (ADR-0039) and a Timelock-gated
borrower payout allowlist (ADR-0040). The protocol interest allocation and vault performance fee
are applied as income streams. Receipt and scheduled PIK capitalization checkpoint the same accrued
value so it is not counted twice. Default declaration stops further earning and records any
completed legacy PIK first.

Read paths use constant-time aggregates. Facility lifecycle operations checkpoint before changing
a basis, rate or earning status. The loss cascade runs curator first-loss, then sGROVE coverage
(uncapped per event per ADR-0035), then senior principal.

## Assurance and audit history

The public website's **[Audit Register](https://forestroadvault.com/docs/audit)** and the
[`audit-reports/`](audit-reports/README.md) directory provide dated review scopes, material
findings, public executive summaries (Markdown & PDF), and current dispositions, newest first:

- **16–21 December 2026 — Equity-Carry Vaults (`frQQQ` & `frSPY`), Option 2 Uniswap v4 Deposit Route (`GO`), KMS Signers & 24/7 Keepers:**
  ([Audit Register report](https://forestroadvault.com/docs/audit/2026-12-20-equity-carry-vault-reviews),
  [User & architecture guide](https://forestroadvault.com/docs/equity-carry))
  - **0 Critical / 0 High / 0 Medium open** across live `frQQQ` / `frSPY` smart contracts (`3cb93cd2` / `ce020143`, five Corrovera Crucible fix-check rounds + two independent adversarial freeze reviews, `214/214` Foundry tests, `229,376` invariant calls / `0` reverts), Option 2 Uniswap v4 deposit route (`DexUSDfrStakeSUSDfrRoute` + `UniswapV4DexSwapAdapter`, Corrovera Crucible Fix-Check #1 **`GO`** `0C/0H/0M/0L/2I` on `74880769`, `3/3` R1 findings closed, PR #218/#219, pinned mainnet Uniswap v4 fork check confirming `0` wei primary `USDfr` mint, `4/4` Etherscan verified), AWS KMS policy signers (`GO`, `217/217` tests, `18` behavioral mutants killed), and `equity-carry-keeper/` (`94/94` tests, PR #210/#211/#217; Low availability-only `S-01`/`S-02` accepted in writing by Forest Road prior to `OPERATOR_ROLE` grant; `COW_DELEVERAGE_ENABLED=false`). Automated execution-benchmark and independent engineering reviews complement, and do not replace, a third-party human security firm audit.
- **18 December 2026 - Core Smart-Contract Math Formal Verification (Internal Machine-Checked
  Proof Suite: Halmos `0.3.3` + Lean `4.14.0`):** [`docs/formal-methods-amenability.md`](docs/formal-methods-amenability.md)
  ([Audit Register report](https://forestroadvault.com/docs/audit/2026-12-18-formal-math-verification))
  - **`0` mathematical bugs or counterexamples** across unmodified live Ethereum V2 core accounting
  libraries and `YieldNetworkVaultMath v5.0` (`PR #195` `30ead8da` + `PR #199` review remediation,
  verified green in live hosted CI Run `50397580468`, `0` changes to `contracts/src/`): `68/68`
  Halmos `0.3.3` real-bytecode symbolic properties across 9 suites (`3,122` paths via patched Halmos
  `0.3.3` + `cvc5-int`, `0` bounded loops, in-repo wrapper soundness gate `6/6` controls, `14/14`
  concrete witness tests, `10/10` vacuity-gate mutations caught with counterexamples), `89/89` Lean
  `4.14.0` algebraic theorems (`879` kernel declarations, `0` `sorry`, `0` custom axioms, `12`
  SHA-256 Solidity provenance locks), `14` Foundry differential fuzz/regression tests against a
  line-by-line verified Solidity transcription of the Lean definitions (`22,003` local / `11,267` CI
  runs, `0` divergences), 8 internal adversarial rounds plus remediation of all 4 Medium and 11 Low
  items from an independent internal proof review (recheck pending), and continuous CI enforcement
  (`lean-math` + `symbolic`). Complements, and does not replace, independent third-party human
  audits.
- **14 December 2026 — Core Smart-Contract & 4-Chain Verification Brief (Public Production
  Edition):** [`FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md`](audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md)
  ([PDF](audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.pdf)) — `0C/0H/0M`
  across live production Ethereum V2 core, `YieldNetworkVault v5.0`, `sGROVE`, and 4-chain
  LayerZero v2 OFT bridge (`42` stateful invariants + `15` ACL/queue tests / `1,378,304` calls
  including `2,048` live Ethereum fork calls at block `26,626,822` with `0` reverts, exact `0`-wei
  4-chain `sUSDfr` conservation across Ethereum, Base, BSC, and Solana, `17/17` runtime bytecode
  parity, and `0/4` deployer roles; automated benchmark, not a human audit).
- **13 December 2026 — Yield Network Vault v5.0 Option A Round-2 `GO`:**
  [`corrovera-yield-network-vault-v5-audit-2026-12-13.md`](audit-reports/corrovera-yield-network-vault-v5-audit-2026-12-13.md)
  ([PDF](audit-reports/corrovera-yield-network-vault-v5-audit-2026-12-13.pdf)) — Corrovera Round-1
  (`CONDITIONAL GO`, `0C/0H/3M/3L`) + independent second review + **Corrovera Round-2 `GO`**
  (`0C/0H/0M/0L`, `11/11` closed on `0023e07c`, merged in PR #149 `acfb8fec`).
- **21–24 November 2026 (live 6 December 2026) — Latest Full-System V2 Audit & LMV Delta Re-Audit
  `PASS`:** [`corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.md`](audit-reports/corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.md)
  ([PDF](audit-reports/corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.pdf)) —
  22-workstream pre-upgrade audit of `1a26a72b` (`2026-11-21`, `0C/0H`, `FRV-NEW-01` to
  `FRV-NEW-07`), delta audit of `58e651f1` (`2026-11-23`), and independent delta re-audit `PASS` on
  `ee9b228a` (`2026-11-24`, alongside hosted CI Run #753 `66/66` green; **executed on Ethereum
  mainnet 6 December 2026**). Followed by December delta/fix-check clearances: US 30/360 accrual
  (`2026-12-01`, `0C/0H/0M/0L`; live 13 Dec via `FRV-30360-01`), Core Ethereum Keeper Upgrade Wave
  Fix-Check #3 `GO_FOR_MERGE` (`2026-12-06`, `0C/0H/0M`), Yield Network Vault v4.5 + Step 0 Option-1
  Fix-Check #5 `UNCONDITIONAL GO` (`2026-12-07`; `FRV-YN-STEP0-01` live 13 Dec), Website FC11
  `GO_FOR_MERGE` (`2026-12-07`), and Tier 2-4 Mobile Track A & Keepers/Publisher Fix-Check
  `UNCONDITIONAL GO` + `yn-checkpoint-keeper` closure (`2026-12-09`).
- **September 2026 dual-chain & curator reviews:** Corrovera dual-chain ensemble (`2026-09-13`, 317
  unverified single-file claims with recorded limits), diff reviews (`2026-09-17`), and Solana
  curator-vault audit + 2 re-verifications (`2026-09-20`).
- **August 2026 historical / narrow-scope engagements (retained for provenance):** Cantina managed
  review (`2026-08-27`, human-firm review strictly scoped to 2 files: `MintRedeemController.sol` &
  `Roles.sol`, 5 Informational) and Corrovera V1 full audit (`2026-08-16`, retired Ethereum V1).

Evidence reduces risk; it does not prove that contracts, governance, custody, keepers, signers or
loan facts cannot fail. Material open items and retained limits include:

- **`LMV-09`, `LMV-14` & `LMV-18` (Remediated on live Ethereum mainnet proxies, 6 December 2026):** Stage 1
  executed 29 November 2026 (`0x8344...6b3e`) and Stage 2 executed 6 December 2026 (`0xdd4b...00f3`,
  block `26,569,101`), upgrading all 11 core UUPS proxies to `ee9b228a` and activating
  `ConservativeExitImpairmentSource` (`0x4385...e8CC`);
- **`FRV-NEW-02` (Rolled out & live-verified 25 Nov; upgraded 6 Dec; retained Open in external
  register):** audited `ee9b228a` liquidation bot (`HV-01` `coldReliefGasOverride()` + `JO-08`,
  Guard V2 & live RPC `stateOverride` verified) live in production and upgraded 6 Dec with batched
  scans and RPC failover support; retained Open pending independent Corrovera confirmation and live
  liquidation execution;
- after an extreme loss exhausts all three loss-bearing layers, a sub-USDC-unit rounding remainder
  (`roundingLossUnabsorbed()`) fails closed until supplied via the rate-limited correction path;
- both marked-to-market keepers share Railway under an owner-accepted hosting topology; and
- the module-wide Guardian pause/unpause has fork evidence but no recorded live Safe drill.

## Repository layout (private repository)

```text
contracts/                 Ethereum Solidity contracts (core, bridges, partners), Foundry tests, scripts and deployment manifests
frontend/                  Next.js application, /api/rpc proxy, Blob stores and public docs
ADR/                       Architecture Decision Records (0001-0049)
docs/                      Security specs, runbooks, operations manual (private) and remediation archives
base-bridge/               Base LayerZero OFT, CCTP composers, Curve/Morpho integration and Foundry suites
base-rate-pusher/          Base Ethereum-to-Base LayerZero rate pusher keeper (AWS KMS signer)
base-redeem-executor/      Base redemption & CCTP relayer keeper (AWS KMS signer)
base-liquidation-bot/      Base Morpho Blue USDC/sUSDfr liquidation bot (AWS KMS signer)
bsc-bridge/                BNB Smart Chain LayerZero OFT, composers, Curve/Morpho integration and multi-chain lockbox invariants
bsc-rate-pusher/           BSC Ethereum-to-BSC LayerZero rate pusher keeper (AWS KMS signer)
bsc-redeem-executor/       BSC redemption executor keeper (AWS KMS signer)
bsc-liquidation-bot/       BSC Morpho Blue USDT/sUSDfr liquidation bot (AWS KMS signer)
bsc-watch/                 BSC out-of-band health & pager watchdog (no key, no RPC)
solana-bridge-eth/         Ethereum-side Solana LayerZero/CCTP composers, rate sender and Foundry suites
solana/bridge/             Solana Native Bridge Anchor programs (susdfr_oft, susdfr_rate_receiver) and LiteSVM tests
solana/keepers/            Solana keepers (rate pusher, redeem executor, CCTP relayer, liquidator)
solana/keeper-signer/      Solana AWS KMS Ed25519 policy signer
solana/curator-vault/      Solana curator-vault Anchor program, tests and devnet evidence
keeper-signer/             Ethereum/BSC/Base AWS KMS ECDSA policy signer (ECV + core + bridge profiles)
equity-carry-keeper/       Equity-Carry Vault (frQQQ & frSPY) 24/7 auto-settle, CoW TWAP & LTV defense keeper (AWS KMS signer)
config/                    Privilege topology and funding-recipient allowlist
tools/                     Build, release, threat-model, origination and public-export tooling
queue-keeper/              RedemptionQueue settlement keeper (AWS KMS signer)
mtm-keeper/                Marked-to-market Class 5 keepers (A & B)
mtm-feed/                  Private MTM bundle feed
valuation-renewer/         Class 5 daily valuation renewal policy & Lambda signer
liquidation-bot/           Morpho USDC/sUSDfr liquidation bot (AWS KMS signer)
activity-keeper/           On-chain activity watcher, Telegram alerts & PIK payoff CLI
yn-checkpoint-keeper/      YieldNetworkVault epoch checkpoint keeper (AWS KMS signer)
keeper-receivers/          Alert/heartbeat/pause webhook receiver (Postgres-backed)
frv007-executor/           FRV-007 historical proposal executor
governance-executor/       FRV-008 historical proposal executor
handoff/                   Origination, attester KMS, Railway and DeFiLlama handoff docs
```

The public repository (`Forest-Road-Company/forest-road-vault`) is exported strictly by allowlist
via `tools/publish-public-repo.mjs` (`CLAUDE.md §4.3.1`). Secrets belong in environment variables
and must never be committed. Mainnet deployment, governance and value movement are human-controlled
operations; a passing local test does not authorize them.

## Building and testing

Solidity uses Foundry with solc 0.8.30, optimizer runs 100, Cancun and no IR:

```bash
cd contracts
forge build
forge test -j 4
```

The website runs type-check, lint, logic, contract-UI sync, Vitest render, 229 sequential mutation
controls, webpack bundle secret scan and server route suites:

```bash
cd frontend
npm ci
npx tsc --noEmit
npm run lint
npm test
npm run test:mutations
npm run test:server
npm run build
```

See `frontend/README.md` and `frontend/.env.example` for production build variables. Every
`NEXT_PUBLIC_*` value is compiled into the browser bundle and must never contain a secret.

## Reporting a vulnerability

See [SECURITY.md](SECURITY.md) or email **jevans@forestroad.com**. Include the affected contract
or service, preconditions, likely impact and a minimal local or fork reproduction. Do not test by
moving another person's assets, accessing data that is not yours or degrading the live service.
There is no bug bounty at this stage.

## License

[Business Source License 1.1](LICENSE). Non-production use is permitted; production use is subject
to the Additional Use Grant. The license converts to Apache 2.0 on the Change Date.

Copyright in the Licensed Work is held by Road Runner Capital, LLC, a Forest Road entity.
