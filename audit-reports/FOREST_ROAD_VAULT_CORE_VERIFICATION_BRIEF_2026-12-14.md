# Forest Road Vault: Core Smart-Contract & 4-Chain Verification Brief (Public Production Edition)

- **Issued By:** Corrovera Automated Security & Formal Verification Suite (`mmaudit`)
- **Verification Date (UTC):** `2026-12-14`
- **Edition Scope:** **Public Production Edition** (live Ethereum V2 core accounting, solvency, `YieldNetworkVault v5.0`, `sGROVE` governance, and 4-chain LayerZero v2 bridge conservation; strictly scoped to live production contracts, omitting unannounced pre-deployment modules covered in the full internal Corrovera verification bundles; see Section 2 for explicit boundaries and exclusions).
- **Source & Live Deployment Anchors:**
  - Production Baseline: Live Ethereum V2 core (`ee9b228a` LMV Stage 2 and `b3cfcc99` US 30/360) and `YieldNetworkVault v5.0 Option A` (`0023e07c` / `acfb8fec`), verified against repository baseline `cb72a904` / `2e8aa18e`.
  - Pinned Read-Only Mainnet Verification Blocks (`0` live writes): **Ethereum** `26,626,505` / `26,626,633` / `26,626,822`; **Base** `70,187,312`; **BSC** `139,245,651`; **Solana** slot `481,301,018`.
- **Methodology Disclosure:** `AUTOMATED_AND_EXECUTION_BENCHMARK_ONLY_NO_HUMAN_STUDY`: All results below derive from automated multi-lineage adversarial analysis, deterministic Foundry/Node execution, and pinned live-mainnet-fork verification. This brief is **not** a substitute for an independent third-party human security audit.

---

## 1. Executive Verification Statement

Within the strictly defined live production smart-contract scope listed in Section 2, Forest Road Vault's deployed protocol contracts (`USDfr`, `sUSDfr`, `MintRedeemController`, `ReserveManager`, `RedemptionQueue`, `SUSDfrExitValueOracle`, `sGROVE` Governance, `YieldNetworkVault v5.0`, and the 4-chain LayerZero v2 OFT bridge) demonstrated **robust mathematical and accounting integrity**:

- **`0` Critical, `0` High, and `0` Medium** smart-contract accounting or principal-loss defects across the in-scope live production core contracts and 4-chain bridge surfaces.
- **`41 / 41` High-Depth Clean Stateful Invariants + `15` ACL/Queue Regression Suites (`1,376,256` stateful calls, `0` reverts)** spanning core solvency, `RedemptionQueue` FIFO & budget laws, `YieldNetworkVault v5.0` escrow/floor accounting, exhaustive role/selector access control, and `sGROVE` governance custody.
- **`2,048` Live Pinned Ethereum Mainnet Fork Stateful Calls (`block 26,626,822`, `1` composite live-fork invariant, `0` reverts)** directly exercising `686` direct `USDC` reserve donations and `1,362` live Uniswap v4 `sUSDfr/USDC` swaps against live production bytecode (`1,378,304` total live-production stateful calls, `0` reverts).
- **Exact `0`-Wei Cross-Chain Supply Conservation** independently verified across Ethereum, Base, BSC, and Solana (`100,787.172802 sUSDfr` at 24-decimal precision).

---

## 2. Explicit Scope & Exclusions

### In Scope (Covered by This Public Production Brief)
1. **Ethereum Mainnet Core Accounting & Solvency Contracts:** `USDfr` (`0xcC07...f83d`), `sUSDfr` (`0xAF55...E234`, live impl `0x00Be...A3f2`), `MintRedeemController` (`0x50aC...B47C`), `ReserveManager` (`0x8317...dD48`), `RedemptionQueue` (`0xa3a9...d1f8`), `SUSDfrExitValueOracle` (`0xa60a...C4Eb`), `ComplianceRegistry` (`0x1f94...e062`), `WaterfallEngine` (`0xed7f...b063`), `DefaultManager` (`0xd08f...7263`), `sGROVE` (`0x5608...8a72`), `ForestRoadTimelock` (`0x28B3...120E`, `48h` delay), and `YieldNetworkVault v5.0` (`0xc995...DEd5`, `22,980 B`) + `YieldNetworkVaultMath` (`0x891c...49C1`, `19,196 B`).
2. **4-Chain LayerZero v2 Bridge & Remote Deployments:** Ethereum OFT Lockbox (`0x9022...24aB`), Base OFT/Curve/Oracle suite, BSC OFT/Curve/Oracle suite, and Solana `oft` / `rateReceiver` program upgrade-authority checks.

### Explicitly Out of Scope (Not Covered by This Brief)
- **Live Governance, Multisig & Key-Management Configuration:** Signer sets, thresholds, hardware custody procedures, and operational Safe policies are governed under separate operational runbooks and are outside this smart-contract verification brief.
- **Off-Chain Automation, Keepers, Web & Mobile Infrastructure:** Off-chain execution bots, RPC/KMS signers, Railway/cloud deployments, web frontends, and mobile applications are evaluated separately and are not covered by this brief.
- **External Counterparty & Off-Chain Credit Risk:** Underlying real-world private credit borrowers, legal enforceability, third-party protocols (Morpho Blue, LayerZero v2 DVNs, Uniswap v4, Chainlink, Circle USDC), and market liquidity risks.
- **Independent Third-Party Human Security Audits & Public Bug Bounties:** Automated and formal verification complements, and does not replace, independent human peer review and public bug bounty programs.

