# Public source provenance

This public repository is assembled from committed private trees strictly by allowlist
(`tools/publish-public-repo.mjs`). Private repository history is never merged into this public
repository.

## 28 December 2026 Option 3 Live Execution Docs & 10k-Block `eth_getLogs` Frontend Sync (`11` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/src/app/docs/addresses/page.tsx`, `frontend/src/content/docs/equity-carry.md`, `frontend/src/content/docs/audits/2026-12-20-equity-carry-vault-reviews.md` (`3` files, PR #241) + `frontend/src/app/api/rpc/route.test.ts`, `frontend/src/components/app/RestartingEventWatcher.{tsx,test.tsx}`, `frontend/src/lib/{bscRedeemStatus.server.ts,bscRedeemStatus.test.ts,logs.ts,logs.test.ts,rpcProxy.server.ts}` (`8` files, PR #240) | `f89ac938fe17e6874da35f6d7322bde68bea7732` (PR #241; includes PR #240 `dab4721f63d55c739e1192aed4dae650be4c54bd`, live on `https://forestroadvault.com`) | Exact allowlisted sync (`--scope frontend`, `UNDECIDED: 0`, `Secret scan: clean`, `606` allowlisted blobs scanned, `4,614` private paths blocked, `0` leaks). Records live 28 December 2026 Ethereum mainnet execution of `FRV-ECV-OPTION3-01` (block `26,728,640`, tx `0xc46c...413c`) upgrading both `frQQQ` and `frSPY` proxies to shared audited Option 3 V2 implementation `0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971` with dual-bucket KYC (`PrimarySUSDfrMintRoute`) and non-KYC (`DexUSDfrStakeSUSDfrRoute`) routing active, and syncs the live `<= 10,000`-block `eth_getLogs` query cap (`DEFAULT_BLOCK_CHUNK = 9_000n`, `RPC_PROXY_MAX_LOG_BLOCK_SPAN = 10_000n`, chunked `bscRedeemStatus` and `RestartingEventWatcher` log reads). Published `contracts/src/structured/` remains untouched at live mainnet Option 3 bytecode parity (`37fe20f5` / `0xcFEC...5971`), withholding undeployed Track 1/Track 2 contract changes, private manifests, operational keepers, and `docs/operations/OPERATIONS_MANUAL.md`. Verified directly inside this public tree: `tsc --noEmit` (`0`), `eslint --max-warnings 0` (`0`), and Vitest `5/5` suites (`249/249` PASS, including strict EIP-55 address checks). |

## 22 December 2026 Equity-Carry Vault Option 3 Two-Bucket KYC/DEX Routing UUPS Upgrade Sync (`13` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `contracts/src/structured/{EquityCarryVault.sol,EquityCarryVaultBucketLib.sol,EquityCarryVaultCowLib.sol,EquityCarryVaultLogic.sol,EquityCarryVaultMath.sol,EquityCarryVaultRedeemLib.sol,EquityCarryVaultUnwindLib.sol,interfaces/IEquityCarryVaultEventsErrors.sol}`, `contracts/{slither-baseline.json,storage-layout.json}`, `contracts/test/storage/StorageLayoutProbes.sol`, `contracts/test/structured/BestExecutionRouter.t.sol`, `docs/threat-model.md` | `37fe20f537529e736cfe7c9a01dd8e55b8b704d6` (PR #226; byte-for-byte identical to Corrovera Crucible Fix-Check #4 `GO` audited commit `afa35a707f78b8c8da5c8d76ccba7547b287b116`) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`). Publishes the audited Option 3 two-bucket KYC vs. Non-KYC UUPS `EquityCarryVault` implementation, linked `DELEGATECALL` libraries (`EquityCarryVaultBucketLib`, `EquityCarryVaultUnwindLib`, and updated `Math`/`Logic`/`RedeemLib`/`CowLib`), append-only ERC-7201 storage layout baseline (`+52..+71`, `0` existing slot shifts), CI-pinned Slither `0.11.5` baseline, storage layout probes, and updated threat model. Private upgrade scripts (`UpgradeEquityCarryTwoBucket.s.sol`), operational keepers (`equity-carry-keeper/`), AWS KMS signers (`keeper-signer/`), and `CURRENT_UNAUDITED_SOURCE_HASHES.sha256` remain strictly withheld. |

## 21 December 2026 Three-Round Site, Security Policy & Docs Audit Remediation (`12` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `SECURITY.md`, `README.md`, `docs/threat-model.md`, `ADR/{README.md,0023-streamed-senior-yield-vesting.md,0049-quarterly-equity-carry-vault.md}`, `frontend/src/app/{points,equity-carry}/page.tsx`, `frontend/src/components/app/{EquityCarryVaultSurface.tsx,EquityCarryVaultSurface.test.tsx,YieldNetworkVaultSurface.tsx}`, `frontend/src/content/docs/overview.md` | `29d00271694940ecf8ca00777005407e75d85cd8` (PR #223) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`). Fixes dead `points.forestroadvault.com/enter` CTAs on `/points` to `https://points.forestroadvault.com/`; differentiates `/equity-carry` `<title>` from `/docs/equity-carry`; adds `Unavailable` status + Retry button recovery and inline TVL-cap / validation button guards in `EquityCarryVaultSurface` with Vitest regressions; fixes `/yn` heading hierarchy (`h1 -> h2 -> h3`); adds the live Equity-Carry Vaults section to `/docs/overview`; updates `SECURITY.md`, `README.md`, `docs/threat-model.md` (live roles & exact `48-hour ForestRoadTimelock`), `ADR/README.md`, and `ADR/0049` to reflect live mainnet ECV status; and fixes the broken `0002-variable-yield-pass-through.md` link in `ADR/0023`. Private CI workflow updates, `docs/operations/OPERATIONS_MANUAL.md`, and `CURRENT_UNAUDITED_SOURCE_HASHES.sha256` remain strictly withheld. |

## 21 December 2026 Equity-Carry Top-Nav Tab, SEO/Sitemap & Docs Polish (`7` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/src/components/site/{SiteNav.tsx,SiteFooter.tsx,SiteNav.test.tsx}`, `frontend/src/app/equity-carry/page.tsx`, `frontend/src/lib/sitePages.ts`, `frontend/src/content/docs/{status.md,how-to.md}` | `9e8b496d1e379b8a8086ecffb8afe6469678b289` (PR #222; includes PR #221 `59e02ff8fe5d2156b7d1acd5c71682e00cf4c1d3`) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`). Adds the feature-flagged `Equity Carry` (`/equity-carry`) tab to desktop header nav, mobile menu drawer, and footer; removes pre-launch `noindex` to restore canonical URL and search indexing; adds `/equity-carry` to `sitemap.xml` when enabled; adds the 20–21 Dec Equity-Carry Vaults launch entry to `/docs/status`; and updates `/docs/how-to` direct links and YN Phase-2 live points copy. |

