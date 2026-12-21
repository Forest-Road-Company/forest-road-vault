# ADR-0049: Forest Road Quarterly Equity-Carry Vault & On-Chain Best-Execution Router

- **Status:** Accepted & Live on Ethereum Mainnet (`frQQQ` `0x2d77...116a` & `frSPY` `0xFa45...465c` deployed 20 December 2026; Option 2 Uniswap v4 `DexUSDfrStakeSUSDfrRoute` & permissionless public deposits live 21 December 2026)
- **Date:** 2026-12-10
- **Author:** Forest Road Vault Engineering
- **Supersedes:** None

## Regulatory Notice (`CLAUDE.md` Directive 6)

Nothing in this ADR or the accompanying smart contracts represents `USDfr`, `sUSDfr`, `QQQx`,
`SPYx`, or shares of `EquityCarryVault` as non-securities. Token characterization, product wrapper
structuring, distributor arrangements, and regional eligibility restrictions are matters for
counsel and definitive legal materials. Yields and net carry figures are variable, indicative, and
not guaranteed.

## Context

Institutional partners (including Kraken and Sentora-curated liquidity desks) expressed strong
interest in a quarterly-liquidity structured product that pairs Forest Road senior real-world
credit (`sUSDfr`) with tokenized U.S. equity exposure (`QQQx` Nasdaq-100 / `SPYx` S&P 500) or
curated ERC-4626 yield sleeves:

1. Accept canonical `USDC` into a **Forest Road-owned** wrapper on Ethereum Mainnet (avoiding
   single-distributor lock-in and allowing Kraken Institutional/Pro, optional Ink/Veda feeder
   vaults, custodians, and `forestroadvault.com` to allocate into one canonical vault).
2. Acquire `sUSDfr` using the **best available on-chain route at all times** (Primary 1:1
   `MintRedeemController` + `sUSDfr.deposit` vs. secondary DEX liquidity on Uniswap v4 / Curve, or
   a provably-better split across both).
3. Post `sUSDfr` as collateral on Ethereum Morpho Blue (`0xf25b12a81e96dfcc882038cd53ec32a6d74ac46186c867ade041d1cf34e2e897`,
   `86% LLTV`, priced via immutable `SUSDfrExitValueOracle` `0xa60a8c2824A2696D9D3ff05870cfa3c01BF9C4Eb`)
   and borrow `USDC` within a hard immutable LTV ceiling (`<= 75%` open LTV).
4. Deploy borrowed `USDC` into the vault's target asset (`QQQx` `0xa753A7395cAe905Cd615Da0B82A53E0560f250af`,
   `SPYx` `0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48`, or a Sentora ERC-4626 vault) using the
   **best available on-chain route at all times** (comparing Atomic EIP-712/EIP-1271 OTC DvP with
   Kraken Institutional OTC / Backed APs, Secondary DEX adapters, and ERC-4626 vaults, or a
   provably-better split).
5. Align redemptions to **quarterly liquidity windows** (minimum `25-day` notice period, `60-day`
   production default aligned with Forest Road's live `RedemptionQueue` `21-day` cooldown and
   `1.67%/day` daily settlement-liquidity cap, with partial redemptions able to finalize as soon as
   idle USDC covers the payout even while an unrelated queue tail settles for remaining holders),
   enabling deadlock-free staged deleveraging under severe equity drawdowns (`-40%` to `-50%`).
   Operational sizing note: for full 100% single-quarter exits relying exclusively on the canonical
   `RedemptionQueue` without secondary `sUSDfr` DEX liquidity, vault `tvlCapUsdc` should be sized
   against live reserve settlement liquidity (`noticeDays >= 21 + ceil(vaultSUSDfrShareOfLiquidity / 0.0167) + 4`).

