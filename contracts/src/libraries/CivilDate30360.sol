// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccrualMath} from "./AccrualMath.sol";
import {AccrualSegments} from "./AccrualSegments.sol";

/// @title CivilDate30360
/// @notice Pure O(1) Gregorian civil-date conversion, US 30/360 (NASD / 30U/360) day-count math,
///         calendar-month EOM schedule stepping, and Period-Exact Linearized US 30/360 planning.
/// @dev Implements Howard Hinnant's exact civil_from_days / days_from_civil algorithms and standard
///      US private credit 30/360 (NASD / 30U/360 / Excel DAYS360(..., FALSE)):
///      1. If start is last day of February and end is last day of February, set d2 = 30.
///      2. If start is last day of February or d1 == 31, set d1 = 30.
///      3. If d2 == 31 and d1 == 30, set d2 = 30.
///      4. days = 360 * (y2 - y1) + 30 * (m2 - m1) + (d2 - d1).
///      Sub-day timestamps use continuous bilinear interpolation over adjacent UTC midnights so
///      `us30360Seconds(start, end)` is exact for midnight-to-midnight periods, continuous and
///      monotone in both `start` (non-increasing) and `end` (non-decreasing), and universally
///      bounded by `us30360Seconds(start, end) <= (end - start) + 2 days`.
///      Public pure entrypoints keep linked accrual libraries well within EIP-170 limits.
///      No storage, clock reads, external calls, or loops proportional to period duration.
library CivilDate30360 {
    uint256 private constant SECONDS_PER_DAY = 86_400;
    uint64 private constant THIRTY_DAYS = 30 days;
    /// @notice Wire tag carried in `IAccrualLifecycle.{Terms,MixedTerms}.yearSeconds` for US 30/360 amendments.
    /// @dev Preserves existing 4-byte amendment selectors and fails closed on pre-30/360 reserve implementations.
    uint32 internal constant THIRTY_360_CONVENTION = 30;

    /// @notice End timestamp or day precedes start timestamp or day.
    error CivilDate30360_ReversedWindow(uint64 start, uint64 end);
    /// @notice Nominal 30/360 duration exceeds uint64 domain.
    error CivilDate30360_Overflow();
    /// @notice Schedule stepping requires a strictly positive payment interval.
    error CivilDate30360_ZeroInterval();

    /// @notice Converts days since 1970-01-01 UTC into Gregorian (year, month, day).
    /// @dev Exact O(1) Howard Hinnant algorithm with checked initial shift against wraparound.
    function civilFromDays(uint256 z) internal pure returns (uint256 y, uint256 m, uint256 d) {
        uint256 shifted = z + 719_468;
        unchecked {
            uint256 era = shifted / 146_097;
            uint256 doe = shifted - era * 146_097;
            uint256 yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            y = yoe + era * 400;
            uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            uint256 mp = (5 * doy + 2) / 153;
            d = doy - (153 * mp + 2) / 5 + 1;
            m = mp < 10 ? mp + 3 : mp - 9;
            if (m <= 2) ++y;
        }
    }

    /// @notice Converts Gregorian (year, month, day) with year >= 1970 into days since 1970-01-01 UTC.
    /// @dev Exact O(1) Howard Hinnant inverse algorithm.
    function daysFromCivil(uint256 y, uint256 m, uint256 d) internal pure returns (uint256) {
        unchecked {
            uint256 yr = m <= 2 ? y - 1 : y;
            uint256 era = yr / 400;
            uint256 yoe = yr - era * 400;
            uint256 mp = m > 2 ? m - 3 : m + 9;
            uint256 doy = (153 * mp + 2) / 5 + d - 1;
            uint256 doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
            return era * 146_097 + doe - 719_468;
        }
    }

    /// @notice True when Gregorian year `y` is a leap year.
    function isLeapYear(uint256 y) internal pure returns (bool) {
        unchecked {
            return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
        }
    }

    /// @notice Number of calendar days in Gregorian month (y, m).
    function daysInMonth(uint256 y, uint256 m) internal pure returns (uint256) {
        if (m == 2) return isLeapYear(y) ? 29 : 28;
        if (m == 4 || m == 6 || m == 9 || m == 11) return 30;
        return 31;
    }

    /// @notice True when (y, m, d) is February 28 in a non-leap year or February 29 in a leap year.
    function isEndOfFeb(uint256 y, uint256 m, uint256 d) internal pure returns (bool) {
        return m == 2 && d == (isLeapYear(y) ? 29 : 28);
    }

    /// @notice True iff `start < end` lies entirely inside the unique US 30/360 zero-nominal window
    ///         `[day 30 00:00:00 UTC, day 31 00:00:00 UTC]` of a 31-day month.
    function isZeroNominalWindow(uint64 start, uint64 end) internal pure returns (bool) {
        if (end <= start || end - start > 1 days) return false;
        uint256 z = uint256(start) / SECONDS_PER_DAY;
        if (uint256(end) > (z + 1) * SECONDS_PER_DAY) return false;
        (uint256 y, uint256 m, uint256 d) = civilFromDays(z);
        return d == 30 && daysInMonth(y, m) == 31;
    }

    /// @notice Derives the roll anchor day for a scheduled 30/360 coupon date.
    /// @dev End-of-month dates (including Feb 28 non-leap and Feb 29 leap) anchor to 31 so every
    ///      subsequent calendar-month coupon lands on the last day of its month.
    function anchorDayOf(uint64 ts) public pure returns (uint8) {
        (uint256 y, uint256 m, uint256 d) = civilFromDays(uint256(ts) / SECONDS_PER_DAY);
        return d == daysInMonth(y, m) ? 31 : uint8(d);
    }

    /// @notice Advances a 30/360 schedule boundary by one interval, returning 0 if past maturity.
    /// @dev Intervals that are exact multiples of 30 days (monthly 30d, quarterly 90d, semi-annual
    ///      180d, annual 360d) step by exact calendar months preserving UTC time-of-day and anchor
    ///      day (with EOM roll when anchor == 31). Other intervals step by exact seconds.
    function nextDate(uint64 previous, uint64 interval, uint64 maturity, uint8 anchor) public pure returns (uint64) {
        if (interval == 0) revert CivilDate30360_ZeroInterval();
        if (previous >= maturity) return 0;
        if (interval % THIRTY_DAYS == 0) {
            uint256 months = uint256(interval) / uint256(THIRTY_DAYS);
            uint256 cand = _addMonths(previous, months, anchor);
            return cand <= maturity ? uint64(cand) : 0;
        }
        return interval <= maturity - previous ? previous + interval : 0;
    }

    /// @notice Advances a dormant 30/360 schedule boundary strictly past `min(at, maturity)` in O(1).
    /// @dev Returns 0 if no scheduled boundary remains at or before maturity.
    function advanceDate(uint64 due, uint64 interval, uint64 maturity, uint64 at, uint8 anchor)
        public
        pure
        returns (uint64)
    {
        if (interval == 0) revert CivilDate30360_ZeroInterval();
        if (due == 0 || due > maturity) return 0;
        uint64 through = at < maturity ? at : maturity;
        if (due > through) return due;
        if (interval % THIRTY_DAYS != 0) {
            uint256 count = uint256(through - due) / interval + 1;
            uint256 remaining = uint256(maturity - due) / interval;
            return count > remaining ? 0 : due + uint64(count * interval);
        }
        uint256 step = uint256(interval) / uint256(THIRTY_DAYS);
        (uint256 y0, uint256 m0,) = civilFromDays(uint256(due) / SECONDS_PER_DAY);
        (uint256 yt, uint256 mt,) = civilFromDays(uint256(through) / SECONDS_PER_DAY);
        uint256 diffMonths = (yt - y0) * 12 + mt - m0;
        uint256 k = diffMonths / step;
        uint256 cand = k == 0 ? _addMonths(due, step, anchor) : _addMonths(due, k * step, anchor);
        if (cand <= through) cand = _addMonths(due, (k + 1) * step, anchor);
        return cand <= maturity ? uint64(cand) : 0;
    }

    /// @notice Exact US 30/360 (NASD / 30U/360) day count between two Unix UTC day numbers.
    function us30360Days(uint64 startDay, uint64 endDay) internal pure returns (uint256) {
        if (endDay < startDay) revert CivilDate30360_ReversedWindow(startDay, endDay);
        if (endDay == startDay) return 0;
        (uint256 y1, uint256 m1, uint256 d1) = civilFromDays(startDay);
        (uint256 y2, uint256 m2, uint256 d2) = civilFromDays(endDay);
        bool eom1 = isEndOfFeb(y1, m1, d1);
        bool eom2 = isEndOfFeb(y2, m2, d2);
        if (eom1 && eom2) d2 = 30;
        if (eom1 || d1 == 31) d1 = 30;
        if (d2 == 31 && d1 == 30) d2 = 30;
        // Since endDay > startDay, (y2, m2, d2) >= (y1, m1, d1) after adjustment.
        // In the sole boundary where d1 == 30 and d2 == 31 -> 30 in the same month, result is 0.
        unchecked {
            uint256 startTotal = 360 * y1 + 30 * m1 + d1;
            uint256 endTotal = 360 * y2 + 30 * m2 + d2;
            return endTotal > startTotal ? endTotal - startTotal : 0;
        }
    }

    /// @notice Nominal US 30/360 seconds for the contractual period [start, end].
    /// @dev Midnight-to-midnight periods return exact `us30360Days * 86400`.
    ///      Sub-day timestamps use continuous bilinear interpolation over adjacent UTC midnights,
    ///      guaranteeing continuity, monotonicity in both `start` and `end`, and the universal
    ///      upper bound `us30360Seconds(start, end) <= (end - start) + 2 days`.
    function us30360Seconds(uint64 start, uint64 end) public pure returns (uint64) {
        if (end < start) revert CivilDate30360_ReversedWindow(start, end);
        if (end == start) return 0;
        uint64 startDay = uint64(uint256(start) / SECONDS_PER_DAY);
        uint64 endDay = uint64(uint256(end) / SECONDS_PER_DAY);
        uint256 startRem = uint256(start) % SECONDS_PER_DAY;
        uint256 endRem = uint256(end) % SECONDS_PER_DAY;
        if (startDay == endDay) {
            return uint64(us30360Days(startDay, startDay + 1) * uint256(end - start));
        }
        if (startRem == 0 && endRem == 0) {
            uint256 exact = us30360Days(startDay, endDay) * SECONDS_PER_DAY;
            if (exact > type(uint64).max) revert CivilDate30360_Overflow();
            return uint64(exact);
        }
        uint256 f0 =
            (SECONDS_PER_DAY - endRem) * us30360Days(startDay, endDay) + endRem * us30360Days(startDay, endDay + 1);
        uint256 f1 = (SECONDS_PER_DAY - endRem) * us30360Days(startDay + 1, endDay)
            + endRem * us30360Days(startDay + 1, endDay + 1);
        uint256 nominal = ((SECONDS_PER_DAY - startRem) * f0 + startRem * f1) / SECONDS_PER_DAY;
        if (nominal > type(uint64).max) revert CivilDate30360_Overflow();
        return uint64(nominal);
    }

    /// @notice Exact cumulative grid-rounded Period-Exact Linearized US 30/360 entitlement.
    function cumulativeThirty360(
        AccrualSegments.Terms memory terms,
        uint64 nominalSeconds,
        uint64 actualSeconds,
        uint64 at
    ) public pure returns (uint256 amount) {
        uint64 effectiveEnd = _effectiveEnd(terms, actualSeconds);
        _validateTime(terms.periodStart, effectiveEnd, at);
        amount = _cumulativeThirty360(terms, nominalSeconds, actualSeconds, at);
    }

    /// @notice Plans the next bounded technical segment for a Period-Exact Linearized US 30/360 epoch.
    function planThirty360(
        AccrualSegments.Terms memory terms,
        uint64 nominalSeconds,
        uint64 actualSeconds,
        uint64 technicalStart
    ) public pure returns (AccrualSegments.Segment memory segment) {
        uint64 effectiveEnd = _effectiveEnd(terms, actualSeconds);
        _validateTime(terms.periodStart, effectiveEnd, technicalStart);
        segment.start = technicalStart;
        segment.end = technicalStart;
        segment.cumulativeStart = _cumulativeThirty360(terms, nominalSeconds, actualSeconds, technicalStart);
        segment.cumulativeEnd = segment.cumulativeStart;

        uint256 gridCap = terms.cap - terms.cap % terms.scale;
        uint256 periodTotal = _cumulativeThirty360(terms, nominalSeconds, actualSeconds, effectiveEnd);
        if (periodTotal == gridCap) {
            segment.capReachable = true;
            if (gridCap == 0) {
                segment.capHit = terms.periodStart;
            } else {
                uint64 low = terms.periodStart + 1;
                uint64 high = effectiveEnd;
                while (low < high) {
                    uint64 middle = low + (high - low) / 2;
                    if (_cumulativeThirty360(terms, nominalSeconds, actualSeconds, middle) >= gridCap) high = middle;
                    else low = middle + 1;
                }
                segment.capHit = low;
            }
        }

        if (technicalStart == effectiveEnd || (segment.capReachable && technicalStart >= segment.capHit)) {
            segment.complete = true;
            return segment;
        }

        uint64 remaining = effectiveEnd - technicalStart;
        uint64 technicalRemaining = AccrualSegments.MAX_SEGMENT_SECONDS
            - (technicalStart - terms.periodStart) % AccrualSegments.MAX_SEGMENT_SECONDS;
        segment.end = technicalStart + (remaining < technicalRemaining ? remaining : technicalRemaining);
        if (segment.capReachable) {
            uint64 capBoundary = segment.capHit;
            if (capBoundary - technicalStart > 1) --capBoundary;
            if (capBoundary < segment.end) segment.end = capBoundary;
        }
        segment.cumulativeEnd = _cumulativeThirty360(terms, nominalSeconds, actualSeconds, segment.end);
        segment.amount = segment.cumulativeEnd - segment.cumulativeStart;
        segment.complete = segment.end == effectiveEnd || (segment.capReachable && segment.end == segment.capHit);
    }

    function _addMonths(uint64 ts, uint256 months, uint8 anchor) private pure returns (uint256) {
        uint256 z = uint256(ts) / SECONDS_PER_DAY;
        uint256 rem = uint256(ts) % SECONDS_PER_DAY;
        (uint256 y, uint256 m,) = civilFromDays(z);
        uint256 total = y * 12 + (m - 1) + months;
        uint256 ny = total / 12;
        uint256 nm = total % 12 + 1;
        uint256 dim = daysInMonth(ny, nm);
        uint256 dayTarget = anchor == 0 ? 1 : uint256(anchor);
        uint256 nd = dayTarget < dim ? dayTarget : dim;
        return daysFromCivil(ny, nm, nd) * SECONDS_PER_DAY + rem;
    }

    function _effectiveEnd(AccrualSegments.Terms memory terms, uint64 actualSeconds)
        private
        pure
        returns (uint64 effectiveEnd)
    {
        if (terms.yearSeconds != 360 days) revert AccrualMath.AccrualMath_UnsupportedYear(terms.yearSeconds);
        if (terms.periodEnd <= terms.periodStart || terms.maturity <= terms.periodStart) {
            revert AccrualSegments.AccrualSegments_InvalidPeriod(terms.periodStart, terms.periodEnd, terms.maturity);
        }
        effectiveEnd = terms.periodEnd < terms.maturity ? terms.periodEnd : terms.maturity;
        if (actualSeconds < effectiveEnd - terms.periodStart) {
            revert AccrualSegments.AccrualSegments_InvalidPeriod(terms.periodStart, terms.periodEnd, terms.maturity);
        }
    }

    function _validateTime(uint64 periodStart, uint64 effectiveEnd, uint64 at) private pure {
        if (at < periodStart || at > effectiveEnd) {
            revert AccrualSegments.AccrualSegments_TimeOutsidePeriod(at, periodStart, effectiveEnd);
        }
    }

    function _cumulativeThirty360(
        AccrualSegments.Terms memory terms,
        uint64 nominalSeconds,
        uint64 actualSeconds,
        uint64 at
    ) private pure returns (uint256) {
        return AccrualMath.periodAmountLinearized(
            terms.basis, terms.rateBps, at - terms.periodStart, actualSeconds, nominalSeconds, terms.scale, terms.cap
        );
    }
}