## 21 December 2026 Equity-Carry Vaults (`frQQQ` & `frSPY`), Option 2 Uniswap v4 Route & Public Docs Sync (`1,207` allowlisted entries)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `contracts/src/structured/**` (live Etherscan-verified `EquityCarryVault`, libraries, `EquityCarryOracle`, `BestExecutionRouter`, `CowOrderEscrow`, adapters, and Option 2 `DexUSDfrStakeSUSDfrRoute`), `contracts/test/structured/` (`5` self-contained suites), `contracts/{storage-layout.json,slither-baseline.json}`, `contracts/test/storage/StorageLayoutProbes.sol`, `ADR/{README.md,0049-quarterly-equity-carry-vault.md}`, `docs/threat-model.md`, `README.md`, `audit-reports/README.md`, `.gitignore`, and `frontend/` (ECV `/equity-carry` surface, `/api/equity-carry/{state,quote}`, `/docs/equity-carry`, `/docs/addresses`, `/docs/audit/2026-12-20-equity-carry-vault-reviews`, `/docs/{how-to,status,security}`, `audits.ts`, `docs.ts`, `rpcProxy.server.ts`, `chain.ts`) | `812ea824f93b3224a5e90db3b7962499f9bef110` (PR #220; includes Option 2 PR #218 `62d930b6` & PR #219 `06a17484`) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,203` allowlisted blobs + `4` gitlinks scanned, `4,588` private paths blocked, `0` leaks; verified `forge build` PASS across all `574` Solidity files in the materialized public tree). Lifts pre-launch withholding on live Ethereum mainnet Equity-Carry Vault contracts, ADR-0049, threat model, storage/Slither baselines, frontend UI, and 21 December documentation & audit records (recording live 20 Dec deployment, Corrovera Crucible Option 2 Fix-Check #1 `GO` `0C/0H/0M/0L/2I`, `4/4` Etherscan-verified Uniswap v4 deposit routes, Route `0` deactivation, and `allowlistEnabled = false` permissionless public deposits at block `26,679,446`). Private mainnet manifests (`contracts/deployments/1-*.json`), deploy scripts (`DeployEquityCarry*.s.sol`), operational keepers (`equity-carry-keeper/`), AWS KMS signers (`keeper-signer/`), operations manual, and raw audit archives remain strictly blocked. |

## 20 December 2026 Yield Network Vault v5.0 Option A Phase-2 Cutover Sync (`4` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `docs/formal-methods-amenability.md`, `frontend/src/content/docs/status.md`, `tools/frontend-env-from-manifest.mjs` (`4` files) | `8ab0ec63e59c4b476dce2b1fd1252a566e9de967` (PR #202) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,154` allowlisted blobs scanned, `4,580` blocked paths, `0` leaks). Records live 20 December Ethereum mainnet execution of `FRV-YN-EXEMPT-02` (block `26,669,316`, tx `0x34ab77c7...2783`, PoS-finalized at block `26,669,344`), pins the Phase-2 `YN_APPROVED_MANIFEST_SHA256` (`d16b3207...ad2d`) in `tools/frontend-env-from-manifest.mjs`, updates `/docs/status` and `README.md` for Option A Phase 2 (`YN_POINTS_ENABLED=true`), and corrects the YieldNetworkVault v5.0 live date in `docs/formal-methods-amenability.md` (`13 December 2026`). Private mainnet manifests (`contracts/deployments/1-*.json`), operations manual, keepers, signers, and withheld pre-launch modules remain blocked. |

## 18 December 2026 Formal Math Proof Review Remediation & Hosted CI Sync (`17` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `contracts/test/symbolic/{CivilDate30360,MixedInterest,VaultFeeAndStream}Symbolic.t.sol` (`3` files), `contracts/test/formal/LeanMathDifferential.t.sol` (`1` file), `formal/lean/PROVENANCE.json` (`1` file), `tools/{run-halmos-symbolic.py,check-symbolic-vacuity.mjs,test-halmos-wrapper-soundness.py}` (`3` files: `+test-halmos-wrapper-soundness.py`), `docs/formal-methods-amenability.md` (`1` file), `README.md`, `SECURITY.md`, `audit-reports/README.md` (`3` files), and `frontend/` audit/security/status docs (`5` files) (`17` files total; `0` changes to `contracts/src/`) | `3e24df9d3c03fce218da252460a8fecf9e4abf9c` (PR #199 `0a46261f` + PR #200 `3e24df9d`) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,154` allowlisted blobs + `4` gitlinks scanned, `4,580` private paths blocked, `0` leaks). Publishes remediation of all 4 Medium and 11 Low items from the 18 December 2026 independent internal proof review (recheck pending) verified green in live hosted CI Run `50397580468`: adds the in-repo Halmos wrapper arithmetic soundness suite (`tools/test-halmos-wrapper-soundness.py`, `0` failures, `6/6` seeded wrapper bug controls), expands Halmos real-bytecode coverage to `68/68` properties across `9` suites (`3,122` hosted paths, `0` timeouts, `num_bounded_loops == 0`, `bounds: []`, covering `CivilDate30360` both-ends-February EOM and `advanceDate`, `WaterfallAccrualLib.planLegacyPik`, and split full-domain `VaultFeeMath` withdraw HWM checks), expands `tools/check-symbolic-vacuity.mjs` to `10/10` mutations caught with concrete Halmos counterexamples, expands `LeanMathDifferential.t.sol` to `14` differential/regression tests (`22,003` local / `11,267` CI runs, `0` divergences; verified directly inside this public tree: `28/28` symbolic witness + differential tests PASS, `node formal/lean/check-provenance.mjs --with-lean` PASS `89/89` theorems / `879` declarations / `12/12` bindings, and wrapper soundness `0` failures / `6/6` controls), adds a sound `cvc5-int` `QF_AUFBV`/`ALL` + `yices` portfolio to `tools/run-halmos-symbolic.py`, and updates all public docs with exact hosted CI Run `50397580468` results. Private CI workflows, operations manual, keepers, signers, raw audit archives, and withheld pre-launch modules remain blocked. |

