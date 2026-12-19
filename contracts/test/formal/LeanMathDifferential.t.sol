// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AccrualCeiling} from "../../src/libraries/AccrualCeiling.sol";
import {AccrualMath} from "../../src/libraries/AccrualMath.sol";
import {AccrualIndex} from "../../src/libraries/AccrualIndex.sol";
import {CivilDate30360} from "../../src/libraries/CivilDate30360.sol";
import {VaultFeeMath} from "../../src/libraries/VaultFeeMath.sol";
import {LossProtectionLib} from "../../src/libraries/LossProtectionLib.sol";
import {Config} from "../../src/libraries/Config.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";
import {IsUSDfr} from "../../src/interfaces/IsUSDfr.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";
import {YieldNetworkVaultMath} from "../../src/partners/YieldNetworkVaultMath.sol";

/// @dev Minimal mock token & loss source for differential testing of `LossProtectionLib.sync`.
contract DiffLossToken {
    function hasRole(bytes32 role, address account) external pure returns (bool) {
        return role == Roles.MINTER_ROLE && account != address(0);
    }
}

contract DiffLossSource {
    uint256 public counter;

    function setCounter(uint256 c) external {
        counter = c;
    }

    function cumulativeProtectedCapital() external view returns (uint256) {
        return counter;
    }

    function hasRole(bytes32 role, address account) external pure returns (bool) {
        return role == Roles.LOSS_BURNER_ROLE && account != address(0);
    }

    function callSync(
        address harness,
        address token,
        address controller,
        uint256 supply,
        uint256 virtualShares,
        uint256 shareUnit
    ) external {
        LeanMathDifferential(harness).invokeLossSync(token, controller, supply, virtualShares, shareUnit);
    }
}

/// @dev Minimal mock zero-impairment source for differential testing of `YieldNetworkVaultMath.checkpointGlobal`.
contract DiffZeroImpairmentSource {
    function pendingSeniorImpairment() external pure returns (uint256) {
        return 0;
    }

    function performanceFeeImpairment() external pure returns (uint256) {
        return 0;
    }
}

/// @dev Minimal mock sUSDfr telemetry + ERC20 approval provider for differential testing of `YieldNetworkVaultMath`.
contract DiffYnSUSDfr {
    uint256 public realizedRate = 1e18;
    uint256 public conservativeRate = 1e18;
    uint256 public feeIndexRay = 1e27;
    uint256 public exitIndexRay = 1e27;
    uint16 public mgmtFeeBps;
    address public impairmentSrc;
    mapping(address => mapping(address => uint256)) public allowances;

    function setImpairmentSource(address src) external {
        impairmentSrc = src;
    }

    function setSpot(uint256 realized, uint256 conservative, uint256 feeIdx, uint256 exitIdx, uint16 mgmtBps)
        external
    {
        realizedRate = realized;
        conservativeRate = conservative;
        feeIndexRay = feeIdx;
        exitIndexRay = exitIdx;
        mgmtFeeBps = mgmtBps;
    }

    function accrueFees() external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function impairmentSource() external view returns (address) {
        return impairmentSrc;
    }

    function currentExchangeRate() external view returns (uint256) {
        return realizedRate;
    }

    function previewRedeem(uint256) external view returns (uint256) {
        return conservativeRate;
    }

    function convertToAssets(uint256 shares) external view returns (uint256) {
        return Math.mulDiv(shares, realizedRate, 1e24);
    }

    function accountingIndices() external view returns (uint256, uint256) {
        return (feeIndexRay, exitIndexRay);
    }

    function managementFeeBps() external view returns (uint16) {
        return mgmtFeeBps;
    }

    function allowance(address owner, address spender) external view returns (uint256) {
        return allowances[owner][spender];
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowances[msg.sender][spender] = amount;
        return true;
    }
}

/// @dev Minimal mock redemption queue for differential testing of `YieldNetworkVaultMath.executeWithdraw`.
contract DiffYnQueue {
    uint256 public minRedemption = 100e18;
    uint256 public nextReqId = 1;

    function minRedemptionValue() external view returns (uint256) {
        return minRedemption;
    }

    function requestRedeem(uint256) external returns (uint256 id) {
        id = nextReqId++;
    }
}

