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

## Current deployment status (2 December 2026)

**Ethereum V2 is live on mainnet** (deployed block `26,006,832`, September 2026) with continuous
cash and PIK interest accrual active from genesis and bootstrap administration surrendered to
timelocked governance.

| Surface | Status (2 December 2026) |
| --- | --- |
| **Ethereum V2 core** | Live on mainnet: 16 active performing facilities (`11,198,150 USDfr` supply, `$37.88mm` Gross Collateral & Reserves / `343.22%` of loans, `500,001 USDfr` curator first-loss, `10,000 USDfr` sGROVE coverage, `0.00%` net default rate at block `26,530,474`, including Renewables Facility #16 mixed cash+PIK funded 30 Nov). |
| **Morpho Blue market** | Live USDC/sUSDfr market (`https://forestroadvault.com/markets`, lending/borrowing/Treasury switches ON; `50,009.87 USDC` lent, `7,763.27 USDC` available liquidity on 30 Nov). |
| **Uniswap v4 & Pendle** | Live `USDfr/USDC` and `sUSDfr/USDC` Uniswap v4 pools plus Pendle SY wrappers (`SY-sUSDfr`, `SY-USDfr`). |
| **Base Mainnet stack** | `FRV-BASE-01` executed 29 Nov (`0x54f5...c94d`); Base `SUSDfrOFT`, rate feed, Curve StableSwap-NG pool (`0xe2E0...D240`), and Morpho Blue 86% market (`0xfd1b...826e`) are live on chain with 3 Railway keepers in `BOT_MODE=send`. `FRV-BASE-02` gas bumps execute 5-6 Dec; all Base frontend switches remain OFF until post-Stage-2 activation. |
| **BNB Smart Chain** | Phase 1 LayerZero `SUSDfrOFT` token bridge (`SUSDfrOFTAdapter` <-> `SUSDfrOFT`) live since 9 Nov 2026 (`ADR-0045`), with BSC Curve/Morpho & keepers in `watch` mode and `FRV-BSC-REDEEM-01` (`0xa3c6...21b4`) executing 6 Dec (all BSC frontend switches OFF). The separate BSC credit protocol (`ADR-0037`) is **not deployed** on BSC mainnet. |
| **Solana Mainnet (Day-0 paused) & curator vault** | **Two distinct surfaces:** (1) Solana Native Stack Day-0 paused bridge programs (`susdfr_rate_receiver` `3aGd4sDx...`, paused `susdfr_oft` `9sdSA6pd...`, SPL `sUSDfr` mint `9NEJopis...` on 5-day Squads v4 Vault `4GTKuxTk...zk4P7`, plus 4 paused Sourcify-verified ETH contracts and 4 Railway `watch` keepers) deployed 2 Dec ahead of `FRV-SOL-01` governance (earliest execute 7 Dec; all switches OFF); (2) the separate Solana curator subscription vault (`3ZPRvNDUDRZuZ8Hug873JtSDJueA8D7PEVE21uLLAvwh`, ELF SHA-256 `c3f365f8...`) remains devnet-only. |
| **Staged LMV upgrade (`ee9b228a`)** | Corrovera delta re-audit `PASS` & hosted CI `66/66` green (24 Nov); all 38 Stage 2 runtimes and post-Facility-16 `LMVReleaseGuardV2` (`0xF079...Ab88`) verified `exact_match` on Sourcify. Stage 1 executed 29 Nov (`0x8344...6b3e`, block `26,523,513`). Stage 2 (`0x9392...3c1a`) submitted 30 Nov (`0x6f4d...1719`) and voted **FOR** 1 Dec (`1B GROVE`, `0x3783...284a`); `queue()` >= 3 Dec 20:30 UTC, `execute()` >= 5 Dec 20:30 UTC. **`LMV-09` and `LMV-18` remain Open** on live proxies until Stage 2 executes (`FRV-NEW-02` deployed & live-verified 25 Nov; retained Open pending external confirmation). Post-Stage-2 US 30/360 accrual candidate passed Corrovera fix-check (`0 C / 0 H / 0 M / 0 L`, 1 Dec) and is held until after Stage 2. |
| **Addresses & live ops** | Live addresses: `contracts/deployments/1-production-v2.json` and `https://forestroadvault.com/docs/addresses`. Operations manual: `docs/operations/OPERATIONS_MANUAL.md`. |
| **Website** | Production deploys from `main` via Vercel Git integration (`https://forestroadvault.com`), bound to `VERCEL_GIT_COMMIT_SHA` via `/api/revision` and routing browser JSON-RPC through `/api/rpc`. Base & BSC multi-venue smart routing (`PR #88`, `0e6a2575`) is live with all Base/BSC switches default OFF. |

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

The public website's **[Audit Register](https://forestroadvault.com/docs/audit)** is the dated
source for review scope, material findings and current dispositions, spanning:

- **August 2026 V1 external engagements:** Corrovera V1 full audit (`2026-08-16`) and Cantina
  managed review (`2026-08-27`);
- **September 2026 dual-chain & curator reviews:** Corrovera dual-chain ensemble (`2026-09-13`, 317
  unverified single-file claims with recorded limits), diff reviews (`2026-09-17`), and Solana
  curator-vault audit + 2 re-verifications (`2026-09-20`);
- **November 2026 Corrovera LMV reviews:** full-system 22-workstream pre-upgrade audit of
  `1a26a72b` (`2026-11-21`, 0C/0H, `FRV-NEW-01` to `FRV-NEW-07`), delta audit of `58e651f1` (`2026-11-23`),
  and independent delta re-audit `PASS` on `ee9b228a` (`2026-11-24`, alongside hosted CI Run #753
  `66/66` green).

Evidence reduces risk; it does not prove that contracts, governance, custody, keepers, signers or
loan facts cannot fail. Material open items and retained limits include:

- **`LMV-09` & `LMV-18` (Open on live pre-Stage-2 proxies):** fixed in `ee9b228a`; Stage 1
  executed 29 November 2026, pending Stage 2 governance execution (earliest 5 December 2026
  20:30 UTC) prior to 21 January 2027;
- **`FRV-NEW-02` (Rolled out & live-verified 25 Nov; retained Open in external register):**
  audited `ee9b228a` `liquidation-bot` (`9b678f0d`, `HV-01` `coldReliefGasOverride()` + `JO-08`,
  Guard V2 & live RPC `stateOverride` verified) deployed on Railway; retained Open pending
  independent Corrovera confirmation and live liquidation execution;
- after an extreme loss exhausts all three loss-bearing layers, a sub-USDC-unit rounding remainder
  (`roundingLossUnabsorbed()`) fails closed until supplied via the rate-limited correction path;
- both marked-to-market keepers share Railway under an owner-accepted hosting topology; and
- the module-wide Guardian pause/unpause has fork evidence but no recorded live Safe drill.

## Repository layout (private repository)

```text
contracts/                 Ethereum Solidity contracts, Foundry tests, scripts and deployment manifests
frontend/                  Next.js application, /api/rpc proxy, Blob stores and public docs
ADR/                       Architecture Decision Records (0001-0048)
docs/                      Security specs, runbooks, operations manual (private) and remediation archives
solana/curator-vault/      Solana curator-vault Anchor program, tests and devnet evidence
config/                    Privilege topology and funding-recipient allowlist
tools/                     Build, release, threat-model, origination and public-export tooling
queue-keeper/              RedemptionQueue settlement keeper (AWS KMS signer)
mtm-keeper/                Marked-to-market Class 5 keepers (A & B)
mtm-feed/                  Private MTM bundle feed
valuation-renewer/         Class 5 daily valuation renewal policy & Lambda signer
liquidation-bot/           Morpho USDC/sUSDfr liquidation bot (AWS KMS signer)
activity-keeper/           On-chain activity watcher, Telegram alerts & PIK payoff CLI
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