## 18 December 2026 Formal Mathematical Proofs, Live US 30/360 Source & Audit Docs Sync (`71` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `formal/lean/**` (`13` files), `tools/{run-halmos-symbolic.py,check-symbolic-vacuity.mjs}` (`2` files), `contracts/test/symbolic/*.t.sol` (`6` new suites), `contracts/test/formal/LeanMathDifferential.t.sol` (`1` file), live 13 Dec `FRV-30360-01` US 30/360 `contracts/src/**` (`20` files: `+CivilDate30360.sol` and `19` updated accrual/bridge/reserve files) and matching US 30/360 & YieldNetwork `contracts/test/**` (`18` files: `+CivilDate30360.t.sol` and `17` updated test files), `docs/formal-methods-amenability.md` (`1` file), `README.md`, `SECURITY.md`, `audit-reports/README.md` (`3` files), and `frontend/` audit/security/status docs + patched `vite`/`semver` lockfile (`7` files) (`71` files total) | `d8fdd99c80c23f0e4ae9d10d314639fd3e27116c` (PR #195 `30ead8da` + PR #197 `d8fdd99c`) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,153` allowlisted blobs + `4` gitlinks scanned, `4,580` private paths blocked, `0` leaks). Publishes the complete machine-checked smart-contract math proof suite (`62` real-bytecode Halmos `0.3.3` symbolic properties across `9` suites, `7/7` deliberate math-bug counterexample gate, `89` Lean `4.14.0` algebraic theorems / `879` kernel declarations / `0` `sorry` / `0` custom axioms / `12` SHA-256 provenance locks, and `11` Foundry differential fuzz tests), brings public `contracts/src/` and `contracts/test/` into exact compiling parity with live 13 December Ethereum mainnet `FRV-30360-01` US 30/360 contracts (verified directly inside this public tree: `node formal/lean/check-provenance.mjs --with-lean` PASS, `LeanMathDifferential` `11/11` PASS, symbolic witnesses `14/14` PASS, `CivilDate30360.t.sol` `17/17` PASS), and syncs the 18 December 2026 audit/security/status docs and patched frontend dependency lockfile (`vite 8.1.7`, `semver 6.3.2`/`7.8.6`). Private operations manual, keepers, signers, raw audit archives, and withheld pre-launch modules remain blocked. |

## 18 December 2026 Protocol Reference Specs Refresh (Yield Network v5.0 & US 30/360, `6` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `docs/access-control-matrix.md`, `docs/invariants.md`, `frontend/src/content/docs.ts`, `frontend/src/content/docs/invariants.md`, `frontend/src/content/docs/overview.md`, `frontend/src/content/docs/roles-and-governance.md` (`6` files) | `78e8a0ebb17a30e469807bf7503038335fb7a02c` (PR #196) | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,137` allowlisted blobs scanned, `4,595` blocked paths, `0` leaks). Updates public access-control, invariant, and overview specifications for 13 December Ethereum mainnet executions (`FRV-30360-01` US 30/360 period-exact linearized accrual, `FRV-YN-STEP0-01` `sUSDfr.accountingIndices()`, and immutable standalone `YieldNetworkVault` v5.0 Option A `0xc995...DEd5`). Private operations manual (`docs/operations/`), source-hash manifest, `formal/`, keepers, signers, and withheld pre-launch modules remain blocked. |

## 18 December 2026 Public V2 Audit Summaries, PDFs, `SECURITY.md` & `/docs/audit` Baseline Sync (`9` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `SECURITY.md`, `audit-reports/README.md`, `audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.pdf`, `audit-reports/corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.{md,pdf}`, `audit-reports/corrovera-yield-network-vault-v5-audit-2026-12-13.{md,pdf}`, `frontend/src/app/docs/audit/page.tsx` (`9` files) | `386ee1528c9c105fc24d62fae1ad9257eb0651b4` (PR #193 `f7e0e9314e603865808f641783c7c68ec98e68de`) | Exact allowlisted sync (`--scope frontend`, `UNDECIDED: 0`, `Secret scan: clean`, `591` allowlisted blobs scanned, `0` transformations). Publishes owner-approved public V2 executive summaries and PDFs (21-24 Nov Full-System V2 Audit & LMV Delta Re-Audit `PASS`, 13 Dec Yield Network Vault v5.0 Round-2 `GO`, and 14 Dec Core Smart-Contract & 4-Chain Verification Brief PDF) alongside intact August 2026 historical PDFs, reorganizes `audit-reports/README.md` and `README.md` newest-first, updates `SECURITY.md` to current live V2 scope, and adds the 4-card Live V2 Assurance Baseline strip to `/docs/audit`. Private keepers, signers, raw audit archives, and withheld pre-launch modules remain blocked (`4,392` blocked paths, `0` leaks). |

## 15 December 2026 Frontend & Points Server RPC Optimization Sync (`49` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` (`47` modified, `2` added: `YieldPositionPanel.rpcOpt.test.tsx`, `pointsWiringCache.server.ts`; `49` files total) | `d3eb512927319b0c76b0862e39a4068757054f34` (frontend content from `c096c132`) | Exact allowlisted sync (`--scope frontend`, `UNDECIDED: 0`, `Secret scan: clean`, `583` allowlisted blobs scanned, `0` transformations). Syncs PR #166 frontend and Points Archive RPC optimizations live on `forestroadvault.com`: `YieldPositionPanel` 50k-block chunked log scan with adaptive halving, `localStorage` cursor persistence, and 0-balance initial skip; mainnet `viem` client Multicall3 batching (preserving `/api/rpc` `TreasurySafe` allowlist); tightened `/markets` and BSC/Base position poll intervals; bounded post-allowlist `/api/rpc` micro-caching; extended `/api/yield`, `/api/transparency/history`, and `/api/points/*` TTLs; and deduplicated/batched Points Archive wiring reads. Private operational keepers, contracts, and withheld pre-launch modules remain blocked (`4,374` blocked paths, `0` leaks). |

## 14 December 2026 Live On-Chain Status Snapshot Sync (`2` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `frontend/src/content/docs/status.md` (`2` files) | `e26afc2a67b1e138b821f7bcd27d4f5017cb80b6` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,121` allowlisted blobs scanned, `0` transformations). Refreshes all body snapshots on `/docs/status` and `README.md` from 30 November / 8 December to a single pinned Ethereum mainnet block `26,627,169` (`14 December 2026, 07:57:59 UTC`): `11,280,282.11 USDfr` live supply, `11,309,565.40 USDfr` total recognized backing, `8,348,271.10 USDfr` `sUSDfr` vault assets (`74.01%` staked, `$1.052918` share price, `0.3067%` 7-day realized gain / `15.92%` simple / `17.23%` compounded), Digital Assets collateral `$15.63M` (`33.48%` LTV as of `14 Dec 01:22 UTC`), RedemptionQueue `103,879.49 sUSDfr` across `9` open / `18` completed requests (`2,562.12 USDfr` current daily cap from `153,420.47 USDC` seasoned + `60,000.00 USDC` seasoning), and live ETH/BSC Morpho market liquidity. Private `docs/operations/OPERATIONS_MANUAL.md` and source hashes remain withheld (`4,558` blocked paths, `0` leaks). |

