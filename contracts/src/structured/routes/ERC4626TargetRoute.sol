// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {ITargetAssetRoute, TargetRouteKind} from "../interfaces/IBestExecutionRoute.sol";

/// @title ERC4626TargetRoute
/// @notice Stateless `ITargetAssetRoute` adapter for allocating borrowed `USDC` into a
///         Sentora-curated Ethereum MetaMorpho / ERC-4626 vault (or any canonical USDC ERC-4626 vault).
/// @dev Queries `maxDeposit(vault)` and `maxRedeem(vault)` directly against the ERC-4626 vault,
///      executes `redeem(sharesIn, recipient, vault)` directly with `owner = vault` so `quoteSell`
///      and `executeSell` operate on the exact same ERC-4626 owner even on permissioned /
///      non-transferable ERC-4626 vaults (`CRV-ECV-04(a)`), and restricts execution strictly to
///      `authorizedCaller` (`BestExecutionRouter`, `CRV-ECV-I3`).
contract ERC4626TargetRoute is ITargetAssetRoute {
    using SafeERC20 for IERC20;

    address public immutable override usdc;
    address public immutable override targetAsset;
    address public immutable vault;
    address public immutable authorizedCaller;

    error ERC4626Route_ZeroAddress();
    error ERC4626Route_NotAContract(address target);
    error ERC4626Route_UnauthorizedCaller(address caller);
    error ERC4626Route_AssetMismatch();
    error ERC4626Route_ZeroAmount();
    error ERC4626Route_InvalidRecipient();
    error ERC4626Route_SlippageExceeded(uint256 minOut, uint256 actualOut);

    constructor(address usdc_, address targetVault_, address vault_, address authorizedCaller_) {
        if (
            usdc_ == address(0) || targetVault_ == address(0) || vault_ == address(0) || authorizedCaller_ == address(0)
        ) {
            revert ERC4626Route_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert ERC4626Route_NotAContract(usdc_);
        if (targetVault_.code.length == 0) revert ERC4626Route_NotAContract(targetVault_);
        if (authorizedCaller_.code.length == 0) revert ERC4626Route_NotAContract(authorizedCaller_);
        if (IERC4626(targetVault_).asset() != usdc_) revert ERC4626Route_AssetMismatch();

        usdc = usdc_;
        targetAsset = targetVault_;
        vault = vault_;
        authorizedCaller = authorizedCaller_;
    }

    function routeKind() external pure override returns (TargetRouteKind) {
        return TargetRouteKind.ERC4626Vault;
    }

    function quoteBuy(uint256 usdcIn, bytes calldata)
        external
        view
        override
        returns (uint256 expectedSharesOut, bool available)
    {
        if (usdcIn == 0) return (0, false);
        if (IERC4626(targetAsset).maxDeposit(vault) < usdcIn) return (0, false);
        expectedSharesOut = IERC4626(targetAsset).previewDeposit(usdcIn);
        available = expectedSharesOut > 0;
    }

    function executeBuy(uint256 usdcIn, uint256 minSharesOut, address recipient, bytes calldata)
        external
        override
        returns (uint256 actualSharesOut)
    {
        if (msg.sender != authorizedCaller) revert ERC4626Route_UnauthorizedCaller(msg.sender);
        if (usdcIn == 0) revert ERC4626Route_ZeroAmount();
        if (recipient != vault) revert ERC4626Route_InvalidRecipient();

        uint256 outBefore = IERC20(targetAsset).balanceOf(recipient);
        IERC20(usdc).safeTransferFrom(msg.sender, address(this), usdcIn);
        IERC20(usdc).forceApprove(targetAsset, usdcIn);
        IERC4626(targetAsset).deposit(usdcIn, recipient);
        IERC20(usdc).forceApprove(targetAsset, 0);

        actualSharesOut = IERC20(targetAsset).balanceOf(recipient) - outBefore;
        if (actualSharesOut < minSharesOut) revert ERC4626Route_SlippageExceeded(minSharesOut, actualSharesOut);
    }

    /// @dev Checks target vault liquidity and permission via `maxRedeem(vault)`, matching `executeSell`'s
    ///      `owner = vault` redemption call (`CRV-ECV-04(a)`).
    function quoteSell(uint256 sharesIn, bytes calldata)
        external
        view
        override
        returns (uint256 expectedUsdcOut, bool available)
    {
        if (sharesIn == 0) return (0, false);
        if (IERC4626(targetAsset).maxRedeem(vault) < sharesIn) return (0, false);
        expectedUsdcOut = IERC4626(targetAsset).previewRedeem(sharesIn);
        available = expectedUsdcOut > 0;
    }

    /// @dev Redeems directly from `owner = vault` using `vault`'s scoped ERC-20 allowance so
    ///      permissioned ERC-4626 vaults evaluate `owner == vault` identically to `maxRedeem(vault)`.
    function executeSell(uint256 sharesIn, uint256 minUsdcOut, address recipient, bytes calldata)
        external
        override
        returns (uint256 actualUsdcOut)
    {
        if (msg.sender != authorizedCaller) revert ERC4626Route_UnauthorizedCaller(msg.sender);
        if (sharesIn == 0) revert ERC4626Route_ZeroAmount();
        if (recipient != vault) revert ERC4626Route_InvalidRecipient();

        uint256 outBefore = IERC20(usdc).balanceOf(recipient);
        IERC4626(targetAsset).redeem(sharesIn, recipient, vault);

        actualUsdcOut = IERC20(usdc).balanceOf(recipient) - outBefore;
        if (actualUsdcOut < minUsdcOut) revert ERC4626Route_SlippageExceeded(minUsdcOut, actualUsdcOut);
    }
}
