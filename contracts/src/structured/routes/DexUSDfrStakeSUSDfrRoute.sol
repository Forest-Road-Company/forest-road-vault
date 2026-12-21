// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IPausableModule} from "../../interfaces/IMintRedeemController.sol";
import {
    IDexSwapAdapter,
    IDexUsdfrSecondaryRoute,
    ISUSDfrRoute,
    SUSDfrRouteKind
} from "../interfaces/IBestExecutionRoute.sol";

/// @title DexUSDfrStakeSUSDfrRoute
/// @notice Stateless, zero-custody secondary-market route pairing a DEX `USDC <-> USDfr` swap adapter
///         (e.g., `UniswapV4DexSwapAdapter`) with permissionless ERC-4626 `sUSDfr.deposit()`.
/// @dev Never calls `MintRedeemController.mint()` or `MintRedeemController.redeem()`.
///      - **Buy (`executeBuy`):** callable by `authorizedRouter` (for KYC best-execution comparison against
///        `PrimarySUSDfrMintRoute`) OR directly by `authorizedVault` (strictly for the non-KYC DEX-only bucket).
///        Swaps `USDC -> USDfr` on the configured DEX adapter, then stakes `USDfr -> sUSDfr` directly to `recipient`.
///      - **Sell (`executeUsdfrToUsdc`):** callable strictly by `authorizedVault` after claiming `USDfr` from
///        `RedemptionQueue`, swapping `USDfr -> USDC` directly to `recipient` via the same bidirectional adapter.
///      - Direct `sUSDfr -> USDC` instant sells stay on `DexSUSDfrSwapRoute`; `quoteSell`/`executeSell` reject loudly.
contract DexUSDfrStakeSUSDfrRoute is IDexUsdfrSecondaryRoute {
    using SafeERC20 for IERC20;

    address public immutable override usdc;
    address public immutable override usdfr;
    address public immutable override susdfr;
    address public immutable override adapter;
    address public immutable override authorizedRouter;
    address public immutable override authorizedVault;

    error DexUsdfrRoute_ZeroAddress();
    error DexUsdfrRoute_NotAContract(address target);
    error DexUsdfrRoute_BindingMismatch();
    error DexUsdfrRoute_UnauthorizedCaller(address caller);
    error DexUsdfrRoute_ZeroAmount();
    error DexUsdfrRoute_InvalidRecipient();
    error DexUsdfrRoute_InputNotFullyConsumed(uint256 remaining);
    error DexUsdfrRoute_ResidualUsdfr(uint256 remaining);
    error DexUsdfrRoute_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error DexUsdfrRoute_AsyncUnstakeOnly();

    constructor(
        address usdc_,
        address usdfr_,
        address susdfr_,
        address adapter_,
        address authorizedRouter_,
        address authorizedVault_
    ) {
        if (
            usdc_ == address(0) || usdfr_ == address(0) || susdfr_ == address(0) || adapter_ == address(0)
                || authorizedRouter_ == address(0) || authorizedVault_ == address(0)
        ) {
            revert DexUsdfrRoute_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert DexUsdfrRoute_NotAContract(usdc_);
        if (usdfr_.code.length == 0) revert DexUsdfrRoute_NotAContract(usdfr_);
        if (susdfr_.code.length == 0) revert DexUsdfrRoute_NotAContract(susdfr_);
        if (adapter_.code.length == 0) revert DexUsdfrRoute_NotAContract(adapter_);
        if (authorizedRouter_.code.length == 0) revert DexUsdfrRoute_NotAContract(authorizedRouter_);
        if (authorizedVault_.code.length == 0) revert DexUsdfrRoute_NotAContract(authorizedVault_);
        if (IERC4626(susdfr_).asset() != usdfr_) revert DexUsdfrRoute_BindingMismatch();

        usdc = usdc_;
        usdfr = usdfr_;
        susdfr = susdfr_;
        adapter = adapter_;
        authorizedRouter = authorizedRouter_;
        authorizedVault = authorizedVault_;
    }

    function routeKind() external pure override returns (SUSDfrRouteKind) {
        return SUSDfrRouteKind.SecondaryDex;
    }

    /// @inheritdoc ISUSDfrRoute
    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedSusdfrOut, bool available)
    {
        if (usdcIn == 0) return (0, false);
        if (!_isAdapterBoundToSelf()) return (0, false);
        if (_isPausedOrUnreadable(usdfr) || _isPausedOrUnreadable(susdfr)) return (0, false);

        uint256 expectedUsdfrOut = 0;
        bool dexAvail = false;
        try IDexSwapAdapter(adapter).quoteExactIn(usdc, usdfr, usdcIn, routeData) returns (uint256 out_, bool avail_) {
            expectedUsdfrOut = out_;
            dexAvail = avail_;
        } catch {
            return (0, false);
        }
        if (!dexAvail || expectedUsdfrOut == 0) return (0, false);

        // Covers `sUSDfr.paused()`, degenerate share price, and accrual unavailability.
        (bool okMax, bytes memory retMax) = susdfr.staticcall(abi.encodeCall(IERC4626.maxDeposit, (address(this))));
        if (!okMax || retMax.length != 32 || abi.decode(retMax, (uint256)) < expectedUsdfrOut) return (0, false);

        (bool okPrev, bytes memory retPrev) =
            susdfr.staticcall(abi.encodeCall(IERC4626.previewDeposit, (expectedUsdfrOut)));
        if (!okPrev || retPrev.length != 32) return (0, false);
        expectedSusdfrOut = abi.decode(retPrev, (uint256));
        available = expectedSusdfrOut > 0;
    }

    /// @inheritdoc ISUSDfrRoute
    function executeBuy(uint256 usdcIn, uint256 minSusdfrOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualSusdfrOut)
    {
        if (msg.sender != authorizedRouter && msg.sender != authorizedVault) {
            revert DexUsdfrRoute_UnauthorizedCaller(msg.sender);
        }
        if (usdcIn == 0) revert DexUsdfrRoute_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert DexUsdfrRoute_InvalidRecipient();

        uint256 susdfrBefore = IERC20(susdfr).balanceOf(recipient);
        uint256 usdfrBefore = IERC20(usdfr).balanceOf(address(this));

        uint256 usdfrReceived = _swapUsdcToUsdfr(usdcIn, minSusdfrOut, usdfrBefore, routeData);

        IERC20(usdfr).forceApprove(susdfr, usdfrReceived);
        uint256 reportedShares = IERC4626(susdfr).deposit(usdfrReceived, recipient);
        IERC20(usdfr).forceApprove(susdfr, 0);

        uint256 usdfrAfterStake = IERC20(usdfr).balanceOf(address(this));
        if (usdfrAfterStake > usdfrBefore) revert DexUsdfrRoute_ResidualUsdfr(usdfrAfterStake - usdfrBefore);

        uint256 susdfrAfter = IERC20(susdfr).balanceOf(recipient);
        actualSusdfrOut = susdfrAfter > susdfrBefore ? susdfrAfter - susdfrBefore : 0;
        if (actualSusdfrOut < minSusdfrOut || reportedShares < minSusdfrOut) {
            revert DexUsdfrRoute_SlippageExceeded(minSusdfrOut, actualSusdfrOut);
        }
    }

    function _swapUsdcToUsdfr(uint256 usdcIn, uint256 minSusdfrOut, uint256 usdfrBefore, bytes calldata routeData)
        internal
        returns (uint256 usdfrReceived)
    {
        uint256 usdcBefore = IERC20(usdc).balanceOf(address(this));
        uint256 minUsdfrOut = _deriveMinUsdfrOut(minSusdfrOut);

        IERC20(usdc).safeTransferFrom(msg.sender, address(this), usdcIn);
        IERC20(usdc).forceApprove(adapter, usdcIn);
        uint256 reportedUsdfrOut =
            IDexSwapAdapter(adapter).swapExactIn(usdc, usdfr, usdcIn, minUsdfrOut, address(this), routeData);
        IERC20(usdc).forceApprove(adapter, 0);

        uint256 usdcAfter = IERC20(usdc).balanceOf(address(this));
        if (usdcAfter > usdcBefore) revert DexUsdfrRoute_InputNotFullyConsumed(usdcAfter - usdcBefore);

        uint256 usdfrAfterSwap = IERC20(usdfr).balanceOf(address(this));
        usdfrReceived = usdfrAfterSwap > usdfrBefore ? usdfrAfterSwap - usdfrBefore : 0;
        if (usdfrReceived < 1 || reportedUsdfrOut < 1) revert DexUsdfrRoute_SlippageExceeded(minSusdfrOut, 0);
    }

    /// @dev Derives a floor-rounded intermediate USDfr minimum from `minSusdfrOut` (`CRV-ECV-O2-03`).
    function _deriveMinUsdfrOut(uint256 minSusdfrOut) internal view returns (uint256) {
        if (minSusdfrOut == 0) return 1;
        (bool okConv, bytes memory retConv) =
            susdfr.staticcall(abi.encodeCall(IERC4626.convertToAssets, (minSusdfrOut)));
        if (okConv && retConv.length == 32) {
            uint256 derived = abi.decode(retConv, (uint256));
            if (derived > 1) return derived;
        }
        return 1;
    }

    /// @inheritdoc ISUSDfrRoute
    function quoteSell(uint256, bytes calldata) external pure override returns (uint256, bool) {
        return (0, false);
    }

    /// @inheritdoc ISUSDfrRoute
    function executeSell(uint256, uint256, address, bytes calldata) external pure override returns (uint256) {
        revert DexUsdfrRoute_AsyncUnstakeOnly();
    }

    /// @inheritdoc IDexUsdfrSecondaryRoute
    function quoteUsdfrToUsdc(uint256 usdfrIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedUsdcOut, bool available)
    {
        if (usdfrIn == 0) return (0, false);
        if (!_isAdapterBoundToSelf()) return (0, false);
        if (_isPausedOrUnreadable(usdfr)) return (0, false);
        try IDexSwapAdapter(adapter).quoteExactIn(usdfr, usdc, usdfrIn, routeData) returns (uint256 out_, bool avail_) {
            return (out_, avail_);
        } catch {
            return (0, false);
        }
    }

    /// @inheritdoc IDexUsdfrSecondaryRoute
    function executeUsdfrToUsdc(uint256 usdfrIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualUsdcOut)
    {
        if (msg.sender != authorizedVault) revert DexUsdfrRoute_UnauthorizedCaller(msg.sender);
        if (usdfrIn == 0) revert DexUsdfrRoute_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert DexUsdfrRoute_InvalidRecipient();

        uint256 usdfrBefore = IERC20(usdfr).balanceOf(address(this));
        uint256 usdcBefore = IERC20(usdc).balanceOf(recipient);

        IERC20(usdfr).safeTransferFrom(msg.sender, address(this), usdfrIn);
        IERC20(usdfr).forceApprove(adapter, usdfrIn);
        uint256 reportedUsdcOut =
            IDexSwapAdapter(adapter).swapExactIn(usdfr, usdc, usdfrIn, minUsdcOut, recipient, routeData);
        IERC20(usdfr).forceApprove(adapter, 0);

        uint256 usdfrAfter = IERC20(usdfr).balanceOf(address(this));
        if (usdfrAfter > usdfrBefore) revert DexUsdfrRoute_InputNotFullyConsumed(usdfrAfter - usdfrBefore);

        uint256 usdcAfter = IERC20(usdc).balanceOf(recipient);
        actualUsdcOut = usdcAfter > usdcBefore ? usdcAfter - usdcBefore : 0;
        if (actualUsdcOut < minUsdcOut || reportedUsdcOut < minUsdcOut) {
            revert DexUsdfrRoute_SlippageExceeded(minUsdcOut, actualUsdcOut);
        }
    }

    /// @dev Fail-closed caller binding check (`CRV-ECV-O2-01`): prevents unbound (`address(0)`) or
    ///      misbound adapters from advertising executable quotes that would revert on execution.
    function _isAdapterBoundToSelf() internal view returns (bool) {
        (bool ok, bytes memory ret) = adapter.staticcall(abi.encodeWithSignature("authorizedCaller()"));
        return ok && ret.length == 32 && abi.decode(ret, (address)) == address(this);
    }

    function _isPausedOrUnreadable(address target) internal view returns (bool) {
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeCall(IPausableModule.paused, ()));
        return !ok || ret.length != 32 || abi.decode(ret, (bool));
    }
}