## 14 December 2026 Corrovera Core Smart-Contract & 4-Chain Verification Brief Sync (`8` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `audit-reports/README.md`, `audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md`, `frontend/src/components/site/AuditFindings.tsx`, `frontend/src/content/audits.ts`, `frontend/src/content/docs/{security,status}.md`, `frontend/src/content/docs/audits/2026-12-14-core-verification-brief-corrovera.md` (`8` files) | `544c51abad0ff5144b1c5792b86c3bbd09c557a7` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,121` allowlisted blobs scanned, `0` transformations). Publishes the owner-approved 14 December 2026 Corrovera Core Smart-Contract & 4-Chain Verification Brief (Public Production Edition) directly in `audit-reports/` and registers it on `/docs/audit/2026-12-14-core-verification-brief-corrovera` (`0 C / 0 H / 0 M`, `42` stateful invariants + `15` ACL/queue regression tests across `1,378,304` calls including `2,048` live Ethereum mainnet fork calls at block `26,626,822` with `0` reverts, exact `0`-wei 4-chain `sUSDfr` bridge conservation at `100,787.172802 sUSDfr`, `17/17` runtime bytecode parity, `48h` Ethereum / `5-day` Solana timelocks, and `0/4` deployer admin roles). Internal drafts, private operational manuals, and withheld pre-launch modules remain blocked (`4,558` blocked paths, `0` leaks). |

## 13 December 2026 Live Yield Network Vault v5.0 Option A Documentation & Addresses Sync (`7` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `audit-reports/README.md`, `frontend/src/app/docs/addresses/page.tsx`, `frontend/src/content/audits.ts`, `frontend/src/content/docs/{security,status}.md`, `frontend/src/content/docs/audits/2026-12-13-yield-network-vault-v5-corrovera-reaudit-r2.md` (`7` files) | `45e8735731e3ee0717fb7f8ed2e9d327d8653991` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,126` allowlisted blobs scanned, `0` transformations). Publishes live Ethereum mainnet deployment records for Yield Network Vault v5.0 Option A (`YieldNetworkVaultMath` `0x891c...49C1` block `26,622,820`, `YieldNetworkVault` `0xc995...DEd5` block `26,622,821`, `allowlistEnabled = true`, `$100M` initial TVL cap, `yn-checkpoint-keeper` live in active send mode, `/yn` live in Phase 1 with `YN_POINTS_ENABLED=false`, and `FRV-YN-EXEMPT-02` Pending voting 14 Dec -> earliest execute 18 Dec). Private operational manuals, specs, and source hashes remain withheld (`4,518` blocked paths, `0` leaks). |

## 13 December 2026 Yield Network Vault v5.0 Option A Phase-1 Manifest Pin Sync (`tools/frontend-env-from-manifest.mjs`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `tools/frontend-env-from-manifest.mjs` (`1` file) | `61dca80c5250b8bec16fe35debc603f51bed1f8e` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,144` allowlisted blobs scanned, `0` transformations). Pins `YN_APPROVED_MANIFEST_SHA256` to `3c2e06924bdd29bc6a4be942e2886d807c7f228b1f56e0c927f9752183fef0ca` matching the live Ethereum mainnet YieldNetworkVault v5.0 Option A Phase-1 deployment (`vault: 0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5`, `math: 0x891cEabBba99068a56c4214E0aeD3499D60e49C1`, `deployedAtBlock: 26622821`, `preExemptionLaunch: true`). Private `contracts/deployments/1-yield-network-vault-mainnet.json` and `CURRENT_UNAUDITED_SOURCE_HASHES.sha256` remain withheld (`4,500` blocked paths, `0` leaks). |

## 13 December 2026 Audit Register & Live Deployment Status Sync (`11` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `audit-reports/README.md`, `frontend/src/content/audits.ts`, `frontend/src/content/docs/{security,status}.md`, and `6` December 2026 `frontend/src/content/docs/audits/2026-12-*.md` reports (`11` files) | `56385d60e5c72df1f3ab207b52baa184d36571d9` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `0` transformations). Publishes all six December 2026 external Corrovera reviews on `/docs/audit` (US 30/360 accrual fix-check, Core Ethereum Keeper Upgrade Wave FC3 & Website FC11, Yield Network Vault v4.5 + Step 0 Option-1 FC5, Tier 2-4 Mobile/Keepers/Publisher Fix-Check, Yield Network Vault v5.0 Option A R1 delta + independent review, and Corrovera Round-2 GO `0C/0H/0M/0L` `11/11` closed on `0023e07c`) and refreshes 13 December mainnet governance status (`FRV-30360-01` & `FRV-YN-STEP0-01` executed at block `26,619,580`). Private `docs/operations/OPERATIONS_MANUAL.md` and `CURRENT_UNAUDITED_SOURCE_HASHES.sha256` remain withheld (`0` leaks). |

## 13 December 2026 Yield Network Vault v5.0 Option A Sync (`33` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `contracts/src/partners/YieldNetworkVault*.sol` (`2` files), `contracts/storage-layout.json`, `contracts/test/` (`4` files), `docs/threat-model.md`, `frontend/` (`23` files), `tools/frontend-env-from-manifest.mjs`, `tools/lib/yn-manifest-gate.mjs` (`33` files total) | `acfb8fecc53a059f1770483972bb3f53e5bde112` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,121` allowlisted blobs scanned, `0` transformations). Synchronizes Yield Network Vault v5.0 Option A (Corrovera Round-2 verdict GO: `0C/0H/0M/0L`, `11/11` prior findings verified closed): one-way 90-day yield floor (`14%/13%/12%` cumulative) with 100% upside pass-through, isolated `UserAccount.exitedShortfall18` + `activeClaimed18`, Option A pre-exemption launch with dual-keyed points & finality build gates (`tools/lib/yn-manifest-gate.mjs`), unified fail-closed `isYnPointsEnabled()`, `force-dynamic` SSR on `/points` and `/yn`, and canonical v5.0 vault address quarantine (`0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5`). Private keepers (`keeper-signer/`, `yn-checkpoint-keeper/`), local bootstrap scripts, and internal remediation docs remain withheld (`4,492` blocked paths, `0` leaks). |

