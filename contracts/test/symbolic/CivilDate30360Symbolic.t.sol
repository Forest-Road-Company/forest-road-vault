// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {CivilDate30360} from "../../src/libraries/CivilDate30360.sol";
import {AccrualSegments} from "../../src/libraries/AccrualSegments.sol";

/// @notice Real-bytecode Halmos symbolic proofs for CivilDate30360.
/// @dev Proves Howard Hinnant Gregorian bijection over 1970..2200 (all 84,371 days), NASD US 30/360
///      February 2-day excess bound from both directions, zero-nominal day-30->31 law, bilinear sub-day
///      us30360Seconds continuity/bounds, calendar-month EOM nextDate stepping, and planThirty360 binary search.
contract CivilDate30360Symbolic is Test {
    // 1970-01-01 (day 0) through 2200-12-31 (day 84,370).
    uint64 private constant MAX_DAY = 84_370;
    // Key Gregorian anchor days:
    uint64 private constant DAY_2023_02_28 = 19_416; // Non-leap Feb EOM
    uint64 private constant DAY_2024_01_31 = 19_753; // Leap year Jan 31 (rolls to Feb 29)
    uint64 private constant DAY_2024_02_29 = 19_782; // Leap Feb EOM (+1 excess on 1d step)
    uint64 private constant DAY_2025_01_30 = 20_118; // 31-day month day 30 (zero-nominal window to Jan 31)
    uint64 private constant DAY_2025_02_28 = 20_147; // Non-leap Feb EOM (+2 excess on 1d step)
    uint64 private constant DAY_2025_03_01 = 20_148; // First day after non-leap Feb 28
    uint64 private constant DAY_2026_02_28 = 20_512; // Non-leap Feb EOM
    uint64 private constant DAY_2027_02_28 = 20_877; // Non-leap Feb EOM
    uint64 private constant DAY_2028_02_29 = 21_243; // Leap Feb EOM

    /// @notice daysFromCivil(civilFromDays(z)) == z and valid calendar date bounds for all days 1970..2200.
    function check_civilDays_bijection_from_day(uint32 z) public pure {
        vm.assume(z <= MAX_DAY);
        (uint256 y, uint256 m, uint256 d) = CivilDate30360.civilFromDays(z);

        assert(y >= 1970 && y <= 2200);
        assert(m >= 1 && m <= 12);
        assert(d >= 1 && d <= CivilDate30360.daysInMonth(y, m));
        assert(CivilDate30360.daysFromCivil(y, m, d) == z);
    }

    /// @notice civilFromDays(daysFromCivil(y, m, d)) == (y, m, d) for every valid Gregorian triple in 1970..2200.
    function check_civilDays_bijection_from_ymd(uint16 y, uint8 m, uint8 d) public pure {
        vm.assume(y >= 1970 && y <= 2200);
        vm.assume(m >= 1 && m <= 12);
        uint256 dim = CivilDate30360.daysInMonth(y, m);
        vm.assume(d >= 1 && d <= dim);

        uint256 z = CivilDate30360.daysFromCivil(y, m, d);
        (uint256 y2, uint256 m2, uint256 d2) = CivilDate30360.civilFromDays(z);

        assert(y2 == y);
        assert(m2 == m);
        assert(d2 == d);
    }

    /// @notice Starting from non-leap Feb 27 (where +2 excess is attained on Feb 27 -> Mar 1: 4 nominal vs 2 actual days)
    ///         or leap Feb 29 (EOM rule: Feb 29 -> Mar 1 is 1 nominal day), us30360Days(start, start + span) <= span + 2
    ///         for every symbolic span in [0, 365].
    function check_us30360Days_feb_two_day_excess_forward(uint16 spanDays, bool leapEomStart) public pure {
        vm.assume(spanDays <= 365);
        // DAY_2025_02_28 - 1 = 2025-02-27 (d1=27, non-EOM -> Mar 1 gives 30 - 27 + 1 = 4 nominal days for 2 actual days)
        uint64 startDay = leapEomStart ? DAY_2024_02_29 : (DAY_2025_02_28 - 1);
        uint64 endDay = startDay + uint64(spanDays);

        uint256 nominal = CivilDate30360.us30360Days(startDay, endDay);

        assert(nominal <= uint256(spanDays) + 2);
        if (spanDays == 0) assert(nominal == 0);
        if (spanDays == 2 && !leapEomStart) assert(nominal == 4);
        if (spanDays == 1 && leapEomStart) assert(nominal == 1);
    }

    /// @notice Ending on March 1 (immediately after non-leap Feb 28), us30360Days(end - span, end) <= span + 2
    ///         for every symbolic span in [0, 365], and is zero at span == 0.
    function check_us30360Days_feb_two_day_excess_backward(uint16 spanDays) public pure {
        vm.assume(spanDays <= 365);
        uint64 endDay = DAY_2025_03_01;
        uint64 startDay = endDay - uint64(spanDays);

        uint256 nominal = CivilDate30360.us30360Days(startDay, endDay);

        assert(nominal <= uint256(spanDays) + 2);
        if (spanDays == 0) assert(nominal == 0);
    }

    /// @notice Starting from Jan 30 (31-day month), a 1-day step to Jan 31 yields exact 0 nominal days,
    ///         and every forward window [0, 365] obeys us30360Days <= span + 2.
    function check_us30360Days_jan30_zero_window_and_bound(uint16 spanDays) public pure {
        vm.assume(spanDays <= 365);
        uint64 startDay = DAY_2025_01_30;
        uint64 endDay = startDay + uint64(spanDays);

        uint256 nominal = CivilDate30360.us30360Days(startDay, endDay);

        assert(nominal <= uint256(spanDays) + 2);
        if (spanDays <= 1) {
            assert(nominal == 0);
        }
    }

    function _febEomDay(uint8 idx) private pure returns (uint64) {
        if (idx == 0) return DAY_2023_02_28;
        if (idx == 1) return DAY_2024_02_29;
        if (idx == 2) return DAY_2025_02_28;
        if (idx == 3) return DAY_2026_02_28;
        if (idx == 4) return DAY_2027_02_28;
        return DAY_2028_02_29;
    }

    /// @notice NASD US 30/360 both-ends-February EOM rule (`if (eom1 && eom2) d2 = 30`):
    ///         every multi-year Feb EOM -> Feb EOM pair across 2023..2028 (covering all 4 leap/non-leap
    ///         combinations: NL->L, NL->NL, L->NL, L->L) yields exact `360 * (endIdx - startIdx)` days.
    function check_us30360Days_bothEndsFeb_eom_rule(uint8 startIdx, uint8 endIdx) public pure {
        vm.assume(startIdx <= 4);
        vm.assume(endIdx > startIdx && endIdx <= 5);

        uint64 startDay = _febEomDay(startIdx);
        uint64 endDay = _febEomDay(endIdx);

        (uint256 y1, uint256 m1, uint256 d1) = CivilDate30360.civilFromDays(startDay);
        (uint256 y2, uint256 m2, uint256 d2) = CivilDate30360.civilFromDays(endDay);
        assert(CivilDate30360.isEndOfFeb(y1, m1, d1));
        assert(CivilDate30360.isEndOfFeb(y2, m2, d2));

        uint256 nominal = CivilDate30360.us30360Days(startDay, endDay);
        assert(nominal == 360 * uint256(endIdx - startIdx));
    }

    /// @notice Inside the unique Jan 30 -> Jan 31 zero-nominal window of a 31-day month,
    ///         isZeroNominalWindow is true and us30360Seconds returns exact 0 across all sub-day
    ///         offset combinations (including morning-to-evening pairs and the exact Jan 31 00:00:00 boundary).
    function check_us30360Seconds_jan30_zero_nominal(
        uint16 startRemLow,
        uint16 endRemLow,
        bool afternoonStart,
        bool afternoonEnd,
        bool endAtNextMidnight
    ) public pure {
        uint64 s = uint64(DAY_2025_01_30 * 86_400) + (afternoonStart ? 20_864 : 0) + uint64(startRemLow);
        uint64 e = endAtNextMidnight
            ? uint64((DAY_2025_01_30 + 1) * 86_400)
            : uint64(DAY_2025_01_30 * 86_400) + (afternoonEnd ? 20_864 : 0) + uint64(endRemLow);
        vm.assume(s < e);

        assert(CivilDate30360.isZeroNominalWindow(s, e));
        assert(CivilDate30360.us30360Seconds(s, e) == 0);
    }

    /// @notice Across the tightest +2 days February excess boundary (non-leap Feb 27 -> Mar 1),
    ///         us30360Seconds satisfies `nominal <= (end - start) + 2 days` for arbitrary symbolic sub-day
    ///         end offsets covering all 86,400 seconds of Mar 1, and hits exact 4 days at midnight-to-midnight.
    function check_us30360Seconds_subday_varying_end(uint16 endRemLow, bool noonStart, bool afternoonEnd) public pure {
        uint64 startRem = noonStart ? 43_200 : 0;
        uint64 endShift = afternoonEnd ? 20_864 : 0;
        uint64 s = uint64((DAY_2025_02_28 - 1) * 86_400) + startRem;
        uint64 e = uint64(DAY_2025_03_01 * 86_400) + endShift + uint64(endRemLow);

        uint64 nom = CivilDate30360.us30360Seconds(s, e);
        assert(uint256(nom) <= uint256(e - s) + 2 days);
        if (!noonStart && !afternoonEnd && endRemLow == 0) {
            assert(nom == 4 days);
        }
    }

    /// @notice Across non-leap Feb 27 -> Mar 1, us30360Seconds satisfies `nominal <= (end - start) + 2 days`
    ///         for arbitrary symbolic sub-day start offsets covering all 86,400 seconds of Feb 27.
    function check_us30360Seconds_subday_varying_start(uint16 startRemLow, bool afternoonStart, bool noonEnd)
        public
        pure
    {
        uint64 startShift = afternoonStart ? 20_864 : 0;
        uint64 endRem = noonEnd ? 43_200 : 0;
        uint64 s = uint64((DAY_2025_02_28 - 1) * 86_400) + startShift + uint64(startRemLow);
        uint64 e = uint64(DAY_2025_03_01 * 86_400) + endRem;

        uint64 nom = CivilDate30360.us30360Seconds(s, e);
        assert(uint256(nom) + uint256(s) <= uint256(e) + 2 days);
        if (!afternoonStart && !noonEnd && startRemLow == 0) {
            assert(nom == 4 days);
        }
    }

    /// @notice Monthly nextDate from Jan 31 strictly advances when nonzero, preserves UTC time-of-day across all
    ///         86,400 seconds, obeys maturity, and clamps anchor==31 to Feb 29 (leap) or Feb 28 (non-leap).
    function check_nextDate_monthly_eom_roll(
        uint16 prevRemLow,
        uint32 maturityOffset,
        uint8 anchor,
        bool leapYear,
        bool afternoonHalf
    ) public pure {
        vm.assume(maturityOffset <= 400 days);
        vm.assume(anchor <= 31);

        uint64 prevDay = leapYear ? DAY_2024_01_31 : (DAY_2025_01_30 + 1);
        uint64 remShift = afternoonHalf ? 20_864 : 0;
        uint64 prevRem = remShift + uint64(prevRemLow);
        uint64 prev = prevDay * 86_400 + prevRem;
        uint64 maturity = prev + uint64(maturityOffset);

        uint64 next = CivilDate30360.nextDate(prev, 30 days, maturity, anchor);
        if (next != 0) {
            assert(next > prev);
            assert(next <= maturity);
            assert(next % 86_400 == prevRem);
            if (anchor == 31) {
                uint64 expectedFebEom = leapYear ? DAY_2024_02_29 : DAY_2025_02_28;
                assert(next == expectedFebEom * 86_400 + prevRem);
            }
        }
        if (maturityOffset == 0) {
            assert(next == 0);
        }
    }

    /// @notice Standard 30/360 cadences (quarterly 90d, semi-annual 180d, annual 360d) with EOM anchor 31
    ///         and non-30d exact-second intervals (7d) strictly advance when nonzero, preserve UTC time-of-day
    ///         (for calendar-month cadences) and maturity ceiling, and preserve anchorDayOf(next) == 31 on EOM rolls.
    function check_nextDate_schedule_cadences_and_non_monthly(
        uint8 cadenceIdx,
        uint16 prevRemLow,
        uint32 maturityOffset,
        bool leapStart
    ) public pure {
        vm.assume(cadenceIdx <= 3);
        vm.assume(maturityOffset <= 400 days);

        uint64 prevDay = leapStart ? DAY_2024_01_31 : (DAY_2025_01_30 + 1);
        uint64 prevRem = uint64(prevRemLow);
        uint64 prev = prevDay * 86_400 + prevRem;
        uint64 maturity = prev + uint64(maturityOffset);

        uint64 interval;
        if (cadenceIdx == 0) interval = 90 days;
        else if (cadenceIdx == 1) interval = 180 days;
        else if (cadenceIdx == 2) interval = 360 days;
        else interval = 7 days;

        uint64 next = CivilDate30360.nextDate(prev, interval, maturity, 31);
        if (next != 0) {
            assert(next > prev);
            assert(next <= maturity);
            assert(next % 86_400 == prevRem);
            if (cadenceIdx <= 2) {
                assert(CivilDate30360.anchorDayOf(next) == 31);
            } else {
                assert(next == prev + 7 days);
            }
        }
        if (maturityOffset == 0) {
            assert(next == 0);
        }
    }

    /// @notice O(1) CivilDate30360.advanceDate for non-monthly intervals (`interval % 30 days != 0`:
    ///         1d, 7d, 14d, 45d, and 92d Renewables cadence) returns `due` when `at < due`, `0` when no
    ///         remaining step fits `<= maturity`, and otherwise the exact minimal multiple
    ///         `due + k * interval > at` across arbitrary symbolic step counts `k`.
    function check_advanceDate_nonMonthly_exact(
        uint8 cadenceSel,
        uint32 elapsed,
        uint32 maturityExtra,
        bool beforeDue,
        bool pastMaturity
    ) public pure {
        vm.assume(cadenceSel <= 4);
        uint64 interval;
        if (cadenceSel == 0) interval = 1 days;
        else if (cadenceSel == 1) interval = 7 days;
        else if (cadenceSel == 2) interval = 14 days;
        else if (cadenceSel == 3) interval = 45 days;
        else interval = 92 days;

        uint64 due = (DAY_2025_01_30 + 1) * 86_400 + 43_200;
        if (beforeDue) {
            vm.assume(elapsed <= 30 days);
            uint64 at = due - 1 - uint64(elapsed);
            uint64 maturity = due + uint64(maturityExtra);
            assert(CivilDate30360.advanceDate(due, interval, maturity, at, 31) == due);
        } else if (pastMaturity) {
            uint64 maturity = due + uint64(elapsed);
            uint64 at = maturity + uint64(maturityExtra);
            assert(CivilDate30360.advanceDate(due, interval, maturity, at, 31) == 0);
        } else {
            uint64 at = due + uint64(elapsed);
            uint256 steps = uint256(elapsed) / uint256(interval) + 1;
            uint64 expected = due + uint64(steps * uint256(interval));
            uint64 maturity = expected + uint64(maturityExtra);
            uint64 got = CivilDate30360.advanceDate(due, interval, maturity, at, 31);
            assert(got == expected);
            assert(got > at);
            assert(got - interval <= at);
            assert((got - due) % interval == 0);
        }
    }

    struct AdvanceCase {
        uint64 due;
        uint64 interval;
        uint64 farMaturity;
        uint64 prevStep;
        uint64 expected;
        uint64 at;
        bool exceedsMaturity;
    }

    function _nthNextDate(uint64 due, uint64 interval, uint64 farMaturity, uint8 n)
        private
        pure
        returns (uint64 prev, uint64 cur)
    {
        cur = due;
        if (n >= 1) {
            prev = cur;
            cur = CivilDate30360.nextDate(cur, interval, farMaturity, 31);
        }
        if (n >= 2) {
            prev = cur;
            cur = CivilDate30360.nextDate(cur, interval, farMaturity, 31);
        }
        if (n >= 3) {
            prev = cur;
            cur = CivilDate30360.nextDate(cur, interval, farMaturity, 31);
        }
        if (n >= 4) {
            prev = cur;
            cur = CivilDate30360.nextDate(cur, interval, farMaturity, 31);
        }
    }

    /// @notice O(1) CivilDate30360.advanceDate matches exact iterative nextDate stepping across
    ///         monthly (30d, leap/non-leap Jan 31 -> Feb 28/29 -> Mar 31 -> Apr 30 -> May 31) and
    ///         quarterly (90d EOM) schedules for steps k in [0..4], including all 86,400 UTC seconds
    ///         on period-start, mid-period, and period-end rollover days plus maturity cutoffs.
    function check_advanceDate_calendarMonth_eom_matches_nextDate(
        uint8 stepIdx,
        uint8 dayCase,
        uint16 secLow,
        uint8 flags
    ) public pure {
        vm.assume(stepIdx <= 4);
        vm.assume(dayCase <= 2);
        vm.assume(flags < 16);

        AdvanceCase memory c;
        c.due = (((flags / 2) % 2) != 0 ? DAY_2024_01_31 : (DAY_2025_01_30 + 1)) * 86_400 + 43_200;
        c.interval = ((flags / 4) % 2) != 0 ? 90 days : 30 days;
        c.farMaturity = c.due + 1_200 days;
        c.exceedsMaturity = ((flags / 8) % 2) != 0;
        (c.prevStep, c.expected) = _nthNextDate(c.due, c.interval, c.farMaturity, stepIdx);

        uint64 subSec = ((flags % 2) != 0 ? 20_864 : 0) + uint64(secLow);
        if (stepIdx == 0) {
            vm.assume(!c.exceedsMaturity);
            c.at = (c.due / 86_400 - (dayCase == 0 ? 1 : 0)) * 86_400 + subSec;
            vm.assume(c.at < c.due);
        } else {
            uint64 targetDay =
                dayCase == 0 ? c.prevStep / 86_400 : (dayCase == 1 ? c.prevStep / 86_400 + 15 : c.expected / 86_400);
            c.at = targetDay * 86_400 + subSec;
            vm.assume(c.at >= c.prevStep && c.at < c.expected);
        }

        uint64 maturity = c.exceedsMaturity ? (c.expected - 1) : c.farMaturity;
        uint64 got = CivilDate30360.advanceDate(c.due, c.interval, maturity, c.at, 31);
        assert(got == (c.exceedsMaturity ? 0 : c.expected));
    }

    /// @notice Uncapped planThirty360 over a real 31-day / 30-nominal-day month preserves exact segment bounds
    ///         and cumulative endpoint differences across all symbolic startOffset.
    function check_planThirty360_uncapped_real_month(uint32 startOffset) public pure {
        uint64 periodStart = 1_772_000_000;
        uint32 actualLen = 31 days;
        uint32 nominalLen = 30 days;
        vm.assume(startOffset <= actualLen);

        uint64 periodEnd = periodStart + actualLen;
        uint64 technicalStart = periodStart + startOffset;

        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: 1_000_000e18,
            yearSeconds: 360 days,
            scale: 1e12,
            cap: type(uint128).max,
            periodStart: periodStart,
            periodEnd: periodEnd,
            maturity: periodEnd,
            rateBps: 1_200
        });

        AccrualSegments.Segment memory seg = CivilDate30360.planThirty360(terms, nominalLen, actualLen, technicalStart);

        assert(seg.start == technicalStart);
        assert(seg.end >= seg.start);
        assert(seg.end <= periodEnd);
        assert(seg.end - seg.start <= AccrualSegments.MAX_SEGMENT_SECONDS);
        assert(seg.cumulativeEnd >= seg.cumulativeStart);
        assert(seg.amount == seg.cumulativeEnd - seg.cumulativeStart);
        assert(!seg.capReachable);
    }

    /// @notice Capped planThirty360 binary search terminates completely (`bounds: []`) and finds the exact minimal
    ///         timestamp `capHit` achieving `gridCap` (with `cumulative(capHit - 1) < gridCap`).
    /// @dev Uses an 8-second window (`log2(8) = 3` binary-search steps, 2^3 = 8 paths) so Halmos exhaustively
    ///      unrolls the full `while (low < high)` binary search with zero loop-bound truncation.
    function check_planThirty360_binary_search_capHit(uint64 capUsdc, uint8 startOffset) public pure {
        uint64 periodStart = 1_772_000_000;
        uint32 actualLen = 8;
        uint32 nominalLen = 8;
        vm.assume(startOffset <= actualLen);
        uint256 cap = uint256(capUsdc) * 1e12;

        uint64 periodEnd = periodStart + actualLen;
        uint64 technicalStart = periodStart + startOffset;

        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: 100_000_000e18,
            yearSeconds: 360 days,
            scale: 1e12,
            cap: cap,
            periodStart: periodStart,
            periodEnd: periodEnd,
            maturity: periodEnd,
            rateBps: 1_200
        });

        AccrualSegments.Segment memory seg = CivilDate30360.planThirty360(terms, nominalLen, actualLen, technicalStart);

        assert(seg.start == technicalStart);
        assert(seg.end >= seg.start);
        assert(seg.end <= periodEnd);
        assert(seg.cumulativeEnd >= seg.cumulativeStart);
        assert(seg.amount == seg.cumulativeEnd - seg.cumulativeStart);
        assert(seg.cumulativeEnd <= cap);
        if (seg.capReachable) {
            assert(CivilDate30360.cumulativeThirty360(terms, nominalLen, actualLen, seg.capHit) == cap);
            if (cap > 0) {
                assert(seg.capHit > periodStart);
                assert(CivilDate30360.cumulativeThirty360(terms, nominalLen, actualLen, seg.capHit - 1) < cap);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_civilDate30360Symbolic_nonVacuous() public pure {
        check_civilDays_bijection_from_day(uint32(DAY_2025_02_28));
        check_civilDays_bijection_from_ymd(2024, 2, 29);
        check_us30360Days_feb_two_day_excess_forward(2, false);
        check_us30360Days_feb_two_day_excess_forward(1, true);
        check_us30360Days_feb_two_day_excess_backward(30);
        check_us30360Days_jan30_zero_window_and_bound(1);
        check_us30360Days_jan30_zero_window_and_bound(35);
        check_us30360Days_bothEndsFeb_eom_rule(0, 1);
        check_us30360Days_bothEndsFeb_eom_rule(0, 2);
        check_us30360Days_bothEndsFeb_eom_rule(1, 2);
        check_us30360Days_bothEndsFeb_eom_rule(1, 5);
        check_us30360Seconds_jan30_zero_nominal(3600, 7200, false, false, false);
        check_us30360Seconds_jan30_zero_nominal(3600, 60_000, false, true, false);
        check_us30360Seconds_jan30_zero_nominal(3600, 0, false, false, true);
        check_us30360Seconds_subday_varying_end(0, false, false);
        check_us30360Seconds_subday_varying_end(7200, true, true);
        check_us30360Seconds_subday_varying_start(0, false, false);
        check_us30360Seconds_subday_varying_start(7200, true, true);
        check_nextDate_monthly_eom_roll(3600, 365 days, 31, true, false);
        check_nextDate_monthly_eom_roll(3600, 365 days, 31, false, true);
        check_nextDate_schedule_cadences_and_non_monthly(0, 3600, 365 days, true);
        check_nextDate_schedule_cadences_and_non_monthly(1, 3600, 365 days, false);
        check_nextDate_schedule_cadences_and_non_monthly(2, 3600, 400 days, true);
        check_nextDate_schedule_cadences_and_non_monthly(3, 3600, 365 days, false);
        check_advanceDate_nonMonthly_exact(1, 20 days, 30 days, false, false);
        check_advanceDate_nonMonthly_exact(4, 200 days, 30 days, false, false);
        check_advanceDate_nonMonthly_exact(1, 2 days, 30 days, true, false);
        check_advanceDate_nonMonthly_exact(1, 20 days, 1 days, false, true);
        check_advanceDate_calendarMonth_eom_matches_nextDate(0, 0, 1000, 0);
        check_advanceDate_calendarMonth_eom_matches_nextDate(1, 0, 50_000, 2);
        check_advanceDate_calendarMonth_eom_matches_nextDate(2, 2, 10_000, 2);
        check_advanceDate_calendarMonth_eom_matches_nextDate(3, 1, 1000, 5);
        check_advanceDate_calendarMonth_eom_matches_nextDate(2, 1, 1000, 8);
        check_planThirty360_uncapped_real_month(5 days);
        check_planThirty360_binary_search_capHit(1e6, 2);
        check_planThirty360_binary_search_capHit(100e6, 2);
    }
}
