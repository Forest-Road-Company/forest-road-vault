// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {
    ISUSDfrRoute,
    ITargetAssetRoute,
    SplitLeg,
    SUSDfrRouteKind,
    TargetRouteKind
} from "./interfaces/IBestExecutionRoute.sol";

/// @title BestExecutionRouter
/// @notice On-chain multi-route best-execution selector and enforcer for `EquityCarryVault`.
/// @dev Mirrors Forest Road's multi-option `USDfr` purchase architecture across BOTH legs:
///      1. `USDC <-> sUSDfr`: compares Primary 1:1 Mint+Stake vs. Secondary DEX routes (Uniswap v4 / Curve).
///      2. `USDC <-> Target Asset (QQQx / SPYx / Sentora)`: compares Kraken OTC / Backed AP Atomic DvP
///         vs. Secondary DEX routes vs. ERC-4626 yield vaults.
///
///      SECURITY INVARIANTS:
///      - **Always picks the highest-output active route on-chain** (deterministic lowest-index tie-break).
///      - **Provably-optimal split execution (`CRV-ECV-03`, `CRV-ECV-09`):** multi-route splits require
///        quote-time optimality (`sum(legQuotes) >= bestSingleQuote`), require explicit benchmark calldata
///        whenever no default-quoting route is available, enforce per-leg minimum outputs + quote-drift collars,
///        and enforce symmetric `maxQuoteDriftBps` realization tolerance against `bestSingleQuote`.
///      - **Infinite route lifecycle (`CRV-ECV-07`):** deactivated slots can be replaced in-place by governance
///        without exhausting `MAX_ROUTES = 8` or shifting active route indices.
///      - **Direct ERC-4626 owner redemption (`CRV-ECV-04(a)`):** `TargetRouteKind.ERC4626Vault` sells
///        redeem directly from `owner = vault` while verifying exact share burn and USDC receipt.
///      - **All mutable state lives in ERC-7201 namespaced storage (`BEST_EXECUTION_ROUTER_STORAGE_LOCATION`).**
contract BestExecutionRouter is AccessControlDefaultAdminRules, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");

    uint256 public constant MAX_ROUTES = 8;
    uint256 public constant BPS = 10_000;
    uint16 public constant HARD_MAX_QUOTE_DRIFT_BPS = 100; // 1.00% hard ceiling on quote-to-fill drift
    uint256 public constant QUOTE_GAS_CAP = 2_500_000; // Covers cold mainnet PrimarySUSDfrMintRoute/MetaMorpho while capping gas bombs (`M-5`, `R4-H1`)

    IERC20 public immutable usdc;
    IERC20 public immutable susdfr;
    IERC20 public immutable targetAsset;

    /// @dev LAYOUT-FROZEN: array element (`_susdfrRoutes`, `_targetRoutes`); changing its width shifts later entries.
    struct RouteEntry {
        address route;
        bool active;
    }

    /// @custom:storage-location erc7201:forestroad.storage.BestExecutionRouter
    struct Layout {
        address vault;
        uint16 maxQuoteDriftBps;
        RouteEntry[] susdfrRoutes;
        RouteEntry[] targetRoutes;
        mapping(address => bool) isSUSDfrRouteRegistered;
        mapping(address => bool) isTargetRouteRegistered;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.BestExecutionRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant BEST_EXECUTION_ROUTER_STORAGE_LOCATION =
        0xa6914e98f29474737a55e5cc1d3e09c3b2e88f07c7ab3bf2f0452f2390b09a00;

    event VaultBound(address indexed vault);
    event MaxQuoteDriftUpdated(uint16 oldBps, uint16 newBps);
    event SUSDfrRouteAdded(uint256 indexed index, address indexed route, SUSDfrRouteKind kind);
    event SUSDfrRouteStatusUpdated(uint256 indexed index, address indexed route, bool active);
    event SUSDfrRouteReplaced(
        uint256 indexed index, address indexed oldRoute, address indexed newRoute, SUSDfrRouteKind kind
    );
    event TargetRouteAdded(uint256 indexed index, address indexed route, TargetRouteKind kind);
    event TargetRouteStatusUpdated(uint256 indexed index, address indexed route, bool active);
    event TargetRouteReplaced(
        uint256 indexed index, address indexed oldRoute, address indexed newRoute, TargetRouteKind kind
    );

    event BestSUSDfrBuyExecuted(
        uint256 indexed routeIndex,
        address indexed route,
        uint256 usdcIn,
        uint256 quotedOut,
        uint256 actualOut,
        uint256 routesEvaluated
    );
    event BestSUSDfrSellExecuted(
        uint256 indexed routeIndex,
        address indexed route,
        uint256 susdfrIn,
        uint256 quotedOut,
        uint256 actualOut,
        uint256 routesEvaluated
    );
    event BestTargetBuyExecuted(
        uint256 indexed routeIndex,
        address indexed route,
        uint256 usdcIn,
        uint256 quotedOut,
        uint256 actualOut,
        uint256 routesEvaluated
    );
    event BestTargetSellExecuted(
        uint256 indexed routeIndex,
        address indexed route,
        uint256 targetIn,
        uint256 quotedOut,
        uint256 actualOut,
        uint256 routesEvaluated
    );
    event SplitExecutionCompleted(
        bytes32 indexed legType,
        uint256 totalAmountIn,
        uint256 bestSingleBenchmark,
        uint256 totalActualOut,
        uint256 legCount
    );
    event SplitExecutedWithoutBenchmark(
        bytes32 indexed legType, uint256 totalAmountIn, uint256 totalActualOut, uint256 legCount
    );
    event StrayTokenRescued(address indexed token, address indexed to, uint256 amount);

    error Router_ZeroAddress();
    error Router_ZeroAmount();
    error Router_NotAContract(address target);
    error Router_OnlyVault(address caller);
    error Router_VaultAlreadyBound();
    error Router_MaxRoutesReached();
    error Router_RouteAlreadyRegistered(address route);
    error Router_RouteTokenMismatch(address route);
    error Router_RouteMustBeInactive(uint256 index);
    error Router_InvalidRouteIndex(uint256 index);
    error Router_InvalidRouteDataLength(uint256 expected, uint256 actual);
    error Router_NoAvailableRoute();
    error Router_InvalidRecipient(address recipient);
    error Router_SlippageExceeded(uint256 minRequired, uint256 actual);
    error Router_QuoteDriftExceeded(uint256 minFromQuote, uint256 actual);
    error Router_InputNotFullyConsumed(uint256 remaining);
    error Router_InvalidDriftBps(uint16 bps);
    error Router_InvalidSplitLegs();
    error Router_DuplicateSplitRoute(uint256 routeIndex);
    error Router_InactiveSplitRoute(uint256 routeIndex);
    error Router_SplitSumMismatch(uint256 expectedTotal, uint256 actualSum);
    error Router_ZeroLegMinOut(uint256 legIndex);
    error Router_SplitLegUnavailable(uint256 legIndex, uint256 routeIndex);
    error Router_SplitWorseThanBestSingle(uint256 bestSingleQuote, uint256 splitActualOut);
    error Router_BenchmarkDataRequired();

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := BEST_EXECUTION_ROUTER_STORAGE_LOCATION
        }
    }

    modifier onlyVault() {
        address v = _s().vault;
        if (msg.sender != v || v == address(0)) revert Router_OnlyVault(msg.sender);
        _;
    }

    constructor(address initialAdmin, address usdc_, address susdfr_, address targetAsset_, uint16 maxQuoteDriftBps_)
        AccessControlDefaultAdminRules(2 days, initialAdmin)
    {
        if (usdc_ == address(0) || susdfr_ == address(0) || targetAsset_ == address(0)) {
            revert Router_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert Router_NotAContract(usdc_);
        if (susdfr_.code.length == 0) revert Router_NotAContract(susdfr_);
        if (targetAsset_.code.length == 0) revert Router_NotAContract(targetAsset_);
        if (maxQuoteDriftBps_ > HARD_MAX_QUOTE_DRIFT_BPS) revert Router_InvalidDriftBps(maxQuoteDriftBps_);

        usdc = IERC20(usdc_);
        susdfr = IERC20(susdfr_);
        targetAsset = IERC20(targetAsset_);
        _s().maxQuoteDriftBps = maxQuoteDriftBps_;
    }

    // ── View Getters ─────────────────────────────────────────────────────

    function vault() external view returns (address) {
        return _s().vault;
    }

    function maxQuoteDriftBps() external view returns (uint16) {
        return _s().maxQuoteDriftBps;
    }

    function isSUSDfrRouteRegistered(address route) external view returns (bool) {
        return _s().isSUSDfrRouteRegistered[route];
    }

    function isTargetRouteRegistered(address route) external view returns (bool) {
        return _s().isTargetRouteRegistered[route];
    }

    // ── Governance Configuration ─────────────────────────────────────────

    function bindVaultOnce(address vault_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Layout storage s = _s();
        if (s.vault != address(0)) revert Router_VaultAlreadyBound();
        if (vault_ == address(0)) revert Router_ZeroAddress();
        if (vault_.code.length == 0) revert Router_NotAContract(vault_);
        s.vault = vault_;
        emit VaultBound(vault_);
    }

    function setMaxQuoteDriftBps(uint16 newBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newBps > HARD_MAX_QUOTE_DRIFT_BPS) revert Router_InvalidDriftBps(newBps);
        Layout storage s = _s();
        uint16 oldBps = s.maxQuoteDriftBps;
        s.maxQuoteDriftBps = newBps;
        emit MaxQuoteDriftUpdated(oldBps, newBps);
    }

    function addSUSDfrRoute(address route) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint256 index) {
        Layout storage s = _s();
        if (route == address(0)) revert Router_ZeroAddress();
        if (route.code.length == 0) revert Router_NotAContract(route);
        if (s.susdfrRoutes.length >= MAX_ROUTES) revert Router_MaxRoutesReached();
        if (s.isSUSDfrRouteRegistered[route]) revert Router_RouteAlreadyRegistered(route);
        if (ISUSDfrRoute(route).usdc() != address(usdc) || ISUSDfrRoute(route).susdfr() != address(susdfr)) {
            revert Router_RouteTokenMismatch(route);
        }

        index = s.susdfrRoutes.length;
        s.susdfrRoutes.push(RouteEntry({route: route, active: true}));
        s.isSUSDfrRouteRegistered[route] = true;
        emit SUSDfrRouteAdded(index, route, ISUSDfrRoute(route).routeKind());
    }

    /// @notice Activates (`DEFAULT_ADMIN_ROLE` only) or deactivates (`DEFAULT_ADMIN_ROLE` or `GUARDIAN_ROLE`)
    ///         an `sUSDfr` route so a misbehaving or over-quoting route can be disabled immediately without
    ///         governance timelock delay (`M-5`).
    function setSUSDfrRouteActive(uint256 index, bool active) external {
        if (active || !hasRole(GUARDIAN_ROLE, msg.sender)) _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        Layout storage s = _s();
        if (index >= s.susdfrRoutes.length) revert Router_InvalidRouteIndex(index);
        s.susdfrRoutes[index].active = active;
        emit SUSDfrRouteStatusUpdated(index, s.susdfrRoutes[index].route, active);
    }

    /// @notice Replaces a previously deactivated `sUSDfr` route slot in-place without shifting indices (`CRV-ECV-07`).
    function replaceSUSDfrRoute(uint256 index, address newRoute) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Layout storage s = _s();
        if (index >= s.susdfrRoutes.length) revert Router_InvalidRouteIndex(index);
        if (s.susdfrRoutes[index].active) revert Router_RouteMustBeInactive(index);
        if (newRoute == address(0)) revert Router_ZeroAddress();
        if (newRoute.code.length == 0) revert Router_NotAContract(newRoute);
        if (s.isSUSDfrRouteRegistered[newRoute]) revert Router_RouteAlreadyRegistered(newRoute);
        if (ISUSDfrRoute(newRoute).usdc() != address(usdc) || ISUSDfrRoute(newRoute).susdfr() != address(susdfr)) {
            revert Router_RouteTokenMismatch(newRoute);
        }

        address oldRoute = s.susdfrRoutes[index].route;
        s.isSUSDfrRouteRegistered[oldRoute] = false;
        s.susdfrRoutes[index] = RouteEntry({route: newRoute, active: true});
        s.isSUSDfrRouteRegistered[newRoute] = true;
        emit SUSDfrRouteReplaced(index, oldRoute, newRoute, ISUSDfrRoute(newRoute).routeKind());
    }

    function addTargetRoute(address route) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint256 index) {
        Layout storage s = _s();
        if (route == address(0)) revert Router_ZeroAddress();
        if (route.code.length == 0) revert Router_NotAContract(route);
        if (s.targetRoutes.length >= MAX_ROUTES) revert Router_MaxRoutesReached();
        if (s.isTargetRouteRegistered[route]) revert Router_RouteAlreadyRegistered(route);
        if (
            ITargetAssetRoute(route).usdc() != address(usdc)
                || ITargetAssetRoute(route).targetAsset() != address(targetAsset)
        ) {
            revert Router_RouteTokenMismatch(route);
        }

        index = s.targetRoutes.length;
        s.targetRoutes.push(RouteEntry({route: route, active: true}));
        s.isTargetRouteRegistered[route] = true;
        emit TargetRouteAdded(index, route, ITargetAssetRoute(route).routeKind());
    }

    /// @notice Activates (`DEFAULT_ADMIN_ROLE` only) or deactivates (`DEFAULT_ADMIN_ROLE` or `GUARDIAN_ROLE`)
    ///         a target route so a faulty or over-quoting route never blocks emergency deleveraging (`M-5`).
    function setTargetRouteActive(uint256 index, bool active) external {
        if (active || !hasRole(GUARDIAN_ROLE, msg.sender)) _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        Layout storage s = _s();
        if (index >= s.targetRoutes.length) revert Router_InvalidRouteIndex(index);
        s.targetRoutes[index].active = active;
        emit TargetRouteStatusUpdated(index, s.targetRoutes[index].route, active);
    }

    /// @notice Rescues stray ERC-20 tokens accidentally sent directly to the zero-custody router (`F7`).
    function rescueStrayToken(address token, address to)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (uint256 amount)
    {
        if (token == address(0) || to == address(0) || to == address(this)) revert Router_ZeroAddress();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert Router_ZeroAmount();
        IERC20(token).safeTransfer(to, amount);
        emit StrayTokenRescued(token, to, amount);
    }

    /// @notice Replaces a previously deactivated target route slot in-place without shifting indices (`CRV-ECV-07`).
    function replaceTargetRoute(uint256 index, address newRoute) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Layout storage s = _s();
        if (index >= s.targetRoutes.length) revert Router_InvalidRouteIndex(index);
        if (s.targetRoutes[index].active) revert Router_RouteMustBeInactive(index);
        if (newRoute == address(0)) revert Router_ZeroAddress();
        if (newRoute.code.length == 0) revert Router_NotAContract(newRoute);
        if (s.isTargetRouteRegistered[newRoute]) revert Router_RouteAlreadyRegistered(newRoute);
        if (
            ITargetAssetRoute(newRoute).usdc() != address(usdc)
                || ITargetAssetRoute(newRoute).targetAsset() != address(targetAsset)
        ) {
            revert Router_RouteTokenMismatch(newRoute);
        }

        address oldRoute = s.targetRoutes[index].route;
        s.isTargetRouteRegistered[oldRoute] = false;
        s.targetRoutes[index] = RouteEntry({route: newRoute, active: true});
        s.isTargetRouteRegistered[newRoute] = true;
        emit TargetRouteReplaced(index, oldRoute, newRoute, ITargetAssetRoute(newRoute).routeKind());
    }

    // ── View Introspection & Best-Route Quoting ──────────────────────────

    function susdfrRouteCount() external view returns (uint256) {
        return _s().susdfrRoutes.length;
    }

    function targetRouteCount() external view returns (uint256) {
        return _s().targetRoutes.length;
    }

    function getSUSDfrRoute(uint256 index) external view returns (address route, bool active) {
        Layout storage s = _s();
        if (index >= s.susdfrRoutes.length) revert Router_InvalidRouteIndex(index);
        RouteEntry memory e = s.susdfrRoutes[index];
        return (e.route, e.active);
    }

    function getTargetRoute(uint256 index) external view returns (address route, bool active) {
        Layout storage s = _s();
        if (index >= s.targetRoutes.length) revert Router_InvalidRouteIndex(index);
        RouteEntry memory e = s.targetRoutes[index];
        return (e.route, e.active);
    }

    function quoteBestSUSDfrBuy(uint256 usdcIn, bytes[] calldata routeDataList)
        public
        view
        returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)
    {
        BestQuoteResult memory r =
            _quoteBest(_s().susdfrRoutes, ISUSDfrRoute.quoteBuy.selector, usdcIn, routeDataList, false);
        return (r.index, r.route, r.quote, r.evaluated);
    }

    function quoteBestSUSDfrSell(uint256 susdfrIn, bytes[] calldata routeDataList)
        public
        view
        returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)
    {
        BestQuoteResult memory r =
            _quoteBest(_s().susdfrRoutes, ISUSDfrRoute.quoteSell.selector, susdfrIn, routeDataList, false);
        return (r.index, r.route, r.quote, r.evaluated);
    }

    function quoteBestTargetBuy(uint256 usdcIn, bytes[] calldata routeDataList)
        public
        view
        returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)
    {
        BestQuoteResult memory r =
            _quoteBest(_s().targetRoutes, ITargetAssetRoute.quoteBuy.selector, usdcIn, routeDataList, false);
        return (r.index, r.route, r.quote, r.evaluated);
    }

    function quoteBestTargetSell(uint256 targetIn, bytes[] calldata routeDataList)
        public
        view
        returns (uint256 bestIndex, address bestRoute, uint256 bestOut, uint256 evaluatedCount)
    {
        BestQuoteResult memory r =
            _quoteBest(_s().targetRoutes, ITargetAssetRoute.quoteSell.selector, targetIn, routeDataList, false);
        return (r.index, r.route, r.quote, r.evaluated);
    }

    // ── Vault-Only Best Single-Route Execution ───────────────────────────

    struct BestQuoteResult {
        uint256 index;
        address route;
        uint256 quote;
        uint256 evaluated;
    }

    function executeBestSUSDfrBuy(
        uint256 usdcIn,
        uint256 minSusdfrOut,
        address recipient,
        bytes[] calldata routeDataList
    ) external onlyVault nonReentrant returns (uint256 actualOut, address winningRoute) {
        _validateRecipient(recipient);
        BestQuoteResult memory bq;
        (bq.index, bq.route, bq.quote, bq.evaluated) = quoteBestSUSDfrBuy(usdcIn, routeDataList);
        if (bq.route == address(0) || bq.quote == 0) revert Router_NoAvailableRoute();

        uint256 minFromQuote = Math.mulDiv(bq.quote, BPS - _s().maxQuoteDriftBps, BPS);
        actualOut = _runSingleSUSDfrBuy(
            bq.route,
            usdcIn,
            minSusdfrOut > minFromQuote ? minSusdfrOut : minFromQuote,
            recipient,
            routeDataList.length == 0 ? bytes("") : routeDataList[bq.index]
        );
        _enforceOutBounds(actualOut, minSusdfrOut, minFromQuote);
        winningRoute = bq.route;
        emit BestSUSDfrBuyExecuted(bq.index, bq.route, usdcIn, bq.quote, actualOut, bq.evaluated);
    }

    function executeBestSUSDfrSell(
        uint256 susdfrIn,
        uint256 minUsdcOut,
        address recipient,
        bytes[] calldata routeDataList
    ) external onlyVault nonReentrant returns (uint256 actualOut, address winningRoute) {
        _validateRecipient(recipient);
        BestQuoteResult memory bq;
        (bq.index, bq.route, bq.quote, bq.evaluated) = quoteBestSUSDfrSell(susdfrIn, routeDataList);
        if (bq.route == address(0) || bq.quote == 0) revert Router_NoAvailableRoute();

        uint256 minFromQuote = Math.mulDiv(bq.quote, BPS - _s().maxQuoteDriftBps, BPS);
        actualOut = _runSingleSUSDfrSell(
            bq.route,
            susdfrIn,
            minUsdcOut > minFromQuote ? minUsdcOut : minFromQuote,
            recipient,
            routeDataList.length == 0 ? bytes("") : routeDataList[bq.index]
        );
        _enforceOutBounds(actualOut, minUsdcOut, minFromQuote);
        winningRoute = bq.route;
        emit BestSUSDfrSellExecuted(bq.index, bq.route, susdfrIn, bq.quote, actualOut, bq.evaluated);
    }

    function executeBestTargetBuy(
        uint256 usdcIn,
        uint256 minTargetOut,
        address recipient,
        bytes[] calldata routeDataList
    ) external onlyVault nonReentrant returns (uint256 actualOut, address winningRoute) {
        _validateRecipient(recipient);
        BestQuoteResult memory bq;
        (bq.index, bq.route, bq.quote, bq.evaluated) = quoteBestTargetBuy(usdcIn, routeDataList);
        if (bq.route == address(0) || bq.quote == 0) revert Router_NoAvailableRoute();

        uint256 minFromQuote = Math.mulDiv(bq.quote, BPS - _s().maxQuoteDriftBps, BPS);
        actualOut = _runSingleTargetBuy(
            bq.route,
            usdcIn,
            minTargetOut > minFromQuote ? minTargetOut : minFromQuote,
            recipient,
            routeDataList.length == 0 ? bytes("") : routeDataList[bq.index]
        );
        _enforceOutBounds(actualOut, minTargetOut, minFromQuote);
        winningRoute = bq.route;
        emit BestTargetBuyExecuted(bq.index, bq.route, usdcIn, bq.quote, actualOut, bq.evaluated);
    }

    function executeBestTargetSell(
        uint256 targetIn,
        uint256 minUsdcOut,
        address recipient,
        bytes[] calldata routeDataList
    ) external onlyVault nonReentrant returns (uint256 actualOut, address winningRoute) {
        _validateRecipient(recipient);
        BestQuoteResult memory bq;
        (bq.index, bq.route, bq.quote, bq.evaluated) = quoteBestTargetSell(targetIn, routeDataList);
        if (bq.route == address(0) || bq.quote == 0) revert Router_NoAvailableRoute();

        uint256 minFromQuote = Math.mulDiv(bq.quote, BPS - _s().maxQuoteDriftBps, BPS);
        actualOut = _runSingleTargetSell(
            bq.route,
            targetIn,
            minUsdcOut > minFromQuote ? minUsdcOut : minFromQuote,
            recipient,
            routeDataList.length == 0 ? bytes("") : routeDataList[bq.index]
        );
        _enforceOutBounds(actualOut, minUsdcOut, minFromQuote);
        winningRoute = bq.route;
        emit BestTargetSellExecuted(bq.index, bq.route, targetIn, bq.quote, actualOut, bq.evaluated);
    }

    // ── Vault-Only Provably-Optimal Multi-Route Split Execution ──────────

    function executeSplitSUSDfrBuy(
        uint256 totalUsdcIn,
        uint256 minTotalSusdfrOut,
        address recipient,
        SplitLeg[] calldata legs,
        bytes[] calldata benchmarkRouteDataList
    ) external onlyVault nonReentrant returns (uint256 totalActualOut) {
        _validateRecipient(recipient);
        Layout storage s = _s();
        _validateSplitLegs(s.susdfrRoutes, totalUsdcIn, legs);
        uint256 bestSingleQuote = _resolveSplitBenchmark(
            s.susdfrRoutes, ISUSDfrRoute.quoteBuy.selector, totalUsdcIn, legs, benchmarkRouteDataList
        );
        uint256[] memory legQuotes =
            _quoteAndCheckSplitLegs(s.susdfrRoutes, ISUSDfrRoute.quoteBuy.selector, legs, bestSingleQuote);

        uint256 outBefore = susdfr.balanceOf(recipient);
        for (uint256 i = 0; i < legs.length; ++i) {
            _execSplitSUSDfrBuyLeg(legs[i], legQuotes[i], recipient);
        }
        totalActualOut = susdfr.balanceOf(recipient) - outBefore;
        _enforceSplitFinalBounds(totalActualOut, minTotalSusdfrOut, bestSingleQuote, s.maxQuoteDriftBps);
        if (bestSingleQuote == 0) {
            emit SplitExecutedWithoutBenchmark("SUSDFR_BUY", totalUsdcIn, totalActualOut, legs.length);
        }
        emit SplitExecutionCompleted("SUSDFR_BUY", totalUsdcIn, bestSingleQuote, totalActualOut, legs.length);
    }

    function executeSplitTargetBuy(
        uint256 totalUsdcIn,
        uint256 minTotalTargetOut,
        address recipient,
        SplitLeg[] calldata legs,
        bytes[] calldata benchmarkRouteDataList
    ) external onlyVault nonReentrant returns (uint256 totalActualOut) {
        _validateRecipient(recipient);
        Layout storage s = _s();
        _validateSplitLegs(s.targetRoutes, totalUsdcIn, legs);
        uint256 bestSingleQuote = _resolveSplitBenchmark(
            s.targetRoutes, ITargetAssetRoute.quoteBuy.selector, totalUsdcIn, legs, benchmarkRouteDataList
        );
        uint256[] memory legQuotes =
            _quoteAndCheckSplitLegs(s.targetRoutes, ITargetAssetRoute.quoteBuy.selector, legs, bestSingleQuote);

        uint256 outBefore = targetAsset.balanceOf(recipient);
        for (uint256 i = 0; i < legs.length; ++i) {
            _execSplitTargetBuyLeg(legs[i], legQuotes[i], recipient);
        }
        totalActualOut = targetAsset.balanceOf(recipient) - outBefore;
        _enforceSplitFinalBounds(totalActualOut, minTotalTargetOut, bestSingleQuote, s.maxQuoteDriftBps);
        if (bestSingleQuote == 0) {
            emit SplitExecutedWithoutBenchmark("TARGET_BUY", totalUsdcIn, totalActualOut, legs.length);
        }
        emit SplitExecutionCompleted("TARGET_BUY", totalUsdcIn, bestSingleQuote, totalActualOut, legs.length);
    }

    function executeSplitTargetSell(
        uint256 totalTargetIn,
        uint256 minTotalUsdcOut,
        address recipient,
        SplitLeg[] calldata legs,
        bytes[] calldata benchmarkRouteDataList
    ) external onlyVault nonReentrant returns (uint256 totalActualOut) {
        _validateRecipient(recipient);
        Layout storage s = _s();
        _validateSplitLegs(s.targetRoutes, totalTargetIn, legs);
        uint256 bestSingleQuote = _resolveSplitBenchmark(
            s.targetRoutes, ITargetAssetRoute.quoteSell.selector, totalTargetIn, legs, benchmarkRouteDataList
        );
        uint256[] memory legQuotes =
            _quoteAndCheckSplitLegs(s.targetRoutes, ITargetAssetRoute.quoteSell.selector, legs, bestSingleQuote);

        uint256 outBefore = usdc.balanceOf(recipient);
        for (uint256 i = 0; i < legs.length; ++i) {
            _execSplitTargetSellLeg(legs[i], legQuotes[i], recipient);
        }
        totalActualOut = usdc.balanceOf(recipient) - outBefore;
        _enforceSplitFinalBounds(totalActualOut, minTotalUsdcOut, bestSingleQuote, s.maxQuoteDriftBps);
        if (bestSingleQuote == 0) {
            emit SplitExecutedWithoutBenchmark("TARGET_SELL", totalTargetIn, totalActualOut, legs.length);
        }
        emit SplitExecutionCompleted("TARGET_SELL", totalTargetIn, bestSingleQuote, totalActualOut, legs.length);
    }

    // ── Internal Execution Helpers ───────────────────────────────────────

    function _resolveSplitBenchmark(
        RouteEntry[] storage routes,
        bytes4 selector,
        uint256 totalIn,
        SplitLeg[] calldata legs,
        bytes[] calldata benchmarkRouteDataList
    ) internal view returns (uint256 bestSingleQuote) {
        bestSingleQuote = _quoteBest(routes, selector, totalIn, benchmarkRouteDataList, true).quote;
        bestSingleQuote = _benchmarkFromLegs(routes, selector, totalIn, legs, bestSingleQuote);
        // Refuse silent zero-benchmark degradation when caller omitted benchmarkRouteDataList (`CRV-ECV-09`).
        if (bestSingleQuote == 0 && benchmarkRouteDataList.length == 0) {
            revert Router_BenchmarkDataRequired();
        }
    }

    function _quoteAndCheckSplitLegs(
        RouteEntry[] storage routes,
        bytes4 selector,
        SplitLeg[] calldata legs,
        uint256 bestSingleQuote
    ) internal view returns (uint256[] memory legQuotes) {
        legQuotes = new uint256[](legs.length);
        uint256 totalLegQuoted;
        for (uint256 i = 0; i < legs.length; ++i) {
            address rt = routes[legs[i].routeIndex].route;
            (uint256 q, bool avail) = _probeQuote(rt, selector, legs[i].amountIn, legs[i].routeData, false);
            if (!avail || q == 0) revert Router_SplitLegUnavailable(i, legs[i].routeIndex);
            legQuotes[i] = q;
            totalLegQuoted += q;
        }
        // Provable quote-time optimality: refuse any split whose quoted output is worse than best single route.
        if (bestSingleQuote > 0 && totalLegQuoted < bestSingleQuote) {
            revert Router_SplitWorseThanBestSingle(bestSingleQuote, totalLegQuoted);
        }
    }

    function _enforceSplitFinalBounds(
        uint256 totalActualOut,
        uint256 minTotalOut,
        uint256 bestSingleQuote,
        uint16 driftBps
    ) internal pure {
        if (totalActualOut < minTotalOut) revert Router_SlippageExceeded(minTotalOut, totalActualOut);
        if (bestSingleQuote > 0) {
            // Symmetric quote-drift collar matching `executeBest*` (`CRV-ECV-03`).
            uint256 minFromBenchmark = Math.mulDiv(bestSingleQuote, BPS - driftBps, BPS);
            if (totalActualOut < minFromBenchmark) {
                revert Router_SplitWorseThanBestSingle(minFromBenchmark, totalActualOut);
            }
        }
    }

    function _execSplitSUSDfrBuyLeg(SplitLeg calldata leg, uint256 legQuote, address recipient) internal {
        address rt = _s().susdfrRoutes[leg.routeIndex].route;
        uint256 legMinFromQuote = Math.mulDiv(legQuote, BPS - _s().maxQuoteDriftBps, BPS);
        uint256 effMin = leg.minAmountOut > legMinFromQuote ? leg.minAmountOut : legMinFromQuote;
        uint256 legActual = _runSingleSUSDfrBuy(rt, leg.amountIn, effMin, recipient, leg.routeData);
        _enforceOutBounds(legActual, leg.minAmountOut, legMinFromQuote);
    }

    function _execSplitTargetBuyLeg(SplitLeg calldata leg, uint256 legQuote, address recipient) internal {
        address rt = _s().targetRoutes[leg.routeIndex].route;
        uint256 legMinFromQuote = Math.mulDiv(legQuote, BPS - _s().maxQuoteDriftBps, BPS);
        uint256 effMin = leg.minAmountOut > legMinFromQuote ? leg.minAmountOut : legMinFromQuote;
        uint256 legActual = _runSingleTargetBuy(rt, leg.amountIn, effMin, recipient, leg.routeData);
        _enforceOutBounds(legActual, leg.minAmountOut, legMinFromQuote);
    }

    function _execSplitTargetSellLeg(SplitLeg calldata leg, uint256 legQuote, address recipient) internal {
        address rt = _s().targetRoutes[leg.routeIndex].route;
        uint256 legMinFromQuote = Math.mulDiv(legQuote, BPS - _s().maxQuoteDriftBps, BPS);
        uint256 effMin = leg.minAmountOut > legMinFromQuote ? leg.minAmountOut : legMinFromQuote;
        uint256 legActual = _runSingleTargetSell(rt, leg.amountIn, effMin, recipient, leg.routeData);
        _enforceOutBounds(legActual, leg.minAmountOut, legMinFromQuote);
    }

    function _benchmarkFromLegs(
        RouteEntry[] storage routes,
        bytes4 selector,
        uint256 totalIn,
        SplitLeg[] calldata legs,
        uint256 currentBest
    ) internal view returns (uint256 best) {
        best = currentBest;
        for (uint256 i = 0; i < legs.length; ++i) {
            bytes calldata rd = legs[i].routeData;
            if (rd.length == 0) continue;
            address rt = routes[legs[i].routeIndex].route;
            (uint256 qOut, bool avail) = _probeQuote(rt, selector, totalIn, rd, false);
            if (avail && qOut > best) best = qOut;
        }
    }

    function _quoteBest(
        RouteEntry[] storage routes,
        bytes4 selector,
        uint256 amountIn,
        bytes[] calldata routeDataList,
        bool allowEmptyFallback
    ) internal view returns (BestQuoteResult memory res) {
        if (amountIn == 0) revert Router_ZeroAmount();
        uint256 len = routes.length;
        if (routeDataList.length != 0 && routeDataList.length != len) {
            revert Router_InvalidRouteDataLength(len, routeDataList.length);
        }
        for (uint256 i = 0; i < len; ++i) {
            RouteEntry memory e = routes[i];
            if (!e.active) continue;
            bytes memory rd = routeDataList.length == 0 ? bytes("") : routeDataList[i];
            (uint256 qOut, bool available) = _probeQuote(e.route, selector, amountIn, rd, allowEmptyFallback);
            if (!available || qOut == 0) continue;
            unchecked {
                ++res.evaluated;
            }
            if (qOut > res.quote) {
                res.quote = qOut;
                res.index = i;
                res.route = e.route;
            }
        }
    }

    function _probeQuote(address route, bytes4 selector, uint256 amountIn, bytes memory rd, bool allowEmptyFallback)
        internal
        view
        returns (uint256 bestOut, bool available)
    {
        (uint256 qOut, bool qAvail) = _safeStaticQuote(route, selector, amountIn, rd);
        if (qAvail && qOut > 0) {
            bestOut = qOut;
            available = true;
        }
        if (allowEmptyFallback && rd.length != 0) {
            (uint256 defOut, bool defAvail) = _safeStaticQuote(route, selector, amountIn, bytes(""));
            if (defAvail && defOut > bestOut) {
                bestOut = defOut;
                available = true;
            }
        }
    }

    /// @dev Bounded low-level quote probe (`M-5` / `F5`, `R4-H1`): caps gas at `QUOTE_GAS_CAP` (2.5M — covering
    ///      cold mainnet `PrimarySUSDfrMintRoute` / MetaMorpho / V4 quoters while bounding gas-bomb routes),
    ///      copies at most 64 bytes (zero return-bomb memory expansion), and requires a canonical ABI bool
    ///      (`word1 == 1`) so a malformed or gas-exhausting route is skipped cleanly instead of reverting the router.
    function _safeStaticQuote(address route, bytes4 selector, uint256 amountIn, bytes memory rd)
        internal
        view
        returns (uint256 qOut, bool available)
    {
        bytes memory payload = abi.encodeWithSelector(selector, amountIn, rd);
        uint256 gasCap = QUOTE_GAS_CAP;
        uint256 word0;
        uint256 word1;
        bool ok;
        assembly {
            ok := staticcall(gasCap, route, add(payload, 32), mload(payload), 0, 64)
            if and(ok, eq(returndatasize(), 64)) {
                word0 := mload(0)
                word1 := mload(32)
            }
        }
        if (ok && word1 == 1 && word0 > 0) {
            return (word0, true);
        }
    }

    function _validateRecipient(address recipient) internal view {
        if (recipient == address(0) || recipient == address(this)) revert Router_InvalidRecipient(recipient);
    }

    function _enforceOutBounds(uint256 actualOut, uint256 minOut, uint256 minFromQuote) internal pure {
        if (actualOut < minOut) revert Router_SlippageExceeded(minOut, actualOut);
        if (actualOut < minFromQuote) revert Router_QuoteDriftExceeded(minFromQuote, actualOut);
    }

    function _validateSplitLegs(RouteEntry[] storage routes, uint256 expectedTotal, SplitLeg[] calldata legs)
        internal
        view
    {
        if (expectedTotal == 0) revert Router_ZeroAmount();
        if (legs.length < 2 || legs.length > MAX_ROUTES) revert Router_InvalidSplitLegs();
        uint256 seenMask;
        uint256 sum;
        for (uint256 i = 0; i < legs.length; ++i) {
            uint256 idx = legs[i].routeIndex;
            if (idx >= routes.length) revert Router_InvalidRouteIndex(idx);
            if (!routes[idx].active) revert Router_InactiveSplitRoute(idx);
            uint256 bit = 1 << idx;
            if ((seenMask & bit) != 0) revert Router_DuplicateSplitRoute(idx);
            seenMask |= bit;
            if (legs[i].amountIn == 0) revert Router_ZeroAmount();
            if (legs[i].minAmountOut == 0) revert Router_ZeroLegMinOut(i);
            sum += legs[i].amountIn;
        }
        if (sum != expectedTotal) revert Router_SplitSumMismatch(expectedTotal, sum);
    }

    function _runSingleSUSDfrBuy(
        address route,
        uint256 usdcIn,
        uint256 minOut,
        address recipient,
        bytes memory routeData
    ) internal returns (uint256 actualOut) {
        uint256 inBefore = usdc.balanceOf(address(this));
        uint256 outBefore = susdfr.balanceOf(recipient);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        usdc.forceApprove(route, usdcIn);
        ISUSDfrRoute(route).executeBuy(usdcIn, minOut, recipient, routeData);
        usdc.forceApprove(route, 0);
        uint256 inAfter = usdc.balanceOf(address(this));
        if (inAfter > inBefore) revert Router_InputNotFullyConsumed(inAfter - inBefore);
        actualOut = susdfr.balanceOf(recipient) - outBefore;
    }

    function _runSingleSUSDfrSell(
        address route,
        uint256 susdfrIn,
        uint256 minOut,
        address recipient,
        bytes memory routeData
    ) internal returns (uint256 actualOut) {
        uint256 inBefore = susdfr.balanceOf(address(this));
        uint256 outBefore = usdc.balanceOf(recipient);
        susdfr.safeTransferFrom(msg.sender, address(this), susdfrIn);
        susdfr.forceApprove(route, susdfrIn);
        ISUSDfrRoute(route).executeSell(susdfrIn, minOut, recipient, routeData);
        susdfr.forceApprove(route, 0);
        uint256 inAfter = susdfr.balanceOf(address(this));
        if (inAfter > inBefore) revert Router_InputNotFullyConsumed(inAfter - inBefore);
        actualOut = usdc.balanceOf(recipient) - outBefore;
    }

    function _runSingleTargetBuy(
        address route,
        uint256 usdcIn,
        uint256 minOut,
        address recipient,
        bytes memory routeData
    ) internal returns (uint256 actualOut) {
        uint256 inBefore = usdc.balanceOf(address(this));
        uint256 outBefore = targetAsset.balanceOf(recipient);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        usdc.forceApprove(route, usdcIn);
        ITargetAssetRoute(route).executeBuy(usdcIn, minOut, recipient, routeData);
        usdc.forceApprove(route, 0);
        uint256 inAfter = usdc.balanceOf(address(this));
        if (inAfter > inBefore) revert Router_InputNotFullyConsumed(inAfter - inBefore);
        actualOut = targetAsset.balanceOf(recipient) - outBefore;
    }

    function _runSingleTargetSell(
        address route,
        uint256 targetIn,
        uint256 minOut,
        address recipient,
        bytes memory routeData
    ) internal returns (uint256 actualOut) {
        uint256 outBefore = usdc.balanceOf(recipient);
        if (ITargetAssetRoute(route).routeKind() == TargetRouteKind.ERC4626Vault) {
            // Direct `owner = vault` redemption without intermediate share transfer (`CRV-ECV-04(a)`).
            uint256 ownerBalBefore = targetAsset.balanceOf(msg.sender);
            ITargetAssetRoute(route).executeSell(targetIn, minOut, recipient, routeData);
            uint256 ownerBalAfter = targetAsset.balanceOf(msg.sender);
            uint256 consumed = ownerBalBefore > ownerBalAfter ? ownerBalBefore - ownerBalAfter : 0;
            if (consumed != targetIn) {
                revert Router_InputNotFullyConsumed(consumed < targetIn ? targetIn - consumed : consumed - targetIn);
            }
            return usdc.balanceOf(recipient) - outBefore;
        }

        uint256 inBefore = targetAsset.balanceOf(address(this));
        targetAsset.safeTransferFrom(msg.sender, address(this), targetIn);
        targetAsset.forceApprove(route, targetIn);
        ITargetAssetRoute(route).executeSell(targetIn, minOut, recipient, routeData);
        targetAsset.forceApprove(route, 0);
        uint256 inAfter = targetAsset.balanceOf(address(this));
        if (inAfter > inBefore) revert Router_InputNotFullyConsumed(inAfter - inBefore);
        actualOut = usdc.balanceOf(recipient) - outBefore;
    }
}
