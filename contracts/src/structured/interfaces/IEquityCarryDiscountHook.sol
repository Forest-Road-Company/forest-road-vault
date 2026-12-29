// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {V4PoolKey} from "../adapters/UniswapV4DexSwapAdapter.sol";

/// @notice Uniswap v4 `ModifyLiquidityParams` struct matching canonical `v4-core`.
struct V4ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

/// @title IEquityCarryDiscountHook
/// @notice Zero-hotkey, `TreasurySafe`-custodied Uniswap v4 Chainlink-24/5 oracle-anchored custom-curve hook
///         for `EquityCarryVault` (`frQQQ` / `frSPY`) instant exits at a governed discount and optional
///         two-way inventory recycling.
/// @dev Integration & compliance notes (`CRV-ECV-HOOK-03`, `CRV-ECV-HOOK-09`, `CRV-ECV-HOOK-10`):
///      - **Compliance boundary (Option B, permissionless v4 pool):** `beforeSwap()` screens `sender` and
///        `tx.origin` against `ComplianceRegistry.isJurisdictionBlocked()` but cannot observe or bind the
///        downstream `PoolManager.take()` recipient; recipient sanctions screening on USDC exits is enforced
///        at `EquityCarryDiscountRouter` (while vault share transfers remain registry-enforced in `vault._update()`).
///      - **Third-party v4 router `sync()` ordering:** Because physical output payouts inside `beforeSwap()`
///        call `poolManager.sync(outputToken)` + `settle()`, external routers MUST invoke
///        `poolManager.sync(inputCurrency)` strictly AFTER `poolManager.swap()` immediately before transfer + `settle()`.
///      - **Pricing-regime & share-deposit hygiene:** Withdraw or redeem higher-cost share inventory before
///        lowering `resaleSpreadBps` below prior acquisition cost, and never deposit par-acquired vault shares
///        while `resaleSpreadBps < 0`.
interface IEquityCarryDiscountHook {
    struct ConstructorParams {
        address initialAdmin;
        address guardian;
        address poolManager;
        address vault;
        int24 poolTickSpacing;
        uint16 sellDiscountBps;
        int16 resaleSpreadBps;
        bool resaleEnabled;
        uint256 dailyUsdcOutflowCap;
        uint256 maxSingleSwapUsdc;
        uint64 maxPrimaryFeedAge;
        uint16 mgmtFeeHaircutBps;
        uint16 vaultPerfFeeBps;
    }

    struct ConfigView {
        uint16 sellDiscountBps;
        int16 resaleSpreadBps;
        bool resaleEnabled;
        bool paused;
        uint64 maxPrimaryFeedAge;
        uint16 mgmtFeeHaircutBps;
        uint16 vaultPerfFeeBps;
        uint256 dailyUsdcOutflowCap;
        uint256 maxSingleSwapUsdc;
        uint256 currentWindowOutflowUsdc;
        uint256 remainingDailyOutflowUsdc;
        uint256 totalUsdcOutflowLifetime;
        uint256 totalUsdcResaleInflowLifetime;
    }

    event PricingParamsUpdated(uint16 sellDiscountBps, int16 resaleSpreadBps, bool resaleEnabled);
    event RiskLimitsUpdated(uint256 dailyUsdcOutflowCap, uint256 maxSingleSwapUsdc, uint64 maxPrimaryFeedAge);
    event VaultFeeHaircutsUpdated(uint16 mgmtFeeHaircutBps, uint16 vaultPerfFeeBps);
    event HookPausedUpdated(bool paused);
    event ResaleEnabledUpdated(bool enabled);
    event LiquidityDeposited(address indexed token, address indexed sender, uint256 amount);
    event LiquidityWithdrawn(address indexed token, address indexed to, uint256 amount);
    event VaultRedeemRequested(uint256 indexed epochId, uint256 shares);
    event VaultRedeemClaimed(uint256 indexed epochId, address indexed receiver, uint256 usdcPaid);
    event DiscountExitExecuted(
        address indexed router, uint256 sharesIn, uint256 usdcOut, uint256 navPerShareWad, uint16 discountBps
    );
    event InventoryResaleExecuted(
        address indexed router, uint256 usdcIn, uint256 sharesOut, uint256 navPerShareWad, int16 spreadBps
    );