## 13 December 2026 BSC Primary Mint Manifest Pin Sync (`tools/lib/bsc-manifest-pin.mjs`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `tools/lib/bsc-manifest-pin.mjs` (`1` file) | `ab76718e476418561ec42af2e2db717403a22450` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,117` allowlisted blobs scanned, `0` transformations). Updates `BSC_MAINNET_MANIFEST_SHA256` to `54ab37cd89e7958195dc5852e342b510f2937ae25213fc19eb307955dc75a770` after re-pinning the BSC 1:1 Primary Mint policy at finalized Ethereum block `26,619,599` and finalized BSC block `139,061,606` following execution of `FRV-30360-01` (`ReserveManager` -> `0x7bcc2b5fCedc174e1E91cC4157F7e1b453841477`) and `FRV-YN-STEP0-01` (`sUSDfr` -> `0x00Be96041b13eceCFf0D9399E5FC2B64C759A3f2`; `policyHash`: `0xacae04861399977c252b46d0f8b5684e26133a0589def0441d9e320d1f05b453`). Private `bsc-bridge/`, deployment manifests, and operational scripts remain withheld (`4,487` blocked paths, `0` leaks). |

## 11 December 2026 BSC Pre-Announcement Hardening & Docs Sync (`30` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md` (`1` file), `frontend/src/` (`29` files) | `ad109cbf5015e98ddba0e838c1d6017c2dbb3417` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,117` allowlisted blobs scanned, `0` transformations). Synchronizes BSC pre-announcement hardening across `/api/bsc/buy/read` (per-target 4-byte selectors, gas cap, latest-only write simulations, Morpho MarketParams + empty callback guards, and LayerZero/Stargate `send(...)` pinning + async `eth_getCode` EOA check), quote preconditions (`maxDeposit`, queue/vault pause, reserve `requireAccrualFresh`), +20% compose native-fee buffer, bounded redeem status timestamp search, BSC Buy/Redeem/Morpho UX defaults, EIP-3326 wallet fallback, and 11 December BNB Smart Chain public documentation (`README.md`, `/docs/addresses`, `/docs/status`, `/docs/audit/[slug]`). Private bridges, keepers, and deployment manifests remain withheld (`4,487` blocked paths, `0` leaks). |

## 11 December 2026 BSC Phase 2 Manifest Pin Sync (`tools/lib/bsc-manifest-pin.mjs`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `tools/lib/bsc-manifest-pin.mjs` (`1` file) | `93fb5cac2b7bb604ebd4a837ccafa60b782522d9` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,117` allowlisted blobs scanned, `0` transformations). Updates `BSC_MAINNET_MANIFEST_SHA256` to `b84fc5d33869db5c216980f6ced0801199156caa5df48b5568cc2b16de2809ac` after activating the committed BSC mainnet Phase 2 manifest (`ValidateRedeem STAGE=active` at finalized Ethereum block `26,604,980`) and re-pinning the Stage-2 Ethereum core proxy implementations for BSC 1:1 Primary Mint. Private `bsc-bridge/`, deployment records, and operational scripts remain withheld (`4,487` blocked paths, `0` leaks). |

## 10 December 2026 Documentation, Audit Index & Post-Stage-2 Spec Sync (`14` allowlisted files)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `audit-reports/README.md`, `README.md`, `SECURITY.md`, `PHASE_A_ARCHITECTURE.md`, `ADR/README.md`, `docs/{access-control-matrix,invariants,recovery-assessments-and-redemption-topups,threat-model}.md`, `frontend/src/app/docs/{addresses/page.tsx,audit/page.tsx}`, `frontend/src/content/{audits.ts,docs/security.md,docs/status.md}` (`14` files) | `ad34a987538741202771e776f2f3d8ac3248c5a6` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `1,117` allowlisted blobs scanned, `0` transformations; `audit-reports/README.md` now tracked and allowlisted alongside the two August 2026 PDFs while `288` private audit-report paths remain blocked). Updates `audit-reports/README.md` to reflect 6 December LMV Stage 2 remediation of `LMV-09`, `LMV-14`, and `LMV-18` plus December Corrovera reviews (retaining `FRV-NEW-02` as sole live V2 structured Open item), fixes shifted Ethereum Solana-bridge contract addresses in `status.md`, aligns `recovery-assessments-and-redemption-topups.md` and `access-control-matrix.md` with live Stage 2 `ConservativeExitImpairmentSource` and `USDfr` `C4-USDFR-02` pause semantics, clarifies September snapshot tense for remediated `LMV-14`/`LMV-18` in `security.md` and `audit/page.tsx`, and refreshes 10 December governance and keeper status across public docs. Private contracts/mobile/keepers/ops (`docs/operations/`, `tools/publish-public-repo.mjs`, etc.) remain withheld (`4,487` blocked paths, `0` leaks). |

## 9 December 2026 Yield Network Vault Off-Chain Points Mirror Sync (`frontend/`, `tools/frontend-env-from-manifest.mjs`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` (`29` changed/new files), `tools/frontend-env-from-manifest.mjs` (`1` file) | `577eb5c9f46f3cf8952c2550e7ba94c78142d455` | Exact allowlisted sync (`--scope frontend`, `UNDECIDED: 0`, `Secret scan: clean`, `570` allowlisted blobs scanned, `0` transformations). Synchronizes the Yield Network Vault (`YieldNetworkVault`) off-chain participation points mirror (`/api/points/yn`, `ynPoints.ts`, `ynPoints.server.ts`, Stage 2 `PointsModule._track` 365-day `retainedStart` cap parity in `morphoPoints.ts`, private Vercel Blob CAS with 16 dedicated tests, leaderboard & `/points` attribution, `YnVaultPointsCard`, `/yn` disclosures, and `YN_VAULT_FROM_BLOCK` / manifest build guards; gated OFF until launch). Private contracts/mobile/keepers/ops remain withheld (`4,284` blocked paths, `0` leaks). |

## 9 December 2026 Website, Docs & Disclosure Precision Sync (`frontend/`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` (`57` files) | `d0f2241b559d32e45873f65d4c239030e8634f86` | Exact allowlisted sync (`--scope frontend`, `UNDECIDED: 0`, `Secret scan: clean`, `562` allowlisted blobs scanned, `69` reviewed 32-byte public contract/pool/audit hashes redacted, `0` transformations). Synchronizes Tier 1 live website, API, and documentation updates: continuous-accrual `ReserveManager.AccrualMaterialized` senior-income breakdown in `/api/transparency/history` (`finalized-v2`), per-class Curator First-Loss breakdown on `/transparency` & `/curators`, atomic single-block queue custody reconciliation, HTTP `Age` header CDN stale detection on `/api/yield`, verified `FRV-SOL-01` Etherscan receipt link, Stage-2 zero-recovery queued-exit disclosures across 4 routes, direct `AttestationOracle.attest()` valuation path disclosure, and `/yn` UI pre-launch polish (`/yn` remains gated off). Private contracts/mobile/keepers/ops remain withheld (`4,276` blocked paths, `0` leaks). |

