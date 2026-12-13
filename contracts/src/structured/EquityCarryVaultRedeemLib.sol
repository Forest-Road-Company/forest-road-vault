// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {ITargetAssetRoute, SplitLeg, TargetRouteKind} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IMorphoBlue, MorphoMarketParams, MorphoMarketState, MorphoPosition} from "./interfaces/IMorphoBlue.sol";

interface IRedeemPausableCheck {
    function paused() external view returns (bool);
}

interface IRedeemReserveOperationalCheck {
    function paused() external view returns (bool);
    function idleCustodyShortfall() external view returns (uint256);
    function reserveLossArm()
        external
        view
        returns (uint256 armId, uint256 incidentId, bytes32 evidenceHash, bool armsEnabled);
    function activeReserveLossIncident() external view returns (uint256 incidentId, bytes32 evidenceHash);
    function requireAccrualFresh() external view;
}

/// @title EquityCarryVaultRedeemLib
/// @notice External linked `DELEGATECALL` library for `EquityCarryVault` handling the quarterly
///         redemption unwind, Morpho collateral withdrawal, secondary `sUSDfr` DEX exit, canonical
///         `RedemptionQueue` queueing/claiming, `USDfr` redemption, and epoch finalization.
library EquityCarryVaultRedeemLib {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = EquityCarryVaultMath.BPS;
    uint256 internal constant USDFR_WHOLE_USDC_UNIT = 1e12;
    uint256 internal constant MAX_AUTO_PAR_SWEEP_USDFR = 1_000e18;
    uint256 internal constant MAX_FULL_REDEEM_DUST_USDC = 100e6;
    uint256 internal constant MAX_ACTIVE_QUEUE_REQUESTS = 32;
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

    event TargetUnwoundForEpoch(
        uint256 indexed epochId, uint256 targetSold, uint256 usdcReceived, uint256 morphoRepaid
    );
    event SUSDfrExitedViaDex(uint256 indexed epochId, uint256 susdfrSold, uint256 usdcReceived);
    event SUSDfrQueuedForRedeem(uint256 indexed epochId, uint256 indexed queueRequestId, uint256 susdfrShares);
    event SUSDfrQueueClaimed(
        uint256 indexed epochId, uint256 indexed queueRequestId, uint256 usdfrClaimed, uint256 usdcReceived
    );
    event IdleUsdfrRedeemed(uint256 usdfrBurned, uint256 usdcReceived);
    event RedeemEpochUnwindStarted(uint256 indexed epochId, uint256 totalShares, uint256 estimatedTargetUsdc);
    event RedeemEpochFinalized(uint256 indexed epochId, uint256 sharesBurned, uint256 totalUsdcPayout);

    error ECV_ZeroAmount();
    error ECV_MaxOpenLtvExceeded(uint256 ltvBps, uint16 maxAllowedBps);
    error ECV_InsufficientIdleUsdc(uint256 needed, uint256 available);
    error ECV_CollateralWithdrawExceedsSafeCap(uint256 requested, uint256 maxAllowed);
    error ECV_RedeemEpochUnwinding();
    error ECV_RedeemNoticeCutoffNotReached(uint64 cutoffAt, uint256 nowTs);
    error ECV_RedeemEpochNotUnwinding();
    error ECV_QueueRequestUnknown(uint256 requestId);
    error ECV_QueueNotReady(uint256 requestId);
    error ECV_InsufficientTargetBalance(uint256 requested, uint256 available);
    error ECV_InsufficientSUSDfrBalance(uint256 requested, uint256 available);
    error ECV_InsufficientUsdfrBalance(uint256 requested, uint256 available);
    error ECV_OpenQueuePositionsRemain(uint256 remainingShares);
    error ECV_MaxQueuePositionsReached();
    error ECV_UnredeemedUsdfrRemains(uint256 idleUsdfr);
    error ECV_SlippageExceeded(uint256 minOut, uint256 actualOut);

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

    function startRedeemEpochUnwind(uint256 totalSupply_, uint256 activeNav_) external returns (uint256 epochId) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        epochId = s.currentRedeemEpoch;
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != EquityCarryVaultMath.RedeemEpochStatus.Open) revert ECV_RedeemEpochUnwinding();
        if (block.timestamp < ep.noticeCutoffAt) {
            revert ECV_RedeemNoticeCutoffNotReached(ep.noticeCutoffAt, block.timestamp);
        }

        if (ep.totalShares == 0) {
            ep.status = EquityCarryVaultMath.RedeemEpochStatus.Claimable;
            ep.finalizedAt = uint64(block.timestamp);
            EquityCarryVaultMath.openNextRedeemEpoch(ep.epochEndsAt);
            emit RedeemEpochFinalized(epochId, 0, 0);
            return epochId;
        }

        uint256 estTargetUsdc = Math.mulDiv(activeNav_, ep.totalShares, totalSupply_);
        ep.status = EquityCarryVaultMath.RedeemEpochStatus.Unwinding;
        ep.targetUsdcLocked = estTargetUsdc;
        emit RedeemEpochUnwindStarted(epochId, ep.totalShares, estTargetUsdc);
    }

    function unwindTargetForEpoch(
        uint256 targetToSell,
        uint256 minUsdcOut,
        bool repayAllProceeds,
        SplitLeg[] calldata splitLegs,
        bytes[] calldata routeDataList
    ) external returns (uint256 usdcReceived, uint256 morphoRepaid) {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        if (s.redeemEpochs[epochId].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            revert ECV_RedeemEpochNotUnwinding();
        }
        if (targetToSell == 0) revert ECV_ZeroAmount();
        uint256 prevTrackedTarget;
        {
            uint256 rawBal = d.targetAsset.balanceOf(address(this));
            prevTrackedTarget = rawBal < s.trackedTargetBalance ? rawBal : s.trackedTargetBalance;
            if (targetToSell > prevTrackedTarget) revert ECV_InsufficientTargetBalance(targetToSell, prevTrackedTarget);
        }

        d.morpho.accrueInterest(d.morpho.idToMarketParams(d.morphoMarketId));
        {
            uint256 oracleMin = d.oracle.targetToUsdcMin(targetToSell, s.maxSlippageBps);
            if (oracleMin > minUsdcOut) minUsdcOut = oracleMin;
        }

        _approveTargetSellSpenders(d, targetToSell);
        if (splitLegs.length > 0) {
            SplitLeg[] memory hardened = _hardenTargetSellLegs(d.oracle, s.maxSlippageBps, splitLegs);
            usdcReceived =
                d.router.executeSplitTargetSell(targetToSell, minUsdcOut, address(this), hardened, routeDataList);
        } else {
            (usdcReceived,) = d.router.executeBestTargetSell(targetToSell, minUsdcOut, address(this), routeDataList);
        }
        _clearTargetSellSpenders(d);

        s.trackedTargetBalance = prevTrackedTarget - targetToSell;

        if (repayAllProceeds) {
            morphoRepaid = _repayMorphoUpTo(d, usdcReceived);
        }
        emit TargetUnwoundForEpoch(epochId, targetToSell, usdcReceived, morphoRepaid);
    }

    function withdrawMorphoCollateral(uint256 susdfrShares) external {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.redeemEpochs[s.currentRedeemEpoch].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            revert ECV_RedeemEpochNotUnwinding();
        }
        if (susdfrShares == 0) revert ECV_ZeroAmount();

        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        d.morpho.accrueInterest(mp);
        MorphoPosition memory pos = d.morpho.position(d.morphoMarketId, address(this));

        // Clamp prior tracked collateral upfront so indebted withdrawals strictly enforce `maxOpenLtvBps`
        // against tracked (non-donated) collateral (`CRV-ECV-FC-01`) and post-liquidation shortfalls cannot
        // leave excess tracked capacity (`M-01`).
        uint256 prevTracked = uint256(pos.collateral) < s.trackedMorphoCollateralShares
            ? uint256(pos.collateral)
            : s.trackedMorphoCollateralShares;

        uint256 maxSafe;
        if (pos.borrowShares == 0) {
            maxSafe = uint256(pos.collateral);
        } else {
            (uint256 collUsdc, uint256 debtUsdc,,) = d.oracle.morphoPositionHealth(address(this));
            uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(prevTracked);
            uint256 effCollUsdc = trackedCollUsdc < collUsdc ? trackedCollUsdc : collUsdc;
            // Cap indebted collateral withdrawal at `maxOpenLtvBps` (<= 75%, giving >= 11 pts buffer below 86% LLTV
            // during multi-week RedemptionQueue settlement rather than parking at 80% emergency LTV) (`M-6`, `CRV-ECV-FC-01`).
            maxSafe = EquityCarryVaultMath.computeMaxWithdrawableCollateral(
                prevTracked, effCollUsdc, debtUsdc, s.maxOpenLtvBps
            );
        }
        if (susdfrShares > maxSafe) revert ECV_CollateralWithdrawExceedsSafeCap(susdfrShares, maxSafe);

        uint256 preIdleSusdfr = d.susdfr.balanceOf(address(this));
        uint256 prevIdleTracked = preIdleSusdfr < s.trackedIdleSusdfr ? preIdleSusdfr : s.trackedIdleSusdfr;
        d.morpho.withdrawCollateral(mp, susdfrShares, address(this), address(this));

        uint256 trackedMoved = susdfrShares < prevTracked ? susdfrShares : prevTracked;
        s.trackedMorphoCollateralShares = prevTracked - trackedMoved;
        s.trackedIdleSusdfr = prevIdleTracked + trackedMoved;
    }

    function exitSUSDfrViaBestDex(uint256 susdfrShares, uint256 minUsdcOut, bytes[] calldata susdfrRouteData)
        external
        returns (uint256 usdcReceived)
    {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        if (s.redeemEpochs[epochId].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            revert ECV_RedeemEpochNotUnwinding();
        }
        if (susdfrShares == 0) revert ECV_ZeroAmount();
        uint256 rawBal = d.susdfr.balanceOf(address(this));
        uint256 availSusdfr = rawBal < s.trackedIdleSusdfr ? rawBal : s.trackedIdleSusdfr;
        if (susdfrShares > availSusdfr) revert ECV_InsufficientSUSDfrBalance(susdfrShares, availSusdfr);

        uint256 oracleMin = d.oracle.susdfrToUsdcMin(susdfrShares, s.maxSlippageBps);
        uint256 effMinOut = minUsdcOut > oracleMin ? minUsdcOut : oracleMin;
        IERC20(address(d.susdfr)).forceApprove(address(d.router), susdfrShares);
        (usdcReceived,) = d.router.executeBestSUSDfrSell(susdfrShares, effMinOut, address(this), susdfrRouteData);
        IERC20(address(d.susdfr)).forceApprove(address(d.router), 0);

        s.trackedIdleSusdfr = susdfrShares >= s.trackedIdleSusdfr ? 0 : s.trackedIdleSusdfr - susdfrShares;
        emit SUSDfrExitedViaDex(epochId, susdfrShares, usdcReceived);
    }

    function queueSUSDfrRedemption(uint256 susdfrShares) external returns (uint256 queueRequestId) {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        if (s.redeemEpochs[epochId].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            revert ECV_RedeemEpochNotUnwinding();
        }
        if (susdfrShares == 0) revert ECV_ZeroAmount();
        if (s.activeQueueRequestIds.length >= MAX_ACTIVE_QUEUE_REQUESTS) revert ECV_MaxQueuePositionsReached();
        uint256 rawBal = d.susdfr.balanceOf(address(this));
        uint256 availSusdfr = rawBal < s.trackedIdleSusdfr ? rawBal : s.trackedIdleSusdfr;
        if (susdfrShares > availSusdfr) revert ECV_InsufficientSUSDfrBalance(susdfrShares, availSusdfr);

        IERC20(address(d.susdfr)).forceApprove(address(d.queue), susdfrShares);
        queueRequestId = d.queue.requestRedeem(susdfrShares);
        IERC20(address(d.susdfr)).forceApprove(address(d.queue), 0);

        s.trackedIdleSusdfr = susdfrShares >= s.trackedIdleSusdfr ? 0 : s.trackedIdleSusdfr - susdfrShares;
        s.queuePositions[queueRequestId] =
            EquityCarryVaultMath.QueuePosition({redeemEpochId: epochId, sharesQueued: susdfrShares, active: true});
        s.activeQueueRequestIds.push(queueRequestId);
        s.queueIndexPlusOne[queueRequestId] = s.activeQueueRequestIds.length;
        s.totalQueuedSusdfrShares += susdfrShares;

        emit SUSDfrQueuedForRedeem(epochId, queueRequestId, susdfrShares);
    }

    function claimQueuedSUSDfrRedemption(uint256 queueRequestId, bool redeemNow, uint256 minUsdcOut, uint256 deadline)
        external
        returns (uint256 usdfrClaimed, uint256 usdcReceived)
    {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.QueuePosition storage qp = s.queuePositions[queueRequestId];
        if (!qp.active) revert ECV_QueueRequestUnknown(queueRequestId);

        (, uint256 sharesRemaining, uint256 assetsClaimable,,) = d.queue.request(queueRequestId);
        if (assetsClaimable == 0) revert ECV_QueueNotReady(queueRequestId);

        uint256 totalUsdfrAfter;
        {
            uint256 usdfrBefore = d.usdfr.balanceOf(address(this));
            uint256 prevTrackedUsdfr = usdfrBefore < s.trackedIdleUsdfr ? usdfrBefore : s.trackedIdleUsdfr;
            d.queue.claim(queueRequestId);
            totalUsdfrAfter = d.usdfr.balanceOf(address(this));
            usdfrClaimed = totalUsdfrAfter - usdfrBefore;
            s.trackedIdleUsdfr = prevTrackedUsdfr + usdfrClaimed;
        }

        {
            uint256 filledShares = qp.sharesQueued - sharesRemaining;
            if (filledShares > 0) {
                s.totalQueuedSusdfrShares -= filledShares;
                qp.sharesQueued = sharesRemaining;
            }
            if (sharesRemaining == 0) {
                qp.active = false;
                _removeActiveQueueRequest(s, queueRequestId);
            }
        }

        if (redeemNow) {
            uint256 redeemTarget = totalUsdfrAfter < s.trackedIdleUsdfr ? totalUsdfrAfter : s.trackedIdleUsdfr;
            uint256 burned;
            (burned, usdcReceived) = _redeemAlignedUsdfr(d, redeemTarget, minUsdcOut, deadline);
            s.trackedIdleUsdfr = burned >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - burned;
        }

        emit SUSDfrQueueClaimed(qp.redeemEpochId, queueRequestId, usdfrClaimed, usdcReceived);
    }

    function redeemIdleUsdfr(uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline)
        external
        returns (uint256 usdfrBurned, uint256 usdcReceived)
    {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 bal = d.usdfr.balanceOf(address(this));
        uint256 trackedAvail = bal < s.trackedIdleUsdfr ? bal : s.trackedIdleUsdfr;
        uint256 toRedeem = usdfrAmount == type(uint256).max ? trackedAvail : usdfrAmount;
        if (toRedeem > trackedAvail) revert ECV_InsufficientUsdfrBalance(toRedeem, trackedAvail);
        uint256 aligned = toRedeem - (toRedeem % USDFR_WHOLE_USDC_UNIT);
        if (aligned == 0) revert ECV_ZeroAmount();

        // Enforce on-chain backing/slippage floor alongside operator `minUsdcOut` (`L-10`).
        uint256 effMinOut = _usdfrRedeemFloor(d, aligned, minUsdcOut, s.maxSlippageBps);
        uint256 usdcBefore = d.usdc.balanceOf(address(this));
        d.usdfr.forceApprove(address(d.controller), aligned);
        d.controller.redeem(aligned, effMinOut, deadline);
        d.usdfr.forceApprove(address(d.controller), 0);
        usdfrBurned = bal - d.usdfr.balanceOf(address(this));
        usdcReceived = d.usdc.balanceOf(address(this)) - usdcBefore;
        s.trackedIdleUsdfr = usdfrBurned >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - usdfrBurned;

        emit IdleUsdfrRedeemed(usdfrBurned, usdcReceived);
    }

    function sweepSmallIdleUsdfrBeforeFinalize() external {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[s.currentRedeemEpoch];
        if (ep.status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) revert ECV_RedeemEpochNotUnwinding();

        uint256 balUsdfr = d.usdfr.balanceOf(address(this));
        uint256 trackedUsdfr = balUsdfr < s.trackedIdleUsdfr ? balUsdfr : s.trackedIdleUsdfr;
        if (trackedUsdfr < USDFR_WHOLE_USDC_UNIT) return;
        uint256 aligned = trackedUsdfr - (trackedUsdfr % USDFR_WHOLE_USDC_UNIT);
        if (aligned == 0 || aligned > MAX_AUTO_PAR_SWEEP_USDFR) return;

        uint256 usdcBefore = d.usdc.balanceOf(address(this));
        d.usdfr.forceApprove(address(d.controller), aligned);
        try d.controller.redeem(aligned) {} catch {}
        d.usdfr.forceApprove(address(d.controller), 0);
        uint256 burned = balUsdfr - d.usdfr.balanceOf(address(this));
        if (burned > 0) {
            s.trackedIdleUsdfr = burned >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - burned;
            emit IdleUsdfrRedeemed(burned, d.usdc.balanceOf(address(this)) - usdcBefore);
        }
    }

    function prepareFinalizeRedeemEpoch(uint256 supplyBefore, uint256 activeNav)
        external
        returns (uint256 epochId, uint256 burnedShares, uint256 exactPayoutUsdc)
    {
        Deps memory d = _deps();
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        epochId = s.currentRedeemEpoch;
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) revert ECV_RedeemEpochNotUnwinding();
        // Full 100% exits must clear all open RedemptionQueue positions so zero shares are stranded at totalSupply == 0.
        // Partial exits may finalize immediately once idle USDC covers payout (`M-1`) while open queue tails settle
        // for continuing holders (conservatively marked at `SUSDfrExitValueOracle` exit price in `activeNav`).
        if (ep.totalShares == supplyBefore && s.totalQueuedSusdfrShares != 0) {
            revert ECV_OpenQueuePositionsRemain(s.totalQueuedSusdfrShares);
        }

        uint256 balUsdfr = d.usdfr.balanceOf(address(this));
        uint256 idleUsdfr = balUsdfr < s.trackedIdleUsdfr ? balUsdfr : s.trackedIdleUsdfr;
        if (idleUsdfr >= USDFR_WHOLE_USDC_UNIT) {
            if (idleUsdfr > MAX_AUTO_PAR_SWEEP_USDFR || !_isUnredeemableSubParDust(d, idleUsdfr)) {
                revert ECV_UnredeemedUsdfrRemains(idleUsdfr);
            }
        }

        (, uint256 remDebt, uint256 postLtvBps,) = d.oracle.morphoPositionHealth(address(this));
        exactPayoutUsdc = supplyBefore == 0 ? 0 : Math.mulDiv(activeNav, ep.totalShares, supplyBefore);
        uint256 availIdle = _activeIdleUsdc(d.usdc, s);
        // Dust clamp applies strictly to 100% full-supply exits (`H-02`) so partial exits never transfer
        // value from exiting LPs to remaining shareholders.
        if (ep.totalShares == supplyBefore && remDebt == 0 && exactPayoutUsdc > availIdle && activeNav >= availIdle) {
            uint256 maxDust = Math.mulDiv(activeNav, s.maxSlippageBps, BPS, Math.Rounding.Ceil);
            if (maxDust > MAX_FULL_REDEEM_DUST_USDC) maxDust = MAX_FULL_REDEEM_DUST_USDC;
            if (activeNav - availIdle <= maxDust) {
                exactPayoutUsdc = availIdle;
            }
        }
        if (exactPayoutUsdc > availIdle) revert ECV_InsufficientIdleUsdc(exactPayoutUsdc, availIdle);

        if (ep.totalShares == supplyBefore) {
            if (remDebt != 0) revert ECV_MaxOpenLtvExceeded(postLtvBps, 0);
            s.trackedMorphoCollateralShares = 0;
            s.trackedIdleSusdfr = 0;
            s.trackedIdleUsdfr = 0;
            s.trackedTargetBalance = 0;
        } else {
            // Enforce maxOpenLtvBps against BOTH live Morpho collateral and tracked collateral (`M-01`).
            uint256 worstLtvBps = postLtvBps;
            if (remDebt > 0) {
                uint256 rawColl = uint256(d.morpho.position(d.morphoMarketId, address(this)).collateral);
                uint256 effCollShares =
                    rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
                uint256 trackedCollUsdc = d.oracle.susdfrToUsdc(effCollShares);
                uint256 trackedLtvBps = trackedCollUsdc == 0
                    ? type(uint256).max
                    : Math.mulDiv(remDebt, BPS, trackedCollUsdc, Math.Rounding.Ceil);
                if (trackedLtvBps > worstLtvBps) worstLtvBps = trackedLtvBps;
            }
            if (worstLtvBps > s.maxOpenLtvBps) {
                revert ECV_MaxOpenLtvExceeded(worstLtvBps, s.maxOpenLtvBps);
            }
        }

        burnedShares = ep.totalShares;
        s.pendingRedeemSharesTotal -= burnedShares;
        s.claimableRedemptionEscrowUsdc += exactPayoutUsdc;
        ep.totalUsdcPayout = exactPayoutUsdc;
        ep.remainingShares = burnedShares;
        ep.remainingUsdcPayout = exactPayoutUsdc;
        ep.finalizedAt = uint64(block.timestamp);
        ep.status = EquityCarryVaultMath.RedeemEpochStatus.Claimable;
        EquityCarryVaultMath.openNextRedeemEpoch(ep.epochEndsAt);

        emit RedeemEpochFinalized(epochId, burnedShares, exactPayoutUsdc);
    }

    // ── Internal Helpers ─────────────────────────────────────────────────

    function _removeActiveQueueRequest(EquityCarryVaultMath.Layout storage s, uint256 queueRequestId) internal {
        uint256 idxPlusOne = s.queueIndexPlusOne[queueRequestId];
        if (idxPlusOne == 0) return;
        uint256 idx = idxPlusOne - 1;
        uint256 lastIdx = s.activeQueueRequestIds.length - 1;
        if (idx != lastIdx) {
            uint256 movedId = s.activeQueueRequestIds[lastIdx];
            s.activeQueueRequestIds[idx] = movedId;
            s.queueIndexPlusOne[movedId] = idx + 1;
        }
        s.activeQueueRequestIds.pop();
        delete s.queueIndexPlusOne[queueRequestId];
    }

    function _redeemAlignedUsdfr(Deps memory d, uint256 usdfrAvailable, uint256 minUsdcOut, uint256 deadline)
        internal
        returns (uint256 usdfrBurned, uint256 usdcReceived)
    {
        uint256 aligned = usdfrAvailable - (usdfrAvailable % USDFR_WHOLE_USDC_UNIT);
        if (aligned == 0) {
            if (minUsdcOut > 0) revert ECV_SlippageExceeded(minUsdcOut, 0);
            return (0, 0);
        }
        uint256 effMinOut =
            _usdfrRedeemFloor(d, aligned, minUsdcOut, EquityCarryVaultMath.vaultStorage().maxSlippageBps);
        uint256 balBefore = d.usdfr.balanceOf(address(this));
        uint256 usdcBefore = d.usdc.balanceOf(address(this));
        d.usdfr.forceApprove(address(d.controller), aligned);
        d.controller.redeem(aligned, effMinOut, deadline);
        d.usdfr.forceApprove(address(d.controller), 0);
        usdfrBurned = balBefore - d.usdfr.balanceOf(address(this));
        usdcReceived = d.usdc.balanceOf(address(this)) - usdcBefore;
    }

    function _usdfrRedeemFloor(Deps memory d, uint256 alignedUsdfr, uint256 callerMinUsdcOut, uint16 maxSlippageBps)
        internal
        view
        returns (uint256)
    {
        uint256 expectedUsdc;
        if (d.controller.backingInvariantHolds()) {
            expectedUsdc = alignedUsdfr / USDFR_WHOLE_USDC_UNIT;
        } else {
            uint256 supply = d.controller.totalUSDfr();
            uint256 backing = d.controller.recognizedBackingValue();
            if (supply > 0 && backing > 0) {
                uint256 effectiveBacking = backing < supply ? backing : supply;
                expectedUsdc = Math.mulDiv(alignedUsdfr, effectiveBacking, supply) / USDFR_WHOLE_USDC_UNIT;
            }
        }
        uint256 floor = Math.mulDiv(expectedUsdc, BPS - maxSlippageBps, BPS);
        return callerMinUsdcOut > floor ? callerMinUsdcOut : floor;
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

    function _hardenTargetSellLegs(IEquityCarryOracle oracle_, uint16 slippageBps, SplitLeg[] calldata splitLegs)
        internal
        view
        returns (SplitLeg[] memory hardened)
    {
        hardened = new SplitLeg[](splitLegs.length);
        for (uint256 i = 0; i < splitLegs.length; ++i) {
            uint256 oracleMin = oracle_.targetToUsdcMin(splitLegs[i].amountIn, slippageBps);
            uint256 effMin = splitLegs[i].minAmountOut > oracleMin ? splitLegs[i].minAmountOut : oracleMin;
            if (effMin == 0) revert ECV_ZeroAmount();
            hardened[i] = SplitLeg({
                routeIndex: splitLegs[i].routeIndex,
                amountIn: splitLegs[i].amountIn,
                minAmountOut: effMin,
                routeData: splitLegs[i].routeData
            });
        }
    }

    function _repayMorphoUpTo(Deps memory d, uint256 maxUsdc) internal returns (uint256 actualRepaid) {
        if (maxUsdc == 0) return 0;
        MorphoMarketParams memory mp = d.morpho.idToMarketParams(d.morphoMarketId);
        MorphoPosition memory pos = d.morpho.position(d.morphoMarketId, address(this));
        if (pos.borrowShares == 0) return 0;

        MorphoMarketState memory ms = d.morpho.market(d.morphoMarketId);
        uint256 liveDebtUsdc = Math.mulDiv(
            uint256(pos.borrowShares),
            uint256(ms.totalBorrowAssets) + MORPHO_VIRTUAL_ASSETS,
            uint256(ms.totalBorrowShares) + MORPHO_VIRTUAL_SHARES,
            Math.Rounding.Ceil
        );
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

    function _activeIdleUsdc(IERC20 usdcToken, EquityCarryVaultMath.Layout storage s) internal view returns (uint256) {
        uint256 bal = usdcToken.balanceOf(address(this));
        uint256 reserved = s.pendingDepositEscrowUsdc + s.claimableRedemptionEscrowUsdc;
        return bal > reserved ? bal - reserved : 0;
    }

    function _isUnredeemableSubParDust(Deps memory d, uint256 idleUsdfr) internal view returns (bool) {
        (uint256 previewUsdc,) = d.controller.previewRedeem(idleUsdfr);
        if (previewUsdc != 0) return false;
        if (_isPausedOrUnreadable(address(d.usdfr))) return false;
        if (_isPausedOrUnreadable(address(d.susdfr))) return false;
        if (_isPausedOrUnreadable(address(d.controller))) return false;

        (,, address resAddr) = d.controller.modules();
        if (resAddr == address(0)) return false;
        if (_isPausedOrUnreadable(resAddr)) return false;

        (bool okShort, bytes memory retShort) =
            resAddr.staticcall(abi.encodeCall(IRedeemReserveOperationalCheck.idleCustodyShortfall, ()));
        if (!okShort || retShort.length != 32 || abi.decode(retShort, (uint256)) != 0) return false;

        (bool okArm, bytes memory retArm) =
            resAddr.staticcall(abi.encodeCall(IRedeemReserveOperationalCheck.reserveLossArm, ()));
        if (!okArm || retArm.length != 128) return false;
        (uint256 armId, uint256 armIncidentId,,) = abi.decode(retArm, (uint256, uint256, bytes32, bool));
        if (armId != 0) {
            (bool okInc, bytes memory retInc) =
                resAddr.staticcall(abi.encodeCall(IRedeemReserveOperationalCheck.activeReserveLossIncident, ()));
            if (!okInc || retInc.length != 64) return false;
            (uint256 openIncidentId,) = abi.decode(retInc, (uint256, bytes32));
            if (openIncidentId != armIncidentId) return false;
        }

        (bool okFresh,) = resAddr.staticcall(abi.encodeCall(IRedeemReserveOperationalCheck.requireAccrualFresh, ()));
        return okFresh;
    }

    function _isPausedOrUnreadable(address target) internal view returns (bool) {
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeCall(IRedeemPausableCheck.paused, ()));
        return !ok || ret.length != 32 || abi.decode(ret, (bool));
    }
}
