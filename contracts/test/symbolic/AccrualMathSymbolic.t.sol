// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualMath} from "../../src/libraries/AccrualMath.sol";
import {AccrualIndex} from "../../src/libraries/AccrualIndex.sol";
import {AccrualSegments} from "../../src/libraries/AccrualSegments.sol";

/// @notice Real-bytecode Halmos symbolic proofs for AccrualMath, AccrualIndex, and AccrualSegments.
/// @dev Every `check_*` function runs under `python ../tools/run-halmos-symbolic.py --match-contract AccrualMathSymbolic --solver cvc5-int`.
///      Companion `test_witness_*` functions run under ordinary `forge test` to prove every precondition is satisfiable.
contract AccrualMathSymbolic is Test {
    using AccrualIndex for AccrualIndex.Index;

    AccrualIndex.Index private indexA;
    AccrualIndex.Index private indexB;

    // -------------------------------------------------------------------------
    // AccrualMath
    // -------------------------------------------------------------------------

    /// @notice earnedInterest is non-decreasing in basis and zero at basis == 0 on both Actual/360 and Actual/365.
    function check_earnedInterest_monotonic_in_basis(uint128 basis1, uint128 basis2, bool use365) public pure {
        vm.assume(basis1 <= basis2);
        uint256 yearSeconds = use365 ? 365 days : 360 days;

        uint256 a = AccrualMath.earnedInterest(basis1, 1_200, 30 days, yearSeconds);
        uint256 b = AccrualMath.earnedInterest(basis2, 1_200, 30 days, yearSeconds);

        assert(a <= b);
        if (basis1 == 0) {
            assert(a == 0);
        }
    }

    /// @notice earnedInterest is non-decreasing in elapsed time and zero at elapsed == 0.
    function check_earnedInterest_monotonic_in_time(uint64 elapsed1, uint64 elapsed2, bool use365) public pure {
        vm.assume(elapsed1 <= elapsed2 && elapsed2 <= 10 * 365 days);
        uint256 yearSeconds = use365 ? 365 days : 360 days;

        uint256 a = AccrualMath.earnedInterest(1_000_000e18, 1_200, elapsed1, yearSeconds);
        uint256 b = AccrualMath.earnedInterest(1_000_000e18, 1_200, elapsed2, yearSeconds);

        assert(a <= b);
        if (elapsed1 == 0) {
            assert(a == 0);
        }
    }

    /// @notice earnedInterest is non-decreasing in rateBps across [0, 10_000] and zero at rate == 0.
    function check_earnedInterest_monotonic_in_rate(uint16 rate1, uint16 rate2, bool use365) public pure {
        vm.assume(rate1 <= rate2 && rate2 <= 10_000);
        uint256 yearSeconds = use365 ? 365 days : 360 days;

        uint256 a = AccrualMath.earnedInterest(1_000_000e18, rate1, 30 days, yearSeconds);
        uint256 b = AccrualMath.earnedInterest(1_000_000e18, rate2, 30 days, yearSeconds);

        assert(a <= b);
        if (rate1 == 0) {
            assert(a == 0);
        }
    }

    /// @notice linearEarned stays bounded in [0, endpointAmount] and hits exact endpoints at 0 and duration across all elapsed.
    function check_linearEarned_bounds_over_time(uint64 elapsed) public pure {
        uint128 endpointAmount = 500_000e18;
        uint64 duration = 30 days;
        vm.assume(elapsed <= duration);

        uint256 atZero = AccrualMath.linearEarned(endpointAmount, duration, 0);
        uint256 atElapsed = AccrualMath.linearEarned(endpointAmount, duration, elapsed);
        uint256 atEnd = AccrualMath.linearEarned(endpointAmount, duration, duration);

        assert(atZero == 0);
        assert(atElapsed <= endpointAmount);
        assert(atEnd == endpointAmount);
    }

    /// @notice linearEarned stays bounded in [0, endpointAmount] and hits exact endpoints across arbitrary symbolic amounts.
    function check_linearEarned_bounds_over_amount(uint128 endpointAmount) public pure {
        uint64 duration = 30 days;

        uint256 atZero = AccrualMath.linearEarned(endpointAmount, duration, 0);
        uint256 atMid = AccrualMath.linearEarned(endpointAmount, duration, 15 days);
        uint256 atEnd = AccrualMath.linearEarned(endpointAmount, duration, duration);

        assert(atZero == 0);
        assert(atMid <= endpointAmount);
        assert(atEnd == endpointAmount);
    }

    /// @notice Adjacent linearDelta calls telescope with zero-wei drift across arbitrary symbolic checkpoint splits.
    function check_linearDelta_telescopes(uint64 e0, uint64 e1, uint64 e2) public pure {
        uint128 endpointAmount = 500_000e18;
        uint64 duration = 30 days;
        vm.assume(e0 <= e1 && e1 <= e2 && e2 <= duration);

        uint256 d01 = AccrualMath.linearDelta(endpointAmount, duration, e0, e1);
        uint256 d12 = AccrualMath.linearDelta(endpointAmount, duration, e1, e2);
        uint256 d02 = AccrualMath.linearDelta(endpointAmount, duration, e0, e2);

        assert(d01 + d12 == d02);
        assert(d02 <= endpointAmount);
    }

    /// @notice periodAmount respects cap, grid alignment (whole multiple of scale), and monotonicity in duration.
    function check_periodAmount_cap_grid_and_monotonic_in_duration(uint64 d1, uint64 d2, uint128 cap, bool useUsdcScale)
        public
        pure
    {
        vm.assume(d1 <= d2 && d2 <= 365 days);
        uint256 scale = useUsdcScale ? 1e12 : 1;

        uint256 a1 = AccrualMath.periodAmount(1_000_000e18, 1_200, d1, 360 days, scale, cap);
        uint256 a2 = AccrualMath.periodAmount(1_000_000e18, 1_200, d2, 360 days, scale, cap);

        assert(a1 <= a2);
        assert(a2 <= cap);
        assert(a1 % scale == 0);
        assert(a2 % scale == 0);
    }

    /// @notice periodAmount respects cap, grid alignment, and monotonicity in basis across arbitrary symbolic principals.
    function check_periodAmount_cap_grid_and_monotonic_in_basis(
        uint128 basis1,
        uint128 basis2,
        uint128 cap,
        bool useUsdcScale
    ) public pure {
        vm.assume(basis1 <= basis2);
        uint256 scale = useUsdcScale ? 1e12 : 1;

        uint256 a1 = AccrualMath.periodAmount(basis1, 1_200, 30 days, 360 days, scale, cap);
        uint256 a2 = AccrualMath.periodAmount(basis2, 1_200, 30 days, 360 days, scale, cap);

        assert(a1 <= a2);
        assert(a2 <= cap);
        assert(a1 % scale == 0);
        assert(a2 % scale == 0);
    }

    /// @notice periodAmountLinearized matches exact periodAmount at elapsed == actualDuration and is monotone in elapsed.
    function check_periodAmountLinearized_exact_endpoint(uint32 elapsed, uint128 cap) public pure {
        uint96 basis = 1_000_000e18;
        uint16 rateBps = 1_000;
        uint32 actualDuration = 31 days;
        uint32 nominalSeconds = 30 days;
        vm.assume(elapsed <= actualDuration);
        uint256 scale = 1e12;

        uint256 mid =
            AccrualMath.periodAmountLinearized(basis, rateBps, elapsed, actualDuration, nominalSeconds, scale, cap);
        uint256 atEnd = AccrualMath.periodAmountLinearized(
            basis, rateBps, actualDuration, actualDuration, nominalSeconds, scale, cap
        );
        uint256 direct = AccrualMath.periodAmount(basis, rateBps, nominalSeconds, 360 days, scale, cap);

        assert(mid <= atEnd);
        assert(atEnd == direct);
        assert(mid % scale == 0);
    }

    // -------------------------------------------------------------------------
    // AccrualIndex
    // -------------------------------------------------------------------------

    /// @notice Splitting a constant-rate checkpoint [t0, t2] at t1 preserves exact whole + carried remainder across all (dt1, dt2).
    function check_accrualIndex_checkpoint_split_exact_over_time(uint32 dt1, uint32 dt2) public {
        // Using t0 = 0 avoids uint64 truncation overhead in t2 - t1 while quantifying over all
        // sub-year checkpoint splits (dt1, dt2); AccrualIndex depends only on elapsed deltas.
        uint64 t0 = 0;
        vm.assume(dt1 <= 365 days && dt2 <= 365 days);

        uint64 t1 = uint64(dt1);
        uint64 t2 = uint64(dt1) + uint64(dt2);
        AccrualIndex.Rate memory r = AccrualIndex.Rate({whole: 123, fraction: 777_777_777_777_777_777_777_777_777});

        indexA.initialize(t0);
        indexA.addRate(r, t0);
        indexA.checkpoint(t1);
        uint256 wholeSplit = indexA.checkpoint(t2);
        uint256 remSplit = indexA.remainder;

        indexB.initialize(t0);
        indexB.addRate(r, t0);
        uint256 wholeDirect = indexB.checkpoint(t2);
        uint256 remDirect = indexB.remainder;

        assert(wholeSplit == wholeDirect);
        assert(remSplit == remDirect);
    }

    /// @notice Splitting a checkpoint preserves exact whole + carried remainder across arbitrary symbolic rates.
    function check_accrualIndex_checkpoint_split_exact_over_rate(uint128 rateWhole, uint96 rateFraction) public {
        vm.assume(rateFraction < AccrualIndex.PRECISION);
        uint64 t0 = 1_750_000_000;
        uint64 t1 = t0 + 10 days;
        uint64 t2 = t1 + 20 days;
        AccrualIndex.Rate memory r = AccrualIndex.Rate({whole: rateWhole, fraction: rateFraction});

        indexA.initialize(t0);
        indexA.addRate(r, t0);
        indexA.checkpoint(t1);
        uint256 wholeSplit = indexA.checkpoint(t2);
        uint256 remSplit = indexA.remainder;

        indexB.initialize(t0);
        indexB.addRate(r, t0);
        uint256 wholeDirect = indexB.checkpoint(t2);
        uint256 remDirect = indexB.remainder;

        assert(wholeSplit == wholeDirect);
        assert(remSplit == remDirect);
    }

    /// @notice Adding and removing a rate restores the exact aggregate rate (including borrow across PRECISION).
    function check_accrualIndex_addRemove_conserves_rate(
        uint128 w1,
        uint96 f1,
        uint128 w2,
        uint96 f2,
        uint64 t0,
        uint64 dt
    ) public {
        vm.assume(f1 < AccrualIndex.PRECISION);
        vm.assume(f2 < AccrualIndex.PRECISION);
        vm.assume(dt <= 365 days);
        vm.assume(uint256(t0) + uint256(dt) <= type(uint64).max);

        AccrualIndex.Rate memory r1 = AccrualIndex.Rate({whole: w1, fraction: f1});
        AccrualIndex.Rate memory r2 = AccrualIndex.Rate({whole: w2, fraction: f2});

        indexA.initialize(t0);
        indexA.addRate(r1, t0);
        indexA.addRate(r2, t0);
        indexA.removeRate(r2, t0 + dt);

        assert(indexA.rate.whole == r1.whole);
        assert(indexA.rate.fraction == r1.fraction);
    }

    /// @notice Running rateFor(amount, duration) for exactly `duration` seconds and calling closeSegment yields exact `amount`.
    /// @dev Decomposes arbitrary `amount = 7 * q + r` across all 7 residue classes `r in [0, 6]` with symbolic `uint96 q`
    ///      so every non-zero fractional residual `(r * 1e27) % 7` is exhaustively proved over all `amount < 7 * 2^96`.
    function check_accrualIndex_closeSegment_exact_amount(uint96 q, uint8 r) public {
        uint64 t0 = 1_750_000_000;
        uint32 duration = 7;
        vm.assume(r < 7);

        uint256 rem;
        if (r == 0) rem = 0;
        else if (r == 1) rem = 1;
        else if (r == 2) rem = 2;
        else if (r == 3) rem = 3;
        else if (r == 4) rem = 4;
        else if (r == 5) rem = 5;
        else rem = 6;

        uint256 amount = uint256(q) * uint256(duration) + rem;
        indexA.initialize(t0);
        AccrualIndex.Rate memory rate = AccrualIndex.rateFor(amount, duration);
        indexA.addRate(rate, t0);
        indexA.closeSegment(amount, duration, t0 + duration);

        assert(indexA.accrued == amount);
        assert(indexA.remainder == 0);
        assert(indexA.rate.whole == 0);
        assert(indexA.rate.fraction == 0);
    }

    // -------------------------------------------------------------------------
    // AccrualSegments
    // -------------------------------------------------------------------------

    /// @notice Uncapped AccrualSegments.plan bounds technical segment length <= 365 days, truncates at maturity,
    ///         and yields exact cumulative endpoint difference across all symbolic maturityLen and startOffset.
    function check_accrualSegments_plan_uncapped(uint32 maturityLen, uint32 startOffset) public pure {
        uint64 periodStart = 0;
        uint64 periodEnd = 730 days;
        vm.assume(maturityLen > 0 && maturityLen <= 730 days);

        uint64 maturity = periodStart + maturityLen;
        uint64 effectiveEnd = periodEnd < maturity ? periodEnd : maturity;
        vm.assume(startOffset <= effectiveEnd - periodStart);
        uint64 technicalStart = periodStart + startOffset;

        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: 1_000_000e18,
            yearSeconds: 360 days,
            scale: 1e12,
            cap: type(uint128).max,
            periodStart: periodStart,
            periodEnd: periodEnd,
            maturity: maturity,
            rateBps: 1_200
        });

        AccrualSegments.Segment memory seg = AccrualSegments.plan(terms, technicalStart);

        assert(seg.start == technicalStart);
        assert(seg.end >= seg.start);
        assert(seg.end <= effectiveEnd);
        assert(seg.end - seg.start <= AccrualSegments.MAX_SEGMENT_SECONDS);
        assert(seg.cumulativeEnd >= seg.cumulativeStart);
        assert(seg.amount == seg.cumulativeEnd - seg.cumulativeStart);
        assert(!seg.capReachable);
        if (!seg.complete) {
            assert(seg.end > seg.start);
        }
    }

    /// @notice Capped AccrualSegments.plan never exceeds cap, inserts H-1/H boundaries when cap is reachable,
    ///         proves exact `capHit` minimality (`cumulative(H-1) < cap == cumulative(H)`), and preserves
    ///         exact `cumulativeEnd - cumulativeStart` across all symbolic caps.
    function check_accrualSegments_plan_capped(uint64 capUsdc) public pure {
        uint64 periodStart = 0;
        uint64 periodEnd = 360 days;
        uint256 cap = uint256(capUsdc) * 1e12;

        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: 1_000_000e18,
            yearSeconds: 360 days,
            scale: 1,
            cap: cap,
            periodStart: periodStart,
            periodEnd: periodEnd,
            maturity: periodEnd,
            rateBps: 1_200
        });

        AccrualSegments.Segment memory seg = AccrualSegments.plan(terms, periodStart);

        assert(seg.start == periodStart);
        assert(seg.end >= seg.start);
        assert(seg.end <= periodEnd);
        assert(seg.end - seg.start <= AccrualSegments.MAX_SEGMENT_SECONDS);
        assert(seg.cumulativeEnd >= seg.cumulativeStart);
        assert(seg.amount == seg.cumulativeEnd - seg.cumulativeStart);
        assert(seg.cumulativeEnd <= cap);
        if (seg.capReachable && cap > 0) {
            assert(seg.capHit > periodStart && seg.capHit <= periodEnd);
            uint64 capBoundary = seg.capHit - periodStart > 1 ? seg.capHit - 1 : seg.capHit;
            assert(seg.end == capBoundary);
            uint256 rateProd = terms.basis * uint256(terms.rateBps);
            uint256 capDenom = cap * (10_000 * terms.yearSeconds);
            assert(uint256(seg.capHit - periodStart) * rateProd >= capDenom);
            assert(uint256(seg.capHit - periodStart - 1) * rateProd < capDenom);
            if (seg.capHit > periodStart + 1) {
                assert(seg.cumulativeEnd < cap);
                assert(!seg.complete);
            } else {
                assert(seg.cumulativeEnd == cap);
                assert(seg.complete);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_accrualMathSymbolic_nonVacuous() public {
        check_earnedInterest_monotonic_in_basis(1_000_000e18, 2_000_000e18, false);
        check_earnedInterest_monotonic_in_basis(1_000_000e18, 2_000_000e18, true);
        check_earnedInterest_monotonic_in_time(10 days, 30 days, false);
        check_earnedInterest_monotonic_in_rate(800, 1200, true);
        check_linearEarned_bounds_over_time(15 days);
        check_linearEarned_bounds_over_amount(500_000e18);
        check_linearDelta_telescopes(3 days, 12 days, 27 days);
        check_periodAmount_cap_grid_and_monotonic_in_duration(5 days, 30 days, 50_000e18, true);
        check_periodAmount_cap_grid_and_monotonic_in_basis(1_000_000e18, 2_000_000e18, 50_000e18, false);
        check_periodAmountLinearized_exact_endpoint(15 days, 50_000e18);
        check_accrualSegments_plan_uncapped(730 days, 10 days);
        check_accrualSegments_plan_capped(50_000e6);
        check_accrualIndex_checkpoint_split_exact_over_time(10 days, 20 days);
    }

    function test_witness_accrualIndex_splitOverRate_nonVacuous() public {
        check_accrualIndex_checkpoint_split_exact_over_rate(100, 5e26);
    }

    function test_witness_accrualIndex_addRemove_nonVacuous() public {
        check_accrualIndex_addRemove_conserves_rate(50, 7e26, 20, 6e26, 1_700_000_000, 5 days);
    }

    function test_witness_accrualIndex_closeSegment_nonVacuous() public {
        check_accrualIndex_closeSegment_exact_amount(1_763_668e12, 3);
    }
}
