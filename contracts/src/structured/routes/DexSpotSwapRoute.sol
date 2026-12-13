// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    IDexSwapAdapter,
    ISUSDfrRoute,
    ITargetAssetRoute,
    SUSDfrRouteKind,
    TargetRouteKind
} from "../interfaces/IBestExecutionRoute.sol";

/// @title DexSUSDfrSwapRoute
/// @notice Stateless secondary-market DEX route for `USDC <-> sUSDfr` (e.g., Uniswap v4 / Curve).
/// @dev Automatically wins inside `BestExecutionRouter` whenever secondary `sUSDfr` trades at a
///      discount to primary NAV (on buys) or at/above acceptable exit value (on sells).
///      Execution is strictly restricted to `authorizedCaller` (`BestExecutionRouter`, `CRV-ECV-I3`).
contract DexSUSDfrSwapRoute is ISUSDfrRoute {
    using SafeERC20 for IERC20;

    address public immutable override usdc;
    address public immutable override susdfr;
    IDexSwapAdapter public immutable adapter;
    address public immutable authorizedCaller;

    error DexRoute_ZeroAddress();
    error DexRoute_NotAContract(address target);
    error DexRoute_UnauthorizedCaller(address caller);
    error DexRoute_ZeroAmount();
    error DexRoute_InvalidRecipient();
    error DexRoute_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error DexRoute_InputNotFullyConsumed(uint256 remaining);

    constructor(address usdc_, address susdfr_, address adapter_, address authorizedCaller_) {
        if (usdc_ == address(0) || susdfr_ == address(0) || adapter_ == address(0) || authorizedCaller_ == address(0)) {
            revert DexRoute_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert DexRoute_NotAContract(usdc_);
        if (susdfr_.code.length == 0) revert DexRoute_NotAContract(susdfr_);
        if (adapter_.code.length == 0) revert DexRoute_NotAContract(adapter_);
        if (authorizedCaller_.code.length == 0) revert DexRoute_NotAContract(authorizedCaller_);
        usdc = usdc_;
        susdfr = susdfr_;
        adapter = IDexSwapAdapter(adapter_);
        authorizedCaller = authorizedCaller_;
    }

    function routeKind() external pure override returns (SUSDfrRouteKind) {
        return SUSDfrRouteKind.SecondaryDex;
    }

    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedSusdfrOut, bool available)
    {
        if (usdcIn == 0) return (0, false);
        return adapter.quoteExactIn(usdc, susdfr, usdcIn, routeData);
    }

    function executeBuy(uint256 usdcIn, uint256 minSusdfrOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualSusdfrOut)
    {
        return _swap(usdc, susdfr, usdcIn, minSusdfrOut, recipient, routeData);
    }

    function quoteSell(uint256 susdfrIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedUsdcOut, bool available)
    {
        if (susdfrIn == 0) return (0, false);
        return adapter.quoteExactIn(susdfr, usdc, susdfrIn, routeData);
    }

    function executeSell(uint256 susdfrIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualUsdcOut)
    {
        return _swap(susdfr, usdc, susdfrIn, minUsdcOut, recipient, routeData);
    }

    function _swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata routeData
    ) internal returns (uint256 actualOut) {
        if (msg.sender != authorizedCaller) revert DexRoute_UnauthorizedCaller(msg.sender);
        if (amountIn == 0) revert DexRoute_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert DexRoute_InvalidRecipient();

        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(recipient);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(adapter), amountIn);
        adapter.swapExactIn(tokenIn, tokenOut, amountIn, minOut, recipient, routeData);
        IERC20(tokenIn).forceApprove(address(adapter), 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert DexRoute_InputNotFullyConsumed(inAfter - inBefore);

        actualOut = IERC20(tokenOut).balanceOf(recipient) - outBefore;
        if (actualOut < minOut) revert DexRoute_SlippageExceeded(minOut, actualOut);
    }
}

/// @title DexTargetSwapRoute
/// @notice Stateless secondary-market DEX route for `USDC <-> QQQx / SPYx` (e.g., Uniswap v3/v4, Curve, CoW).
/// @dev Execution is strictly restricted to `authorizedCaller` (`BestExecutionRouter`, `CRV-ECV-I3`).
contract DexTargetSwapRoute is ITargetAssetRoute {
    using SafeERC20 for IERC20;

    address public immutable override usdc;
    address public immutable override targetAsset;
    IDexSwapAdapter public immutable adapter;
    address public immutable authorizedCaller;

    error DexRoute_ZeroAddress();
    error DexRoute_NotAContract(address target);
    error DexRoute_UnauthorizedCaller(address caller);
    error DexRoute_ZeroAmount();
    error DexRoute_InvalidRecipient();
    error DexRoute_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error DexRoute_InputNotFullyConsumed(uint256 remaining);

    constructor(address usdc_, address targetAsset_, address adapter_, address authorizedCaller_) {
        if (
            usdc_ == address(0) || targetAsset_ == address(0) || adapter_ == address(0)
                || authorizedCaller_ == address(0)
        ) {
            revert DexRoute_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert DexRoute_NotAContract(usdc_);
        if (targetAsset_.code.length == 0) revert DexRoute_NotAContract(targetAsset_);
        if (adapter_.code.length == 0) revert DexRoute_NotAContract(adapter_);
        if (authorizedCaller_.code.length == 0) revert DexRoute_NotAContract(authorizedCaller_);
        usdc = usdc_;
        targetAsset = targetAsset_;
        adapter = IDexSwapAdapter(adapter_);
        authorizedCaller = authorizedCaller_;
    }

    function routeKind() external pure override returns (TargetRouteKind) {
        return TargetRouteKind.SecondaryDex;
    }

    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedTargetOut, bool available)
    {
        if (usdcIn == 0) return (0, false);
        return adapter.quoteExactIn(usdc, targetAsset, usdcIn, routeData);
    }

    function executeBuy(uint256 usdcIn, uint256 minTargetOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualTargetOut)
    {
        return _swap(usdc, targetAsset, usdcIn, minTargetOut, recipient, routeData);
    }

    function quoteSell(uint256 targetIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedUsdcOut, bool available)
    {
        if (targetIn == 0) return (0, false);
        return adapter.quoteExactIn(targetAsset, usdc, targetIn, routeData);
    }

    function executeSell(uint256 targetIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualUsdcOut)
    {
        return _swap(targetAsset, usdc, targetIn, minUsdcOut, recipient, routeData);
    }

    function _swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata routeData
    ) internal returns (uint256 actualOut) {
        if (msg.sender != authorizedCaller) revert DexRoute_UnauthorizedCaller(msg.sender);
        if (amountIn == 0) revert DexRoute_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert DexRoute_InvalidRecipient();

        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(recipient);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(adapter), amountIn);
        adapter.swapExactIn(tokenIn, tokenOut, amountIn, minOut, recipient, routeData);
        IERC20(tokenIn).forceApprove(address(adapter), 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert DexRoute_InputNotFullyConsumed(inAfter - inBefore);

        actualOut = IERC20(tokenOut).balanceOf(recipient) - outBefore;
        if (actualOut < minOut) revert DexRoute_SlippageExceeded(minOut, actualOut);
    }
}
