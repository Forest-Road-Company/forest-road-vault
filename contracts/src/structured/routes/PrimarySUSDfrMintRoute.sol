// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IComplianceRegistry} from "../../interfaces/IComplianceRegistry.sol";
import {IImpairmentSource} from "../../interfaces/IImpairmentSource.sol";
import {IMintRedeemController, IPausableModule} from "../../interfaces/IMintRedeemController.sol";
import {IsUSDfr} from "../../interfaces/IsUSDfr.sol";
import {ISUSDfrRoute, SUSDfrRouteKind} from "../interfaces/IBestExecutionRoute.sol";

/// @title PrimarySUSDfrMintRoute
/// @notice Primary 1:1 `USDC -> USDfr -> sUSDfr` route for `BestExecutionRouter`.
/// @dev Mirrors Forest Road Vault's primary mint+stake path. Requires this route address to be
///      KYC-allowlisted in `ComplianceRegistry` (fails closed with `available = false` in quotes
///      when not allowlisted, paused, under-backed, or holding unresolved past-due exposure).
///      Primary `sUSDfr` exit is asynchronous via `RedemptionQueue` directly from `EquityCarryVault`,
///      so `quoteSell` returns `(0, false)` and `executeSell` reverts loudly.
contract PrimarySUSDfrMintRoute is ISUSDfrRoute {
    using SafeERC20 for IERC20;

    uint256 internal constant USDC_TO_WAD = 1e12;

    address public immutable override usdc;
    address public immutable usdfr;
    address public immutable override susdfr;
    IMintRedeemController public immutable controller;
    IComplianceRegistry public immutable compliance;
    address public immutable reserves;
    /// @notice Sole router authorized to invoke `executeBuy` (preserves ADR-0011 primary mint KYC boundary).
    address public immutable authorizedCaller;

    error PrimaryRoute_ZeroAddress();
    error PrimaryRoute_NotAContract(address target);
    error PrimaryRoute_UnauthorizedCaller(address caller);
    error PrimaryRoute_BindingMismatch();
    error PrimaryRoute_ZeroAmount();
    error PrimaryRoute_InvalidRecipient();
    error PrimaryRoute_Unavailable();
    error PrimaryRoute_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error PrimaryRoute_AsyncRedeemOnly();

    constructor(address controller_, address susdfr_, address authorizedCaller_) {
        if (controller_ == address(0) || susdfr_ == address(0) || authorizedCaller_ == address(0)) {
            revert PrimaryRoute_ZeroAddress();
        }
        if (controller_.code.length == 0) revert PrimaryRoute_NotAContract(controller_);
        if (susdfr_.code.length == 0) revert PrimaryRoute_NotAContract(susdfr_);
        if (authorizedCaller_.code.length == 0) revert PrimaryRoute_NotAContract(authorizedCaller_);

        (address usdfr_, address compliance_, address reserves_) = IMintRedeemController(controller_).modules();
        if (usdfr_ == address(0) || compliance_ == address(0) || reserves_ == address(0)) {
            revert PrimaryRoute_BindingMismatch();
        }
        if (IERC4626(susdfr_).asset() != usdfr_) revert PrimaryRoute_BindingMismatch();

        // Read reserve's canonical USDC token via low-level view.
        (bool ok, bytes memory ret) = reserves_.staticcall(abi.encodeWithSignature("usdc()"));
        if (!ok || ret.length != 32) revert PrimaryRoute_BindingMismatch();
        address usdc_ = abi.decode(ret, (address));
        if (usdc_ == address(0) || usdc_.code.length == 0) revert PrimaryRoute_BindingMismatch();

        usdc = usdc_;
        usdfr = usdfr_;
        susdfr = susdfr_;
        controller = IMintRedeemController(controller_);
        compliance = IComplianceRegistry(compliance_);
        reserves = reserves_;
        authorizedCaller = authorizedCaller_;
    }

    function routeKind() external pure override returns (SUSDfrRouteKind) {
        return SUSDfrRouteKind.PrimaryMint;
    }

    function quoteBuy(uint256 usdcIn, bytes calldata)
        external
        view
        override
        returns (uint256 expectedSusdfrOut, bool available)
    {
        if (usdcIn == 0) return (0, false);
        uint256 usdfrIn = usdcIn * USDC_TO_WAD;
        if (!_isMintAvailable(usdfrIn)) return (0, false);

        (bool ok, bytes memory ret) = susdfr.staticcall(abi.encodeCall(IERC4626.previewDeposit, (usdfrIn)));
        if (!ok || ret.length != 32) return (0, false);
        expectedSusdfrOut = abi.decode(ret, (uint256));
        available = expectedSusdfrOut > 0;
    }

    function executeBuy(uint256 usdcIn, uint256 minSusdfrOut, address recipient, bytes calldata)
        external
        override
        returns (uint256 actualSusdfrOut)
    {
        if (msg.sender != authorizedCaller) revert PrimaryRoute_UnauthorizedCaller(msg.sender);
        if (usdcIn == 0) revert PrimaryRoute_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert PrimaryRoute_InvalidRecipient();
        if (!_isMintAvailable(usdcIn * USDC_TO_WAD)) revert PrimaryRoute_Unavailable();

        IERC20(usdc).safeTransferFrom(msg.sender, address(this), usdcIn);
        IERC20(usdc).forceApprove(address(controller), usdcIn);
        uint256 usdfrOut = controller.mint(usdcIn);
        IERC20(usdc).forceApprove(address(controller), 0);

        IERC20(usdfr).forceApprove(susdfr, usdfrOut);
        uint256 balBefore = IERC20(susdfr).balanceOf(recipient);
        IERC4626(susdfr).deposit(usdfrOut, recipient);
        IERC20(usdfr).forceApprove(susdfr, 0);

        actualSusdfrOut = IERC20(susdfr).balanceOf(recipient) - balBefore;
        if (actualSusdfrOut < minSusdfrOut) revert PrimaryRoute_SlippageExceeded(minSusdfrOut, actualSusdfrOut);
    }

    function quoteSell(uint256, bytes calldata) external pure override returns (uint256, bool) {
        return (0, false);
    }

    function executeSell(uint256, uint256, address, bytes calldata) external pure override returns (uint256) {
        revert PrimaryRoute_AsyncRedeemOnly();
    }

    function _isMintAvailable(uint256 usdfrIn) internal view returns (bool) {
        if (!compliance.isAllowed(address(this)) || compliance.isJurisdictionBlocked(address(this))) return false;
        if (IPausableModule(usdfr).paused()) return false;
        if (IPausableModule(susdfr).paused()) return false;
        if (IPausableModule(address(controller)).paused()) return false;
        if (IPausableModule(reserves).paused()) return false;

        // Fail closed if ReserveManager reports any unratified/live idle USDC custody shortfall.
        (bool okShort, bytes memory retShort) = reserves.staticcall(abi.encodeWithSignature("idleCustodyShortfall()"));
        if (!okShort || retShort.length != 32 || abi.decode(retShort, (uint256)) != 0) return false;

        // Covers `sUSDfr.paused()`, `_isDegenerate()`, and `!VaultAccrualLib.available()`.
        (bool okMax, bytes memory retMax) = susdfr.staticcall(abi.encodeCall(IERC4626.maxDeposit, (address(this))));
        if (!okMax || retMax.length != 32 || abi.decode(retMax, (uint256)) < usdfrIn) return false;

        (bool okBack, bytes memory retBack) =
            address(controller).staticcall(abi.encodeCall(IMintRedeemController.backingInvariantHolds, ()));
        if (!okBack || retBack.length != 32 || !abi.decode(retBack, (bool))) return false;

        address imp = IsUSDfr(susdfr).impairmentSource();
        if (imp != address(0)) {
            (bool okImp, bytes memory retImp) =
                imp.staticcall(abi.encodeCall(IImpairmentSource.unresolvedPastDueExposure, ()));
            if (!okImp || retImp.length != 32 || abi.decode(retImp, (uint256)) != 0) return false;
        }
        return true;
    }
}
