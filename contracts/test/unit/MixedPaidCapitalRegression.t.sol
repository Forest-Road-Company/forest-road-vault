// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {MixedAccrualLoansHarness} from "./MixedAccrualLoans.t.sol";

/// @notice Retiring mixed-loan capital preserves both real interest legs and their fractional carry.
contract MixedPaidCapitalRegressionTest is Test {
    uint64 private constant START = 1_790_000_000;
    uint64 private constant PERIOD = 90 days;
    uint256 private constant PRINCIPAL = 500_000e18;
    MixedAccrualLoansHarness private book;

    function setUp() public {
        book = new MixedAccrualLoansHarness();
        book.initialize(START, 1000);
        book.fund(1, AccrualLoans.MixedFunding({pikTerms: _funding(3 * PRINCIPAL), cashRateBps: 500}));
    }

    function _funding(uint256 ceiling) private pure returns (AccrualLoans.Funding memory) {
        return AccrualLoans.Funding({
            principal: PRINCIPAL,
            balanceCeiling: ceiling,
            scale: 1e12,
            yearSeconds: 360 days,
            rateBps: 1000,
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
        assertTrue(fresh);
    }

    function _latePayoff() private returns (uint256 cash, uint256 pik, uint64 landed) {
        uint64 quoted = START + 3 days;
        _checkpoint(quoted);
        (uint256 quotedCash, uint256 quotedPik,) = book.legs(1, quoted);
        landed = quoted + 12;
        _checkpoint(landed);
        book.repay(1, PRINCIPAL + quotedPik, quotedCash, landed);
        assertEq(book.loan(1).principal, 0);
        (cash, pik,) = book.legs(1, landed);
        assertGt(cash, 0, "reach a genuine cash landing remainder");
        assertGt(pik, 0, "reach a genuine PIK landing remainder");
    }

    function test_bothLandingInterestLegsStayConstantUntilCapitalization() public {
        (uint256 cash, uint256 pik,) = _latePayoff();
        uint64 later = START + 30 days;
        _checkpoint(later);
        (uint256 actualCash, uint256 actualPik,) = book.legs(1, later);
        assertEq(actualCash, cash, "returned capital kept earning cash interest");
        assertEq(actualPik, pik, "returned capital kept earning PIK interest");
    }

    function test_onlyRealPikInterestCanBecomeNewPrincipal() public {
        (uint256 cash, uint256 pik,) = _latePayoff();
        uint64 later = START + PERIOD + 1;
        _checkpoint(later);
        (uint256 principal, uint256 interest,) = book.face(1, later);
        assertEq(principal, pik, "paid capital reappeared at the PIK boundary");
        assertEq(interest, cash, "capitalization lost or invented the cash leg");
    }

    function test_bothLegsCanBeClearedWithTheSameDelayedCleanupQuote() public {
        (uint256 cash, uint256 pik, uint64 landed) = _latePayoff();
        uint64 later = landed + 1 days;
        _checkpoint(later);
        book.repay(1, pik, cash, later);
        AccrualLoans.Loan memory loan = book.loan(1);
        assertEq(loan.principal + loan.unpaidInterest, 0);
        assertEq(loan.unpaidCashInterest, 0);
        assertFalse(loan.active);
        assertTrue(loan.permanentlyStopped);
    }

    function testFuzz_paidMixedCapitalCannotReappearBetweenSignedBoundaries(
        uint256 capitalSeed,
        uint16 cashSeed,
        uint16 pikSeed,
        uint32 delaySeed
    ) public {
        uint256 capital = bound(capitalSeed, 1, 1_000_000_000) * 1e18;
        uint16 cashRate = uint16(bound(cashSeed, 1, 5000));
        uint16 pikRate = uint16(bound(pikSeed, 1, 5000));
        uint64 quoted = START + 3 days;
        uint64 landed = quoted + uint64(bound(delaySeed, 1, 1 days));
        MixedAccrualLoansHarness model = new MixedAccrualLoansHarness();
        model.initialize(START, 1000);
        model.fund(
            1,
            AccrualLoans.MixedFunding({
                pikTerms: AccrualLoans.Funding({
                    principal: capital,
                    balanceCeiling: 3 * capital,
                    scale: 1e12,
                    yearSeconds: 360 days,
                    rateBps: pikRate,
                    fundedAt: START,
                    nextPaymentDue: START + PERIOD,
                    paymentInterval: PERIOD,
                    maturity: START + 4 * PERIOD,
                    pik: true,
                    keys: [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))],
                    frozenPikBasis: 0,
                    thirty360: false
                }),
                cashRateBps: cashRate
            })
        );
        (uint256 quoteCash,,) = model.legs(1, quoted);
        model.checkpoint(landed, 32);
        // Return all capital while leaving the real PIK interest unpaid. At micro-unit
        // boundaries the two-leg allocation can change a stale quote by one micro-unit;
        // the existing per-leg debt bound remains strict rather than forgiving excess.
        model.repay(1, capital, quoteCash, landed);
        assertEq(model.loan(1).principal, 0);
        assertEq(model.loan(1).frozenPikBasis, 0);
        (uint256 cashRemainder, uint256 pikRemainder,) = model.legs(1, landed);
        uint256 earned = model.snapshot(landed).gross;
        model.checkpoint(START + PERIOD - 1, 32);
        (uint256 laterCash, uint256 laterPik,) = model.legs(1, START + PERIOD - 1);
        assertEq(model.loan(1).principal, 0);
        assertEq(laterCash, cashRemainder);
        assertEq(laterPik, pikRemainder);
        assertEq(model.snapshot(START + PERIOD - 1).gross, earned);
    }

    function test_aCappedMixedLoanPreservesOnlyItsRealInterestAfterCapitalReturns() public {
        book = new MixedAccrualLoansHarness();
        book.initialize(START, 1000);
        book.fund(1, AccrualLoans.MixedFunding({pikTerms: _funding(PRINCIPAL + 100e18), cashRateBps: 500}));
        uint64 at = START + 3 days;
        _checkpoint(at);
        (uint256 cash, uint256 pik,) = book.legs(1, at);
        assertEq(cash + pik, 100e18, "reach the binding mixed cap");
        book.repay(1, PRINCIPAL, 0, at);
        assertEq(book.loan(1).frozenPikBasis, 0);
        uint256 earned = book.snapshot(at).gross;
        _checkpoint(START + PERIOD - 1);
        (uint256 laterCash, uint256 laterPik,) = book.legs(1, START + PERIOD - 1);
        assertEq(book.loan(1).principal, 0);
        assertEq(laterCash, cash);
        assertEq(laterPik, pik);
        assertEq(book.snapshot(START + PERIOD - 1).gross, earned);
    }

    function test_aStoppedMixedRecoveryRetiresTheBasisWithoutForgivingInterest() public {
        uint64 at = START + 3 days;
        _checkpoint(at);
        book.stop(1, at);
        (uint256 cash, uint256 pik,) = book.legs(1, at);
        book.repay(1, PRINCIPAL, 0, at);
        assertEq(book.loan(1).frozenPikBasis, 0);
        _checkpoint(at + 1 days);
        (uint256 laterCash, uint256 laterPik,) = book.legs(1, at + 1 days);
        assertEq(laterCash, cash);
        assertEq(laterPik, pik);
        assertFalse(book.loan(1).active);
    }
}
