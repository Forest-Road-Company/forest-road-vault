// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultCowLib} from "./EquityCarryVaultCowLib.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {ITargetAssetRoute, SplitLeg, TargetRouteKind} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IMorphoBlue, MorphoMarketParams, MorphoMarketState, MorphoPosition} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVaultLogic
/// @notice External linked `DELEGATECALL` library for `EquityCarryVault` handling NAV valuation,
///         best-execution capital deployment, Morpho Blue LTV rebalancing, fee crystallization prep,
///         and donation-resistant tracked-asset administration.
library EquityCarryVaultLogic {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = EquityCarryVaultMath.BPS;
    uint256 internal constant USDFR_WHOLE_USDC_UNIT = 1e12;
    uint256 internal constant MORPHO_VIRTUAL_SHARES = 1e6;
    uint256 internal constant MORPHO_VIRTUAL_ASSETS = 1;

    struct Deps {
        IERC20 usdc;
        IERC20 usdfr;
        IsUSDfr susdfr;
        IMintRedeemController controller;
        IRedemptionQueue queue;
        IMorphoBlue morpho;
        bytes32 morphoMarketId;
        IERC20 targetAsset;
        IEquityCarryOracle oracle;
        BestExecutionRouter router;
    }

    struct SplitDeployParams {
        uint256 expectedBatchUsdc;
        uint256 maxBorrowUsdc;
        uint256 minSusdfrOut;
        uint256 minTargetOut;
        SplitLeg[] susdfrSplitLegs;
        bytes[] susdfrBenchmarkData;
        SplitLeg[] targetSplitLegs;
        bytes[] targetBenchmarkData;
    }

    event DepositEpochSettled(
        uint256 indexed epochId, uint256 totalAssetsUsdc, uint256 totalSharesMinted, uint256 preDepositNavUsdc
    );
    event CapitalDeployed(
        uint256 usdcForSusdfr, uint256 susdfrAcquired, uint256 usdcBorrowed, uint256 targetAcquired, uint256 postLtvBps
    );
    event TargetTrancheDeployed(uint256 usdcBorrowed, uint256 targetAcquired, uint256 postLtvBps);
    event LtvRebalanced(
        address indexed caller, uint256 targetSold, uint256 usdcRepaid, uint256 preLtvBps, uint256 postLtvBps
    );
    event TrackedBalancesSynced(
        uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance
    );
    event TargetRebaseAdopted(uint256 exactDelta, uint256 newTrackedTargetBalance);
    event UntrackedDonationSwept(address indexed token, address indexed to, uint256 amount);
    event ResidualDustSwept(address indexed to, uint256 amountUsdc);
    event FeesCrystallized(
        uint256 totalFeeShares, uint256 protocolFeeShares, uint256 distributorFeeShares, uint256 newHwmWad
    );
    event FeeRedirectedFromSanctionedDistributor(
        address indexed blockedDistributor, address indexed protocolRecipient, uint256 redirectedShares
    );
    event FeeMintSkippedSanctioned(address indexed blockedProtocolRecipient, uint256 skippedShares);

    error ECV_ZeroAddress();
    error ECV_ZeroAmount();
    error ECV_VaultNotKycAllowed();
    error ECV_SanctionedAddress(address account);
    error ECV_CreditExitUnhealthy();
    error ECV_DepositsPaused();
    error ECV_NothingPending();
    error ECV_MaxOpenLtvExceeded(uint256 ltvBps, uint16 maxAllowedBps);
    error ECV_BorrowRateTooHigh(uint256 borrowRateBps, uint16 maxAllowedBps);
    error ECV_RebalanceNotNeeded(uint256 ltvBps, uint256 borrowRateBps);
    error ECV_InsufficientIdleUsdc(uint256 needed, uint256 available);
    error ECV_RedeemEpochUnwinding();
    error ECV_InsufficientTargetBalance(uint256 requested, uint256 available);
    error ECV_UnsupportedSweepToken(address token);
    error ECV_NothingToSweep();
    error ECV_CowOrderActive();
    error ECV_BatchSizeMismatch(uint256 expected, uint256 actual);

    function _deps() internal view returns (Deps memory) {
        EquityCarryVaultMath.ModuleBindings storage b = EquityCarryVaultMath.vaultStorage().bindings;
        return Deps({
            usdc: IERC20(b.usdc),
            usdfr: IERC20(b.usdfr),
            susdfr: IsUSDfr(b.susdfr),
            controller: IMintRedeemController(b.controller),
            queue: IRedemptionQueue(b.queue),
            morpho: IMorphoBlue(b.morpho),
            morphoMarketId: b.morphoMarketId,
            targetAsset: IERC20(b.targetAsset),
            oracle: IEquityCarryOracle(b.oracle),
            router: BestExecutionRouter(b.router)
        });
    }

    function activeGrossAndDebtUsdc() public view returns (uint256 grossUsdc, uint256 debtUsdc) {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();

        grossUsdc = activeIdleUsdc(d.usdc);
        {
            MorphoPosition memory pos = d.morpho.position(d.morphoMarketId, address(this));
            uint256 liveColl = uint256(pos.collateral);
            uint256 effCollShares =
                liveColl < s.trackedMorphoCollateralShares ? liveColl : s.trackedMorphoCollateralShares;
            uint256 liveCollUsdc;
            (liveCollUsdc, debtUsdc,,) = d.oracle.morphoPositionHealth(address(this));
            if (effCollShares == liveColl) {
                grossUsdc += liveCollUsdc;
            } else if (effCollShares > 0) {
                grossUsdc += d.oracle.susdfrToUsdc(effCollShares);
            }
        }

        uint256 liveQueuedSusdfrShares;
        uint256 liveClaimableUsdfr;
        {
            uint256 qLen = s.activeQueueRequestIds.length;
            for (uint256 i = 0; i < qLen; ++i) {
                (, uint256 sharesRem, uint256 claimableUsdfr,,) = d.queue.request(s.activeQueueRequestIds[i]);
                liveQueuedSusdfrShares += sharesRem;
                liveClaimableUsdfr += claimableUsdfr;
            }
        }

        {
            uint256 balUsdfr = d.usdfr.balanceOf(address(this));
            uint256 effIdleUsdfr = balUsdfr < s.trackedIdleUsdfr ? balUsdfr : s.trackedIdleUsdfr;
            if (effIdleUsdfr + liveClaimableUsdfr > 0) {
                grossUsdc += _valueUsdfrUsdc(d, effIdleUsdfr + liveClaimableUsdfr);
            }
        }
        {
            uint256 balSusdfr = d.susdfr.balanceOf(address(this));
            uint256 effIdleSusdfr = balSusdfr < s.trackedIdleSusdfr ? balSusdfr : s.trackedIdleSusdfr;
            if (effIdleSusdfr > 0 && liveQueuedSusdfrShares > 0) {
                uint256 pWad = d.oracle.susdfrExitPriceWad();
                grossUsdc += Math.mulDiv(effIdleSusdfr, pWad, 1e36) + Math.mulDiv(liveQueuedSusdfrShares, pWad, 1e36);
            } else if (effIdleSusdfr > 0) {
                grossUsdc += d.oracle.susdfrToUsdc(effIdleSusdfr);
            } else if (liveQueuedSusdfrShares > 0) {
                grossUsdc += d.oracle.susdfrToUsdc(liveQueuedSusdfrShares);
            }
        }
        {
            uint256 balTarget = d.targetAsset.balanceOf(address(this));
            uint256 effTarget = balTarget < s.trackedTargetBalance ? balTarget : s.trackedTargetBalance;
            grossUsdc += d.oracle.targetToUsdc(effTarget);
        }
        if (s.cowOrder.active) {
            grossUsdc += EquityCarryVaultCowLib.activeCowOrderValueUsdc();
        }
    }

    function activeNetAssetValueUsdc() public view returns (uint256) {
        (uint256 grossUsdc, uint256 debtUsdc) = activeGrossAndDebtUsdc();
        return grossUsdc > debtUsdc ? grossUsdc - debtUsdc : 0;
    }

    function queryVaultMetric(uint8 kind) external view returns (uint256) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (kind == 0) return activeIdleUsdc(IERC20(s.bindings.usdc));
        if (kind < 3) {
            uint256 nav = activeNetAssetValueUsdc();
            if (kind == 1) return nav;
            return EquityCarryVaultMath.navPerShareWad(nav, IERC20(address(this)).totalSupply());
        }
        if (kind == 3) return uint256(uint160(s.bindings.usdc));
        if (kind == 4) return uint256(uint160(s.bindings.usdfr));
        if (kind == 5) return uint256(uint160(s.bindings.susdfr));
        if (kind == 6) return uint256(uint160(s.bindings.controller));
        if (kind == 7) return uint256(uint160(s.bindings.queue));
        if (kind == 8) return uint256(uint160(s.compliance));
        if (kind == 9) return uint256(uint160(s.bindings.morpho));
        if (kind == 10) return uint256(uint160(s.bindings.targetAsset));
        if (kind == 11) return uint256(uint160(s.bindings.router));
        if (kind == 12) return uint256(uint160(s.cowOrderEscrow));
        if (kind == 13) return uint256(uint160(s.secondaryUsdfrRoute));
        if (kind == 14) return uint256(uint160(s.bindings.oracle));
        if (kind == 15) return s.currentDepositEpoch;
        if (kind == 16) return s.currentRedeemEpoch;
        if (kind == 17) return s.highWaterMarkWad;
        if (kind == 18) return s.tvlCapUsdc;
        if (kind == 19) return s.totalQueuedSusdfrShares;
        if (kind == 20) return s.reservedTargetSurplus;
        if (kind == 21) return uint256(s.bindings.morphoMarketId);
        if (kind == 22) return s.depositsPaused ? 1 : 0;
        if (kind == 23) return s.allowlistEnabled ? 1 : 0;
        if (kind == 24) return uint256(uint160(s.pendingOracle));
        if (kind == 25) return s.pendingOracleEta;
        if (kind == 26) return uint256(uint160(s.protocolFeeRecipient));
        if (kind == 27) return uint256(uint160(s.distributorFeeRecipient));
        if (kind == 28) return s.trackedMorphoCollateralShares;
        if (kind == 29) return s.trackedIdleSusdfr;
        if (kind == 30) return s.trackedIdleUsdfr;
        return s.trackedTargetBalance;
    }

    /// @notice Pre-settlement gate checks + Morpho accrual + zero-supply residual dust sweep (`CRV-ECV-08`),
    ///         combined with fee crystallization prep into a single `DELEGATECALL`.
    function prepareSettleAndCrystallize()
        external
        returns (address protoRec, uint256 protoShares, address distRec, uint256 distShares)
    {
        uint256 supply = IERC20(address(this)).totalSupply();
        EquityCarryVaultCowLib.requireSharePricingReady();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        IComplianceRegistry compliance_ = IComplianceRegistry(s.compliance);
        if (s.depositsPaused) revert ECV_DepositsPaused();
        if (!compliance_.isAllowed(address(this))) revert ECV_VaultNotKycAllowed();
        Deps memory d = _deps();
        if (!d.oracle.isCreditExitHealthy()) revert ECV_CreditExitUnhealthy();
        if (s.redeemEpochs[s.currentRedeemEpoch].status != EquityCarryVaultMath.RedeemEpochStatus.Open) {
            revert ECV_RedeemEpochUnwinding();
        }
        if (s.depositEpochs[s.currentDepositEpoch].totalAssetsUsdc == 0) revert ECV_NothingPending();

        d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
        if (supply == 0) {
            s.trackedMorphoCollateralShares = 0;
            s.trackedIdleSusdfr = 0;
            s.trackedIdleUsdfr = 0;
            s.trackedTargetBalance = 0;
            if (!compliance_.isJurisdictionBlocked(s.protocolFeeRecipient) && s.protocolFeeRecipient != address(0)) {
                uint256 residualIdle = activeIdleUsdc(d.usdc);
                if (residualIdle > 0) {
                    d.usdc.safeTransfer(s.protocolFeeRecipient, residualIdle);
                    emit ResidualDustSwept(s.protocolFeeRecipient, residualIdle);
                }
            }
        }
        return _prepareCrystallizeFees(supply);
    }

    /// @notice Returns `activeNetAssetValueUsdc()` adjusted to back out realized two-bucket unwind conversion
    ///         PnL during `Unwinding` (`F-4`, `FC2-02`, `CRV-ECV-O3-07`) so fee crystallization & HWM updates
    ///         strictly reflect portfolio performance and NEVER fabricate positive NAV on an insolvent or
    ///         zero-equity vault (`grossUsdc <= debtUsdc`).
    function feeAdjustedNetAssetValueUsdc() public view returns (uint256) {
        (uint256 grossUsdc, uint256 debtUsdc) = activeGrossAndDebtUsdc();
        if (grossUsdc <= debtUsdc) return 0;
        uint256 activeNav = grossUsdc - debtUsdc;
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) return activeNav;
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (ep.totalShares == 0) return activeNav;
        int256 totalConvPnl;
        if (rb.legacyUnbucketed || rb.kycShares + rb.dexShares + rb.revokedShares != ep.totalShares) {
            // Back out any pre-activation `exitSUSDfrViaBestDex` conversion PnL (`CRV-ECV-O3-FC3-02`).
            totalConvPnl = rb.kycConvPnlUsdc;
        } else {
            totalConvPnl = rb.kycConvPnlUsdc + rb.dexConvPnlUsdc + rb.revokedConvPnlUsdc;
        }
        if (totalConvPnl == 0) return activeNav;
        int256 adj = int256(activeNav) - totalConvPnl;
        return adj <= 0 ? 0 : uint256(adj);
    }

    /// @notice Computes fee minting allocation, enforces fail-open sanction resilience, updates HWM,
    ///         and emits fee events; caller executes `_mint` for any nonzero `protoShares`/`distShares`.
    function prepareCrystallizeFees()
        external
        returns (address protoRec, uint256 protoShares, address distRec, uint256 distShares)
    {
        return _prepareCrystallizeFees(IERC20(address(this)).totalSupply());
    }

    function _prepareCrystallizeFees(uint256 supply)
        internal
        returns (address protoRec, uint256 protoShares, address distRec, uint256 distShares)
    {
        EquityCarryVaultCowLib.requireSharePricingReady();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        {
            IMorphoBlue m = IMorphoBlue(s.bindings.morpho);
            m.accrueInterest(m.idToMarketParams(s.bindings.morphoMarketId));
        }
        uint64 nowTs = uint64(block.timestamp);
        if (supply == 0 || (s.managementFeeBps == 0 && s.performanceFeeBps == 0)) {
            if (nowTs > s.lastFeeAccrualAt) s.lastFeeAccrualAt = nowTs;
            return (address(0), 0, address(0), 0);
        }

        uint256 activeNav = feeAdjustedNetAssetValueUsdc();
        (uint256 feeShares, uint256 newHwmWad) = EquityCarryVaultMath.computeFeeShares(
            EquityCarryVaultMath.FeeCalcInput({
                activeNavUsdc: activeNav,
                totalShares: supply,
                lastAccrualAt: s.lastFeeAccrualAt,
                nowTs: nowTs,
                highWaterMarkWad: s.highWaterMarkWad,
                mgmtFeeBps: s.managementFeeBps,
                perfFeeBps: s.performanceFeeBps
            })
        );
        if (nowTs > s.lastFeeAccrualAt) s.lastFeeAccrualAt = nowTs;

        if (feeShares == 0) {
            if (newHwmWad > s.highWaterMarkWad) s.highWaterMarkWad = newHwmWad;
            return (address(0), 0, address(0), 0);
        }

        IComplianceRegistry compliance_ = IComplianceRegistry(s.compliance);
        protoRec = s.protocolFeeRecipient;
        if (compliance_.isJurisdictionBlocked(protoRec)) {
            uint256 curWad = EquityCarryVaultMath.navPerShareWad(activeNav, supply);
            if (curWad > s.highWaterMarkWad) s.highWaterMarkWad = curWad;
            emit FeeMintSkippedSanctioned(protoRec, feeShares);
            return (address(0), 0, address(0), 0);
        }

        s.highWaterMarkWad = newHwmWad;
        distRec = s.distributorFeeRecipient;
        if (s.distributorFeeShareBps > 0 && distRec != address(0)) {
            distShares = Math.mulDiv(feeShares, s.distributorFeeShareBps, BPS);
            if (distShares > 0 && compliance_.isJurisdictionBlocked(distRec)) {
                emit FeeRedirectedFromSanctionedDistributor(distRec, protoRec, distShares);
                distShares = 0;
            }
        }
        protoShares = feeShares - distShares;
        emit FeesCrystallized(feeShares, protoShares, distShares, newHwmWad);
    }

    /// @notice Downward-only balance reconciliation (`OPERATOR_ROLE`, callable in both `Open` and `Unwinding`
    ///         epochs): clamps tracked balances down to live balances after Morpho liquidations/losses without
    ///         adopting donations (`M-03`, `LOW-2`). Strictly NAV-invariant since `min(live, min(live, tracked)) == min(live, tracked)`.
    function syncTrackedBalances() external {
        if (IERC20(address(this)).totalSupply() == 0) revert ECV_ZeroAmount();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        Deps memory d = _deps();
        uint256 liveColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
        uint256 liveSusdfr = d.susdfr.balanceOf(address(this));
        uint256 liveUsdfr = d.usdfr.balanceOf(address(this));
        uint256 liveTarget = d.targetAsset.balanceOf(address(this));

        if (liveColl < s.trackedMorphoCollateralShares) s.trackedMorphoCollateralShares = liveColl;
        if (liveSusdfr < s.trackedIdleSusdfr) s.trackedIdleSusdfr = liveSusdfr;
        if (liveUsdfr < s.trackedIdleUsdfr) s.trackedIdleUsdfr = liveUsdfr;
        if (s.currentUnwindUsdfrPool > s.trackedIdleUsdfr) s.currentUnwindUsdfrPool = s.trackedIdleUsdfr;
        if (liveTarget < s.trackedTargetBalance) s.trackedTargetBalance = liveTarget;
        uint256 liveTargetExcess = liveTarget > s.trackedTargetBalance ? liveTarget - s.trackedTargetBalance : 0;
        if (s.reservedTargetSurplus > liveTargetExcess) s.reservedTargetSurplus = liveTargetExcess;
        emit TrackedBalancesSynced(
            s.trackedMorphoCollateralShares, s.trackedIdleSusdfr, s.trackedIdleUsdfr, s.trackedTargetBalance
        );
    }

    /// @notice Governance-approved upward adoption of an exact positive target-asset corporate-action rebase
    ///         (e.g., equity stock split) or quarantined CoW positive surplus (`M-03`, `CRV-ECV-COW-03`, `CRV-ECV-COW-11`).
    ///         Permitted in both `Open` and `Unwinding` epochs while no CoW order is active so stock splits during
    ///         redemption unwinding can always be adopted before `finalizeRedeemEpoch`.
    function adoptTargetRebase(uint256 exactDelta) external {
        if (IERC20(address(this)).totalSupply() == 0 || exactDelta == 0) revert ECV_ZeroAmount();
        EquityCarryVaultCowLib.requireNoCowOrderOrPendingCleanup();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        Deps memory d = _deps();
        uint256 liveTarget = d.targetAsset.balanceOf(address(this));
        uint256 availableExcess = liveTarget > s.trackedTargetBalance ? liveTarget - s.trackedTargetBalance : 0;
        if (exactDelta > availableExcess) revert ECV_InsufficientTargetBalance(exactDelta, availableExcess);
        s.trackedTargetBalance += exactDelta;
        if (s.reservedTargetSurplus > 0) {
            s.reservedTargetSurplus = exactDelta >= s.reservedTargetSurplus ? 0 : s.reservedTargetSurplus - exactDelta;
        }
        emit TargetRebaseAdopted(exactDelta, s.trackedTargetBalance);
    }

    function sweepUntrackedDonation(address token, address to) external returns (uint256 excess) {
        if (token == address(0) || to == address(0) || to == address(this)) revert ECV_ZeroAddress();
        EquityCarryVaultCowLib.requireNoCowOrderOrPendingCleanup();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (IComplianceRegistry(s.compliance).isJurisdictionBlocked(to)) revert ECV_SanctionedAddress(to);
        Deps memory d = _deps();
        if (token == address(d.usdc) || token == address(this)) revert ECV_UnsupportedSweepToken(token);

        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 tracked;
        if (token == address(d.susdfr)) {
            tracked = s.trackedIdleSusdfr;
        } else if (token == address(d.usdfr)) {
            tracked = s.trackedIdleUsdfr;
        } else if (token == address(d.targetAsset)) {
            tracked = s.trackedTargetBalance + s.reservedTargetSurplus;
        }
        if (bal <= tracked) revert ECV_NothingToSweep();
        excess = bal - tracked;
        IERC20(token).safeTransfer(to, excess);
        emit UntrackedDonationSwept(token, to, excess);
    }

    function supplyCollateralAndDeployTarget(
        uint256 usdcForSusdfr,
        uint256 susdfrAcquired,
        uint256 maxBorrowUsdc,
        uint256 minTargetOut,
        SplitLeg[] calldata targetSplitLegs,
        bytes[] calldata targetRouteData
    ) external {
        Deps memory d = _deps();
        uint256 usdcBorrowed = _supplyCollateralAndBorrow(d, susdfrAcquired, maxBorrowUsdc, targetSplitLegs.length == 0);
        uint256 preTargetBal = d.targetAsset.balanceOf(address(this));
        uint256 targetAcquired = usdcBorrowed > 0
            ? _buyTargetSplitOrBest(d, usdcBorrowed, minTargetOut, targetSplitLegs, targetRouteData)
            : 0;
        if (targetAcquired > 0) {
            _recordTargetAcquired(preTargetBal, targetAcquired);
        }

        (,, uint256 postLtvBps,) = d.oracle.morphoPositionHealth(address(this));
        emit CapitalDeployed(usdcForSusdfr, susdfrAcquired, usdcBorrowed, targetAcquired, postLtvBps);
    }

    /// @notice Vault-native Just-In-Time (JIT) TWAP buy tranche (`OPERATOR_ROLE`, Open epoch only).
    /// @dev Draws Morpho Blue USDC borrow headroom strictly bounded by tracked `sUSDfr` collateral and
    ///      `targetLtvBps`, immediately routing into `targetAsset` via `BestExecutionRouter` with zero
    ///      external escrow custody or idle borrow drag.
    function deployTargetTranche(
        uint256 borrowUsdc,
        uint256 minTargetOut,
        SplitLeg[] calldata targetSplitLegs,
        bytes[] calldata targetRouteData
    ) external returns (uint256 targetAcquired) {
        if (borrowUsdc == 0 || IERC20(address(this)).totalSupply() == 0) revert ECV_ZeroAmount();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.depositsPaused) revert ECV_DepositsPaused();
        if (!IComplianceRegistry(s.compliance).isAllowed(address(this))) revert ECV_VaultNotKycAllowed();
        Deps memory d = _deps();
        if (!d.oracle.isCreditExitHealthy()) revert ECV_CreditExitUnhealthy();
        if (s.redeemEpochs[s.currentRedeemEpoch].status != EquityCarryVaultMath.RedeemEpochStatus.Open) {
            revert ECV_RedeemEpochUnwinding();
        }

        (uint256 usdcBorrowed, uint256 postLtvBps) = _borrowForTargetTranche(d, borrowUsdc, targetSplitLegs.length == 0);
        uint256 preTargetBal = d.targetAsset.balanceOf(address(this));
        targetAcquired = _buyTargetSplitOrBest(d, usdcBorrowed, minTargetOut, targetSplitLegs, targetRouteData);
        _recordTargetAcquired(preTargetBal, targetAcquired);
        emit TargetTrancheDeployed(usdcBorrowed, targetAcquired, postLtvBps);
    }

    function _borrowForTargetTranche(Deps memory d, uint256 borrowUsdc, bool clampToAvailLiquidity)
        internal
        returns (uint256 usdcBorrowed, uint256 postLtvBps)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        d.morpho.accrueInterest(mp);

        (uint256 effCollUsdc, uint256 toBorrow) = _sizeTrancheBorrow(d, borrowUsdc, clampToAvailLiquidity);

        (usdcBorrowed,) = d.morpho.borrow(mp, toBorrow, 0, address(this), address(this));
        (, uint256 postDebtUsdc, uint256 livePostLtvBps, uint256 postBorrowRateBps) =
            d.oracle.morphoPositionHealth(address(this));
        uint256 trackedPostLtvBps =
            effCollUsdc == 0 ? type(uint256).max : Math.mulDiv(postDebtUsdc, BPS, effCollUsdc, Math.Rounding.Ceil);
        postLtvBps = trackedPostLtvBps > livePostLtvBps ? trackedPostLtvBps : livePostLtvBps;
        if (postBorrowRateBps > s.maxOpenBorrowRateBps) {
            revert ECV_BorrowRateTooHigh(postBorrowRateBps, s.maxOpenBorrowRateBps);
        }
        if (postLtvBps > s.maxOpenLtvBps) revert ECV_MaxOpenLtvExceeded(postLtvBps, s.maxOpenLtvBps);
    }

    function _sizeTrancheBorrow(Deps memory d, uint256 borrowUsdc, bool clampToAvailLiquidity)
        internal
        returns (uint256 effCollUsdc, uint256 toBorrow)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
        uint256 effCollShares = rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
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
        if (clampToAvailLiquidity) {
            uint256 availLiq = _availableMorphoUsdc(d);
            if (toBorrow > availLiq) toBorrow = availLiq;
        }
        if (toBorrow == 0) revert ECV_ZeroAmount();
    }

    function rebalanceLtv(
        address caller,
        uint256 targetToSell,
        uint256 idleUsdcToUse,
        uint256 minUsdcOut,
        bytes[] calldata targetRouteData
    ) external returns (uint256 usdcRepaid) {
        Deps memory d = _deps();
        d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 debtBefore;
        uint256 preLtvBps;
        try d.oracle.morphoPositionHealth(address(this)) returns (
            uint256, uint256 oracleDebt, uint256 oracleLtvBps, uint256 borrowRateBps
        ) {
            debtBefore = oracleDebt;
            preLtvBps = _worstMorphoLtvBps(d, oracleDebt, oracleLtvBps);
            if (preLtvBps < s.rebalanceTriggerLtvBps && borrowRateBps <= s.maxOpenBorrowRateBps) {
                revert ECV_RebalanceNotNeeded(preLtvBps, borrowRateBps);
            }
        } catch {
            debtBefore = _liveMorphoDebtUsdc(d);
            preLtvBps = BPS;
        }

        if (debtBefore == 0) revert ECV_ZeroAmount();
        if (targetToSell == 0 && idleUsdcToUse == 0) revert ECV_ZeroAmount();

        uint256 usdcProceeds;
        if (idleUsdcToUse > 0) {
            uint256 availIdle = activeIdleUsdc(d.usdc);
            if (idleUsdcToUse > availIdle) revert ECV_InsufficientIdleUsdc(idleUsdcToUse, availIdle);
            usdcProceeds += idleUsdcToUse;
        }
        if (targetToSell > 0) {
            uint256 preTargetBal = d.targetAsset.balanceOf(address(this));
            uint256 prevTrackedTarget = preTargetBal < s.trackedTargetBalance ? preTargetBal : s.trackedTargetBalance;
            bool isEmergencyLtv = preLtvBps >= s.emergencyDeleverageLtvBps;
            usdcProceeds += _sellTargetBestForRebalance(d, targetToSell, minUsdcOut, isEmergencyLtv, targetRouteData);
            s.trackedTargetBalance = targetToSell >= prevTrackedTarget ? 0 : prevTrackedTarget - targetToSell;
        }

        usdcRepaid = _repayMorphoUpTo(d, usdcProceeds);
        uint256 postLtvBps;
        try d.oracle.morphoPositionHealth(address(this)) returns (uint256, uint256 debtAfter, uint256 ltvAfter, uint256)
        {
            postLtvBps = _worstMorphoLtvBps(d, debtAfter, ltvAfter);
        } catch {
            postLtvBps = _liveMorphoDebtUsdc(d) == 0 ? 0 : BPS;
        }
        emit LtvRebalanced(caller, targetToSell, usdcRepaid, preLtvBps, postLtvBps);
    }

    function repayMorphoFromIdle(uint256 maxUsdcToRepay) external returns (uint256 actualRepaid) {
        if (maxUsdcToRepay == 0) revert ECV_ZeroAmount();
        Deps memory d = _deps();
        uint256 avail = activeIdleUsdc(d.usdc);
        if (maxUsdcToRepay > avail) revert ECV_InsufficientIdleUsdc(maxUsdcToRepay, avail);
        d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
        return _repayMorphoUpTo(d, maxUsdcToRepay);
    }

    // ── Internal Helpers ─────────────────────────────────────────────────

    function _sellTargetBestForRebalance(
        Deps memory d,
        uint256 targetToSell,
        uint256 callerMinUsdcOut,
        bool isEmergencyLtv,
        bytes[] calldata targetRouteData
    ) internal returns (uint256 soldUsdc) {
        uint256 rawBal = d.targetAsset.balanceOf(address(this));
        uint256 trackedBal = EquityCarryVaultMath.vaultStorage().trackedTargetBalance;
        uint256 targetBal = rawBal < trackedBal ? rawBal : trackedBal;
        if (targetToSell > targetBal) revert ECV_InsufficientTargetBalance(targetToSell, targetBal);

        uint16 slippageBps = EquityCarryVaultMath.vaultStorage().maxSlippageBps;
        uint256 effMinOut;
        try d.oracle.targetToUsdcMin(targetToSell, slippageBps) returns (uint256 liveMin) {
            effMinOut = liveMin > callerMinUsdcOut ? liveMin : callerMinUsdcOut;
        } catch (bytes memory reason) {
            if (!isEmergencyLtv) {
                assembly {
                    revert(add(reason, 32), mload(reason))
                }
            }
            if (callerMinUsdcOut == 0) revert ECV_ZeroAmount();
            uint256 emergMin = d.oracle.emergencyTargetToUsdcMin(targetToSell, slippageBps);
            effMinOut = emergMin > callerMinUsdcOut ? emergMin : callerMinUsdcOut;
        }

        _approveTargetSellSpenders(d, targetToSell);
        (soldUsdc,) = d.router.executeBestTargetSell(targetToSell, effMinOut, address(this), targetRouteData);
        _clearTargetSellSpenders(d);
    }

    function _approveTargetSellSpenders(Deps memory d, uint256 amount) internal {
        d.targetAsset.forceApprove(address(d.router), amount);
        uint256 count = d.router.targetRouteCount();
        for (uint256 i = 0; i < count; ++i) {
            (address rt, bool active) = d.router.getTargetRoute(i);
            if (active && ITargetAssetRoute(rt).routeKind() == TargetRouteKind.ERC4626Vault) {
                d.targetAsset.forceApprove(rt, amount);
            }
        }
    }

    function _clearTargetSellSpenders(Deps memory d) internal {
        d.targetAsset.forceApprove(address(d.router), 0);
        uint256 count = d.router.targetRouteCount();
        for (uint256 i = 0; i < count; ++i) {
            (address rt, bool active) = d.router.getTargetRoute(i);
            if (active && ITargetAssetRoute(rt).routeKind() == TargetRouteKind.ERC4626Vault) {
                d.targetAsset.forceApprove(rt, 0);
            }
        }
    }

    function _valueUsdfrUsdc(Deps memory d, uint256 usdfrAmount) internal view returns (uint256) {
        if (usdfrAmount < USDFR_WHOLE_USDC_UNIT) return 0;
        if (d.controller.backingInvariantHolds()) {
            return usdfrAmount / USDFR_WHOLE_USDC_UNIT;
        }
        uint256 supply = d.controller.totalUSDfr();
        uint256 backing = d.controller.recognizedBackingValue();
        if (supply == 0 || backing == 0) return 0;
        uint256 effectiveBacking = backing < supply ? backing : supply;
        uint256 aligned = usdfrAmount - (usdfrAmount % USDFR_WHOLE_USDC_UNIT);
        return Math.mulDiv(aligned, effectiveBacking, supply) / USDFR_WHOLE_USDC_UNIT;
    }

    function _buyTargetSplitOrBest(
        Deps memory d,
        uint256 usdcForTarget,
        uint256 callerMinOut,
        SplitLeg[] calldata splitLegs,
        bytes[] calldata benchmarkData
    ) internal returns (uint256 targetAcquired) {
        uint16 slippageBps = EquityCarryVaultMath.vaultStorage().maxSlippageBps;
        uint256 oracleMinTotal = d.oracle.usdcToTargetMin(usdcForTarget, slippageBps);
        uint256 minTargetOut = callerMinOut > oracleMinTotal ? callerMinOut : oracleMinTotal;
        d.usdc.forceApprove(address(d.router), usdcForTarget);
        if (splitLegs.length > 0) {
            SplitLeg[] memory hardened = new SplitLeg[](splitLegs.length);
            for (uint256 i = 0; i < splitLegs.length; ++i) {
                uint256 oracleMin = d.oracle.usdcToTargetMin(splitLegs[i].amountIn, slippageBps);
                uint256 effMin = splitLegs[i].minAmountOut > oracleMin ? splitLegs[i].minAmountOut : oracleMin;
                if (effMin == 0) revert ECV_ZeroAmount();
                hardened[i] = SplitLeg({
                    routeIndex: splitLegs[i].routeIndex,
                    amountIn: splitLegs[i].amountIn,
                    minAmountOut: effMin,
                    routeData: splitLegs[i].routeData
                });
            }
            targetAcquired =
                d.router.executeSplitTargetBuy(usdcForTarget, minTargetOut, address(this), hardened, benchmarkData);
        } else {
            (targetAcquired,) = d.router.executeBestTargetBuy(usdcForTarget, minTargetOut, address(this), benchmarkData);
        }
        d.usdc.forceApprove(address(d.router), 0);
    }

    function _supplyCollateralAndBorrow(
        Deps memory d,
        uint256 susdfrShares,
        uint256 maxBorrowUsdc,
        bool clampToAvailLiquidity
    ) internal returns (uint256 usdcBorrowed) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        d.morpho.accrueInterest(mp);

        {
            uint256 prevColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
            uint256 prevTracked =
                prevColl < s.trackedMorphoCollateralShares ? prevColl : s.trackedMorphoCollateralShares;
            IERC20(address(d.susdfr)).forceApprove(address(d.morpho), susdfrShares);
            d.morpho.supplyCollateral(mp, susdfrShares, address(this), "");
            IERC20(address(d.susdfr)).forceApprove(address(d.morpho), 0);
            s.trackedMorphoCollateralShares = prevTracked + susdfrShares;
        }

        (uint256 effCollUsdc, uint256 toBorrow) = _sizeBorrowForSupply(d, maxBorrowUsdc, clampToAvailLiquidity);
        if (toBorrow > 0) {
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

    function _sizeBorrowForSupply(Deps memory d, uint256 maxBorrowUsdc, bool clampToAvailLiquidity)
        internal
        returns (uint256 effCollUsdc, uint256 toBorrow)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
        uint256 effCollShares = rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
        if (effCollShares < s.trackedMorphoCollateralShares) {
            s.trackedMorphoCollateralShares = effCollShares;
        }
        uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(effCollShares);
        (uint256 collUsdc, uint256 debtUsdc,,) = d.oracle.morphoPositionHealth(address(this));
        effCollUsdc = trackedCollUsdc < collUsdc ? trackedCollUsdc : collUsdc;

        toBorrow = EquityCarryVaultMath.computeTargetBorrowUsdc(effCollUsdc, debtUsdc, s.targetLtvBps, s.maxOpenLtvBps);
        if (toBorrow > maxBorrowUsdc) {
            toBorrow = maxBorrowUsdc;
        }
        if (clampToAvailLiquidity) {
            uint256 availLiq = _availableMorphoUsdc(d);
            if (toBorrow > availLiq) toBorrow = availLiq;
        }
    }

    /// @dev Clamps prior `trackedTargetBalance` to the pre-buy live balance before crediting newly
    ///      acquired target tokens so negative rebases cannot leave stale headroom (`CRV-ECV-FC-03`).
    function _recordTargetAcquired(uint256 preTargetBal, uint256 targetAcquired) internal {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 prevTracked = preTargetBal < s.trackedTargetBalance ? preTargetBal : s.trackedTargetBalance;
        s.trackedTargetBalance = prevTracked + targetAcquired;
    }

    /// @dev Returns `max(liveLtvBps, trackedLtvBps)` so unsolicited Morpho collateral donations cannot
    ///      suppress `rebalanceLtv` triggers or understate post-rebalance LTV (`CRV-ECV-FC-01`).
    function _worstMorphoLtvBps(Deps memory d, uint256 debtUsdc, uint256 liveLtvBps) internal view returns (uint256) {
        if (debtUsdc == 0) return liveLtvBps;
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
        uint256 effCollShares = rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
        uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(effCollShares);
        uint256 trackedLtvBps =
            trackedCollUsdc == 0 ? type(uint256).max : Math.mulDiv(debtUsdc, BPS, trackedCollUsdc, Math.Rounding.Ceil);
        return trackedLtvBps > liveLtvBps ? trackedLtvBps : liveLtvBps;
    }

    function _availableMorphoUsdc(Deps memory d) internal view returns (uint256) {
        MorphoMarketState memory ms = d.morpho.market(d.morphoMarketId);
        return ms.totalSupplyAssets > ms.totalBorrowAssets ? uint256(ms.totalSupplyAssets - ms.totalBorrowAssets) : 0;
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

    function activeIdleUsdc(IERC20 usdcToken) internal view returns (uint256) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 bal = usdcToken.balanceOf(address(this));
        uint256 reserved = s.pendingDepositEscrowUsdc + s.claimableRedemptionEscrowUsdc;
        return bal > reserved ? bal - reserved : 0;
    }
}