---

## 3. Live Production Verification Pillars

### Pillar 1: High-Depth Stateful Invariant Suites (`1,376,256` Clean Calls + `2,048` Live Ethereum Fork Calls, `0` Reverts)

| Verification Suite | Scope Verified | Invariants / Tests | Total Calls | Reverts | Result |
|---|---|---:|---:|---:|:---:|
| `ProductionSolvencyInvariants.t.sol` | `USDfr` / `sUSDfr` / `ReserveManager` / Facilities / Donations (`$952.6k` donated, `$2.25M` yield distributed) | `14` invariants | `458,752` | `0` | **PASS** |
| `ProductionQueueInvariants.t.sol` | `RedemptionQueue` strict FIFO, snapshot budget caps, cooldown/hold floors, no double-claim, no zero-asset burn | `10` invariants + `8` regression | `327,680` | `0` | **PASS** |
| `YieldNetworkVault.t.sol` (`INV`) | `YieldNetworkVault v5.0` algebraic accounting, escrow solvency, floor accrual, re-deposit, sweep & rate steps | `1` composite invariant | `65,536` | `0` | **PASS** |
| `AccessControlSurfaceInvariants.t.sol` | Exhaustive runtime-enumerated privilege & selector matrix refusing every unauthorized caller in every protocol state | `2` invariants + `7` ACL tests | `65,536` | `0` | **PASS** |
| `GovernanceInvariants.t.sol` | `sGROVE` custody, quorum denominator, delegation, reward conservation, and voting-clock agreement | `14` invariants | `458,752` | `0` | **PASS** |
| **Live Mainnet Fork** (`CorroveraFrvMainnetForkInvariants.t.sol`, ETH block `26,626,822`) | Live `MintRedeemController.backingInvariantHolds()`, zero `ReserveManager` custody shortfall, donation-immune `sUSDfr` NAV & `SUSDfrExitValueOracle` price, live OFT lockbox conservation, and deployer `0` admin role across `686` live USDC donations + `1,362` live Uniswap v4 `sUSDfr/USDC` swaps | `1` composite live-fork invariant | `2,048` | `0` | **PASS** |
| **TOTAL (Live Production Scope)** | | **`42` invariants + `15` ACL/queue** | **`1,378,304`** | **`0`** | **100% PASS** |

---

### Pillar 2: Multi-Chain Live Bytecode, Timelock & Supply Conservation Verification
Read-only verification across pinned blocks (`0` live transactions) confirmed:
- **Exact `0`-Wei 4-Chain Bridge Conservation:**
  - Ethereum OFT Lockbox (`0x9022...24aB`, 24 dec): `100,787.172802 sUSDfr`
  - Remote Circulating Supply: Base (`49,071.001852`) + BSC (`51,716.170950`) + Solana (`0`) = **`100,787.172802 sUSDfr`** (`delta = 0 wei`).
- **Bytecode & Upgrade-Authority Discipline:**
  - `17` pinned contracts across Ethereum, Base, and BSC matched exact `keccak256` runtime codehashes `100%` (including `YieldNetworkVault v5.0` `22,980 B` and `YieldNetworkVaultMath` `19,196 B`).
  - `ForestRoadTimelock` enforces a live **`48-hour` (`172,800s`)** minimum delay on Ethereum; Solana `oft` and `rateReceiver` upgrade authorities are locked to the **`5-day` Squads v4 Timelock Vault** (`4GTK...4P7`).
  - Original deployer EOA retains **`0 / 4`** privileged roles across audited core Ethereum contracts.
  - Live `sUSDfr` (`$8.248M` assets, `$1.052877` share price, `accountingIndices()` active), `USDfr` (`$11.280M` supply), and `MintRedeemController.backingInvariantHolds() == true` verified directly on-chain.

---

## 4. Cryptographic Provenance & Reproducibility
All underlying execution logs, invariant proofs, multi-chain read-only snapshots, and blind cross-lineage verification records are cryptographically pinned (`ZERO_SECRETS_VERIFIED`, `SHA256SUMS`, and OpenTimestamps `ots_replay_verified: true`):
- **Formal Verification & Invariants Bundle (`23` files):** `SHA256SUMS` digest `d90fdf15896b2f8268e5aefe1a7c224df7dcc6bfb4b4c50612024e036992a8fd` (`OTS proof: 64ae990aaea5d681...`)
- **4-Chain Live Parity & Delta Verification Bundle (`32` files):** `SHA256SUMS` digest `2da485a5bf7e9c0986249430bd2855242f4db5ec318597a77810fab2851ac5f8` (`OTS proof: fb63f279669d6900...`)

*The underlying sealed bundles also cover unannounced pre-deployment modules withheld from public publication; this public edition excerpts strictly the live production protocol scope defined in Section 2.*

*Notice: This document strictly summarizes automated invariant and on-chain state verification of the in-scope live production smart contracts listed in Section 2 (`AUTOMATED_AND_EXECUTION_BENCHMARK_ONLY_NO_HUMAN_STUDY`). It does not certify off-chain infrastructure, live multisig key management, operational parameter governance, or replace independent third-party human audits.*
