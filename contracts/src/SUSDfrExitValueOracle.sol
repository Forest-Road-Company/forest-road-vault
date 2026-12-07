// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice The sUSDfr vault surface this oracle reads.
interface IExitValueVault {
    /// @notice USDfr paid for `shares` on exit, at the vault's conservative redemption NAV.
    function previewRedeem(uint256 shares) external view returns (uint256);
    /// @notice USDfr value of `shares` at the realized NAV, before any declared mark.
    function convertToAssets(uint256 shares) external view returns (uint256);
    /// @notice The source of the vault's declared-but-unrealized senior impairment.
    function impairmentSource() external view returns (address);
    /// @notice The vault's underlying asset (USDfr).
    function asset() external view returns (address);
    /// @notice Share decimals (24: an 18-decimal asset plus the vault's 6-decimal offset).
    function decimals() external view returns (uint8);
    /// @notice The reserve the vault is permanently bound to for continuous accrual.
    function accrualReserve() external view returns (address);
}

/// @notice The MintRedeemController surface this oracle reads.
interface IUSDfrBackingSource {
    /// @notice Economic USDfr supply, including earned claims not yet minted.
    function totalUSDfr() external view returns (uint256);
    /// @notice Backing net of any USDC missing from custody and of recognized principal impairment.
    function recognizedBackingValue() external view returns (uint256);
    /// @notice Whether recognized backing covers the economic supply. Reverts
    ///         `Controller_ViewUnavailableMidTransition` while the controller is mid-operation.
    function backingInvariantHolds() external view returns (bool);
    /// @notice The controller's USDfr, compliance and reserve modules.
    function modules() external view returns (address usdfr, address compliance, address reserves);
}

/// @notice The ReserveManager surface this oracle reads.
interface IReserveCustody {
    /// @notice The USDC token the reserve custodies.
    function usdc() external view returns (address);
    /// @notice USDC missing from custody against the idle ledger, in 18-decimal USDfr units.
    function idleCustodyShortfall() external view returns (uint256);
    /// @notice The standing custody-loss arm, if any.
    function reserveLossArm()
        external
        view
        returns (uint256 armId, uint256 incidentId, bytes32 evidenceHash, bool armsEnabled);
    /// @notice The custody incident governance has ratified and opened, if any.
    function activeReserveLossIncident() external view returns (uint256 incidentId, bytes32 evidenceHash);
    /// @notice The controller whose losses the reserve settles.
    function lossController() external view returns (address);
    /// @notice The modules the reserve's continuous accrual is bound to.
    function accrualModules()
        external
        view
        returns (
            address token,
            address controller,
            address vault,
            address waterfall,
            address bridge,
            address registry,
            address defaultManager
        );
}

/// @notice The loan-token surface this oracle reads.
interface ILoanTokenDecimals {
    /// @notice Token decimals.
    function decimals() external view returns (uint8);
}

