# Corrovera core smart-contract & 4-chain verification brief (14 December 2026)

## Result

Corrovera Automated Security & Formal Verification Suite (`mmaudit`) completed an automated
high-depth stateful invariant and pinned 4-chain live-state verification campaign on **14 December
2026** across Forest Road Vault's deployed production smart contracts (`USDfr`, `sUSDfr`,
`MintRedeemController`, `ReserveManager`, `RedemptionQueue`, `SUSDfrExitValueOracle`,
`ComplianceRegistry`, `WaterfallEngine`, `DefaultManager`, `sGROVE`, `ForestRoadTimelock`,
`YieldNetworkVault v5.0` + `YieldNetworkVaultMath`, and the 4-chain LayerZero v2 OFT bridge across
Ethereum, Base, BSC, and Solana).

Within this strictly scoped live production smart-contract boundary, the verification recorded:

- **0 Critical, 0 High, and 0 Medium** smart-contract accounting or principal-loss defects.
- **41 of 41 clean stateful invariants plus 15 ACL/queue regression tests (`1,376,256` stateful
  calls, `0` reverts)** spanning core solvency, `RedemptionQueue` FIFO and budget laws,
  `YieldNetworkVault v5.0` escrow/floor accounting, exhaustive role/selector access control, and
  `sGROVE` governance custody.
- **1 composite live Ethereum mainnet fork invariant (`2,048` randomized calls at pinned block
  `26,626,822`, `0` reverts)** exercising `686` direct `USDC` donations to `ReserveManager` and
  `1,362` live Uniswap v4 `sUSDfr/USDC` swaps against deployed bytecode (`1,378,304` total
  live-production stateful calls, `0` reverts).
- **Exact `0`-wei 4-chain supply conservation** verified read-only (`0` live writes) across
  Ethereum (`26,626,505` / `26,626,633` / `26,626,822`), Base (`70,187,312`), BSC (`139,245,651`),
  and Solana (slot `481,301,018`).

## Stateful invariant suites (live production scope)

| Suite | Scope verified | Invariants / tests | Total calls | Reverts | Result |
| --- | --- | ---: | ---: | ---: | :---: |
| `ProductionSolvencyInvariants.t.sol` | `USDfr` / `sUSDfr` / `ReserveManager` / facilities / donations (`$952.6k` donated, `$2.25M` yield distributed) | 14 invariants | 458,752 | 0 | PASS |
| `ProductionQueueInvariants.t.sol` | `RedemptionQueue` FIFO, snapshot budget caps, cooldown/hold floors, no double-claim, no zero-asset burn | 10 invariants + 8 regression | 327,680 | 0 | PASS |
| `YieldNetworkVault.t.sol` (`INV`) | `YieldNetworkVault v5.0` algebraic accounting, escrow solvency, floor accrual, re-deposit, sweep, and rate steps | 1 composite invariant | 65,536 | 0 | PASS |
| `AccessControlSurfaceInvariants.t.sol` | Runtime-enumerated privilege and selector matrix refusing unauthorized callers in every protocol state | 2 invariants + 7 ACL tests | 65,536 | 0 | PASS |
| `GovernanceInvariants.t.sol` | `sGROVE` custody, quorum denominator, delegation, reward conservation, and voting-clock agreement | 14 invariants | 458,752 | 0 | PASS |
| `CorroveraFrvMainnetForkInvariants.t.sol` (ETH block `26,626,822`) | Live `MintRedeemController.backingInvariantHolds()`, zero `ReserveManager` custody shortfall, donation-immune `sUSDfr` NAV and `SUSDfrExitValueOracle` price, OFT lockbox conservation, and deployer `0` admin role across `686` live USDC donations and `1,362` live Uniswap v4 `sUSDfr/USDC` swaps | 1 composite live-fork invariant | 2,048 | 0 | PASS |
| **Total** | **Live production core + 4-chain bridge** | **42 invariants + 15 ACL/queue** | **1,378,304** | **0** | **100% PASS** |

## 4-chain live bytecode, timelock, and conservation parity

Read-only verification across pinned blocks (`0` live writes) confirmed:

- **Exact `0`-wei bridge supply conservation:** Ethereum OFT Lockbox (`0x9022...24aB`, 24 decimals)
  held `100,787.172802 sUSDfr`, matching remote circulating supply across Base (`49,071.001852`),
  BSC (`51,716.170950`), and Solana (`0`) to `0 wei`.
- **Bytecode and upgrade-authority discipline:** `17` pinned contracts across Ethereum, Base, and BSC
  matched expected `keccak256` runtime codehashes `100%` (including `YieldNetworkVault v5.0`
  `22,980` bytes and `YieldNetworkVaultMath` `19,196` bytes). `ForestRoadTimelock` enforces a live
  `48-hour` (`172,800s`) minimum delay on Ethereum, and Solana `oft` and `rateReceiver` upgrade
  authorities are locked to the `5-day` Squads v4 Timelock Vault (`4GTK...4P7`).
- **Live solvency and deployer relinquishment:** Original deployer EOA retains `0 / 4` privileged
  roles across audited core Ethereum contracts; live `sUSDfr` (`$8.248M` assets, `$1.052877` share
  price, `accountingIndices()` active), `USDfr` (`$11.280M` supply), and
  `MintRedeemController.backingInvariantHolds() == true` were confirmed directly on-chain.

## Methodology limits and provenance

- **Methodology disclosure (`AUTOMATED_AND_EXECUTION_BENCHMARK_ONLY_NO_HUMAN_STUDY`):** Results
  derive from automated multi-lineage adversarial analysis, deterministic Foundry/Node execution,
  and pinned live-mainnet-fork verification. This brief complements, and does not replace,
  independent third-party human security audits or public bug bounties.
- **Explicit exclusions:** Live multisig/signer key management, off-chain keepers and web/mobile
  infrastructure, external counterparty/off-chain credit risk, and third-party protocol risk
  (Morpho Blue, LayerZero v2 DVNs, Uniswap v4, Chainlink, Circle USDC) are outside this
  smart-contract verification brief.
- **Published production brief & sealed provenance:** The public production brief is published at
  `audit-reports/FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md` in the public repository.
  Underlying sealed Corrovera bundles (`ZERO_SECRETS_VERIFIED`, `SHA256SUMS`, OpenTimestamps
  `ots_replay_verified: true`) are anchored by `SHA256SUMS` digests
  `d90fdf15896b2f8268e5aefe1a7c224df7dcc6bfb4b4c50612024e036992a8fd` (`23` files, OTS
  `64ae990aaea5d681...`) and `2da485a5bf7e9c0986249430bd2855242f4db5ec318597a77810fab2851ac5f8`
  (`32` files, OTS `fb63f279669d6900...`). Those underlying internal bundles also include
  unannounced pre-deployment modules withheld from public publication; this register entry and
  published brief cover strictly the live production scope above.