Live on-chain liquidity measurements taken 10 December 2026 confirmed that Ethereum secondary AMM
pools for `QQQx` (`$755`) and `SPYx` (`$2,280`) are negligible, while even Solana's top Raydium
pools hold under `$1.0M` of USDC quote depth (`$2.56M` total `QQQx`, `$2.89M` total `SPYx`), and
the live Ethereum Morpho `sUSDfr/USDC` market held `$50k` supplied / `~$7.8k` immediately
borrowable prior to dedicated institutional lender seeding. Institutional quarterly scaling
(`$10M-$50M+`) therefore requires atomic OTC DvP / primary creation alongside secondary DEX routing
whenever AMM pools deepen and dedicated Morpho Blue USDC lender depth before lifting `tvlCapUsdc`.

## Decision

We implement a modular, Forest Road-owned contract suite under `contracts/src/structured/` with
**zero modifications to core Ethereum V2 protocol contracts**:

1. **`BestExecutionRouter.sol`:** Governance-bounded ERC-7201 route registry (`MAX_ROUTES = 8` per
   leg, with in-place replacement of deactivated slots via `replaceSUSDfrRoute` / `replaceTargetRoute`,
   `GUARDIAN_ROLE` immediate emergency route deactivation without timelock delay, and
   `DEFAULT_ADMIN_ROLE` `rescueStrayToken`) serving both `USDC <-> sUSDfr` and `USDC <-> TargetAsset`:
   - Queries active routes on-chain via gas- and return-size-bounded assembly `staticcall`
     (`QUOTE_GAS_CAP = 2,500,000`, `64`-byte copy ceiling, strict canonical bool `word1 == 1`), so a
     reverting, gas-exhausting, oversized-return, or malformed route is skipped cleanly rather than
     blocking execution, and selects the highest-output route among all routes that quote with the
     supplied `routeDataList` (anchored by data-less on-chain routes such as `PrimarySUSDfrMintRoute`
     and `ERC4626TargetRoute`, and bounded on every trade by both the hard on-chain oracle collar and
     explicit caller `minOut` minimums).
   - Enforces exact recipient balance deltas, caller + oracle-collar minimums (`Math.max(oracleMin, callerMinOut)`),
     a hard anti-lying-quote drift guard (`<= 100 bps`), exact input consumption, and zero lingering
     token approvals.
   - Supports provably-optimal multi-route splits (`executeSplit*`), enforcing per-leg oracle
     minimums, per-leg quote-drift collars, explicit benchmark evaluation (`Router_BenchmarkDataRequired`
     if no single route quotes when `benchmarkRouteDataList` is omitted), quote-time optimality
     (`sum(legQuotes) >= bestSingleQuote`), and a symmetric realized-output drift collar
     (`totalActualOut >= bestSingleQuote * (BPS - maxQuoteDriftBps) / BPS`).
   - Supports direct `owner = vault` execution for `TargetRouteKind.ERC4626Vault` sells so
     permissioned / non-transferable ERC-4626 vaults execute cleanly without intermediate custody.
2. **Stateless / Scoped Route Adapters (`contracts/src/structured/routes/`):**
   - `PrimarySUSDfrMintRoute.sol`: 1:1 `USDC -> MintRedeemController.mint -> sUSDfr.deposit`
     strictly restricted to `authorizedCaller == BestExecutionRouter` (preserving ADR-0011 primary
     mint KYC isolation), with live pause, custody-shortfall, `maxDeposit`, backing, and past-due
     gating.
   - `DexSpotSwapRoute.sol` (`DexSUSDfrSwapRoute` & `DexTargetSwapRoute`): pluggable DEX
     adapters (Uniswap V3/V4, Curve StableSwap-NG, etc.), restricted to
     `authorizedCaller == BestExecutionRouter`.
   - `AtomicDvPRoute.sol`: EIP-712 / EIP-1271 signed RFQ atomic Delivery-versus-Payment with
     ERC-7201 state, restricted to `authorizedCaller == BestExecutionRouter`, governance-rotatable
     `setOracle`, maker-callable `cancelNonce(uint256)` for individual quote cancellation without
     revoking allowances, governance-whitelisted institutional makers (Kraken Institutional OTC,
     Backed APs, market makers), bounded pro-rata range fills (`[minAmountIn, maxAmountIn]`),
     single-use nonce replay protection, expiry, live maker balance/allowance checks, and live
     Chainlink/Pyth ETF price collar enforcement (`<= 200 bps`).
   - `ERC4626TargetRoute.sol`: direct adapter for Sentora Ethereum MetaMorpho / ERC-4626 vaults,
     restricted to `authorizedCaller == BestExecutionRouter`, enforcing `recipient == vault` and
     redeeming directly with `owner = vault`.