/// @title LeanMathDifferential
/// @notice Differential fuzz suite binding the exact Lean 4 models in `formal/lean/ForestRoadMath/`
///         against unmodified compiled Solidity bytecode across `AccrualCeiling`, `AccrualMath`,
///         `AccrualIndex`, `CivilDate30360`, `VaultFeeMath`, `LossProtectionLib`, and `YieldNetworkVaultMath`.
contract LeanMathDifferential is Test {
    using AccrualIndex for AccrualIndex.Index;

    uint256 private constant PRECISION = 1e27;
    uint256 private constant SHARE_UNIT = 1e24;
    uint256 private constant VIRTUAL_SHARES = 1e6;
    uint256 private constant WAD = 1e18;
    uint256 private constant USDC_TO_WAD = 1e12;

    AccrualIndex.Index private diffIndex;
    SUSDfr.SUSDfrStorage private vaultStorage;
    DiffLossToken private diffToken;
    DiffLossSource private diffLossSource;
    DiffZeroImpairmentSource private diffZeroImp;
    DiffYnSUSDfr private diffSusdfr;
    DiffYnQueue private diffQueue;

    function setUp() public {
        diffToken = new DiffLossToken();
        diffLossSource = new DiffLossSource();
        diffZeroImp = new DiffZeroImpairmentSource();
        diffSusdfr = new DiffYnSUSDfr();
        diffSusdfr.setImpairmentSource(address(diffZeroImp));
        diffQueue = new DiffYnQueue();
    }

    function invokeLossSync(address token, address controller, uint256 supply, uint256 virtualShares, uint256 shareUnit)
        external
    {
        LossProtectionLib.sync(vaultStorage, token, controller, supply, virtualShares, shareUnit);
    }

    // =========================================================================
    // 1. Lean `AccrualCeiling.lean` vs Solidity `AccrualCeiling.pik` & `AccrualMath`
    // =========================================================================

    function _leanPowMulUp(uint256 ceiling, uint256 factor, uint64 exp) private pure returns (uint256) {
        if (exp == 0) return ceiling;
        uint256 c = (exp & 1) != 0 ? Math.mulDiv(ceiling, factor, PRECISION, Math.Rounding.Ceil) : ceiling;
        uint64 e = exp >> 1;
        if (e == 0) return c;
        return _leanPowMulUp(c, Math.mulDiv(factor, factor, PRECISION, Math.Rounding.Ceil), e);
    }

    struct PikFuzzInput {
        uint64 faceUsdc;
        uint64 frozenUsdc;
        uint16 rateBps;
        uint8 periods;
        uint32 intervalDays;
        uint32 stubDays;
        uint64 migrationCarryUnits;
        bool thirty360;
        bool useUsdcScale;
        bool use365Year;
        bool singlePeriodZeroNextCap;
    }

    function _leanPikCeiling(AccrualCeiling.Terms memory p) private pure returns (uint256) {
        if (p.rateBps == 0) return p.face;
        uint64 firstEnd = p.nextCapitalization == 0 ? p.maturity : p.nextCapitalization;
        uint256 denom = 10_000 * p.yearSeconds;
        uint256 firstDuration = uint256(firstEnd - p.at) + (p.thirty360 ? 2 days : 0);
        uint256 firstUnits =
            Math.mulDiv(p.frozenBasis, uint256(p.rateBps) * firstDuration, denom * p.scale, Math.Rounding.Ceil);
        uint256 leanCeil = p.face + firstUnits * p.scale;
        uint64 remaining = p.maturity - firstEnd;
        uint64 count = uint64(
            (uint256(remaining) + (p.thirty360 && p.paymentInterval % 30 days == 0 ? 2 days : 0)) / p.paymentInterval
        );
        if (count != 0) {
            uint256 factor =
                PRECISION + Math.mulDiv(uint256(p.rateBps) * p.paymentInterval, PRECISION, denom, Math.Rounding.Ceil);
            leanCeil = _leanPowMulUp(leanCeil, factor, count);
            if (p.thirty360) {
                uint64 febExp = uint64(1 + uint256(remaining) / 365 days);
                uint256 febFactor =
                    PRECISION + Math.mulDiv(uint256(p.rateBps) * 2 days, PRECISION, denom, Math.Rounding.Ceil);
                leanCeil = _leanPowMulUp(leanCeil, febFactor, febExp);
            }
        }
        uint64 stubRem = remaining % p.paymentInterval;
        uint256 stubDur = remaining == 0 ? 0 : (p.thirty360 ? uint256(stubRem) + 2 days : uint256(stubRem));
        return leanCeil + Math.mulDiv(leanCeil, uint256(p.rateBps) * stubDur, denom, Math.Rounding.Ceil);
    }

    function testFuzz_lean_accrualCeiling_pik_exactAndSound(PikFuzzInput memory f) public pure {
        uint64 nPeriods = f.singlePeriodZeroNextCap ? 0 : uint64(bound(f.periods, 0, 24));
        uint64 interval = uint64(bound(f.intervalDays, 7, 90)) * 1 days;
        uint64 stub =
            f.singlePeriodZeroNextCap ? 0 : uint64(bound(f.stubDays, 0, uint256(interval / 1 days) - 1)) * 1 days;
        uint64 atTs = 1_750_000_000;
        uint64 firstEnd = atTs + interval;
        uint256 yearSecs = (!f.thirty360 && f.use365Year) ? 365 days : 360 days;

        AccrualCeiling.Terms memory p = AccrualCeiling.Terms({
            face: bound(uint256(f.faceUsdc), 1e6, 50_000_000e6) * 1e12,
            frozenBasis: bound(uint256(f.frozenUsdc), 1e6, 50_000_000e6) * 1e12,
            scale: f.useUsdcScale ? 1e12 : 1,
            yearSeconds: yearSecs,
            rateBps: uint16(bound(f.rateBps, 0, 2_500)),
            at: atTs,
            nextCapitalization: f.singlePeriodZeroNextCap ? 0 : firstEnd,
            paymentInterval: interval,
            maturity: firstEnd + nPeriods * interval + stub,
            thirty360: f.thirty360
        });

        uint256 solCeiling = AccrualCeiling.pik(p);

        // 1. Bit-exact differential equivalence between Lean model and Solidity `AccrualCeiling.pik`
        assertEq(solCeiling, _leanPikCeiling(p), "Lean pikCeiling diverges from Solidity AccrualCeiling.pik");

        // 2. Empirical actual multi-period compounding (including arbitrary migration carry x0) <= solCeiling
        uint256 denom = 10_000 * p.yearSeconds;
        uint256 x0 = uint256(f.migrationCarryUnits);
        uint256 firstActualUnits =
            ((x0 + p.frozenBasis * (uint256(p.rateBps) * uint256(interval))) / denom) / p.scale - (x0 / denom) / p.scale;
        uint256 actualBal = p.face + firstActualUnits * p.scale;
        for (uint64 i = 0; i < nPeriods; ++i) {
            actualBal +=
                AccrualMath.periodAmount(actualBal, p.rateBps, interval, p.yearSeconds, p.scale, type(uint256).max);
        }
        uint256 stubInt = AccrualMath.earnedInterest(actualBal, p.rateBps, stub, p.yearSeconds);
        assertLe(actualBal + stubInt, solCeiling, "Actual compounded PIK balance exceeded AccrualCeiling.pik");
    }

    struct CalendarPikInput {
        uint32 startDayRaw;
        uint32 firstSpanDaysRaw;
        uint32 subDayRemRaw;
        uint8 monthsRaw;
        uint8 extraDaysRaw;
        uint8 cadenceMonthsIdx;
        uint64 faceUsdc;
        uint16 rateBps;
        bool useUsdcScale;
    }

    function _checkCalendarScheduleBound(AccrualCeiling.Terms memory p) private pure {
        uint256 solCeiling = AccrualCeiling.pik(p);
        assertEq(solCeiling, _leanPikCeiling(p), "Lean pikCeiling diverges on real calendar-month schedule");

        uint8 anchor = CivilDate30360.anchorDayOf(p.nextCapitalization);
        uint64 firstNom = CivilDate30360.us30360Seconds(p.at, p.nextCapitalization);
        uint256 actualBal =
            p.face + AccrualMath.periodAmount(p.face, p.rateBps, firstNom, 360 days, p.scale, type(uint256).max);

        uint64 cur = p.nextCapitalization;
        while (true) {
            uint64 nxt = CivilDate30360.nextDate(cur, p.paymentInterval, p.maturity, anchor);
            if (nxt == 0) break;
            uint64 nom = CivilDate30360.us30360Seconds(cur, nxt);
            actualBal += AccrualMath.periodAmount(actualBal, p.rateBps, nom, 360 days, p.scale, type(uint256).max);
            cur = nxt;
        }
        uint64 stubNom = CivilDate30360.us30360Seconds(cur, p.maturity);
        uint256 stubInt = AccrualMath.earnedInterest(actualBal, p.rateBps, stubNom, 360 days);
        assertLe(actualBal + stubInt, solCeiling, "Real US 30/360 calendar-month schedule exceeded AccrualCeiling.pik");
    }

    function testFuzz_lean_accrualCeiling_pik_realCalendarMonthSchedule(CalendarPikInput memory f) public pure {
        uint64 startDay = uint64(bound(f.startDayRaw, 18_000, 30_000)); // ~2019..2052 UTC
        uint64 firstSpan = uint64(bound(f.firstSpanDaysRaw, 1, 60));
        uint64 subDayRem = uint64(bound(f.subDayRemRaw, 0, 86_399));
        uint64 atTs = startDay * 86_400 + subDayRem;
        uint64 firstEnd = (startDay + firstSpan) * 86_400 + subDayRem;

        uint64 cadenceMonths = (f.cadenceMonthsIdx % 3 == 0) ? 1 : ((f.cadenceMonthsIdx % 3 == 1) ? 3 : 6);
        uint64 interval = cadenceMonths * 30 days;
        uint64 maturity =
            firstEnd + uint64(bound(f.monthsRaw, 0, 18)) * interval + uint64(bound(f.extraDaysRaw, 0, 35)) * 1 days;
        uint256 face = bound(uint256(f.faceUsdc), 1e6, 50_000_000e6) * 1e12;

        _checkCalendarScheduleBound(
            AccrualCeiling.Terms({
                face: face,
                frozenBasis: face,
                scale: f.useUsdcScale ? 1e12 : 1,
                yearSeconds: 360 days,
                rateBps: uint16(bound(f.rateBps, 0, 2_500)),
                at: atTs,
                nextCapitalization: firstEnd,
                paymentInterval: interval,
                maturity: maturity,
                thirty360: true
            })
        );
    }

    /// @notice Explicit regression test for the multi-31-day-month calendar schedule (`2025-03-31 -> 2025-08-30`)
    ///         where `remaining = 152 days`, `count = 5`, and `actualStubDur = 30 days > remaining % 30 days = 2 days`
    ///         is absorbed by the unused 5th compounding step (proved algebraically in `AccrualCeiling.lean`).
    function test_lean_accrualCeiling_pik_march31ToAug30_regression() public pure {
        uint64 atTs = uint64(CivilDate30360.daysFromCivil(2025, 2, 28) * 86_400);
        uint64 firstEnd = uint64(CivilDate30360.daysFromCivil(2025, 3, 31) * 86_400);
        uint64 maturity = uint64(CivilDate30360.daysFromCivil(2025, 8, 30) * 86_400);
        _checkCalendarScheduleBound(
            AccrualCeiling.Terms({
                face: 10_000_000e18,
                frozenBasis: 10_000_000e18,
                scale: 1e12,
                yearSeconds: 360 days,
                rateBps: 1_800,
                at: atTs,
                nextCapitalization: firstEnd,
                paymentInterval: 30 days,
                maturity: maturity,
                thirty360: true
            })
        );
    }

    // =========================================================================
    // 2. Lean `CivilDate30360` US 30/360 & Bilinear Sub-Day vs Solidity Bytecode
    //    (Independent Lean calendar, leap-year, EOM, and 30/360 formulas; every
    //    decoded `(y, m, d)` epoch day is inverse-verified via `_leanGregorianDaySince1970`)
    // =========================================================================

    function _leanIsLeapYear(uint256 y) private pure returns (bool) {
        return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
    }

    function _leanDaysInMonth(uint256 y, uint256 m) private pure returns (uint256) {
        if (m == 2) return _leanIsLeapYear(y) ? 29 : 28;
        if (m == 4 || m == 6 || m == 9 || m == 11) return 30;
        return 31;
    }

    function _leanIsEndOfFeb(uint256 y, uint256 m, uint256 d) private pure returns (bool) {
        return m == 2 && d == (_leanIsLeapYear(y) ? 29 : 28);
    }

    function _leanMonthOffset(bool leap, uint256 m) private pure returns (uint256) {
        if (m == 1) return 0;
        if (m == 2) return 31;
        if (m == 3) return leap ? 60 : 59;
        if (m == 4) return leap ? 91 : 90;
        if (m == 5) return leap ? 121 : 120;
        if (m == 6) return leap ? 152 : 151;
        if (m == 7) return leap ? 182 : 181;
        if (m == 8) return leap ? 213 : 212;
        if (m == 9) return leap ? 244 : 243;
        if (m == 10) return leap ? 274 : 273;
        if (m == 11) return leap ? 305 : 304;
        return leap ? 335 : 334;
    }

    function _leanGregorianDaySince1970(uint256 y, uint256 m, uint256 d) private pure returns (uint256 total) {
        for (uint256 yr = 1970; yr < y; ++yr) {
            total += _leanIsLeapYear(yr) ? 366 : 365;
        }
        total += _leanMonthOffset(_leanIsLeapYear(y), m) + (d - 1);
    }

    function _leanUs30360Days(uint256 y1, uint256 m1, uint256 d1, uint256 y2, uint256 m2, uint256 d2)
        private
        pure
        returns (uint256)
    {
        bool eom1 = _leanIsEndOfFeb(y1, m1, d1);
        bool eom2 = _leanIsEndOfFeb(y2, m2, d2);
        uint256 d2a = (eom1 && eom2) ? 30 : d2;
        uint256 d1a = (eom1 || d1 == 31) ? 30 : d1;
        uint256 d2b = (d2a == 31 && d1a == 30) ? 30 : d2a;
        uint256 startTotal = 360 * y1 + 30 * m1 + d1a;
        uint256 endTotal = 360 * y2 + 30 * m2 + d2b;
        return endTotal > startTotal ? endTotal - startTotal : 0;
    }

    function _leanUs30360DaysFromEpochDays(uint256 z1, uint256 z2) private pure returns (uint256) {
        (uint256 y1, uint256 m1, uint256 d1) = CivilDate30360.civilFromDays(z1);
        (uint256 y2, uint256 m2, uint256 d2) = CivilDate30360.civilFromDays(z2);
        assertEq(_leanGregorianDaySince1970(y1, m1, d1), z1, "Gregorian inverse check failed for z1");
        assertEq(_leanGregorianDaySince1970(y2, m2, d2), z2, "Gregorian inverse check failed for z2");
        return _leanUs30360Days(y1, m1, d1, y2, m2, d2);
    }

    function testFuzz_lean_civilDate30360_exactAndTwoDayBound(
        uint32 startDayRaw,
        uint32 spanDaysRaw,
        uint32 startRemRaw,
        uint32 endRemRaw
    ) public pure {
        uint64 startDay = uint64(bound(startDayRaw, 0, 80_000));
        uint64 spanDays = uint64(bound(spanDaysRaw, 0, 4_000));
        uint64 endDay = startDay + spanDays;
        uint64 startRem = uint64(bound(startRemRaw, 0, 86_399));
        uint64 endRem = spanDays == 0 ? uint64(bound(endRemRaw, startRem, 86_399)) : uint64(bound(endRemRaw, 0, 86_399));

        {
            (uint256 y1, uint256 m1, uint256 d1) = CivilDate30360.civilFromDays(startDay);
            (uint256 y2, uint256 m2, uint256 d2) = CivilDate30360.civilFromDays(endDay);
            assertEq(CivilDate30360.isLeapYear(y1), _leanIsLeapYear(y1));
            assertEq(CivilDate30360.daysInMonth(y1, m1), _leanDaysInMonth(y1, m1));
            assertEq(CivilDate30360.isEndOfFeb(y1, m1, d1), _leanIsEndOfFeb(y1, m1, d1));
            assertEq(CivilDate30360.isEndOfFeb(y2, m2, d2), _leanIsEndOfFeb(y2, m2, d2));
            assertEq(_leanGregorianDaySince1970(y1, m1, d1), uint256(startDay), "Gregorian epoch day1 mismatch");
            assertEq(_leanGregorianDaySince1970(y2, m2, d2), uint256(endDay), "Gregorian epoch day2 mismatch");

            uint256 solDays = CivilDate30360.us30360Days(startDay, endDay);
            assertEq(solDays, _leanUs30360Days(y1, m1, d1, y2, m2, d2), "Lean us30360Days diverges from Solidity");
            assertLe(solDays, uint256(spanDays) + 2, "us30360Days violated +2 excess bound");
        }

        uint64 sTs = startDay * 86_400 + startRem;
        uint64 eTs = endDay * 86_400 + endRem;
        uint64 solSec = CivilDate30360.us30360Seconds(sTs, eTs);

        uint256 leanSec;
        if (sTs == eTs) {
            leanSec = 0;
        } else {
            // Exact Lean `bilinearNominalSeconds` using independent `_leanUs30360DaysFromEpochDays`:
            uint256 f0 = (86_400 - uint256(endRem)) * _leanUs30360DaysFromEpochDays(startDay, endDay)
                + uint256(endRem) * _leanUs30360DaysFromEpochDays(startDay, endDay + 1);
            uint256 f1 = (86_400 - uint256(endRem))
                * (startDay + 1 <= endDay ? _leanUs30360DaysFromEpochDays(startDay + 1, endDay) : 0)
                + uint256(endRem) * _leanUs30360DaysFromEpochDays(startDay + 1, endDay + 1);
            // Note: on same-day `startDay == endDay`, Solidity `us30360Seconds` takes the fast branch
            // `d00 = 0`, `d01 = us30360Days(z, z+1)`, so nominal seconds = (endRem - startRem) * d01.
            if (startDay == endDay) {
                leanSec = uint256(endRem - startRem) * _leanUs30360DaysFromEpochDays(startDay, startDay + 1);
            } else {
                leanSec = ((86_400 - uint256(startRem)) * f0 + uint256(startRem) * f1) / 86_400;
            }
        }

        assertEq(uint256(solSec), leanSec, "Lean bilinearNominalSeconds diverges from Solidity");
        assertLe(uint256(solSec), uint256(eTs - sTs) + 2 days, "us30360Seconds violated +2 days bound");
    }

    // =========================================================================
    // 3. Lean `AccrualIndex.closeSegment` Exactness vs Solidity Bytecode
    // =========================================================================

    function testFuzz_lean_accrualIndex_closeSegment_exact(
        uint128 amount,
        uint32 durationRaw,
        uint64 startTs,
        uint96 initRemRaw
    ) public {
        uint64 duration = uint64(bound(durationRaw, 1, 365 days));
        startTs = uint64(bound(startTs, 0, type(uint64).max - duration));
        uint256 initRem = bound(uint256(initRemRaw), 0, PRECISION - 1);

        diffIndex.initialize(startTs);
        diffIndex.remainder = initRem;
        AccrualIndex.Rate memory r = AccrualIndex.rateFor(amount, duration);
        diffIndex.addRate(r, startTs);
        diffIndex.closeSegment(amount, duration, startTs + duration);

        assertEq(diffIndex.accrued, uint256(amount), "AccrualIndex.closeSegment failed exact amount recovery");
        assertEq(diffIndex.remainder, initRem, "AccrualIndex.closeSegment altered initial remainder");
        assertEq(diffIndex.rate.whole, 0);
        assertEq(diffIndex.rate.fraction, 0);
    }

    // =========================================================================
    // 4. Lean `VaultFeeHWM.lean` vs Solidity `VaultFeeMath` & `LossProtectionLib`
    // =========================================================================

    struct FeeCalcFuzzInput {
        uint96 supplyRaw;
        uint96 markedRaw;
        uint96 perfMarkedRaw;
        uint96 hwmRaw;
        uint32 elapsedRaw;
        uint16 mgmtFeeBpsRaw;
        uint16 perfFeeBpsRaw;
        uint8 edgeSelector;
    }

    function _leanCalculateFees(VaultFeeMath.Inputs memory p, uint256 mgmtAssets)
        private
        pure
        returns (VaultFeeMath.Calculation memory out)
    {
        out.elapsed = p.elapsed;
        if (p.supply == 0) return out;
        uint256 baseEff = p.supply + p.virtualShares;
        uint256 mgmtAssetsEff = p.markedAssets == 0 ? 0 : mgmtAssets;
        out.managementAssets = mgmtAssetsEff;
        if (mgmtAssetsEff != 0) {
            out.managementShares =
                Math.mulDiv(mgmtAssetsEff, baseEff, p.markedAssets + 1 - mgmtAssetsEff, Math.Rounding.Floor);
        }
        if (p.highWaterMark == 0) return out;
        uint256 supplyAfterMgmt = baseEff + out.managementShares;
        uint256 netPerfAssets =
            Math.mulDiv(p.performanceMarkedAssets + 1, baseEff, supplyAfterMgmt, Math.Rounding.Floor);
        uint256 hurdleAssets = Math.mulDiv(p.highWaterMark, baseEff, p.shareUnit, Math.Rounding.Ceil);
        if (netPerfAssets <= hurdleAssets) return out;
        out.profitAssets = netPerfAssets - hurdleAssets;
        out.performanceAssets = Math.mulDiv(out.profitAssets, p.performanceFeeBps, Config.BPS, Math.Rounding.Floor);
        uint256 totalFeeShares = Math.mulDiv(
            mgmtAssetsEff + out.performanceAssets,
            baseEff,
            p.markedAssets + 1 - (mgmtAssetsEff + out.performanceAssets),
            Math.Rounding.Floor
        );
        out.performanceShares = totalFeeShares - out.managementShares;
    }

    function testFuzz_lean_vaultFeeMath_calculate_exact(FeeCalcFuzzInput memory f) public pure {
        uint8 mode = f.edgeSelector % 8;
        uint256 marked = (mode == 1) ? 0 : bound(uint256(f.markedRaw), 1e18, 1_000_000_000e18);
        VaultFeeMath.Inputs memory inp = VaultFeeMath.Inputs({
            supply: (mode == 0) ? 0 : bound(uint256(f.supplyRaw), 1e18, 1_000_000_000e18),
            markedAssets: marked,
            // Live sUSDfr enforces `performanceMarkedAssets <= markedAssets` (excluding junior credit).
            performanceMarkedAssets: marked == 0 ? 0 : bound(uint256(f.perfMarkedRaw), 0, marked),
            highWaterMark: (mode == 2) ? 0 : bound(uint256(f.hwmRaw), 1e12, 10e18),
            elapsed: bound(uint256(f.elapsedRaw), 0, 365 days),
            virtualShares: VIRTUAL_SHARES,
            shareUnit: SHARE_UNIT,
            managementFeeBps: uint16(bound(f.mgmtFeeBpsRaw, 0, 500)),
            performanceFeeBps: uint16(bound(f.perfFeeBpsRaw, 0, 5_000))
        });

        VaultFeeMath.Calculation memory solCalc = VaultFeeMath.calculate(inp);
        uint256 precomputedMgmt = (inp.managementFeeBps != 0 && inp.elapsed != 0 && inp.markedAssets != 0)
            ? VaultFeeMath.managementFeeAssets(inp.markedAssets, inp.managementFeeBps, inp.elapsed)
            : 0;
        VaultFeeMath.Calculation memory expCalc = _leanCalculateFees(inp, precomputedMgmt);

        assertEq(solCalc.managementAssets, expCalc.managementAssets, "managementAssets mismatch vs Lean");
        assertEq(solCalc.managementShares, expCalc.managementShares, "managementShares mismatch vs Lean");
        assertEq(solCalc.profitAssets, expCalc.profitAssets, "profitAssets mismatch vs Lean");
        assertEq(solCalc.performanceAssets, expCalc.performanceAssets, "performanceAssets mismatch vs Lean");
        assertEq(solCalc.performanceShares, expCalc.performanceShares, "performanceShares mismatch vs Lean");
        assertLe(solCalc.performanceAssets * Config.BPS, solCalc.profitAssets * uint256(inp.performanceFeeBps));
    }

    function _leanAdjustForAssetFlowHwm(VaultFeeMath.Flow memory fl) private pure returns (uint256) {
        uint256 hurdleAfter;
        if (fl.increase) {
            hurdleAfter = fl.hurdleBefore + fl.assets;
        } else {
            uint256 assetCarry = fl.assets >= fl.hurdleBefore ? 0 : fl.hurdleBefore - fl.assets;
            uint256 proRataCarry = Math.mulDiv(
                fl.hurdleBefore,
                fl.supplyAfter + fl.virtualShares,
                fl.supplyBefore + fl.virtualShares,
                Math.Rounding.Ceil
            );
            hurdleAfter = Math.max(assetCarry, proRataCarry);
        }
        uint256 adjusted = Math.mulDiv(hurdleAfter, fl.shareUnit, fl.supplyAfter + fl.virtualShares, Math.Rounding.Ceil);
        uint256 effMarked = fl.markedAssets > fl.uncheckpointedGain ? fl.markedAssets - fl.uncheckpointedGain : 0;
        uint256 currentRate =
            Math.mulDiv(fl.shareUnit, effMarked + 1, fl.supplyAfter + fl.virtualShares, Math.Rounding.Ceil);
        return Math.max(adjusted, currentRate);
    }

    function _runAndCompareVaultFlow(VaultFeeMath.Flow memory fl, string memory errMsg) private returns (uint256) {
        VaultFeeMath.adjustForAssetFlow(vaultStorage, fl);
        uint256 solHwm = vaultStorage.highWaterMark;
        assertEq(solHwm, _leanAdjustForAssetFlowHwm(fl), errMsg);
        return solHwm;
    }

    struct FlowFuzzInput {
        uint96 supplyRaw;
        uint96 markedRaw;
        uint96 hwmRaw;
        uint16 perfFeeBpsRaw;
        uint96 flowAssetsRaw;
        uint96 flowSharesRaw;
        uint96 uncheckpointedGainRaw;
        uint96 lossCreditRaw;
        bool zeroSupplyLossSync;
    }

    function _assertZeroPerfProfit(uint256 supply, uint256 marked, uint256 hwm, uint16 perfFeeBps) private pure {
        VaultFeeMath.Calculation memory postDepCalc = VaultFeeMath.calculate(
            VaultFeeMath.Inputs({
                supply: supply,
                markedAssets: marked,
                performanceMarkedAssets: marked,
                highWaterMark: hwm,
                elapsed: 0,
                virtualShares: VIRTUAL_SHARES,
                shareUnit: SHARE_UNIT,
                managementFeeBps: 0,
                performanceFeeBps: perfFeeBps
            })
        );
        assertEq(postDepCalc.profitAssets, 0, "Spurious performance profit immediately after deposit");
    }

    struct FlowState {
        uint256 supply;
        uint256 marked;
        uint256 hwm;
        uint256 flowAssets;
        uint256 flowShares;
        uint256 uncheckpointedGain;
        uint256 supplyAfterW;
        uint256 markedAfterW;
        uint256 hwmAfterW;
        uint256 supplyAfterD;
        uint256 markedAfterD;
        uint256 hwmAfterDep;
    }

    function testFuzz_lean_vaultFeeMath_flows_and_lossProtection_exact(FlowFuzzInput memory f) public {
        FlowState memory st;
        st.supply = bound(uint256(f.supplyRaw), 1e18, 1_000_000_000e18);
        st.marked = bound(uint256(f.markedRaw), 1e18, 1_000_000_000e18);
        st.hwm = bound(uint256(f.hwmRaw), 1e12, 10e18);
        st.flowAssets = bound(uint256(f.flowAssetsRaw), 1, 100_000_000e18);
        st.flowShares = bound(uint256(f.flowSharesRaw), 1, st.supply / 2);
        st.uncheckpointedGain = bound(uint256(f.uncheckpointedGainRaw), 0, 100_000_000e18);

        // 4a. `adjustForAssetFlow` withdraw: bit-exact Lean match (with nonzero uncheckpointedGain) + HWM non-decrease
        vaultStorage.highWaterMark = st.hwm;
        st.supplyAfterW = st.supply - st.flowShares;
        st.markedAfterW = st.marked > st.flowAssets ? st.marked - st.flowAssets : 0;
        st.hwmAfterW = _runAndCompareVaultFlow(
            VaultFeeMath.Flow({
                increase: false,
                assets: st.flowAssets,
                hurdleBefore: Math.mulDiv(st.hwm, st.supply + VIRTUAL_SHARES, SHARE_UNIT, Math.Rounding.Ceil),
                supplyBefore: st.supply,
                supplyAfter: st.supplyAfterW,
                markedAssets: st.markedAfterW,
                uncheckpointedGain: st.uncheckpointedGain,
                virtualShares: VIRTUAL_SHARES,
                shareUnit: SHARE_UNIT
            }),
            "Lean adjustForAssetFlowHwm(withdraw) diverges from Solidity"
        );
        assertGe(st.hwmAfterW, st.hwm, "Withdraw lowered per-share HWM");

        // 4b. `adjustForAssetFlow` deposit: bit-exact Lean match (nonzero uncheckpointedGain), plus zero-gain no-fee check
        uint256 hurdleBeforeDep =
            Math.mulDiv(st.hwmAfterW, st.supplyAfterW + VIRTUAL_SHARES, SHARE_UNIT, Math.Rounding.Ceil);
        st.supplyAfterD = st.supplyAfterW + st.flowShares;
        st.markedAfterD = st.markedAfterW + st.flowAssets;
        _runAndCompareVaultFlow(
            VaultFeeMath.Flow({
                increase: true,
                assets: st.flowAssets,
                hurdleBefore: hurdleBeforeDep,
                supplyBefore: st.supplyAfterW,
                supplyAfter: st.supplyAfterD,
                markedAssets: st.markedAfterD,
                uncheckpointedGain: st.uncheckpointedGain,
                virtualShares: VIRTUAL_SHARES,
                shareUnit: SHARE_UNIT
            }),
            "Lean adjustForAssetFlowHwm(deposit) diverges from Solidity"
        );
        vaultStorage.highWaterMark = st.hwmAfterW;
        st.hwmAfterDep = _runAndCompareVaultFlow(
            VaultFeeMath.Flow({
                increase: true,
                assets: st.flowAssets,
                hurdleBefore: hurdleBeforeDep,
                supplyBefore: st.supplyAfterW,
                supplyAfter: st.supplyAfterD,
                markedAssets: st.markedAfterD,
                uncheckpointedGain: 0,
                virtualShares: VIRTUAL_SHARES,
                shareUnit: SHARE_UNIT
            }),
            "Lean adjustForAssetFlowHwm(deposit zero-gain) diverges from Solidity"
        );
        assertGe(st.hwmAfterDep * (st.supplyAfterD + VIRTUAL_SHARES), (hurdleBeforeDep + st.flowAssets) * SHARE_UNIT);
        _assertZeroPerfProfit(
            st.supplyAfterD, st.markedAfterD, st.hwmAfterDep, uint16(bound(f.perfFeeBpsRaw, 0, 5_000))
        );

        // 4c. `LossProtectionLib.sync`: exact Lean match for BOTH supply > 0 AND supply == 0
        uint256 lossCredit = bound(uint256(f.lossCreditRaw), 0, 100_000_000e18);
        diffLossSource.setCounter(lossCredit);
        uint256 syncSupply = f.zeroSupplyLossSync ? 0 : st.supplyAfterD;
        diffLossSource.callSync(
            address(this), address(diffToken), address(diffLossSource), syncSupply, VIRTUAL_SHARES, SHARE_UNIT
        );
        uint256 expectedSyncHwm = syncSupply == 0
            ? st.hwmAfterDep
            : st.hwmAfterDep + Math.mulDiv(lossCredit, SHARE_UNIT, syncSupply + VIRTUAL_SHARES, Math.Rounding.Ceil);
        assertEq(vaultStorage.highWaterMark, expectedSyncHwm, "LossProtectionLib.sync diverges from Lean model");
    }

    // =========================================================================
    // 5. Lean `YieldNetworkAccounting.lean` vs Solidity `YieldNetworkVaultMath`
    // =========================================================================

    function _leanFloorFactorAt(uint64 launchAt, uint64 ts) private pure returns (uint256) {
        if (launchAt == 0 || ts <= launchAt) return 0;
        uint64 t1 = launchAt + 30 days;
        uint64 t2 = t1 + 30 days;
        uint64 t3 = launchAt + 90 days;
        uint256 w;
        if (ts >= t3) {
            w = uint256(30 days) * 1400 + uint256(30 days) * 1300 + uint256(30 days) * 1200;
        } else if (ts <= t1) {
            w = uint256(ts - launchAt) * 1400;
        } else if (ts <= t2) {
            w = uint256(30 days) * 1400 + uint256(ts - t1) * 1300;
        } else {
            w = uint256(30 days) * 1400 + uint256(30 days) * 1300 + uint256(ts - t2) * 1200;
        }
        return Math.mulDiv(WAD, w, 10_000 * 365 days);
    }

    function testFuzz_lean_yieldNetwork_floorFactorAt_exact(uint64 launchAtRaw, uint64 dt1Raw, uint64 dt2Raw)
        public
        pure
    {
        uint64 launchAt = uint64(bound(launchAtRaw, 1, type(uint64).max - 120 days));
        uint64 dt1 = uint64(bound(dt1Raw, 0, 110 days));
        uint64 dt2 = uint64(bound(dt2Raw, dt1, 110 days));
        uint256 maxFloor = YieldNetworkVaultMath.computeMaxFloorFactor();

        uint256 sol1 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + dt1);
        uint256 sol2 = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + dt2);
        assertEq(sol1, _leanFloorFactorAt(launchAt, launchAt + dt1));
        assertEq(sol2, _leanFloorFactorAt(launchAt, launchAt + dt2));
        assertLe(sol1, sol2);
        assertLe(sol2, maxFloor);
    }

    struct DiffYnTotals {
        uint256 totalPrincipal;
        uint256 totalShares;
        uint256 totalProduct36;
        uint256 totalStoredOwed;
    }

    struct DiffYnUserInput {
        address addr;
        uint64 principalUsdc;
        uint64 oldFactorRaw;
        uint64 prevActUsdc;
        int64 yieldPaidDeltaRaw;
    }

    int256 private constant DIFF_PEAK_YIELD = 5e17;

    function _seedDiffYnUser(
        YieldNetworkVaultMath.Layout storage $,
        DiffYnUserInput memory inp,
        uint256 currentFactor,
        DiffYnTotals memory totals
    ) private {
        uint256 p18 = bound(uint256(inp.principalUsdc), 100e6, 5_000_000e6) * USDC_TO_WAD;
        uint256 shares = p18 * 1e6;
        uint256 oldF = bound(uint256(inp.oldFactorRaw), 0, currentFactor);
        uint256 prevAct18 = bound(uint256(inp.prevActUsdc), 0, 500_000e6) * USDC_TO_WAD;
        uint256 cumReq18 = Math.mulDiv(p18, oldF, WAD) + 50_000e18;
        uint256 prevUnpaid18 = cumReq18 > prevAct18 ? cumReq18 - prevAct18 : 0;
        uint256 prevOwedUsdc = prevUnpaid18 / USDC_TO_WAD;
        // Heterogeneous per-user `yieldIndexPaid <= DIFF_PEAK_YIELD` matching protocol invariant `yieldIndexPaid <= maxAccNetYieldSeen`.
        int256 userYieldPaid = DIFF_PEAK_YIELD - int256(bound(int256(inp.yieldPaidDeltaRaw), 0, 4e17));

        YieldNetworkVaultMath.UserAccount storage u = $.users[inp.addr];
        u.activePrincipal18 = p18;
        u.activeShares = shares;
        u.cumReq18 = cumReq18;
        u.cumActSigned18 = int256(prevAct18);
        u.floorFactorPaid = oldF;
        u.yieldIndexPaid = userYieldPaid;
        u.owedUsdcSnapshot = prevOwedUsdc;
        u.countedUnsettled = true;

        totals.totalPrincipal += p18;
        totals.totalShares += shares;
        totals.totalProduct36 += p18 * oldF;
        totals.totalStoredOwed += prevOwedUsdc;
    }

    function _initFinalizedDiffYn(YieldNetworkVaultMath.Layout storage $, uint256 currentFactor, int256 curYield)
        private
    {
        uint64 launchAt = 1_750_000_000;
        $.launchAt = launchAt;
        $.lastAccrualAt = launchAt + 90 days;
        $.rateRefAt = launchAt + 90 days;
        $.programFinalized = true;
        $.lossScaleWad = WAD;
        $.accScaledFloorFactor = currentFactor;
        $.accNetYieldPerShare = curYield;
        $.maxAccNetYieldSeen = DIFF_PEAK_YIELD;
        $.lastRate = WAD;
        $.lastObservedRate = WAD;
        $.lastConservativeRate = WAD;
        $.lastFeeIndexRay = PRECISION;
        $.lastExitIndexRay = PRECISION;
        vm.warp(launchAt + 90 days);
    }

    struct MultiUserFuzzInput {
        uint64[3] principalsUsdc;
        uint64[3] oldFactorsRaw;
        uint64[3] prevActUsdc;
        int64[3] userYieldPaidDeltaRaw;
        uint64 currentFactorRaw;
        int64 curYieldDeltaRaw;
    }

    function testFuzz_lean_yieldNetwork_multiUser_reservedSolvency(MultiUserFuzzInput memory f) public {
        uint256 maxFloor = YieldNetworkVaultMath.computeMaxFloorFactor();
        uint256 currentFactor = bound(uint256(f.currentFactorRaw), 1e15, maxFloor);
        int256 curYield = DIFF_PEAK_YIELD - int256(bound(int256(f.curYieldDeltaRaw), -2e17, 2e17));

        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        _initFinalizedDiffYn($, currentFactor, curYield);

        address[3] memory addrs = [address(0x1001), address(0x1002), address(0x1003)];
        DiffYnTotals memory totals;
        for (uint256 i = 0; i < 3; ++i) {
            _seedDiffYnUser(
                $,
                DiffYnUserInput({
                    addr: addrs[i],
                    principalUsdc: f.principalsUsdc[i],
                    oldFactorRaw: f.oldFactorsRaw[i],
                    prevActUsdc: f.prevActUsdc[i],
                    yieldPaidDeltaRaw: f.userYieldPaidDeltaRaw[i]
                }),
                currentFactor,
                totals
            );
        }

        $.totalActivePrincipal18 = totals.totalPrincipal;
        $.totalActiveShares = totals.totalShares;
        $.totalPrincipalFloorProduct36 = totals.totalProduct36;
        $.totalOwedShortfallUsdc = totals.totalStoredOwed;
        $.unsettledUserCount = 3;

        // 1. Live Solidity `reservedSubsidyObligationUsdc` matches Lean formula bit-for-bit
        uint256 solReserved =
            YieldNetworkVaultMath.reservedSubsidyObligationUsdc($, IsUSDfr(address(diffSusdfr)), maxFloor);
        int256 effectivePeak = curYield > DIFF_PEAK_YIELD ? curYield : DIFF_PEAK_YIELD;
        uint256 leanUnsettledUsdc =
            Math.ceilDiv(totals.totalPrincipal * currentFactor - totals.totalProduct36, WAD * USDC_TO_WAD);
        uint256 leanNegReserve = effectivePeak > curYield
            ? Math.ceilDiv(
                Math.mulDiv(totals.totalShares, uint256(effectivePeak - curYield), SHARE_UNIT, Math.Rounding.Ceil),
                USDC_TO_WAD
            )
            : 0;
        assertEq(
            solReserved,
            totals.totalStoredOwed + leanUnsettledUsdc + leanNegReserve + 3,
            "Lean reservedSubsidyObligationUsdc diverges from Solidity"
        );

        // 2. Settle all 3 users in live Solidity bytecode and confirm sum(owed) <= solReserved!
        uint256 sumSettledOwed;
        for (uint256 i = 0; i < 3; ++i) {
            YieldNetworkVaultMath.settleUserAt($, addrs[i], currentFactor);
            sumSettledOwed += $.users[addrs[i]].owedUsdcSnapshot;
        }
        assertLe(sumSettledOwed, solReserved, "Multi-user settled shortfall exceeded reservedSubsidyObligationUsdc");
    }

    struct CheckpointFuzzInput {
        uint32 elapsed1Raw;
        uint32 elapsed2Raw;
        uint64 rateRaw;
        uint64 feeIdxDropRaw;
        uint64 exitIdxGainRaw;
        uint16 mgmtFeeBpsRaw;
    }

    function _setupActiveDiffYn(YieldNetworkVaultMath.Layout storage $, CheckpointFuzzInput memory f, uint256 maxFloor)
        private
    {
        uint64 launchAt = 1_750_000_000;
        uint64 dt1 = uint64(bound(f.elapsed1Raw, 0, 45 days));
        uint64 dt2 = uint64(bound(f.elapsed2Raw, 0, 60 days));
        $.launchAt = launchAt;
        $.lastAccrualAt = launchAt + dt1;
        $.rateRefAt = launchAt + dt1;
        $.programFinalized = false;
        $.lossScaleWad = WAD;
        $.accScaledFloorFactor = YieldNetworkVaultMath.floorFactorAt(launchAt, maxFloor, launchAt + dt1);
        $.accNetYieldPerShare = 1e16;
        $.maxAccNetYieldSeen = 1e16;
        $.lastRate = WAD;
        $.lastObservedRate = WAD;
        $.lastConservativeRate = WAD;
        $.lastFeeIndexRay = PRECISION;
        $.lastExitIndexRay = PRECISION;
        $.lastMgmtFeeBps = 100;

        uint256 spotRate = bound(uint256(f.rateRaw), 7e17, 13e17);
        diffSusdfr.setSpot(
            spotRate,
            spotRate,
            PRECISION - bound(uint256(f.feeIdxDropRaw), 0, 5e25),
            PRECISION + bound(uint256(f.exitIdxGainRaw), 0, 5e25),
            uint16(bound(f.mgmtFeeBpsRaw, 0, 500))
        );
        vm.warp(launchAt + dt1 + dt2);
    }

    /// @notice Verifies active (non-finalized) `simulateGlobalCheckpoint == checkpointGlobal` equivalence
    ///         AND same-block stationary-spot idempotence against live Solidity bytecode.
    function testFuzz_lean_yieldNetwork_checkpoint_equivalence_and_idempotence(CheckpointFuzzInput memory f) public {
        uint256 maxFloor = YieldNetworkVaultMath.computeMaxFloorFactor();
        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        _setupActiveDiffYn($, f, maxFloor);

        // 1. `simulateGlobalCheckpoint` matches `checkpointGlobal` state transitions bit-for-bit
        YieldNetworkVaultMath.GlobalSim memory sim =
            YieldNetworkVaultMath.simulateGlobalCheckpoint($, IsUSDfr(address(diffSusdfr)), maxFloor);
        (uint256 cpFactor, uint256 cpEffRate) =
            YieldNetworkVaultMath.checkpointGlobal($, IsUSDfr(address(diffSusdfr)), maxFloor);

        assertEq(cpFactor, sim.scaledFactor, "checkpointGlobal factor != simulateGlobalCheckpoint");
        assertEq(cpEffRate, sim.effectiveRate, "checkpointGlobal effRate != simulateGlobalCheckpoint");
        assertEq($.accScaledFloorFactor, sim.scaledFactor);
        assertEq($.accNetYieldPerShare, sim.accNetYieldPerShare);
        assertEq($.lastAccrualAt, sim.lastAccrualAt);
        assertEq($.lossScaleWad, sim.lossScale);
        assertEq($.lastFeeIndexRay, sim.lastFeeIndexRay);
        assertEq($.lastExitIndexRay, sim.lastExitIndexRay);

        // 2. Stationary-spot idempotence: immediate second checkpoint at same timestamp changes nothing
        uint256 lossCountBefore = $.lossEvents.length;
        (uint256 cpFactor2, uint256 cpEffRate2) =
            YieldNetworkVaultMath.checkpointGlobal($, IsUSDfr(address(diffSusdfr)), maxFloor);

        assertEq(cpFactor2, cpFactor, "checkpointGlobal not idempotent on scaledFactor");
        assertEq(cpEffRate2, cpEffRate, "checkpointGlobal not idempotent on effectiveRate");
        assertEq(
            $.accNetYieldPerShare, sim.accNetYieldPerShare, "checkpointGlobal not idempotent on accNetYieldPerShare"
        );
        assertEq($.lossScaleWad, sim.lossScale, "checkpointGlobal not idempotent on lossScaleWad");
        assertEq($.lossEvents.length, lossCountBefore, "checkpointGlobal spuriously pushed lossEvent on replay");
    }

    struct RetireFuzzInput {
        uint64 principalUsdc;
        uint64 cumReqUsdc;
        int64 cumActUsdc;
        uint64 activeClaimedUsdc;
        uint64 exitedBeforeUsdc;
        uint16 exitBps;
        bool fullExit;
    }

    function _activeUnpaid18(uint256 cumReq, int256 cumActSigned, uint256 activeClaimed)
        private
        pure
        returns (uint256)
    {
        uint256 effAct = cumActSigned > 0 ? uint256(cumActSigned) : 0;
        uint256 totalRealized = effAct + activeClaimed;
        return cumReq > totalRealized ? cumReq - totalRealized : 0;
    }

    struct RetireState {
        uint256 p18;
        uint256 grossShares;
        uint256 cumReq;
        uint256 activeClaimed;
        int256 cumActSigned;
        uint256 exitedBefore;
        uint256 prevActiveUnpaid;
        uint256 sharesToExit;
    }

    function _assertRetireOutcome(YieldNetworkVaultMath.UserAccount storage u, RetireState memory st, bool fullExit)
        private
        view
    {
        if (fullExit) {
            assertEq(u.exitedShortfall18, st.exitedBefore + st.prevActiveUnpaid, "Full-exit exitedShortfall18 mismatch");
            assertEq(u.cumReq18, 0, "Full-exit cumReq18 not reset");
            assertEq(u.cumActSigned18, 0, "Full-exit cumActSigned18 not reset");
            assertEq(u.activeClaimed18, 0, "Full-exit activeClaimed18 not reset");
        } else if (st.cumActSigned > 0) {
            uint256 effAct = uint256(st.cumActSigned);
            uint256 totalRealized = effAct + st.activeClaimed;
            uint256 rawSurplus = totalRealized > st.cumReq ? totalRealized - st.cumReq : 0;
            uint256 matchedAct = effAct - rawSurplus;
            uint256 retiredMatched = Math.mulDiv(matchedAct, st.sharesToExit, st.grossShares);
            uint256 retiredOverhang = Math.mulDiv(rawSurplus, st.sharesToExit, st.grossShares);
            assertEq(u.cumReq18, st.cumReq - retiredMatched, "Partial-exit cumReq18 mismatch vs Lean");
            assertEq(
                u.cumActSigned18,
                int256(effAct) - int256(retiredMatched + retiredOverhang),
                "Partial-exit cumActSigned18 mismatch vs Lean"
            );
            assertEq(
                _activeUnpaid18(u.cumReq18, u.cumActSigned18, u.activeClaimed18),
                st.prevActiveUnpaid,
                "Partial-exit positive-yield altered unpaid shortfall"
            );
        } else if (st.cumActSigned < 0) {
            uint256 absNeg = uint256(-(st.cumActSigned + 1)) + 1;
            int256 expectedNeg = -int256(Math.mulDiv(absNeg, st.grossShares - st.sharesToExit, st.grossShares));
            assertEq(u.cumActSigned18, expectedNeg, "Partial-exit negative cumActSigned18 scaling mismatch");
            assertEq(u.cumReq18, st.cumReq, "Partial-exit negative branch altered cumReq18");
            assertEq(
                _activeUnpaid18(u.cumReq18, u.cumActSigned18, u.activeClaimed18),
                st.prevActiveUnpaid,
                "Partial-exit negative-yield altered unpaid shortfall"
            );
        } else {
            assertEq(u.cumReq18, st.cumReq);
            assertEq(u.cumActSigned18, 0);
        }
    }

    /// @notice Verifies `YieldNetworkVaultMath.executeWithdraw` (`_retireExitedYield`) bit-for-bit against
    ///         Lean `full_exit_retire_conserves_shortfall_exact` and `partial_exit_retire_positive_preserves_unpaid_exact`
    ///         across full exits, partial exits, positive/negative/zero `cumActSigned18`, and `activeClaimed18 <= cumReq18`.
    function testFuzz_lean_yieldNetwork_retireExitedYield_exact(RetireFuzzInput memory f) public {
        RetireState memory st;
        st.p18 = bound(uint256(f.principalUsdc), 1_000e6, 5_000_000e6) * USDC_TO_WAD;
        st.grossShares = st.p18 * 1e6;
        st.cumReq = bound(uint256(f.cumReqUsdc), 0, 500_000e6) * USDC_TO_WAD;
        st.activeClaimed = bound(uint256(f.activeClaimedUsdc) * USDC_TO_WAD, 0, st.cumReq);
        st.cumActSigned = int256(bound(int256(f.cumActUsdc), -500_000e6, 500_000e6)) * int256(USDC_TO_WAD);
        st.exitedBefore = bound(uint256(f.exitedBeforeUsdc), 0, 200_000e6) * USDC_TO_WAD;
        st.prevActiveUnpaid = _activeUnpaid18(st.cumReq, st.cumActSigned, st.activeClaimed);
        st.sharesToExit =
            f.fullExit ? st.grossShares : Math.mulDiv(st.grossShares, bound(uint256(f.exitBps), 1, 5_000), 10_000);
        if (!f.fullExit && st.sharesToExit == 0) st.sharesToExit = 1;

        YieldNetworkVaultMath.Layout storage $ = YieldNetworkVaultMath.layout();
        $.launchAt = 1_750_000_000;
        $.programFinalized = false;
        $.lossScaleWad = WAD;
        diffSusdfr.setSpot(WAD, WAD, PRECISION, PRECISION, 0);

        address user = address(0x2001);
        YieldNetworkVaultMath.UserAccount storage u = $.users[user];
        u.activePrincipal18 = st.p18;
        u.depositedBasis18 = st.p18;
        u.activeShares = st.grossShares;
        u.cumReq18 = st.cumReq;
        u.cumActSigned18 = st.cumActSigned;
        u.activeClaimed18 = st.activeClaimed;
        u.exitedShortfall18 = st.exitedBefore;
        u.floorFactorPaid = 1e16;
        u.countedUnsettled = true;

        $.totalActivePrincipal18 = st.p18;
        $.totalActiveShares = st.grossShares;
        $.totalPrincipalFloorProduct36 = st.p18 * 1e16;
        $.unsettledUserCount = 1;

        YieldNetworkVaultMath.executeWithdraw(
            $,
            YieldNetworkVaultMath.WithdrawCall({
                susdfr: IsUSDfr(address(diffSusdfr)),
                queue: IRedemptionQueue(address(diffQueue)),
                owner: user,
                shares: f.fullExit ? 0 : st.sharesToExit,
                minSharesOut: 0,
                withdrawAll: f.fullExit
            })
        );

        _assertRetireOutcome(u, st, f.fullExit);
    }

    /// @notice Deterministic regression pinning NASD US 30/360 both-ends-February EOM rule
    ///         (`if (eom1 && eom2) d2 = 30`, CivilDate30360.sol:153) against both live Solidity
    ///         and the Lean transcription across leap and non-leap February end dates.
    function test_lean_civilDate30360_bothEndsFeb_eom_regression() public pure {
        uint64 feb28_2023 = uint64(CivilDate30360.daysFromCivil(2023, 2, 28));
        uint64 feb29_2024 = uint64(CivilDate30360.daysFromCivil(2024, 2, 29));
        uint64 feb28_2025 = uint64(CivilDate30360.daysFromCivil(2025, 2, 28));
        uint64 feb29_2028 = uint64(CivilDate30360.daysFromCivil(2028, 2, 29));

        assertEq(CivilDate30360.us30360Seconds(feb28_2023 * 86_400, feb29_2024 * 86_400), 360 days);
        assertEq(_leanUs30360Days(2023, 2, 28, 2024, 2, 29), 360);

        assertEq(CivilDate30360.us30360Seconds(feb28_2023 * 86_400, feb28_2025 * 86_400), 720 days);
        assertEq(_leanUs30360Days(2023, 2, 28, 2025, 2, 28), 720);

        assertEq(CivilDate30360.us30360Seconds(feb29_2024 * 86_400, feb28_2025 * 86_400), 360 days);
        assertEq(_leanUs30360Days(2024, 2, 29, 2025, 2, 28), 360);

        assertEq(CivilDate30360.us30360Seconds(feb29_2024 * 86_400, feb29_2028 * 86_400), 1440 days);
        assertEq(_leanUs30360Days(2024, 2, 29, 2028, 2, 29), 1440);
    }

    struct AdvanceFuzzInput {
        uint32 dueDayRaw;
        uint32 dueSecRaw;
        uint8 cadenceSel;
        uint8 anchorRaw;
        uint8 targetStepsRaw;
        uint32 subStepRaw;
        uint8 maturityMode;
    }

    function _cadenceInterval(uint8 sel) private pure returns (uint64) {
        uint8 c = sel % 6;
        if (c == 0) return 30 days;
        if (c == 1) return 90 days;
        if (c == 2) return 180 days;
        if (c == 3) return 360 days;
        if (c == 4) return 7 days;
        return 45 days;
    }

    function _iterateNextDate(uint64 due, uint64 interval, uint8 anchor, uint8 targetSteps)
        private
        pure
        returns (uint64 prev, uint64 cur)
    {
        uint64 farMaturity = due + 10_000 days;
        cur = due;
        prev = due;
        for (uint8 i = 0; i < targetSteps; ++i) {
            prev = cur;
            cur = CivilDate30360.nextDate(cur, interval, farMaturity, anchor);
            if (cur == 0) return (prev, 0);
        }
    }

    /// @notice Fuzz equivalence proving O(1) CivilDate30360.advanceDate matches iterative nextDate
    ///         across arbitrary start dates (1970..2150), monthly/quarterly/semi-annual/annual/non-monthly
    ///         cadences, anchors, step counts (0..24), and maturity cutoffs (M-3).
    function testFuzz_lean_civilDate30360_advanceDate_matches_iterative_nextDate(AdvanceFuzzInput memory f)
        public
        pure
    {
        uint64 due = uint64(bound(f.dueDayRaw, 0, 65_000)) * 86_400 + uint64(bound(f.dueSecRaw, 0, 86_399));
        uint64 interval = _cadenceInterval(f.cadenceSel);
        uint8 anchor = uint8(bound(f.anchorRaw, 1, 31));
        if (due == 0) {
            // `due == 0` is CivilDate30360.advanceDate's explicit no-due-date sentinel (CivilDate30360.sol:127).
            assertEq(CivilDate30360.advanceDate(0, interval, type(uint64).max, 0, anchor), 0);
            return;
        }
        uint8 targetSteps = uint8(bound(f.targetStepsRaw, 0, 24));
        (uint64 prev, uint64 cur) = _iterateNextDate(due, interval, anchor, targetSteps);
        if (cur == 0) return;

        uint64 at;
        if (targetSteps == 0) {
            uint64 back = uint64(bound(f.subStepRaw, 1, 30 days));
            if (back > due) back = due;
            if (back == 0) return;
            at = due - back;
        } else {
            at = prev + uint64(bound(f.subStepRaw, 0, cur - prev - 1));
        }

        bool exceeds = (f.maturityMode % 3 == 0) && (targetSteps > 0);
        uint64 maturity = exceeds ? cur - 1 : cur + uint64(f.maturityMode % 5) * 1 days;
        assertEq(
            CivilDate30360.advanceDate(due, interval, maturity, at, anchor),
            exceeds ? 0 : cur,
            "advanceDate diverged from iterative nextDate"
        );
    }

    /// @notice Verifies AccrualMath.earnedInterest reverts with AccrualMath_BasisTooLarge above
    ///         the on-chain `type(uint256).max / BPS` guard (L-1 boundary check).
    function test_accrualMath_earnedInterest_overflowGuard_reverts() public {
        uint256 overflowBasis = type(uint256).max / 10_000 + 1;
        vm.expectRevert(abi.encodeWithSelector(AccrualMath.AccrualMath_BasisTooLarge.selector, overflowBasis));
        this.callEarnedInterest(overflowBasis, 1000, 30 days, 360 days);
    }

    function callEarnedInterest(uint256 basis, uint16 rateBps, uint64 elapsed, uint64 yearSeconds)
        external
        pure
        returns (uint256)
    {
        return AccrualMath.earnedInterest(basis, rateBps, elapsed, yearSeconds);
    }
}
