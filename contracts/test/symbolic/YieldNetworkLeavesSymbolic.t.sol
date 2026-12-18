// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {YieldNetworkVaultMath} from "../../src/partners/YieldNetworkVaultMath.sol";
import {IsUSDfr} from "../../src/interfaces/IsUSDfr.sol";

/// @dev Minimal symbolic sUSDfr telemetry provider for YieldNetworkVaultMath leaf view proofs.
contract SymbolicYnSUSDfr {
    uint256 public realizedRate;
    uint256 public conservativeRate;
    uint256 public feeIndexRay;
    uint256 public exitIndexRay;
    uint16 public mgmtFeeBps;

    function configure(
        uint256 realized_,
        uint256 conservative_,
        uint256 feeIndexRay_,
        uint256 exitIndexRay_,
        uint16 mgmtFeeBps_
    ) external {
        realizedRate = realized_;
        conservativeRate = conservative_;
        feeIndexRay = feeIndexRay_;
        exitIndexRay = exitIndexRay_;
        mgmtFeeBps = mgmtFeeBps_;
    }

    function currentExchangeRate() external view returns (uint256) {
        return realizedRate;
    }

    function previewRedeem(uint256) external view returns (uint256) {
        return conservativeRate;
    }

    function accountingIndices() external view returns (uint256, uint256) {
        return (feeIndexRay, exitIndexRay);
    }

    function managementFeeBps() external view returns (uint16) {
        return mgmtFeeBps;
    }

    function impairmentSource() external pure returns (address) {
        return address(0);
    }
}

