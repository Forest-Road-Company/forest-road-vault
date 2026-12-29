// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IComplianceRegistry} from "../../interfaces/IComplianceRegistry.sol";
import {IAggregatorV3} from "../interfaces/IBestExecutionRoute.sol";
import {V4PoolKey, V4SwapParams} from "../adapters/UniswapV4DexSwapAdapter.sol";
import {ICowOrderEscrow} from "../interfaces/ICowOrderEscrow.sol";
import {IEquityCarryOracle} from "../interfaces/IEquityCarryOracle.sol";
import {IEquityCarryDiscountHook, V4ModifyLiquidityParams} from "../interfaces/IEquityCarryDiscountHook.sol";

interface IV4PoolManagerHookTarget {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(V4PoolKey memory key, V4SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
    function mint(address to, uint256 id, uint256 amount) external;
    function burn(address from, uint256 id, uint256 amount) external;
    function balanceOf(address owner, uint256 id) external view returns (uint256);
}

interface IEquityCarryOracleExtended is IEquityCarryOracle {
    function targetPriceMode() external view returns (TargetPriceMode);
    function primaryFeed() external view returns (IAggregatorV3);
    function primaryFeedScale() external view returns (uint256);
}

interface IEquityCarryVaultMinimal {
    struct RedeemEpochView {
        uint64 epochEndsAt;
        uint64 noticeCutoffAt;
        uint256 totalShares;
        uint256 targetUsdcLocked;
        uint256 totalUsdcPayout;
        uint256 remainingShares;
        uint256 remainingUsdcPayout;
        uint64 finalizedAt;
        uint8 status;
    }

    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function usdc() external view returns (IERC20);
    function oracle() external view returns (IEquityCarryOracleExtended);
    function compliance() external view returns (IComplianceRegistry);
    function cowOrderEscrow() external view returns (address);
    function depositsPaused() external view returns (bool);
    function allowlistEnabled() external view returns (bool);
    function isDepositorAllowed(address account) external view returns (bool);
    function highWaterMarkWad() external view returns (uint256);
    function reservedTargetSurplus() external view returns (uint256);
    function navPerShareWad() external view returns (uint256);
    function activeGrossAndDebtUsdc() external view returns (uint256 grossUsdc, uint256 debtUsdc);
    function trackedPositions()
        external
        view
        returns (uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance);
    function riskConfig()
        external
        view
        returns (
            uint16 targetLtvBps,
            uint16 maxOpenLtvBps,
            uint16 rebalanceTriggerLtvBps,
            uint16 emergencyDeleverageLtvBps,
            uint16 minBufferBps,
            uint16 maxSlippageBps,
            uint16 maxOpenBorrowRateBps
        );
    function currentRedeemEpoch() external view returns (uint256);
    function redeemEpoch(uint256 epochId) external view returns (RedeemEpochView memory);
    function requestRedeem(uint256 shares) external returns (uint256 epochId);
    function claimRedeem(uint256 epochId, address receiver) external returns (uint256 usdcPaid);
}

/// @title EquityCarryDiscountHook
/// @notice Zero-hotkey, `TreasurySafe`-custodied Uniswap v4 oracle-anchored custom-curve hook for
///         `EquityCarryVault` (`frQQQ` / `frSPY`).
/// @dev Hardened security & custody invariants:
///      - **Zero assets in hotkeys:** All USDC and repurchased vault shares stay strictly inside
///        this contract (ERC-20 balances + `PoolManager` ERC-6909 claims). Only `DEFAULT_ADMIN_ROLE`
///        (`TreasurySafe`) may withdraw tokens or submit shares to `vault.requestRedeem()`.
///        `GUARDIAN_ROLE` (`OperationsSafe`) may only `pause()` or disable `resaleEnabled`.
///      - **Custom-curve NoOp settlement (`BEFORE_SWAP_RETURNS_DELTA_FLAG`, `CRV-ECV-HOOK-09`):** Absorbs 100% of
///        exact-in and exact-out swaps against Hook inventory using ERC-6909 `mint()` on input
///        and `burn()` / physical `settle()` on output. Because physical payouts invoke `poolManager.sync(output)`
///        and `settle()` inside `beforeSwap()`, third-party v4 routers MUST invoke `poolManager.sync(input)`
///        strictly AFTER `poolManager.swap()` immediately before transferring and settling input.
///      - **Permissionless v4 pool compliance boundary (Option B, `CRV-ECV-HOOK-03`):** `beforeSwap()` remains
///        permissionless on canonical Uniswap v4 `PoolManager` (supporting `V4Quoter` and v4 aggregators) and
///        screens `sender` and `tx.origin` against `ComplianceRegistry.isJurisdictionBlocked()`, but cannot
///        observe or bind the downstream `PoolManager.take()` recipient. Recipient sanctions screening on USDC
///        exits is therefore enforced strictly at `EquityCarryDiscountRouter` (not at the pool level), while
///        `frQQQ`/`frSPY` share transfers remain registry-enforced on-chain in `EquityCarryVault._update()`.
///      - **Vault allowlist prerequisite (`CRV-ECV-HOOK-06`):** Before toggling `vault.setAllowlistEnabled(true)`,
///        `COMPLIANCE_ROLE` MUST admit BOTH canonical `PoolManager` and this Hook to vault-local
///        `depositorAllowed` (distinct from `ComplianceRegistry.isAllowed()`). While enabled, exits and
///        physical-share resales fail closed with `DiscountHook_VaultAllowlistNotReady(poolManager)` if
///        `PoolManager` is not admitted, claim-unwrapping `requestVaultRedeem` fails closed with
///        `DiscountHook_VaultAllowlistNotReady(this)` if this Hook is not admitted, and share withdrawals
///        remain enforced on-chain by `EquityCarryVault._update()`.
///      - **Fresh 24/5 Chainlink primary-feed valuation (`R2-M1`, `R2-L1`):** Reads the vault oracle's free
///        on-chain 24/5 Chainlink `primaryFeed` directly (`<= maxPrimaryFeedAge`, default 25h for Ethereum L1
///        24h weekday push heartbeats + 1h OCR buffer, capped at 26h; fails closed once weekend inactivity exceeds
///        `maxPrimaryFeedAge`, while `GUARDIAN_ROLE` `pause()` covers Friday-close / 1-day US holiday closures).
///        Hook and Router carry zero direct Pyth dependency, while `vault.navPerShareWad()` / `activeGrossAndDebtUsdc()`
///        continue to cross-check `EquityCarryOracle.targetPriceWad()` conservatively (`min` on exits, `max` on
///        resales), including any live `secondaryFeed` divergence check configured on `EquityCarryOracle`.
///      - **Vault safety circuit breakers (`H-2`, `H-3`, `H-4`, `H-5`, `M-5`, `R2-M2`, `R2-L2`):**
///        - Blocks swaps if Morpho LTV (`max(live, tracked)`) reaches `emergencyDeleverageLtvBps`.
///        - Blocks swaps when a CoW order/cleanup is in flight, `reservedTargetSurplus` exceeds
///          `max($1, 10 bps)` of NAV, `redeemEpoch.status != Open`, or `activeNav == 0`.
///        - Blocks resales if an unadopted positive stock split (`liveTarget > trackedTarget`) exceeds
///          `max($100, 50 bps)` of NAV; uses `effTarget = min(liveTarget, trackedTarget)` for Chainlink-priced NAV.
///        - Applies an explicit governed uncrystallized management-fee haircut (`mgmtFeeHaircutBps`,
///          direct bps up to 200 bps, avoiding any hardcoded accrual-period assumption) plus performance-fee
///          haircut above `highWaterMarkWad()` on user exits so exiting LPs cannot offload accrued fee
///          liability onto `TreasurySafe`. Pair `vault.setFeeParams()` with `setVaultFeeHaircuts()` in
///          atomic `TreasurySafe` batches.
///      - **Constant-rate 24h leaky-bucket outflow cap (`M-2`, `CRV-ECV-HOOK-05`):** Decays continuously at
///        `dailyCap / 24h` without a 24h cliff even when governance lowers `dailyUsdcOutflowCap` below preserved
///        `windowOutflowUsdc`, preventing boundary bursts, debt erasure, and dust-reset starvation.
///      - **Storage layout (`R2-I3`):** Non-upgradeable standalone contract; all custom Hook state lives
///        in an ERC-7201 namespace while inherited OpenZeppelin `AccessControlDefaultAdminRules` and
///        `ReentrancyGuard` occupy conventional slots.
contract EquityCarryDiscountHook is AccessControlDefaultAdminRules, ReentrancyGuard, IEquityCarryDiscountHook {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant USDC_TO_WAD = 1e12;
    uint256 internal constant VIRTUAL_SHARES = 1e12;
    uint256 internal constant VIRTUAL_ASSETS_USDC = 1;
    uint256 internal constant OUTFLOW_WINDOW = 1 days;
    uint8 internal constant REDEEM_STATUS_OPEN = 0;

    uint16 public constant MIN_SELL_DISCOUNT_BPS = 100; // 1.00%
    uint16 public constant MAX_SELL_DISCOUNT_BPS = 2_000; // 20.00%
    int16 public constant MIN_RESALE_SPREAD_BPS = -300; // 0.970x NAV
    int16 public constant MAX_RESALE_SPREAD_BPS = 500; // 1.050x NAV
    uint16 public constant MIN_ROUNDTRIP_SPREAD_BPS = 100; // >= 1.00% gap between exit and resale

    uint64 public constant MIN_PRIMARY_FEED_AGE = 60;
    uint64 public constant MAX_PRIMARY_FEED_AGE_CEILING = 26 hours; // 24h L1 heartbeat + 2h OCR buffer (< 48h weekend)
    uint16 public constant MAX_MGMT_FEE_HAIRCUT_BPS = 200; // matches EquityCarryVaultMath.HARD_MAX_MGMT_FEE_BPS
    uint16 public constant MAX_VAULT_PERF_FEE_BPS = 2_000; // matches EquityCarryVaultMath.HARD_MAX_PERF_FEE_BPS

    // Canonical Uniswap v4 hook permission bits (lower 14 bits of hook address):
    // BEFORE_INITIALIZE (0x2000) | BEFORE_ADD_LIQUIDITY (0x0800) |
    // BEFORE_SWAP (0x0080) | BEFORE_SWAP_RETURNS_DELTA (0x0008) = 0x2888
    uint160 public constant ALL_HOOK_MASK = 0x3FFF;
    uint160 public constant REQUIRED_HOOK_FLAGS = 0x2888;

    uint8 internal constant UNLOCK_ACTION_UNWRAP_CLAIMS = 1;

    IV4PoolManagerHookTarget public immutable poolManager;
    IEquityCarryVaultMinimal public immutable vault;
    IERC20 public immutable usdc;
    IERC20 public immutable targetAsset;
    uint8 public immutable targetDecimals;
    uint256 public immutable targetUnit;

    address public immutable currency0;
    address public immutable currency1;
    bool public immutable usdcIsCurrency0;
    int24 public immutable poolTickSpacing;
    uint160 public immutable expectedInitSqrtPriceX96;
    bytes32 public immutable authorizedPoolId;

    /// @custom:storage-location erc7201:forestroad.storage.EquityCarryDiscountHook
    struct Layout {
        uint16 sellDiscountBps;
        int16 resaleSpreadBps;
        bool resaleEnabled;
        bool paused;
        uint8 pendingUnlockAction;
        uint64 maxPrimaryFeedAge;
        uint16 mgmtFeeHaircutBps;
        uint16 vaultPerfFeeBps;
        uint64 lastOutflowAt;
        uint256 dailyUsdcOutflowCap;
        uint256 maxSingleSwapUsdc;
        uint256 windowOutflowUsdc;
        uint256 totalUsdcOutflowLifetime;
        uint256 totalUsdcResaleInflowLifetime;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.EquityCarryDiscountHook")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant DISCOUNT_HOOK_STORAGE_LOCATION =
        0x6c8eeb416d2a5046e8ca5185acbd9db23b0a65c3cd69ee9bbf4494cb5f685f00;

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := DISCOUNT_HOOK_STORAGE_LOCATION
        }
    }

