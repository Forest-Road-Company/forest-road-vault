// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultLogic} from "./EquityCarryVaultLogic.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {EquityCarryVaultUnwindLib} from "./EquityCarryVaultUnwindLib.sol";
import {IDexUsdfrSecondaryRoute, SUSDfrRouteKind, SplitLeg} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";

/// @title EquityCarryVaultBucketLib
/// @notice Dedicated external linked `DELEGATECALL` library for `EquityCarryVault` implementing
///         secondary route binding, segregated two-bucket KYC vs. non-KYC deposit settlement,
///         automatic pre-mint revocation sweeps, independent per-bucket slippage collars, and
///         atomic Non-KYC deposit rollover (`CRV-ECV-O3-01`, `O3-04`, `O3-05`, `O3-08`, `O3-10`).
library EquityCarryVaultBucketLib {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = EquityCarryVaultMath.BPS;
    uint256 internal constant USDC_TO_WAD = EquityCarryVaultMath.USDC_TO_WAD;
    uint256 internal constant ORACLE_SCALE = 1e36;
    uint256 internal constant VIRTUAL_SHARES = EquityCarryVaultMath.VIRTUAL_SHARES;
    uint256 internal constant VIRTUAL_ASSETS_USDC = EquityCarryVaultMath.VIRTUAL_ASSETS_USDC;

    event SecondaryUsdfrRouteUpdated(address indexed oldRoute, address indexed newRoute);
    event DepositEpochSettled(
        uint256 indexed epochId, uint256 totalAssetsUsdc, uint256 totalSharesMinted, uint256 preDepositNavUsdc
    );
    event DepositBucketsSettled(
        uint256 indexed epochId,
        uint256 kycAssetsUsdc,
        uint256 dexAssetsUsdc,
        uint256 kycSusdfrAcquired,
        uint256 dexSusdfrAcquired,
        uint256 kycSharesMinted,
        uint256 dexSharesMinted
    );
    event DepositDexBucketDeferred(uint256 indexed fromEpochId, uint256 indexed toEpochId, uint256 deferredUsdc);
    event DepositBucketReclassified(uint256 indexed epochId, address indexed account, uint256 assetsUsdc);
    event SUSDfrExitedViaDex(uint256 indexed epochId, uint256 susdfrShares, uint256 usdcReceived);

    error ECV_ZeroAmount();
    error ECV_NothingPending();
    error ECV_RedeemEpochNotUnwinding();
    error ECV_InsufficientSUSDfrBalance(uint256 requested, uint256 available);
    error ECV_NotAllowlisted(address account);
    error ECV_DepositBelowMinimum(uint256 amount, uint256 minimum);
    error ECV_InsolventNav();
    error ECV_BatchSizeMismatch(uint256 expected, uint256 actual);
    error ECV_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error ECV_SecondaryUsdfrRouteNotConfigured();
    error ECV_InvalidSecondaryUsdfrRoute();
    error ECV_PendingDexBucketActive();
    error ECV_ReclassifyNotApplicable();
    error ECV_NoExecutableUsdfrRoute();

    /// @notice Unified bucket telemetry query (`mode=0` deposit bucket, `mode=1` redeem bucket, `mode=2`
    ///         live compliance-adjusted `effectiveDepositBuckets`, `CRV-ECV-O3-FC1-04`).
    function queryBucket(uint8 mode, uint256 epochId)
        external
        view
        returns (uint256 a, uint256 b, uint256 c, uint256 d, bool flag)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (mode == 0) {
            EquityCarryVaultMath.DepositBucketEpoch storage db = s.depositBucketEpochs[epochId];
            return (db.kycAssetsUsdc, db.dexAssetsUsdc, db.kycSharesMinted, db.dexSharesMinted, db.twoBucketSettled);
        }
        if (mode == 1) {
            EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
            return (
                rb.kycShares,
                rb.dexShares + rb.revokedShares,
                rb.kycUsdcPayout,
                rb.dexUsdcPayout + rb.revokedUsdcPayout,
                rb.twoBucketFinalized
            );
        }
        (a, b, flag) = _effectiveDepositBuckets(s, epochId);
    }

    function _effectiveDepositBuckets(EquityCarryVaultMath.Layout storage s, uint256 epochId)
        internal
        view
        returns (uint256 kycUsdc, uint256 dexUsdc, bool isLegacy)
    {
        EquityCarryVaultMath.DepositEpoch storage ep = s.depositEpochs[epochId];
        EquityCarryVaultMath.DepositBucketEpoch storage depB = s.depositBucketEpochs[epochId];
        if (depB.legacyUnbucketed) {
            return (0, ep.totalAssetsUsdc, true);
        }
        kycUsdc = depB.kycAssetsUsdc;
        dexUsdc = depB.dexAssetsUsdc;
        if (ep.status != EquityCarryVaultMath.DepositEpochStatus.Open || s.secondaryUsdfrRoute == address(0)) {
            return (kycUsdc, dexUsdc, false);
        }
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        address[] storage list = s.pendingKycDepositors[epochId];
        uint256 len = list.length;
        for (uint256 i = 0; i < len; ++i) {
            address u = list[i];
            uint256 amt = s.pendingKycDepositByUser[epochId][u];
            if (amt > 0 && (!reg.isAllowed(u) || reg.isJurisdictionBlocked(u))) {
                uint256 shift = amt > kycUsdc ? kycUsdc : amt;
                kycUsdc -= shift;
                dexUsdc += shift;
            }
        }
    }

    /// @notice Permissionless compliance hygiene for revoked pending depositors (`isRedeem == false`) and
    ///         redeemers (`isRedeem == true`) (`CRV-ECV-O3-01`, `CRV-ECV-O3-FC1-02`, `CRV-ECV-O3-FC1-07`).
    function reclassifyRevoked(bool isRedeem, uint256 epochId, address account) external returns (uint256 moved) {
        if (isRedeem) {
            return EquityCarryVaultUnwindLib.reclassifyRevokedRedeem(epochId, account);
        }
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.secondaryUsdfrRoute == address(0)) revert ECV_ReclassifyNotApplicable();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (reg.isAllowed(account) && !reg.isJurisdictionBlocked(account)) revert ECV_ReclassifyNotApplicable();
        if (s.depositEpochs[epochId].status != EquityCarryVaultMath.DepositEpochStatus.Open) {
            revert ECV_ReclassifyNotApplicable();
        }
        moved = _reclassifyDepositUser(s, epochId, account);
        if (moved == 0) revert ECV_ReclassifyNotApplicable();
    }

    // ── Governance: Secondary USDfr DEX Route Binding ────────────────────

    /// @notice Configures, rotates, or clears (`address(0)`) the bidirectional `DexUSDfrStakeSUSDfrRoute`.
    /// @dev Enforces exact `adapter.authorizedCaller() == newRoute` (`CRV-ECV-O2-01`) and marks any pre-activation
    ///      pending deposit or redeem epoch `legacyUnbucketed` (routing strictly DEX-only with zero primary access,
    ///      closing `CRV-ECV-O3-05` & `CRV-ECV-O3-10`). Clearing (`route -> 0`) requires zero supply, zero pending
    ///      deposits/redemptions, and `allowlistEnabled == true` (`C-2`).
    function setSecondaryUsdfrRoute(address newRoute) external {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address oldRoute = s.secondaryUsdfrRoute;

        if (newRoute == address(0)) {
            if (
                s.pendingDepositEscrowUsdc > 0 || s.pendingRedeemSharesTotal > 0
                    || IERC20(address(this)).totalSupply() > 0 || !s.allowlistEnabled
            ) {
                revert ECV_PendingDexBucketActive();
            }
        } else {
            if (oldRoute == address(0)) {
                if (s.pendingDepositEscrowUsdc > 0) {
                    EquityCarryVaultMath.DepositBucketEpoch storage db = s.depositBucketEpochs[s.currentDepositEpoch];
                    if (db.kycAssetsUsdc == 0 && db.dexAssetsUsdc == 0) {
                        db.legacyUnbucketed = true;
                    }
                }
                if (s.pendingRedeemSharesTotal > 0 || s.redeemEpochs[s.currentRedeemEpoch].totalShares > 0) {
                    s.redeemBucketEpochs[s.currentRedeemEpoch].legacyUnbucketed = true;
                }
            }
            if (newRoute.code.length == 0) revert ECV_InvalidSecondaryUsdfrRoute();
            IDexUsdfrSecondaryRoute rt = IDexUsdfrSecondaryRoute(newRoute);
            EquityCarryVaultMath.ModuleBindings storage b = s.bindings;
            if (
                rt.routeKind() != SUSDfrRouteKind.SecondaryDex || rt.usdc() != b.usdc || rt.usdfr() != b.usdfr
                    || rt.susdfr() != b.susdfr || rt.authorizedVault() != address(this)
            ) {
                revert ECV_InvalidSecondaryUsdfrRoute();
            }
            address adp = rt.adapter();
            if (adp == address(0) || adp.code.length == 0) revert ECV_InvalidSecondaryUsdfrRoute();
            (bool okAuth, bytes memory retAuth) = adp.staticcall(abi.encodeWithSignature("authorizedCaller()"));
            if (!okAuth || retAuth.length != 32 || abi.decode(retAuth, (address)) != newRoute) {
                revert ECV_InvalidSecondaryUsdfrRoute();
            }
        }

        s.secondaryUsdfrRoute = newRoute;
        emit SecondaryUsdfrRouteUpdated(oldRoute, newRoute);
    }

    // ── Two-Bucket Deposit Settlement & sUSDfr Acquisition ───────────────

    struct SettleInput {
        uint256 preSupply;
        bool enforceExpectedBatch;
        uint256 expectedBatchUsdc;
        uint256 callerMinSusdfrOut;
        uint256 minKycSusdfrOut;
        uint256 minDexSusdfrOut;
        bool deferDexBucket;
    }

    struct SettleOutput {
        uint256 epochId;
        uint256 sharesMinted;
        uint256 totalUsdcForSusdfr;
        uint256 totalSusdfrAcquired;
    }

    struct SettleVars {
        uint256 batchUsdc;
        uint256 preNav;
        uint256 kycUsdc;
        uint256 dexUsdc;
        uint256 kycSusdfr;
        uint256 dexSusdfr;
        uint256 kycNetValueUsdc;
        uint256 dexNetValueUsdc;
        uint256 kycShares;
        uint256 dexShares;
    }

    /// @notice Settles the current deposit epoch (single-best routing) and deploys `sUSDfr` + target asset.
    function settleSingleAndDeploy(
        uint256 maxBorrowUsdc,
        uint256 minSusdfrOut,
        uint256 minTargetOut,
        bytes[] calldata susdfrRouteData,
        bytes[] calldata targetRouteData
    ) external returns (uint256 epochId, uint256 sharesMinted) {
        SplitLeg[] memory emptyLegs = new SplitLeg[](0);
        SettleOutput memory out = _settleDepositAndAcquireSusdfr(
            SettleInput(IERC20(address(this)).totalSupply(), false, 0, minSusdfrOut, 0, 0, false),
            emptyLegs,
            susdfrRouteData
        );
        EquityCarryVaultLogic.supplyCollateralAndDeployTarget(
            out.totalUsdcForSusdfr, out.totalSusdfrAcquired, maxBorrowUsdc, minTargetOut, emptyLegs, targetRouteData
        );
        return (out.epochId, out.sharesMinted);
    }

    /// @notice Settles the current deposit epoch (split-routing) and deploys `sUSDfr` + target asset.
    function settleSplitAndDeploy(EquityCarryVaultLogic.SplitDeployParams calldata p)
        external
        returns (uint256 epochId, uint256 sharesMinted)
    {
        SettleOutput memory out = _settleDepositAndAcquireSusdfr(
            SettleInput(IERC20(address(this)).totalSupply(), true, p.expectedBatchUsdc, p.minSusdfrOut, 0, 0, false),
            p.susdfrSplitLegs,
            p.susdfrBenchmarkData
        );
        EquityCarryVaultLogic.supplyCollateralAndDeployTarget(
            out.totalUsdcForSusdfr,
            out.totalSusdfrAcquired,
            p.maxBorrowUsdc,
            p.minTargetOut,
            p.targetSplitLegs,
            p.targetBenchmarkData
        );
        return (out.epochId, out.sharesMinted);
    }

    /// @notice Settles the current deposit epoch with independent per-bucket `minKycSusdfrOut` /
    ///         `minDexSusdfrOut` floors (`CRV-ECV-O3-04`) and optional Non-KYC bucket deferral (`CRV-ECV-O3-08`).
    function settleBucketsAndDeploy(
        uint256 expectedBatchUsdc,
        uint256 maxBorrowUsdc,
        uint256 minKycSusdfrOut,
        uint256 minDexSusdfrOut,
        uint256 minTargetOut,
        bool deferDexBucket
    ) external returns (uint256 epochId, uint256 sharesMinted) {
        SplitLeg[] memory emptyLegs = new SplitLeg[](0);
        bytes[] memory emptyData = new bytes[](0);
        SettleOutput memory out = _settleDepositAndAcquireSusdfr(
            SettleInput(
                IERC20(address(this)).totalSupply(),
                true,
                expectedBatchUsdc,
                0,
                minKycSusdfrOut,
                minDexSusdfrOut,
                deferDexBucket
            ),
            emptyLegs,
            emptyData
        );
        EquityCarryVaultLogic.supplyCollateralAndDeployTarget(
            out.totalUsdcForSusdfr, out.totalSusdfrAcquired, maxBorrowUsdc, minTargetOut, emptyLegs, emptyData
        );
        return (out.epochId, out.sharesMinted);
    }

    function _settleDepositAndAcquireSusdfr(
        SettleInput memory inp,
        SplitLeg[] memory susdfrSplitLegs,
        bytes[] memory susdfrRouteData
    ) internal returns (SettleOutput memory out) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        out.epochId = s.currentDepositEpoch;
        EquityCarryVaultMath.DepositEpoch storage ep = s.depositEpochs[out.epochId];
        SettleVars memory v;
        v.batchUsdc = ep.totalAssetsUsdc;
        if (v.batchUsdc == 0) revert ECV_NothingPending();

        EquityCarryVaultMath.DepositBucketEpoch storage b = s.depositBucketEpochs[out.epochId];

        // 1. Pre-activation V1 mode (`secondaryUsdfrRoute == 0`): re-verify every pending depositor has current
        //    `ComplianceRegistry.isAllowed()` provenance (`CRV-ECV-O3-05`), acquire `sUSDfr` FIRST, and mint
        //    shares strictly from post-swap net marked value (`CRV-ECV-O3-FC2-05`) so incumbents absorb zero
        //    slippage even when Route 0 is temporarily inactive (live post-Option-2 gap before activation).
        if (s.secondaryUsdfrRoute == address(0) && b.kycAssetsUsdc == 0 && b.dexAssetsUsdc == 0) {
            if (inp.deferDexBucket) revert ECV_SecondaryUsdfrRouteNotConfigured();
            if (inp.enforceExpectedBatch && v.batchUsdc != inp.expectedBatchUsdc) {
                revert ECV_BatchSizeMismatch(inp.expectedBatchUsdc, v.batchUsdc);
            }
            if (inp.preSupply == 0 && v.batchUsdc < s.minFirstDepositUsdc) {
                revert ECV_DepositBelowMinimum(v.batchUsdc, s.minFirstDepositUsdc);
            }
            _verifyPreActivationKycDepositors(s, out.epochId, v.batchUsdc);
            v.preNav = EquityCarryVaultLogic.activeNetAssetValueUsdc();
            if (inp.preSupply > 0 && v.preNav == 0) revert ECV_InsolventNav();
            s.pendingDepositEscrowUsdc -= v.batchUsdc;
            out.totalUsdcForSusdfr = Math.mulDiv(v.batchUsdc, BPS - s.minBufferBps, BPS);
            uint256 preActExitWad = IEquityCarryOracle(s.bindings.oracle).susdfrExitPriceWad();
            uint256 legacyMin =
                inp.minKycSusdfrOut > inp.callerMinSusdfrOut ? inp.minKycSusdfrOut : inp.callerMinSusdfrOut;
            if (out.totalUsdcForSusdfr > 0) {
                out.totalSusdfrAcquired =
                    _buyKycSusdfr(out.totalUsdcForSusdfr, legacyMin, preActExitWad, susdfrSplitLegs, susdfrRouteData);
            }
            out.sharesMinted = _finalizeSingleBucketSettlement(s, ep, out, v, inp.preSupply, preActExitWad);
            return out;
        }

        // 2. Carried-over `legacyUnbucketed` deposit escrow activated via `setSecondaryUsdfrRoute(0 -> route)`:
        //    settle 100% strictly via secondary DEX with ZERO primary mint (`CRV-ECV-O3-05`, `CRV-ECV-O3-10`)
        //    and price shares strictly from post-swap net marked value (`CRV-ECV-O3-FC1-08`) so incumbent LPs
        //    absorb zero migration DEX slippage.
        if (b.legacyUnbucketed) {
            if (inp.deferDexBucket) revert ECV_PendingDexBucketActive();
            if (inp.enforceExpectedBatch && v.batchUsdc != inp.expectedBatchUsdc) {
                revert ECV_BatchSizeMismatch(inp.expectedBatchUsdc, v.batchUsdc);
            }
            if (inp.preSupply == 0 && v.batchUsdc < s.minFirstDepositUsdc) {
                revert ECV_DepositBelowMinimum(v.batchUsdc, s.minFirstDepositUsdc);
            }
            v.preNav = EquityCarryVaultLogic.activeNetAssetValueUsdc();
            if (inp.preSupply > 0 && v.preNav == 0) revert ECV_InsolventNav();
            s.pendingDepositEscrowUsdc -= v.batchUsdc;
            out.totalUsdcForSusdfr = Math.mulDiv(v.batchUsdc, BPS - s.minBufferBps, BPS);
            uint256 exitWad = IEquityCarryOracle(s.bindings.oracle).susdfrExitPriceWad();
            uint256 dexLegacyMin =
                inp.minDexSusdfrOut > inp.callerMinSusdfrOut ? inp.minDexSusdfrOut : inp.callerMinSusdfrOut;
            if (out.totalUsdcForSusdfr > 0) {
                out.totalSusdfrAcquired = _buyDexOnlySusdfr(out.totalUsdcForSusdfr, dexLegacyMin, exitWad);
            }
            out.sharesMinted = _finalizeSingleBucketSettlement(s, ep, out, v, inp.preSupply, exitWad);
            return out;
        }

        // 3. Auto-reclassify any revoked pending KYC depositors into DEX-only BEFORE execution (`CRV-ECV-O3-01`).
        _syncRevokedDepositors(s, out.epochId);

        v.kycUsdc = b.kycAssetsUsdc;
        v.dexUsdc = b.dexAssetsUsdc;
        if (v.kycUsdc + v.dexUsdc != v.batchUsdc) revert ECV_PendingDexBucketActive();

        // 4. Optional Non-KYC bucket rollover (`CRV-ECV-O3-08`): settles KYC immediately into `out.epochId`
        //    and moves Non-KYC deposits cleanly to `out.epochId + 1` so DEX outages never wedge KYC.
        if (inp.deferDexBucket && v.dexUsdc > 0) {
            if (v.kycUsdc == 0) revert ECV_NothingPending();
            _deferDexDepositBucket(s, ep, b, out.epochId, v.kycUsdc, v.dexUsdc);
            v.batchUsdc = v.kycUsdc;
            v.dexUsdc = 0;
        }

        if (inp.enforceExpectedBatch && v.batchUsdc != inp.expectedBatchUsdc) {
            revert ECV_BatchSizeMismatch(inp.expectedBatchUsdc, v.batchUsdc);
        }
        if (inp.preSupply == 0 && v.batchUsdc < s.minFirstDepositUsdc) {
            revert ECV_DepositBelowMinimum(v.batchUsdc, s.minFirstDepositUsdc);
        }

        v.preNav = EquityCarryVaultLogic.activeNetAssetValueUsdc();
        if (inp.preSupply > 0 && v.preNav == 0) revert ECV_InsolventNav();

        s.pendingDepositEscrowUsdc -= v.batchUsdc;

        uint256 exitPriceWad = IEquityCarryOracle(s.bindings.oracle).susdfrExitPriceWad();

        // Execute non-KYC DEX-only leg FIRST (`H-1`), enforcing independent `minDexSusdfrOut` (`CRV-ECV-O3-04`).
        if (v.dexUsdc > 0) {
            uint256 dexForSusdfr = Math.mulDiv(v.dexUsdc, BPS - s.minBufferBps, BPS);
            out.totalUsdcForSusdfr += dexForSusdfr;
            if (dexForSusdfr > 0) {
                uint256 dexCallerMin =
                    inp.minDexSusdfrOut > 0 ? inp.minDexSusdfrOut : (v.kycUsdc == 0 ? inp.callerMinSusdfrOut : 0);
                v.dexSusdfr = _buyDexOnlySusdfr(dexForSusdfr, dexCallerMin, exitPriceWad);
            }
            v.dexNetValueUsdc = (v.dexUsdc - dexForSusdfr)
                + (v.dexSusdfr > 0 ? Math.mulDiv(v.dexSusdfr, exitPriceWad, ORACLE_SCALE) : 0);
        }

        if (v.kycUsdc > 0) {
            uint256 kycForSusdfr = Math.mulDiv(v.kycUsdc, BPS - s.minBufferBps, BPS);
            out.totalUsdcForSusdfr += kycForSusdfr;
            if (kycForSusdfr > 0) {
                uint256 kycCallerMin =
                    inp.minKycSusdfrOut > 0 ? inp.minKycSusdfrOut : (v.dexUsdc == 0 ? inp.callerMinSusdfrOut : 0);
                v.kycSusdfr = _buyKycSusdfr(kycForSusdfr, kycCallerMin, exitPriceWad, susdfrSplitLegs, susdfrRouteData);
            }
            v.kycNetValueUsdc = (v.kycUsdc - kycForSusdfr)
                + (v.kycSusdfr > 0 ? Math.mulDiv(v.kycSusdfr, exitPriceWad, ORACLE_SCALE) : 0);
        }

        out.totalSusdfrAcquired = v.kycSusdfr + v.dexSusdfr;
        uint256 minCombined = inp.minKycSusdfrOut + inp.minDexSusdfrOut;
        if (inp.callerMinSusdfrOut > minCombined) minCombined = inp.callerMinSusdfrOut;
        if (out.totalSusdfrAcquired < minCombined) {
            revert ECV_SlippageExceeded(minCombined, out.totalSusdfrAcquired);
        }

        v.kycShares = _computeBucketShares(v.kycNetValueUsdc, v.preNav, inp.preSupply);
        v.dexShares = _computeBucketShares(v.dexNetValueUsdc, v.preNav, inp.preSupply);
        if ((v.kycUsdc > 0 && v.kycShares == 0) || (v.dexUsdc > 0 && v.dexShares == 0)) revert ECV_ZeroAmount();
        out.sharesMinted = v.kycShares + v.dexShares;
        if (out.sharesMinted == 0) revert ECV_ZeroAmount();

        if (inp.preSupply == 0 && v.preNav > 0) {
            uint256 entryWad =
                EquityCarryVaultMath.navPerShareWad(v.preNav + v.kycNetValueUsdc + v.dexNetValueUsdc, out.sharesMinted);
            if (entryWad > s.highWaterMarkWad) s.highWaterMarkWad = entryWad;
        }

        ep.totalSharesMinted = out.sharesMinted;
        ep.remainingAssetsUsdc = v.batchUsdc;
        ep.remainingShares = out.sharesMinted;
        ep.settledAt = uint64(block.timestamp);
        ep.status = EquityCarryVaultMath.DepositEpochStatus.Settled;
        s.currentDepositEpoch = out.epochId + 1;
        s.unclaimedDepositShares += out.sharesMinted;

        b.kycSharesMinted = v.kycShares;
        b.dexSharesMinted = v.dexShares;
        b.kycRemainingAssetsUsdc = v.kycUsdc;
        b.dexRemainingAssetsUsdc = v.dexUsdc;
        b.kycRemainingShares = v.kycShares;
        b.dexRemainingShares = v.dexShares;
        b.twoBucketSettled = true;

        emit DepositEpochSettled(out.epochId, v.batchUsdc, out.sharesMinted, v.preNav);
        emit DepositBucketsSettled(
            out.epochId, v.kycUsdc, v.dexUsdc, v.kycSusdfr, v.dexSusdfr, v.kycShares, v.dexShares
        );
    }

    // ── Internal Helpers ─────────────────────────────────────────────────

    function _usdcToSusdfrMinCached(uint256 usdcAmount, uint16 slippageBps, uint256 exitPriceWad)
        internal
        pure
        returns (uint256)
    {
        if (usdcAmount == 0) return 0;
        uint256 fairShares = Math.mulDiv(usdcAmount, ORACLE_SCALE, exitPriceWad);
        return Math.mulDiv(fairShares, BPS - slippageBps, BPS);
    }

    function _buyKycSusdfr(
        uint256 usdcForSusdfr,
        uint256 callerMinOut,
        uint256 exitPriceWad,
        SplitLeg[] memory splitLegs,
        bytes[] memory routeData
    ) internal returns (uint256 susdfrAcquired) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 oracleMin = _usdcToSusdfrMinCached(usdcForSusdfr, s.maxSlippageBps, exitPriceWad);
        uint256 minOut = callerMinOut > oracleMin ? callerMinOut : oracleMin;
        address routerAddr = s.bindings.router;
        IERC20(s.bindings.usdc).forceApprove(routerAddr, usdcForSusdfr);
        if (splitLegs.length > 0) {
            SplitLeg[] memory hardened = _hardenSusdfrSplitLegs(splitLegs, s.maxSlippageBps, exitPriceWad);
            susdfrAcquired = BestExecutionRouter(routerAddr).executeSplitSUSDfrBuy(
                usdcForSusdfr, minOut, address(this), hardened, routeData
            );
        } else {
            (susdfrAcquired,) =
                BestExecutionRouter(routerAddr).executeBestSUSDfrBuy(usdcForSusdfr, minOut, address(this), routeData);
        }
        IERC20(s.bindings.usdc).forceApprove(routerAddr, 0);
    }

    function _hardenSusdfrSplitLegs(SplitLeg[] memory splitLegs, uint16 slippageBps, uint256 exitPriceWad)
        internal
        pure
        returns (SplitLeg[] memory hardened)
    {
        hardened = new SplitLeg[](splitLegs.length);
        for (uint256 i = 0; i < splitLegs.length; ++i) {
            uint256 legOracleMin = _usdcToSusdfrMinCached(splitLegs[i].amountIn, slippageBps, exitPriceWad);
            uint256 effMin = splitLegs[i].minAmountOut > legOracleMin ? splitLegs[i].minAmountOut : legOracleMin;
            if (effMin == 0) revert ECV_ZeroAmount();
            hardened[i] = SplitLeg({
                routeIndex: splitLegs[i].routeIndex,
                amountIn: splitLegs[i].amountIn,
                minAmountOut: effMin,
                routeData: splitLegs[i].routeData
            });
        }
    }

    function _buyDexOnlySusdfr(uint256 usdcForSusdfr, uint256 callerMinOut, uint256 exitPriceWad)
        internal
        returns (uint256 susdfrAcquired)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address secRoute = s.secondaryUsdfrRoute;
        if (secRoute == address(0)) revert ECV_SecondaryUsdfrRouteNotConfigured();
        IERC20 usdcToken = IERC20(s.bindings.usdc);
        uint256 oracleMin = _usdcToSusdfrMinCached(usdcForSusdfr, s.maxSlippageBps, exitPriceWad);
        uint256 effMin = callerMinOut > oracleMin ? callerMinOut : oracleMin;
        if (effMin == 0) revert ECV_ZeroAmount();

        usdcToken.forceApprove(secRoute, usdcForSusdfr);
        susdfrAcquired = IDexUsdfrSecondaryRoute(secRoute).executeBuy(usdcForSusdfr, effMin, address(this), "");
        usdcToken.forceApprove(secRoute, 0);
        if (susdfrAcquired < effMin) revert ECV_SlippageExceeded(effMin, susdfrAcquired);
    }

    function _computeBucketShares(uint256 bucketNetValueUsdc, uint256 preNav, uint256 preSupply)
        internal
        pure
        returns (uint256)
    {
        if (bucketNetValueUsdc == 0) return 0;
        if (preSupply == 0) return bucketNetValueUsdc * USDC_TO_WAD;
        return Math.mulDiv(bucketNetValueUsdc, preSupply + VIRTUAL_SHARES, preNav + VIRTUAL_ASSETS_USDC);
    }

    function _reclassifyDepositUser(EquityCarryVaultMath.Layout storage s, uint256 epochId, address account)
        internal
        returns (uint256 moved)
    {
        moved = s.pendingKycDepositByUser[epochId][account];
        if (moved == 0) return 0;
        s.pendingKycDepositByUser[epochId][account] = 0;
        s.pendingDexDepositByUser[epochId][account] += moved;
        EquityCarryVaultMath.DepositBucketEpoch storage b = s.depositBucketEpochs[epochId];
        b.kycAssetsUsdc -= moved;
        b.dexAssetsUsdc += moved;
        // Remove from KYC participant list BEFORE adding to DEX so `|KYC| + |DEX| <= MAX_BUCKET_PARTICIPANTS`
        // holds strictly by induction across revocations and rollovers (`CRV-ECV-O3-FC1-02`).
        uint256 idxPlusOne = s.kycDepositorIdxPlusOne[epochId][account];
        if (idxPlusOne != 0) {
            address[] storage kycList = s.pendingKycDepositors[epochId];
            uint256 idx = idxPlusOne - 1;
            uint256 lastIdx = kycList.length - 1;
            if (idx != lastIdx) {
                address swapUser = kycList[lastIdx];
                kycList[idx] = swapUser;
                s.kycDepositorIdxPlusOne[epochId][swapUser] = idxPlusOne;
            }
            kycList.pop();
            delete s.kycDepositorIdxPlusOne[epochId][account];
            s.epochListFlags[epochId][account] &= ~EquityCarryVaultMath.FLAG_KYC_DEPOSITOR;
        }
        if (s.dexDepositorIdxPlusOne[epochId][account] == 0) {
            s.pendingDexDepositors[epochId].push(account);
            s.dexDepositorIdxPlusOne[epochId][account] = s.pendingDexDepositors[epochId].length;
            s.epochListFlags[epochId][account] |= EquityCarryVaultMath.FLAG_DEX_DEPOSITOR;
        }
        emit DepositBucketReclassified(epochId, account, moved);
    }

    function _syncRevokedDepositors(EquityCarryVaultMath.Layout storage s, uint256 epochId) internal {
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        address[] storage list = s.pendingKycDepositors[epochId];
        // Iterate backward so O(1) swap-and-pop removal inside `_reclassifyDepositUser` visits every entry once.
        for (uint256 i = list.length; i > 0;) {
            unchecked {
                --i;
            }
            address u = list[i];
            if (s.pendingKycDepositByUser[epochId][u] > 0 && (!reg.isAllowed(u) || reg.isJurisdictionBlocked(u))) {
                _reclassifyDepositUser(s, epochId, u);
            }
        }
    }

    function _verifyPreActivationKycDepositors(
        EquityCarryVaultMath.Layout storage s,
        uint256 epochId,
        uint256 batchUsdc
    ) internal view {
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        address[] storage list = s.pendingKycDepositors[epochId];
        uint256 len = list.length;
        uint256 trackedSum = 0;
        for (uint256 i = 0; i < len; ++i) {
            address u = list[i];
            // Sum strictly post-upgrade verified self-deposits so a new self-deposit cannot certify inherited
            // pre-upgrade unbucketed escrow (`CRV-ECV-O3-FC1-06`).
            uint256 amt = s.preActVerifiedDepositByUser[epochId][u];
            if (amt == 0) continue;
            if (!reg.isAllowed(u) || reg.isJurisdictionBlocked(u)) revert ECV_NotAllowlisted(u);
            trackedSum += amt;
        }
        if (trackedSum != batchUsdc) revert ECV_PendingDexBucketActive();
    }

    function _deferDexDepositBucket(
        EquityCarryVaultMath.Layout storage s,
        EquityCarryVaultMath.DepositEpoch storage ep,
        EquityCarryVaultMath.DepositBucketEpoch storage b,
        uint256 epochId,
        uint256 kycUsdc,
        uint256 dexUsdc
    ) internal {
        uint256 nextEpochId = epochId + 1;
        uint256 rolledUsdc = 0;
        address[] storage dexList = s.pendingDexDepositors[epochId];
        uint256 dLen = dexList.length;
        for (uint256 i = 0; i < dLen; ++i) {
            address u = dexList[i];
            // Clean settled-epoch DEX participant storage hygiene (`CRV-ECV-O3-FC2-I1`).
            s.dexDepositorIdxPlusOne[epochId][u] = 0;
            s.epochListFlags[epochId][u] &= ~EquityCarryVaultMath.FLAG_DEX_DEPOSITOR;
            uint256 amt = s.pendingDexDepositByUser[epochId][u];
            if (amt == 0) continue;
            s.pendingDexDepositByUser[epochId][u] = 0;
            s.pendingDepositByUser[epochId][u] -= amt;
            s.pendingDepositByUser[nextEpochId][u] += amt;
            s.pendingDexDepositByUser[nextEpochId][u] += amt;
            if (s.dexDepositorIdxPlusOne[nextEpochId][u] == 0) {
                if (
                    s.pendingKycDepositors[nextEpochId].length + s.pendingDexDepositors[nextEpochId].length
                        >= EquityCarryVaultMath.MAX_BUCKET_PARTICIPANTS
                ) {
                    revert EquityCarryVaultMath.ECV_EpochParticipantCapReached();
                }
                s.pendingDexDepositors[nextEpochId].push(u);
                s.dexDepositorIdxPlusOne[nextEpochId][u] = s.pendingDexDepositors[nextEpochId].length;
                s.epochListFlags[nextEpochId][u] |= EquityCarryVaultMath.FLAG_DEX_DEPOSITOR;
            }
            rolledUsdc += amt;
        }
        delete s.pendingDexDepositors[epochId];
        if (rolledUsdc != dexUsdc) revert ECV_PendingDexBucketActive();
        ep.totalAssetsUsdc = kycUsdc;
        b.dexAssetsUsdc = 0;
        s.depositEpochs[nextEpochId].totalAssetsUsdc += rolledUsdc;
        s.depositBucketEpochs[nextEpochId].dexAssetsUsdc += rolledUsdc;
        emit DepositDexBucketDeferred(epochId, nextEpochId, rolledUsdc);
    }

    function _finalizeSingleBucketSettlement(
        EquityCarryVaultMath.Layout storage s,
        EquityCarryVaultMath.DepositEpoch storage ep,
        SettleOutput memory out,
        SettleVars memory v,
        uint256 preSupply,
        uint256 exitWad
    ) internal returns (uint256 sharesMinted) {
        uint256 netValueUsdc = (v.batchUsdc - out.totalUsdcForSusdfr)
            + (out.totalSusdfrAcquired > 0 ? Math.mulDiv(out.totalSusdfrAcquired, exitWad, ORACLE_SCALE) : 0);
        sharesMinted = _computeBucketShares(netValueUsdc, v.preNav, preSupply);
        if (sharesMinted == 0) revert ECV_ZeroAmount();
        if (preSupply == 0 && v.preNav > 0) {
            uint256 entryWad = EquityCarryVaultMath.navPerShareWad(v.preNav + netValueUsdc, sharesMinted);
            if (entryWad > s.highWaterMarkWad) s.highWaterMarkWad = entryWad;
        }
        ep.totalSharesMinted = sharesMinted;
        ep.remainingAssetsUsdc = v.batchUsdc;
        ep.remainingShares = sharesMinted;
        ep.settledAt = uint64(block.timestamp);
        ep.status = EquityCarryVaultMath.DepositEpochStatus.Settled;
        s.currentDepositEpoch = out.epochId + 1;
        s.unclaimedDepositShares += sharesMinted;
        emit DepositEpochSettled(out.epochId, v.batchUsdc, sharesMinted, v.preNav);
    }

    function exitSUSDfrViaBestDex(uint256 susdfrShares, uint256 minUsdcOut, bytes[] calldata susdfrRouteData)
        external
        returns (uint256 usdcReceived)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        if (s.redeemEpochs[epochId].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            revert ECV_RedeemEpochNotUnwinding();
        }
        // Reject direct sUSDfr DEX sales on carried-over `legacyUnbucketed` epochs lacking per-bucket
        // PnL isolation (`CRV-ECV-O3-FC3-02`); canonical `RedemptionQueue` remains available.
        if (s.redeemBucketEpochs[epochId].legacyUnbucketed) revert ECV_NoExecutableUsdfrRoute();
        if (susdfrShares == 0) revert ECV_ZeroAmount();
        IERC4626 susdfr = IERC4626(s.bindings.susdfr);
        {
            uint256 rawBal = susdfr.balanceOf(address(this));
            uint256 availSusdfr = rawBal < s.trackedIdleSusdfr ? rawBal : s.trackedIdleSusdfr;
            if (susdfrShares > availSusdfr) revert ECV_InsufficientSUSDfrBalance(susdfrShares, availSusdfr);
        }

        // Enforce partial-unwind notional cap & book conversion PnL unconditionally (both pre-activation
        // with live Option 2 Route 2 active and post-activation, `CRV-ECV-O3-FC2-08`, `CRV-ECV-O3-FC3-02`).
        uint256 usdfrUnderlying = susdfr.previewRedeem(susdfrShares);
        EquityCarryVaultUnwindLib.validateSusdfrDexExitCap(epochId, usdfrUnderlying);

        uint256 bookUsdc = IEquityCarryOracle(s.bindings.oracle).susdfrToUsdc(susdfrShares);
        {
            uint256 oracleMin = Math.mulDiv(bookUsdc, BPS - s.maxSlippageBps, BPS);
            uint256 effMinOut = minUsdcOut > oracleMin ? minUsdcOut : oracleMin;
            BestExecutionRouter router = BestExecutionRouter(s.bindings.router);
            IERC20(address(susdfr)).forceApprove(address(router), susdfrShares);
            (usdcReceived,) = router.executeBestSUSDfrSell(susdfrShares, effMinOut, address(this), susdfrRouteData);
            IERC20(address(susdfr)).forceApprove(address(router), 0);
        }

        EquityCarryVaultUnwindLib.recordSusdfrDexExitPnl(epochId, usdfrUnderlying, bookUsdc, usdcReceived);
        s.trackedIdleSusdfr = susdfrShares >= s.trackedIdleSusdfr ? 0 : s.trackedIdleSusdfr - susdfrShares;
        emit SUSDfrExitedViaDex(epochId, susdfrShares, usdcReceived);
    }
}