/// @notice Real-bytecode Halmos symbolic proofs for loop-free leaf functions in YieldNetworkVaultMath.
contract YieldNetworkLeavesSymbolic is Test {
    SymbolicYnSUSDfr private mockSusdfr;
    uint256 private maxFloor;

    function setUp() public {
        mockSusdfr = new SymbolicYnSUSDfr();
        maxFloor = YieldNetworkVaultMath.computeMaxFloorFactor();
    }

    /// @notice floorFactorAt is 0 at/before launchAt, monotone non-decreasing in ts, bounded by maxFloorFactor,
    ///         and exact at Day-90 endsAt.
    function check_floorFactorAt_monotonic_and_bounded(uint64 launchAt, uint64 dt1, uint64 dt2) public view {
        vm.assume(launchAt > 0 && launchAt <= 4_000_000_000);
        vm.assume(dt1 <= dt2 && dt2 <= 120 days);

        uint256 fLaunch = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt);
        uint256 f1 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + dt1);
        uint256 f2 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + dt2);
        uint256 fEnd = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + 90 days);

        assert(fLaunch == 0);
        assert(f1 <= f2);
        assert(f2 <= maxFloor);
        assert(fEnd == maxFloor);
        assert(YieldNetworkVaultMath.floorFactorAt(0, maxFloor, launchAt + dt1) == 0);
    }

    /// @notice Across Tier 1 (14%), Tier 2 (13%), and Tier 3 (12%), floorFactorAt's 30-day increments
    ///         strictly decrease tier-by-tier (reflecting 1400 > 1300 > 1200 bps).
    function check_floorFactorAt_tier_slope_ordering(uint64 launchAt) public view {
        vm.assume(launchAt > 0 && launchAt <= 4_000_000_000);
        uint256 f30 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + 30 days);
        uint256 f60 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + 60 days);
        uint256 f90 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + 90 days);

        uint256 tier1 = f30;
        uint256 tier2 = f60 - f30;
        uint256 tier3 = f90 - f60;

        assert(tier1 > tier2);
        assert(tier2 > tier3);
        assert(tier3 > 0);
        assert(f90 == maxFloor);
    }

    function _assertSettledAccounting(
        YieldNetworkVaultMath.Layout storage $,
        YieldNetworkVaultMath.UserAccount storage u,
        uint256 expectedReq,
        int256 expectedAct,
        uint256 exitedShortfall18,
        uint256 activeClaimed18
    ) private view {
        uint256 effAct = expectedAct > 0 ? uint256(expectedAct) : 0;
        uint256 realized = effAct + activeClaimed18;
        uint256 activeUnpaid = expectedReq > realized ? expectedReq - realized : 0;
        uint256 expectedOwedUsdc = (exitedShortfall18 + activeUnpaid) / 1e12;

        assert(u.cumReq18 == expectedReq);
        assert(u.cumActSigned18 == expectedAct);
        assert(u.owedUsdcSnapshot == expectedOwedUsdc);
        assert($.totalOwedShortfallUsdc == expectedOwedUsdc);
        assert(u.owedUsdcSnapshot >= exitedShortfall18 / 1e12);
        assert($.unsettledUserCount == 1);
    }

    function _signedYieldDelta(uint256 shares, int256 delta) private pure returns (int256) {
        if (delta > 0) return int256(Math.mulDiv(shares, uint256(delta), 1e24));
        if (delta < 0) return -int256(Math.mulDiv(shares, uint256(-delta), 1e24));
        return 0;
    }

    /// @notice settleUserAt (zero loss events) computes exact shortfall and updates totalOwedShortfallUsdc
    ///         and totalPrincipalFloorProduct36 across arbitrary symbolic floor factors, yield indices,
    ///         exitedShortfall18, and activeClaimed18.
    function check_settleUserAt_conservation_over_factors_and_yield(
        uint64 oldFactor,
        uint64 factorDelta,
        int96 yieldIndexPaid,
        int96 accNetYieldPerShare,
        uint96 exitedShortfall18,
        uint96 activeClaimed18
    ) public {
        uint256 activePrincipal18 = 100_000e18;
        uint256 activeShares = 95_000e24;
        uint256 currentFactor = uint256(oldFactor) + uint256(factorDelta);
        vm.assume(currentFactor <= maxFloor);
        vm.assume(yieldIndexPaid >= -1e22 && yieldIndexPaid <= 1e22);
        vm.assume(accNetYieldPerShare >= -1e22 && accNetYieldPerShare <= 1e22);

        address user = address(0xA11CE);
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        $.launchAt = 1_750_000_000;
        $.accNetYieldPerShare = accNetYieldPerShare;
        $.totalActivePrincipal18 = activePrincipal18;
        $.totalActiveShares = activeShares;
        $.totalPrincipalFloorProduct36 = activePrincipal18 * uint256(oldFactor);

        YieldNetworkVaultMath.UserAccount storage u = $.users[user];
        u.activeShares = activeShares;
        u.activePrincipal18 = activePrincipal18;
        u.floorFactorPaid = oldFactor;
        u.yieldIndexPaid = yieldIndexPaid;
        u.exitedShortfall18 = exitedShortfall18;
        u.activeClaimed18 = activeClaimed18;

        YieldNetworkVaultMath.settleUserAt($, user, currentFactor);

        assert(u.floorFactorPaid == currentFactor);
        assert(u.yieldIndexPaid == accNetYieldPerShare);
        assert($.totalPrincipalFloorProduct36 == activePrincipal18 * currentFactor);
        _assertSettledAccounting(
            $,
            u,
            Math.mulDiv(activePrincipal18, uint256(factorDelta), 1e18),
            _signedYieldDelta(activeShares, int256(accNetYieldPerShare) - int256(yieldIndexPaid)),
            uint256(exitedShortfall18),
            uint256(activeClaimed18)
        );
    }

    /// @notice settleUserAt conserves accounting across arbitrary symbolic principal and share balances.
    function check_settleUserAt_conservation_over_balances(
        uint96 activePrincipal18,
        uint128 activeShares,
        uint96 exitedShortfall18,
        uint96 activeClaimed18
    ) public {
        vm.assume(activeShares > 0 && activeShares <= 1e32 && activePrincipal18 > 0);
        uint256 oldFactor = 1e16;
        uint256 currentFactor = 3e16;

        address user = address(0xA11CE);
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        $.launchAt = 1_750_000_000;
        $.accNetYieldPerShare = 1e16;
        $.totalActivePrincipal18 = activePrincipal18;
        $.totalActiveShares = activeShares;
        $.totalPrincipalFloorProduct36 = uint256(activePrincipal18) * oldFactor;

        YieldNetworkVaultMath.UserAccount storage u = $.users[user];
        u.activeShares = activeShares;
        u.activePrincipal18 = activePrincipal18;
        u.floorFactorPaid = oldFactor;
        u.yieldIndexPaid = 0;
        u.exitedShortfall18 = exitedShortfall18;
        u.activeClaimed18 = activeClaimed18;

        YieldNetworkVaultMath.settleUserAt($, user, currentFactor);

        uint256 expectedReq = Math.mulDiv(activePrincipal18, currentFactor - oldFactor, 1e18);
        uint256 expectedAct = Math.mulDiv(activeShares, 1e16, 1e24);
        uint256 realized = expectedAct + uint256(activeClaimed18);
        uint256 activeUnpaid = expectedReq > realized ? expectedReq - realized : 0;
        uint256 expectedOwedUsdc = (uint256(exitedShortfall18) + activeUnpaid) / 1e12;

        assert(u.floorFactorPaid == currentFactor);
        assert(u.yieldIndexPaid == 1e16);
        assert(u.cumReq18 == expectedReq);
        assert(u.cumActSigned18 == int256(expectedAct));
        assert($.totalPrincipalFloorProduct36 == uint256(activePrincipal18) * currentFactor);
        assert(u.owedUsdcSnapshot == expectedOwedUsdc);
        assert($.totalOwedShortfallUsdc == expectedOwedUsdc);
        assert(u.owedUsdcSnapshot >= uint256(exitedShortfall18) / 1e12);
        assert($.unsettledUserCount == 1);
    }

    function _initFinalizedSingleUser(
        address user,
        uint256 principal18,
        uint256 shares,
        uint256 oldFactor,
        uint256 currentFactor,
        uint64 subsidyBalanceUsdc
    ) private {
        uint64 launchAt = 1_750_000_000;
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        $.launchAt = launchAt;
        $.lastAccrualAt = launchAt + 90 days;
        $.rateRefAt = launchAt + 90 days;
        $.programFinalized = true;
        $.lossScaleWad = 1e18;
        $.accScaledFloorFactor = currentFactor;
        $.lastRate = 1e18;
        $.lastObservedRate = 1e18;
        $.lastConservativeRate = 1e18;
        $.lastFeeIndexRay = 1e27;
        $.lastExitIndexRay = 1e27;
        $.totalActivePrincipal18 = principal18;
        $.totalActiveShares = shares;
        $.totalPrincipalFloorProduct36 = principal18 * oldFactor;
        $.unsettledUserCount = 1;
        $.subsidyBalanceUsdc = subsidyBalanceUsdc;

        YieldNetworkVaultMath.UserAccount storage u = $.users[user];
        u.activeShares = shares;
        u.activePrincipal18 = principal18;
        u.floorFactorPaid = oldFactor;
        u.countedUnsettled = true;

        mockSusdfr.configure(1e18, 1e18, 1e27, 1e27, 0);
        vm.warp(launchAt + 90 days);
    }

    function _assertReservedUpperBoundsShortfall(address user, uint64 subsidyBalanceUsdc) private view {
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        uint256 reserved =
            YieldNetworkVaultMath.reservedSubsidyObligationUsdc($, IsUSDfr(address(mockSusdfr)), maxFloor);
        (uint256 totalAccrued, uint256 claimed, uint256 claimableNow, uint256 pendingTopUp, bool claimUnlocked) =
            YieldNetworkVaultMath.previewUserShortfall($, IsUSDfr(address(mockSusdfr)), maxFloor, user);

        assert(reserved >= totalAccrued);
        assert(claimed == 0);
        assert(claimUnlocked);
        assert(claimableNow == Math.min(totalAccrued, subsidyBalanceUsdc));
        assert(claimableNow + pendingTopUp == totalAccrued);
    }

    /// @notice reservedSubsidyObligationUsdc ALWAYS upper-bounds the live settled owed shortfall of an unsettled user
    ///         across arbitrary symbolic floor factors and escrow balances.
    function check_reservedSubsidyObligation_upper_bounds_over_factors(
        uint64 oldFactor,
        uint64 factorDelta,
        uint64 subsidyBalanceUsdc
    ) public {
        uint256 currentFactor = uint256(oldFactor) + uint256(factorDelta);
        vm.assume(currentFactor <= maxFloor);
        address user = address(0xA11CE);
        _initFinalizedSingleUser(user, 100_000e18, 100_000e24, oldFactor, currentFactor, subsidyBalanceUsdc);
        _assertReservedUpperBoundsShortfall(user, subsidyBalanceUsdc);
    }

    /// @notice reservedSubsidyObligationUsdc ALWAYS upper-bounds live shortfall across arbitrary symbolic principals.
    function check_reservedSubsidyObligation_upper_bounds_over_principal(
        uint64 activePrincipalUsdc,
        uint64 subsidyBalanceUsdc
    ) public {
        vm.assume(activePrincipalUsdc > 0);
        address user = address(0xA11CE);
        _initFinalizedSingleUser(
            user,
            uint256(activePrincipalUsdc) * 1e12,
            uint256(activePrincipalUsdc) * 1e18,
            1e16,
            maxFloor,
            subsidyBalanceUsdc
        );
        _assertReservedUpperBoundsShortfall(user, subsidyBalanceUsdc);
    }

    /// @notice When accNetYieldPerShare drops below maxAccNetYieldSeen (management-fee drift / deferred
    ///         performance-fee crystallization), reservedSubsidyObligationUsdc still upper-bounds the live
    ///         shortfall of an unsettled user settled at the peak yield index (NEW-01).
    function check_reservedSubsidyObligation_covers_negative_yield_drawdown(uint64 prevOwedUsdc, uint64 yieldDropWad)
        public
    {
        vm.assume(prevOwedUsdc <= 100_000e6);
        vm.assume(yieldDropWad <= 2e17);
        address user = address(0xA11CE);
        uint256 principal18 = 100_000e18;
        uint256 shares = 100_000e24;

        _initFinalizedSingleUser(user, principal18, shares, maxFloor, maxFloor, 200_000e6);
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        YieldNetworkVaultMath.UserAccount storage u = $.users[user];

        $.maxAccNetYieldSeen = 0;
        $.accNetYieldPerShare = -int256(uint256(yieldDropWad));

        uint256 prevAct18 = 50_000e18;
        uint256 cumReq18 = prevAct18 + uint256(prevOwedUsdc) * 1e12;

        u.cumReq18 = cumReq18;
        u.cumActSigned18 = int256(prevAct18);
        u.yieldIndexPaid = 0;
        u.owedUsdcSnapshot = prevOwedUsdc;
        $.totalOwedShortfallUsdc = prevOwedUsdc;

        _assertReservedUpperBoundsShortfall(user, 200_000e6);
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_yieldNetworkLeavesSymbolic_nonVacuous() public {
        check_floorFactorAt_monotonic_and_bounded(1_750_000_000, 15 days, 75 days);
        check_floorFactorAt_tier_slope_ordering(1_750_000_000);
        check_settleUserAt_conservation_over_factors_and_yield(1e16, 2e16, 0, 1e16, 500e18, 0);
    }

    function test_witness_settleUserAt_balances_nonVacuous() public {
        check_settleUserAt_conservation_over_balances(100_000e18, 95_000e24, 500e18, 0);
    }

    function test_witness_reservedSubsidyObligation_nonVacuous() public {
        check_reservedSubsidyObligation_upper_bounds_over_factors(0, uint64(maxFloor), 5_000e6);
        check_reservedSubsidyObligation_upper_bounds_over_principal(100_000e6, 5_000e6);
    }

    function test_witness_reservedSubsidyObligation_negYield_nonVacuous() public {
        check_reservedSubsidyObligation_covers_negative_yield_drawdown(50_000e6, 1e17);
    }
}
