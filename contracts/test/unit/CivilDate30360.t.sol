// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualMath} from "../../src/libraries/AccrualMath.sol";
import {AccrualSegments} from "../../src/libraries/AccrualSegments.sol";
import {CivilDate30360} from "../../src/libraries/CivilDate30360.sol";

contract CivilDate30360Harness {
    function civilFromDays(uint256 z) external pure returns (uint256 y, uint256 m, uint256 d) {
        return CivilDate30360.civilFromDays(z);
    }

    function daysFromCivil(uint256 y, uint256 m, uint256 d) external pure returns (uint256) {
        return CivilDate30360.daysFromCivil(y, m, d);
    }

    function isLeapYear(uint256 y) external pure returns (bool) {
        return CivilDate30360.isLeapYear(y);
    }

    function daysInMonth(uint256 y, uint256 m) external pure returns (uint256) {
        return CivilDate30360.daysInMonth(y, m);
    }

    function isEndOfFeb(uint256 y, uint256 m, uint256 d) external pure returns (bool) {
        return CivilDate30360.isEndOfFeb(y, m, d);
    }

    function isZeroNominalWindow(uint64 start, uint64 end) external pure returns (bool) {
        return CivilDate30360.isZeroNominalWindow(start, end);
    }

    function anchorDayOf(uint64 ts) external pure returns (uint8) {
        return CivilDate30360.anchorDayOf(ts);
    }

    function nextDate(uint64 previous, uint64 interval, uint64 maturity, uint8 anchor) external pure returns (uint64) {
        return CivilDate30360.nextDate(previous, interval, maturity, anchor);
    }

    function advanceDate(uint64 due, uint64 interval, uint64 maturity, uint64 at, uint8 anchor)
        external
        pure
        returns (uint64)
    {
        return CivilDate30360.advanceDate(due, interval, maturity, at, anchor);
    }

    function us30360Days(uint64 startDay, uint64 endDay) external pure returns (uint256) {
        return CivilDate30360.us30360Days(startDay, endDay);
    }

    function us30360Seconds(uint64 start, uint64 end) external pure returns (uint64) {
        return CivilDate30360.us30360Seconds(start, end);
    }

    function cumulativeThirty360(
        AccrualSegments.Terms memory terms,
        uint64 nominalSeconds,
        uint64 actualSeconds,
        uint64 at
    ) external pure returns (uint256) {
        return CivilDate30360.cumulativeThirty360(terms, nominalSeconds, actualSeconds, at);
    }

    function planThirty360(
        AccrualSegments.Terms memory terms,
        uint64 nominalSeconds,
        uint64 actualSeconds,
        uint64 technicalStart
    ) external pure returns (AccrualSegments.Segment memory) {
        return CivilDate30360.planThirty360(terms, nominalSeconds, actualSeconds, technicalStart);
    }
}

