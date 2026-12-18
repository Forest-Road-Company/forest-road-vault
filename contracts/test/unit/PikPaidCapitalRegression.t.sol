// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {AccrualLoansHarness} from "./AccrualLoans.t.sol";

/// @notice CX-01: a delayed payoff can leave earned interest, but cannot keep earning on retired capital.
contract PikPaidCapitalRegressionTest is Test {
    uint64 private constant START = 1_790_000_000;
    uint64 private constant PERIOD = 90 days;
    uint256 private constant PRINCIPAL = 500_000e18;
    AccrualLoansHarness private book;

    function setUp() public {
        book = new AccrualLoansHarness();
        book.initialize(START, 0);
        book.fund(1, _funding(3 * PRINCIPAL));
    }

    function _funding(uint256 ceiling) private pure returns (AccrualLoans.Funding memory) {
        return AccrualLoans.Funding({
            principal: PRINCIPAL,
            balanceCeiling: ceiling,
            scale: 1e12,
            yearSeconds: 360 days,
            rateBps: 1400,
            fundedAt: START,
            nextPaymentDue: START + PERIOD,
            paymentInterval: PERIOD,
            maturity: START + 4 * PERIOD,
            pik: true,
            keys: [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))],
            frozenPikBasis: 0,
            thirty360: false
        });
    }

    function _checkpoint(uint64 at) private {
        (,, bool fresh) = book.checkpoint(at, 32);
        assertTrue(fresh, "fixture must reach its actual portfolio frontier");
    }

    function _latePayoff() private returns (uint256 residual, uint64 landed) {
        uint64 quoted = START + 3 days;
        _checkpoint(quoted);
        (uint256 principal, uint256 interest,) = book.face(1, quoted);
        uint256 payment = principal + interest;
        assertEq(payment % 1e12, 0, "genuine exact quote must be USDC-representable");
        landed = quoted + 12;
        _checkpoint(landed);
        book.repay(1, payment, 0, landed);
        (principal, residual,) = book.face(1, landed);
        assertEq(principal, 0, "all original capital was actually returned");
        assertGt(residual, 0, "the one-block landing race must really be reached");
        assertLt(residual, 1e18, "this is landing interest, not a partial capital payment");
    }

    function test_latePayoffCannotAccrueAgainOnReturnedCapital() public {
        (uint256 residual,) = _latePayoff();
        uint64 later = START + 30 days;
        _checkpoint(later);
        (uint256 principal, uint256 interest,) = book.face(1, later);
        assertEq(principal, 0);
        assertEq(interest, residual, "paid capital recreated unearned PIK interest");
    }

    function test_capitalizationCanOnlyCapitalizeTheRealLandingInterest() public {
        (uint256 residual,) = _latePayoff();
        uint64 later = START + PERIOD + 1;
        _checkpoint(later);
        (uint256 principal, uint256 interest,) = book.face(1, later);
        assertEq(principal, residual, "the old principal basis rebuilt phantom capital");
        assertLt(interest, 1e12, "one second may not earn a full USDC micro-unit on this residual");
    }

    function test_aFreshCleanupQuoteRemainsPayableAcrossAnotherLandingDelay() public {
        (uint256 residual, uint64 landed) = _latePayoff();
        uint64 later = landed + 1 days;
        _checkpoint(later);
        book.repay(1, residual, 0, later);
        AccrualLoans.Loan memory loan = book.loan(1);
        assertEq(loan.principal + loan.unpaidInterest, 0, "cleanup left newly invented debt");
        assertFalse(loan.active);
        assertTrue(loan.permanentlyStopped);
    }

    /// @dev The repair is scoped to fully returned capital; the signed partial-payment policy stays tested.
    function test_partialCapitalPaymentRetainsItsExistingContractualPeriodBasis() public {
        uint64 at = START + 3 days;
        _checkpoint(at);
        book.repay(1, PRINCIPAL / 2, 0, at);
        assertEq(book.loan(1).principal, PRINCIPAL / 2);
        assertEq(book.loan(1).frozenPikBasis, PRINCIPAL);
    }

    /// @dev Independent property: once actual capital is zero, neither the loan nor the
    ///      aggregate earns another unit before the next signed capitalization boundary.
    function testFuzz_retiredCapitalNeverEarnsBetweenReceiptAndCapitalization(
        uint256 capitalSeed,
        uint16 rateSeed,
        uint32 quoteSeed,
        uint32 delaySeed
    ) public {
        uint256 capital = bound(capitalSeed, 1, 1_000_000_000) * 1e18;
        uint16 rate = uint16(bound(rateSeed, 1, 10_000));
        uint64 quoted = START + uint64(bound(quoteSeed, 1, 30 days));
        uint64 landed = quoted + uint64(bound(delaySeed, 1, 1 days));
        AccrualLoansHarness model = new AccrualLoansHarness();
        model.initialize(START, 0);
        model.fund(
            1,
            AccrualLoans.Funding({
                principal: capital,
                balanceCeiling: 3 * capital,
                scale: 1e12,
                yearSeconds: 360 days,
                rateBps: rate,
                fundedAt: START,
                nextPaymentDue: START + PERIOD,
                paymentInterval: PERIOD,
                maturity: START + 4 * PERIOD,
                pik: true,
                keys: [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))],
                frozenPikBasis: 0,
                thirty360: false
            })
        );
        (, uint256 quoteInterest,) = model.face(1, quoted);
        model.checkpoint(landed, 32);
        model.repay(1, capital + quoteInterest, 0, landed);
        (uint256 principal, uint256 remainder,) = model.face(1, landed);
        assertEq(principal, 0);
        uint256 earned = model.snapshot(landed).gross;
        model.checkpoint(START + PERIOD - 1, 32);
        uint256 laterInterest;
        (principal, laterInterest,) = model.face(1, START + PERIOD - 1);
        assertEq(principal, 0);
        assertEq(laterInterest, remainder);
        assertEq(model.snapshot(START + PERIOD - 1).gross, earned);
    }

    function test_exactPayoffAtMaturityStillClosesPermanently() public {
        uint64 maturity = START + 4 * PERIOD;
        _checkpoint(maturity);
        (uint256 principal, uint256 interest,) = book.face(1, maturity);
        _checkpoint(maturity + 1);
        book.repay(1, principal + interest, 0, maturity + 1);
        assertTrue(book.loan(1).permanentlyStopped);
        assertFalse(book.loan(1).active);
        assertEq(book.loan(1).principal + book.loan(1).unpaidInterest, 0);
    }

    function test_returningAllCapitalAtABindingCapDoesNotRestartItsOldBasis() public {
        book = new AccrualLoansHarness();
        book.initialize(START, 0);
        book.fund(1, _funding(PRINCIPAL + 100e18));
        uint64 at = START + 3 days;
        _checkpoint(at);
        (, uint256 owed,) = book.face(1, at);
        assertEq(owed, 100e18, "the binding cap must actually be reached");
        book.repay(1, PRINCIPAL, 0, at);
        assertEq(book.loan(1).frozenPikBasis, 0);
        uint256 earned = book.snapshot(at).gross;
        _checkpoint(START + PERIOD - 1);
        (uint256 principal, uint256 interest,) = book.face(1, START + PERIOD - 1);
        assertEq(principal, 0);
        assertEq(interest, owed);
        assertEq(book.snapshot(START + PERIOD - 1).gross, earned);
    }
}
