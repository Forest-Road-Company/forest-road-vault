// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {AccrualBook} from "../../src/libraries/AccrualBook.sol";

/// @dev Component adapter with genuine funding/loan state. The canonical query is exposed only
///      to test a defensive time precondition; production callers obtain coherent book times.
contract AccrualMixedClosureHost {
    using AccrualLoans for AccrualLoans.State;
    using AccrualBook for AccrualBook.Book;

    AccrualLoans.State private state;

    function initialize(uint64 at) external {
        state.initialize(at, 1000);
    }

    function fund(uint256 id, AccrualLoans.Funding memory terms, bool mixed) external {
        if (mixed) state.fundMixed(id, AccrualLoans.MixedFunding(terms, 550));
        else state.fund(id, terms);
    }

    function amendMixed(uint256 id, AccrualLoans.MixedAmendment memory terms, uint64 at) external {
        state.amendMixed(id, terms, at);
    }

    function canonical(uint256 id, uint64 at) external view returns (uint256 total, uint256 cash) {
        return AccrualLoans.canonicalSegment(state.loans[id], at);
    }

    function checkpoint(uint64 at) external returns (bool fresh) {
        (,, fresh) = state.checkpoint(at, 32);
    }

    function face(uint256 id, uint64 at) external view returns (uint256, uint256, uint64) {
        return state.loanFace(id, at);
    }

    function stateHash(uint256 id, uint64 at) external view returns (bytes32) {
        return keccak256(abi.encode(state.loans[id], state.book.snapshot(at)));
    }

    function active(uint256 id) external view returns (bool) {
        return state.loans[id].active;
    }
}

contract AccrualMixedCoverageClosureTest is Test {
    uint64 private constant START = 1_900_000_000;
    AccrualMixedClosureHost private host;

    function setUp() public {
        host = new AccrualMixedClosureHost();
        host.initialize(START);
    }

    function _funding() private pure returns (AccrualLoans.Funding memory) {
        return AccrualLoans.Funding({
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

    function test_componentNonMixedLoanCannotEnterMixedAmendmentLifecycle() public {
        host.fund(1, _funding(), false);
        bytes32 beforeState = host.stateHash(1, START);
        vm.expectRevert(abi.encodeWithSelector(AccrualLoans.AccrualLoans_MixedLifecycleRequired.selector, 1));
        host.amendMixed(1, _next(), START + 1 days);
        assertEq(host.stateHash(1, START), beforeState);
    }

    function test_componentCanonicalMixedCurveRejectsATimeBeforeItsRateStart() public {
        host.fund(1, _funding(), true);
        bytes32 beforeState = host.stateHash(1, START);
        vm.expectRevert(AccrualLoans.AccrualLoans_InvalidSchedule.selector);
        host.canonical(1, START - 1);
        assertEq(host.stateHash(1, START), beforeState);
        (uint256 total, uint256 cash) = host.canonical(1, START);
        assertEq(total, 0);
        assertEq(cash, 0);
    }

    function test_backwardMixedAmendmentIsStoppedByTheBookBeforeReplanning() public {
        host.fund(1, _funding(), true);
        bytes32 beforeState = host.stateHash(1, START);
        vm.expectRevert(abi.encodeWithSelector(AccrualBook.AccrualBook_TimeReversed.selector, START, START - 1));
        host.amendMixed(1, _next(), START - 1);
        assertEq(host.stateHash(1, START), beforeState);
    }

    function test_maturityStopsTheMixedPlanAndLaterReadsCannotRestartItsCurves() public {
        host.fund(1, _funding(), true);
        assertTrue(host.checkpoint(START + 360 days));
        assertFalse(host.active(1));
        (uint256 principal, uint256 interest,) = host.face(1, START + 360 days);
        (uint256 laterPrincipal, uint256 laterInterest,) = host.face(1, START + 400 days);
        assertEq(laterPrincipal, principal);
        assertEq(laterInterest, interest);
    }
}
