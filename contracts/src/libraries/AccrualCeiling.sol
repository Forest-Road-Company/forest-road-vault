// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AccrualMath} from "./AccrualMath.sol";

/// @title AccrualCeiling
/// @notice Conservative capacity for the full remaining signed PIK obligation.
/// @dev This bound reserves arithmetic space; it never determines the interest actually earned.
///      The first coupon uses the frozen basis. Successors compound only on signed boundaries.
///      Rounding upward covers cumulative rounding carried through a migration cutoff and every
///      downward-rounded contractual coupon. Exponentiation by squaring takes at most 64 steps.
library AccrualCeiling {
    uint256 internal constant MAX_FACE = type(uint256).max / 10_000;
    uint256 internal constant PRECISION = 1e27;

    /// @notice Current exact face and the authenticated remaining fixed-rate schedule.
    struct Terms {
        uint256 face;
        uint256 frozenBasis;
        uint256 scale;
        uint256 yearSeconds;
        uint16 rateBps;
        uint64 at;
        uint64 nextCapitalization;
        uint64 paymentInterval;
        uint64 maturity;
        bool thirty360;
    }

    /// @notice The conservative reservation exceeds the existing accounting domain.
    error AccrualCeiling_ExposureCapacity();
    /// @notice A remaining schedule must start before maturity and its first future boundary.
    error AccrualCeiling_InvalidSchedule();

    /// @notice Bounds full future face without walking contractual payment dates.
    /// @dev When `p.thirty360` is true and `p.paymentInterval % 30 days == 0`, the calendar-month
    ///      count and stub bounds rely on the protocol schedule invariant
    ///      `anchor == CivilDate30360.anchorDayOf(firstEnd)` enforced by `AccrualLoans`.
    /// @param p Exact current debt, frozen first basis and signed future terms.
    /// @return ceiling Upper bound on every remaining face, including uncapitalized maturity interest.
    function pik(Terms memory p) internal pure returns (uint256 ceiling) {
        if (p.face > MAX_FACE) revert AccrualCeiling_ExposureCapacity();
        if (p.thirty360 && p.yearSeconds != 360 days) revert AccrualMath.AccrualMath_UnsupportedYear(p.yearSeconds);
        AccrualMath.earnedInterest(p.frozenBasis, p.rateBps, 0, p.yearSeconds);
        if (p.scale == 0) revert AccrualMath.AccrualMath_ZeroScale();
        uint64 firstEnd = p.nextCapitalization == 0 ? p.maturity : p.nextCapitalization;
        if (p.paymentInterval == 0 || firstEnd <= p.at || firstEnd > p.maturity) {
            revert AccrualCeiling_InvalidSchedule();
        }
        if (p.rateBps == 0) return p.face;
        uint256 denominator = 10_000 * p.yearSeconds;
        if (p.scale > type(uint256).max / denominator) revert AccrualCeiling_ExposureCapacity();
        // floor(x + y) - floor(x) <= ceil(y), on the native reserve grid. This covers a
        // migration's retained fractional entitlement without knowing its historical cursor.
        // Under US 30/360, any interval exceeds its actual duration by at most 2 days (only when crossing Feb -> Mar).
        uint256 firstDuration = uint256(firstEnd - p.at) + (p.thirty360 ? 2 days : 0);
        uint256 firstUnits = _mulUp(p.frozenBasis, uint256(p.rateBps) * firstDuration, denominator * p.scale);
        if (firstUnits > (MAX_FACE - p.face) / p.scale) revert AccrualCeiling_ExposureCapacity();
        ceiling = p.face + firstUnits * p.scale;
        uint64 remaining = p.maturity - firstEnd;
        uint64 count = uint64(
            (uint256(remaining) + (p.thirty360 && p.paymentInterval % 30 days == 0 ? 2 days : 0)) / p.paymentInterval
        );
        if (count != 0) {
            uint256 factor = PRECISION
                + Math.mulDiv(uint256(p.rateBps) * p.paymentInterval, PRECISION, denominator, Math.Rounding.Ceil);
            uint64 exp = count;
            while (exp != 0) {
                if (exp & 1 != 0) ceiling = _mulUp(ceiling, factor, PRECISION);
                exp >>= 1;
                if (exp != 0) factor = _mulUp(factor, factor, PRECISION);
            }
            // Under US 30/360, a contiguous period can exceed actual elapsed time by at most 2 days
            // only when crossing February. Applying the 2-day excess factor once per year covers
            // fixed-second, calendar-month, and bilinear sub-day US 30/360 schedules.
            if (p.thirty360) {
                uint64 febExp = uint64(1 + uint256(remaining) / 365 days);
                uint256 febFactor =
                    PRECISION + Math.mulDiv(uint256(p.rateBps) * 2 days, PRECISION, denominator, Math.Rounding.Ceil);
                while (febExp != 0) {
                    if (febExp & 1 != 0) ceiling = _mulUp(ceiling, febFactor, PRECISION);
                    febExp >>= 1;
                    if (febExp != 0) febFactor = _mulUp(febFactor, febFactor, PRECISION);
                }
            }
        }
        // The final stub earns simple interest on the last capitalized basis.
        uint64 stub = remaining % p.paymentInterval;
        uint256 stubDuration = remaining == 0 ? 0 : (p.thirty360 ? uint256(stub) + 2 days : uint256(stub));
        uint256 tail = _mulUp(ceiling, uint256(p.rateBps) * stubDuration, denominator);
        if (tail > MAX_FACE - ceiling) revert AccrualCeiling_ExposureCapacity();
        return ceiling + tail;
    }

    /// @dev Refuse an unrepresentable bound with a named error before full-precision division.
    function _mulUp(uint256 x, uint256 y, uint256 denominator) private pure returns (uint256 result) {
        (uint256 high,) = Math.mul512(x, y);
        if (high >= denominator) revert AccrualCeiling_ExposureCapacity();
        result = Math.mulDiv(x, y, denominator);
        if (result > MAX_FACE) revert AccrualCeiling_ExposureCapacity();
        if (mulmod(x, y, denominator) != 0) {
            if (result == MAX_FACE) revert AccrualCeiling_ExposureCapacity();
            ++result;
        }
    }
}
