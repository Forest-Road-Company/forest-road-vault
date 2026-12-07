// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

import {IImpairmentSource} from "../interfaces/IImpairmentSource.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";

/// @title YieldNetworkVaultMath
/// @notice External linked library for `YieldNetworkVault` (v4.5) holding global checkpoint simulation,
///         two-way collar settlement, Layer-3 loss-event replay, and withdrawal planning. Consumes
///         exact passive `sUSDfr.accountingIndices()` telemetry (`feeDilutionIndexRay`, `exitForfeitureIndexRay`)
///         to separate protocol fees, conservative-NAV queue-exit forfeiture, performing-book yield, and
///         Layer-3 credit losses with zero snapshot heuristics.
library YieldNetworkVaultMath {
    using SafeERC20 for IERC20;

    uint64 internal constant TIER1_DURATION = 30 days;
    uint64 internal constant TIER2_DURATION = 30 days;
    uint64 internal constant TIER3_DURATION = 30 days;
    uint64 internal constant PROGRAM_DURATION = 90 days;
    /// @dev Bounded 2-slot Ethereum PoS finalization grace (`24s`) so a Day-90 keeper finalization
    ///      landing in the immediate post-`endsAt` slot captures pre-expiry coupons while late
    ///      post-expiry checkpoints (> 24s after `endsAt`) still strictly refuse backward attribution.
    uint64 internal constant FINALIZATION_SLOT_GRACE = 24;

    uint16 internal constant TIER1_FLOOR_BPS = 1_400; // 14.00% p.a. (Days 1-30)
    uint16 internal constant TIER2_FLOOR_BPS = 1_300; // 13.00% p.a. (Days 31-60)
    uint16 internal constant TIER3_FLOOR_BPS = 1_200; // 12.00% p.a. (Days 61-90)

    uint256 internal constant BPS = 10_000;
    uint256 internal constant YEAR_SECONDS = 365 days;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant SHARE_UNIT = 1e24;
    uint256 internal constant USDC_TO_WAD = 1e12;
    uint256 internal constant FEE_DRIFT_ROUNDING_BUFFER = 1e6; // 1e-12 USDfr integer rounding dust tolerance
    uint256 internal constant RESIDUAL_BUFFER_USDFR = 1e18; // $1 buffer above queue.minRedemptionValue()

    struct UserAccount {
        uint256 activeShares;
        uint256 activePrincipal18; // normalized by `lossScaleWad` so surviving principal scales O(1)
        uint256 depositedBasis18; // unscaled contributed USDfr basis (bounds surplus strictly to realized profit)
        uint256 floorFactorPaid; // snapshot of `accScaledFloorFactor`
        int256 yieldIndexPaid; // snapshot of signed `accNetYieldPerShare`
        uint256 cumReq18;
        int256 cumActSigned18;
        uint256 claimedShortfall18;
        uint256 settledSurplus18;
        uint256 owedUsdcSnapshot;
        bool countedUnsettled;
        bool programSettled;
    }

    struct WithdrawalRecord {
        address owner;
        uint256 shares;
        uint64 requestedAt;
        uint256 claimedUsdfr;
    }

    /// @dev LAYOUT-FROZEN: array element (`lossEvents` below); changing its width shifts later live entries.
    struct LossEvent {
        uint256 scaledFactorAtLoss;
        int256 accNetYieldAtLoss;
        uint256 prevLossScaleWad;
        uint256 newLossScaleWad;
    }

    /// @custom:storage-location erc7201:forestroad.storage.YieldNetworkVault
    struct Layout {
        uint256 tvlCapUsdc;
        bool allowlistEnabled;
        bool depositsPaused;
        uint64 launchAt;
        uint64 lastAccrualAt;
        uint64 rateRefAt;
        uint64 preLaunchSubsidyUnlockAt;
        uint16 lastMgmtFeeBps;
        bool programFinalized;
        uint256 lastRate;
        uint256 lastObservedRate;
        uint256 lastConservativeRate;
        uint256 lastFeeIndexRay;
        uint256 lastExitIndexRay;
        uint256 initialLaunchRate;
        uint256 lossScaleWad;
        uint256 accScaledFloorFactor;
        int256 accNetYieldPerShare;
        int256 maxAccNetYieldSeen;
        uint256 finalRateAtProgramEnd;
        uint256 totalActiveShares;
        uint256 totalActivePrincipal18;
        uint256 totalPrincipalFloorProduct36;
        uint256 unsettledUserCount;
        uint256 totalDepositedUsdc;
        uint256 claimableSurplusShares;
        uint256 totalSurplusSharesRetained;
        uint256 subsidyBalanceUsdc;
        uint256 totalSubsidyFundedUsdc;
        uint256 totalOwedShortfallUsdc;
        uint256 totalClaimedShortfall18;
        LossEvent[] lossEvents;
        mapping(address account => bool allowed) depositorAllowed;
        mapping(address account => UserAccount) users;
        mapping(address account => uint32) userLossEpoch;
        mapping(uint256 requestId => WithdrawalRecord) withdrawals;
        mapping(address account => uint256[]) userRequestIds;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.YieldNetworkVault")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant YIELD_NETWORK_VAULT_STORAGE_LOCATION =
        0xd14b1829e41bd29f740e7ef065cff563787dece055a5aab01c299a0611f2bb00;

    function layout() internal pure returns (Layout storage $) {
        assembly {
            $.slot := YIELD_NETWORK_VAULT_STORAGE_LOCATION
        }
    }

    struct SpotObs {
        uint64 nowTs;
        uint256 realizedRate;
        uint256 conservativeRate;
        uint256 feeIndexRay;
        uint256 exitIndexRay;
        uint16 mgmtFeeBps;
    }

    struct GlobalSim {
        uint64 lastAccrualAt;
        uint64 rateRefAt;
        uint16 lastMgmtFeeBps;
        bool lossTriggered;
        uint256 scaledFactor;
        int256 accNetYieldPerShare;
        int256 accNetYieldAtLoss;
        uint256 effectiveRate;
        uint256 lastRealizedRate;
        uint256 lastObservedRate;
        uint256 lastConservativeRate;
        uint256 lastFeeIndexRay;
        uint256 lastExitIndexRay;
        uint256 lossScale;
        uint256 lossFactorBefore;
    }

    struct WithdrawCall {
        IsUSDfr susdfr;
        IRedemptionQueue queue;
        address owner;
        uint256 shares;
        uint256 minSharesOut;
        uint256 effRate;
        bool withdrawAll;
    }

    struct WithdrawPlan {
        uint256 sharesOut;
        uint256 grossRetired;
        uint256 skimmedShares;
        uint256 surplusSettled18;
        uint256 principalReduced;
        uint256 basisReduced;
        uint256 rawSurplusBefore;
        uint256 cappedSurplusBefore;
    }

    // Matching events & errors emitted in vault context via DELEGATECALL
    event ProgramLaunched(uint64 indexed launchAt, uint64 indexed endsAt, uint256 initialRate);
    event Deposited(address indexed depositor, uint256 usdcIn, uint256 usdfrMinted, uint256 sharesOut);
    event WithdrawalRequested(address indexed owner, uint256 indexed queueRequestId, uint256 shares);
    event DustWithdrawnAsSUSDfr(address indexed owner, uint256 sharesOut, uint256 surplusSharesSkimmed);
    event ShortfallSettled(address indexed account, uint256 cumReq18, int256 cumActSigned18, uint256 owedUsdc);
    event ShortfallClaimed(address indexed account, uint256 usdcPaid, uint256 unpaidRemainderUsdc);
    event SurplusSharesRetained(
        address indexed account, uint256 surplusUsdfr18, uint256 surplusShares, uint256 settlementRate
    );

    error YN_ZeroAmount();
    error YN_ZeroSharesMinted();
    error YN_SeniorImpairmentActive();
    error YN_DepositBelowMinimum(uint256 amountUsdc, uint256 minUsdc);
    error YN_TvlCapExceeded(uint256 projectedTvlUsdc, uint256 tvlCapUsdc);
    error YN_ShortfallLockedUntilProgramEndOrExit(uint64 unlocksAt);
    error YN_SlippageExceeded(uint256 minExpected, uint256 actual);
    error YN_InsufficientActiveShares(uint256 requested, uint256 available);
    error YN_RemainingPositionBelowQueueMinimum(uint256 remainingValueUsdfr, uint256 minRedemptionValue);
    error YN_PositionAboveQueueMinimum(uint256 positionValueUsdfr, uint256 minRedemptionValue);

    function computeMaxFloorFactor() public pure returns (uint256) {
        return Math.mulDiv(
            WAD,
            uint256(TIER1_DURATION) * TIER1_FLOOR_BPS
                + uint256(TIER2_DURATION) * TIER2_FLOOR_BPS
                + uint256(TIER3_DURATION) * TIER3_FLOOR_BPS,
            BPS * YEAR_SECONDS
        );
    }

    function floorFactorAt(uint64 launchAt, uint256 maxFloorFactor, uint64 ts) public pure returns (uint256) {
        if (launchAt == 0 || ts <= launchAt) return 0;
        uint64 t0 = launchAt;
        uint64 t1 = t0 + TIER1_DURATION;
        uint64 t2 = t1 + TIER2_DURATION;
        uint64 t3 = t0 + PROGRAM_DURATION;
        if (ts >= t3) return maxFloorFactor;

        uint256 weightedBpsSec;
        if (ts <= t1) {
            weightedBpsSec = uint256(ts - t0) * TIER1_FLOOR_BPS;
        } else if (ts <= t2) {
            weightedBpsSec = uint256(TIER1_DURATION) * TIER1_FLOOR_BPS + uint256(ts - t1) * TIER2_FLOOR_BPS;
        } else {
            weightedBpsSec = uint256(TIER1_DURATION) * TIER1_FLOOR_BPS
                + uint256(TIER2_DURATION) * TIER2_FLOOR_BPS
                + uint256(ts - t2) * TIER3_FLOOR_BPS;
        }
        return Math.mulDiv(WAD, weightedBpsSec, BPS * YEAR_SECONDS);
    }

    function _mulDivSigned(uint256 shares, int256 indexDelta) private pure returns (int256) {
        if (shares == 0 || indexDelta == 0) return 0;
        if (indexDelta > 0) {
            return int256(Math.mulDiv(shares, uint256(indexDelta), SHARE_UNIT));
        }
        uint256 absDelta = uint256(-(indexDelta + 1)) + 1;
        return -int256(Math.mulDiv(shares, absDelta, SHARE_UNIT));
    }

    bytes4 private constant BASE_SOURCE_SELECTOR = bytes4(keccak256("baseSource()"));
    bytes4 private constant BASE_SELECTOR = bytes4(keccak256("base()"));
    bytes4 private constant ASSESSED_SELECTOR = bytes4(keccak256("assessed()"));
    uint256 private constant MAX_IMPAIRMENT_NODES = 8;

    function observeSpot(IsUSDfr susdfr, uint64 nowTs) public view returns (SpotObs memory obs) {
        obs.nowTs = nowTs;
        obs.realizedRate = susdfr.currentExchangeRate();
        obs.conservativeRate = susdfr.previewRedeem(SHARE_UNIT);
        (obs.feeIndexRay, obs.exitIndexRay) = susdfr.accountingIndices();
        obs.mgmtFeeBps = susdfr.managementFeeBps();
    }

    /// @dev Probes an optional wrapper link getter (`baseSource()`, `base()`, or `assessed()`).
    ///      Per standard EVM dispatcher behavior, an absent selector reverts with empty returndata
    ///      (`!ok && data.length == 0`) and returns `(address(0), false)`. Any explicit revert with
    ///      error/reason payload (`!ok && data.length > 0`), empty or non-32-byte return (`ok && data.length != 32`),
    ///      or dirty upper 96 bits (`word >> 160 != 0`) sets `malformed = true` so callers fail closed.
    function _probeOptionalAddress(address target, bytes4 selector)
        private
        view
        returns (address addr, bool malformed)
    {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSelector(selector));
        if (!ok) {
            return (address(0), data.length > 0);
        }
        if (data.length != 32) {
            return (address(0), true);
        }
        uint256 word = abi.decode(data, (uint256));
        if (word >> 160 != 0) {
            return (address(0), true);
        }
        addr = address(uint160(word));
    }

    function _enqueueImpairmentNode(address[MAX_IMPAIRMENT_NODES] memory nodes, uint256 len, address child)
        private
        pure
        returns (uint256 newLen, bool overflow)
    {
        if (child == address(0)) return (len, false);
        for (uint256 i = 0; i < len; ++i) {
            if (nodes[i] == child) return (len, false);
        }
        if (len >= MAX_IMPAIRMENT_NODES) return (len, true);
        nodes[len] = child;
        return (len + 1, false);
    }

    function _readImpairmentFlags(address src) private view returns (bool hasSenior, bool hasAny) {
        if (src == address(0)) return (false, false);
        if (src.code.length == 0) return (true, true);
        (bool sOk, bytes memory sData) = src.staticcall(abi.encodeCall(IImpairmentSource.pendingSeniorImpairment, ()));
        if (!sOk || sData.length != 32) return (true, true);
        if (abi.decode(sData, (uint256)) > 0) return (true, true);
        (bool pOk, bytes memory pData) = src.staticcall(abi.encodeCall(IImpairmentSource.performanceFeeImpairment, ()));
        if (!pOk || pData.length != 32) return (true, true);
        if (abi.decode(pData, (uint256)) > 0) return (false, true);
    }

    /// @dev CRV-YN43-01 / v4.5 BFS fail-closed walk: inspects `sUSDfr.impairmentSource()` AND every reachable
    ///      underlying source linked via `baseSource()`, `base()`, or `assessed()` up to `MAX_IMPAIRMENT_NODES` (8)
    ///      unique contracts. Fails closed `(true, true)` on any malformed link reply, explicit getter revert with
    ///      payload, EOA/non-source target, unreadable mark getter, or graph exceeding 8 unique nodes. When
    ///      `sUSDfr.impairmentSource() == address(0)` (e.g., emergency `clearUnreadableImpairmentSource()`), returns
    ///      `(false, true)` so existing un-rebased exit-forfeiture carry (`> FEE_DRIFT_ROUNDING_BUFFER`) can never
    ///      be rebased or bypassed by a deposit while the impairment source is unwired.
    function _underlyingImpairmentFlags(IsUSDfr susdfr, SpotObs memory obs)
        private
        view
        returns (bool hasSenior, bool hasAny)
    {
        if (obs.realizedRate == 0 || obs.conservativeRate == 0 || obs.conservativeRate < obs.realizedRate) {
            return (true, true);
        }
        address root = susdfr.impairmentSource();
        if (root == address(0)) {
            return (false, true);
        }
        address[MAX_IMPAIRMENT_NODES] memory nodes;
        nodes[0] = root;
        uint256 len = 1;
        for (uint256 idx = 0; idx < len; ++idx) {
            address cur = nodes[idx];
            (bool s, bool a) = _readImpairmentFlags(cur);
            if (s) return (true, true);
            if (a) hasAny = true;

            (address c1, bool m1) = _probeOptionalAddress(cur, BASE_SOURCE_SELECTOR);
            if (m1) return (true, true);
            bool ov;
            (len, ov) = _enqueueImpairmentNode(nodes, len, c1);
            if (ov) return (true, true);

            (address c2, bool m2) = _probeOptionalAddress(cur, BASE_SELECTOR);
            if (m2) return (true, true);
            (len, ov) = _enqueueImpairmentNode(nodes, len, c2);
            if (ov) return (true, true);

            (address c3, bool m3) = _probeOptionalAddress(cur, ASSESSED_SELECTOR);
            if (m3) return (true, true);
            (len, ov) = _enqueueImpairmentNode(nodes, len, c3);
            if (ov) return (true, true);
        }
    }

    /// @dev Mirrors `VaultFeeMath.managementFeeAssets` retention factor `(1 - feeBps/BPS)^(elapsed/365d)` in RAY (1e27).
    function _managementRetentionRay(uint16 feeBps, uint256 elapsed) private pure returns (uint256) {
        if (feeBps == 0 || elapsed == 0) return RAY;
        if (feeBps >= BPS) return 1;
        uint256 annualFeeWad = Math.mulDiv(feeBps, WAD, BPS, Math.Rounding.Floor);
        uint256 annualRetentionWad = WAD - annualFeeWad;
        uint256 elapsedYearsWad = Math.mulDiv(elapsed, WAD, YEAR_SECONDS, Math.Rounding.Floor);
        uint256 retentionWad = uint256(FixedPointMathLib.powWad(int256(annualRetentionWad), int256(elapsedYearsWad)));
        uint256 retRay = retentionWad * 1e9;
        return retRay == 0 ? 1 : retRay;
    }

    function _applyFeeDrag(GlobalSim memory sim, uint256 baseRate, uint256 retRay)
        private
        pure
        returns (uint256 rateAfterFees)
    {
        if (retRay >= RAY) return baseRate;
        rateAfterFees = Math.mulDiv(baseRate, retRay, RAY, Math.Rounding.Floor);
        if (rateAfterFees < baseRate) {
            sim.accNetYieldPerShare -= int256(baseRate - rateAfterFees);
        }
    }

    function _postExpiryFeeRetentionRay(
        uint256 rawFeeRetRay,
        GlobalSim memory sim,
        SpotObs memory obs,
        uint64 endsAt
    ) private pure returns (uint256 appliedFeeRetRay) {
        appliedFeeRetRay = rawFeeRetRay;
        if (obs.nowTs <= endsAt || rawFeeRetRay >= RAY) return appliedFeeRetRay;
        uint64 dtPost = obs.nowTs - endsAt;
        // R2-01: Use max(cur, last) so a post-Day-90 setManagementFee(0 -> X) or (X -> 0) never collapses
        // postMgmtBps to 0 and leaks post-expiry management fees back into Days 1..90.
        uint16 postMgmtBps = obs.mgmtFeeBps > sim.lastMgmtFeeBps ? obs.mgmtFeeBps : sim.lastMgmtFeeBps;
        if (postMgmtBps == 0 || dtPost == 0) return appliedFeeRetRay;
        uint256 postMgmtRetRay = _managementRetentionRay(postMgmtBps, dtPost);
        appliedFeeRetRay = rawFeeRetRay >= postMgmtRetRay
            ? RAY
            : Math.mulDiv(RAY, rawFeeRetRay, postMgmtRetRay, Math.Rounding.Ceil);
        if (appliedFeeRetRay > RAY) appliedFeeRetRay = RAY;
    }

    function _applyIntervalStep(GlobalSim memory sim, SpotObs memory obs, uint64 endsAt, uint64 targetTs) private pure {
        uint256 r0 = sim.lastObservedRate;
        uint256 rAfterFees;
        uint256 rDeflated;
        uint256 rawFeeRetRay;
        {
            uint256 f0 = sim.lastFeeIndexRay == 0 ? RAY : sim.lastFeeIndexRay;
            uint256 e0 = sim.lastExitIndexRay == 0 ? RAY : sim.lastExitIndexRay;
            uint256 f1 = obs.feeIndexRay == 0 ? f0 : obs.feeIndexRay;
            uint256 e1 = obs.exitIndexRay == 0 ? e0 : obs.exitIndexRay;
            rawFeeRetRay = f1 < f0 ? Math.mulDiv(RAY, f1, f0, Math.Rounding.Floor) : RAY;
            rAfterFees = Math.mulDiv(r0, rawFeeRetRay, RAY, Math.Rounding.Floor);
            rDeflated = e1 > e0 ? Math.mulDiv(obs.realizedRate, e0, e1, Math.Rounding.Floor) : obs.realizedRate;
            sim.lastFeeIndexRay = f1;
            sim.lastExitIndexRay = e1;
        }

        // Exact detection of Layer-3 credit burnLoss:
        // Because sUSDfr only dilutes shares inside _accrueFees() (f1/f0) and only uplifts NAV on exits inside
        // _withdraw() (e1/e0), rDeflated + rounding_dust < rAfterFees holds IF AND ONLY IF a Layer-3 burnLoss occurred.
        bool hasBurnLoss = rDeflated + FEE_DRIFT_ROUNDING_BUFFER < rAfterFees;
        uint256 appliedFeeRetRay = _postExpiryFeeRetentionRay(rawFeeRetRay, sim, obs, endsAt);

        if (hasBurnLoss) {
            if (obs.nowTs > endsAt + FINALIZATION_SLOT_GRACE) {
                // CRV-YN41-06: Late post-Day-90 finalization (> 24s past endsAt) freezes post-expiry Layer-3 losses.
                uint64 dtPre = endsAt > sim.rateRefAt ? endsAt - sim.rateRefAt : 0;
                uint16 preMgmtBps = obs.mgmtFeeBps < sim.lastMgmtFeeBps ? obs.mgmtFeeBps : sim.lastMgmtFeeBps;
                uint256 rFinal = r0;
                if (preMgmtBps > 0 && dtPre > 0 && appliedFeeRetRay < RAY) {
                    uint256 preMgmtRetRay = _managementRetentionRay(preMgmtBps, dtPre);
                    rFinal = _applyFeeDrag(sim, r0, preMgmtRetRay > appliedFeeRetRay ? preMgmtRetRay : appliedFeeRetRay);
                }
                sim.effectiveRate = rFinal;
            } else {
                // CRV-YN41-01c / RT-06 / CRV-YN42-02 / CRV-YN42-03 / NEW-01 / R2-NEW-01:
                // Book exact fee drag against live r0 into accNetYieldPerShare, scale the un-inflated loss
                // anchor (sim.lastRealizedRate) multiplicatively by appliedFeeRetRay/RAY (never linear r0-scaled
                // subtraction, which over-reduces the anchor under exit-forfeiture uplifts), snapshot
                // accNetYieldAtLoss, then slash lossScale when obs.realizedRate drops below the anchor.
                _applyFeeDrag(sim, r0, appliedFeeRetRay);
                if (appliedFeeRetRay < RAY) {
                    sim.lastRealizedRate = Math.mulDiv(sim.lastRealizedRate, appliedFeeRetRay, RAY, Math.Rounding.Floor);
                }
                if (obs.realizedRate < sim.lastRealizedRate) {
                    sim.lossTriggered = true;
                    sim.lossFactorBefore = sim.scaledFactor;
                    sim.accNetYieldAtLoss = sim.accNetYieldPerShare;
                    sim.lossScale = Math.mulDiv(sim.lossScale, obs.realizedRate, sim.lastRealizedRate);
                    sim.lastRealizedRate = obs.realizedRate;
                }
                sim.effectiveRate = obs.realizedRate;
            }
        } else if (obs.nowTs > endsAt + FINALIZATION_SLOT_GRACE) {
            // CRV-YN-03 / CRV-YN4-05 / RT-07 / R2-02 / CRV-YN42-05: Late post-Day-90 finalization without burnLoss.
            uint256 rFinal = r0;
            if (obs.realizedRate < r0 && appliedFeeRetRay < RAY) {
                uint256 rAfterPreFees = Math.mulDiv(r0, appliedFeeRetRay, RAY, Math.Rounding.Floor);
                if (rAfterPreFees < obs.realizedRate) {
                    rAfterPreFees = obs.realizedRate;
                }
                if (rAfterPreFees < r0) {
                    sim.accNetYieldPerShare -= int256(r0 - rAfterPreFees);
                    rFinal = rAfterPreFees;
                }
            }
            sim.effectiveRate = rFinal;
        } else {
            // Active program (or within 24s Day-90 finalization grace) with zero Layer-3 burnLoss:
            // CRV-YN42-01 / CRV-YN42-03 / NEW-01 / R2-NEW-01: Deduct exact fee drag against live r0, add exact
            // performing yield (rDeflated - rAfterFees) to accNetYieldPerShare, advance the un-inflated loss
            // anchor (sim.lastRealizedRate) multiplicatively by appliedFeeRetRay/RAY and rDeflated/rAfterFees
            // (excluding exit-forfeiture jump), and price surplus at live obs.realizedRate.
            _applyFeeDrag(sim, r0, appliedFeeRetRay);
            uint256 realYield = rDeflated > rAfterFees ? rDeflated - rAfterFees : 0;
            if (realYield > 0) {
                sim.accNetYieldPerShare += int256(realYield);
            }
            uint256 nextAnchor = appliedFeeRetRay < RAY
                ? Math.mulDiv(sim.lastRealizedRate, appliedFeeRetRay, RAY, Math.Rounding.Floor)
                : sim.lastRealizedRate;
            if (realYield > 0) {
                nextAnchor = rAfterFees > 0
                    ? Math.mulDiv(nextAnchor, rDeflated, rAfterFees, Math.Rounding.Floor)
                    : nextAnchor + realYield;
            }
            if (nextAnchor > obs.realizedRate) nextAnchor = obs.realizedRate;
            sim.lastRealizedRate = nextAnchor;
            sim.effectiveRate = obs.realizedRate;
        }

        sim.lastMgmtFeeBps = obs.mgmtFeeBps;
        sim.lastObservedRate = obs.realizedRate;
        sim.lastConservativeRate = obs.conservativeRate;
        sim.rateRefAt = targetTs;
    }

    function simulateGlobalCheckpoint(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor)
        public
        view
        returns (GlobalSim memory sim)
    {
        sim.scaledFactor = $.accScaledFloorFactor;
        sim.accNetYieldPerShare = $.accNetYieldPerShare;
        sim.accNetYieldAtLoss = $.accNetYieldPerShare;
        sim.lastRealizedRate = $.lastRate;
        sim.lastObservedRate = $.lastObservedRate;
        sim.lastConservativeRate = $.lastConservativeRate;
        sim.lastFeeIndexRay = $.lastFeeIndexRay;
        sim.lastExitIndexRay = $.lastExitIndexRay;
        sim.lossScale = $.lossScaleWad;
        sim.lastAccrualAt = $.lastAccrualAt;
        sim.rateRefAt = $.rateRefAt;
        sim.lastMgmtFeeBps = $.lastMgmtFeeBps;

        uint64 launchAt = $.launchAt;
        if (launchAt == 0) {
            sim.effectiveRate = susdfr.currentExchangeRate();
            return sim;
        }

        uint64 endsAt = launchAt + PROGRAM_DURATION;
        if ($.programFinalized) {
            sim.effectiveRate = $.finalRateAtProgramEnd;
            sim.lastAccrualAt = endsAt;
            return sim;
        }

        SpotObs memory obs = observeSpot(susdfr, uint64(block.timestamp));
        uint64 targetTs = obs.nowTs <= endsAt ? obs.nowTs : endsAt;
        if (targetTs > $.lastAccrualAt) {
            uint256 fDelta = floorFactorAt(launchAt, maxFloorFactor, targetTs)
                - floorFactorAt(launchAt, maxFloorFactor, $.lastAccrualAt);
            if (fDelta > 0) sim.scaledFactor += Math.mulDiv(fDelta, sim.lossScale, WAD);
        }
        sim.lastAccrualAt = targetTs;

        _applyIntervalStep(sim, obs, endsAt, targetTs);

        // CRV-YN42-02 + CRV-YN43-01 + ADV-V44-SOL-01: Deterministically rebase the un-inflated loss anchor
        // (`lastRate`) to live `lastObservedRate` AFTER `_applyIntervalStep()` when either:
        // (1) ALL underlying impairment (senior + performance-fee across `impSrc` and any `baseSource()`/`base()`/`assessed()` BFS nodes)
        //     has genuinely cleared, OR
        // (2) NO underlying senior impairment exists AND the gap is strictly integer rounding dust (`<= 1e6` wei,
        //     e.g., `VaultAccrualLib.endWithdraw()` double-Ceil on an ordinary unimpaired par queue exit while a
        //     junior-covered loan has `performanceFeeImpairment() > 0`), preventing false deposit DoS.
        if (obs.nowTs <= endsAt + FINALIZATION_SLOT_GRACE && sim.lastRealizedRate < sim.lastObservedRate) {
            (bool hasUnderlyingSenior, bool hasUnderlyingImp) = _underlyingImpairmentFlags(susdfr, obs);
            if (
                !hasUnderlyingImp
                    || (!hasUnderlyingSenior && sim.lastObservedRate - sim.lastRealizedRate <= FEE_DRIFT_ROUNDING_BUFFER)
            ) {
                sim.lastRealizedRate = sim.lastObservedRate;
            }
        }
    }

    function checkpointGlobal(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor)
        external
        returns (uint256 currentFactor, uint256 effRate)
    {
        return _checkpointGlobalInternal($, susdfr, maxFloorFactor, true);
    }

    function _checkpointGlobalInternal(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor, bool runAccrueFees)
        private
        returns (uint256 currentFactor, uint256 effRate)
    {
        if ($.launchAt == 0) {
            return (0, susdfr.currentExchangeRate());
        }
        if ($.programFinalized) {
            return ($.accScaledFloorFactor, $.finalRateAtProgramEnd);
        }

        // Crystallize pending sUSDfr fees first so stored accountingIndices() and currentExchangeRate() match.
        if (runAccrueFees) {
            susdfr.accrueFees();
        }

        GlobalSim memory sim = simulateGlobalCheckpoint($, susdfr, maxFloorFactor);
        currentFactor = sim.scaledFactor;
        effRate = sim.effectiveRate;

        if (sim.lossTriggered) {
            $.lossEvents.push(
                LossEvent({
                    scaledFactorAtLoss: sim.lossFactorBefore,
                    accNetYieldAtLoss: sim.accNetYieldAtLoss,
                    prevLossScaleWad: $.lossScaleWad,
                    newLossScaleWad: sim.lossScale
                })
            );
        }

        $.accScaledFloorFactor = sim.scaledFactor;
        $.accNetYieldPerShare = sim.accNetYieldPerShare;
        if (sim.accNetYieldPerShare > $.maxAccNetYieldSeen) {
            $.maxAccNetYieldSeen = sim.accNetYieldPerShare;
        }
        $.lastAccrualAt = sim.lastAccrualAt;
        $.lastRate = sim.lastRealizedRate;
        $.lastObservedRate = sim.lastObservedRate;
        $.lastConservativeRate = sim.lastConservativeRate;
        $.lastFeeIndexRay = sim.lastFeeIndexRay;
        $.lastExitIndexRay = sim.lastExitIndexRay;
        $.rateRefAt = sim.rateRefAt;
        $.lastMgmtFeeBps = sim.lastMgmtFeeBps;
        $.lossScaleWad = sim.lossScale;

        if (!$.programFinalized && block.timestamp >= $.launchAt + PROGRAM_DURATION) {
            $.finalRateAtProgramEnd = sim.effectiveRate;
            $.programFinalized = true;
        }
    }

    function computeCappedSurplus(
        uint256 rawSurplus18,
        uint256 activeShares,
        uint256 depositedBasis18,
        uint256 effectiveRate,
        uint256 basisRate
    ) public pure returns (uint256 cappedSurplus18, uint256 surplusShares) {
        if (rawSurplus18 == 0 || activeShares == 0 || effectiveRate == 0 || basisRate == 0) return (0, 0);
        uint256 posValue18 = Math.mulDiv(activeShares, basisRate, SHARE_UNIT);
        uint256 maxProfit18 = posValue18 > depositedBasis18 ? posValue18 - depositedBasis18 : 0;
        cappedSurplus18 = Math.min(rawSurplus18, maxProfit18);
        if (cappedSurplus18 == 0) return (0, 0);
        surplusShares = Math.min(activeShares, Math.mulDiv(cappedSurplus18, SHARE_UNIT, effectiveRate));
    }

    function _pendingSurplus18(UserAccount storage u) private view returns (uint256) {
        uint256 effAct = u.cumActSigned18 > 0 ? uint256(u.cumActSigned18) : 0;
        uint256 totalRealized = effAct + u.claimedShortfall18;
        uint256 totalTarget = u.cumReq18 + u.settledSurplus18;
        return totalRealized > totalTarget ? totalRealized - totalTarget : 0;
    }

    /// @dev CRV-YN4-06: On 100% full exit (`u.activeShares == 0`), clamp any forgiven basis-capped
    ///      surplus overhang so it cannot carry over to confiscate a subsequent independent deposit's
    ///      below-floor profit or wipe out its legitimate shortfall.
    function _clampFullExitOverhang(UserAccount storage u) private {
        uint256 effAct = u.cumActSigned18 > 0 ? uint256(u.cumActSigned18) : 0;
        uint256 totalRealized = effAct + u.claimedShortfall18;
        uint256 totalTarget = u.cumReq18 + u.settledSurplus18;
        if (totalRealized > totalTarget) {
            u.cumActSigned18 = totalTarget > u.claimedShortfall18
                ? int256(totalTarget - u.claimedShortfall18)
                : int256(0);
        }
    }

    function _applyLossScaling(
        UserAccount storage u,
        uint256 cumReq,
        int256 cumActSigned,
        uint256 prevLossScale,
        uint256 newLossScale
    ) private view returns (int256) {
        if (prevLossScale == 0 || newLossScale >= prevLossScale) return cumActSigned;
        uint256 effAct = cumActSigned > 0 ? uint256(cumActSigned) : 0;
        uint256 totalRealized = effAct + u.claimedShortfall18;
        uint256 totalTarget = cumReq + u.settledSurplus18;
        if (totalRealized > totalTarget) {
            uint256 preSurplus = totalRealized - totalTarget;
            uint256 postSurplus = Math.mulDiv(preSurplus, newLossScale, prevLossScale);
            return cumActSigned - int256(preSurplus - postSurplus);
        }
        return cumActSigned;
    }

    function _syncUnsettledCount(Layout storage $, UserAccount storage u) private {
        bool needs = u.activePrincipal18 > 0 && !($.programFinalized && u.programSettled);
        if (needs && !u.countedUnsettled) {
            u.countedUnsettled = true;
            ++$.unsettledUserCount;
        } else if (!needs && u.countedUnsettled) {
            u.countedUnsettled = false;
            --$.unsettledUserCount;
        }
    }

    function syncUnsettledCount(Layout storage $, address account) external {
        _syncUnsettledCount($, $.users[account]);
    }

    function settleUserAt(Layout storage $, IsUSDfr susdfr, address account, uint256 currentFactor, uint256 effRate)
        external
    {
        _settleUserAtInternal($, susdfr, account, currentFactor, effRate);
    }

    function _settleUserAtInternal(
        Layout storage $,
        IsUSDfr susdfr,
        address account,
        uint256 currentFactor,
        uint256 effRate
    ) private {
        UserAccount storage u = $.users[account];
        uint256 oldFactor = u.floorFactorPaid;
        uint256 len = $.lossEvents.length;

        if ($.launchAt != 0 && u.activeShares > 0) {
            uint256 factorCursor = oldFactor;
            int256 yieldCursor = u.yieldIndexPaid;
            uint256 epoch = $.userLossEpoch[account];

            while (epoch < len) {
                LossEvent storage ev = $.lossEvents[epoch];
                if (ev.scaledFactorAtLoss > factorCursor) {
                    u.cumReq18 += Math.mulDiv(u.activePrincipal18, ev.scaledFactorAtLoss - factorCursor, WAD);
                    factorCursor = ev.scaledFactorAtLoss;
                }
                if (ev.accNetYieldAtLoss != yieldCursor) {
                    u.cumActSigned18 += _mulDivSigned(u.activeShares, ev.accNetYieldAtLoss - yieldCursor);
                    yieldCursor = ev.accNetYieldAtLoss;
                }
                u.cumActSigned18 = _applyLossScaling(
                    u, u.cumReq18, u.cumActSigned18, ev.prevLossScaleWad, ev.newLossScaleWad
                );
                unchecked {
                    ++epoch;
                }
            }

            if (currentFactor > factorCursor) {
                u.cumReq18 += Math.mulDiv(u.activePrincipal18, currentFactor - factorCursor, WAD);
            }
            if ($.accNetYieldPerShare != yieldCursor) {
                u.cumActSigned18 += _mulDivSigned(u.activeShares, $.accNetYieldPerShare - yieldCursor);
            }
            if (currentFactor > oldFactor) {
                $.totalPrincipalFloorProduct36 = $.totalPrincipalFloorProduct36
                    - (u.activePrincipal18 * oldFactor)
                    + (u.activePrincipal18 * currentFactor);
            }
        }

        u.floorFactorPaid = currentFactor;
        u.yieldIndexPaid = $.accNetYieldPerShare;
        $.userLossEpoch[account] = uint32(len);

        if ($.programFinalized && !u.programSettled) {
            u.programSettled = true;
            uint256 rawSurplus18 = _pendingSurplus18(u);
            if (rawSurplus18 > 0) {
                uint256 basisRate = Math.min(effRate, susdfr.currentExchangeRate());
                (uint256 cappedSurplus18, uint256 surplusShares) =
                    computeCappedSurplus(rawSurplus18, u.activeShares, u.depositedBasis18, effRate, basisRate);
                if (surplusShares > 0) {
                    u.activeShares -= surplusShares;
                    $.totalActiveShares -= surplusShares;
                    $.claimableSurplusShares += surplusShares;
                    $.totalSurplusSharesRetained += surplusShares;
                    if (u.activeShares == 0 && u.activePrincipal18 > 0) {
                        uint256 p = u.activePrincipal18;
                        u.activePrincipal18 = 0;
                        u.depositedBasis18 = 0;
                        $.totalActivePrincipal18 -= p;
                        $.totalPrincipalFloorProduct36 -= p * u.floorFactorPaid;
                    }
                    uint256 settled18 = Math.min(cappedSurplus18, Math.mulDiv(surplusShares, effRate, SHARE_UNIT));
                    u.settledSurplus18 += settled18;
                    emit SurplusSharesRetained(account, settled18, surplusShares, effRate);
                }
            }
        }

        uint256 effAct = u.cumActSigned18 > 0 ? uint256(u.cumActSigned18) : 0;
        uint256 totalRealized = effAct + u.claimedShortfall18;
        uint256 totalTarget = u.cumReq18 + u.settledSurplus18;
        uint256 unpaid18 = totalTarget > totalRealized ? totalTarget - totalRealized : 0;
        uint256 newOwedUsdc = unpaid18 / USDC_TO_WAD;

        if (newOwedUsdc != u.owedUsdcSnapshot) {
            $.totalOwedShortfallUsdc = $.totalOwedShortfallUsdc - u.owedUsdcSnapshot + newOwedUsdc;
            u.owedUsdcSnapshot = newOwedUsdc;
            emit ShortfallSettled(account, u.cumReq18, u.cumActSigned18, newOwedUsdc);
        }

        _syncUnsettledCount($, u);
    }

    struct SimUserCursor {
        uint256 cumReq;
        int256 cumActSigned;
        uint256 factorCursor;
        int256 yieldCursor;
    }

    function _advanceUserSim(
        Layout storage $,
        UserAccount storage u,
        SimUserCursor memory c,
        GlobalSim memory sim,
        uint256 epoch
    ) private view {
        uint256 len = $.lossEvents.length;
        while (epoch < len) {
            LossEvent storage ev = $.lossEvents[epoch];
            if (ev.scaledFactorAtLoss > c.factorCursor) {
                c.cumReq += Math.mulDiv(u.activePrincipal18, ev.scaledFactorAtLoss - c.factorCursor, WAD);
                c.factorCursor = ev.scaledFactorAtLoss;
            }
            if (ev.accNetYieldAtLoss != c.yieldCursor) {
                c.cumActSigned += _mulDivSigned(u.activeShares, ev.accNetYieldAtLoss - c.yieldCursor);
                c.yieldCursor = ev.accNetYieldAtLoss;
            }
            c.cumActSigned = _applyLossScaling(u, c.cumReq, c.cumActSigned, ev.prevLossScaleWad, ev.newLossScaleWad);
            unchecked {
                ++epoch;
            }
        }

        if (sim.lossTriggered) {
            if (sim.lossFactorBefore > c.factorCursor) {
                c.cumReq += Math.mulDiv(u.activePrincipal18, sim.lossFactorBefore - c.factorCursor, WAD);
                c.factorCursor = sim.lossFactorBefore;
            }
            int256 curIdx = sim.accNetYieldAtLoss;
            if (curIdx != c.yieldCursor) {
                c.cumActSigned += _mulDivSigned(u.activeShares, curIdx - c.yieldCursor);
                c.yieldCursor = curIdx;
            }
            c.cumActSigned = _applyLossScaling(u, c.cumReq, c.cumActSigned, $.lossScaleWad, sim.lossScale);
        }

        if (sim.scaledFactor > c.factorCursor) {
            c.cumReq += Math.mulDiv(u.activePrincipal18, sim.scaledFactor - c.factorCursor, WAD);
        }
        if (sim.accNetYieldPerShare != c.yieldCursor) {
            c.cumActSigned += _mulDivSigned(u.activeShares, sim.accNetYieldPerShare - c.yieldCursor);
        }
    }

    struct UserSim {
        uint256 totalTarget18;
        uint256 totalRealized18;
        uint256 effRate;
        uint256 basisRate;
    }

    function _simulateUserBalances(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor, address account)
        private
        view
        returns (UserSim memory res)
    {
        UserAccount storage u = $.users[account];
        GlobalSim memory sim = simulateGlobalCheckpoint($, susdfr, maxFloorFactor);
        res.effRate = sim.effectiveRate;
        res.basisRate = Math.min(sim.effectiveRate, susdfr.currentExchangeRate());

        SimUserCursor memory c = SimUserCursor({
            cumReq: u.cumReq18,
            cumActSigned: u.cumActSigned18,
            factorCursor: u.floorFactorPaid,
            yieldCursor: u.yieldIndexPaid
        });

        if ($.launchAt != 0 && u.activeShares > 0) {
            _advanceUserSim($, u, c, sim, $.userLossEpoch[account]);
        }

        uint256 effAct = c.cumActSigned > 0 ? uint256(c.cumActSigned) : 0;
        res.totalTarget18 = c.cumReq + u.settledSurplus18;
        res.totalRealized18 = effAct + u.claimedShortfall18;
    }

    function reservedSubsidyObligationUsdc(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor)
        external
        view
        returns (uint256)
    {
        if ($.launchAt == 0 || $.unsettledUserCount == 0) return $.totalOwedShortfallUsdc;
        GlobalSim memory sim = simulateGlobalCheckpoint($, susdfr, maxFloorFactor);
        uint256 maxProduct36 = $.totalActivePrincipal18 * sim.scaledFactor;
        uint256 unsettled36 = maxProduct36 > $.totalPrincipalFloorProduct36
            ? maxProduct36 - $.totalPrincipalFloorProduct36
            : 0;
        uint256 unsettledUsdc = Math.ceilDiv(unsettled36, WAD * USDC_TO_WAD);
        // NEW-01: Signed accNetYieldPerShare can decrease on management-fee drift or deferred
        // performance-fee crystallization, raising unsettled users' shortfall by up to
        // totalActiveShares * (maxAccNetYieldSeen - sim.accNetYieldPerShare) / SHARE_UNIT.
        int256 peakYield = sim.accNetYieldPerShare > $.maxAccNetYieldSeen
            ? sim.accNetYieldPerShare
            : $.maxAccNetYieldSeen;
        uint256 negYieldReserveUsdc = peakYield > sim.accNetYieldPerShare
            ? Math.ceilDiv(
                Math.mulDiv(
                    $.totalActiveShares,
                    uint256(peakYield - sim.accNetYieldPerShare),
                    SHARE_UNIT,
                    Math.Rounding.Ceil
                ),
                USDC_TO_WAD
            )
            : 0;
        return $.totalOwedShortfallUsdc + unsettledUsdc + negYieldReserveUsdc + $.unsettledUserCount;
    }

    function previewUserShortfall(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor, address account)
        external
        view
        returns (
            uint256 totalAccruedUsdc,
            uint256 claimedUsdc,
            uint256 claimableNowUsdc,
            uint256 pendingSylvaTopUpUsdc,
            bool claimUnlocked
        )
    {
        uint256 unpaidUsdc;
        {
            UserSim memory res = _simulateUserBalances($, susdfr, maxFloorFactor, account);
            unpaidUsdc = res.totalTarget18 > res.totalRealized18
                ? (res.totalTarget18 - res.totalRealized18) / USDC_TO_WAD
                : 0;
        }
        UserAccount storage u = $.users[account];
        uint256 subBal = $.subsidyBalanceUsdc;
        claimedUsdc = u.claimedShortfall18 / USDC_TO_WAD;
        totalAccruedUsdc = claimedUsdc + unpaidUsdc;
        claimUnlocked = $.launchAt == 0 || block.timestamp >= $.launchAt + PROGRAM_DURATION || u.activeShares == 0;
        claimableNowUsdc = claimUnlocked ? Math.min(unpaidUsdc, subBal) : 0;
        pendingSylvaTopUpUsdc = unpaidUsdc > subBal ? unpaidUsdc - subBal : 0;
    }

    function previewUserFixedTerm(Layout storage $, IsUSDfr susdfr, uint256 maxFloorFactor, address account)
        external
        view
        returns (
            uint256 grossActiveShares,
            uint256 pendingSurplusShares,
            uint256 netWithdrawableShares,
            uint256 pendingSurplusUsdfr,
            uint256 settledSurplusUsdfr,
            uint256 unpaidShortfallUsdc,
            bool isProgramSettled
        )
    {
        UserAccount storage u = $.users[account];
        grossActiveShares = u.activeShares;
        settledSurplusUsdfr = u.settledSurplus18;
        isProgramSettled = u.programSettled
            || (($.programFinalized || ($.launchAt != 0 && block.timestamp >= $.launchAt + PROGRAM_DURATION))
                && grossActiveShares == 0);

        {
            UserSim memory res = _simulateUserBalances($, susdfr, maxFloorFactor, account);
            if (!u.programSettled && res.totalRealized18 > res.totalTarget18) {
                (pendingSurplusUsdfr, pendingSurplusShares) = computeCappedSurplus(
                    res.totalRealized18 - res.totalTarget18,
                    grossActiveShares,
                    u.depositedBasis18,
                    res.effRate,
                    res.basisRate
                );
            } else if (res.totalTarget18 > res.totalRealized18) {
                unpaidShortfallUsdc = (res.totalTarget18 - res.totalRealized18) / USDC_TO_WAD;
            }
        }
        netWithdrawableShares = grossActiveShares - pendingSurplusShares;
    }

    function _planWithdraw(Layout storage $, WithdrawCall memory c) private view returns (WithdrawPlan memory plan) {
        UserAccount storage u = $.users[c.owner];
        uint256 grossShares = u.activeShares;
        uint256 rawSurplus18 = $.programFinalized ? 0 : _pendingSurplus18(u);
        uint256 basisRate = Math.min(c.effRate, c.susdfr.currentExchangeRate());
        (uint256 cappedSurplus18, uint256 pendingSurplusShares) =
            computeCappedSurplus(rawSurplus18, grossShares, u.depositedBasis18, c.effRate, basisRate);
        plan.rawSurplusBefore = rawSurplus18;
        plan.cappedSurplusBefore = cappedSurplus18;
        uint256 netAvail = grossShares - pendingSurplusShares;

        if (c.withdrawAll) {
            if (netAvail == 0) revert YN_InsufficientActiveShares(1, 0);
            plan.sharesOut = netAvail;
            plan.skimmedShares = pendingSurplusShares;
            plan.surplusSettled18 = pendingSurplusShares == 0
                ? 0
                : Math.min(cappedSurplus18, Math.mulDiv(pendingSurplusShares, c.effRate, SHARE_UNIT));
            plan.grossRetired = grossShares;
            plan.principalReduced = u.activePrincipal18;
            plan.basisReduced = u.depositedBasis18;
            return plan;
        }

        if (c.shares > netAvail) revert YN_InsufficientActiveShares(c.shares, netAvail);
        plan.sharesOut = c.shares;

        if (c.shares == netAvail) {
            plan.skimmedShares = pendingSurplusShares;
            plan.surplusSettled18 = pendingSurplusShares == 0
                ? 0
                : Math.min(cappedSurplus18, Math.mulDiv(pendingSurplusShares, c.effRate, SHARE_UNIT));
            plan.grossRetired = grossShares;
            plan.principalReduced = u.activePrincipal18;
            plan.basisReduced = u.depositedBasis18;
            return plan;
        }

        // NEW-02: Only credit u.settledSurplus18 for shares ACTUALLY skimmed by Treasury (never unskimmed rawSurplus18).
        if (pendingSurplusShares > 0) {
            plan.skimmedShares = Math.min(
                pendingSurplusShares, Math.mulDiv(pendingSurplusShares, c.shares, netAvail, Math.Rounding.Ceil)
            );
            plan.surplusSettled18 =
                Math.min(cappedSurplus18, Math.mulDiv(plan.skimmedShares, c.effRate, SHARE_UNIT));
        }
        plan.grossRetired = c.shares + plan.skimmedShares;

        // CRV-YN4-09: Match canonical RedemptionQueue.sol:260 (`convertToAssets`) and `withdrawDustAsSUSDfr`
        // so partial withdrawals leaving >= minRedemptionValue + $1 realized NAV are not DoSed under impairment.
        uint256 minVal = Math.max(c.queue.minRedemptionValue(), USDC_TO_WAD) + RESIDUAL_BUFFER_USDFR;
        uint256 remRealizedVal = c.susdfr.convertToAssets(netAvail - c.shares);
        if (remRealizedVal < minVal) revert YN_RemainingPositionBelowQueueMinimum(remRealizedVal, minVal);

        plan.principalReduced = Math.min(
            u.activePrincipal18, Math.mulDiv(u.activePrincipal18, plan.grossRetired, grossShares, Math.Rounding.Ceil)
        );
        if (plan.principalReduced >= u.activePrincipal18) {
            revert YN_RemainingPositionBelowQueueMinimum(remRealizedVal, minVal);
        }

        plan.basisReduced = Math.min(
            u.depositedBasis18, Math.mulDiv(u.depositedBasis18, c.shares, netAvail, Math.Rounding.Ceil)
        );
        if (u.depositedBasis18 > 1 && plan.basisReduced >= u.depositedBasis18) {
            plan.basisReduced = u.depositedBasis18 - 1;
        }
    }

    function executeWithdraw(Layout storage $, WithdrawCall memory c)
        external
        returns (uint256 queueRequestId, uint256 sharesQueued)
    {
        UserAccount storage u = $.users[c.owner];
        uint256 grossBefore = u.activeShares;
        WithdrawPlan memory plan = _planWithdraw($, c);
        sharesQueued = plan.sharesOut;
        if (c.withdrawAll && sharesQueued < c.minSharesOut) revert YN_SlippageExceeded(c.minSharesOut, sharesQueued);

        u.activeShares -= plan.grossRetired;
        u.activePrincipal18 -= plan.principalReduced;
        u.depositedBasis18 -= plan.basisReduced;
        if (u.cumActSigned18 < 0) {
            u.cumActSigned18 = u.activeShares == 0
                ? int256(0)
                : (u.cumActSigned18 * int256(u.activeShares)) / int256(grossBefore);
        }
        $.totalActiveShares -= plan.grossRetired;
        $.totalActivePrincipal18 -= plan.principalReduced;
        $.totalPrincipalFloorProduct36 -= plan.principalReduced * u.floorFactorPaid;

        if (plan.surplusSettled18 > 0 || plan.skimmedShares > 0) {
            u.settledSurplus18 += plan.surplusSettled18;
            $.claimableSurplusShares += plan.skimmedShares;
            $.totalSurplusSharesRetained += plan.skimmedShares;
            emit SurplusSharesRetained(c.owner, plan.surplusSettled18, plan.skimmedShares, c.effRate);
        }
        if (u.activeShares == 0) {
            _clampFullExitOverhang(u);
        } else if (!$.programFinalized && plan.rawSurplusBefore > plan.cappedSurplusBefore) {
            // CRV-YN4-06 (partial-exit continuity): Retire the exited tranche's pro-rata forgiven
            // basis-capped overhang so exiting 99% never carries 100% overhang onto remaining shares or new deposits.
            uint256 unskimmedOverhang = plan.rawSurplusBefore - plan.cappedSurplusBefore;
            uint256 retiredOverhang = Math.mulDiv(unskimmedOverhang, plan.grossRetired, grossBefore);
            if (retiredOverhang > 0) {
                u.cumActSigned18 -= int256(retiredOverhang);
            }
        }
        _syncUnsettledCount($, u);

        IERC20(address(c.susdfr)).forceApprove(address(c.queue), sharesQueued);
        queueRequestId = c.queue.requestRedeem(sharesQueued);
        IERC20(address(c.susdfr)).forceApprove(address(c.queue), 0);

        $.withdrawals[queueRequestId] = WithdrawalRecord({
            owner: c.owner,
            shares: sharesQueued,
            requestedAt: uint64(block.timestamp),
            claimedUsdfr: 0
        });
        $.userRequestIds[c.owner].push(queueRequestId);

        emit WithdrawalRequested(c.owner, queueRequestId, sharesQueued);
    }

    function withdrawDustAsSUSDfr(
        Layout storage $,
        IsUSDfr susdfr,
        IRedemptionQueue queue,
        address owner,
        uint256 effRate
    ) external returns (uint256 sharesOut) {
        UserAccount storage u = $.users[owner];
        uint256 grossShares = u.activeShares;
        if (grossShares == 0) revert YN_ZeroAmount();

        uint256 pendingSurplusShares;
        uint256 settledSurplus18;
        {
            uint256 rawSurplus18 = $.programFinalized ? 0 : _pendingSurplus18(u);
            uint256 basisRate = Math.min(effRate, susdfr.currentExchangeRate());
            uint256 cappedSurplus18;
            (cappedSurplus18, pendingSurplusShares) =
                computeCappedSurplus(rawSurplus18, grossShares, u.depositedBasis18, effRate, basisRate);
            settledSurplus18 = pendingSurplusShares == 0
                ? 0
                : Math.min(cappedSurplus18, Math.mulDiv(pendingSurplusShares, effRate, SHARE_UNIT));
        }
        sharesOut = grossShares - pendingSurplusShares;

        // NEW-05: Match canonical RedemptionQueue.sol:260 (`convertToAssets`) strictly so positions
        // accepted by the 21-day queue can NEVER bypass cooldown during temporary senior impairment.
        {
            uint256 queueMinVal = queue.minRedemptionValue();
            uint256 netRealizedVal = sharesOut == 0 ? 0 : susdfr.convertToAssets(sharesOut);
            if (netRealizedVal >= queueMinVal) {
                revert YN_PositionAboveQueueMinimum(netRealizedVal, queueMinVal);
            }
        }

        {
            uint256 p = u.activePrincipal18;
            u.activeShares = 0;
            u.activePrincipal18 = 0;
            u.depositedBasis18 = 0;
            if (u.cumActSigned18 < 0) u.cumActSigned18 = 0;
            $.totalActiveShares -= grossShares;
            $.totalActivePrincipal18 -= p;
            $.totalPrincipalFloorProduct36 -= p * u.floorFactorPaid;
        }

        if (settledSurplus18 > 0 || pendingSurplusShares > 0) {
            u.settledSurplus18 += settledSurplus18;
            $.claimableSurplusShares += pendingSurplusShares;
            $.totalSurplusSharesRetained += pendingSurplusShares;
            emit SurplusSharesRetained(owner, settledSurplus18, pendingSurplusShares, effRate);
        }
        _clampFullExitOverhang(u);
        _syncUnsettledCount($, u);

        if (sharesOut > 0) {
            IERC20(address(susdfr)).safeTransfer(owner, sharesOut);
        }
        emit DustWithdrawnAsSUSDfr(owner, sharesOut, pendingSurplusShares);
    }

    function minDepositUsdc(
        Layout storage $,
        IsUSDfr susdfr,
        IRedemptionQueue queue,
        uint256 minFirstDepositUsdc,
        uint256 minSubsequentDepositUsdc
    ) public view returns (uint256) {
        uint256 queueMinUsdfr = queue.minRedemptionValue();
        uint256 realized = susdfr.currentExchangeRate();
        uint256 conservative = susdfr.previewRedeem(SHARE_UNIT);
        // CRV-YN4-09: Fail closed under 100% senior impairment (`conservative == 0`) instead of snapping down to $102.
        if (conservative == 0) return type(uint256).max;
        uint256 requiredUsdfr = queueMinUsdfr;
        if (realized > conservative) {
            requiredUsdfr = Math.mulDiv(queueMinUsdfr, realized, conservative, Math.Rounding.Ceil);
        }
        uint256 queueMinUsdc = Math.ceilDiv(requiredUsdfr, USDC_TO_WAD) + 2e6;
        uint256 floorMin = $.launchAt == 0 ? minFirstDepositUsdc : minSubsequentDepositUsdc;
        return Math.max(floorMin, queueMinUsdc);
    }

    struct DepositPrep {
        IsUSDfr susdfr;
        IRedemptionQueue queue;
        address depositor;
        uint256 usdcAmount;
        uint256 tvlCapUsdc;
        uint256 maxFloorFactor;
        uint256 minFirstDepositUsdc;
        uint256 minSubsequentDepositUsdc;
    }

    function prepareDeposit(Layout storage $, DepositPrep memory p) external {
        p.susdfr.accrueFees();

        // CRV-YN4-01 / CRV-YN43-01: Block new YN deposits on-chain whenever active underlying senior
        // impairment exists (including under an `AssessedImpairmentSource.setAssessment(0)` override while
        // `DefaultManager` still holds an unresolved senior default).
        SpotObs memory spot = observeSpot(p.susdfr, uint64(block.timestamp));
        (bool hasUnderlyingSenior,) = _underlyingImpairmentFlags(p.susdfr, spot);
        if (hasUnderlyingSenior) {
            revert YN_SeniorImpairmentActive();
        }

        uint256 minReq = minDepositUsdc($, p.susdfr, p.queue, p.minFirstDepositUsdc, p.minSubsequentDepositUsdc);
        if (p.usdcAmount < minReq) revert YN_DepositBelowMinimum(p.usdcAmount, minReq);

        if ($.launchAt == 0) {
            uint64 nowTs = uint64(block.timestamp);
            $.launchAt = nowTs;
            $.lastAccrualAt = nowTs;
            $.rateRefAt = nowTs;
            $.lastMgmtFeeBps = spot.mgmtFeeBps;
            $.lastRate = spot.realizedRate;
            $.lastObservedRate = spot.realizedRate;
            $.lastConservativeRate = spot.conservativeRate;
            $.lastFeeIndexRay = spot.feeIndexRay;
            $.lastExitIndexRay = spot.exitIndexRay;
            $.initialLaunchRate = spot.realizedRate;
            emit ProgramLaunched(nowTs, nowTs + PROGRAM_DURATION, spot.realizedRate);
        }

        (uint256 currentFactor, uint256 effRate) = _checkpointGlobalInternal($, p.susdfr, p.maxFloorFactor, false);
        // CRV-YN42-02 + CRV-YN43-01: `$.lastRate` rebases deterministically inside `_checkpointGlobalInternal()`
        // strictly once all underlying impairment clears; never permit a new deposit to enter while exit-forfeiture
        // carry remains un-rebased (e.g., junior backstop covered senior impairment while `performanceFeeImpairment() > 0`).
        if (!$.programFinalized && $.lastRate < $.lastObservedRate) {
            revert YN_SeniorImpairmentActive();
        }
        _settleUserAtInternal($, p.susdfr, p.depositor, currentFactor, effRate);

        uint256 activeUsdfr = $.totalActiveShares == 0 ? 0 : p.susdfr.convertToAssets($.totalActiveShares);
        uint256 currentTvlUsdc = Math.ceilDiv(activeUsdfr, USDC_TO_WAD);
        if (p.usdcAmount > p.tvlCapUsdc || currentTvlUsdc > p.tvlCapUsdc - p.usdcAmount) {
            uint256 projected = p.usdcAmount > type(uint256).max - currentTvlUsdc
                ? type(uint256).max
                : currentTvlUsdc + p.usdcAmount;
            revert YN_TvlCapExceeded(projected, p.tvlCapUsdc);
        }
    }

    function recordDeposit(
        Layout storage $,
        IsUSDfr susdfr,
        address depositor,
        uint256 usdcAmount,
        uint256 usdfrDelta,
        uint256 sharesOut
    ) external {
        if (!$.programFinalized) {
            ($.lastFeeIndexRay, $.lastExitIndexRay) = susdfr.accountingIndices();
        }
        uint256 scaledPrincipal = $.programFinalized
            ? usdfrDelta
            : ($.lossScaleWad > 0 ? Math.mulDiv(usdfrDelta, WAD, $.lossScaleWad) : 0);
        if (scaledPrincipal == 0) revert YN_ZeroSharesMinted();

        UserAccount storage u = $.users[depositor];
        u.activeShares += sharesOut;
        u.activePrincipal18 += scaledPrincipal;
        u.depositedBasis18 += usdfrDelta;
        $.totalActiveShares += sharesOut;
        $.totalActivePrincipal18 += scaledPrincipal;
        $.totalPrincipalFloorProduct36 += scaledPrincipal * u.floorFactorPaid;
        $.totalDepositedUsdc += usdcAmount;
        _syncUnsettledCount($, u);

        emit Deposited(depositor, usdcAmount, usdfrDelta, sharesOut);
    }

    function executeClaimShortfall(
        Layout storage $,
        IERC20 usdc,
        IsUSDfr susdfr,
        uint256 maxFloorFactor,
        address account
    ) external returns (uint256 usdcPaid) {
        (uint256 currentFactor, uint256 effRate) = _checkpointGlobalInternal($, susdfr, maxFloorFactor, true);
        _settleUserAtInternal($, susdfr, account, currentFactor, effRate);

        UserAccount storage u = $.users[account];
        if ($.launchAt != 0) {
            uint64 endsAt = $.launchAt + PROGRAM_DURATION;
            if (block.timestamp < endsAt && u.activeShares > 0) {
                revert YN_ShortfallLockedUntilProgramEndOrExit(endsAt);
            }
        }

        uint256 owedUsdc = u.owedUsdcSnapshot;
        if (owedUsdc == 0) {
            emit ShortfallClaimed(account, 0, 0);
            return 0;
        }

        usdcPaid = Math.min(owedUsdc, $.subsidyBalanceUsdc);
        if (usdcPaid > 0) {
            uint256 paid18 = usdcPaid * USDC_TO_WAD;
            $.subsidyBalanceUsdc -= usdcPaid;
            u.claimedShortfall18 += paid18;
            $.totalClaimedShortfall18 += paid18;
            u.owedUsdcSnapshot = owedUsdc - usdcPaid;
            $.totalOwedShortfallUsdc -= usdcPaid;
            usdc.safeTransfer(account, usdcPaid);
        }

        emit ShortfallClaimed(account, usdcPaid, u.owedUsdcSnapshot);
    }
}