## 8 December 2026 Repository Layout Sync (`README.md`)

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md` (`1` file) | `38fd0539635bd085192e8e8fcd09dadcf5a01192` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `0` transformations). Updates the private repository layout table in `README.md` after porting the Base stack (`base-bridge/`, `base-{rate-pusher,redeem-executor,liquidation-bot}/`), unifying the 13-profile `keeper-signer/`, adding the 3-chain shared-lockbox conservation invariant, and adding path-filtered multichain CI workflows on private `main`. Operational Base/BSC/Solana bridges, keepers, signers, and `.github/` workflows remain withheld by allowlist (`4,384` blocked paths, `0` leaks). |

## 8 December 2026 Documentation, Risk Disclosure, Threat Model & Frontend Readiness Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `README.md`, `SECURITY.md`, `ADR/{README.md,0047-two-stage-lmv-upgrade-and-exit-controls.md}`, `docs/{access-control-matrix,formal-methods-amenability,invariants,recovery-assessments-and-redemption-topups,threat-model}.md`, `frontend/README.md`, `frontend/src/app/{docs/addresses/page.tsx,docs/audit/page.tsx,docs/audit/[slug]/page.tsx,risk/page.tsx}`, `frontend/src/components/{app/YieldNetworkVaultSurface.tsx,site/HeroLiveStats.tsx}`, `frontend/src/content/{audits.ts,docs/status.md,docs/invariants.md,docs/security.md,docs/recovery.md,docs/overview.md,docs/how-to.md,docs/roles-and-governance.md,docs/audits/2026-11-21-lmv-full-system-corrovera.md,docs/audits/2026-11-24-lmv-protocol-delta-reaudit-corrovera.md}`, `frontend/src/lib/abi.ts` (`27` files) | `2f7f7b6489b252ecf7e6ac063e9a6cd9b5848ed8` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `0` transformations). Synchronizes public documentation, risk disclosures, and specs through 8 December 2026 (LMV Stage 2 executed 6 Dec closing `LMV-09`/`LMV-14`/`LMV-18`, Base `FRV-BASE-02` & BSC `FRV-BSC-REDEEM-01` executed 7 Dec, Facility #1 repaid 7 Dec, Solana `FRV-SOL-01` & Squads #3 live 8 Dec, `ConservativeExitImpairmentSource` disclosures on `/docs/addresses` and `/risk`, `docs/threat-model.md` verified `0` stale / `0` unmodelled roles / `0` unmodelled contracts, and safe UI polish on `/yn` and hero stats). Operational keepers (`keeper-signer/`, `yn-checkpoint-keeper/`), `docs/operations/`, and private deployment manifests remain withheld. |

## 7 December 2026 Access Control Matrix Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `docs/access-control-matrix.md` | `8d44bbf2ca58f067f358b61641e4949e3dab7eb0` | Exact allowlisted sync (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`, `0` transformations) refreshing the generated contract method/role matrix from `25` to `28` modules (including Stage 2 `ClaimBridge`, `DefaultManager`, `PointsModule`, `ReserveManager`, and `SUSDfr` methods). Operational keepers (`yn-checkpoint-keeper/` and existing keepers) remain withheld. |

## 7 December 2026 Website `/api/rpc` Secondary RPC Failover Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/src/lib/rpcProxy.server.ts`, `frontend/scripts/check-bundle-rpc-secrets.mjs`, `frontend/src/app/api/rpc/route.test.ts` | `dda0a7e41c4792f3d7e956e281e3d20c0c79130d` | Exact allowlisted sync (`0` transformations) publishing optional `RPC_PROXY_FALLBACK_URL` secondary RPC failover (distinct-origin + HTTPS/private-host validation, 30s transient cooldown, fail-closed chain checks, combined secret redaction, and bundle-scanner coverage). Verified (`tsc 0`, `eslint --max-warnings 0` `0`, Vitest `299/299` PASS, `0` leaks). |

## 7 December 2026 Stage 2 Contracts & Corrovera Fix-Check #11 Frontend Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `contracts/src/` (`98` files), `contracts/test/` (`367` files), `contracts/script/` (`6` files), `contracts/{foundry.lock,foundry.toml,remappings.txt,slither-baseline.json,storage-layout.json}` | `58a056d4d385970548d757b9c8f2fc57b066f655` | Exact allowlisted export (`--scope full`, `UNDECIDED: 0`, `Secret scan: clean`; `0` transformations under `contracts/src/`). Upgrades the public Ethereum V2 contract tree from the 20 September 2026 genesis snapshot to the live audited LMV Stage 2 mainnet contract source (`ConservativeExitImpairmentSource`, `SUSDfrExitValueOracle`, `ADR-0040` funding-recipient policy, continuous accrual, `LMV-09`/`LMV-18` fixes, and upgraded protocol libraries). Withheld deployment manifests and tests importing private deployment scripts are automatically excluded by the allowlist closure. Preserves `contracts/lib/` gitlinks, `contracts/deployments/fixtures/morpho-collateral-points-parity.json`, `contracts/natspec-staleness-baseline.json`, and `contracts/solidity-format-baseline.json`. |
| `frontend/` (`544` files), `.env.example` | `58a056d4d385970548d757b9c8f2fc57b066f655` | Exact allowlisted export (`--scope full`, parked KYC routes, `docs/operations/`, `tools/npm-audit-exceptions-frontend.json`, and `frontend/src/lib/bscDeploymentManifest.test.ts` excluded). Publishes the Corrovera Website Fix-Check #11 (`GO_FOR_MERGE`, `8234cdee`) frontend remediation live on `https://forestroadvault.com`. Preserves public `.gitignore`, `ADR/`, `bsc/`, `solana/`, `audit-reports/`, `docs/curator-vault/`, and `tools/` files untouched. |

