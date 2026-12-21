# Published Audit Reports

This directory holds Forest Road Vault's owner-approved public assurance artifacts, published in
both Markdown and PDF form where noted. Full dated records, findings, and current dispositions also
live on the **[Audit Register](https://forestroadvault.com/docs/audit)** and
**[Live Deployment Status](https://forestroadvault.com/docs/status)**.

## Current Live Ethereum V2 & Multi-Chain Assurance (Newest First)

| Date (UTC) | Report | Scope & Result | Formats |
| --- | --- | --- | --- |
| **14 Dec 2026** | **Corrovera Core Smart-Contract & 4-Chain Verification Brief** (Public Production Edition) | Live Ethereum V2 core, `YieldNetworkVault v5.0`, `sGROVE`, and 4-chain LayerZero v2 OFT bridge: `0 C / 0 H / 0 M`, `42` stateful invariants + `15` ACL/queue tests (`1,378,304` calls including `2,048` live mainnet-fork calls at block `26,626,822`, `0` reverts), exact `0`-wei 4-chain conservation. Automated verification (`AUTOMATED_AND_EXECUTION_BENCHMARK_ONLY_NO_HUMAN_STUDY`), not a substitute for human audit. | [Markdown](FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md) · [PDF](FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.pdf) |
| **13 Dec 2026** | **Yield Network Vault v5.0 Option A — Round-1 Delta, Independent Review & Round-2 Re-Audit `GO`** | Commit `0023e07c` (`acfb8fec`), deployed live at `0xc995...DEd5` / `0x891c...49C1`: **`0 C / 0 H / 0 M / 0 L`**, `11/11` prior findings verified `CLOSED`, `123/123` Foundry suites (`163,840` invariant calls, `0` reverts), paired with Forest Road live fork (`26,619,800`) and Anvil rehearsal (`26,620,639`). | [Markdown](corrovera-yield-network-vault-v5-audit-2026-12-13.md) · [PDF](corrovera-yield-network-vault-v5-audit-2026-12-13.pdf) |
| **21–24 Nov 2026** *(live 6 Dec 2026)* | **Corrovera V2 Full-System Pre-Upgrade Audit (`1a26a72b`) & LMV Delta Re-Audit `PASS` (`ee9b228a`)** | **Latest full-system V2 audit** (22 workstreams across all 98 production Ethereum V2 Solidity files, Stage 1 monitor, BSC bridge, keepers, liquidation-bot snapshot, and frontend; `0 C / 0 H`) followed by delta re-audit **`PASS`** (`ee9b228a`, `66/66` CI Run #753). Stage 2 executed **6 Dec 2026** (`0xdd4b...00f3`, block `26,569,101`), upgrading all 11 core UUPS proxies and closing `LMV-09`, `LMV-14`, `LMV-18`, `FRV-NEW-01`, and `FRV-NEW-03..07` live. | [Markdown](corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.md) · [PDF](corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.pdf) |

## Machine-Checked Formal Mathematical Proofs (Internal Engineering Verification)

Separate from the external reviews above, Forest Road maintains machine-checked formal proofs over
the unmodified deployed Ethereum V2 core accounting libraries and `YieldNetworkVaultMath v5.0`
(enforced continuously in CI):

| Date (UTC) | Proof Suite | Scope & Verified Result | Documentation |
| --- | --- | --- | --- |
| **18 Dec 2026** | **Core Smart-Contract Math Formal Verification (`Halmos 0.3.3` + `Lean 4.14.0`, `PR #195` + `PR #199`)** | **`0` mathematical bugs or counterexamples** in deployed `contracts/src/` (`0` source edits), verified green in live hosted CI Run `50397580468`. **`68/68`** real-bytecode Halmos `0.3.3` symbolic properties across 9 suites (`3,122` paths via patched Halmos `0.3.3` + `cvc5-int`, `0` bounded loops, wrapper soundness gate `6/6` controls, `14/14` non-vacuity witness tests, `10/10` vacuity-gate mutations killed with concrete counterexamples); **`89/89`** Lean `4.14.0` algebraic theorems (`879` kernel declarations, `0` `sorry`, `0` custom axioms, `12` SHA-256 source locks); **`14`** Foundry differential fuzz/regression tests against a line-by-line verified Solidity transcription of the Lean definitions (`22,003` local / `11,267` CI runs, `0` divergences); 8 internal adversarial rounds plus remediation of all 4 Medium and 11 Low items from an independent internal proof review (recheck pending). Complements, and does not replace, independent human audits. | [Theorem Ledger](../docs/formal-methods-amenability.md) · [Audit Register Report](https://forestroadvault.com/docs/audit/2026-12-18-formal-math-verification) |

## Historical / Narrow-Scope August 2026 Reports (Retained for Provenance)

| Date (UTC) | Report | Scope & Status | Format |
| --- | --- | --- | --- |
| **27 Aug 2026** | **Cantina Managed Review** | External human-firm engagement scoped strictly to **2 files** (`MintRedeemController.sol` and `Roles.sol` at `71c285ec`): `0 C / 0 H / 0 M / 0 L`, 5 Informational (1 fixed, 4 acknowledged). Narrow scope — not a protocol-wide audit. | [PDF](cantina-managed-review-20260827.pdf) |
| **16 Aug 2026** | **Corrovera Mainnet V1 Full Audit** | Historical audit of the **retired Ethereum V1 deployment** (superseded by September 2026 V2 launch and November–December 2026 V2 audits above). Retained intact for historical provenance. | [PDF](corrovera-mainnet-v1-full-audit-20260816.pdf) |

## Full Chronology of Ethereum V2, Solana, Cross-Chain & December 2026 Reviews

All subsequent external and internal reviews are published with full scopes, findings, caveats,
and current dispositions on the live **[Audit Register](https://forestroadvault.com/docs/audit)**
and **[Live Deployment Status](https://forestroadvault.com/docs/status)**:

- **20 September 2026:** Corrovera Security Solana curator-vault audit and two re-verifications
  (devnet preview).
- **21 November 2026:** Corrovera Security 22-workstream full-system pre-upgrade audit
  (`1a26a72b`, `0 C / 0 H`, confirming `FRV-NEW-01` through `FRV-NEW-07`) — see
  [`corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.md`](corrovera-v2-full-system-audit-2026-11-21-and-reaudit-2026-11-24.md).
- **23 November 2026:** Corrovera Security LMV protocol delta audit (`58e651f1`).
- **24 November 2026:** Corrovera Security independent delta re-audit **`PASS`** (`ee9b228a`,
  paired with `66/66` green hosted CI `Security gates` Run #753).
- **1 December 2026:** Corrovera Security US 30/360 accrual delta & fix-check (`3dce20a2` /
  `87d83c96`, `0 C / 0 H / 0 M / 0 L`, closing `CORR-30360-01`; executed live on Ethereum mainnet
  on 13 December 2026 via `FRV-30360-01`, block `26,619,580`, and merged in PR #148 `b3cfcc99`).
- **6 December 2026:** **LMV Stage 2 executed on Ethereum mainnet** (block `26,569,101`, tx
  `0xdd4b...00f3`), upgrading all 11 core UUPS proxies to audited `ee9b228a`, activating
  `ConservativeExitImpairmentSource` (`0x4385...e8CC`), and **remediating `LMV-09`, `LMV-14`, and
  `LMV-18` on live Ethereum mainnet proxies**. Same day: Corrovera Security Core Ethereum Keeper
  Upgrade Wave Fix-Check #3 issued **`GO_FOR_MERGE`** (`0 C / 0 H / 0 M`).
- **7 December 2026:** Corrovera Security Yield Network Vault v4.5 + Step 0 Option-1 Fix-Check #5
  issued **`UNCONDITIONAL GO`** (`6a738602`, `0 C / 0 H / 0 M`; `FRV-YN-STEP0-01` executed on live
  Ethereum mainnet 13 December 2026 upgrading `sUSDfr` to `0x00Be...A3f2`), and Website FC11 issued
  **`GO_FOR_MERGE`**.
- **9 December 2026:** Corrovera Security Tier 2-4 Fix-Check issued **`UNCONDITIONAL GO`** on
  Mobile Track A (`e1bc76a3`, `6/6` `MOB-FC8-01..06` closed) and Keepers & Publisher (`c75c3cb7`,
  `5/5` `BRE-01..03`, `PUB-01`, `SOL-01` closed), with `yn-checkpoint-keeper` (`YNK-01..07` +
  `YNK-FC2-01..03`) closed at `cac281ac` (`59/59` tests, `10/10` inverted PoCs).
- **13 December 2026:** **Yield Network Vault v5.0 Option A** (collar-free one-way 90-day floor +
  100% upside pass-through) underwent Corrovera Round-1 Adversarial Delta Audit (`4f3ca961`,
  `CONDITIONAL GO`, `0 C / 0 H / 3 M / 3 L`) plus an independent second review (`0 C / 0 H / 1 M /
  7 L`), followed by **Corrovera Round-2 Re-Audit `GO`** (`0023e07c`, **`0 C / 0 H / 0 M / 0 L`**,
  **`11/11` prior findings verified CLOSED**, 5/5 ZDR model lineages 0 new actionable findings;
  merged onto `main` in PR #149 `acfb8fec`, paired with live mainnet fork tests at block
  `26,619,800` and full end-to-end Anvil fork rehearsal at block `26,620,639`) — see
  [`corrovera-yield-network-vault-v5-audit-2026-12-13.md`](corrovera-yield-network-vault-v5-audit-2026-12-13.md).
  Deployed LIVE on Ethereum mainnet the same day (`YieldNetworkVaultMath` `0x891c...49C1` at block
  `26,622,820`, `YieldNetworkVault` `0xc995...DEd5` at block `26,622,821`, `allowlistEnabled = true`,
  `$100M` initial TVL cap, `yn-checkpoint-keeper` live in active `BOT_MODE=send`) and opened live on
  `https://forestroadvault.com/yn` in Phase 1 (`PR #152`, `YN_POINTS_ENABLED=false` pending 5-day
  `FRV-YN-EXEMPT-02` governance execution for retroactive points cutover).
- **14 December 2026:** **Corrovera Core Smart-Contract & 4-Chain Verification Brief (Public
  Production Edition)** published at
  [`FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md`](FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md)
  ([PDF](FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.pdf))
  and indexed on the live **[Audit Register](https://forestroadvault.com/docs/audit/2026-12-14-core-verification-brief-corrovera)**
  (`AUTOMATED_AND_EXECUTION_BENCHMARK_ONLY_NO_HUMAN_STUDY`): `0 C / 0 H / 0 M` across live
  production Ethereum V2 core, `YieldNetworkVault v5.0`, `sGROVE` governance, and 4-chain LayerZero
  v2 OFT bridge surfaces; `42` stateful invariants + `15` ACL/queue regression tests (`1,378,304`
  total calls including `2,048` live Ethereum mainnet fork calls at block `26,626,822`, `0`
  reverts); exact `0`-wei 4-chain `sUSDfr` bridge conservation (`100,787.172802 sUSDfr` across
  Ethereum, Base, BSC, and Solana); `17/17` runtime bytecode parity; `48h` Ethereum / `5-day`
  Solana timelocks; and `0/4` deployer admin roles.
- **16–21 December 2026:** **Equity-Carry Vaults (`frQQQ` & `frSPY`), KMS Signers, 24/7 Keepers &
  Option 2 Uniswap v4 Deposit Route (`GO`)** — indexed on the live
  **[Audit Register](https://forestroadvault.com/docs/audit/2026-12-20-equity-carry-vault-reviews)**
  and **[Equity-Carry Vaults Guide](https://forestroadvault.com/docs/equity-carry)**: `0 C / 0 H /
  0 M` open across frozen smart contracts (`3cb93cd2` / `ce020143`, five Corrovera Crucible
  fix-check rounds + two independent adversarial freeze reviews, `214/214` Foundry tests,
  `229,376` invariant calls / `0` reverts), Option 2 Uniswap v4 deposit routing
  (`DexUSDfrStakeSUSDfrRoute` + `UniswapV4DexSwapAdapter`, Corrovera Crucible Fix-Check #1 **`GO`**
  `0 C / 0 H / 0 M / 0 L / 2 I` on `74880769`, `3/3` R1 findings closed, PR #218/#219, pinned
  mainnet Uniswap v4 fork check confirming `0` wei primary `USDfr` mint, `4/4` Etherscan verified),
  AWS KMS policy signers (`GO`, `217/217` tests, `18` behavioral mutants killed), and
  `equity-carry-keeper/` (`94/94` tests, PR #210/#211/#217). Live on Ethereum Mainnet since
  20 December 2026 (`frQQQ` `0x2d77...116a`, `frSPY` `0xFa45...465c`; `48h` `ForestRoadTimelock`
  sole upgrader) with permissionless Uniswap v4 public deposits (`allowlistEnabled = false`, Route
  `0` deactivated) live since 21 December 2026 (block `26,679,446`).

### Current Open-Finding Status (21 December 2026)

- **`LMV-09`, `LMV-14`, and `LMV-18`:** Remediated on live Ethereum mainnet proxies via Stage 2 on
  6 December 2026 (block `26,569,101`, tx `0xdd4b...00f3`).
- **`FRV-NEW-02` (sole live V2 structured Open item):** Off-chain Ethereum Morpho liquidation-bot
  gas estimation (`HV-01`/`JO-08`). Audited commit `ee9b228a` was rolled out and live-verified on
  25 November 2026 and upgraded on 6 December with batched scans and secondary RPC failover; the
  item is retained **Open** in the register pending independent Corrovera confirmation and live
  liquidation execution.
- **Yield Network Vault v5.0 Option A (LIVE on Ethereum mainnet, `0xc995...DEd5`):** `0` open
  Critical/High/Medium/Low findings following Corrovera Round-2 `GO` (`0023e07c` / `acfb8fec`),
  with Option A Phase 2 (`FRV-YN-EXEMPT-02` executed 20 December 2026, block `26,669,316`) live;
  earlier deployed v4.5 vault (`0xfA44...B6d7`) is kept permanently dormant (`tvlCapUsdc = 0`) unused.
- **Equity-Carry Vaults (`frQQQ` `0x2d77...116a` & `frSPY` `0xFa45...465c`, LIVE on Ethereum
  mainnet):** `0` open Critical/High/Medium findings across contracts, Option 2 Uniswap v4 routes
  (`GO` `0C/0H/0M/0L/2I`), KMS signers (`GO`), and keepers; Low availability-only finding
  `S-01`/`S-02` accepted in writing by Forest Road prior to `OPERATOR_ROLE` grant, two Low freeze
  notes (`ECV-FREEZE-L-01`/`L-02`) documented transparently, and `COW_DELEVERAGE_ENABLED` kept
  `false` in production.

Raw working archives and reproduction recipes for unremediated/live mechanisms remain withheld
under Forest Road's responsible disclosure policy ([SECURITY.md](../SECURITY.md)).
