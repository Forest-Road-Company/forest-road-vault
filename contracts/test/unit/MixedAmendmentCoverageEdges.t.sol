// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {MixedAccrualLoansHarness} from "./MixedAccrualLoans.t.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {BridgeMixedInterestLib} from "../../src/libraries/BridgeMixedInterestLib.sol";

/// @dev Component host: exercises the real linked latch and staging validation, without claiming
///      this host has ClaimBridge's upstream authority or attestation gates.
contract MixedStageBoundaryHost {
    function enable() external {
        BridgeMixedInterestLib.enable();
    }

    function stage(uint256 id, bytes calldata encoded) external returns (bytes32) {
        return BridgeMixedInterestLib.stageOrigination(id, encoded);
    }

    function configured(uint256 id) external view returns (bool) {
        return BridgeMixedInterestLib.configured(id);
    }
}

contract MixedAmendmentBoundaryTest is Test {
    uint64 private constant START = 1_900_000_000;
    MixedAccrualLoansHarness private loans;

    function setUp() public {
        loans = new MixedAccrualLoansHarness();
        loans.initialize(START, 1000);
        AccrualLoans.Funding memory funding = AccrualLoans.Funding({
            principal: 1_000_000e18,
            balanceCeiling: 2_000_000e18,
            scale: 1e12,
            yearSeconds: 360 days,
            rateBps: 1675,
            fundedAt: START,
            nextPaymentDue: START + 90 days,
            paymentInterval: 90 days,
            maturity: START + 360 days,
            pik: true,
            keys: [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))],
            frozenPikBasis: 0,
            thirty360: false
        });
        loans.fund(1, AccrualLoans.MixedFunding(funding, 550));
    }

    function _next() private pure returns (AccrualLoans.MixedAmendment memory next) {
        next.pikTerms = AccrualLoans.Amendment({
            balanceCeiling: 2_000_000e18,
            yearSeconds: 360 days,
            rateBps: 1000,
            nextPaymentDue: START + 120 days,
            paymentInterval: 90 days,
            maturity: START + 360 days,
            thirty360: false
        });
        next.cashRateBps = 700;
    }

    function test_stoppedMixedLoanCannotBeRevivedByAnAmendment() public {
        loans.stop(1, START + 1 days);
        bytes32 beforeState = keccak256(abi.encode(loans.loan(1)));
        vm.expectRevert(abi.encodeWithSelector(AccrualLoans.AccrualLoans_Inactive.selector, 1));
        loans.amendMixed(1, _next(), START + 2 days);
        assertEq(keccak256(abi.encode(loans.loan(1))), beforeState);
    }

    function test_invalidMixedAmendmentsLeaveBothLegsAndBookUnchanged() public {
        bytes32 beforeState = keccak256(abi.encode(loans.loan(1), loans.snapshot(START)));
        for (uint256 i; i < 4; ++i) {
            AccrualLoans.MixedAmendment memory next = _next();
            if (i == 0) next.pikTerms.rateBps = 0;
            if (i == 1) next.cashRateBps = 0;
            if (i == 2) next.cashRateBps = 9500;
            if (i == 3) next.pikTerms.yearSeconds = 365 days;
            vm.expectRevert(AccrualLoans.AccrualLoans_InvalidMixedTerms.selector);
            loans.amendMixed(1, next, START + 1 days);
            assertEq(keccak256(abi.encode(loans.loan(1), loans.snapshot(START))), beforeState);
        }
    }

    function test_componentMixedLatchCannotBeEnabledTwice() public {
        MixedStageBoundaryHost host = new MixedStageBoundaryHost();
        host.enable();
        vm.expectRevert(BridgeMixedInterestLib.MixedInterest_AlreadyEnabled.selector);
        host.enable();
    }

    function test_inconsistentOriginationCommonTermsCannotStageEitherLeg() public {
        vm.warp(START);
        MixedStageBoundaryHost host = new MixedStageBoundaryHost();
        host.enable();
        BridgeMixedInterestLib.InterestLegTerms memory legs = BridgeMixedInterestLib.InterestLegTerms({
            cashRateBps: 550,
            pikRateBps: 1675,
            cashPaymentInterval: 30 days,
            nextCashPaymentDue: START + 30 days,
            pikCapitalizationInterval: 90 days,
            nextPikCapitalization: START + 90 days
        });
        BridgeMixedInterestLib.OriginationTerms memory common;
        common.pik = true;
        common.maturity = START + 360 days;
        common.interestRateBps = 2225;
        common.paymentInterval = 30 days;
        common.nextPaymentDue = START + 30 days;
        // The fixed-rate, Actual/360 common form is valid. Mutate each upstream invariant.
        for (uint256 i; i < 5; ++i) {
            BridgeMixedInterestLib.OriginationTerms memory bad =
                abi.decode(abi.encode(common), (BridgeMixedInterestLib.OriginationTerms));
            if (i == 0) bad.pik = false;
            if (i == 1) bad.rateType = 1;
            if (i == 2) bad.dayCountConvention = 1;
            if (i == 3) bad.paymentInterval = 31 days;
            if (i == 4) bad.nextPaymentDue += 1;
            vm.expectRevert(BridgeMixedInterestLib.MixedInterest_InvalidTerms.selector);
            host.stage(1, abi.encode(bad, legs));
            assertFalse(host.configured(1));
        }
        assertTrue(host.stage(1, abi.encode(common, legs)) != bytes32(0));
        assertTrue(host.configured(1));
    }
}