Standalone verification inside this public repository tree (`58a056d4`):
- **Contracts (`contracts/`):** `forge build` compiled **`520` files** with Solc `0.8.30` (`0` errors); `forge test --no-match-path "test/fork/*"` passed **`3,079 / 3,079` tests across `289` suites** (`0` failed, `0` skipped, including `1,024`-run fuzz and invariant suites).
- **Frontend (`frontend/`):** `tsc --noEmit` (`0`), `eslint --max-warnings 0 src` (`0`), `audit-logic-test.mts` (`ALL PASS`, 3 partial-checkout skips), `contract-ui-sync-test.mts` (**`556 / 556` PASS** against the published Stage 2 `contracts/src/`), and targeted Vitest suites (`morphoPoints.test.ts`, `route.test.ts`, `readAfterReceipt.test.ts`, `liquidityDiscard.test.ts`, `corroveraWebRemediation.test.ts`) passed **`312 / 313`** (sole partial-checkout miss: `CRV-FC8-08` reading withheld `contracts/deployments/solana-mainnet.json`).
- **Secret / Leak Scan:** `0` hits across all `1,221` text files (`UNDECIDED: 0`, `Secret scan: clean`).

## 7 December 2026 Live Status & Public Docs Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` (`531/531` files), `README.md` | `207093995e8e7323ff29393c6c252237f80e265f` | Exact allowlisted export (`--scope frontend`, `docs/operations/` and withheld fixtures excluded; `UNDECIDED: 0`, `Secret scan: clean`). Refreshes `README.md` and `frontend/src/content/docs/status.md` for the 7 December 2026 mainnet executions (`FRV-BASE-02` Part 1 `0x30c0...75e6`, `FRV-BSC-REDEEM-01` `0x7633...88d3`, and all 3 BSC keepers live in send mode). Existing verified `contracts/`, `ADR/`, `bsc/`, `solana/`, `audit-reports/`, and `tools/` files in this repository are preserved untouched. |

Verification before export (`20709399`): `tsc --noEmit` (`0`), `eslint --max-warnings 0` (`0`), `audit-logic-test.mts` (`ALL PASS`), production webpack build (`62/62` static pages) + `check-bundle-rpc-secrets --expect-proxy` (`0` matches). Secret/allowlist scan: `0` leaks.

## 6 December 2026 Dependency Pins, Stage 2 Status & Public Docs Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` (`531/531` files), `README.md` | `c0c7bbf7bb568f4a016c277055e798124b6bb5d6` | Exact allowlisted export (`--scope frontend`, parked KYC routes, `docs/operations/`, `tools/npm-audit-exceptions-frontend.json`, and `frontend/src/lib/bscDeploymentManifest.test.ts` excluded; `UNDECIDED: 0`, `Secret scan: clean`). Includes patched frontend dependency overrides (`e07e96b4`) and the 6 December documentation refreshes (`b69a4e9e` & `c0c7bbf7`: executed LMV Stage 2 on Ethereum mainnet, `FRV-BASE-02` Part 2 on Base, queued `FRV-SOL-01` / `FRV-BASE-02` Part 1 / `FRV-BSC-REDEEM-01`, live distinct-origin secondary RPC failover across the core Ethereum keepers, and updated `/docs/status`, `/docs/security`, `/docs/audit`, `/docs/addresses`, and `README.md`). Existing verified `contracts/`, `ADR/`, `bsc/`, `solana/`, `audit-reports/`, and `tools/` files in this repository are preserved untouched. |

Standalone verification inside this public repository tree (`b69a4e9e` -> Markdown-only delta `c0c7bbf7`): `tsc --noEmit` (`0`), `eslint` (`0`), `audit-logic-test.mts` (`ALL PASS`), docs Vitest (`64/64` PASS), and prior build verification (`62/62` static pages + `check-bundle-rpc-secrets --expect-proxy` `0` matches). Secret/allowlist scan: `0` leaks.

## 2 December 2026 Multi-Chain Frontend, Status & Allowlist Sync

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` | `0d68622711adcdafeb34531c8465f7392707b764` | Exact allowlisted export (`--scope frontend`, parked KYC routes and `frontend/src/lib/bscDeploymentManifest.test.ts` excluded, `UNDECIDED: 0`, `Secret scan: clean`). Includes Base & BSC native Curve pool and multi-venue smart routing (`PR #88`, `0e6a2575`), Solana Native Stack UI & API surfaces (`PR #81`, `53ad150f`, all switches default OFF), and the 2 December `/docs/status` refresh (`PR #89`, `0174c5cd`). |
| `tools/frontend-env-from-manifest.mjs`, `tools/lib/bsc-deployment-manifest-lib.mjs`, `tools/lib/bsc-manifest-pin.mjs` | `0d68622711adcdafeb34531c8465f7392707b764` | Build-gate dependencies required by `frontend/package.json` `prebuild` (updated `bsc-manifest-pin.mjs` for BSC Phase 2 Round G2; zero secrets, deployer addresses, or private infrastructure identifiers). |

Standalone verification inside this public repository tree (`0d686227`): `tsc --noEmit` (`0`), `eslint` (`0`), Vitest **`169/169` runnable files (`2,500/2,500` runnable tests PASS**; `baseAbiSync.test.ts` and `bscAbiSync.test.ts` cleanly skip when withheld `base-bridge/out` and `bsc-bridge/out` are absent), `prebuild` manifest gate PASS, production webpack build (`62/62` static pages) + `check-bundle-rpc-secrets --expect-proxy` (`0` matches across `189` static files), and **`42/42` server route integration tests** PASS. Secret/allowlist scan: `0` leaks.

