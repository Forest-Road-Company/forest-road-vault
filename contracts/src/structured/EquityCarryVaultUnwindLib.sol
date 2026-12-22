// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IMintRedeemController, IPausableModule} from "../interfaces/IMintRedeemController.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {IDexUsdfrSecondaryRoute} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IMorphoBlue} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVaultUnwindLib
/// @notice Dedicated external linked `DELEGATECALL` library handling Option 3 two-bucket quarterly
///         redemption unwinds, `USDfr -> USDC` best-of-Primary/DEX routing, automatic revoked-KYC
///         reclassification, upstream unwind notional capping, and zero-cross-subsidy bucket payouts.
/// @dev Acyclic library DAG: `Math -> CowLib -> Logic -> UnwindLib -> BucketLib -> RedeemLib -> EquityCarryVault`.
library EquityCarryVaultUnwindLib {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = EquityCarryVaultMath.BPS;
    uint256 internal constant USDFR_WHOLE_USDC_UNIT = 1e12;
    uint256 internal constant MAX_AUTO_PAR_SWEEP_USDFR = 1_000e18;
    /// @dev Maximum unquotable DEX micro-dust permitted at `finalizeRedeemEpoch` when KYC primary cap is `< 1e12`
    ///      and `secondaryUsdfrRoute.quoteUsdfrToUsdc(idleUsdfr, "")` returns `(0, false)` (`CRV-ECV-O3-02`).
    uint256 internal constant MAX_UNROUTABLE_DEX_DUST_USDFR = 10 * USDFR_WHOLE_USDC_UNIT; // $0.000010

    struct Deps {
        IERC20 usdc;
        IERC20 usdfr;
        IsUSDfr susdfr;
        IMintRedeemController controller;
        IEquityCarryOracle oracle;
        BestExecutionRouter router;
    }

    struct ConvertPlan {
        bool isMaxRequest;
        bool inUnwinding;
        uint256 toConvert;
        uint256 aligned;
        uint256 kycCapRem;
        address secRoute;
    }

    event IdleUsdfrRedeemed(uint256 usdfrBurned, uint256 usdcReceived);
    event IdleUsdfrSoldViaDex(uint256 usdfrSold, uint256 usdcReceived);
    event RedeemBucketsFinalized(
        uint256 indexed epochId, uint256 kycShares, uint256 dexShares, uint256 kycUsdcPayout, uint256 dexUsdcPayout
    );
    event RedeemBucketReclassified(uint256 indexed epochId, address indexed account, uint256 shares);

    error ECV_ZeroAmount();
    error ECV_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error ECV_InsufficientUsdfrBalance(uint256 requested, uint256 available);
    error ECV_SecondaryUsdfrRouteNotConfigured();
    error ECV_SecondaryRouteUnavailable();
    error ECV_NoExecutableUsdfrRoute();
    error ECV_PrimaryRedeemExceedsKycBucket(uint256 requestedUsdfr, uint256 remainingKycCapUsdfr);
    error ECV_ReclassifyNotApplicable();
    error ECV_UnwindCapExceeded(uint256 requestedUsdfr, uint256 remainingCapUsdfr);

    function _deps() internal view returns (Deps memory) {
        EquityCarryVaultMath.ModuleBindings storage b = EquityCarryVaultMath.vaultStorage().bindings;
        return Deps({
            usdc: IERC20(b.usdc),
            usdfr: IERC20(b.usdfr),
            susdfr: IsUSDfr(b.susdfr),
            controller: IMintRedeemController(b.controller),
            oracle: IEquityCarryOracle(b.oracle),
            router: BestExecutionRouter(b.router)
        });
    }

    // ── Two-Bucket USDfr -> USDC Conversion ──────────────────────────────

    function convertIdleUsdfrBest(uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline, bytes calldata routeData)
        external
        returns (uint256 usdfrConverted, uint256 usdcReceived)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (
            s.secondaryUsdfrRoute != address(0)
                && s.redeemEpochs[s.currentRedeemEpoch].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding
        ) {
            // Auto-reclassify any revoked KYC redeemers before computing remaining primary cap (`CRV-ECV-O3-01`).
            _syncRevokedRedeemers(s, s.currentRedeemEpoch);
        }
        ConvertPlan memory p = _planConvert(usdfrAmount);
        if (p.secRoute == address(0)) {
            uint256 curEp = s.currentRedeemEpoch;
            if (
                s.redeemEpochs[curEp].status != EquityCarryVaultMath.RedeemEpochStatus.Unwinding
                    || !_isPreActEpochPrimaryAllowed(s, curEp)
            ) {
                revert ECV_PrimaryRedeemExceedsKycBucket(p.aligned, 0);
            }
            uint256 eligible = s.preActUsdfrByEpoch[curEp];
            eligible -= eligible % USDFR_WHOLE_USDC_UNIT;
            if (eligible == 0) revert ECV_PrimaryRedeemExceedsKycBucket(p.aligned, 0);
            if (!p.isMaxRequest && p.aligned > eligible) {
                revert ECV_PrimaryRedeemExceedsKycBucket(p.aligned, eligible);
            }
            uint256 toBurn = p.aligned < eligible ? p.aligned : eligible;
            (usdfrConverted, usdcReceived) = _executePrimaryRedeemOnly(toBurn, minUsdcOut, deadline, false);
            s.preActUsdfrByEpoch[curEp] =
                usdfrConverted >= s.preActUsdfrByEpoch[curEp] ? 0 : s.preActUsdfrByEpoch[curEp] - usdfrConverted;
            return (usdfrConverted, usdcReceived);
        }

        uint256 primaryTarget = p.kycCapRem < p.aligned ? p.kycCapRem : p.aligned;
        primaryTarget -= primaryTarget % USDFR_WHOLE_USDC_UNIT;

        if (primaryTarget == 0) {
            (uint256 dexQuote, bool dAvail0) =
                IDexUsdfrSecondaryRoute(p.secRoute).quoteUsdfrToUsdc(p.toConvert, routeData);
            if (dAvail0 && dexQuote > 0 && (p.isMaxRequest || dexQuote >= _usdfrBookUsdc(_deps(), p.toConvert))) {
                return _executeDexUsdfrSell(p.toConvert, minUsdcOut, routeData, p.inUnwinding, false);
            }
            revert ECV_PrimaryRedeemExceedsKycBucket(p.aligned, 0);
        }

        // Quote Primary strictly for `primaryTarget` and compare apples-to-apples against `aligned` (`F-3`, `FC2-01`).
        (bool dexAvail, bool primaryAvail, bool dexBeatPrimary) =
            _compareUsdfrRoutes(p.secRoute, p.toConvert, primaryTarget, routeData);
        if (dexAvail && dexBeatPrimary) {
            return _executeDexUsdfrSell(p.toConvert, minUsdcOut, routeData, p.inUnwinding, true);
        }
        // Never attempt primary redemption when `_quotePrimaryRedeem` reported unavailable (`CRV-ECV-O3-06`).
        if (!primaryAvail) revert ECV_NoExecutableUsdfrRoute();

        if (p.aligned <= p.kycCapRem) {
            return _executePrimaryRedeemOnly(p.toConvert, minUsdcOut, deadline, p.inUnwinding);
        }
        if (!p.isMaxRequest) {
            revert ECV_PrimaryRedeemExceedsKycBucket(p.aligned, p.kycCapRem);
        }

        return _executeSplitConvert(p.toConvert, p.kycCapRem, minUsdcOut, deadline, routeData, p.inUnwinding);
    }

    /// @notice Pre-activation claim-local primary burn strictly attributed to `originEpochId` (`CRV-ECV-O3-FC2-01`).
    ///         Re-verifies `originEpochId` KYC provenance at burn time and never touches unrelated idle USDfr.
    function convertPreActEpochUsdfr(
        uint256 originEpochId,
        uint256 alignedClaimed,
        uint256 minUsdcOut,
        uint256 deadline
    ) external returns (uint256 usdfrBurned, uint256 usdcReceived) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (!_isPreActEpochPrimaryAllowed(s, originEpochId)) {
            revert ECV_PrimaryRedeemExceedsKycBucket(alignedClaimed, 0);
        }
        uint256 bal = IERC20(s.bindings.usdfr).balanceOf(address(this));
        uint256 avail = bal < s.trackedIdleUsdfr ? bal : s.trackedIdleUsdfr;
        uint256 epAvail = s.preActUsdfrByEpoch[originEpochId];
        if (epAvail < avail) avail = epAvail;
        avail -= avail % USDFR_WHOLE_USDC_UNIT;
        uint256 toBurn = alignedClaimed < avail ? alignedClaimed : avail;
        if (toBurn == 0) revert ECV_PrimaryRedeemExceedsKycBucket(alignedClaimed, 0);
        (usdfrBurned, usdcReceived) = _executePrimaryRedeemOnly(toBurn, minUsdcOut, deadline, false);
        s.preActUsdfrByEpoch[originEpochId] =
            usdfrBurned >= s.preActUsdfrByEpoch[originEpochId] ? 0 : s.preActUsdfrByEpoch[originEpochId] - usdfrBurned;
    }

    function _planConvert(uint256 usdfrAmount) internal view returns (ConvertPlan memory p) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 bal = IERC20(s.bindings.usdfr).balanceOf(address(this));
        uint256 trackedAvail = bal < s.trackedIdleUsdfr ? bal : s.trackedIdleUsdfr;
        p.isMaxRequest = usdfrAmount == type(uint256).max;
        p.toConvert = p.isMaxRequest ? trackedAvail : usdfrAmount;
        if (p.toConvert == 0) revert ECV_ZeroAmount();
        if (p.toConvert > trackedAvail) revert ECV_InsufficientUsdfrBalance(p.toConvert, trackedAvail);
        p.secRoute = s.secondaryUsdfrRoute;
        p.aligned = p.toConvert - (p.toConvert % USDFR_WHOLE_USDC_UNIT);
        if (p.secRoute != address(0)) {
            (p.inUnwinding, p.kycCapRem) = _remainingKycPrimaryCap(s, p.aligned);
        }
    }

    function _executeSplitConvert(
        uint256 toConvert,
        uint256 kycCapRem,
        uint256 minUsdcOut,
        uint256 deadline,
        bytes calldata routeData,
        bool inUnwinding
    ) internal returns (uint256 usdfrConverted, uint256 usdcReceived) {
        uint256 pBurned = 0;
        uint256 pUsdc = 0;
        uint256 primaryAligned = _adjustSplitPrimaryTarget(
            EquityCarryVaultMath.vaultStorage().secondaryUsdfrRoute,
            toConvert,
            kycCapRem - (kycCapRem % USDFR_WHOLE_USDC_UNIT),
            routeData
        );
        if (primaryAligned > 0) {
            (pBurned, pUsdc) = _executePrimaryRedeemOnly(primaryAligned, 0, deadline, inUnwinding);
        }
        uint256 dexPart = toConvert - pBurned;
        uint256 dSold = 0;
        uint256 dUsdc = 0;
        if (dexPart >= USDFR_WHOLE_USDC_UNIT) {
            uint256 remMinOut = minUsdcOut > pUsdc ? minUsdcOut - pUsdc : 0;
            (dSold, dUsdc) = _executeDexUsdfrSell(dexPart, remMinOut, routeData, inUnwinding, false);
        }
        usdfrConverted = pBurned + dSold;
        usdcReceived = pUsdc + dUsdc;
        if (usdcReceived < minUsdcOut) revert ECV_SlippageExceeded(minUsdcOut, usdcReceived);
    }

    /// @notice Explicitly sells tracked idle `USDfr -> USDC` strictly on secondary DEX (`secondaryUsdfrRoute`).
    function sellIdleUsdfrViaDex(uint256 usdfrAmount, uint256 minUsdcOut)
        external
        returns (uint256 usdfrSold, uint256 usdcReceived)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.secondaryUsdfrRoute == address(0)) revert ECV_SecondaryUsdfrRouteNotConfigured();

        uint256 bal = IERC20(s.bindings.usdfr).balanceOf(address(this));
        uint256 trackedAvail = bal < s.trackedIdleUsdfr ? bal : s.trackedIdleUsdfr;
        uint256 toSell = usdfrAmount == type(uint256).max ? trackedAvail : usdfrAmount;
        if (toSell == 0) revert ECV_ZeroAmount();
        if (toSell > trackedAvail) revert ECV_InsufficientUsdfrBalance(toSell, trackedAvail);

        bool inUnwinding =
            s.redeemEpochs[s.currentRedeemEpoch].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding;
        if (inUnwinding) {
            // Auto-reclassify any revoked KYC redeemers before booking DEX sale accounting (`CRV-ECV-O3-FC1-05`).
            _syncRevokedRedeemers(s, s.currentRedeemEpoch);
        }
        return _executeDexUsdfrSell(toSell, minUsdcOut, "", inUnwinding, false);
    }

    /// @notice Pre-finalize small `USDfr` dust sweep honoring best-execution and strict KYC/DEX separation.
    function sweepSmallIdleUsdfrBeforeFinalize() external {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        Deps memory d = _deps();
        uint256 balUsdfr = d.usdfr.balanceOf(address(this));
        uint256 trackedUsdfr = balUsdfr < s.trackedIdleUsdfr ? balUsdfr : s.trackedIdleUsdfr;
        if (trackedUsdfr < USDFR_WHOLE_USDC_UNIT) return;
        uint256 aligned = trackedUsdfr - (trackedUsdfr % USDFR_WHOLE_USDC_UNIT);
        if (aligned == 0 || aligned > MAX_AUTO_PAR_SWEEP_USDFR) return;

        address secRoute = s.secondaryUsdfrRoute;
        if (secRoute == address(0)) {
            uint256 curEp = s.currentRedeemEpoch;
            if (
                s.redeemEpochs[curEp].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding
                    && _isPreActEpochPrimaryAllowed(s, curEp)
            ) {
                uint256 eligible = s.preActUsdfrByEpoch[curEp];
                eligible -= eligible % USDFR_WHOLE_USDC_UNIT;
                uint256 sweepAmt = aligned < eligible ? aligned : eligible;
                if (sweepAmt > 0) {
                    uint256 burned = _trySweepPrimary(sweepAmt, false);
                    s.preActUsdfrByEpoch[curEp] =
                        burned >= s.preActUsdfrByEpoch[curEp] ? 0 : s.preActUsdfrByEpoch[curEp] - burned;
                }
            }
            return;
        }
        if (s.redeemEpochs[s.currentRedeemEpoch].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding) {
            _syncRevokedRedeemers(s, s.currentRedeemEpoch);
        }

        (bool inUnwinding, uint256 kycCapRem) = _remainingKycPrimaryCap(s, aligned);
        uint256 primaryTarget = kycCapRem < aligned ? kycCapRem : aligned;
        primaryTarget -= primaryTarget % USDFR_WHOLE_USDC_UNIT;
        (bool dexAvail, bool primaryAvail, bool dexBeatPrimary) =
            _compareUsdfrRoutes(secRoute, trackedUsdfr, primaryTarget, "");

        if (primaryAvail && !dexBeatPrimary && primaryTarget > 0) {
            uint256 sweepPrimary = _adjustSplitPrimaryTarget(secRoute, trackedUsdfr, primaryTarget, "");
            if (sweepPrimary > 0) {
                _trySweepPrimary(sweepPrimary, inUnwinding);
            }
            uint256 remBal = d.usdfr.balanceOf(address(this));
            uint256 remTracked = remBal < s.trackedIdleUsdfr ? remBal : s.trackedIdleUsdfr;
            if (remTracked >= USDFR_WHOLE_USDC_UNIT) {
                _trySweepDex(secRoute, remTracked, inUnwinding, false);
            }
            return;
        }

        if (dexAvail && _trySweepDex(secRoute, trackedUsdfr, inUnwinding, dexBeatPrimary)) {
            return;
        }

        // Secondary DEX unavailable or reverted: fall back to primary strictly when primary is available (`CRV-ECV-O3-06`).
        if (primaryAvail && primaryTarget > 0) {
            _trySweepPrimary(primaryTarget, inUnwinding);
        }
    }

    // ── Unwind Epoch Notional Cap, Dust Check, & Bucket Payouts ──────────

    /// @notice Snapshots the exiting epoch's pro-rata USDfr notional cap at `startRedeemEpochUnwind` (`CRV-ECV-O3-03`)
    ///         and sweeps any revoked KYC redeemers (`CRV-ECV-O3-01`).
    function initUnwindBucketCap(uint256 epochId, uint256 epShares, uint256 supply) external {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.secondaryUsdfrRoute != address(0)) {
            _syncRevokedRedeemers(s, epochId);
        }
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (epShares >= supply || supply == 0) {
            rb.maxEpochUsdfrCap = type(uint256).max;
            return;
        }
        uint256 totalUsdfrExp;
        {
            EquityCarryVaultMath.ModuleBindings storage b = s.bindings;
            uint256 rawColl = uint256(IMorphoBlue(b.morpho).position(b.morphoMarketId, address(this)).collateral);
            uint256 effColl = rawColl < s.trackedMorphoCollateralShares ? rawColl : s.trackedMorphoCollateralShares;
            uint256 balSusdfr = IsUSDfr(b.susdfr).balanceOf(address(this));
            uint256 effSusdfr = balSusdfr < s.trackedIdleSusdfr ? balSusdfr : s.trackedIdleSusdfr;
            uint256 totalSusdfr = effColl + effSusdfr + s.totalQueuedSusdfrShares;
            uint256 susdfrAsUsdfr = totalSusdfr > 0 ? IsUSDfr(b.susdfr).previewRedeem(totalSusdfr) : 0;
            uint256 balUsdfr = IERC20(b.usdfr).balanceOf(address(this));
            uint256 effUsdfr = balUsdfr < s.trackedIdleUsdfr ? balUsdfr : s.trackedIdleUsdfr;
            totalUsdfrExp = susdfrAsUsdfr + effUsdfr;
        }
        uint256 proRata = Math.mulDiv(totalUsdfrExp, epShares, supply, Math.Rounding.Ceil);
        // Allow +2% sUSDfr yield accrual margin during queue cooldown without permitting excess deleveraging.
        rb.maxEpochUsdfrCap = Math.mulDiv(proRata, 10_200, BPS, Math.Rounding.Ceil);
    }

    /// @notice Credits claimed `USDfr` to the active unwinding epoch strictly within `rb.maxEpochUsdfrCap` (`CRV-ECV-O3-03`).
    function creditUnwindUsdfrClaim(uint256 epochId, uint256 usdfrClaimed) external {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        uint256 cap = rb.maxEpochUsdfrCap;
        uint256 credited = usdfrClaimed;
        if (cap > 0 && cap < type(uint256).max) {
            uint256 usedCap = rb.claimedUsdfrTotal + rb.susdfrDexCapUsed;
            uint256 remCap = cap > usedCap ? cap - usedCap : 0;
            if (credited > remCap) credited = remCap;
        }
        rb.claimedUsdfrTotal += credited;
        s.currentUnwindUsdfrPool += credited;
    }

    /// @notice Returns `true` strictly when tracked `idleUsdfr` is unquotable micro-dust (`<= $0.000010`)
    ///         whose remaining KYC primary cap is `< 1e12` and whose DEX quote returns `(0, false)` (`CRV-ECV-O3-02`).
    function isUnroutableDexDust(uint256 idleUsdfr) external view returns (bool) {
        if (idleUsdfr < USDFR_WHOLE_USDC_UNIT || idleUsdfr > MAX_UNROUTABLE_DEX_DUST_USDFR) return false;
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address secRoute = s.secondaryUsdfrRoute;
        if (secRoute == address(0)) return false;
        uint256 aligned = idleUsdfr - (idleUsdfr % USDFR_WHOLE_USDC_UNIT);
        (, uint256 kycCapRem) = _remainingKycPrimaryCap(s, aligned);
        if (kycCapRem >= USDFR_WHOLE_USDC_UNIT) return false;
        (uint256 q, bool avail) = IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(idleUsdfr, "");
        return !avail || q == 0;
    }

    /// @notice Enforces the partial-unwind `maxEpochUsdfrCap` BEFORE executing `exitSUSDfrViaBestDex` on the
    ///         same `sUSDfr.previewRedeem(susdfrShares)` underlying `USDfr` basis as `initUnwindBucketCap`
    ///         (`CRV-ECV-O3-FC2-08`), preventing excess below-book sales from leaking into continuing LPs' NAV.
    function validateSusdfrDexExitCap(uint256 epochId, uint256 usdfrUnderlying) external view {
        EquityCarryVaultMath.RedeemBucketEpoch storage rb =
            EquityCarryVaultMath.vaultStorage().redeemBucketEpochs[epochId];
        uint256 cap = rb.maxEpochUsdfrCap;
        if (cap > 0 && cap < type(uint256).max) {
            uint256 usedCap = rb.claimedUsdfrTotal + rb.susdfrDexCapUsed;
            uint256 remCap = cap > usedCap ? cap - usedCap : 0;
            if (usdfrUnderlying > remCap) revert ECV_UnwindCapExceeded(usdfrUnderlying, remCap);
        }
    }

    /// @notice Records conversion PnL from `exitSUSDfrViaBestDex` into the unwinding epoch's segregated
    ///         ledger using pre-validated `usdfrUnderlying` in `susdfrDexCapUsed` without inflating
    ///         `claimedUsdfrTotal` primary quota (`CRV-ECV-O3-FC1-01`, `CRV-ECV-O3-FC2-08`).
    function recordSusdfrDexExitPnl(uint256 epochId, uint256 usdfrUnderlying, uint256 bookUsdc, uint256 usdcReceived)
        external
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.secondaryUsdfrRoute != address(0)) {
            _syncRevokedRedeemers(s, epochId);
        }
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        rb.susdfrDexCapUsed += usdfrUnderlying;
        if (rb.legacyUnbucketed || ep.totalShares == 0 || bookUsdc == 0) {
            return;
        }
        int256 pnl = int256(usdcReceived) - int256(bookUsdc);
        if (pnl == 0) return;
        if (rb.kycShares + rb.dexShares + rb.revokedShares != ep.totalShares) {
            // Pre-activation direct sUSDfr sale (`secondaryUsdfrRoute == 0`): no KYC/DEX bucket split yet;
            // isolate 100% of direct-sale conversion PnL strictly to exiting redeemers (`CRV-ECV-O3-FC3-02`).
            if (s.secondaryUsdfrRoute == address(0)) {
                rb.kycConvPnlUsdc += pnl;
            }
            return;
        }
        int256 kycPnl = rb.kycShares == 0
            ? int256(0)
            : (rb.dexShares == 0 && rb.revokedShares == 0 ? pnl : _signedMulDiv(pnl, rb.kycShares, ep.totalShares));
        int256 dexPnl = rb.dexShares == 0
            ? int256(0)
            : (rb.revokedShares == 0 ? pnl - kycPnl : _signedMulDiv(pnl, rb.dexShares, ep.totalShares));
        int256 revPnl = pnl - kycPnl - dexPnl;
        rb.kycConvPnlUsdc += kycPnl;
        rb.dexConvPnlUsdc += dexPnl;
        rb.revokedConvPnlUsdc += revPnl;
        if (revPnl != 0 && rb.revokedShares > 0) {
            _distributeRevokedProRataPnl(epochId, rb.revokedShares, revPnl);
        }
    }

    /// @notice Computes the exact total USDC payout for a finalizing redeem epoch with independent per-bucket
    ///         zero-flooring (`CRV-ECV-O3-03`).
    struct BucketPayouts {
        uint256 totalOut;
        uint256 kycOut;
        uint256 dexOut;
        uint256 revOut;
    }

    function computeRedeemEpochPayout(uint256 epochId, uint256 activeNav, uint256 epShares, uint256 supplyBefore)
        external
        view
        returns (uint256 exactPayoutUsdc)
    {
        (BucketPayouts memory p,) = _computeBucketPayoutsDetailed(epochId, activeNav, epShares, supplyBefore);
        return p.totalOut;
    }

    /// @notice Computes and persists exact zero-subsidy `(kycUsdcPayout, dexUsdcPayout, revokedUsdcPayout)`
    ///         plus per-revoked-user wave-isolated payouts reconciled to `exactPayoutUsdc` (`<= availIdle`,
    ///         `CRV-ECV-O3-03`, `CRV-ECV-O3-FC1-07`, `CRV-ECV-O3-FC2-03`).
    function finalizeRedeemBuckets(uint256 epochId, uint256 activeNav, uint256 exactPayoutUsdc, uint256 supplyBefore)
        external
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];

        if (
            rb.legacyUnbucketed || ep.totalShares == 0
                || rb.kycShares + rb.dexShares + rb.revokedShares != ep.totalShares
        ) {
            return;
        }
        if (rb.dexShares == 0 && rb.revokedShares == 0 && s.secondaryUsdfrRoute == address(0)) {
            return;
        }

        BucketPayouts memory p;
        uint256[] memory revWants;
        if (rb.kycShares == ep.totalShares) {
            p.kycOut = exactPayoutUsdc;
        } else if (rb.dexShares == ep.totalShares) {
            p.dexOut = exactPayoutUsdc;
        } else {
            (p, revWants) = _computeBucketPayoutsDetailed(epochId, activeNav, ep.totalShares, supplyBefore);
            if (p.totalOut != exactPayoutUsdc) {
                p = _scaleThreeBuckets(exactPayoutUsdc, p, rb, ep.totalShares);
            }
        }

        if (rb.revokedShares > 0) {
            _persistRevokedUserPayouts(epochId, rb.revokedShares, p.revOut, revWants);
        }

        rb.kycUsdcPayout = p.kycOut;
        rb.dexUsdcPayout = p.dexOut;
        rb.revokedUsdcPayout = p.revOut;
        rb.kycRemainingShares = rb.kycShares;
        rb.dexRemainingShares = rb.dexShares;
        rb.revokedRemainingShares = rb.revokedShares;
        rb.kycRemainingUsdcPayout = p.kycOut;
        rb.dexRemainingUsdcPayout = p.dexOut;
        rb.revokedRemainingUsdcPayout = p.revOut;
        rb.twoBucketFinalized = true;

        emit RedeemBucketsFinalized(
            epochId, rb.kycShares, rb.dexShares + rb.revokedShares, p.kycOut, p.dexOut + p.revOut
        );
    }

    // ── Internal Helpers ─────────────────────────────────────────────────

    function _scaleThreeBuckets(
        uint256 totalOut,
        BucketPayouts memory w,
        EquityCarryVaultMath.RedeemBucketEpoch storage rb,
        uint256 totalSh
    ) internal view returns (BucketPayouts memory out) {
        out.totalOut = totalOut;
        uint256 sumW = w.kycOut + w.dexOut + w.revOut;
        if (sumW == 0) {
            out.kycOut = Math.mulDiv(totalOut, rb.kycShares, totalSh);
            out.dexOut = rb.revokedShares == 0 ? totalOut - out.kycOut : Math.mulDiv(totalOut, rb.dexShares, totalSh);
            out.revOut = totalOut - out.kycOut - out.dexOut;
            return out;
        }
        if (sumW == totalOut) {
            out.kycOut = w.kycOut;
            out.dexOut = w.dexOut;
            out.revOut = w.revOut;
            return out;
        }
        out.kycOut = Math.mulDiv(totalOut, w.kycOut, sumW);
        if (w.revOut == 0) {
            out.dexOut = totalOut - out.kycOut;
        } else if (w.dexOut == 0) {
            out.revOut = totalOut - out.kycOut;
        } else {
            out.dexOut = Math.mulDiv(totalOut, w.dexOut, sumW);
            out.revOut = totalOut - out.kycOut - out.dexOut;
        }
    }

    function _computeBucketPayoutsDetailed(uint256 epochId, uint256 activeNav, uint256 epShares, uint256 supplyBefore)
        internal
        view
        returns (BucketPayouts memory out, uint256[] memory revWants)
    {
        if (epShares == 0 || supplyBefore == 0) return (out, revWants);
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (rb.legacyUnbucketed || rb.kycShares + rb.dexShares + rb.revokedShares != epShares) {
            // Isolate pre-activation direct `exitSUSDfrViaBestDex` conversion PnL strictly to exiting
            // redeemers (including if `setSecondaryUsdfrRoute` marks the epoch `legacyUnbucketed` mid-unwind,
            // `CRV-ECV-O3-FC3-02`) so continuing LPs bear 0 bps direct-sale dilution.
            if (rb.kycConvPnlUsdc != 0) {
                int256 pnl = rb.kycConvPnlUsdc;
                if (epShares == supplyBefore) {
                    out.totalOut = activeNav;
                } else {
                    uint256 preNav =
                        pnl > 0 ? (uint256(pnl) >= activeNav ? 0 : activeNav - uint256(pnl)) : activeNav + uint256(-pnl);
                    int256 signedOut = int256(Math.mulDiv(preNav, epShares, supplyBefore)) + pnl;
                    uint256 wantOut = signedOut > 0 ? uint256(signedOut) : 0;
                    out.totalOut = wantOut > activeNav ? activeNav : wantOut;
                }
                return (out, revWants);
            }
            out.totalOut = epShares == supplyBefore ? activeNav : Math.mulDiv(activeNav, epShares, supplyBefore);
            return (out, revWants);
        }
        if (rb.dexShares == 0 && rb.revokedShares == 0 && s.secondaryUsdfrRoute == address(0) && rb.kycConvPnlUsdc == 0)
        {
            out.totalOut = epShares == supplyBefore ? activeNav : Math.mulDiv(activeNav, epShares, supplyBefore);
            return (out, revWants);
        }

        uint256 epochCap = activeNav;
        BucketPayouts memory want;
        {
            uint256 prePayout;
            {
                int256 totalConvPnl = rb.kycConvPnlUsdc + rb.dexConvPnlUsdc + rb.revokedConvPnlUsdc;
                uint256 preConvNav;
                if (totalConvPnl > 0) {
                    // Clamp preConvNav to 0 when aggregate positive PnL >= activeNav so per-bucket PnL is preserved
                    // without falling back to pro-rata (`CRV-ECV-O3-FC2-06`).
                    uint256 posPnl = uint256(totalConvPnl);
                    preConvNav = posPnl >= activeNav ? 0 : activeNav - posPnl;
                } else {
                    preConvNav = activeNav + uint256(-totalConvPnl);
                }
                prePayout = epShares == supplyBefore ? preConvNav : Math.mulDiv(preConvNav, epShares, supplyBefore);
                if (epShares != supplyBefore) {
                    // Cap partial-epoch aggregate payout at exiting epoch's signed net equity (`CRV-ECV-O3-FC3-01`)
                    // so zero-flooring an underwater bucket/user never extracts deficits from continuing LPs.
                    int256 epochSignedCap = int256(prePayout) + totalConvPnl;
                    uint256 signedCap = epochSignedCap > 0 ? uint256(epochSignedCap) : 0;
                    if (signedCap < epochCap) epochCap = signedCap;
                }
            }
            uint256 baseKyc = Math.mulDiv(prePayout, rb.kycShares, epShares);
            uint256 baseDex =
                rb.revokedShares == 0 ? prePayout - baseKyc : Math.mulDiv(prePayout, rb.dexShares, epShares);
            uint256 baseRev = prePayout - baseKyc - baseDex;
            {
                int256 kycSigned = int256(baseKyc) + rb.kycConvPnlUsdc;
                int256 dexSigned = int256(baseDex) + rb.dexConvPnlUsdc;
                want.kycOut = kycSigned > 0 ? uint256(kycSigned) : 0;
                want.dexOut = dexSigned > 0 ? uint256(dexSigned) : 0;
            }
            if (rb.revokedShares > 0) {
                (want.revOut, revWants) = _computeRevokedUserWants(epochId, rb.revokedShares, baseRev);
            }
        }
        uint256 sumWant = want.kycOut + want.dexOut + want.revOut;

        if (epShares == supplyBefore || sumWant > epochCap) {
            return (_scaleThreeBuckets(epochCap, want, rb, epShares), revWants);
        }
        want.totalOut = sumWant;
        return (want, revWants);
    }

    function _computeRevokedUserWants(uint256 epochId, uint256 revokedShares, uint256 baseRev)
        internal
        view
        returns (uint256 revWantSum, uint256[] memory revWants)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address[] storage revList = s.revokedRedeemers[epochId];
        uint256 n = revList.length;
        revWants = new uint256[](n);
        uint256 accBase = 0;
        for (uint256 i = 0; i < n; ++i) {
            address u = revList[i];
            uint256 uSh = s.pendingRevokedRedeemByUser[epochId][u];
            uint256 uBase = i + 1 == n ? baseRev - accBase : Math.mulDiv(baseRev, uSh, revokedShares);
            accBase += uBase;
            int256 uSigned = int256(uBase) + s.revokedConvPnlByUser[epochId][u];
            if (uSigned > 0) {
                uint256 w = uint256(uSigned);
                revWants[i] = w;
                revWantSum += w;
            }
        }
    }

    function _persistRevokedUserPayouts(
        uint256 epochId,
        uint256 revokedShares,
        uint256 totalRevOut,
        uint256[] memory revWants
    ) internal {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address[] storage revList = s.revokedRedeemers[epochId];
        uint256 n = revList.length;
        if (n == 0) return;
        uint256 sumW = 0;
        uint256 lastPos = 0;
        for (uint256 i = 0; i < n; ++i) {
            if (revWants[i] > 0) {
                sumW += revWants[i];
                lastPos = i;
            }
        }
        uint256 assigned = 0;
        for (uint256 i = 0; i < n; ++i) {
            address u = revList[i];
            uint256 uOut;
            if (sumW == 0) {
                uint256 uSh = s.pendingRevokedRedeemByUser[epochId][u];
                uOut = i + 1 == n ? totalRevOut - assigned : Math.mulDiv(totalRevOut, uSh, revokedShares);
            } else if (revWants[i] == 0) {
                uOut = 0;
            } else if (i == lastPos) {
                uOut = totalRevOut - assigned;
            } else {
                uOut = Math.mulDiv(totalRevOut, revWants[i], sumW);
            }
            assigned += uOut;
            s.revokedUsdcPayoutByUser[epochId][u] = uOut;
        }
    }

    function _remainingKycPrimaryCap(EquityCarryVaultMath.Layout storage s, uint256 alignedUsdfr)
        internal
        view
        returns (bool inUnwinding, uint256 kycCapRemaining)
    {
        uint256 epochId = s.currentRedeemEpoch;
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        inUnwinding = ep.status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding;
        if (!inUnwinding) {
            return (false, 0);
        }
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (
            rb.legacyUnbucketed || ep.totalShares == 0
                || rb.kycShares + rb.dexShares + rb.revokedShares != ep.totalShares
        ) {
            // Carried-over `legacyUnbucketed` epochs lack verified per-user KYC provenance; fail closed
            // to secondary DEX (zero primary redemption capacity, `CRV-ECV-O3-05`).
            return (true, 0);
        }
        if (rb.kycShares == 0 || s.currentUnwindUsdfrPool == 0) return (true, 0);
        uint256 totalKycQuota = Math.mulDiv(rb.claimedUsdfrTotal, rb.kycShares, ep.totalShares);
        uint256 quotaRem = totalKycQuota > rb.kycUsdfrConsumed ? totalKycQuota - rb.kycUsdfrConsumed : 0;
        uint256 poolCap = s.currentUnwindUsdfrPool < alignedUsdfr ? s.currentUnwindUsdfrPool : alignedUsdfr;
        kycCapRemaining = quotaRem < poolCap ? quotaRem : poolCap;
    }

    function _executePrimaryRedeemOnly(uint256 usdfrAvailable, uint256 minUsdcOut, uint256 deadline, bool trackUnwind)
        internal
        returns (uint256 usdfrBurned, uint256 usdcReceived)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        Deps memory d = _deps();
        uint256 aligned = usdfrAvailable - (usdfrAvailable % USDFR_WHOLE_USDC_UNIT);
        if (aligned == 0) revert ECV_ZeroAmount();
        uint256 bookBefore = _usdfrBookUsdc(d, aligned);
        uint256 effMinOut = _usdfrFloorFromBook(bookBefore, minUsdcOut, s.maxSlippageBps);
        uint256 balBefore = d.usdfr.balanceOf(address(this));
        uint256 usdcBefore = d.usdc.balanceOf(address(this));
        d.usdfr.forceApprove(address(d.controller), aligned);
        uint256 reportedUsdc = d.controller.redeem(aligned, effMinOut, deadline);
        d.usdfr.forceApprove(address(d.controller), 0);
        usdfrBurned = balBefore - d.usdfr.balanceOf(address(this));
        usdcReceived = d.usdc.balanceOf(address(this)) - usdcBefore;
        if (usdcReceived < effMinOut || reportedUsdc < effMinOut) revert ECV_SlippageExceeded(effMinOut, usdcReceived);
        s.trackedIdleUsdfr = usdfrBurned >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - usdfrBurned;
        if (trackUnwind && usdfrBurned > 0) {
            _recordPrimaryRedeemAccounting(s, usdfrBurned, usdcReceived);
        } else if (s.currentUnwindUsdfrPool > s.trackedIdleUsdfr) {
            // Keep pre-activation `currentUnwindUsdfrPool` bounded by live tracked idle USDfr (`CRV-ECV-O3-FC3-03`).
            s.currentUnwindUsdfrPool = s.trackedIdleUsdfr;
        }
        emit IdleUsdfrRedeemed(usdfrBurned, usdcReceived);
    }

    function _executeDexUsdfrSell(
        uint256 usdfrToSell,
        uint256 minUsdcOut,
        bytes memory routeData,
        bool trackUnwind,
        bool proRataSplit
    ) internal returns (uint256 usdfrSold, uint256 usdcReceived) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 bookBefore = _usdfrBookUsdc(_deps(), usdfrToSell);
        uint256 effMinOut = _dexSellMinOut(usdfrToSell, bookBefore, minUsdcOut, routeData);
        (usdfrSold, usdcReceived) = _execDexSellCall(s.secondaryUsdfrRoute, usdfrToSell, effMinOut, routeData);
        s.trackedIdleUsdfr = usdfrSold >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - usdfrSold;
        if (trackUnwind && usdfrSold > 0) {
            _recordDexSellAccounting(usdfrSold, usdcReceived, proRataSplit);
        }
        emit IdleUsdfrSoldViaDex(usdfrSold, usdcReceived);
    }

    function _dexSellMinOut(uint256 usdfrToSell, uint256 bookBefore, uint256 minUsdcOut, bytes memory routeData)
        internal
        view
        returns (uint256 effMinOut)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        effMinOut = _usdfrFloorFromBook(bookBefore, minUsdcOut, s.maxSlippageBps);
        (uint256 quoted, bool avail) =
            IDexUsdfrSecondaryRoute(s.secondaryUsdfrRoute).quoteUsdfrToUsdc(usdfrToSell, routeData);
        if (!avail || quoted == 0) revert ECV_SecondaryRouteUnavailable();
        uint256 minFromQuote = Math.mulDiv(quoted, BPS - BestExecutionRouter(s.bindings.router).maxQuoteDriftBps(), BPS);
        if (minFromQuote > effMinOut) effMinOut = minFromQuote;
    }

    function _execDexSellCall(address secRoute, uint256 usdfrToSell, uint256 effMinOut, bytes memory routeData)
        internal
        returns (uint256 usdfrSold, uint256 usdcReceived)
    {
        EquityCarryVaultMath.ModuleBindings storage b = EquityCarryVaultMath.vaultStorage().bindings;
        IERC20 usdfrToken = IERC20(b.usdfr);
        IERC20 usdcToken = IERC20(b.usdc);
        uint256 balBefore = usdfrToken.balanceOf(address(this));
        uint256 usdcBefore = usdcToken.balanceOf(address(this));
        usdfrToken.forceApprove(secRoute, usdfrToSell);
        uint256 reportedOut =
            IDexUsdfrSecondaryRoute(secRoute).executeUsdfrToUsdc(usdfrToSell, effMinOut, address(this), routeData);
        usdfrToken.forceApprove(secRoute, 0);
        usdfrSold = balBefore - usdfrToken.balanceOf(address(this));
        usdcReceived = usdcToken.balanceOf(address(this)) - usdcBefore;
        if (usdcReceived < effMinOut || reportedOut < effMinOut) revert ECV_SlippageExceeded(effMinOut, usdcReceived);
    }

    function _trySweepPrimary(uint256 aligned, bool trackUnwind) internal returns (uint256 burned) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        Deps memory d = _deps();
        uint256 balBefore = d.usdfr.balanceOf(address(this));
        uint256 usdcBefore = d.usdc.balanceOf(address(this));
        d.usdfr.forceApprove(address(d.controller), aligned);
        try d.controller.redeem(aligned) {} catch {}
        d.usdfr.forceApprove(address(d.controller), 0);
        burned = balBefore - d.usdfr.balanceOf(address(this));
        if (burned > 0) {
            uint256 got = d.usdc.balanceOf(address(this)) - usdcBefore;
            s.trackedIdleUsdfr = burned >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - burned;
            if (trackUnwind) {
                _recordPrimaryRedeemAccounting(s, burned, got);
            } else if (s.currentUnwindUsdfrPool > s.trackedIdleUsdfr) {
                s.currentUnwindUsdfrPool = s.trackedIdleUsdfr;
            }
            emit IdleUsdfrRedeemed(burned, got);
        }
    }

    function _trySweepDex(address secRoute, uint256 amount, bool trackUnwind, bool proRataSplit)
        internal
        returns (bool swept)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 bookBefore = _usdfrBookUsdc(_deps(), amount);
        uint256 floor;
        {
            (uint256 quoted, bool avail) = IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(amount, "");
            if (!avail || quoted == 0) return false;
            floor = _usdfrFloorFromBook(bookBefore, 0, s.maxSlippageBps);
            uint256 minFromQuote =
                Math.mulDiv(quoted, BPS - BestExecutionRouter(s.bindings.router).maxQuoteDriftBps(), BPS);
            if (minFromQuote > floor) floor = minFromQuote;
        }
        (uint256 spent, uint256 recv) = _tryExecDexCall(secRoute, amount, floor);
        if (spent == 0) return false;
        s.trackedIdleUsdfr = spent >= s.trackedIdleUsdfr ? 0 : s.trackedIdleUsdfr - spent;
        if (trackUnwind) {
            _recordDexSellAccounting(spent, recv, proRataSplit);
        }
        emit IdleUsdfrSoldViaDex(spent, recv);
        return true;
    }

    function _tryExecDexCall(address secRoute, uint256 amount, uint256 floor)
        internal
        returns (uint256 spent, uint256 recv)
    {
        EquityCarryVaultMath.ModuleBindings storage b = EquityCarryVaultMath.vaultStorage().bindings;
        IERC20 usdfrToken = IERC20(b.usdfr);
        IERC20 usdcToken = IERC20(b.usdc);
        uint256 balBefore = usdfrToken.balanceOf(address(this));
        uint256 usdcBefore = usdcToken.balanceOf(address(this));
        usdfrToken.forceApprove(secRoute, amount);
        try IDexUsdfrSecondaryRoute(secRoute).executeUsdfrToUsdc(amount, floor, address(this), "") returns (uint256 got)
        {
            usdfrToken.forceApprove(secRoute, 0);
            spent = balBefore - usdfrToken.balanceOf(address(this));
            if (spent > 0) {
                recv = usdcToken.balanceOf(address(this)) - usdcBefore;
                if (recv == 0) recv = got;
            }
        } catch {
            usdfrToken.forceApprove(secRoute, 0);
        }
    }

    function _recordPrimaryRedeemAccounting(
        EquityCarryVaultMath.Layout storage s,
        uint256 usdfrBurned,
        uint256 usdcReceived
    ) internal {
        uint256 epochId = s.currentRedeemEpoch;
        EquityCarryVaultMath.RedeemEpoch storage ep = s.redeemEpochs[epochId];
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (
            rb.legacyUnbucketed || ep.totalShares == 0
                || rb.kycShares + rb.dexShares + rb.revokedShares != ep.totalShares
        ) {
            return;
        }
        uint256 poolAvail = s.currentUnwindUsdfrPool;
        uint256 poolUsed = usdfrBurned < poolAvail ? usdfrBurned : poolAvail;
        if (poolUsed == 0) return;
        s.currentUnwindUsdfrPool = poolAvail - poolUsed;

        // Telescoping cumulative book value eliminates per-tranche 1-micro-USDC flooring drift (`CRV-ECV-O3-11`).
        uint256 prevTotal = rb.primaryUsdfrRedeemed + rb.dexUsdfrSold;
        uint256 poolBook = _usdfrBookUsdc(_deps(), prevTotal + poolUsed) - _usdfrBookUsdc(_deps(), prevTotal);
        uint256 poolRecv = poolUsed == usdfrBurned ? usdcReceived : Math.mulDiv(usdcReceived, poolUsed, usdfrBurned);
        rb.primaryUsdfrRedeemed += poolUsed;
        rb.primaryUsdcReceived += poolRecv;
        rb.kycUsdfrConsumed += poolUsed;
        rb.kycConvPnlUsdc += (int256(poolRecv) - int256(poolBook));
    }

    function _recordDexSellAccounting(uint256 usdfrSold, uint256 usdcReceived, bool proRataSplit) internal {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 epochId = s.currentRedeemEpoch;
        uint256 epTotalShares = s.redeemEpochs[epochId].totalShares;
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (
            rb.legacyUnbucketed || epTotalShares == 0 || rb.kycShares + rb.dexShares + rb.revokedShares != epTotalShares
        ) {
            return;
        }
        uint256 poolUsed;
        {
            uint256 poolAvail = s.currentUnwindUsdfrPool;
            poolUsed = usdfrSold < poolAvail ? usdfrSold : poolAvail;
            if (poolUsed == 0) return;
            s.currentUnwindUsdfrPool = poolAvail - poolUsed;
        }

        uint256 poolRecv = poolUsed == usdfrSold ? usdcReceived : Math.mulDiv(usdcReceived, poolUsed, usdfrSold);
        int256 poolPnl;
        {
            uint256 prevTotal = rb.primaryUsdfrRedeemed + rb.dexUsdfrSold;
            uint256 poolBook = _usdfrBookUsdc(_deps(), prevTotal + poolUsed) - _usdfrBookUsdc(_deps(), prevTotal);
            poolPnl = int256(poolRecv) - int256(poolBook);
        }

        BucketPayouts memory q = _allocateDexSellQuota(rb, epTotalShares, poolUsed, proRataSplit);

        rb.dexUsdfrSold += poolUsed;
        rb.dexUsdcReceived += poolRecv;
        rb.kycUsdfrConsumed += q.kycOut;
        rb.dexUsdfrConsumed += q.dexOut;
        rb.revokedUsdfrConsumed += q.revOut;

        int256 kycPnl =
            q.kycOut == 0 ? int256(0) : (q.kycOut == poolUsed ? poolPnl : _signedMulDiv(poolPnl, q.kycOut, poolUsed));
        int256 dexPnl =
            q.dexOut == 0 ? int256(0) : (q.revOut == 0 ? poolPnl - kycPnl : _signedMulDiv(poolPnl, q.dexOut, poolUsed));
        int256 revPnl = poolPnl - kycPnl - dexPnl;
        rb.kycConvPnlUsdc += kycPnl;
        rb.dexConvPnlUsdc += dexPnl;
        rb.revokedConvPnlUsdc += revPnl;
        if ((q.revOut > 0 || revPnl != 0) && rb.revokedShares > 0) {
            _distributeRevokedDexSell(epochId, epTotalShares, q.revOut, revPnl);
        }
    }

    function _revokedDexSellWeights(uint256 epochId, uint256 epTotalShares)
        internal
        view
        returns (uint256[] memory weights, uint256 totalWeight, uint256 lastPos)
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        uint256 claimedTotal = s.redeemBucketEpochs[epochId].claimedUsdfrTotal;
        address[] storage revList = s.revokedRedeemers[epochId];
        uint256 n = revList.length;
        weights = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            address u = revList[i];
            uint256 uTotalQuota = Math.mulDiv(claimedTotal, s.pendingRevokedRedeemByUser[epochId][u], epTotalShares);
            uint256 uCons = s.revokedUsdfrConsumedByUser[epochId][u];
            if (uTotalQuota > uCons) {
                uint256 rem = uTotalQuota - uCons;
                weights[i] = rem;
                totalWeight += rem;
                lastPos = i;
            }
        }
        if (totalWeight == 0 && n > 0) {
            for (uint256 i = 0; i < n; ++i) {
                uint256 uSh = s.pendingRevokedRedeemByUser[epochId][revList[i]];
                if (uSh > 0) {
                    weights[i] = uSh;
                    totalWeight += uSh;
                    lastPos = i;
                }
            }
        }
    }

    struct RevDist {
        uint256 totalUsdfr;
        int256 totalPnl;
        uint256 totalWeight;
        uint256 lastPos;
        uint256 allocUsdfr;
        int256 allocPnl;
    }

    /// @dev Distributes revoked-cohort DEX sale volume & signed PnL across bounded (`<= 64`) revoked users.
    ///      Per-tranche truncation assigns at most `n - 1` micro-USDC residual to the last eligible user
    ///      while preserving exact 0-wei aggregate conservation (`CRV-ECV-O3-FC3-05`).
    function _distributeRevokedDexSell(uint256 epochId, uint256 epTotalShares, uint256 revUsdfr, int256 revPnl)
        internal
    {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address[] storage revList = s.revokedRedeemers[epochId];
        uint256 n = revList.length;
        if (n == 0) return;
        RevDist memory d;
        d.totalUsdfr = revUsdfr;
        d.totalPnl = revPnl;
        uint256[] memory weights;
        (weights, d.totalWeight, d.lastPos) = _revokedDexSellWeights(epochId, epTotalShares);
        if (d.totalWeight == 0) return;
        mapping(address => uint256) storage consMap = s.revokedUsdfrConsumedByUser[epochId];
        mapping(address => int256) storage pnlMap = s.revokedConvPnlByUser[epochId];
        for (uint256 i = 0; i < n; ++i) {
            uint256 w = weights[i];
            if (w == 0) continue;
            address u = revList[i];
            uint256 du = i == d.lastPos ? d.totalUsdfr - d.allocUsdfr : Math.mulDiv(d.totalUsdfr, w, d.totalWeight);
            int256 dp = i == d.lastPos ? d.totalPnl - d.allocPnl : _signedMulDiv(d.totalPnl, w, d.totalWeight);
            d.allocUsdfr += du;
            d.allocPnl += dp;
            consMap[u] += du;
            pnlMap[u] += dp;
        }
    }

    /// @dev Distributes revoked-cohort pro-rata PnL across bounded (`<= 64`) revoked users with exact 0-wei
    ///      conservation (at most `n - 1` micro-USDC per-tranche truncation residual on the last user, `CRV-ECV-O3-FC3-05`).
    function _distributeRevokedProRataPnl(uint256 epochId, uint256 revokedShares, int256 revPnl) internal {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        address[] storage revList = s.revokedRedeemers[epochId];
        uint256 n = revList.length;
        if (n == 0) return;
        int256 allocPnl = 0;
        for (uint256 i = 0; i < n; ++i) {
            address u = revList[i];
            uint256 uSh = s.pendingRevokedRedeemByUser[epochId][u];
            int256 dp = i + 1 == n ? revPnl - allocPnl : _signedMulDiv(revPnl, uSh, revokedShares);
            allocPnl += dp;
            s.revokedConvPnlByUser[epochId][u] += dp;
        }
    }

    function _allocateDexSellQuota(
        EquityCarryVaultMath.RedeemBucketEpoch storage rb,
        uint256 epTotalShares,
        uint256 poolUsed,
        bool proRataSplit
    ) internal view returns (BucketPayouts memory out) {
        uint256 kycQuotaRem;
        uint256 dexQuotaRem;
        uint256 revQuotaRem;
        {
            uint256 totalKycQuota = Math.mulDiv(rb.claimedUsdfrTotal, rb.kycShares, epTotalShares);
            uint256 totalDexQuota = rb.revokedShares == 0
                ? rb.claimedUsdfrTotal - totalKycQuota
                : Math.mulDiv(rb.claimedUsdfrTotal, rb.dexShares, epTotalShares);
            uint256 totalRevQuota = rb.claimedUsdfrTotal - totalKycQuota - totalDexQuota;
            kycQuotaRem = totalKycQuota > rb.kycUsdfrConsumed ? totalKycQuota - rb.kycUsdfrConsumed : 0;
            dexQuotaRem = totalDexQuota > rb.dexUsdfrConsumed ? totalDexQuota - rb.dexUsdfrConsumed : 0;
            revQuotaRem = totalRevQuota > rb.revokedUsdfrConsumed ? totalRevQuota - rb.revokedUsdfrConsumed : 0;
        }
        uint256 nonKycRem = dexQuotaRem + revQuotaRem;
        uint256 nonKycPart;
        if (proRataSplit) {
            uint256 wantKyc = Math.mulDiv(poolUsed, rb.kycShares, epTotalShares);
            out.kycOut = wantKyc > kycQuotaRem ? kycQuotaRem : wantKyc;
            nonKycPart = poolUsed - out.kycOut;
            if (nonKycPart > nonKycRem) {
                out.kycOut += nonKycPart - nonKycRem;
                nonKycPart = nonKycRem;
            }
        } else {
            nonKycPart = poolUsed < nonKycRem ? poolUsed : nonKycRem;
            out.kycOut = poolUsed - nonKycPart;
        }

        if (nonKycPart == 0) return out;
        if (revQuotaRem == 0) {
            out.dexOut = nonKycPart;
            return out;
        }
        if (dexQuotaRem == 0) {
            out.revOut = nonKycPart;
            return out;
        }
        out.dexOut = Math.mulDiv(nonKycPart, dexQuotaRem, nonKycRem);
        if (out.dexOut > dexQuotaRem) out.dexOut = dexQuotaRem;
        out.revOut = nonKycPart - out.dexOut;
        if (out.revOut > revQuotaRem) {
            out.dexOut += out.revOut - revQuotaRem;
            out.revOut = revQuotaRem;
        }
    }

    function _signedMulDiv(int256 x, uint256 num, uint256 den) internal pure returns (int256) {
        if (x == 0 || num == 0) return 0;
        if (x > 0) return int256(Math.mulDiv(uint256(x), num, den));
        return -int256(Math.mulDiv(uint256(-x), num, den));
    }

    function _compareUsdfrRoutes(address secRoute, uint256 totalUsdfr, uint256 primaryTarget, bytes memory routeData)
        internal
        view
        returns (bool dexAvail, bool primaryAvail, bool dexBeatPrimary)
    {
        uint256 dexQuote;
        {
            bool dAvail;
            (dexQuote, dAvail) = IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(totalUsdfr, routeData);
            dexAvail = dAvail && dexQuote > 0;
        }
        if (primaryTarget == 0) return (dexAvail, false, false);
        uint256 primaryQuote;
        (primaryQuote, primaryAvail) = _quotePrimaryRedeem(_deps(), primaryTarget);
        if (!primaryAvail) return (dexAvail, false, true);
        if (!dexAvail) return (false, true, false);
        uint256 aligned = totalUsdfr - (totalUsdfr % USDFR_WHOLE_USDC_UNIT);
        if (primaryTarget >= aligned) {
            return (true, true, dexQuote >= primaryQuote);
        }
        (uint256 remQ, bool remA) =
            IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(totalUsdfr - primaryTarget, routeData);
        uint256 remUsdc = (remA && remQ > 0) ? remQ : _usdfrBookUsdc(_deps(), aligned - primaryTarget);
        dexBeatPrimary = dexQuote >= primaryQuote + remUsdc;
    }

    function _adjustSplitPrimaryTarget(
        address secRoute,
        uint256 totalUsdfr,
        uint256 primaryAligned,
        bytes memory routeData
    ) internal view returns (uint256) {
        if (primaryAligned >= USDFR_WHOLE_USDC_UNIT && totalUsdfr > primaryAligned) {
            uint256 dexRem = totalUsdfr - primaryAligned;
            if (dexRem >= USDFR_WHOLE_USDC_UNIT) {
                (uint256 dQ, bool dA) = IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(dexRem, routeData);
                if (!dA || dQ == 0) {
                    (uint256 dQ2, bool dA2) =
                        IDexUsdfrSecondaryRoute(secRoute).quoteUsdfrToUsdc(dexRem + USDFR_WHOLE_USDC_UNIT, routeData);
                    if (dA2 && dQ2 > 0) return primaryAligned - USDFR_WHOLE_USDC_UNIT;
                }
            }
        }
        return primaryAligned;
    }

    function _quotePrimaryRedeem(Deps memory d, uint256 alignedUsdfr)
        internal
        view
        returns (uint256 expectedUsdc, bool available)
    {
        if (alignedUsdfr == 0) return (0, false);
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (!reg.isAllowed(address(this)) || reg.isJurisdictionBlocked(address(this))) return (0, false);
        if (_isPausedOrUnreadable(address(d.usdfr)) || _isPausedOrUnreadable(address(d.controller))) {
            return (0, false);
        }
        try d.controller.previewRedeem(alignedUsdfr) returns (uint256 usdcOut, uint256) {
            if (usdcOut == 0) return (0, false);
            (,, address resAddr) = d.controller.modules();
            if (resAddr == address(0) || d.usdc.balanceOf(resAddr) < usdcOut) return (0, false);
            // Check recorded `reserves.idleUSDC()` alongside live `balanceOf` (`CRV-ECV-O3-06`).
            (bool okIdle, bytes memory retIdle) = resAddr.staticcall(abi.encodeWithSignature("idleUSDC()"));
            if (!okIdle || retIdle.length != 32 || abi.decode(retIdle, (uint256)) < usdcOut) return (0, false);
            return (usdcOut, true);
        } catch {
            return (0, false);
        }
    }

    /// @dev Enforces exact originating-epoch `ComplianceRegistry.isAllowed` provenance at burn time during
    ///      the pre-activation window (`secondaryUsdfrRoute == 0`), eliminating heuristic lookback and
    ///      fallthrough (`CRV-ECV-O3-FC1-06`, `CRV-ECV-O3-FC2-01`).
    function _isPreActEpochPrimaryAllowed(EquityCarryVaultMath.Layout storage s, uint256 originEpochId)
        internal
        view
        returns (bool)
    {
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (!reg.isAllowed(address(this)) || reg.isJurisdictionBlocked(address(this))) return false;
        return _verifyEpochPreActKycRedeemers(s, reg, originEpochId, s.redeemEpochs[originEpochId].totalShares);
    }

    function _verifyEpochPreActKycRedeemers(
        EquityCarryVaultMath.Layout storage s,
        IComplianceRegistry reg,
        uint256 epochId,
        uint256 expectedTotalShares
    ) internal view returns (bool) {
        if (expectedTotalShares == 0) return false;
        address[] storage list = s.pendingKycRedeemers[epochId];
        uint256 len = list.length;
        uint256 verifiedShares = 0;
        for (uint256 i = 0; i < len; ++i) {
            address u = list[i];
            uint256 amt = s.preActVerifiedRedeemByUser[epochId][u];
            if (amt == 0) continue;
            if (!reg.isAllowed(u) || reg.isJurisdictionBlocked(u)) return false;
            verifiedShares += amt;
        }
        return verifiedShares == expectedTotalShares;
    }

    /// @dev Unified post-conversion freeze predicate (`CRV-ECV-O3-FC1-07`, `CRV-ECV-O3-FC2-04`, `CRV-ECV-O3-FC3-04`):
    ///      treats `< 1e12` sub-micro-USDC dust as zero convertible USDfr, includes `susdfrDexCapUsed > 0`,
    ///      tests combined `pool + remCap < 1e12` headroom for partial exits, and requires zero remaining
    ///      Morpho collateral (`trackedMorphoCollateralShares == 0`) alongside zero queued/idle sUSDfr.
    function _isPostConversionFrozen(
        EquityCarryVaultMath.Layout storage s,
        EquityCarryVaultMath.RedeemBucketEpoch storage rb
    ) internal view returns (bool) {
        if (s.currentUnwindUsdfrPool >= USDFR_WHOLE_USDC_UNIT) return false;
        if (rb.primaryUsdfrRedeemed + rb.dexUsdfrSold + rb.susdfrDexCapUsed == 0) return false;
        if (rb.maxEpochUsdfrCap > 0 && rb.maxEpochUsdfrCap < type(uint256).max) {
            uint256 usedCap = rb.claimedUsdfrTotal + rb.susdfrDexCapUsed;
            uint256 remCap = rb.maxEpochUsdfrCap > usedCap ? rb.maxEpochUsdfrCap - usedCap : 0;
            if (s.currentUnwindUsdfrPool + remCap < USDFR_WHOLE_USDC_UNIT) return true;
        }
        return s.totalQueuedSusdfrShares == 0 && s.trackedIdleSusdfr == 0 && s.trackedMorphoCollateralShares == 0;
    }

    /// @notice Reclassifies a revoked KYC redeemer into DEX (while `Open`) or the isolated per-user
    ///         mid-unwind `revoked` pool (while `Unwinding`) (`CRV-ECV-O3-01`, `FC1-07`, `FC2-02..04`).
    function reclassifyRevokedRedeem(uint256 epochId, address account) external returns (uint256 moved) {
        EquityCarryVaultMath.Layout storage s = EquityCarryVaultMath.vaultStorage();
        if (s.secondaryUsdfrRoute == address(0)) revert ECV_ReclassifyNotApplicable();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (reg.isAllowed(account) && !reg.isJurisdictionBlocked(account)) revert ECV_ReclassifyNotApplicable();
        EquityCarryVaultMath.RedeemEpochStatus st = s.redeemEpochs[epochId].status;
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (
            rb.legacyUnbucketed
                || (
                    st != EquityCarryVaultMath.RedeemEpochStatus.Open
                        && st != EquityCarryVaultMath.RedeemEpochStatus.Unwinding
                )
        ) {
            revert ECV_ReclassifyNotApplicable();
        }
        if (st == EquityCarryVaultMath.RedeemEpochStatus.Unwinding && _isPostConversionFrozen(s, rb)) {
            revert ECV_ReclassifyNotApplicable();
        }
        moved = _reclassifyRedeemUser(s, epochId, account, st == EquityCarryVaultMath.RedeemEpochStatus.Unwinding);
        if (moved == 0) revert ECV_ReclassifyNotApplicable();
    }

    function _reclassifyRedeemUser(
        EquityCarryVaultMath.Layout storage s,
        uint256 epochId,
        address account,
        bool inUnwinding
    ) internal returns (uint256 moved) {
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        uint256 oldKycShares = rb.kycShares;
        moved = s.pendingKycRedeemByUser[epochId][account];
        if (moved == 0) return 0;
        s.pendingKycRedeemByUser[epochId][account] = 0;
        rb.kycShares = oldKycShares - moved;

        // Unconditionally isolate ALL mid-unwind revocations in the per-user wave-segregated `revoked`
        // pool so neither Primary-first nor DEX-first ordering nor multi-wave revocations can cross-subsidize
        // native Non-KYC DEX holders or earlier revocation cohorts (`CRV-ECV-O3-FC2-02`, `CRV-ECV-O3-FC2-03`).
        bool isolateRevoked = inUnwinding;
        if (isolateRevoked) {
            if (s.pendingRevokedRedeemByUser[epochId][account] == 0) {
                s.revokedRedeemers[epochId].push(account);
            }
            s.pendingRevokedRedeemByUser[epochId][account] += moved;
            rb.revokedShares += moved;
        } else {
            s.pendingDexRedeemByUser[epochId][account] += moved;
            rb.dexShares += moved;
        }
        if (rb.kycUsdfrConsumed > 0 && oldKycShares > 0) {
            uint256 consShift =
                moved == oldKycShares ? rb.kycUsdfrConsumed : Math.mulDiv(rb.kycUsdfrConsumed, moved, oldKycShares);
            rb.kycUsdfrConsumed -= consShift;
            if (isolateRevoked) {
                rb.revokedUsdfrConsumed += consShift;
                s.revokedUsdfrConsumedByUser[epochId][account] += consShift;
            } else {
                rb.dexUsdfrConsumed += consShift;
            }
        }
        int256 kycPnl = rb.kycConvPnlUsdc;
        if (kycPnl != 0 && oldKycShares > 0) {
            int256 shift;
            if (moved == oldKycShares) {
                shift = kycPnl;
            } else if (kycPnl > 0) {
                shift = int256(Math.mulDiv(uint256(kycPnl), moved, oldKycShares));
            } else {
                shift = -int256(Math.mulDiv(uint256(-kycPnl), moved, oldKycShares, Math.Rounding.Ceil));
            }
            rb.kycConvPnlUsdc = kycPnl - shift;
            if (isolateRevoked) {
                rb.revokedConvPnlUsdc += shift;
                s.revokedConvPnlByUser[epochId][account] += shift;
            } else {
                rb.dexConvPnlUsdc += shift;
            }
        }
        emit RedeemBucketReclassified(epochId, account, moved);
    }

    function _syncRevokedRedeemers(EquityCarryVaultMath.Layout storage s, uint256 epochId) internal {
        EquityCarryVaultMath.RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (rb.legacyUnbucketed) return;
        bool inUnwinding = s.redeemEpochs[epochId].status == EquityCarryVaultMath.RedeemEpochStatus.Unwinding;
        if (inUnwinding && _isPostConversionFrozen(s, rb)) {
            return;
        }
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        address[] storage list = s.pendingKycRedeemers[epochId];
        uint256 len = list.length;
        for (uint256 i = 0; i < len; ++i) {
            address u = list[i];
            if (s.pendingKycRedeemByUser[epochId][u] > 0 && (!reg.isAllowed(u) || reg.isJurisdictionBlocked(u))) {
                _reclassifyRedeemUser(s, epochId, u, inUnwinding);
            }
        }
    }

    function _usdfrBookUsdc(Deps memory d, uint256 usdfrAmount) internal view returns (uint256) {
        if (usdfrAmount == 0) return 0;
        if (d.controller.backingInvariantHolds()) {
            return usdfrAmount / USDFR_WHOLE_USDC_UNIT;
        }
        uint256 supply = d.controller.totalUSDfr();
        uint256 backing = d.controller.recognizedBackingValue();
        if (supply == 0 || backing == 0) return 0;
        uint256 effectiveBacking = backing < supply ? backing : supply;
        return Math.mulDiv(usdfrAmount, effectiveBacking, supply) / USDFR_WHOLE_USDC_UNIT;
    }

    function _usdfrFloorFromBook(uint256 bookUsdc, uint256 callerMinUsdcOut, uint16 maxSlippageBps)
        internal
        pure
        returns (uint256)
    {
        uint256 floor = Math.mulDiv(bookUsdc, BPS - maxSlippageBps, BPS);
        return callerMinUsdcOut > floor ? callerMinUsdcOut : floor;
    }

    function _isPausedOrUnreadable(address target) internal view returns (bool) {
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeCall(IPausableModule.paused, ()));
        return !ok || ret.length != 32 || abi.decode(ret, (bool));
    }
}