    modifier onlyPoolManager() {
        _checkPoolManager();
        _;
    }

    modifier onlyAdmin() {
        _requireAdmin();
        _;
    }

    function _checkPoolManager() internal view {
        if (msg.sender != address(poolManager)) revert DiscountHook_OnlyPoolManager(msg.sender);
    }

    function _requireAdmin() internal view {
        _checkRole(DEFAULT_ADMIN_ROLE);
    }

    function _checkPool(V4PoolKey calldata key) internal view {
        bytes32 pid = keccak256(abi.encode(key));
        if (pid != authorizedPoolId) revert DiscountHook_UnauthorizedPool(pid, authorizedPoolId);
    }

    function _requireGuardianOrAdmin() internal view {
        if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
            revert DiscountHook_UnauthorizedGuardianCaller(msg.sender);
        }
    }

    function _requireNotBlocked(IComplianceRegistry reg, address account) internal view {
        if (reg.isJurisdictionBlocked(account)) revert DiscountHook_SanctionedAddress(account);
    }

    /// @notice Deploys the hook and validates immutable bindings, hook permission bits, and initial parameters.
    /// @param p Constructor parameters (`initialAdmin = TreasurySafe`, `guardian = OperationsSafe`).
    constructor(ConstructorParams memory p) AccessControlDefaultAdminRules(2 days, p.initialAdmin) {
        if (
            p.initialAdmin == address(0) || p.guardian == address(0) || p.poolManager == address(0)
                || p.vault == address(0)
        ) {
            revert DiscountHook_ZeroAddress();
        }
        if (p.poolManager.code.length == 0) revert DiscountHook_NotAContract(p.poolManager);
        if (p.vault.code.length == 0) revert DiscountHook_NotAContract(p.vault);
        if (p.poolTickSpacing <= 0) revert DiscountHook_InvalidConfig();

        uint160 actualFlags = uint160(address(this)) & ALL_HOOK_MASK;
        if (actualFlags != REQUIRED_HOOK_FLAGS) {
            revert DiscountHook_InvalidHookAddress(actualFlags, REQUIRED_HOOK_FLAGS);
        }

        _validatePricing(p.sellDiscountBps, p.resaleSpreadBps);
        _validateRiskLimits(p.dailyUsdcOutflowCap, p.maxSingleSwapUsdc, p.maxPrimaryFeedAge);
        _validateVaultFeeHaircuts(p.mgmtFeeHaircutBps, p.vaultPerfFeeBps);

        IEquityCarryVaultMinimal vault_ = IEquityCarryVaultMinimal(p.vault);
        IERC20 usdc_ = vault_.usdc();
        if (address(usdc_) == address(0) || address(usdc_).code.length == 0) revert DiscountHook_InvalidConfig();
        if (IERC20Metadata(address(usdc_)).decimals() != 6) revert DiscountHook_InvalidConfig();
        if (IERC20Metadata(p.vault).decimals() != 18) revert DiscountHook_InvalidConfig();

        IEquityCarryOracleExtended oracle_ = vault_.oracle();
        if (oracle_.targetPriceMode() != IEquityCarryOracle.TargetPriceMode.AggregatorFeed) {
            revert DiscountHook_InvalidConfig();
        }
        address targetAsset_ = oracle_.targetAsset();
        if (targetAsset_ == address(0) || targetAsset_.code.length == 0) revert DiscountHook_InvalidConfig();
        uint8 targetDec_ = IERC20Metadata(targetAsset_).decimals();
        if (targetDec_ < 6 || targetDec_ > 18) revert DiscountHook_InvalidConfig();

        poolManager = IV4PoolManagerHookTarget(p.poolManager);
        vault = vault_;
        usdc = usdc_;
        targetAsset = IERC20(targetAsset_);
        targetDecimals = targetDec_;
        targetUnit = 10 ** uint256(targetDec_);

        bool usdcFirst = address(usdc_) < p.vault;
        usdcIsCurrency0 = usdcFirst;
        currency0 = usdcFirst ? address(usdc_) : p.vault;
        currency1 = usdcFirst ? p.vault : address(usdc_);
        poolTickSpacing = p.poolTickSpacing;
        // Anchor pool initialization at 1:1 human parity (`10^12` raw 18-dec/6-dec ratio => sqrt = 10^6),
        // preventing permissionless `initialize` front-running at extreme MIN/MAX sqrtPrice bounds.
        expectedInitSqrtPriceX96 =
            usdcFirst ? uint160(1_000_000 * (uint256(1) << 96)) : uint160((uint256(1) << 96) / 1_000_000);
        authorizedPoolId = keccak256(
            abi.encode(
                V4PoolKey({
                    currency0: currency0,
                    currency1: currency1,
                    fee: 0,
                    tickSpacing: p.poolTickSpacing,
                    hooks: address(this)
                })
            )
        );

        _grantRole(GUARDIAN_ROLE, p.guardian);

        Layout storage l = _s();
        l.sellDiscountBps = p.sellDiscountBps;
        l.resaleSpreadBps = p.resaleSpreadBps;
        l.resaleEnabled = p.resaleEnabled;
        l.paused = false;
        l.maxPrimaryFeedAge = p.maxPrimaryFeedAge;
        l.mgmtFeeHaircutBps = p.mgmtFeeHaircutBps;
        l.vaultPerfFeeBps = p.vaultPerfFeeBps;
        l.dailyUsdcOutflowCap = p.dailyUsdcOutflowCap;
        l.maxSingleSwapUsdc = p.maxSingleSwapUsdc;
        l.lastOutflowAt = uint64(block.timestamp);
    }

    // ── View Surface ─────────────────────────────────────────────────────

    /// @notice Returns the sole canonical Uniswap v4 `PoolKey` authorized for this hook.
    function poolKey() public view override returns (V4PoolKey memory) {
        return V4PoolKey({
            currency0: currency0,
            currency1: currency1,
            fee: 0,
            tickSpacing: poolTickSpacing,
            hooks: address(this)
        });
    }

    /// @notice Returns live configuration, rolling 24h outflow state, and lifetime telemetry.
    function config() external view override returns (ConfigView memory c) {
        Layout storage l = _s();
        uint256 currentOutflow = _currentWindowOutflow(l);
        uint256 remaining = l.dailyUsdcOutflowCap > currentOutflow ? l.dailyUsdcOutflowCap - currentOutflow : 0;
        c = ConfigView({
            sellDiscountBps: l.sellDiscountBps,
            resaleSpreadBps: l.resaleSpreadBps,
            resaleEnabled: l.resaleEnabled,
            paused: l.paused,
            maxPrimaryFeedAge: l.maxPrimaryFeedAge,
            mgmtFeeHaircutBps: l.mgmtFeeHaircutBps,
            vaultPerfFeeBps: l.vaultPerfFeeBps,
            dailyUsdcOutflowCap: l.dailyUsdcOutflowCap,
            maxSingleSwapUsdc: l.maxSingleSwapUsdc,
            currentWindowOutflowUsdc: currentOutflow,
            remainingDailyOutflowUsdc: remaining,
            totalUsdcOutflowLifetime: l.totalUsdcOutflowLifetime,
            totalUsdcResaleInflowLifetime: l.totalUsdcResaleInflowLifetime
        });
    }

    /// @notice Returns total USDC and vault share inventory held across ERC-20 balances and `PoolManager` ERC-6909 claims.
    function availableLiquidity() public view override returns (uint256 usdcAvailable, uint256 sharesAvailable) {
        usdcAvailable = _tokenAvailable(address(usdc));
        sharesAvailable = _tokenAvailable(address(vault));
    }

    /// @notice Quotes executable USDC paid for selling `sharesIn` of vault shares, enforcing all live circuit breakers,
    ///         single-swap/daily caps, `int128` bounds, and available USDC liquidity (`L-3`).
    /// @param sharesIn 18-decimal vault shares to sell.
    /// @return usdcOut 6-decimal USDC output rounded down.
    /// @return conservativeNavPerShareWad Conservative 18-decimal fee-haircutted NAV per share.
    function quoteSellShares(uint256 sharesIn)
        external
        view
        override
        returns (uint256 usdcOut, uint256 conservativeNavPerShareWad)
    {
        return _quote(true, sharesIn);
    }

    /// @notice Quotes executable vault shares received for buying with `usdcIn`, enforcing all live circuit breakers,
    ///         `int128` bounds, and available share inventory (`L-3`).
    /// @param usdcIn 6-decimal USDC input.
    /// @return sharesOut 18-decimal vault shares output rounded down.
    /// @return conservativeNavPerShareWad Conservative 18-decimal NAV per share (`max(vaultNav, primaryNav)`).
    function quoteBuyShares(uint256 usdcIn)
        external
        view
        override
        returns (uint256 sharesOut, uint256 conservativeNavPerShareWad)
    {
        return _quote(false, usdcIn);
    }

    function _quote(bool isUserSell, uint256 amountIn)
        internal
        view
        returns (uint256 amountOut, uint256 conservativeNavPerShareWad)
    {
        if (amountIn == 0) revert DiscountHook_ZeroAmount();
        if (amountIn > uint256(uint128(type(int128).max))) revert DiscountHook_AmountOverflow();
        Layout storage l = _s();
        if (l.paused) revert DiscountHook_Paused();
        if (!isUserSell && (!l.resaleEnabled || vault.depositsPaused())) revert DiscountHook_ResaleDisabled();
        conservativeNavPerShareWad = _validatedConservativeNavPerShare(l, isUserSell);
        if (isUserSell) {
            (, amountOut,) = _previewExit(l, true, amountIn, conservativeNavPerShareWad);
        } else {
            (, amountOut) = _previewResale(l, true, amountIn, conservativeNavPerShareWad);
        }
    }

    // ── Uniswap v4 Hook Callbacks ────────────────────────────────────────

    /// @notice Restricts pool initialization strictly to the single immutable authorized `PoolKey` and
    ///         interior 1:1 parity `sqrtPriceX96` (preventing extreme-bound `PriceLimitAlreadyExceeded` DoS).
    function beforeInitialize(address, V4PoolKey calldata key, uint160 sqrtPriceX96)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        _checkPool(key);
        if (sqrtPriceX96 != expectedInitSqrtPriceX96) revert DiscountHook_InvalidConfig();
        return this.beforeInitialize.selector;
    }

    /// @notice Forbids external passive LP ticks so every swap executes strictly on the oracle-anchored curve.
    function beforeAddLiquidity(address, V4PoolKey calldata, V4ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        revert DiscountHook_ExternalLiquidityForbidden();
    }

    /// @notice Executes oracle-anchored custom-curve pricing and NoOp settlement inside `PoolManager.swap()`.
    /// @dev Supports both exact-input (`amountSpecified < 0`) and exact-output (`amountSpecified > 0`) swaps in
    ///      both directions (exit `shares -> USDC` and optional resale `USDC -> shares`), settling inputs as
    ///      `PoolManager` ERC-6909 claims (`mint`) and outputs via claim burn + physical ERC-20 `settle`.
    ///      Compliance boundary (Option B, `CRV-ECV-HOOK-03`): screens `sender` and `tx.origin` only; USDC-exit
    ///      recipient screening is enforced by `EquityCarryDiscountRouter`, not at the pool level.
    ///      Integrator requirement (`CRV-ECV-HOOK-09`): callers MUST call `poolManager.sync(inputCurrency)`
    ///      strictly AFTER `poolManager.swap()` immediately before transferring and settling input.
    function beforeSwap(address sender, V4PoolKey calldata key, V4SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        nonReentrant
        returns (bytes4 selector, int256 beforeSwapDelta, uint24 lpFeeOverride)
    {
        _checkPool(key);
        beforeSwapDelta = _beforeSwapCore(sender, params.zeroForOne, params.amountSpecified);
        return (this.beforeSwap.selector, beforeSwapDelta, 0);
    }

    function _beforeSwapCore(address sender, bool zeroForOne, int256 amountSpecified)
        internal
        returns (int256 beforeSwapDelta)
    {
        Layout storage l = _s();
        if (l.paused) revert DiscountHook_Paused();
        if (amountSpecified == 0) revert DiscountHook_ZeroAmount();
        if (amountSpecified == type(int256).min) revert DiscountHook_AmountOverflow();

        bool isExactIn = amountSpecified < 0;
        uint256 absSpecified = isExactIn ? uint256(-amountSpecified) : uint256(amountSpecified);
        if (absSpecified > uint256(uint128(type(int128).max))) revert DiscountHook_AmountOverflow();

        IComplianceRegistry reg = vault.compliance();
        _requireNotBlocked(reg, sender);
        // Defense-in-depth on third-party routers where `sender` is the router contract (`M-4`).
        // solhint-disable-next-line avoid-tx-origin
        if (tx.origin != sender) _requireNotBlocked(reg, tx.origin);

        bool isUserSell = zeroForOne != usdcIsCurrency0;
        if (!isUserSell && (!l.resaleEnabled || vault.depositsPaused())) {
            revert DiscountHook_ResaleDisabled();
        }

        uint256 navWad = _validatedConservativeNavPerShare(l, isUserSell);

        (uint256 amountIn, uint256 amountOut) = isUserSell
            ? _accountExitSwap(l, sender, isExactIn, absSpecified, navWad)
            : _accountResaleSwap(l, sender, isExactIn, absSpecified, navWad);

        // Receive input as ERC-6909 claim on PoolManager (works even before caller settles input, incl. V4Quoter).
        poolManager.mint(address(this), uint256(uint160(isUserSell ? address(vault) : address(usdc))), amountIn);
        // Pay output into PoolManager (burns ERC-6909 claims first, settles physical ERC-20 remainder).
        _payToPoolManager(isUserSell ? address(usdc) : address(vault), amountOut);

        int128 deltaSpecified = isExactIn ? int128(int256(amountIn)) : -int128(int256(amountOut));
        int128 deltaUnspecified = isExactIn ? -int128(int256(amountOut)) : int128(int256(amountIn));
        return _toBeforeSwapDelta(deltaSpecified, deltaUnspecified);
    }

    function _previewExit(Layout storage l, bool isExactIn, uint256 absSpecified, uint256 navWad)
        internal
        view
        returns (uint256 amountIn, uint256 amountOut, uint256 projectedOutflow)
    {
        uint256 discountedNavWad = Math.mulDiv(navWad, BPS - uint256(l.sellDiscountBps), BPS, Math.Rounding.Floor);
        if (isExactIn) {
            amountIn = absSpecified;
            amountOut = Math.mulDiv(amountIn, discountedNavWad, WAD * USDC_TO_WAD, Math.Rounding.Floor);
            if (amountOut == 0) revert DiscountHook_ZeroOutput();
        } else {
            if (discountedNavWad == 0) revert DiscountHook_ZeroNav();
            amountOut = absSpecified;
            amountIn = Math.mulDiv(amountOut, WAD * USDC_TO_WAD, discountedNavWad, Math.Rounding.Ceil);
            if (amountIn == 0) revert DiscountHook_ZeroAmount();
        }
        if (amountIn > uint256(uint128(type(int128).max)) || amountOut > uint256(uint128(type(int128).max))) {
            revert DiscountHook_AmountOverflow();
        }
        if (amountOut > l.maxSingleSwapUsdc) revert DiscountHook_ExceedsSingleSwapCap(amountOut, l.maxSingleSwapUsdc);
        projectedOutflow = _currentWindowOutflow(l) + amountOut;
        if (projectedOutflow > l.dailyUsdcOutflowCap) {
            revert DiscountHook_ExceedsDailyOutflowCap(projectedOutflow, l.dailyUsdcOutflowCap);
        }
        uint256 availUsdc = _tokenAvailable(address(usdc));
        if (amountOut > availUsdc) revert DiscountHook_InsufficientUsdcLiquidity(amountOut, availUsdc);
        _requireVaultAllowlistReady(address(poolManager));
    }

    function _previewResale(Layout storage l, bool isExactIn, uint256 absSpecified, uint256 navWad)
        internal
        view
        returns (uint256 amountIn, uint256 amountOut)
    {
        uint256 resaleFactor = uint256(int256(BPS) + int256(l.resaleSpreadBps));
        uint256 resaleNavWad = Math.mulDiv(navWad, resaleFactor, BPS, Math.Rounding.Ceil);
        if (isExactIn) {
            if (resaleNavWad == 0) revert DiscountHook_ZeroNav();
            amountIn = absSpecified;
            amountOut = Math.mulDiv(amountIn, WAD * USDC_TO_WAD, resaleNavWad, Math.Rounding.Floor);
            if (amountOut == 0) revert DiscountHook_ZeroOutput();
        } else {
            amountOut = absSpecified;
            amountIn = Math.mulDiv(amountOut, resaleNavWad, WAD * USDC_TO_WAD, Math.Rounding.Ceil);
            if (amountIn == 0) revert DiscountHook_ZeroAmount();
        }
        if (amountIn > uint256(uint128(type(int128).max)) || amountOut > uint256(uint128(type(int128).max))) {
            revert DiscountHook_AmountOverflow();
        }
        uint256 availShares = _tokenAvailable(address(vault));
        if (amountOut > availShares) revert DiscountHook_InsufficientShareInventory(amountOut, availShares);
        if (amountOut > poolManager.balanceOf(address(this), uint256(uint160(address(vault))))) {
            _requireVaultAllowlistReady(address(poolManager));
        }
    }

    function _accountExitSwap(Layout storage l, address sender, bool isExactIn, uint256 absSpecified, uint256 navWad)
        internal
        returns (uint256 amountIn, uint256 amountOut)
    {
        uint256 projected;
        (amountIn, amountOut, projected) = _previewExit(l, isExactIn, absSpecified, navWad);

        l.windowOutflowUsdc = projected;
        l.lastOutflowAt = uint64(block.timestamp);
        l.totalUsdcOutflowLifetime += amountOut;

        emit DiscountExitExecuted(sender, amountIn, amountOut, navWad, l.sellDiscountBps);
    }

    function _accountResaleSwap(Layout storage l, address sender, bool isExactIn, uint256 absSpecified, uint256 navWad)
        internal
        returns (uint256 amountIn, uint256 amountOut)
    {
        (amountIn, amountOut) = _previewResale(l, isExactIn, absSpecified, navWad);

        l.totalUsdcResaleInflowLifetime += amountIn;

        emit InventoryResaleExecuted(sender, amountIn, amountOut, navWad, l.resaleSpreadBps);
    }

    // ── PoolManager Unlock Callback (Admin ERC-6909 Claim Unwrapping) ────

    /// @notice `PoolManager.unlock()` callback strictly scoped to admin-initiated ERC-6909 claim unwrapping.
    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        Layout storage l = _s();
        uint8 action = abi.decode(data, (uint8));
        if (action != UNLOCK_ACTION_UNWRAP_CLAIMS || action != l.pendingUnlockAction) {
            revert DiscountHook_UnauthorizedUnlock();
        }
        // Clear pending action BEFORE external calls (strict CEI hygiene, `I-1`).
        l.pendingUnlockAction = 0;

        (, address token, address to, uint256 amount) = abi.decode(data, (uint8, address, address, uint256));
        poolManager.burn(address(this), uint256(uint160(token)), amount);
        poolManager.take(token, to, amount);
        return "";
    }

    // ── TreasurySafe Liquidity, Unwind & Governance Administration ───────

    /// @notice Deposits USDC or vault shares from `TreasurySafe` into Hook custody.
    /// @dev Operational hygiene (`CRV-ECV-HOOK-10`): never deposit par-acquired vault shares while
    ///      `resaleEnabled && resaleSpreadBps < 0`, as reselling par inventory below 1.00x NAV realizes a
    ///      mark-to-NAV loss for `TreasurySafe`.
    /// @param token Must be `usdc` or `vault`.
    /// @param amount Token amount to transfer into this contract.
    function depositToken(address token, uint256 amount) external override onlyAdmin nonReentrant {
        if (token != address(usdc) && token != address(vault)) revert DiscountHook_InvalidConfig();
        if (amount == 0) revert DiscountHook_ZeroAmount();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit LiquidityDeposited(token, msg.sender, amount);
    }

    /// @notice Withdraws USDC, vault shares, or stray ERC-20 tokens strictly to a non-sanctioned, non-blackhole destination.
    /// @dev Automatically unwraps `PoolManager` ERC-6909 claims if physical balance alone is less than `amount`.
    ///      Rejects `address(0)`, `address(this)`, `token`, `poolManager`, `vault`, `usdc`, and `targetAsset`
    ///      (`CRV-ECV-HOOK-07`).
    function withdrawToken(address token, address to, uint256 amount) external override onlyAdmin nonReentrant {
        if (token == address(0)) revert DiscountHook_ZeroAddress();
        if (to == token) revert DiscountHook_InvalidDestination(to);
        _requireValidDestination(to, false);
        if (amount == 0) revert DiscountHook_ZeroAmount();
        _requireNotBlocked(vault.compliance(), to);

        uint256 physical = IERC20(token).balanceOf(address(this));
        if (physical >= amount) {
            IERC20(token).safeTransfer(to, amount);
        } else {
            if (physical > 0) IERC20(token).safeTransfer(to, physical);
            uint256 fromClaims = amount - physical;
            _unwrapClaims(token, to, fromClaims);
        }
        emit LiquidityWithdrawn(token, to, amount);
    }

    /// @notice Submits accumulated repurchased `frQQQ`/`frSPY` shares directly to `vault.requestRedeem()` at par NAV.
    /// @dev Requires this Hook contract to be KYC-allowlisted (`isAllowed(address(this))`) so it can never
    ///      brick a pre-activation vault redeem epoch or incur unintended DEX bucket slippage (`M-3`). When
    ///      `vault.allowlistEnabled()` is true and claim unwrapping is needed, this Hook must also be admitted
    ///      in vault-local `depositorAllowed` (`CRV-ECV-HOOK-06`). If the Hook is not KYC-allowlisted,
    ///      `TreasurySafe` should use `withdrawToken(vault, treasurySafe, shares)` and call `vault.requestRedeem()` directly.
    /// @param shares 18-decimal share amount to queue for quarterly par redemption.
    /// @return epochId The vault redemption epoch id receiving the request.
    function requestVaultRedeem(uint256 shares) external override onlyAdmin nonReentrant returns (uint256 epochId) {
        if (shares == 0) revert DiscountHook_ZeroAmount();
        if (!vault.compliance().isAllowed(address(this))) revert DiscountHook_HookNotKycAllowed();
        uint256 physical = IERC20(address(vault)).balanceOf(address(this));
        if (physical < shares) {
            _requireVaultAllowlistReady(address(this));
            _unwrapClaims(address(vault), address(this), shares - physical);
        }
        epochId = vault.requestRedeem(shares);
        emit VaultRedeemRequested(epochId, shares);
    }

    /// @notice Claims finalized USDC redemption proceeds from `vault` into `receiver` (e.g., this Hook or `TreasurySafe`).
    /// @dev Rejects `address(0)`, `poolManager`, `vault`, `usdc`, and `targetAsset` while permitting `address(this)`
    ///      (`CRV-ECV-HOOK-07`).
    function claimVaultRedeem(uint256 epochId, address receiver)
        external
        override
        onlyAdmin
        nonReentrant
        returns (uint256 usdcPaid)
    {
        _requireValidDestination(receiver, true);
        if (receiver != address(this)) _requireNotBlocked(vault.compliance(), receiver);
        usdcPaid = vault.claimRedeem(epochId, receiver);
        emit VaultRedeemClaimed(epochId, receiver, usdcPaid);
    }

    /// @notice Updates exit discount, optional resale spread, and resale switch (`DEFAULT_ADMIN_ROLE`).
    /// @dev Operational hygiene (`CRV-ECV-HOOK-10`): `_validatePricing()` checks only the new parameter pair and
    ///      does not track historical share acquisition cost basis. Before lowering `resaleSpreadBps` below the
    ///      acquisition cost of existing share inventory, first withdraw or redeem that inventory.
    function setPricingParams(uint16 sellDiscountBps, int16 resaleSpreadBps, bool resaleEnabled)
        external
        override
        onlyAdmin
    {
        _validatePricing(sellDiscountBps, resaleSpreadBps);
        Layout storage l = _s();
        l.sellDiscountBps = sellDiscountBps;
        l.resaleSpreadBps = resaleSpreadBps;
        l.resaleEnabled = resaleEnabled;
        emit PricingParamsUpdated(sellDiscountBps, resaleSpreadBps, resaleEnabled);
    }

    /// @notice Updates rolling 24h outflow cap, single-swap cap, and Chainlink 24/5 freshness limit (`DEFAULT_ADMIN_ROLE`).
    /// @dev Checkpoints the leaky bucket before updating `dailyUsdcOutflowCap` (`M-2`).
    function setRiskLimits(uint256 dailyUsdcOutflowCap, uint256 maxSingleSwapUsdc, uint64 maxPrimaryFeedAge)
        external
        override
        onlyAdmin
    {
        _validateRiskLimits(dailyUsdcOutflowCap, maxSingleSwapUsdc, maxPrimaryFeedAge);
        Layout storage l = _s();
        l.windowOutflowUsdc = _currentWindowOutflow(l);
        l.lastOutflowAt = uint64(block.timestamp);
        l.dailyUsdcOutflowCap = dailyUsdcOutflowCap;
        l.maxSingleSwapUsdc = maxSingleSwapUsdc;
        l.maxPrimaryFeedAge = maxPrimaryFeedAge;
        emit RiskLimitsUpdated(dailyUsdcOutflowCap, maxSingleSwapUsdc, maxPrimaryFeedAge);
    }

    /// @notice Updates conservative uncrystallized vault fee haircut parameters (`DEFAULT_ADMIN_ROLE`, `H-3`, `R2-M2`).
    /// @param mgmtFeeHaircutBps Direct conservative management-fee haircut in bps (0..200 bps, independent of crystallization interval).
    /// @param vaultPerfFeeBps Performance-fee bps applied above `vault.highWaterMarkWad()` (0..2000 bps).
    function setVaultFeeHaircuts(uint16 mgmtFeeHaircutBps, uint16 vaultPerfFeeBps) external override onlyAdmin {
        _validateVaultFeeHaircuts(mgmtFeeHaircutBps, vaultPerfFeeBps);
        Layout storage l = _s();
        l.mgmtFeeHaircutBps = mgmtFeeHaircutBps;
        l.vaultPerfFeeBps = vaultPerfFeeBps;
        emit VaultFeeHaircutsUpdated(mgmtFeeHaircutBps, vaultPerfFeeBps);
    }

    /// @notice Disables inventory resale (`GUARDIAN_ROLE` or `DEFAULT_ADMIN_ROLE`) or re-enables it (`DEFAULT_ADMIN_ROLE`).
    function setResaleEnabled(bool enabled) external override {
        if (enabled) _checkRole(DEFAULT_ADMIN_ROLE);
        else _requireGuardianOrAdmin();
        _s().resaleEnabled = enabled;
        emit ResaleEnabledUpdated(enabled);
    }

    /// @notice Immediately halts all Hook swaps (`GUARDIAN_ROLE` or `DEFAULT_ADMIN_ROLE`).
    function pause() external override {
        _requireGuardianOrAdmin();
        _s().paused = true;
        emit HookPausedUpdated(true);
    }

    /// @notice Resumes Hook swaps (`DEFAULT_ADMIN_ROLE` only).
    function unpause() external override onlyAdmin {
        _s().paused = false;
        emit HookPausedUpdated(false);
    }

    // ── Internal Pricing, Oracle & Settlement Helpers ────────────────────

    function _validatedConservativeNavPerShare(Layout storage l, bool isUserSell)
        internal
        view
        returns (uint256 conservativeNavWad)
    {
        uint256 supply = vault.totalSupply();
        if (supply == 0) revert DiscountHook_VaultEmpty();

        address escrowAddr = vault.cowOrderEscrow();
        if (escrowAddr != address(0)) {
            ICowOrderEscrow escrow = ICowOrderEscrow(escrowAddr);
            if (escrow.isOrderActive() || escrow.hasPendingCleanup()) {
                revert DiscountHook_CowOrderInFlight();
            }
        }

        // Fail closed whenever the current redemption epoch is not Open (`H-4`, `R2-L2`).
        IEquityCarryVaultMinimal.RedeemEpochView memory rep = vault.redeemEpoch(vault.currentRedeemEpoch());
        if (rep.status != REDEEM_STATUS_OPEN) revert DiscountHook_RedeemEpochUnwinding();

        IEquityCarryOracleExtended oracle_ = vault.oracle();
        if (!oracle_.isCreditExitHealthy()) revert DiscountHook_CreditExitUnhealthy();

        // Check Morpho Blue liquidation proximity (`H-2`, matching `EquityCarryVaultLogic._worstMorphoLtvBps`).
        _checkMorphoLtvSafe(oracle_);

        // Require fresh 24/5 Chainlink `primaryFeed` directly (`<= maxPrimaryFeedAge`, default 25h, max 26h).
        uint256 primaryFeedPriceWad = _readFreshPrimaryFeedPriceWad(oracle_, l.maxPrimaryFeedAge);

        uint256 primaryNavPerShareWad =
            _computeCheckedNavAndSurplusGuards(oracle_, supply, primaryFeedPriceWad, isUserSell);
        // Intentionally cross-check `vault.navPerShareWad()` alongside Chainlink-priced NAV (`R2-I2`) so any future
        // UUPS change to vault share valuation stays bounded conservatively by `min`/`max`.
        uint256 vaultNavPerShareWad = vault.navPerShareWad();
        if (vaultNavPerShareWad == 0 || primaryNavPerShareWad == 0) revert DiscountHook_ZeroNav();

        conservativeNavWad = isUserSell
            ? Math.min(vaultNavPerShareWad, primaryNavPerShareWad)
            : Math.max(vaultNavPerShareWad, primaryNavPerShareWad);

        // Apply conservative uncrystallized vault fee haircut on user exits (`H-3`).
        if (isUserSell) {
            conservativeNavWad = _applyExitFeeHaircut(l, conservativeNavWad);
        }
        if (conservativeNavWad == 0) revert DiscountHook_ZeroNav();
    }

    function _checkMorphoLtvSafe(IEquityCarryOracleExtended oracle_) internal view {
        (uint256 liveCollUsdc, uint256 debtUsdc, uint256 liveLtvBps,) = oracle_.morphoPositionHealth(address(vault));
        if (debtUsdc == 0) return;

        (uint256 trackedCollShares,,,) = vault.trackedPositions();
        uint256 trackedCollUsdc = oracle_.susdfrToUsdc(trackedCollShares);
        uint256 minCollUsdc = liveCollUsdc < trackedCollUsdc ? liveCollUsdc : trackedCollUsdc;
        uint256 worstLtvBps =
            minCollUsdc == 0 ? type(uint256).max : Math.mulDiv(debtUsdc, BPS, minCollUsdc, Math.Rounding.Ceil);
        if (liveLtvBps > worstLtvBps) worstLtvBps = liveLtvBps;

        (,,, uint16 emergencyDeleverageLtvBps,,,) = vault.riskConfig();
        if (worstLtvBps >= uint256(emergencyDeleverageLtvBps)) {
            revert DiscountHook_MorphoLtvUnsafe(worstLtvBps, emergencyDeleverageLtvBps);
        }
    }

    function _readFreshPrimaryFeedPriceWad(IEquityCarryOracleExtended oracle_, uint64 maxPrimaryAge)
        internal
        view
        returns (uint256 primaryPriceWad)
    {
        IAggregatorV3 feed = oracle_.primaryFeed();
        if (address(feed) == address(0)) revert DiscountHook_PrimaryFeedInvalid();
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) = feed.latestRoundData();
        // Exact Chainlink push parity with `EquityCarryOracle._tryReadFeedWad()` (`R2-L1`): reject `roundId == 0`
        // and any future `updatedAt > block.timestamp` so Hook never diverges from oracle fallback behavior.
        if (roundId == 0 || answer <= 0 || answeredInRound < roundId) revert DiscountHook_PrimaryFeedInvalid();
        if (updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxPrimaryAge) {
            revert DiscountHook_PrimaryFeedStale(updatedAt, block.timestamp, maxPrimaryAge);
        }
        primaryPriceWad = uint256(answer) * oracle_.primaryFeedScale();
        if (primaryPriceWad == 0) revert DiscountHook_PrimaryFeedInvalid();
    }

    function _computeCheckedNavAndSurplusGuards(
        IEquityCarryOracleExtended oracle_,
        uint256 supply,
        uint256 primaryFeedPriceWad,
        bool isUserSell
    ) internal view returns (uint256) {
        (uint256 grossUsdc, uint256 debtUsdc) = vault.activeGrossAndDebtUsdc();
        // Fail closed on insolvent vault (`M-5`: prevent virtual-offset dust NAV from permitting resale).
        if (grossUsdc <= debtUsdc) revert DiscountHook_ZeroNav();

        uint256 effTarget;
        {
            uint256 activeNavUsdc = grossUsdc - debtUsdc;
            // Check `reservedTargetSurplus` (`H-4a`, matching `EquityCarryVaultCowLib.requireSharePricingReady`).
            uint256 reservedSurplus = vault.reservedTargetSurplus();
            if (reservedSurplus > 0) {
                uint256 reservedUsdc = oracle_.targetToUsdc(reservedSurplus);
                uint256 reservedThreshold = Math.max(1e6, Math.mulDiv(activeNavUsdc, 10, BPS));
                if (reservedUsdc > reservedThreshold) {
                    revert DiscountHook_ReservedSurplusPending(reservedUsdc, reservedThreshold);
                }
            }

            // Clamp target to `effTarget = min(liveBalance, trackedTarget)` (`H-5`, prevents phantom reverse-split NAV).
            (,,, uint256 trackedTarget) = vault.trackedPositions();
            uint256 liveTarget = targetAsset.balanceOf(address(vault));
            effTarget = liveTarget < trackedTarget ? liveTarget : trackedTarget;

            // On resale, guard against unadopted positive stock splits (`H-4b`: `liveTarget > trackedTarget`).
            if (!isUserSell && liveTarget > trackedTarget) {
                uint256 unadoptedUsdc = oracle_.targetToUsdc(liveTarget - trackedTarget);
                uint256 splitThreshold = Math.max(100e6, Math.mulDiv(activeNavUsdc, 50, BPS));
                if (unadoptedUsdc > splitThreshold) {
                    revert DiscountHook_UnadoptedTargetSurplus(unadoptedUsdc, splitThreshold);
                }
            }
        }

        uint256 adjustedGrossUsdc = grossUsdc;
        if (effTarget > 0) {
            uint256 oracleTargetUsdc = oracle_.targetToUsdc(effTarget);
            if (grossUsdc < oracleTargetUsdc) revert DiscountHook_ZeroNav();
            uint256 primaryTargetUsdc = Math.mulDiv(
                effTarget,
                primaryFeedPriceWad,
                targetUnit * USDC_TO_WAD,
                isUserSell ? Math.Rounding.Floor : Math.Rounding.Ceil
            );
            adjustedGrossUsdc = (grossUsdc - oracleTargetUsdc) + primaryTargetUsdc;
        }

        if (adjustedGrossUsdc <= debtUsdc) revert DiscountHook_ZeroNav();
        return Math.mulDiv(
            (adjustedGrossUsdc - debtUsdc + VIRTUAL_ASSETS_USDC) * USDC_TO_WAD,
            WAD,
            supply + VIRTUAL_SHARES,
            isUserSell ? Math.Rounding.Floor : Math.Rounding.Ceil
        );
    }

    function _applyExitFeeHaircut(Layout storage l, uint256 navWad) internal view returns (uint256) {
        uint256 haircut = 0;
        if (l.vaultPerfFeeBps > 0) {
            uint256 hwmWad = vault.highWaterMarkWad();
            if (navWad > hwmWad) {
                haircut += Math.mulDiv(navWad - hwmWad, l.vaultPerfFeeBps, BPS, Math.Rounding.Ceil);
            }
        }
        if (l.mgmtFeeHaircutBps > 0) {
            // Direct governed uncrystallized management-fee haircut (`R2-M2`: avoids hardcoded crystallization cadence).
            haircut += Math.mulDiv(navWad, l.mgmtFeeHaircutBps, BPS, Math.Rounding.Ceil);
        }
        return navWad > haircut ? navWad - haircut : 0;
    }

    function _currentWindowOutflow(Layout storage l) internal view returns (uint256) {
        uint256 prev = l.windowOutflowUsdc;
        if (prev == 0) return 0;
        uint256 elapsed = block.timestamp > l.lastOutflowAt ? block.timestamp - l.lastOutflowAt : 0;
        uint256 cap = l.dailyUsdcOutflowCap;
        // Continuous constant-rate linear leaky-bucket decay without a 24h cliff (`M-2`, `CRV-ECV-HOOK-05`).
        // `elapsed / OUTFLOW_WINDOW > prev / cap` strictly implies `floor(cap * elapsed / OUTFLOW_WINDOW) > prev`,
        // preventing `Math.mulDiv` quotient overflow across arbitrary elapsed durations with zero cap-reduction cliff.
        if (elapsed / OUTFLOW_WINDOW > prev / cap) return 0;
        uint256 decayed = Math.mulDiv(cap, elapsed, OUTFLOW_WINDOW, Math.Rounding.Floor);
        return prev > decayed ? prev - decayed : 0;
    }

    function _requireVaultAllowlistReady(address recipient) internal view {
        if (vault.allowlistEnabled() && !vault.isDepositorAllowed(recipient)) {
            revert DiscountHook_VaultAllowlistNotReady(recipient);
        }
    }

    function _requireValidDestination(address to, bool allowSelf) internal view {
        if (
            to == address(0) || (!allowSelf && to == address(this)) || to == address(poolManager)
                || to == address(vault) || to == address(usdc) || to == address(targetAsset)
        ) {
            revert DiscountHook_InvalidDestination(to);
        }
    }

    function _tokenAvailable(address token) internal view returns (uint256) {
        return IERC20(token).balanceOf(address(this)) + poolManager.balanceOf(address(this), uint256(uint160(token)));
    }

    /// @dev Burns ERC-6909 claims first and settles any physical ERC-20 remainder via `poolManager.sync(token)` +
    ///      `settle()`. Third-party routers MUST therefore call `poolManager.sync(inputCurrency)` strictly AFTER
    ///      `poolManager.swap()` (`CRV-ECV-HOOK-09`).
    function _payToPoolManager(address token, uint256 amount) internal {
        uint256 id = uint256(uint160(token));
        uint256 claimBal = poolManager.balanceOf(address(this), id);
        uint256 fromClaims = amount < claimBal ? amount : claimBal;
        if (fromClaims > 0) {
            poolManager.burn(address(this), id, fromClaims);
        }
        uint256 rem = amount - fromClaims;
        if (rem > 0) {
            poolManager.sync(token);
            IERC20(token).safeTransfer(address(poolManager), rem);
            poolManager.settle();
        }
    }

    function _unwrapClaims(address token, address to, uint256 amount) internal {
        Layout storage l = _s();
        if (l.pendingUnlockAction != 0) revert DiscountHook_UnauthorizedUnlock();
        l.pendingUnlockAction = UNLOCK_ACTION_UNWRAP_CLAIMS;
        poolManager.unlock(abi.encode(UNLOCK_ACTION_UNWRAP_CLAIMS, token, to, amount));
        l.pendingUnlockAction = 0;
    }

    function _toBeforeSwapDelta(int128 deltaSpecified, int128 deltaUnspecified) internal pure returns (int256 delta) {
        assembly ("memory-safe") {
            delta := or(shl(128, deltaSpecified), and(sub(shl(128, 1), 1), deltaUnspecified))
        }
    }

    function _validatePricing(uint16 sellDiscountBps, int16 resaleSpreadBps) internal pure {
        if (sellDiscountBps < MIN_SELL_DISCOUNT_BPS || sellDiscountBps > MAX_SELL_DISCOUNT_BPS) {
            revert DiscountHook_InvalidPricing(sellDiscountBps, resaleSpreadBps);
        }
        if (resaleSpreadBps < MIN_RESALE_SPREAD_BPS || resaleSpreadBps > MAX_RESALE_SPREAD_BPS) {
            revert DiscountHook_InvalidPricing(sellDiscountBps, resaleSpreadBps);
        }
        int256 exitFactor = int256(BPS) - int256(uint256(sellDiscountBps));
        int256 resaleFactor = int256(BPS) + int256(resaleSpreadBps);
        if (resaleFactor < exitFactor + int256(uint256(MIN_ROUNDTRIP_SPREAD_BPS))) {
            revert DiscountHook_InvalidPricing(sellDiscountBps, resaleSpreadBps);
        }
    }

    function _validateRiskLimits(uint256 dailyUsdcOutflowCap, uint256 maxSingleSwapUsdc, uint64 maxPrimaryFeedAge)
        internal
        pure
    {
        if (
            dailyUsdcOutflowCap == 0 || dailyUsdcOutflowCap > uint256(uint128(type(int128).max))
                || maxSingleSwapUsdc == 0 || maxSingleSwapUsdc > dailyUsdcOutflowCap
        ) {
            revert DiscountHook_InvalidConfig();
        }
        if (maxPrimaryFeedAge < MIN_PRIMARY_FEED_AGE || maxPrimaryFeedAge > MAX_PRIMARY_FEED_AGE_CEILING) {
            revert DiscountHook_InvalidConfig();
        }
    }

    function _validateVaultFeeHaircuts(uint16 mgmtFeeHaircutBps, uint16 perfFeeBps) internal pure {
        if (mgmtFeeHaircutBps > MAX_MGMT_FEE_HAIRCUT_BPS || perfFeeBps > MAX_VAULT_PERF_FEE_BPS) {
            revert DiscountHook_InvalidConfig();
        }
    }
}