## 30 November 2026 Frontend & Build-Gate Refresh

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` | `87d29636b4d933318fda61d30578e6aeae0671a7` | Exact allowlisted export (parked KYC routes excluded). Withholds `frontend/src/lib/bscDeploymentManifest.test.ts` because it imports withheld manifest fixtures and `bsc-bridge/deployments/bsc-mainnet.json`. Includes BSC/Base switch-gated UI/API surfaces (all switches OFF in production), RPC polling efficiency fixes, continuous live `/api/yield` APY display, 4-round-audited website tester UX/wallet/gas-scoping fixes (`5b16034e`), and the 30 Nov `/docs/status` refresh (`87d29636`, Facility #16, executed Stage 1/`FRV-010`/`FRV-BASE-01`, and submitted Stage 2 proposal `0x9392…3c1a`). |
| `tools/frontend-env-from-manifest.mjs`, `tools/lib/bsc-deployment-manifest-lib.mjs`, `tools/lib/bsc-manifest-pin.mjs` | `5b16034eec7d3c3364c4c9cea4ffbbb8dbd7c0a3` | Build-gate dependencies required by `frontend/package.json` `prebuild` (no secrets, deployer addresses, or private infrastructure identifiers). |
| `contracts/deployments/fixtures/morpho-collateral-points-parity.json` | `5b16034eec7d3c3364c4c9cea4ffbbb8dbd7c0a3` | Synthetic mathematical points-parity test fixture required by published `frontend/src/lib/morphoPoints.test.ts`. |

Standalone verification inside this public repository tree (`5b16034e`): `tsc --noEmit` (`0`), `eslint` (`0`), `audit-logic-test.mts` (`ALL PASS`, 3 partial-checkout skips), Vitest **`157/157` runnable files (`2,456/2,456` runnable tests PASS**; `baseAbiSync.test.ts` and `bscAbiSync.test.ts` cleanly skip when withheld `base-bridge/out` and `bsc-bridge/out` are absent), `prebuild` manifest gate PASS, production webpack build (`62/62` static pages) + `check-bundle-rpc-secrets --expect-proxy` (`0` matches), and **`42/42` server route integration tests** PASS. Secret/allowlist scan: `0` leaks.

## 25 November 2026 Documentation & Frontend Refresh

| Surface | Private Source Commit | Scope & Transformation |
|---|---|---|
| `frontend/` | `c6062178f81847dd408342b0279534c8eb88b8ab` | Exact allowlisted export (`--scope frontend`, parked KYC routes excluded, `UNDECIDED: 0`, `Secret scan: clean`). Includes Rounds 1–7 desktop/API/source convergence, Mobile Audit Passes 1–2 (`0C/0H/0M`), and 25 Nov documentation updates. |
| `SECURITY.md`, `PHASE_A_ARCHITECTURE.md`, `ADR/` (`0001`–`0048`), `docs/{access-control-matrix,threat-model,invariants,formal-methods-amenability,recovery-assessments-and-redemption-topups}.md` | `c6062178f81847dd408342b0279534c8eb88b8ab` | Allowlisted public security, architecture and ADR specifications refreshed to reflect live Ethereum V2, Morpho `/markets`, Phase 1 BSC OFT bridge (`ADR/0045`), AWS KMS signers (`ADR/0046`), staged Plan B `ee9b228a` (`ADR/0047`), and frontend `/api/rpc` + Blob CAS (`ADR/0048`). |
| `contracts/` | `8bb9a658c0bb8b6ed5a6cadb0d10380004f98fd7` *(unchanged genesis closure)* | Preserved untouched at the verified compiling 20 September 2026 Ethereum V2 genesis snapshot so `contracts/test/` continues to compile cleanly offline. Post-genesis Ethereum V2 upgrades (`FRV-005`–`FRV-009`, `ADR-0040`, `SUSDfrExitValueOracle`) and staged November 2026 LMV Stage 2 components (`ee9b228a`, 38 runtimes) are verified directly on Etherscan and Sourcify (`exact_match`). |
| `bsc/contracts/` | `448f5face2285fc620b62bae3e0458531fae14c5` *(unchanged)* | Unlaunched standalone BSC credit-protocol source (`ADR/0037`). Distinct from the live Phase 1 Ethereum↔BSC LayerZero `SUSDfrOFT` token bridge (`ADR/0045`). |
| `solana/curator-vault/` | `8bb9a658c0bb8b6ed5a6cadb0d10380004f98fd7` *(docs link corrected 25 Nov)* | Unchanged Rust/Anchor program and canonical devnet ELF artifact; corrected the ELF SHA-256 checksum recorded below and in `README.md` to match the committed `.so` binary (`c3f365f8...`). |

## Baseline Release Provenance — 20 September 2026

| Surface | Source commit | Git tree | Files | Public transformation |
|---|---|---:|---:|---|
| Ethereum v2 genesis contracts | `8bb9a658c0bb8b6ed5a6cadb0d10380004f98fd7` | `3095b3b8acac7a511b86681036f80709225d6353` | 81 | None under `contracts/src/`. Matches the fresh Ethereum V2 genesis deployment (`block 26,006,832`). |
| Frontend (genesis baseline; refreshed above) | `8bb9a658c0bb8b6ed5a6cadb0d10380004f98fd7` | `28df71b9de5c6f809a5d920e6e5b5ebd4cf7e614` | 151 | Superseded by the 25 November 2026 `frontend/` refresh above (`c6062178`). |
| Solana program package | `8bb9a658c0bb8b6ed5a6cadb0d10380004f98fd7` | `914a43321127389ce05a433594032e3b02ff9092` | 14 | None under `programs/`. Signed devnet deployment and rehearsal entrypoints are excluded from the public package. |
| Solana deployed program source | `7c4b9589f80fcaf88a9a0393ecc096dfe1f46bd8` | `dfcb94b6b04a5f874a7c837fd18af74d14d68471` | 8 | The production Rust source tree is unchanged at the later release commit; only its deployed-evidence test changed afterwards. |
| BNB Smart Chain production contracts | `448f5face2285fc620b62bae3e0458531fae14c5` | `e071d97c2e4b2ee86141e9cf72c2c6e54d0ed61c` | 77 | None under `bsc/contracts/src/`. Public remappings reuse the root dependency pins. |

Canonical Solana release artifacts (verified directly against `solana/curator-vault/deployments/artifacts/forestroad_curator_vault.so`):

- ELF (475,824 bytes, SHA-256): `c3f365f888cda2daf06bbf8339c7e8ea89cd090b2dac030367f346e78f3b450e` *(corrected 25 November 2026 from an earlier pre-remediation hash `4cf28ebf...` that had drifted behind the committed canonical artifact)*
- IDL (SHA-256): `0f3c9bab4669da0f45a804bf97419c7957c836b9d384fe585a4ad0d61b9661e5`
- Devnet program: `3ZPRvNDUDRZuZ8Hug873JtSDJueA8D7PEVE21uLLAvwh`
- Final pinned amd64 release workflow receipt: run `35527334986`; its artifact bytes are committed here.

At the 20 September baseline, Ethereum's published genesis source/test closure and the BSC source
package both compiled with Solidity 0.8.30, the published Ethereum unit campaign passed 1,810/1,810
tests across 161 suites, and the Solana package passed 9 arithmetic tests, 24 lifecycle tests, its
keyless deployed-evidence test, 7 operational tests, 9 compiled program mutation controls, the
complete instruction/error/event census, and TypeScript checking. At the 25 November 2026 refresh
(`c6062178`), the published `frontend/` passed `tsc`, `eslint`, `audit-logic-test`,
`contract-ui-sync`, Vitest (82/82 files, 1,176/1,176 tests), 76/76 mutation controls, production
webpack build (`62/62` static pages) + RPC secret scan (`0` matches), and 42/42 server route tests.