/// @title SUSDfrExitValueOracle - Morpho Blue price of sUSDfr collateral in USDC, at exit value
/// @notice Prices one sUSDfr at what leaving through the protocol pays, never at the realized
///         (entry) NAV that Morpho's standard ERC-4626 oracle reads (Forest Road decision,
///         28 September 2026). The price is the smaller of two views:
///
///         - EXIT VALUE: the vault's own conservative redemption NAV (`previewRedeem`). It
///           carries every declared default at once, net of the curator first-loss and sGROVE
///           capital that stands ahead of sUSDfr, and values USDfr at par because the loss
///           cascade reaches unstaked USDfr only after the vault is exhausted (ADR-0034 X).
///         - BACKING FLOOR: the realized NAV times recognized backing over economic supply. It
///           binds only when backing is short for a reason the vault cannot see, which is a
///           PROVISIONAL `recognizePrincipalImpairment` on a facility that was never declared;
///           there the runbook's intended outcome is a sub-par exit with all capital at risk
///           (docs/MAINNET_LAUNCH_RUNBOOK.md section 7.5.2).
///
///         WHY THE SMALLER, NEVER THE PRODUCT. A declared facility that also carries the
///         runbook's reserve mark is short at the reserve by the full mark, while the vault has
///         already netted its senior share. Multiplying the two views counted that one loss twice:
///         on a mainnet fork a zero-recovery USD 1 million tranche read 0.6295 against a correct
///         0.7822, and a ready timelock mark is executable by anyone, so a liquidator could bundle
///         it with liquidations. The smaller of the two views applies the larger haircut once.
///
///         The contract is immutable, roleless and holds nothing. The constructor accepts only
///         this vault's 24-decimal share priced in the reserve's USDC, only a vault, reserve and
///         controller that are bound to one another (not merely consistent: a stale or shadow
///         controller over the same USDfr would lose the custody and backing checks for the life
///         of the market), and only a first price within 1% of the entry value. Morpho markets are
///         permissionless, so anyone can still name this oracle in a market of their own.
/// @dev Morpho's `IOracle.price()` is the price of one base unit of collateral in base units of
///      the loan token, scaled by 1e36. One sUSDfr is 1e24 base units and one USDC 1e6, so for a
///      USDC value `v` (18-decimal fixed point) of one sUSDfr, `price = v * 1e6 * 1e36 / (1e18 *
///      1e24) = v`. Today that is about 1.0088e18.
///
///      FAIL-CLOSED STATES. `price()` reverts, so Morpho refuses borrows, liquidations and
///      withdrawals from indebted positions, while:
///      - a custody incident is open: USDC is missing from custody, or a custody-loss arm stands
///        unratified. These are the two states in which the controller closes user redemptions
///        (`_requireCustodiedReserve`) or suspends its redemption quotes (`_unratifiedArm`), and
///        this oracle tests them the same way. The vault cannot see a custody loss until the
///        cascade allocates it, and a pro-rata guess is wrong in both directions (too low while
///        junior capital would absorb it, too high once it would reach the vault). A principal-
///        impairment mark, or any other shortfall of recorded backing, is not an incident: the
///        backing floor prices it;
///      - the vault has no impairment source, which would silently turn exit value into entry
///        value while defaults are pending;
///      - the controller is mid-operation (audit R18: its gated composite `backingInvariantHolds()`
///        answers before the raw supply and backing reads are taken);
///      - any source itself reverts.
///      Supplying collateral and repaying work in every one of these states.
///
///      `MintRedeemController.previewRedeem` was rejected as the USDfr leg: it quotes zero under
///      any guardian pause, and it understates redemptions that junior capital pays at par.
contract SUSDfrExitValueOracle {
    /// @notice One sUSDfr in base units.
    uint256 public constant ONE_SHARE = 1e24;
    /// @dev How far the first price may sit from the entry value, in basis points. A wiring check,
    ///      not a health gate: a correctly wired oracle prices near the entry value and a wrongly
    ///      wired one reads far away or zero, but a book about to step down still passes (a payment
    ///      unpaid inside its grace period, an assessment about to lapse), and a correct wiring is
    ///      refused once a late leg's mark has moved the price by more than 1%. The book's health
    ///      is a precondition of the Phase 5 scripts instead (Corrovera, MORPHO-33).
    uint256 private constant DEPLOYMENT_BAND_BPS = 100;

    /// @notice The sUSDfr vault.
    IExitValueVault public immutable vault;
    /// @notice The MintRedeemController whose backing values USDfr in USDC.
    IUSDfrBackingSource public immutable controller;
    /// @notice The controller's ReserveManager, read for its custody-incident state.
    IReserveCustody public immutable reserves;
    /// @notice The reserve's USDC, the only loan token this price is scaled for.
    address public immutable loanToken;

    /// @notice A constructor argument was the zero address.
    error ExitValueOracle_ZeroAddress();
    /// @notice A constructor argument, or the controller's reserve, has no deployed code.
    /// @param target The address without code.
    error ExitValueOracle_NoCode(address target);
    /// @notice The vault's shares do not have the 24 decimals the scaling assumes.
    /// @param decimals The vault's reported share decimals.
    error ExitValueOracle_ShareDecimals(uint8 decimals);
    /// @notice The loan token does not have the 6 decimals the scaling assumes.
    /// @param decimals The loan token's reported decimals.
    error ExitValueOracle_LoanDecimals(uint8 decimals);
    /// @notice The vault's asset is not the controller's USDfr.
    /// @param vaultAsset What the vault reports as its asset.
    /// @param usdfr What the controller reports as USDfr.
    error ExitValueOracle_AssetMismatch(address vaultAsset, address usdfr);
    /// @notice The loan token is not the USDC the controller's reserve custodies.
    /// @param loanToken The loan token supplied.
    /// @param usdc The reserve's USDC.
    error ExitValueOracle_LoanTokenMismatch(address loanToken, address usdc);
    /// @notice The vault has no impairment source, so its exit value would equal entry value.
    error ExitValueOracle_NoImpairmentSource();
    /// @notice A custody incident is open, so no exit value can be computed until it is ratified.
    /// @param shortfall USDC missing from custody, in 18-decimal units.
    /// @param unratifiedArmId The custody-loss arm awaiting ratification, or zero.
    error ExitValueOracle_CustodyIncidentOpen(uint256 shortfall, uint256 unratifiedArmId);
    /// @notice The vault is not bound to the controller's reserve for continuous accrual.
    /// @param vaultReserve The reserve the vault is bound to.
    /// @param reserves The controller's reserve.
    error ExitValueOracle_VaultNotBound(address vaultReserve, address reserves);
    /// @notice The controller's reserve accrues for a different vault.
    /// @param reserveVault The vault the reserve is bound to.
    /// @param vault The vault supplied.
    error ExitValueOracle_ReserveVaultMismatch(address reserveVault, address vault);
    /// @notice The controller's reserve settles losses for a different controller.
    /// @param lossController The reserve's loss controller.
    /// @param controller The controller supplied.
    error ExitValueOracle_LossControllerMismatch(address lossController, address controller);
    /// @notice The first price is zero or more than 1% from the entry value: the sources are not
    ///         the protocol's own, or a mark or loss already moves the price. Passing this check
    ///         does not show the book is healthy (see `DEPLOYMENT_BAND_BPS`).
    /// @param price The first price.
    /// @param entryValue The vault's entry value of one sUSDfr.
    error ExitValueOracle_UnhealthyAtDeployment(uint256 price, uint256 entryValue);

    /// @param vault_ The sUSDfr vault.
    /// @param controller_ The MintRedeemController for the vault's USDfr.
    /// @param loanToken_ The Morpho market's loan token: the reserve's USDC.
    /// @dev Prices once before returning, so a deployment against sources that cannot answer, or
    ///      that answer far from the entry value, fails.
    constructor(address vault_, address controller_, address loanToken_) {
        if (vault_ == address(0) || controller_ == address(0) || loanToken_ == address(0)) {
            revert ExitValueOracle_ZeroAddress();
        }
        if (vault_.code.length == 0) revert ExitValueOracle_NoCode(vault_);
        if (controller_.code.length == 0) revert ExitValueOracle_NoCode(controller_);
        if (loanToken_.code.length == 0) revert ExitValueOracle_NoCode(loanToken_);

        uint8 shareDecimals = IExitValueVault(vault_).decimals();
        if (shareDecimals != 24) revert ExitValueOracle_ShareDecimals(shareDecimals);
        uint8 loanDecimals = ILoanTokenDecimals(loanToken_).decimals();
        if (loanDecimals != 6) revert ExitValueOracle_LoanDecimals(loanDecimals);
        (address usdfr,, address reserves_) = IUSDfrBackingSource(controller_).modules();
        address vaultAsset = IExitValueVault(vault_).asset();
        if (vaultAsset != usdfr) revert ExitValueOracle_AssetMismatch(vaultAsset, usdfr);
        if (reserves_.code.length == 0) revert ExitValueOracle_NoCode(reserves_);
        address usdc = IReserveCustody(reserves_).usdc();
        if (loanToken_ != usdc) revert ExitValueOracle_LoanTokenMismatch(loanToken_, usdc);
        // The binding is checked from both sides: the vault names the reserve, and the reserve
        // names the vault and the controller. Only governance can set any of them.
        address vaultReserve = IExitValueVault(vault_).accrualReserve();
        if (vaultReserve != reserves_) revert ExitValueOracle_VaultNotBound(vaultReserve, reserves_);
        (,, address reserveVault,,,,) = IReserveCustody(reserves_).accrualModules();
        if (reserveVault != vault_) revert ExitValueOracle_ReserveVaultMismatch(reserveVault, vault_);
        address lossController = IReserveCustody(reserves_).lossController();
        if (lossController != controller_) revert ExitValueOracle_LossControllerMismatch(lossController, controller_);

        vault = IExitValueVault(vault_);
        controller = IUSDfrBackingSource(controller_);
        reserves = IReserveCustody(reserves_);
        loanToken = loanToken_;
        uint256 first = _price();
        uint256 entry = IExitValueVault(vault_).convertToAssets(ONE_SHARE);
        uint256 band = entry * DEPLOYMENT_BAND_BPS / 10_000;
        if (first == 0 || first + band < entry || first > entry + band) {
            revert ExitValueOracle_UnhealthyAtDeployment(first, entry);
        }
    }

    /// @notice The Morpho Blue price of one base unit of sUSDfr in base units of USDC, scaled by
    ///         1e36. Numerically, the USDC exit value of one whole sUSDfr in 18-decimal fixed point.
    /// @return The price Morpho uses for borrowing power and liquidation.
    function price() external view returns (uint256) {
        return _price();
    }

    /// @dev The smaller of the exit value and, while backing is short, the backing floor.
    function _price() private view returns (uint256 value) {
        uint256 shortfall = reserves.idleCustodyShortfall();
        uint256 armId = _unratifiedArm();
        if (shortfall != 0 || armId != 0) revert ExitValueOracle_CustodyIncidentOpen(shortfall, armId);
        if (vault.impairmentSource() == address(0)) revert ExitValueOracle_NoImpairmentSource();

        value = vault.previewRedeem(ONE_SHARE);
        // Reverts mid-operation (audit R18). When it answers false the supply exceeds the backing,
        // so the supply is non-zero and the division below is safe.
        if (controller.backingInvariantHolds()) return value;
        uint256 floor =
            Math.mulDiv(vault.convertToAssets(ONE_SHARE), controller.recognizedBackingValue(), controller.totalUSDfr());
        if (floor < value) value = floor;
    }

    /// @dev The standing custody-loss arm whose incident governance has not yet opened, or zero:
    ///      the controller's own `_unratifiedArm` test.
    function _unratifiedArm() private view returns (uint256 armId) {
        uint256 armIncidentId;
        (armId, armIncidentId,,) = reserves.reserveLossArm();
        if (armId == 0) return 0;
        (uint256 openIncidentId,) = reserves.activeReserveLossIncident();
        if (openIncidentId == armIncidentId) return 0;
    }
}
