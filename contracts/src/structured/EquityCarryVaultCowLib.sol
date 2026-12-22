// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {ICowOrderEscrow} from "./interfaces/ICowOrderEscrow.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IMorphoBlue, MorphoMarketParams, MorphoMarketState, MorphoPosition} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVaultCowLib
/// @notice External linked `DELEGATECALL` library for `EquityCarryVault` managing vault-native
///         CoW Protocol single pre-sign orders (`numParts == 1`) AND native `ComposableCoW` multi-part
///         TWAP orders (`numParts in [2..24]`) via an isolated `CowOrderEscrow`.
library EquityCarryVaultCowLib {
    using SafeERC20 for IERC20;

    bytes32 internal constant DEFAULT_ADMIN_ROLE = bytes32(0);
    bytes32 internal constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 internal constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 internal constant BPS = EquityCarryVaultMath.BPS;
    uint256 internal constant MORPHO_VIRTUAL_SHARES = 1e6;
    uint256 internal constant MORPHO_VIRTUAL_ASSETS = 1;
    uint32 internal constant MIN_COW_PART_DURATION = 5 minutes;
    uint32 internal constant MAX_COW_PART_DURATION = 2 hours;
    uint32 internal constant MAX_COW_TOTAL_DURATION = 24 hours;
    /// @dev Maximum total CoW order/TWAP window permitted for `GUARDIAN_ROLE` (automated risk keeper),
    ///      preventing a compromised guardian key from parking vault target tokens in long orders (`COW-04`/`COW-07`).
    uint32 internal constant MAX_GUARDIAN_COW_DURATION = 1 hours;
    uint16 internal constant MAX_TWAP_PARTS = 24;
    /// @dev +5% cap above spot oracle on credited BUY surplus / pre-reconcile NAV so unsolicited escrow
    ///      donations cannot inflate `trackedTargetBalance` or NAV while allowing generous solver surplus.
    uint256 internal constant MAX_COW_SURPLUS_BPS = 500;
    /// @dev +20% pre-reconcile USDC NAV / guardian emergency limit cap when live equity feed is unavailable.
    uint256 internal constant EMERGENCY_SELL_SURPLUS_BPS = 2_000;
    /// @dev Dust floor (`$1.00`) and NAV-relative materiality threshold (`10 bps = 0.10%` of live active NAV) for
    ///      `reservedTargetSurplus` across share-pricing steps (`R3-02`, `R3-03`, `COWFC-04`, `F-01`): prevents
    ///      low-cost third-party escrow-donation griefing (`>$1,000` permanently gifted to LPs on a `$1M` vault)
    ///      while still blocking every material unadopted surplus, stock split, or emergency-cleanup recovery
    ///      (or `> 100 wei` if the equity oracle is temporarily down).
    uint256 internal constant MAX_RESERVED_SURPLUS_DUST_USDC = 1e6;
    uint256 internal constant MAX_RESERVED_SURPLUS_NAV_BPS = 10;
    uint256 internal constant MAX_RESERVED_SURPLUS_ORACLE_DOWN_WEI = 100;

    struct OpenOrderCtx {
        address escrowAddr;
        bool isBuy;
        uint256 effectiveSell;
        uint256 effMinOut;
        uint256 maxCredited;
        uint32 partDuration;
        uint16 numParts;
        bool repayMorphoOnSettle;
        bytes32 appData;
    }

    struct Deps {
        IERC20 usdc;
        IERC20 targetAsset;
        IMorphoBlue morpho;
        bytes32 morphoMarketId;
        IEquityCarryOracle oracle;
        IComplianceRegistry compliance;
    }

    event CowOrderEscrowUpdated(address indexed oldEscrow, address indexed newEscrow);
    event CowOrderOpened(
        bytes32 indexed orderId,
        bool indexed isBuy,
        uint16 numParts,
        uint256 sellAmount,
        uint256 minBuyAmount,
        uint32 partDuration,
        uint32 validTo,
        bytes32 appData,
        bool repayMorphoOnSettle
    );
    event CowOrderReconciled(
        bytes32 indexed orderId,
        bool indexed isBuy,
        bool fullyFilled,
        uint256 filledSellAmount,
        uint256 totalSellAmount,
        uint256 targetCredited,
        uint256 usdcRepaid
    );
    event CowOrderEmergencyCleared(
        bytes32 indexed orderId, bool indexed isBuy, uint256 filledSellAmount, uint256 totalSellAmount
    );
    event CowOrderEmergencyCleanupCompleted(address indexed escrow, uint256 targetReserved, uint256 usdcRepaid);
    event CowDetachedEscrowWrittenOff(address indexed escrow);
    event ReservedTargetSurplusReleased(uint256 amount, uint256 remainingReserved);

    error ECV_ZeroAmount();
    error ECV_NotAContract(address target);
    error ECV_VaultNotKycAllowed();
    error ECV_CreditExitUnhealthy();
    error ECV_DepositsPaused();
    error ECV_MaxOpenLtvExceeded(uint256 ltvBps, uint16 maxAllowedBps);
    error ECV_BorrowRateTooHigh(uint256 borrowRateBps, uint16 maxAllowedBps);
    error ECV_RebalanceNotNeeded(uint256 ltvBps, uint256 borrowRateBps);
    error ECV_RedeemEpochUnwinding();
    error ECV_InsufficientTargetBalance(uint256 requested, uint256 available);
    error ECV_UnauthorizedPauseCaller(address caller);
    error ECV_CowOrderActive();
    error ECV_NoCowOrderActive();
    error ECV_CowEscrowNotConfigured();
    error ECV_InvalidCowDuration(uint32 duration);
    error ECV_InvalidCowParts(uint16 numParts);
    error ECV_InvalidCowEscrowBinding();
    error ECV_CowMinOutTooHigh(uint256 minUsdcOut, uint256 maxAllowed);
    error ECV_CowCancelNotAllowed();
    error ECV_CowEmergencyCleanupPending();
    error ECV_ReservedTargetSurplusRemains(uint256 reservedSurplus);

    function _deps() internal view returns (Deps memory) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.ModuleBindings storage b = s.bindings;
        return Deps({
            usdc: IERC20(b.usdc),
            targetAsset: IERC20(b.targetAsset),
            morpho: IMorphoBlue(b.morpho),
            morphoMarketId: b.morphoMarketId,
            oracle: IEquityCarryOracle(b.oracle),
            compliance: IComplianceRegistry(s.compliance)
        });
    }

    /// @notice Shared gate ensuring neither an active CoW order nor an incomplete emergency cleanup blocks
    ///         administrative asset accounting (`adoptTargetRebase`, `sweepUntrackedDonation`) (`CRV-ECV-COW-FC1-01`).
    function requireNoCowOrderOrPendingCleanup() external view {
        _requireNoCowOrderOrPendingCleanup(EquityCarryVaultMath.vaultStorage());
    }

    /// @notice Shared gate for every share-pricing step (deposit settlement, fee crystallization, redeem unwind start,
    ///         and redeem finalization): enforces no active CoW order, no pending emergency cleanup, AND no material
    ///         unadopted `reservedTargetSurplus` above `max($1, 10 bps of active NAV)` (`R3-02`, `R3-03`, `F-01`).
    function requireSharePricingReady() external view {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        _requireNoCowOrderOrPendingCleanup(s);
        uint256 reserved = s.reservedTargetSurplus;
        if (reserved > 0) {
            uint256 reservedUsdc;
            try IEquityCarryOracle(s.bindings.oracle).targetToUsdc(reserved) returns (uint256 valUsdc) {
                reservedUsdc = valUsdc;
            } catch {
                if (reserved > MAX_RESERVED_SURPLUS_ORACLE_DOWN_WEI) {
                    revert ECV_ReservedTargetSurplusRemains(reserved);
                }
                return;
            }
            uint256 maxAllowedUsdc = MAX_RESERVED_SURPLUS_DUST_USDC;
            (bool navOk, bytes memory navData) =
                address(this).staticcall(abi.encodeWithSignature("activeNetAssetValueUsdc()"));
            if (navOk && navData.length >= 32) {
                uint256 navRelativeUsdc = Math.mulDiv(abi.decode(navData, (uint256)), MAX_RESERVED_SURPLUS_NAV_BPS, BPS);
                if (navRelativeUsdc > maxAllowedUsdc) maxAllowedUsdc = navRelativeUsdc;
            }
            if (reservedUsdc > maxAllowedUsdc) {
                revert ECV_ReservedTargetSurplusRemains(reserved);
            }
        }
    }

    function _requireNoCowOrderOrPendingCleanup(EquityCarryVaultMath.Layout storage s) internal view {
        if (s.cowOrder.active) revert ECV_CowOrderActive();
        address escrowAddr = s.cowOrderEscrow;
        if (escrowAddr != address(0) && ICowOrderEscrow(escrowAddr).hasPendingCleanup()) {
            revert ECV_CowEmergencyCleanupPending();
        }
    }

    /// @notice Binds, rotates, or clears (`address(0)`) the vault's `CowOrderEscrow` when no order is active,
    ///         flushing any idle `usdc`/`targetAsset` from `oldEscrow` back to `vault` (`CRV-ECV-COW-FC2-06`).
    ///         Allows `DEFAULT_ADMIN_ROLE` to detach a permanently frozen `pendingCleanup` escrow strictly to
    ///         `address(0)` while `depositsPaused == true` (`R3-01`, `F-02`), recording `detachedPendingEscrow` so
    ///         existing LPs can unwind/redeem while deposits stay closed until `reconcileCowOrder(true)` recovers it
    ///         through the normal vault path or admin explicitly writes it off at `totalSupply() == 0` via a second
    ///         `setCowOrderEscrow(address(0))`. Also supports tolerant unbind of a legacy escrow lacking
    ///         `hasPendingCleanup()` strictly to `address(0)` (`R3-06`).
    function setCowOrderEscrow(address newEscrow) external {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.cowOrder.active) revert ECV_CowOrderActive();
        address oldEscrow = s.cowOrderEscrow;
        if (s.detachedPendingEscrow != address(0)) {
            if (oldEscrow != address(0) || newEscrow != address(0) || IERC20(address(this)).totalSupply() != 0) {
                revert ECV_CowEmergencyCleanupPending();
            }
            address writtenOff = s.detachedPendingEscrow;
            s.detachedPendingEscrow = address(0);
            emit CowDetachedEscrowWrittenOff(writtenOff);
            return;
        }
        bool oldPendingCleanup;
        if (oldEscrow != address(0)) {
            try ICowOrderEscrow(oldEscrow).hasPendingCleanup() returns (bool pending) {
                oldPendingCleanup = pending;
            } catch {
                // R3-06: Tolerant unbind of a pre-upgrade escrow lacking `hasPendingCleanup()` strictly to `address(0)`.
                if (newEscrow != address(0)) revert ECV_CowEmergencyCleanupPending();
            }
        }
        // R3-01 / F-02: Detach a stuck `pendingCleanup` escrow strictly to `address(0)` while `depositsPaused == true`,
        // recording `detachedPendingEscrow` so redemptions proceed without a timelocked upgrade while deposits remain
        // closed until recovery via `reconcileCowOrder(true)` or explicit zero-supply write-off.
        if (oldPendingCleanup) {
            if (!s.depositsPaused || newEscrow != address(0)) {
                revert ECV_CowEmergencyCleanupPending();
            }
            s.detachedPendingEscrow = oldEscrow;
            s.cowOrderEscrow = address(0);
            emit CowOrderEscrowUpdated(oldEscrow, address(0));
            return;
        }
        if (newEscrow != address(0)) {
            if (newEscrow.code.length == 0) revert ECV_NotAContract(newEscrow);
            ICowOrderEscrow e = ICowOrderEscrow(newEscrow);
            EquityCarryVaultMath.ModuleBindings storage b = s.bindings;
            if (
                e.vault() != address(this) || e.usdc() != b.usdc || e.targetAsset() != b.targetAsset
                    || e.settlement() == address(0) || e.vaultRelayer() == address(0) || e.composableCow() == address(0)
                    || e.twapHandler() == address(0) || e.isOrderActive() || e.hasPendingCleanup()
            ) {
                revert ECV_InvalidCowEscrowBinding();
            }
        }
        s.cowOrderEscrow = newEscrow;
        emit CowOrderEscrowUpdated(oldEscrow, newEscrow);
        if (oldEscrow != address(0) && oldEscrow != newEscrow) {
            // CRV-ECV-COW-FC2-06: Best-effort automatic flush strictly after state update (CEI); if `oldEscrow`
            // is temporarily blacklisted/paused on a token, rotation/disable still succeeds and `DEFAULT_ADMIN_ROLE`
            // can invoke `oldEscrow.flushIdleTokens()` directly once transfers resume.
            try ICowOrderEscrow(oldEscrow).flushIdleTokens() {} catch {}
        }
    }

    /// @notice Governance-only escape hatch releasing adjudicated/unadopted `reservedTargetSurplus` back to
    ///         sweepable untracked excess (or clearing it prior to a 100% full exit, including at `totalSupply == 0`)
    ///         (`CRV-ECV-COW-FC2-03`, `CRV-ECV-COW-FC2-08`). Passing `type(uint256).max` releases the full balance.
    function releaseReservedTargetSurplus(uint256 amount) external {
        if (amount == 0) revert ECV_ZeroAmount();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.cowOrder.active) revert ECV_CowOrderActive();
        address escrowAddr = s.cowOrderEscrow;
        if (escrowAddr != address(0) && ICowOrderEscrow(escrowAddr).hasPendingCleanup()) {
            revert ECV_CowEmergencyCleanupPending();
        }
        uint256 reserved = s.reservedTargetSurplus;
        uint256 toRelease = amount == type(uint256).max ? reserved : amount;
        if (toRelease == 0) revert ECV_ZeroAmount();
        if (toRelease > reserved) revert ECV_InsufficientTargetBalance(toRelease, reserved);
        s.reservedTargetSurplus = reserved - toRelease;
        emit ReservedTargetSurplusReleased(toRelease, s.reservedTargetSurplus);
    }

    /// @notice Continuous, donation-bounded live NAV valuation across BOTH single orders and partial/full TWAPs
    ///         using consumed `GPv2VaultRelayer` allowance on `CowOrderEscrow`.
    function activeCowOrderValueUsdc() external view returns (uint256) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.CowOrder storage o = s.cowOrder;
        if (!o.active) return 0;

        address escrowAddr = s.cowOrderEscrow;
        Deps memory d = _deps();
        (uint256 filledSell, uint256 totalSell) = ICowOrderEscrow(escrowAddr).activeFilledSellAmount();
        if (totalSell == 0) return 0;
        if (filledSell > totalSell) filledSell = totalSell;
        uint256 unfilledSell = totalSell - filledSell;

        uint256 valueUsdc;
        if (o.isBuy) {
            if (unfilledSell > 0) {
                uint256 balUsdc = d.usdc.balanceOf(escrowAddr);
                valueUsdc += balUsdc < unfilledSell ? balUsdc : unfilledSell;
            }
            if (filledSell > 0) {
                uint256 maxFilledBuy = _buyCreditCap(o.maxCreditedBuyAmount, filledSell, totalSell);
                uint256 balTarget = d.targetAsset.balanceOf(escrowAddr);
                uint256 effTarget = balTarget < maxFilledBuy ? balTarget : maxFilledBuy;
                if (effTarget > 0) valueUsdc += d.oracle.targetToUsdc(effTarget);
            }
        } else {
            if (unfilledSell > 0) {
                uint256 maxUnfilledTarget = _sellUnfilledTargetCap(unfilledSell);
                uint256 balTarget = d.targetAsset.balanceOf(escrowAddr);
                uint256 effTarget = balTarget < maxUnfilledTarget ? balTarget : maxUnfilledTarget;
                if (effTarget > 0) valueUsdc += d.oracle.targetToUsdc(effTarget);
            }
            if (filledSell > 0) {
                uint256 maxFilledBuy = _sellCreditCap(o.maxCreditedBuyAmount, filledSell, totalSell);
                uint256 balUsdc = d.usdc.balanceOf(escrowAddr);
                valueUsdc += balUsdc < maxFilledBuy ? balUsdc : maxFilledBuy;
            }
        }
        return valueUsdc;
    }

    /// @notice Opens a single CoW BUY (`numParts == 1`) or `ComposableCoW` multi-part TWAP BUY (`numParts in [2..24]`)
    ///         funded by a JIT Morpho Blue borrow bounded by tracked `sUSDfr` collateral and `targetLtvBps`/`maxOpenLtvBps`.
    function openCowTargetBuy(uint256 borrowUsdc, uint256 minTargetOut, uint256 packedTiming, bytes32 appData)
        external
        returns (bytes32 orderId)
    {
        if (borrowUsdc == 0 || IERC20(address(this)).totalSupply() == 0) revert ECV_ZeroAmount();
        _validateTimingAndParts(uint32(packedTiming), uint16(packedTiming >> 32), false);
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.cowOrder.active) revert ECV_CowOrderActive();
        address escrowAddr = s.cowOrderEscrow;
        if (escrowAddr == address(0)) revert ECV_CowEscrowNotConfigured();
        if (ICowOrderEscrow(escrowAddr).hasPendingCleanup()) revert ECV_CowEmergencyCleanupPending();
        if (s.depositsPaused) revert ECV_DepositsPaused();

        Deps memory d = _deps();
        if (!d.compliance.isAllowed(address(this))) revert ECV_VaultNotKycAllowed();
        if (!d.oracle.isCreditExitHealthy()) revert ECV_CreditExitUnhealthy();
        if (s.redeemEpochs[s.currentRedeemEpoch].status != EquityCarryVaultMath.RedeemEpochStatus.Open) {
            revert ECV_RedeemEpochUnwinding();
        }

        uint256 usdcBorrowed = _borrowForCowBuy(d, borrowUsdc, uint16(packedTiming >> 32));
        uint256 effMinOut;
        uint256 maxCredited;
        {
            uint256 scaledMinOut = minTargetOut;
            // COW-05: When finite `borrowUsdc` is clipped by Morpho free liquidity or `numParts` divisibility,
            // proportionally rescale caller's `minTargetOut` so the order remains fillable at the intended limit price.
            if (borrowUsdc != type(uint256).max && usdcBorrowed < borrowUsdc && minTargetOut > 0) {
                scaledMinOut = Math.mulDiv(minTargetOut, usdcBorrowed, borrowUsdc, Math.Rounding.Ceil);
            }
            uint256 oracleMin = d.oracle.usdcToTargetMin(usdcBorrowed, s.maxSlippageBps);
            effMinOut = scaledMinOut > oracleMin ? scaledMinOut : oracleMin;
            if (effMinOut == 0) revert ECV_ZeroAmount();
            uint256 spotTarget = d.oracle.usdcToTargetMin(usdcBorrowed, 0);
            maxCredited = Math.mulDiv(spotTarget, BPS + MAX_COW_SURPLUS_BPS, BPS);
            if (maxCredited < effMinOut) maxCredited = effMinOut;
        }

        ICowOrderEscrow(escrowAddr).flushIdleTokens();
        d.usdc.safeTransfer(escrowAddr, usdcBorrowed);
        uint256 actualSellSent = d.usdc.balanceOf(escrowAddr);
        uint256 effectiveSell = (actualSellSent / uint16(packedTiming >> 32)) * uint16(packedTiming >> 32);
        if (effectiveSell == 0) revert ECV_ZeroAmount();

        return _submitAndStoreOrder(
            s,
            OpenOrderCtx({
                escrowAddr: escrowAddr,
                isBuy: true,
                effectiveSell: effectiveSell,
                effMinOut: effMinOut,
                maxCredited: maxCredited,
                partDuration: uint32(packedTiming),
                numParts: uint16(packedTiming >> 32),
                repayMorphoOnSettle: true,
                appData: appData
            })
        );
    }

    /// @notice Opens a single CoW SELL (`numParts == 1`) or `ComposableCoW` TWAP SELL (`numParts in [2..24]`) either
    ///         during `Unwinding` (`OPERATOR_ROLE`) or continuous LTV/rate deleveraging (`OPERATOR_ROLE | GUARDIAN_ROLE`).
    function openCowTargetSell(
        address caller,
        uint256 targetToSell,
        uint256 minUsdcOut,
        uint256 packedTiming,
        bool repayMorphoOnSettle,
        bytes32 appData
    ) external returns (bytes32 orderId) {
        uint32 partDuration = uint32(packedTiming);
        uint16 numParts = uint16(packedTiming >> 32);
        bool isOperator = IAccessControl(address(this)).hasRole(OPERATOR_ROLE, caller);
        if (!isOperator && !IAccessControl(address(this)).hasRole(GUARDIAN_ROLE, caller)) {
            revert ECV_UnauthorizedPauseCaller(caller);
        }
        if (targetToSell == 0) revert ECV_ZeroAmount();
        _validateTimingAndParts(partDuration, numParts, !isOperator);
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.cowOrder.active) revert ECV_CowOrderActive();
        if (s.cowOrderEscrow == address(0)) revert ECV_CowEscrowNotConfigured();
        if (ICowOrderEscrow(s.cowOrderEscrow).hasPendingCleanup()) revert ECV_CowEmergencyCleanupPending();

        OpenOrderCtx memory ctx;
        ctx.escrowAddr = s.cowOrderEscrow;
        ctx.isBuy = false;
        ctx.partDuration = partDuration;
        ctx.numParts = numParts;
        ctx.appData = appData;
        ctx.effectiveSell = (targetToSell / numParts) * numParts;
        if (ctx.effectiveSell == 0) revert ECV_ZeroAmount();

        _prepareAndTransferSell(s, ctx, caller, isOperator, minUsdcOut, repayMorphoOnSettle);
        return _submitAndStoreOrder(s, ctx);
    }

    /// @notice Oracle-free settlement or race-safe partial/full cancellation of the active CoW order or TWAP.
    /// @dev Supports full settlement (`cancelIfUnfilled = false`) and partial/full cancellation (`cancelIfUnfilled = true`),
    ///      proportionally crediting filled proceeds while returning/auto-repaying unfilled capital in one atomic tx.
    struct ReconcileSnap {
        uint256 filledSell;
        uint256 totalSell;
        uint256 preUsdcBal;
        uint256 preTargetBal;
    }

    function reconcileCowOrder(address caller, bool cancelIfUnfilled)
        external
        returns (bool fullyFilled, uint256 usdcRepaid, uint256 targetCredited)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.CowOrder memory o = s.cowOrder;
        if (!o.active) {
            return _completePendingEmergencyCleanup(s, caller, cancelIfUnfilled);
        }

        Deps memory d = _deps();
        bool isAdmin = _authorizeReconcile(d, s, o, caller, cancelIfUnfilled);

        ReconcileSnap memory snap;
        snap.preUsdcBal = d.usdc.balanceOf(address(this));
        snap.preTargetBal = d.targetAsset.balanceOf(address(this));

        delete s.cowOrder;

        bool emergencyCleared;
        (snap.filledSell, snap.totalSell, emergencyCleared) =
            _executeEscrowReconcile(s.cowOrderEscrow, isAdmin && s.depositsPaused, cancelIfUnfilled);

        if (snap.filledSell > snap.totalSell) snap.filledSell = snap.totalSell;
        fullyFilled = !emergencyCleared && snap.totalSell > 0 && snap.filledSell == snap.totalSell;

        (usdcRepaid, targetCredited) = _applyReconcileAccounting(d, s, o, snap);

        if (emergencyCleared) {
            emit CowOrderEmergencyCleared(o.orderId, o.isBuy, snap.filledSell, snap.totalSell);
        }
        _emitReconciled(o.orderId, o.isBuy, fullyFilled, snap.filledSell, snap.totalSell, targetCredited, usdcRepaid);
    }

    function _completePendingEmergencyCleanup(
        EquityCarryVaultMath.Layout storage s,
        address caller,
        bool cancelIfUnfilled
    ) internal returns (bool fullyFilled, uint256 usdcRepaid, uint256 targetCredited) {
        address escrowAddr = s.cowOrderEscrow != address(0) ? s.cowOrderEscrow : s.detachedPendingEscrow;
        if (escrowAddr == address(0) || !ICowOrderEscrow(escrowAddr).hasPendingCleanup()) {
            revert ECV_NoCowOrderActive();
        }
        if (!IAccessControl(address(this)).hasRole(DEFAULT_ADMIN_ROLE, caller)) {
            revert ECV_UnauthorizedPauseCaller(caller);
        }
        if (!cancelIfUnfilled) revert ECV_NoCowOrderActive();

        Deps memory d = _deps();
        uint256 preUsdc = d.usdc.balanceOf(address(this));
        uint256 preTarget = d.targetAsset.balanceOf(address(this));

        (,, uint256 verifiedResidualTarget) = ICowOrderEscrow(escrowAddr).completeEmergencyCleanup();
        if (escrowAddr == s.detachedPendingEscrow) {
            s.detachedPendingEscrow = address(0);
        }

        uint256 postTarget = d.targetAsset.balanceOf(address(this));
        uint256 targetDelta = postTarget > preTarget ? postTarget - preTarget : 0;
        uint256 targetReserved = targetDelta < verifiedResidualTarget ? targetDelta : verifiedResidualTarget;
        if (targetReserved > 0) {
            // CRV-ECV-COW-FC1-01 / CRV-ECV-COW-FC2-08: Clamp any pre-existing negative-rebase headroom BEFORE
            // quarantining verified residual target so returned tokens cannot silently inflate `effTarget` NAV.
            if (preTarget < s.trackedTargetBalance) {
                s.trackedTargetBalance = preTarget;
            }
            s.reservedTargetSurplus += targetReserved;
        }
        uint256 postUsdc = d.usdc.balanceOf(address(this));
        uint256 usdcDelta = postUsdc > preUsdc ? postUsdc - preUsdc : 0;
        if (usdcDelta > 0) {
            d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
            usdcRepaid = _repayMorphoUpTo(d, usdcDelta);
        }
        emit CowOrderEmergencyCleanupCompleted(escrowAddr, targetReserved, usdcRepaid);
        return (false, usdcRepaid, 0);
    }

    function _authorizeReconcile(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        EquityCarryVaultMath.CowOrder memory o,
        address caller,
        bool cancelIfUnfilled
    ) internal view returns (bool isAdmin) {
        IAccessControl ac = IAccessControl(address(this));
        isAdmin = ac.hasRole(DEFAULT_ADMIN_ROLE, caller);
        bool isOperator = ac.hasRole(OPERATOR_ROLE, caller);
        bool isGuardian = ac.hasRole(GUARDIAN_ROLE, caller);
        if (!isAdmin && !isOperator && !isGuardian) revert ECV_UnauthorizedPauseCaller(caller);

        // COW-04: Guardian-only callers cannot cancel an active, unexpired, unfilled operator-only order
        // (BUY or Unwinding SELL) unless a live pause/risk trigger is active.
        bool isOperatorOnlyOrder =
            o.isBuy || s.redeemEpochs[s.currentRedeemEpoch].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding;
        if (cancelIfUnfilled && isOperatorOnlyOrder && !isOperator && !isAdmin && block.timestamp <= o.validTo) {
            (uint256 preFilled, uint256 preTotal) = ICowOrderEscrow(s.cowOrderEscrow).activeFilledSellAmount();
            if (preFilled < preTotal && !_isGuardianCancelAllowed(d, s)) {
                revert ECV_CowCancelNotAllowed();
            }
        }
    }

    function _executeEscrowReconcile(address escrowAddr, bool canEmergencyClear, bool cancelIfUnfilled)
        internal
        returns (uint256 filledSell, uint256 totalSell, bool emergencyCleared)
    {
        try ICowOrderEscrow(escrowAddr).reconcileOrder(cancelIfUnfilled) returns (
            uint256 fSell, uint256 tSell, uint256, uint256
        ) {
            return (fSell, tSell, false);
        } catch (bytes memory reason) {
            // COW-08: Only DEFAULT_ADMIN_ROLE with deposits paused and cancelIfUnfilled == true may fall back to
            // emergencyClearOrder() when a frozen token or CoW failure blocks normal reconciliation.
            if (!(canEmergencyClear && cancelIfUnfilled)) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
            (filledSell, totalSell,,) = ICowOrderEscrow(escrowAddr).emergencyClearOrder();
            return (filledSell, totalSell, true);
        }
    }

    function _emitReconciled(
        bytes32 orderId,
        bool isBuy,
        bool fullyFilled,
        uint256 filledSell,
        uint256 totalSell,
        uint256 targetCredited,
        uint256 usdcRepaid
    ) internal {
        emit CowOrderReconciled(orderId, isBuy, fullyFilled, filledSell, totalSell, targetCredited, usdcRepaid);
    }

    function _applyReconcileAccounting(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        EquityCarryVaultMath.CowOrder memory o,
        ReconcileSnap memory snap
    ) internal returns (uint256 usdcRepaid, uint256 targetCredited) {
        uint256 unfilledSell = snap.totalSell - snap.filledSell;
        uint256 usdcNow = d.usdc.balanceOf(address(this));
        uint256 targetNow = d.targetAsset.balanceOf(address(this));
        uint256 usdcDelta = usdcNow > snap.preUsdcBal ? usdcNow - snap.preUsdcBal : 0;
        uint256 targetDelta = targetNow > snap.preTargetBal ? targetNow - snap.preTargetBal : 0;

        if (o.isBuy) {
            if (targetDelta > 0) {
                uint256 maxTargetForFilled =
                    snap.filledSell > 0 ? _buyCreditCap(o.maxCreditedBuyAmount, snap.filledSell, snap.totalSell) : 0;
                targetCredited = targetDelta > maxTargetForFilled ? maxTargetForFilled : targetDelta;
                if (targetCredited > 0 || snap.preTargetBal < s.trackedTargetBalance) {
                    uint256 prevTracked =
                        snap.preTargetBal < s.trackedTargetBalance ? snap.preTargetBal : s.trackedTargetBalance;
                    s.trackedTargetBalance = prevTracked + targetCredited;
                }
                // CRV-ECV-COW-11 / CRV-ECV-COW-FC1-04 / CRV-ECV-COW-FC2-05: Quarantine all uncredited BUY target
                // proceeds unconditionally on `targetDelta > 0` (including when `filledSell == 0` after a sell-token
                // `allowance()` revert during `emergencyClearOrder()`) so `sweepUntrackedDonation` cannot drain them.
                if (targetDelta > targetCredited) {
                    s.reservedTargetSurplus += targetDelta - targetCredited;
                }
            }
            if (unfilledSell > 0 && usdcDelta > 0) {
                uint256 repayCap = usdcDelta < unfilledSell ? usdcDelta : unfilledSell;
                d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
                usdcRepaid = _repayMorphoUpTo(d, repayCap);
            }
        } else {
            if (snap.filledSell > 0 && o.repayMorphoOnSettle && usdcDelta > 0) {
                d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
                usdcRepaid = _repayMorphoUpTo(d, usdcDelta);
            }
            if (targetDelta > 0) {
                uint256 maxUnfilledTarget = unfilledSell > 0 ? _sellUnfilledTargetCap(unfilledSell) : 0;
                targetCredited = targetDelta > maxUnfilledTarget ? maxUnfilledTarget : targetDelta;
                if (targetCredited > 0 || snap.preTargetBal < s.trackedTargetBalance) {
                    uint256 prevTracked =
                        snap.preTargetBal < s.trackedTargetBalance ? snap.preTargetBal : s.trackedTargetBalance;
                    s.trackedTargetBalance = prevTracked + targetCredited;
                }
                if (targetDelta > targetCredited) {
                    s.reservedTargetSurplus += targetDelta - targetCredited;
                }
            }
        }
    }

    // ── Internal Helpers ─────────────────────────────────────────────────

    function _validateTimingAndParts(uint32 partDuration, uint16 numParts, bool guardianCapped) internal pure {
        if (numParts == 0 || numParts > MAX_TWAP_PARTS) revert ECV_InvalidCowParts(numParts);
        if (partDuration < MIN_COW_PART_DURATION || partDuration > MAX_COW_PART_DURATION) {
            revert ECV_InvalidCowDuration(partDuration);
        }
        uint256 maxTotal = guardianCapped ? MAX_GUARDIAN_COW_DURATION : MAX_COW_TOTAL_DURATION;
        if (uint256(partDuration) * uint256(numParts) > maxTotal) {
            revert ECV_InvalidCowDuration(partDuration);
        }
    }

    function _submitAndStoreOrder(EquityCarryVaultMath.Layout storage s, OpenOrderCtx memory ctx)
        internal
        returns (bytes32 orderId)
    {
        uint32 validTo;
        uint256 actualMinBuy;
        if (ctx.numParts == 1) {
            validTo = uint32(block.timestamp + ctx.partDuration);
            actualMinBuy = ctx.effMinOut;
            (orderId,) = ICowOrderEscrow(ctx.escrowAddr).openSingleOrder(
                ctx.isBuy, ctx.effectiveSell, ctx.effMinOut, validTo, ctx.appData
            );
        } else {
            uint256 partSell = ctx.effectiveSell / ctx.numParts;
            uint256 minPartLimit = Math.ceilDiv(ctx.effMinOut, ctx.numParts);
            actualMinBuy = minPartLimit * ctx.numParts;
            uint32 startTime = uint32(block.timestamp);
            validTo = uint32(uint256(startTime) + (uint256(ctx.numParts) * uint256(ctx.partDuration)) - 1);
            (orderId,) = ICowOrderEscrow(ctx.escrowAddr).openTwapOrder(
                ctx.isBuy, partSell, minPartLimit, startTime, ctx.numParts, ctx.partDuration, ctx.appData
            );
        }

        s.cowOrder = EquityCarryVaultMath.CowOrder({
            orderId: orderId,
            sellAmount: ctx.effectiveSell,
            minBuyAmount: actualMinBuy,
            maxCreditedBuyAmount: ctx.maxCredited < actualMinBuy ? actualMinBuy : ctx.maxCredited,
            validTo: validTo,
            numParts: ctx.numParts,
            active: true,
            isBuy: ctx.isBuy,
            repayMorphoOnSettle: ctx.repayMorphoOnSettle
        });

        emit CowOrderOpened(
            orderId,
            ctx.isBuy,
            ctx.numParts,
            ctx.effectiveSell,
            actualMinBuy,
            ctx.partDuration,
            validTo,
            ctx.appData,
            ctx.repayMorphoOnSettle
        );
    }

    function _prepareAndTransferSell(
        EquityCarryVaultMath.Layout storage s,
        OpenOrderCtx memory ctx,
        address caller,
        bool isOperator,
        uint256 minUsdcOut,
        bool repayMorphoOnSettle
    ) internal {
        Deps memory d = _deps();
        d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
        uint256 nominalSell = ctx.effectiveSell;
        uint256 alignedSell = _transferAlignedTargetForSell(d, s, ctx.escrowAddr, nominalSell, ctx.numParts);
        ctx.effectiveSell = alignedSell;
        uint256 scaledMinOut = alignedSell < nominalSell && minUsdcOut > 0
            ? Math.mulDiv(minUsdcOut, alignedSell, nominalSell, Math.Rounding.Ceil)
            : minUsdcOut;
        (ctx.effMinOut, ctx.maxCredited, ctx.repayMorphoOnSettle) =
            _resolveSellBounds(d, s, caller, isOperator, ctx, scaledMinOut, repayMorphoOnSettle);
    }

    function _transferAlignedTargetForSell(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        address escrowAddr,
        uint256 nominalSell,
        uint16 numParts
    ) internal returns (uint256 alignedSell) {
        uint256 rawBalBefore = d.targetAsset.balanceOf(address(this));
        uint256 prevTracked = rawBalBefore < s.trackedTargetBalance ? rawBalBefore : s.trackedTargetBalance;
        if (nominalSell > prevTracked) {
            revert ECV_InsufficientTargetBalance(nominalSell, prevTracked);
        }
        // CRV-ECV-COW-02: Transfer first, measure actual post-transfer escrow balance, return any
        // unaligned `(numParts - 1)` wei rebasing remainder to vault, and deduct only the aligned escrowed
        // amount from `trackedTargetBalance`.
        ICowOrderEscrow(escrowAddr).flushIdleTokens();
        d.targetAsset.safeTransfer(escrowAddr, nominalSell);
        uint256 escrowBal = d.targetAsset.balanceOf(escrowAddr);
        alignedSell = (escrowBal / numParts) * numParts;
        if (alignedSell == 0) revert ECV_ZeroAmount();
        if (escrowBal > alignedSell) {
            ICowOrderEscrow(escrowAddr).returnIdleTargetExcess(escrowBal - alignedSell);
        }
        uint256 rawBalAfter = d.targetAsset.balanceOf(address(this));
        uint256 postTracked = prevTracked > alignedSell ? prevTracked - alignedSell : 0;
        s.trackedTargetBalance = rawBalAfter < postTracked ? rawBalAfter : postTracked;
    }

    function _resolveSellBounds(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        address caller,
        bool isOperator,
        OpenOrderCtx memory ctx,
        uint256 minUsdcOut,
        bool repayMorphoOnSettle
    ) internal view returns (uint256 effMinOut, uint256 maxCredited, bool effRepay) {
        if (s.redeemEpochs[s.currentRedeemEpoch].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            if (!isOperator) revert ECV_UnauthorizedPauseCaller(caller);
            uint256 oracleMin = d.oracle.targetToUsdcMin(ctx.effectiveSell, s.maxSlippageBps);
            effMinOut = minUsdcOut > oracleMin ? minUsdcOut : oracleMin;
            maxCredited = Math.mulDiv(d.oracle.targetToUsdc(ctx.effectiveSell), BPS + MAX_COW_SURPLUS_BPS, BPS);
            effRepay = repayMorphoOnSettle;
        } else {
            (effMinOut, maxCredited) =
                _validateRebalanceSellFloor(d, s, isOperator, ctx.effectiveSell, ctx.numParts, minUsdcOut);
            effRepay = true;
        }
        if (effMinOut == 0) revert ECV_ZeroAmount();
        if (maxCredited < effMinOut) maxCredited = effMinOut;
    }

    function _borrowForCowBuy(Deps memory d, uint256 borrowUsdc, uint16 numParts)
        internal
        returns (uint256 usdcBorrowed)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        d.morpho.accrueInterest(mp);

        (uint256 effCollUsdc, uint256 toBorrow) = _sizeCowBuyBorrow(d, s, borrowUsdc, numParts);

        (usdcBorrowed,) = d.morpho.borrow(mp, toBorrow, 0, address(this), address(this));
        (, uint256 postDebtUsdc, uint256 livePostLtvBps, uint256 postBorrowRateBps) =
            d.oracle.morphoPositionHealth(address(this));
        uint256 trackedPostLtvBps =
            effCollUsdc == 0 ? type(uint256).max : Math.mulDiv(postDebtUsdc, BPS, effCollUsdc, Math.Rounding.Ceil);
        uint256 worstLtvBps = trackedPostLtvBps > livePostLtvBps ? trackedPostLtvBps : livePostLtvBps;
        if (postBorrowRateBps > s.maxOpenBorrowRateBps) {
            revert ECV_BorrowRateTooHigh(postBorrowRateBps, s.maxOpenBorrowRateBps);
        }
        if (worstLtvBps > s.maxOpenLtvBps) revert ECV_MaxOpenLtvExceeded(worstLtvBps, s.maxOpenLtvBps);
    }

    function _sizeCowBuyBorrow(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        uint256 borrowUsdc,
        uint16 numParts
    ) internal returns (uint256 effCollUsdc, uint256 toBorrow) {
        {
            uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
            uint256 effCollShares =
                rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
            if (effCollShares < s.trackedMorphoCollateralShares) {
                s.trackedMorphoCollateralShares = effCollShares;
            }
            uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(effCollShares);
            (uint256 collUsdc, uint256 debtUsdc,,) = d.oracle.morphoPositionHealth(address(this));
            effCollUsdc = trackedCollUsdc < collUsdc ? trackedCollUsdc : collUsdc;

            uint256 maxTargetBorrow =
                EquityCarryVaultMath.computeTargetBorrowUsdc(effCollUsdc, debtUsdc, s.targetLtvBps, s.maxOpenLtvBps);
            if (borrowUsdc != type(uint256).max && borrowUsdc > maxTargetBorrow) {
                uint256 projLtv =
                    effCollUsdc == 0 ? BPS : Math.mulDiv(debtUsdc + borrowUsdc, BPS, effCollUsdc, Math.Rounding.Ceil);
                revert ECV_MaxOpenLtvExceeded(projLtv, s.targetLtvBps);
            }
            toBorrow = borrowUsdc == type(uint256).max ? maxTargetBorrow : borrowUsdc;
        }
        MorphoMarketState memory ms = d.morpho.market(d.morphoMarketId);
        uint256 availLiq =
            ms.totalSupplyAssets > ms.totalBorrowAssets ? uint256(ms.totalSupplyAssets - ms.totalBorrowAssets) : 0;
        if (toBorrow > availLiq) toBorrow = availLiq;
        toBorrow = (toBorrow / numParts) * numParts;
        if (toBorrow == 0) revert ECV_ZeroAmount();
    }

    function _validateRebalanceSellFloor(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        bool isOperator,
        uint256 targetToSell,
        uint16 numParts,
        uint256 callerMinUsdcOut
    ) internal view returns (uint256 effMinOut, uint256 maxCredited) {
        uint256 debtBefore;
        uint256 preLtvBps;
        try d.oracle.morphoPositionHealth(address(this)) returns (
            uint256, uint256 oracleDebt, uint256 oracleLtvBps, uint256 borrowRateBps
        ) {
            debtBefore = oracleDebt;
            preLtvBps = _worstMorphoLtvBps(d, s, oracleDebt, oracleLtvBps);
            if (preLtvBps < s.rebalanceTriggerLtvBps && borrowRateBps <= s.maxOpenBorrowRateBps) {
                revert ECV_RebalanceNotNeeded(preLtvBps, borrowRateBps);
            }
        } catch {
            debtBefore = _liveMorphoDebtUsdc(d);
            preLtvBps = BPS;
        }
        if (debtBefore == 0) revert ECV_ZeroAmount();

        bool isEmergencyLtv = preLtvBps >= s.emergencyDeleverageLtvBps;
        try d.oracle.targetToUsdcMin(targetToSell, s.maxSlippageBps) returns (uint256 liveMin) {
            uint256 spotUsdc = d.oracle.targetToUsdc(targetToSell);
            effMinOut = liveMin > callerMinUsdcOut ? liveMin : callerMinUsdcOut;
            // COW-04 / CRV-ECV-COW-08: Cap effective guardian limit (including per-slice ceilDiv rounding)
            // without arithmetic overflow near uint256.max so a compromised guardian cannot park inventory.
            if (!isOperator) {
                uint256 maxGuardianMin = Math.mulDiv(spotUsdc, BPS + s.maxSlippageBps, BPS);
                if (effMinOut > maxGuardianMin) {
                    revert ECV_CowMinOutTooHigh(effMinOut, maxGuardianMin);
                }
                if (numParts > 1 && effMinOut > 0) {
                    uint256 roundedEffMin = Math.ceilDiv(effMinOut, numParts) * numParts;
                    if (roundedEffMin > maxGuardianMin) {
                        revert ECV_CowMinOutTooHigh(roundedEffMin, maxGuardianMin);
                    }
                }
            }
            maxCredited = Math.mulDiv(spotUsdc, BPS + MAX_COW_SURPLUS_BPS, BPS);
        } catch (bytes memory reason) {
            if (!isEmergencyLtv) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
            if (callerMinUsdcOut == 0) revert ECV_ZeroAmount();
            uint256 emergMin = d.oracle.emergencyTargetToUsdcMin(targetToSell, s.maxSlippageBps);
            effMinOut = emergMin > callerMinUsdcOut ? emergMin : callerMinUsdcOut;
            if (!isOperator) {
                uint256 maxGuardianEmergMin = Math.mulDiv(emergMin, BPS + EMERGENCY_SELL_SURPLUS_BPS, BPS);
                if (effMinOut > maxGuardianEmergMin) {
                    revert ECV_CowMinOutTooHigh(effMinOut, maxGuardianEmergMin);
                }
                if (numParts > 1 && effMinOut > 0) {
                    uint256 roundedEmergMin = Math.ceilDiv(effMinOut, numParts) * numParts;
                    if (roundedEmergMin > maxGuardianEmergMin) {
                        revert ECV_CowMinOutTooHigh(roundedEmergMin, maxGuardianEmergMin);
                    }
                }
            }
            maxCredited = Math.mulDiv(effMinOut, BPS + EMERGENCY_SELL_SURPLUS_BPS, BPS);
        }
    }

    /// @dev Strictly nominal pro-rata BUY credit cap (`CRV-ECV-COW-FC1-04`): prevents market-crash external
    ///      escrow donations from inflating live NAV or auto-adopting into `trackedTargetBalance`. Legitimate
    ///      above-cap solver surplus or stock-split bonuses quarantine into `s.reservedTargetSurplus` for explicit
    ///      governance adoption via `adoptTargetRebase()`.
    function _buyCreditCap(uint256 openMaxCredited, uint256 filledSell, uint256 totalSell)
        internal
        pure
        returns (uint256)
    {
        return Math.mulDiv(openMaxCredited, filledSell, totalSell);
    }

    /// @dev Strictly nominal pro-rata SELL USDC credit cap (`CRV-ECV-COW-FC1-04`).
    function _sellCreditCap(uint256 openMaxCredited, uint256 filledSell, uint256 totalSell)
        internal
        pure
        returns (uint256)
    {
        return Math.mulDiv(openMaxCredited, filledSell, totalSell);
    }

    /// @dev Strictly nominal unfilled SELL target cap (`CRV-ECV-COW-FC1-04`): zero oracle-drop expansion and
    ///      zero flat-price surplus headroom so unsolicited escrow donations never inflate NAV or adopt.
    function _sellUnfilledTargetCap(uint256 unfilledSell) internal pure returns (uint256) {
        return unfilledSell;
    }

    function _isGuardianCancelAllowed(Deps memory d, EquityCarryVaultMath.Layout storage s)
        internal
        view
        returns (bool)
    {
        if (s.depositsPaused) return true;
        try d.oracle.isCreditExitHealthy() returns (bool healthy) {
            if (!healthy) return true;
        } catch {
            return true;
        }
        try d.oracle.morphoPositionHealth(address(this)) returns (
            uint256, uint256 oracleDebt, uint256 oracleLtvBps, uint256 borrowRateBps
        ) {
            uint256 worstLtvBps = _worstMorphoLtvBps(d, s, oracleDebt, oracleLtvBps);
            return worstLtvBps >= s.rebalanceTriggerLtvBps || borrowRateBps > s.maxOpenBorrowRateBps;
        } catch {
            return true;
        }
    }

    function _worstMorphoLtvBps(
        Deps memory d,
        EquityCarryVaultMath.Layout storage s,
        uint256 debtUsdc,
        uint256 liveLtvBps
    ) internal view returns (uint256) {
        if (debtUsdc == 0) return liveLtvBps;
        uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
        uint256 effCollShares = rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
        uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(effCollShares);
        uint256 trackedLtvBps =
            trackedCollUsdc == 0 ? type(uint256).max : Math.mulDiv(debtUsdc, BPS, trackedCollUsdc, Math.Rounding.Ceil);
        return trackedLtvBps > liveLtvBps ? trackedLtvBps : liveLtvBps;
    }

    function _liveMorphoDebtUsdc(Deps memory d) internal view returns (uint256) {
        MorphoPosition memory pos = d.morpho.position(d.morphoMarketId, address(this));
        if (pos.borrowShares == 0) return 0;
        MorphoMarketState memory ms = d.morpho.market(d.morphoMarketId);
        return Math.mulDiv(
            uint256(pos.borrowShares),
            uint256(ms.totalBorrowAssets) + MORPHO_VIRTUAL_ASSETS,
            uint256(ms.totalBorrowShares) + MORPHO_VIRTUAL_SHARES,
            Math.Rounding.Ceil
        );
    }

    function _repayMorphoUpTo(Deps memory d, uint256 maxUsdc) internal returns (uint256 actualRepaid) {
        if (maxUsdc == 0) return 0;
        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        MorphoPosition memory pos = d.morpho.position(d.morphoMarketId, address(this));
        if (pos.borrowShares == 0) return 0;

        uint256 liveDebtUsdc = _liveMorphoDebtUsdc(d);
        uint256 balBefore = d.usdc.balanceOf(address(this));
        d.usdc.forceApprove(address(d.morpho), maxUsdc);
        if (maxUsdc >= liveDebtUsdc) {
            d.morpho.repay(mp, 0, uint256(pos.borrowShares), address(this), "");
        } else {
            d.morpho.repay(mp, maxUsdc, 0, address(this), "");
        }
        d.usdc.forceApprove(address(d.morpho), 0);
        actualRepaid = balBefore - d.usdc.balanceOf(address(this));
    }
}