    error DiscountHook_ZeroAddress();
    error DiscountHook_NotAContract(address target);
    error DiscountHook_InvalidHookAddress(uint160 actualFlags, uint160 requiredFlags);
    error DiscountHook_InvalidConfig();
    error DiscountHook_InvalidPricing(uint16 sellDiscountBps, int16 resaleSpreadBps);
    error DiscountHook_OnlyPoolManager(address caller);
    error DiscountHook_UnauthorizedPool(bytes32 actualPoolId, bytes32 expectedPoolId);
    error DiscountHook_ExternalLiquidityForbidden();
    error DiscountHook_Paused();
    error DiscountHook_ResaleDisabled();
    error DiscountHook_VaultEmpty();
    error DiscountHook_ZeroNav();
    error DiscountHook_ZeroAmount();
    error DiscountHook_ZeroOutput();
    error DiscountHook_AmountOverflow();
    error DiscountHook_SanctionedAddress(address account);
    error DiscountHook_CowOrderInFlight();
    error DiscountHook_CreditExitUnhealthy();
    error DiscountHook_MorphoLtvUnsafe(uint256 worstLtvBps, uint16 maxAllowedLtvBps);
    error DiscountHook_RedeemEpochUnwinding();
    error DiscountHook_ReservedSurplusPending(uint256 reservedUsdc, uint256 thresholdUsdc);
    error DiscountHook_UnadoptedTargetSurplus(uint256 unadoptedUsdc, uint256 thresholdUsdc);
    error DiscountHook_PrimaryFeedStale(uint256 updatedAt, uint256 currentTimestamp, uint64 maxAge);
    error DiscountHook_PrimaryFeedInvalid();
    error DiscountHook_InsufficientUsdcLiquidity(uint256 required, uint256 available);
    error DiscountHook_InsufficientShareInventory(uint256 required, uint256 available);
    error DiscountHook_ExceedsSingleSwapCap(uint256 amountUsdc, uint256 capUsdc);
    error DiscountHook_ExceedsDailyOutflowCap(uint256 projectedOutflow, uint256 dailyCap);
    error DiscountHook_HookNotKycAllowed();
    error DiscountHook_VaultAllowlistNotReady(address account);
    error DiscountHook_InvalidDestination(address destination);
    error DiscountHook_UnauthorizedUnlock();
    error DiscountHook_UnauthorizedGuardianCaller(address caller);

    function poolKey() external view returns (V4PoolKey memory);
    function config() external view returns (ConfigView memory);
    function availableLiquidity() external view returns (uint256 usdcAvailable, uint256 sharesAvailable);
    function quoteSellShares(uint256 sharesIn)
        external
        view
        returns (uint256 usdcOut, uint256 conservativeNavPerShareWad);
    function quoteBuyShares(uint256 usdcIn)
        external
        view
        returns (uint256 sharesOut, uint256 conservativeNavPerShareWad);

    function depositToken(address token, uint256 amount) external;
    function withdrawToken(address token, address to, uint256 amount) external;
    function requestVaultRedeem(uint256 shares) external returns (uint256 epochId);
    function claimVaultRedeem(uint256 epochId, address receiver) external returns (uint256 usdcPaid);
    function setPricingParams(uint16 sellDiscountBps, int16 resaleSpreadBps, bool resaleEnabled) external;
    function setRiskLimits(uint256 dailyUsdcOutflowCap, uint256 maxSingleSwapUsdc, uint64 maxPrimaryFeedAge) external;
    function setVaultFeeHaircuts(uint16 mgmtFeeHaircutBps, uint16 vaultPerfFeeBps) external;
    function setResaleEnabled(bool enabled) external;
    function pause() external;
    function unpause() external;
}