3. **`EquityCarryOracle.sol`:** Governance-managed (`AccessControlDefaultAdminRules`, ERC-7201
   storage) fail-closed dual-NAV oracle reading `SUSDfrExitValueOracle.price()` (exact `1e36`
   scaling), live Morpho Blue accrued debt via `AdaptiveCurveIRM` (rounded UP), complete
   credit-exit health (`USDfr`, `sUSDfr`, `RedemptionQueue`, `MintRedeemController`, and
   `ReserveManager` pauses, `idleCustodyShortfall`, `reserveLossExitsLocked`, and Stage 2
   `unresolvedPastDueExposure`), and target pricing via either `AggregatorFeed` (`QQQx`/`SPYx`,
   default `100 hours` weekend-safe max staleness, mandatory dual-source mainnet deployment in
   `DeployEquityCarryVault.s.sol`, admin-updatable `setFeedConfig` with automatic secondary
   failover and cross-check when both feeds are fresh, plus `emergencyTargetToUsdcMin` bounded floor
   up to `14 days` for emergency weekend deleveraging) or `ERC4626Share` (`convertToAssets` valuation
   with conservative `previewRedeem` clamping).
4. **`EquityCarryVault.sol` + `EquityCarryVaultLogic.sol` + `EquityCarryVaultRedeemLib.sol` + `EquityCarryVaultMath.sol`:**
   - ERC-7540-inspired asynchronous deposit and quarterly redemption vault (`COMPLIANCE_ROLE`,
     `OPERATOR_ROLE`, `GUARDIAN_ROLE`, `DEFAULT_ADMIN_ROLE`) with complete ABI event/error exposure
     (`IEquityCarryVaultEventsErrors`), honest `pendingDepositRequest` / `pendingRedeemRequest`
     views returning `0` once settled/finalized, compliance-gated ERC-20 shares (enforcing live
     `ComplianceRegistry.isJurisdictionBlocked`, depositor allowlisting with fee-recipient exemption
     restricted strictly to protocol fee mints `from == address(0)`, `1e18` peer-to-peer transfer
     dust guard, prohibition on self-transfers to `address(this)`, non-trapping offboarded exit
     paths via `claimDeposit` / `requestRedeemUnclaimed`, and OFAC freeze semantics on deposits of
     later-sanctioned accounts).
   - 2-day timelocked full oracle replacement (`proposeOracle`, `executeOracle`,
     `cancelOracleProposal`) with constructor and rotation binding checks (`_validateOracleBindings`),
     alongside donation-resistant tracked-asset NAV accounting (`Math.min(tracked, actual)` across
     Morpho collateral, idle `sUSDfr`, idle `USDfr`, and `targetAsset`, with downward-only
     `OPERATOR_ROLE` `syncTrackedBalances` callable in both `Open` and `Unwinding` epochs,
     `DEFAULT_ADMIN_ROLE` `adoptTargetRebase` for exact equity corporate-action splits, and
     `DEFAULT_ADMIN_ROLE` `sweepUntrackedDonation`), closing direct token and permissionless
     `morpho.supplyCollateral(onBehalf=vault)` donation griefing and borrow-inflation vectors.
   - **Vault-Native Just-In-Time (JIT) TWAP Execution:** Both buy and sell legs natively support
     multi-tranche TWAP execution across US equity market hours with zero external escrow custody
     or idle borrow drag (`deployTargetTranche` draws Morpho Blue borrow headroom just-in-time
     strictly against tracked `sUSDfr` collateral up to `targetLtvBps`, clamping single-route
     borrows (both `type(uint256).max` and finite caps) to live Morpho available USDC, and routes
     each slice via `BestExecutionRouter` with caller `minTargetOut`; `unwindTargetForEpoch`
     unwinds in N timed slices with caller `minUsdcOut` and repays Morpho debt per slice).
   - Unified virtual-offset share & HWM fee math (`VIRTUAL_SHARES = 1e12`, `VIRTUAL_ASSETS_USDC = 1`),
     governance-only standalone `crystallizeFees()` (`DEFAULT_ADMIN_ROLE`, preventing permissionless
     spot-peak performance-fee harvesting while automatic epoch crystallization runs on settlements,
     unwinds, finalizations, and fee updates), `setFeeRecipients(..., crystallizeBeforeRotation)`
     (settling accrued fees to outgoing recipients on planned rotations and permitting non-crystallizing
     emergency rotation during key compromise or oracle outage, while always rejecting `address(this)`), settlement-time `minFirstDepositUsdc` enforcement, zero-supply pre-entry
     residual USDC sweep and HWM baseline reset, and zero trapped multi-user deposit rounding dust.
   - Strict escrow segregation for pending deposits (`pendingDepositEscrowUsdc`) and finalized
     redemptions (`claimableRedemptionEscrowUsdc`), on-chain backing/slippage floor on
     `redeemIdleUsdfr` and `claimQueuedSUSDfrRedemption`, decoupled `RedemptionQueue` claims, and
     partial-exit finalization with open queue tails.
   - Hardcoded immutable ceilings (`HARD_MAX_OPEN_LTV_BPS = 7500`, `HARD_MAX_DELEVERAGE_LTV_BPS = 8100`,
     `HARD_MAX_MGMT_FEE_BPS = 200`, `HARD_MAX_PERF_FEE_BPS = 2000`, `HARD_MAX_SLIPPAGE_BPS = 200`,
     `MIN_NOTICE_PERIOD = 25 days`), strict `targetLtvBps < maxOpenLtvBps`, indebted
     `withdrawMorphoCollateral` capped strictly at `maxOpenLtvBps` (`<= 75%`, preserving an `>= 11`
     point buffer below Morpho's `86%` LLTV during queue settlement), and post-borrow IRM rate
     verification. Note: pooled entry/exit slippage within `maxSlippageBps` is shared pro rata across
     batch holders (bounded by caller `minOut` and oracle collars).
   - Enforces both `ComplianceRegistry.isProtocolExempt(address(this))` and
     `ComplianceRegistry.isAllowed(address(this))` before deposit admission or settlement, and
     requires `oracle.isCreditExitHealthy()` before deposit settlement.
   - Supports continuous LTV and borrow-rate-inversion rebalancing (`rebalanceLtv` with explicit
     `minUsdcOut` and weekend emergency deleverage fallback, and `repayMorphoFromIdle`, callable
     by `OPERATOR_ROLE` or `GUARDIAN_ROLE` even while deposits are paused OR while
     `SUSDfrExitValueOracle` is reverting during an open custody incident; note that starting or
     finalizing a redemption epoch and withdrawing indebted collateral still require a live credit
     exit oracle, while debt-free collateral withdrawal remains live during incidents).

## Operational & Governance Requirements

1. KYC-allowlist each deployed `EquityCarryVault` and `PrimarySUSDfrMintRoute` in
   `ComplianceRegistry`.
2. Execute a timelocked `FRGovernor` proposal calling
   `ComplianceRegistry.setProtocolExempt(equityCarryVault, true)` before opening deposits.
3. Keep all new contracts independent of core Ethereum V2 proxies and run a full independent
   adversarial security audit prior to any mainnet deployment or third-party capital intake.
