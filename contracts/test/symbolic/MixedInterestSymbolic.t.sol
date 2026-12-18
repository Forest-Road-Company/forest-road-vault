// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {BridgeMixedInterestLib} from "../../src/libraries/BridgeMixedInterestLib.sol";
import {WaterfallAccrualLib} from "../../src/libraries/WaterfallAccrualLib.sol";
import {AccrualMath} from "../../src/libraries/AccrualMath.sol";
import {WaterfallEngine} from "../../src/WaterfallEngine.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";

/// @dev Minimal reserve mock returning USDC scale (`1e12`) for `WaterfallAccrualLib.pendingLegacyPik`.
contract SymbolicLegacyReserve {
    function normalizeUSDC(uint256 units) external pure returns (uint256) {
        return units * 1e12;
    }
}

/// @dev Minimal reserve caller proxy that invokes `BridgeMixedInterestLib.setPikDue` as `accrualReserve`.
contract SymbolicAccrualReserveCaller {
    function callSetPikDue(address harness, uint256 id, uint64 nextDue) external {
        MixedInterestSymbolic(harness).invokeSetPikDue(id, nextDue);
    }
}

/// @notice Real-bytecode Halmos symbolic proofs for BridgeMixedInterestLib and WaterfallAccrualLib.
contract MixedInterestSymbolic is Test {
    bytes32 private constant BRIDGE_SLOT = 0xc9c2da543a2a10e4b712709fb6548fb2c0c97cecbac3457453966d18f1663f00;
    bytes32 private constant MIXED_SLOT = 0x5b29875874efdde9f2b0d1556dcca4e06c98ca7e47c1bf35a515d9037c1efb00;

    WaterfallEngine.WaterfallStorage private waterfallStorage;
    SymbolicLegacyReserve private legacyReserve;
    SymbolicAccrualReserveCaller private accrualCaller;

    function setUp() public {
        legacyReserve = new SymbolicLegacyReserve();
        accrualCaller = new SymbolicAccrualReserveCaller();
        waterfallStorage.reserves = IReserveManager(address(legacyReserve));
    }

    function _bridge() private pure returns (BridgeMixedInterestLib.BridgeStorage storage b) {
        assembly {
            b.slot := BRIDGE_SLOT
        }
    }

    function _mixed() private pure returns (BridgeMixedInterestLib.State storage s) {
        assembly {
            s.slot := MIXED_SLOT
        }
    }

    function invokeSetPikDue(uint256 id, uint64 nextDue) external {
        BridgeMixedInterestLib.setPikDue(id, nextDue);
    }

    function _seedMixedFacility(uint256 id, uint64 cashDue, uint64 pikDue, uint64 maturity) private {
        BridgeMixedInterestLib.BridgeStorage storage b = _bridge();
        b.nextId = id + 1;
        b.accrualReserve = address(accrualCaller);
        BridgeMixedInterestLib.Facility storage f = b.facilities[id];
        f.classId = 1;
        f.principal = 1_000_000e18;
        f.interestRateBps = 1000;
        f.maturity = maturity;
        f.paymentInterval = 30 days;
        uint64 effPik = pikDue == 0 ? maturity : pikDue;
        f.nextPaymentDue = cashDue < effPik ? cashDue : effPik;
        f.loanState = 1; // Active
        f.pik = true;

        BridgeMixedInterestLib.State storage s = _mixed();
        s.enabled = true;
        s.terms[id] = BridgeMixedInterestLib.InterestLegTerms({
            cashRateBps: 500,
            pikRateBps: 500,
            cashPaymentInterval: 30 days,
            nextCashPaymentDue: cashDue,
            pikCapitalizationInterval: 30 days,
            nextPikCapitalization: pikDue
        });
    }

    // -------------------------------------------------------------------------
    // BridgeMixedInterestLib
    // -------------------------------------------------------------------------

    /// @notice setCashDue advances cash due strictly (except terminal repetition at maturity),
    ///         never exceeds maturity, and maintains exact aggregate min(cashDue, pikDueOrMaturity).
    function check_mixedInterest_setCashDue_monotonic_and_aggregate(
        uint64 cashDue,
        uint64 pikDue,
        uint64 maturity,
        uint64 nextCashDue
    ) public {
        vm.assume(maturity >= 1_750_000_000 && maturity <= 2_000_000_000);
        vm.assume(cashDue > 0 && cashDue <= maturity);
        vm.assume(pikDue == 0 || (pikDue > 0 && pikDue <= maturity));
        vm.assume(nextCashDue <= maturity);
        vm.assume(nextCashDue > cashDue || (nextCashDue == cashDue && nextCashDue == maturity));

        _seedMixedFacility(1, cashDue, pikDue, maturity);
        uint64 prevAgg = _bridge().facilities[1].nextPaymentDue;

        BridgeMixedInterestLib.setCashDue(1, nextCashDue);

        BridgeMixedInterestLib.InterestLegTerms memory legsAfter = BridgeMixedInterestLib.terms(1);
        uint64 aggAfter = _bridge().facilities[1].nextPaymentDue;
        uint64 effPik = pikDue == 0 ? maturity : pikDue;
        uint64 expectedAgg = nextCashDue < effPik ? nextCashDue : effPik;

        assert(legsAfter.nextCashPaymentDue == nextCashDue);
        assert(legsAfter.nextPikCapitalization == pikDue);
        assert(aggAfter == expectedAgg);
        assert(aggAfter >= prevAgg);
        assert(aggAfter <= maturity);
    }

    /// @notice setPikDue (callable only by accrualReserve) advances or completes PIK due monotonically
    ///         and preserves exact aggregate min(cashDue, nextPikDueOrMaturity).
    function check_mixedInterest_setPikDue_monotonic_and_aggregate(
        uint64 cashDue,
        uint64 pikDue,
        uint64 maturity,
        uint64 nextPikDue
    ) public {
        vm.assume(maturity >= 1_750_000_000 && maturity <= 2_000_000_000);
        vm.assume(cashDue > 0 && cashDue <= maturity);
        vm.assume(pikDue > 0 && pikDue <= maturity);
        vm.assume(nextPikDue == 0 || (nextPikDue > pikDue && nextPikDue <= maturity));

        _seedMixedFacility(1, cashDue, pikDue, maturity);
        uint64 prevAgg = _bridge().facilities[1].nextPaymentDue;

        accrualCaller.callSetPikDue(address(this), 1, nextPikDue);

        BridgeMixedInterestLib.InterestLegTerms memory legsAfter = BridgeMixedInterestLib.terms(1);
        uint64 aggAfter = _bridge().facilities[1].nextPaymentDue;
        uint64 effPik = nextPikDue == 0 ? maturity : nextPikDue;
        uint64 expectedAgg = cashDue < effPik ? cashDue : effPik;

        assert(legsAfter.nextPikCapitalization == nextPikDue);
        assert(legsAfter.nextCashPaymentDue == cashDue);
        assert(aggAfter == expectedAgg);
        assert(aggAfter >= prevAgg);
        assert(aggAfter <= maturity);
    }

    /// @notice Clearing a prepared origination increments generation so re-staging byte-identical terms
    ///         produces a distinct commitment hash (preventing stale attester quorum replay).
    function check_mixedInterest_clearPreparedOrigination_rotates_commitment(
        uint16 cashRateBps,
        uint16 pikRateBps,
        uint64 startTs,
        uint64 interval
    ) public {
        vm.assume(cashRateBps >= 1 && cashRateBps <= 5_000);
        vm.assume(pikRateBps >= 1 && pikRateBps <= 5_000);
        vm.assume(startTs >= 1_750_000_000 && startTs <= 1_900_000_000);
        vm.assume(interval >= 1 days && interval <= 90 days);

        vm.warp(startTs);
        BridgeMixedInterestLib.enable();

        uint64 due = startTs + interval;
        uint64 maturity = startTs + interval * 2;

        BridgeMixedInterestLib.OriginationTerms memory common = BridgeMixedInterestLib.OriginationTerms({
            classId: 1,
            borrowerId: bytes32(uint256(1)),
            stateId: bytes32(uint256(2)),
            principal: 1_000_000e18,
            ltvBps: 7_500,
            interestRateBps: cashRateBps + pikRateBps,
            maturity: maturity,
            fundingRecipient: address(0xB0B),
            paymentInterval: interval,
            nextPaymentDue: due,
            rateType: 0,
            dayCountConvention: 0,
            renewable: false,
            paymentScheduleHash: keccak256("sched"),
            rateIndexRef: bytes32(0),
            renewalTermsHash: bytes32(0),
            offchainRef: keccak256("ref"),
            pik: true
        });
        BridgeMixedInterestLib.InterestLegTerms memory legs = BridgeMixedInterestLib.InterestLegTerms({
            cashRateBps: cashRateBps,
            pikRateBps: pikRateBps,
            cashPaymentInterval: interval,
            nextCashPaymentDue: due,
            pikCapitalizationInterval: interval,
            nextPikCapitalization: due
        });

        bytes memory encoded = abi.encode(common, legs);
        bytes32 hashGen0 = BridgeMixedInterestLib.stageOrigination(1, encoded);
        assert(hashGen0 == BridgeMixedInterestLib.originationHash(encoded));

        // Cancel and re-stage identical terms: generation rotates and commitment hash MUST differ.
        BridgeMixedInterestLib.clearPreparedOrigination(1);
        bytes32 hashGen1 = BridgeMixedInterestLib.stageOrigination(1, encoded);
        assert(hashGen1 != hashGen0);
    }

    // -------------------------------------------------------------------------
    // WaterfallAccrualLib
    // -------------------------------------------------------------------------

    /// @notice pendingLegacyPik returns 0 whenever due > block.timestamp or due > maturity,
    ///         and returns exact `lastAt + interval` only when elapsed, at/before maturity, and >= 1 USDC unit.
    function check_waterfallAccrual_pendingLegacyPik_bounds(
        uint128 basis,
        uint16 rateBps,
        uint64 lastAt,
        uint32 interval,
        uint64 nowTs,
        uint64 maturity
    ) public {
        vm.assume(lastAt >= 1_700_000_000 && lastAt <= 1_900_000_000);
        vm.assume(interval >= 1 && interval <= 365 days);
        vm.assume(rateBps <= 10_000);
        vm.assume(nowTs >= lastAt && nowTs <= 2_100_000_000);
        vm.assume(maturity >= lastAt && maturity <= 2_100_000_000);

        waterfallStorage.pikCursor[1] = WaterfallEngine.PikCursor({
            lastAt: lastAt,
            fundedAt: lastAt,
            interval: interval,
            rateBps: rateBps,
            basis: basis
        });

        vm.warp(nowTs);
        uint64 dueAt = WaterfallAccrualLib.pendingLegacyPik(waterfallStorage, 1, maturity);
        uint64 expectedDue = lastAt + uint64(interval);

        if (expectedDue > nowTs || expectedDue > maturity) {
            assert(dueAt == 0);
        } else {
            uint256 coupon = AccrualMath.earnedInterest(basis, rateBps, uint64(interval), 360 days);
            if (coupon < 1e12) {
                assert(dueAt == 0);
            } else {
                assert(dueAt == expectedDue);
                assert(dueAt <= nowTs);
                assert(dueAt <= maturity);
                assert(basis > 0 && rateBps > 0);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_mixedInterestSymbolic_nonVacuous() public {
        check_mixedInterest_setCashDue_monotonic_and_aggregate(
            1_760_000_000, 1_762_000_000, 1_780_000_000, 1_765_000_000
        );
        check_mixedInterest_setPikDue_monotonic_and_aggregate(
            1_765_000_000, 1_762_000_000, 1_780_000_000, 1_770_000_000
        );
        check_waterfallAccrual_pendingLegacyPik_bounds(
            1_000_000e18, 1200, 1_750_000_000, 30 days, 1_753_000_000, 1_780_000_000
        );
    }

    function test_witness_clearPreparedOrigination_nonVacuous() public {
        check_mixedInterest_clearPreparedOrigination_rotates_commitment(600, 400, 1_750_000_000, 30 days);
    }
}