/// @notice Exhaustive unit and property tests for Gregorian civil conversion, US 30/360 (NASD / 30U/360)
///         day counts, calendar-month EOM schedule stepping, and Period-Exact Linearized 30/360 planning.
contract CivilDate30360Test is Test {
    uint256 private constant DAY = 86_400;
    CivilDate30360Harness private h;

    function setUp() public {
        h = new CivilDate30360Harness();
    }

    /// @dev Independent inverse Gregorian formula (Howard Hinnant days_from_civil) to cross-check civilFromDays.
    function _daysFromCivil(uint256 y, uint256 m, uint256 d) private pure returns (uint64) {
        uint256 yr = m <= 2 ? y - 1 : y;
        uint256 era = yr / 400;
        uint256 yoe = yr - era * 400;
        uint256 mp = m > 2 ? m - 3 : m + 9;
        uint256 doy = (153 * mp + 2) / 5 + d - 1;
        uint256 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        return uint64(era * 146_097 + doe - 719_468);
    }

    function _ts(uint256 y, uint256 m, uint256 d) private pure returns (uint64) {
        return uint64(uint256(_daysFromCivil(y, m, d)) * DAY);
    }

    function test_civilFromDaysMatchesKnownGregorianVectors() public view {
        (uint256 y, uint256 m, uint256 d) = h.civilFromDays(0);
        assertEq(y, 1970);
        assertEq(m, 1);
        assertEq(d, 1);
        assertEq(h.daysFromCivil(1970, 1, 1), 0);

        // 2000-02-29 (century leap year)
        (y, m, d) = h.civilFromDays(_daysFromCivil(2000, 2, 29));
        assertEq(y, 2000);
        assertEq(m, 2);
        assertEq(d, 29);
        assertTrue(h.isLeapYear(2000));
        assertTrue(h.isEndOfFeb(2000, 2, 29));
        assertEq(h.daysInMonth(2000, 2), 29);

        // 2026-11-30
        (y, m, d) = h.civilFromDays(_daysFromCivil(2026, 11, 30));
        assertEq(y, 2026);
        assertEq(m, 11);
        assertEq(d, 30);

        // 2027-02-28 (non-leap) -> 2027-03-01
        uint64 feb28_2027 = _daysFromCivil(2027, 2, 28);
        (y, m, d) = h.civilFromDays(feb28_2027);
        assertEq(y, 2027);
        assertEq(m, 2);
        assertEq(d, 28);
        assertFalse(h.isLeapYear(2027));
        assertTrue(h.isEndOfFeb(2027, 2, 28));
        assertEq(h.daysInMonth(2027, 2), 28);
        (y, m, d) = h.civilFromDays(feb28_2027 + 1);
        assertEq(y, 2027);
        assertEq(m, 3);
        assertEq(d, 1);

        // 2028-02-28 -> 2028-02-29 (leap) -> 2028-03-01
        uint64 feb28_2028 = _daysFromCivil(2028, 2, 28);
        assertTrue(h.isLeapYear(2028));
        assertFalse(h.isEndOfFeb(2028, 2, 28));
        assertTrue(h.isEndOfFeb(2028, 2, 29));
        (y, m, d) = h.civilFromDays(feb28_2028 + 1);
        assertEq(y, 2028);
        assertEq(m, 2);
        assertEq(d, 29);
        (y, m, d) = h.civilFromDays(feb28_2028 + 2);
        assertEq(y, 2028);
        assertEq(m, 3);
        assertEq(d, 1);

        // 2100-02-28 (century non-leap) -> 2100-03-01
        assertFalse(h.isLeapYear(2100));
        assertTrue(h.isEndOfFeb(2100, 2, 28));
        uint64 feb28_2100 = _daysFromCivil(2100, 2, 28);
        (y, m, d) = h.civilFromDays(feb28_2100 + 1);
        assertEq(y, 2100);
        assertEq(m, 3);
        assertEq(d, 1);
    }

    function test_us30360MatchesStandardUsPrivateCreditVectors() public view {
        // Quarterly month-ends across 2026-2028 (90/91/92/92 actual days -> all exact 90 US 30/360 days)
        assertEq(h.us30360Days(_daysFromCivil(2026, 12, 31), _daysFromCivil(2027, 3, 31)), 90);
        assertEq(h.us30360Days(_daysFromCivil(2027, 3, 31), _daysFromCivil(2027, 6, 30)), 90);
        assertEq(h.us30360Days(_daysFromCivil(2027, 6, 30), _daysFromCivil(2027, 9, 30)), 90);
        assertEq(h.us30360Days(_daysFromCivil(2027, 9, 30), _daysFromCivil(2027, 12, 31)), 90);
        assertEq(h.us30360Days(_daysFromCivil(2027, 12, 31), _daysFromCivil(2028, 3, 31)), 90);

        // Mid-month quarters
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 15), _daysFromCivil(2027, 4, 15)), 90);
        assertEq(h.us30360Days(_daysFromCivil(2027, 4, 15), _daysFromCivil(2027, 7, 15)), 90);

        // NASD / Excel DAYS360(..., FALSE) February EOM rules (non-leap and leap year)
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 31), _daysFromCivil(2027, 2, 28)), 28);
        assertEq(h.us30360Days(_daysFromCivil(2027, 2, 28), _daysFromCivil(2027, 3, 31)), 30);
        assertEq(h.us30360Days(_daysFromCivil(2027, 2, 28), _daysFromCivil(2027, 3, 1)), 1);
        assertEq(h.us30360Days(_daysFromCivil(2027, 2, 28), _daysFromCivil(2028, 2, 29)), 360);
        assertEq(h.us30360Days(_daysFromCivil(2028, 2, 29), _daysFromCivil(2028, 3, 31)), 30);
        assertEq(h.us30360Days(_daysFromCivil(2028, 2, 29), _daysFromCivil(2028, 5, 31)), 90);
        // Leap-year Feb 28 is NOT EOM, so d1 stays 28 and d2=31 is not clamped -> 30 + (31 - 28) = 33 days!
        assertEq(h.us30360Days(_daysFromCivil(2028, 2, 28), _daysFromCivil(2028, 3, 31)), 33);
        assertEq(h.us30360Days(_daysFromCivil(2028, 2, 28), _daysFromCivil(2028, 2, 29)), 1);

        // Max +2 day February excess (28 actual days -> 30 nominal days)
        assertEq(h.us30360Days(_daysFromCivil(2027, 2, 1), _daysFromCivil(2027, 3, 1)), 30);
        assertEq(h.us30360Days(_daysFromCivil(2027, 2, 27), _daysFromCivil(2027, 3, 1)), 4);

        // 30 -> 31 edge cases (d1 == 30 clamps d2 == 31 to 30; d1 < 30 leaves d2 == 31 intact)
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 30), _daysFromCivil(2027, 1, 31)), 0);
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 15), _daysFromCivil(2027, 1, 31)), 16);
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 30), _daysFromCivil(2027, 2, 1)), 1);
        assertEq(h.us30360Days(_daysFromCivil(2027, 1, 31), _daysFromCivil(2027, 2, 1)), 1);
    }

    function test_calendarMonthEomSteppingAndO1Advance() public view {
        uint64 dec31_2026 = _ts(2026, 12, 31);
        uint64 mar31_2027 = _ts(2027, 3, 31);
        uint64 jun30_2027 = _ts(2027, 6, 30);
        uint64 sep30_2027 = _ts(2027, 9, 30);
        uint64 dec31_2027 = _ts(2027, 12, 31);
        uint8 anchor = h.anchorDayOf(mar31_2027);
        assertEq(anchor, 31);

        assertEq(h.nextDate(dec31_2026, 90 days, dec31_2027, anchor), mar31_2027);
        assertEq(h.nextDate(mar31_2027, 90 days, dec31_2027, anchor), jun30_2027);
        assertEq(h.nextDate(jun30_2027, 90 days, dec31_2027, anchor), sep30_2027);
        assertEq(h.nextDate(sep30_2027, 90 days, dec31_2027, anchor), dec31_2027);
        assertEq(h.nextDate(dec31_2027, 90 days, dec31_2027, anchor), 0);

        // Monthly EOM roll across non-leap Feb 28 (2027) and leap Feb 29 (2028) preserving time-of-day
        uint64 tod = 15 hours + 30 minutes;
        uint64 jan31 = _ts(2027, 1, 31) + tod;
        uint64 mat = _ts(2028, 4, 30) + tod;
        uint8 eomAnchor = h.anchorDayOf(jan31);
        assertEq(eomAnchor, 31);
        uint64 feb28 = h.nextDate(jan31, 30 days, mat, eomAnchor);
        assertEq(feb28, _ts(2027, 2, 28) + tod);
        uint64 mar31 = h.nextDate(feb28, 30 days, mat, eomAnchor);
        assertEq(mar31, _ts(2027, 3, 31) + tod);
        uint64 apr30 = h.nextDate(mar31, 30 days, mat, eomAnchor);
        assertEq(apr30, _ts(2027, 4, 30) + tod);

        // O(1) advanceDate matches iterative nextDate across Feb 2028 leap year
        uint64 leapTarget = _ts(2028, 2, 15) + tod;
        assertEq(h.advanceDate(jan31, 30 days, mat, leapTarget, eomAnchor), _ts(2028, 2, 29) + tod);
        assertEq(h.advanceDate(jan31, 30 days, mat, _ts(2028, 2, 29) + tod, eomAnchor), _ts(2028, 3, 31) + tod);
        assertEq(h.advanceDate(jan31, 30 days, mat, mat, eomAnchor), 0);

        // Non-multiple of 30 days steps by exact seconds
        uint64 fixedNext = h.nextDate(jan31, 14 days, mat, 31);
        assertEq(fixedNext, jan31 + 14 days);

        // Edge guards: previous >= maturity and due > maturity return 0; k == 0 with larger anchor still steps 1 month
        assertEq(h.nextDate(mat, 30 days, mat, 31), 0);
        assertEq(h.nextDate(mat + 1 days, 14 days, mat, 31), 0);
        assertEq(h.advanceDate(mat + 1 days, 30 days, mat, mat + 10 days, 31), 0);
        assertEq(h.advanceDate(0, 30 days, mat, mat, 31), 0);
        assertEq(h.advanceDate(_ts(2025, 1, 15), 30 days, _ts(2025, 12, 31), _ts(2025, 1, 20), 25), _ts(2025, 2, 25));
    }

    function test_nextDateAndAdvanceDateRevertOnZeroInterval() public {
        uint64 jan15 = _ts(2025, 1, 15);
        uint64 dec31 = _ts(2025, 12, 31);
        vm.expectRevert(CivilDate30360.CivilDate30360_ZeroInterval.selector);
        h.nextDate(jan15, 0, dec31, 15);
        vm.expectRevert(CivilDate30360.CivilDate30360_ZeroInterval.selector);
        h.advanceDate(jan15, 0, dec31, jan15 + 1 days, 15);
    }

    function test_us30360SecondsHandlesSubDayAndReversals() public {
        // Continuous bilinear sub-day behavior:
        // 2026-11-30 18:11 UTC -> 2026-12-31 00:00 UTC: both (Nov 30, Dec 31)=30 and (Dec 1, Dec 31)=30 => 30 days.
        uint64 nov30_1811 = _ts(2026, 11, 30) + 18 hours + 11 minutes;
        uint64 dec31_0000 = _ts(2026, 12, 31);
        assertEq(h.us30360Seconds(nov30_1811, dec31_0000), 30 days);

        // 2026-11-15 12:00 -> 2026-12-15 12:00: exact 30 days
        uint64 nov15_1200 = _ts(2026, 11, 15) + 12 hours;
        uint64 dec15_1200 = _ts(2026, 12, 15) + 12 hours;
        assertEq(h.us30360Seconds(nov15_1200, dec15_1200), 30 days);

        // Same UTC day scales by us30360Days(day, day + 1)
        uint64 jan31_0600 = _ts(2027, 1, 31) + 6 hours;
        uint64 jan31_1800 = _ts(2027, 1, 31) + 18 hours;
        assertEq(h.us30360Seconds(jan31_0600, jan31_1800), 12 hours);
        // Jan 30 -> Jan 31 has 0 nominal days so same-day Jan 30 window is 0 (monotone with Jan 30 -> Jan 31 = 0)
        uint64 jan30_0600 = _ts(2027, 1, 30) + 6 hours;
        uint64 jan30_1800 = _ts(2027, 1, 30) + 18 hours;
        assertEq(h.us30360Seconds(jan30_0600, jan30_1800), 0);

        // Zero-length window returns zero
        assertEq(h.us30360Seconds(dec31_0000, dec31_0000), 0);

        // Reversed window reverts cleanly
        vm.expectRevert(
            abi.encodeWithSelector(CivilDate30360.CivilDate30360_ReversedWindow.selector, dec31_0000, nov30_1811)
        );
        h.us30360Seconds(dec31_0000, nov30_1811);
    }

    function test_cumulativeAndPlanRejectNon360YearAndBadActualSeconds() public {
        uint64 start = _ts(2027, 2, 1);
        uint64 end = _ts(2027, 3, 1);
        uint64 nominal = h.us30360Seconds(start, end);
        AccrualSegments.Terms memory badYear = AccrualSegments.Terms({
            basis: 1_000_000e18,
            yearSeconds: 365 days,
            scale: 1e12,
            cap: type(uint256).max,
            periodStart: start,
            periodEnd: end,
            maturity: end,
            rateBps: 1200
        });
        vm.expectRevert(abi.encodeWithSelector(AccrualMath.AccrualMath_UnsupportedYear.selector, 365 days));
        h.cumulativeThirty360(badYear, nominal, end - start, end);

        vm.expectRevert(abi.encodeWithSelector(AccrualMath.AccrualMath_UnsupportedYear.selector, 365 days));
        h.planThirty360(badYear, nominal, end - start, start);

        badYear.yearSeconds = 360 days;
        vm.expectRevert(abi.encodeWithSelector(AccrualSegments.AccrualSegments_InvalidPeriod.selector, start, end, end));
        h.cumulativeThirty360(badYear, nominal, end - start - 1, end);

        vm.expectRevert(abi.encodeWithSelector(AccrualSegments.AccrualSegments_InvalidPeriod.selector, start, end, end));
        h.planThirty360(badYear, nominal, end - start - 1, start);
    }

    function testFuzz_civilFromDaysRoundTripsAcrossTwoMillennia(uint32 daySeed) public view {
        uint256 z = bound(daySeed, 0, 730_485); // 1970-01-01 through ~3970
        (uint256 y, uint256 m, uint256 d) = h.civilFromDays(z);
        assertGe(m, 1);
        assertLe(m, 12);
        assertGe(d, 1);
        assertLe(d, h.daysInMonth(y, m));
        assertEq(_daysFromCivil(y, m, d), z);
        assertEq(h.daysFromCivil(y, m, d), z);
    }

    function test_scaleOneOffGridCapMaturityTruncationAndUint64Extremes() public view {
        uint64 start = _ts(2027, 2, 1);
        uint64 periodEnd = _ts(2027, 3, 1);
        uint64 maturity = _ts(2027, 2, 15);
        uint64 nominal = h.us30360Seconds(start, periodEnd);

        // Maturity truncation (periodEnd > maturity) + scale == 1 + off-grid cap
        AccrualSegments.Terms memory t = AccrualSegments.Terms({
            basis: 1_000_000e18,
            yearSeconds: 360 days,
            scale: 1,
            cap: 500e18 + 7,
            periodStart: start,
            periodEnd: periodEnd,
            maturity: maturity,
            rateBps: 1200
        });
        AccrualSegments.Segment memory seg = h.planThirty360(t, nominal, periodEnd - start, start);
        assertGt(seg.end, start);
        assertLe(seg.end, maturity);
        assertEq(seg.cumulativeEnd, h.cumulativeThirty360(t, nominal, periodEnd - start, seg.end));
        assertLe(seg.cumulativeEnd, t.cap);

        // 0 < cap < scale yields zero entitlement and complete segment at technicalStart.
        t.scale = 1e12;
        t.cap = 1e12 - 1;
        AccrualSegments.Segment memory subGrid = h.planThirty360(t, nominal, periodEnd - start, start);
        assertTrue(subGrid.complete);
        assertEq(subGrid.amount, 0);

        // basis == 0 and nominalSeconds == 0 complete cleanly with zero amount.
        t.cap = type(uint256).max;
        t.basis = 0;
        assertEq(h.cumulativeThirty360(t, nominal, periodEnd - start, maturity), 0);
        t.basis = 1_000_000e18;
        assertEq(h.cumulativeThirty360(t, 0, periodEnd - start, maturity), 0);

        // anchor == 0 and anchor > 31 normalize cleanly and advanceDate matches nextDate at uint64 extremes.
        assertEq(h.nextDate(start, 30 days, _ts(2027, 6, 1), 0), _ts(2027, 3, 1));
        assertEq(h.nextDate(start, 30 days, _ts(2027, 6, 1), 99), _ts(2027, 3, 31));
        assertEq(h.advanceDate(start, 30 days, _ts(2027, 6, 1), _ts(2027, 4, 15), 0), _ts(2027, 5, 1));
        assertEq(h.advanceDate(start, 30 days, _ts(2027, 6, 1), _ts(2027, 4, 15), 99), _ts(2027, 4, 30));
        assertEq(h.nextDate(type(uint64).max - 10, 30 days, type(uint64).max, 31), 0);
        assertEq(h.advanceDate(type(uint64).max - 10, 30 days, type(uint64).max, type(uint64).max, 31), 0);
        assertEq(h.us30360Seconds(type(uint64).max - 100, type(uint64).max), 100);
    }

    function testFuzz_singleDayUs30360NeverExceedsOneDay(uint32 daySeed) public view {
        uint64 z = uint64(bound(daySeed, 0, 365_242)); // 1,000 years
        assertLe(h.us30360Days(z, z + 1), 1);
    }

    function testFuzz_us30360SecondsMonotonicInStartAndEndAndBounded(
        uint32 baseDaySeed,
        uint32 s1Off,
        uint32 s2Delta,
        uint32 e1Delta,
        uint32 e2Delta
    ) public view {
        uint64 base = uint64(bound(baseDaySeed, 20_000, 35_000)) * uint64(DAY);
        uint64 s1 = base + uint64(bound(s1Off, 0, 400 days));
        uint64 s2 = s1 + uint64(bound(s2Delta, 0, 10 days));
        uint64 e1 = s2 + uint64(bound(e1Delta, 0, 400 days));
        uint64 e2 = e1 + uint64(bound(e2Delta, 0, 10 days));

        uint64 nS1E1 = h.us30360Seconds(s1, e1);
        uint64 nS2E1 = h.us30360Seconds(s2, e1);
        uint64 nS1E2 = h.us30360Seconds(s1, e2);

        assertGe(nS1E1, nS2E1, "us30360Seconds increased when start moved later");
        assertLe(nS1E1, nS1E2, "us30360Seconds decreased when end moved later");
        assertLe(uint256(nS1E2), uint256(e2 - s1) + 2 days, "US 30/360 exceeded +2 day universal bound");
    }

    function testFuzz_us30360SecondsMonotonicAcrossFebAndDay31Boundaries(
        uint32 sub1,
        uint32 sub2,
        uint8 zoneSeed,
        bool leap
    ) public view {
        uint256 yr = leap ? 2028 : 2027;
        uint8 zone = zoneSeed % 3;
        uint64 windowBase = zone == 0 ? _ts(yr, 2, 27) : (zone == 1 ? _ts(yr, 1, 29) : _ts(yr, 3, 29));
        uint64 t1 = windowBase + uint64(bound(sub1, 0, 4 days));
        uint64 t2 = t1 + uint64(bound(sub2, 0, 4 days));
        uint64 anchorStart = _ts(yr, 1, 15) + 12 hours;
        uint64 anchorEnd = _ts(yr, 4, 30) + 12 hours;
        assertGe(h.us30360Seconds(t1, anchorEnd), h.us30360Seconds(t2, anchorEnd), "boundary start monotonicity broke");
        assertLe(
            h.us30360Seconds(anchorStart, t1), h.us30360Seconds(anchorStart, t2), "boundary end monotonicity broke"
        );
    }

    function testFuzz_advanceDateMatchesIterativeNextDate(
        uint16 startDayOff,
        uint8 intervalModeSeed,
        uint8 horizonMonthsSeed,
        uint32 atSecOff
    ) public view {
        uint64 start = _ts(2026, 12, 28) + uint64(bound(startDayOff, 0, 400)) * 1 days + 7 hours;
        uint64 interval;
        if (intervalModeSeed % 4 == 0) {
            interval = uint64(bound(intervalModeSeed, 1, 45)) * 1 days;
        } else {
            interval = uint64(bound(intervalModeSeed % 6 + 1, 1, 6)) * 30 days;
        }
        uint64 horizon = uint64(bound(horizonMonthsSeed, 1, 24)) * 31 days;
        uint64 maturity = start + horizon;
        uint8 anchor = h.anchorDayOf(start);
        uint64 at = uint64(bound(atSecOff, 0, horizon + 60 days)) + start;

        uint64 expected = start;
        uint64 through = at < maturity ? at : maturity;
        uint256 guard;
        while (expected != 0 && expected <= through && guard < 1000) {
            expected = h.nextDate(expected, interval, maturity, anchor);
            ++guard;
        }
        assertEq(
            h.advanceDate(start, interval, maturity, at, anchor), expected, "O(1) advanceDate diverged from nextDate"
        );
        // Calling advanceDate with at < start returns start unchanged.
        assertEq(h.advanceDate(start, interval, maturity, start - 1, anchor), start);
    }

    struct RebasedCase {
        uint64 origStart;
        uint64 origDur;
        uint64 end;
        uint64 nominal;
        uint64 rebasedStart;
        uint64 techStart;
    }

    function testFuzz_rebasedCumulativeAndPlanThirty360(
        uint64 basisUnits,
        uint16 rateSeed,
        uint32 origDurSeed,
        uint32 rebaseOffSeed,
        uint32 techOffSeed,
        bool zeroCap
    ) public view {
        RebasedCase memory c;
        c.origStart = _ts(2027, 2, 1);
        c.origDur = uint64(bound(origDurSeed, 2 days, 400 days));
        c.end = c.origStart + c.origDur;
        c.nominal = h.us30360Seconds(c.origStart, c.end);
        c.rebasedStart = c.origStart + uint64(bound(rebaseOffSeed, 0, c.origDur - 1));
        c.techStart = c.rebasedStart + uint64(bound(techOffSeed, 0, c.end - c.rebasedStart));
        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: uint256(bound(basisUnits, 1, 100_000_000)) * 1e12,
            yearSeconds: 360 days,
            scale: 1e12,
            cap: zeroCap ? 0 : type(uint256).max,
            periodStart: c.rebasedStart,
            periodEnd: c.end,
            maturity: c.end,
            rateBps: uint16(bound(rateSeed, 0, 10_000))
        });

        uint256 atTech = h.cumulativeThirty360(terms, c.nominal, c.origDur, c.techStart);
        uint256 atEnd = h.cumulativeThirty360(terms, c.nominal, c.origDur, c.end);
        assertLe(atTech, atEnd);
        AccrualSegments.Segment memory seg = h.planThirty360(terms, c.nominal, c.origDur, c.techStart);
        if (zeroCap || c.techStart == c.end) {
            assertTrue(seg.complete);
            assertEq(seg.end, c.techStart);
            assertEq(seg.amount, 0);
        } else {
            assertGt(seg.end, c.techStart);
            assertEq(seg.cumulativeStart, atTech);
            assertEq(seg.cumulativeEnd, h.cumulativeThirty360(terms, c.nominal, c.origDur, seg.end));
            assertEq(seg.amount, seg.cumulativeEnd - seg.cumulativeStart);
        }
    }

    function testFuzz_cumulativeThirty360IsMonotonicAndExactAtEffectiveEnd(
        uint96 basisSeed,
        uint16 rateSeed,
        uint32 startDaySeed,
        uint32 durationSeed,
        uint32 t1Seed,
        uint32 t2Seed
    ) public view {
        uint64 start = uint64(bound(startDaySeed, 19_000, 40_000)) * uint64(DAY);
        uint64 duration = uint64(bound(durationSeed, 1, 3 * 365 days));
        uint64 end = start + duration;
        uint64 nominal = h.us30360Seconds(start, end);

        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: uint256(bound(basisSeed, 1, 1_000_000_000)) * 1e12,
            yearSeconds: 360 days,
            scale: 1e12,
            cap: type(uint256).max,
            periodStart: start,
            periodEnd: end,
            maturity: end,
            rateBps: uint16(bound(rateSeed, 0, 10_000))
        });

        {
            uint64 t1 = start + uint64(bound(t1Seed, 0, duration));
            uint64 t2 = t1 + uint64(bound(t2Seed, 0, end - t1));
            assertEq(h.cumulativeThirty360(terms, nominal, duration, start), 0);
            uint256 c1 = h.cumulativeThirty360(terms, nominal, duration, t1);
            uint256 c2 = h.cumulativeThirty360(terms, nominal, duration, t2);
            assertLe(c1, c2, "cumulativeThirty360 regressed");
            assertLe(c2, h.cumulativeThirty360(terms, nominal, duration, end), "cumulativeThirty360 exceeded endpoint");
        }

        // Exact contractual US 30/360 amount at effectiveEnd
        uint256 cEnd = h.cumulativeThirty360(terms, nominal, duration, end);
        uint256 exact = AccrualMath.periodAmount(terms.basis, terms.rateBps, nominal, 360 days, terms.scale, terms.cap);
        assertEq(cEnd, exact, "endpoint diverged from exact US 30/360 interest");

        // Technical segments telescope exactly to cEnd
        uint64 cursor = start;
        uint256 totalFromSegments;
        uint256 steps;
        while (cursor < end && steps < 10) {
            AccrualSegments.Segment memory seg = h.planThirty360(terms, nominal, duration, cursor);
            assertGt(seg.end, cursor);
            assertLe(seg.end - cursor, AccrualSegments.MAX_SEGMENT_SECONDS);
            totalFromSegments += seg.amount;
            cursor = seg.end;
            ++steps;
            if (seg.complete) break;
        }
        assertEq(totalFromSegments, cEnd, "technical segments failed to telescope");
    }

    function testFuzz_planThirty360CapHitLocatesExactFirstGridCapSecond(
        uint64 basisUnits,
        uint16 rateSeed,
        uint32 durationSeed,
        uint64 capUnits
    ) public view {
        uint256 scale = 1e12;
        uint256 basis = uint256(bound(basisUnits, 10_000, 100_000_000)) * scale;
        uint16 rateBps = uint16(bound(rateSeed, 100, 5000));
        uint64 start = _ts(2027, 2, 1);
        uint64 duration = uint64(bound(durationSeed, 2 days, 180 days));
        uint64 end = start + duration;
        uint64 nominal = h.us30360Seconds(start, end);
        uint256 uncapped = AccrualMath.periodAmount(basis, rateBps, nominal, 360 days, scale, type(uint256).max);
        if (uncapped < 2 * scale) return;

        uint256 cap = (bound(capUnits, 1, uncapped / scale - 1)) * scale;
        AccrualSegments.Terms memory terms = AccrualSegments.Terms({
            basis: basis,
            yearSeconds: 360 days,
            scale: scale,
            cap: cap,
            periodStart: start,
            periodEnd: end,
            maturity: end,
            rateBps: rateBps
        });

        AccrualSegments.Segment memory seg = h.planThirty360(terms, nominal, duration, start);
        assertTrue(seg.capReachable, "reachable cap not flagged");
        assertGt(seg.capHit, start);
        assertLe(seg.capHit, end);
        assertEq(h.cumulativeThirty360(terms, nominal, duration, seg.capHit), cap, "capHit did not attain cap");
        assertLt(h.cumulativeThirty360(terms, nominal, duration, seg.capHit - 1), cap, "capHit was not minimal");
    }

    function test_isZeroNominalWindowExactBoundaryVectors() public view {
        // Reversed and empty windows return false.
        assertFalse(h.isZeroNominalWindow(_ts(2027, 1, 30), _ts(2027, 1, 30)));
        assertFalse(h.isZeroNominalWindow(_ts(2027, 1, 31), _ts(2027, 1, 30)));
        assertFalse(h.isZeroNominalWindow(type(uint64).max, type(uint64).max));

        // 31-day months: [day 30 00:00:00, day 31 00:00:00] sub-windows are true.
        assertTrue(h.isZeroNominalWindow(_ts(2027, 1, 30), _ts(2027, 1, 31)));
        assertTrue(h.isZeroNominalWindow(_ts(2027, 1, 30) + 12 hours, _ts(2027, 1, 30) + 18 hours));
        assertTrue(h.isZeroNominalWindow(_ts(2027, 1, 30) + 12 hours, _ts(2027, 1, 31)));
        assertTrue(h.isZeroNominalWindow(_ts(1970, 1, 30), _ts(1970, 1, 31)));
        assertTrue(h.isZeroNominalWindow(_ts(2027, 12, 30), _ts(2027, 12, 31)));

        // Crossing out of [day 30 00:00:00, day 31 00:00:00] by even 1 second returns false.
        assertFalse(h.isZeroNominalWindow(_ts(2027, 1, 30) - 1, _ts(2027, 1, 31)));
        assertFalse(h.isZeroNominalWindow(_ts(2027, 1, 30) + 12 hours, _ts(2027, 1, 31) + 1));
        assertFalse(h.isZeroNominalWindow(_ts(2027, 1, 31), _ts(2027, 1, 31) + 1));

        // 30-day months and February (non-leap and leap) return false.
        assertFalse(h.isZeroNominalWindow(_ts(2027, 4, 30), _ts(2027, 5, 1)));
        assertFalse(h.isZeroNominalWindow(_ts(2027, 4, 30) + 1 hours, _ts(2027, 4, 30) + 2 hours));
        assertFalse(h.isZeroNominalWindow(_ts(2027, 2, 28), _ts(2027, 3, 1)));
        assertFalse(h.isZeroNominalWindow(_ts(2028, 2, 29), _ts(2028, 3, 1)));

        // High uint64 boundary never overflows.
        assertFalse(h.isZeroNominalWindow(type(uint64).max - 1 days, type(uint64).max));
    }

    function testFuzz_isZeroNominalWindowMatchesUs30360SecondsEquivalence(
        uint64 rawStart,
        uint64 rawEnd,
        uint16 yearSeed,
        uint8 monthSeed,
        uint32 subOffsetA,
        uint32 subOffsetB
    ) public view {
        // 1. Arbitrary uint64 pair equivalence across full domain (avoiding only uint64 overflow in us30360Seconds).
        uint64 s = uint64(bound(rawStart, 0, uint64(type(uint64).max) - 3 days));
        uint64 e = uint64(bound(rawEnd, 0, uint64(type(uint64).max) - 3 days));
        bool expected = s < e && h.us30360Seconds(s, e) == 0;
        assertEq(h.isZeroNominalWindow(s, e), expected, "arbitrary uint64 equivalence failed");

        // 2. Targeted sub-day fuzzing around day 29..31 of every month (leap & non-leap years).
        uint256 y = bound(yearSeed, 1970, 2400);
        uint256 m = bound(monthSeed, 1, 12);
        uint256 baseDay = h.daysFromCivil(y, m, 28);
        uint64 a = uint64(baseDay * DAY + bound(subOffsetA, 0, 4 * DAY));
        uint64 b = uint64(baseDay * DAY + bound(subOffsetB, 0, 4 * DAY));
        bool targetedExpected = a < b && h.us30360Seconds(a, b) == 0;
        assertEq(h.isZeroNominalWindow(a, b), targetedExpected, "day-29..31 sub-day equivalence failed");
    }
}
