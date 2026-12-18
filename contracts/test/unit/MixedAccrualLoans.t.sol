// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {AccrualBook} from "../../src/libraries/AccrualBook.sol";

contract MixedAccrualLoansHarness {
    using AccrualLoans for AccrualLoans.State;
    using AccrualBook for AccrualBook.Book;

    AccrualLoans.State private state;

    function initialize(uint64 at, uint16 feeBps) external {
        state.initialize(at, feeBps);
    }

    function fund(uint256 id, AccrualLoans.MixedFunding memory terms) external {
        state.fundMixed(id, terms);
    }

    function checkpoint(uint64 at, uint256 maximum)
        external
        returns (AccrualLoans.LifecycleWork[] memory, uint256, bool)
    {
        return state.checkpoint(at, maximum);
    }

    function repay(uint256 id, uint256 principal, uint256 cashInterest, uint64 at)
        external
        returns (AccrualLoans.LifecycleWork memory)
    {
        return state.repay(id, principal, cashInterest, at);
    }

    function amendLegacy(uint256 id, AccrualLoans.Amendment memory terms, uint64 at) external {
        state.amend(id, terms, at);
    }

    function amendMixed(uint256 id, AccrualLoans.MixedAmendment memory terms, uint64 at)
        external
        returns (AccrualLoans.LifecycleWork memory)
    {
        return state.amendMixed(id, terms, at);
    }

    function stop(uint256 id, uint64 at) external returns (AccrualLoans.LifecycleWork memory) {
        return state.stop(id, at);
    }

    function loan(uint256 id) external view returns (AccrualLoans.Loan memory) {
        return state.loans[id];
    }

    function face(uint256 id, uint64 at) external view returns (uint256, uint256, uint64) {
        return state.loanFace(id, at);
    }

    function legs(uint256 id, uint64 at) external view returns (uint256, uint256, uint64) {
        return state.loanInterestLegs(id, at);
    }

    function snapshot(uint64 at) external view returns (AccrualBook.Snapshot memory) {
        return state.book.snapshot(at);
    }

    function forceHistoricalWork(uint256 id, uint256 total, uint256 loanWeight) external {
        state.annualWork = total;
        state.loans[id].workWeight = loanWeight;
    }

    function annualWork() external view returns (uint256) {
        return state.annualWork;
    }
}

contract MixedAccrualLoansTest is Test {
    struct PrincipalCase {
        uint256 principal;
        uint256 paid;
        uint64 elapsed;
        uint16 cashRate;
        uint16 pikRate;
    }

    /// @dev Independent two-leg reference. It carries exact rational numerators and stores the
    ///      same contractual balances, without using any production accrual helper or segment.
    struct MixedReference {
        uint256 principal;
        uint256 totalUnpaid;
        uint256 cashUnpaid;
        uint256 cashNumerator;
        uint256 pikNumerator;
        uint256 settledCash;
        uint256 settledTotal;
        uint256 cashBasis;
        uint256 pikBasis;
        uint16 cashRate;
        uint16 pikRate;
        uint64 lastAt;
    }

    uint64 private constant T = 1_900_000_000;
    uint64 private constant Q = 90 days;
    uint256 private constant P = 1_000_000e18;
    uint256 private constant SCALE = 1e12;
    uint256 private constant DENOMINATOR = 10_000 * 360 days;
    uint16 private constant CASH_RATE = 550;
    uint16 private constant PIK_RATE = 1675;

    MixedAccrualLoansHarness private h;

    function setUp() public {
        h = new MixedAccrualLoansHarness();
        h.initialize(T, 1000);
    }

    function test_quarterRecognizesBothLegsAndCapitalizesOnlyPik() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        (AccrualLoans.LifecycleWork[] memory work, uint256 count, bool fresh) = h.checkpoint(T + Q, 32);

        uint256 cash = _grid(P * CASH_RATE * Q / DENOMINATOR);
        uint256 total = _grid(P * (uint256(CASH_RATE) + PIK_RATE) * Q / DENOMINATOR);
        uint256 pik = total - cash;
        assertEq(count, 1);
        assertTrue(fresh);
        assertEq(work[0].capitalized, pik);
        assertEq(h.loan(1).principal, P + pik);
        assertEq(h.loan(1).unpaidInterest, cash);
        assertEq(h.loan(1).unpaidCashInterest, cash);
        assertEq(h.snapshot(T + Q).gross, total);
        (uint256 currentCash, uint256 currentPik,) = h.legs(1, T + Q);
        assertEq(currentCash, cash);
        assertEq(currentPik, 0);
    }

    function test_cashReceiptNeverReducesOrRebasesCurrentPikCoupon() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        uint64 paidAt = T + Q / 2;
        uint256 cashPaid = _grid(P * CASH_RATE * (Q / 2) / DENOMINATOR);
        AccrualLoans.LifecycleWork memory receipt = h.repay(1, 0, cashPaid, paidAt);
        assertEq(receipt.principalReduction, 0);
        assertEq(receipt.interestReduction, cashPaid);
        assertEq(h.loan(1).frozenPikBasis, P);

        h.checkpoint(T + Q, 32);
        uint256 quarterCash = _grid(P * CASH_RATE * Q / DENOMINATOR);
        uint256 quarterTotal = _grid(P * (uint256(CASH_RATE) + PIK_RATE) * Q / DENOMINATOR);
        uint256 quarterPik = quarterTotal - quarterCash;
        assertEq(h.loan(1).principal, P + quarterPik);
        assertEq(h.loan(1).unpaidCashInterest, quarterCash - cashPaid);
        assertEq(h.loan(1).unpaidInterest, quarterCash - cashPaid);
    }

    function test_principalReceiptRebasesCashProspectivelyButKeepsFrozenPikBasis() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        uint256 principalPaid = 500_000e18;
        uint64 paidAt = T + Q / 2;
        AccrualLoans.LifecycleWork memory receipt = h.repay(1, principalPaid, 0, paidAt);
        assertEq(receipt.principalReduction, principalPaid);
        assertEq(h.loan(1).frozenPikBasis, P);
        assertEq(h.loan(1).mixedCashBasis, P - principalPaid);

        h.checkpoint(T + Q, 32);
        uint256 cashRaw = (P * CASH_RATE * (Q / 2) + (P - principalPaid) * CASH_RATE * (Q / 2)) / DENOMINATOR;
        uint256 pikRaw = P * PIK_RATE * Q / DENOMINATOR;
        uint256 total = _grid(cashRaw + pikRaw);
        uint256 cash = _grid(cashRaw);
        uint256 pik = total - cash;
        assertEq(h.loan(1).principal, P - principalPaid + pik);
        assertEq(h.loan(1).unpaidCashInterest, cash);
        assertEq(h.loan(1).unpaidInterest, cash);
        assertEq(h.snapshot(T + Q).gross - receipt.roundingLoss, total);
    }

    function test_paymentLegsCannotDischargeTheWrongObligation() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        uint64 at = T + Q / 2;
        uint256 cash = _grid(P * CASH_RATE * (Q / 2) / DENOMINATOR);
        uint256 total = _grid(P * (uint256(CASH_RATE) + PIK_RATE) * (Q / 2) / DENOMINATOR);
        uint256 pik = total - cash;

        vm.expectRevert(AccrualLoans.AccrualLoans_PaymentAboveDebt.selector);
        h.repay(1, P + pik + SCALE, 0, at);
        vm.expectRevert(AccrualLoans.AccrualLoans_PaymentAboveDebt.selector);
        h.repay(1, 0, cash + SCALE, at);

        AccrualLoans.LifecycleWork memory work = h.repay(1, P + pik, cash, at);
        assertTrue(work.repaid);
        assertEq(h.loan(1).principal, 0);
        assertEq(h.loan(1).unpaidInterest, 0);
        assertEq(h.loan(1).unpaidCashInterest, 0);
    }

    function test_legacyAmendmentCannotCollapseMixedLegs() public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        h.fund(1, f);
        AccrualLoans.Amendment memory a = AccrualLoans.Amendment({
            balanceCeiling: f.pikTerms.balanceCeiling,
            yearSeconds: f.pikTerms.yearSeconds,
            rateBps: f.pikTerms.rateBps,
            nextPaymentDue: f.pikTerms.nextPaymentDue,
            paymentInterval: f.pikTerms.paymentInterval,
            maturity: f.pikTerms.maturity,
            thirty360: false
        });
        vm.expectRevert(abi.encodeWithSelector(AccrualLoans.AccrualLoans_MixedLifecycleRequired.selector, 1));
        h.amendLegacy(1, a, T + 1 days);
    }

    function test_mixedAmendmentClosesBothOldRatesAndStartsBothNewRatesProspectively() public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        h.fund(1, f);
        AccrualLoans.Amendment memory next = AccrualLoans.Amendment({
            balanceCeiling: 2 * P,
            yearSeconds: 360 days,
            rateBps: 1000,
            nextPaymentDue: T + 120 days,
            paymentInterval: 90 days,
            maturity: T + 360 days,
            thirty360: false
        });
        AccrualLoans.LifecycleWork memory work =
            h.amendMixed(1, AccrualLoans.MixedAmendment({pikTerms: next, cashRateBps: 700}), T + 30 days);
        uint256 oldCash = _grid(P * CASH_RATE * 30 days / DENOMINATOR);
        uint256 oldTotal = _grid(P * (uint256(CASH_RATE) + PIK_RATE) * 30 days / DENOMINATOR);
        assertEq(h.loan(1).unpaidCashInterest, oldCash);
        assertEq(h.loan(1).unpaidInterest, oldTotal);
        assertEq(h.loan(1).principal, P);
        assertEq(work.capitalized, 0);

        h.checkpoint(T + 120 days, 32);
        uint256 newCash = _grid(P * 700 * 90 days / DENOMINATOR);
        uint256 newTotal = _grid(P * 1700 * 90 days / DENOMINATOR);
        uint256 newPik = newTotal - newCash;
        assertEq(h.loan(1).principal, P + oldTotal - oldCash + newPik);
        assertEq(h.loan(1).unpaidCashInterest, oldCash + newCash);
    }

    function test_stopRecordsBothLegsAndPermanentlyEndsBothRates() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        uint64 at = T + 37 days;
        AccrualLoans.LifecycleWork memory work = h.stop(1, at);
        uint256 cash = _grid(P * CASH_RATE * 37 days / DENOMINATOR);
        uint256 total = _grid(P * (uint256(CASH_RATE) + PIK_RATE) * 37 days / DENOMINATOR);
        assertTrue(work.stopped);
        assertEq(h.loan(1).unpaidCashInterest, cash);
        assertEq(h.loan(1).unpaidInterest, total);
        assertFalse(h.loan(1).active);
        assertTrue(h.loan(1).permanentlyStopped);
        assertEq(h.snapshot(T + 2 * Q).gross - work.roundingLoss, total);
    }

    function test_combinedFractionalRemainderCannotCreateAOneGridCloseFailure() public {
        uint16 cashRate = 25;
        uint16 pikRate = 2090;
        uint64 stoppedAt = T + 684_072;
        h.fund(1, _funding(P, cashRate, pikRate));
        h.checkpoint(stoppedAt, 32);
        AccrualLoans.LifecycleWork memory work = h.stop(1, stoppedAt);

        uint256 cashNumerator = P * cashRate * (stoppedAt - T);
        uint256 pikNumerator = P * pikRate * (stoppedAt - T);
        uint256 cash = _grid(cashNumerator / DENOMINATOR);
        uint256 total = _grid((cashNumerator + pikNumerator) / DENOMINATOR);
        (uint256 actualCash, uint256 actualPik,) = h.legs(1, stoppedAt);
        assertEq(actualCash, cash);
        assertEq(actualCash + actualPik, total);
        assertLt(work.roundingLoss, SCALE);
    }

    function test_sameTimestampCombinedAndSplitReceiptsHaveIdenticalFinancialState() public {
        MixedAccrualLoansHarness combined = new MixedAccrualLoansHarness();
        MixedAccrualLoansHarness cashFirst = new MixedAccrualLoansHarness();
        MixedAccrualLoansHarness principalFirst = new MixedAccrualLoansHarness();
        combined.initialize(T, 1000);
        cashFirst.initialize(T, 1000);
        principalFirst.initialize(T, 1000);
        AccrualLoans.MixedFunding memory terms = _funding(P, CASH_RATE, PIK_RATE);
        combined.fund(1, terms);
        cashFirst.fund(1, terms);
        principalFirst.fund(1, terms);

        uint64 at = T + 37 days;
        uint256 cash = _grid(P * CASH_RATE * 37 days / DENOMINATOR);
        uint256 principal = 100_000e18;
        combined.repay(1, principal, cash, at);
        cashFirst.repay(1, 0, cash, at);
        cashFirst.repay(1, principal, 0, at);
        principalFirst.repay(1, principal, 0, at);
        principalFirst.repay(1, 0, cash, at);

        _assertSameFinancialState(combined, cashFirst, 1, at);
        _assertSameFinancialState(combined, principalFirst, 1, at);
    }

    function test_maximumCombinedRateAndTenMinutePikIntervalsConvergeAtMaturity() public {
        AccrualLoans.MixedFunding memory f = _funding(P, 1, 9999);
        f.pikTerms.nextPaymentDue = T + 10 minutes;
        f.pikTerms.paymentInterval = 10 minutes;
        f.pikTerms.maturity = T + 100 minutes;
        f.pikTerms.balanceCeiling = 2 * P;
        h.fund(1, f);

        (, uint256 processed, bool fresh) = h.checkpoint(T + 100 minutes, 32);
        assertEq(processed, 10);
        assertTrue(fresh);

        uint256 expectedPrincipal = P;
        uint256 expectedCash;
        for (uint256 k; k < 10; ++k) {
            uint256 totalCoupon = _grid(expectedPrincipal * 10_000 * 10 minutes / DENOMINATOR);
            uint256 cashCoupon = _grid(expectedPrincipal * 10 minutes / DENOMINATOR);
            expectedPrincipal += totalCoupon - cashCoupon;
            expectedCash += cashCoupon;
        }
        AccrualLoans.Loan memory loan = h.loan(1);
        assertEq(loan.principal, expectedPrincipal);
        assertEq(loan.unpaidCashInterest, expectedCash);
        assertEq(loan.unpaidInterest, expectedCash);
        assertEq(loan.nextCapitalization, 0);
        assertFalse(loan.active);
    }

    function test_scheduleThatOutpacesTheKeeperIsRejectedAtomically() public {
        AccrualLoans.MixedFunding memory f = _funding(P, 1, 9999);
        f.pikTerms.nextPaymentDue = T + 1;
        f.pikTerms.paymentInterval = 1;
        f.pikTerms.maturity = T + 10;
        f.pikTerms.balanceCeiling = 2 * P;
        vm.expectPartialRevert(AccrualLoans.AccrualLoans_WorkCapacity.selector);
        h.fund(1, f);

        assertFalse(h.loan(1).configured, "rejected work reservation left a partial loan");
        assertEq(h.snapshot(T).gross, 0, "rejected schedule changed the aggregate book");
    }

    function test_historicalOverCapBookCanOnlyMoveMonotonicallyTowardTheKeeperEnvelope() public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        h.forceHistoricalWork(1, 250_000, 50_000);

        h.stop(1, T + 1 days);
        assertEq(h.annualWork(), 200_000, "strict historical reduction was not retained");
        assertTrue(h.loan(1).permanentlyStopped);

        AccrualLoans.MixedFunding memory second = _funding(P, CASH_RATE, PIK_RATE);
        second.pikTerms.fundedAt = T + 1 days;
        second.pikTerms.keys = [bytes32(uint256(4)), bytes32(uint256(5)), bytes32(uint256(6))];
        vm.expectPartialRevert(AccrualLoans.AccrualLoans_WorkCapacity.selector);
        h.fund(2, second);
        assertFalse(h.loan(2).configured, "over-cap book admitted new work");
        assertEq(h.annualWork(), 200_000, "rejected admission changed historical work");
    }

    function test_oneHundredDailyFacilitiesFitTheReviewedMaintenanceEnvelope() public {
        AccrualLoans.MixedFunding memory f = _funding(P, 1, 9999);
        f.pikTerms.nextPaymentDue = T + 1 days;
        f.pikTerms.paymentInterval = 1 days;
        f.pikTerms.maturity = T + 10 days;
        for (uint256 id = 1; id <= 100; ++id) {
            f.pikTerms.keys = [bytes32(id), bytes32(id + 100), bytes32(id + 200)];
            h.fund(id, f);
        }
        assertTrue(h.loan(100).configured);

        uint256 processed;
        uint256 batches;
        uint256 maximumBatchGas;
        bool fresh;
        while (!fresh) {
            uint256 gasBefore = gasleft();
            (, uint256 count, bool caughtUp) = h.checkpoint(T + 1 days, 24);
            uint256 used = gasBefore - gasleft();
            if (used > maximumBatchGas) maximumBatchGas = used;
            assertGt(count, 0, "maintenance made no progress");
            processed += count;
            fresh = caughtUp;
            ++batches;
        }
        assertEq(processed, 100, "same-deadline boundary was skipped or replayed");
        assertEq(batches, 5, "100 boundaries must fit in five funded keeper calls");
        emit log_named_uint("maximum 24-boundary checkpoint gas", maximumBatchGas);
        assertLt(maximumBatchGas, 12_000_000, "maintenance batch lost the reviewed transaction margin");
        assertTrue(h.loan(100).principal > P, "last facility was not capitalized");
    }

    function test_batchPartitionAndRegistrationOrderCannotChangeTheFinalPortfolio() public {
        MixedAccrualLoansHarness wide = new MixedAccrualLoansHarness();
        MixedAccrualLoansHarness narrow = new MixedAccrualLoansHarness();
        wide.initialize(T, 1000);
        narrow.initialize(T, 1000);

        AccrualLoans.MixedFunding[3] memory terms;
        for (uint256 i; i < terms.length; ++i) {
            uint256 id = i + 1;
            terms[i] = _funding(P / id, uint16(300 + 100 * id), uint16(900 + 150 * id));
            uint64 interval = uint64((i + 1) * 30 days);
            terms[i].pikTerms.nextPaymentDue = T + interval;
            terms[i].pikTerms.paymentInterval = interval;
            terms[i].pikTerms.maturity = T + 180 days;
            terms[i].pikTerms.keys = [bytes32(id), bytes32(id + 10), bytes32(id + 20)];
            wide.fund(id, terms[i]);
        }
        for (uint256 i = terms.length; i != 0; --i) {
            narrow.fund(i, terms[i - 1]);
        }

        (, uint256 wideCount, bool wideFresh) = wide.checkpoint(T + 180 days, 32);
        assertEq(wideCount, 11);
        assertTrue(wideFresh);
        uint256 narrowCount;
        bool narrowFresh;
        while (!narrowFresh) {
            (, uint256 count, bool caughtUp) = narrow.checkpoint(T + 180 days, 1);
            assertEq(count, 1);
            narrowCount += count;
            narrowFresh = caughtUp;
        }
        assertEq(narrowCount, wideCount);
        for (uint256 id = 1; id <= terms.length; ++id) {
            _assertSameFinancialState(wide, narrow, id, T + 180 days);
        }
        assertEq(wide.snapshot(T + 180 days).gross, narrow.snapshot(T + 180 days).gross);
    }

    function test_everyBatchLimitFromOneThroughThirtyTwoConvergesToTheSamePortfolio() public {
        MixedAccrualLoansHarness canonical = new MixedAccrualLoansHarness();
        MixedAccrualLoansHarness candidate = new MixedAccrualLoansHarness();
        canonical.initialize(T, 1000);
        candidate.initialize(T, 1000);

        for (uint256 id = 1; id <= 8; ++id) {
            AccrualLoans.MixedFunding memory terms = _funding(P / id, uint16(250 + 25 * id), uint16(750 + 50 * id));
            terms.pikTerms.keys = [bytes32(id), bytes32(id + 100), bytes32(id + 200)];
            canonical.fund(id, terms);
            candidate.fund(id, terms);
        }

        uint64 horizon = T + 4 * Q;
        (, uint256 referenceCount, bool referenceFresh) = canonical.checkpoint(horizon, 32);
        assertEq(referenceCount, 32, "reference portfolio did not create exactly 32 boundaries");
        assertTrue(referenceFresh, "contract-maximum reference did not converge");

        uint256 pristine = vm.snapshotState();
        for (uint256 maximum = 1; maximum <= 32; ++maximum) {
            uint256 total;
            uint256 rounds;
            bool fresh;
            while (!fresh) {
                (, uint256 processed, bool caughtUp) = candidate.checkpoint(horizon, maximum);
                assertGt(processed, 0, "partition stopped making progress");
                assertLe(processed, maximum, "partition exceeded its requested bound");
                total += processed;
                fresh = caughtUp;
                ++rounds;
            }
            assertEq(total, referenceCount, "partition skipped or replayed a boundary");
            assertEq(rounds, (referenceCount + maximum - 1) / maximum, "partition used the wrong batch count");
            for (uint256 id = 1; id <= 8; ++id) {
                _assertSameFinancialState(canonical, candidate, id, horizon);
            }
            assertTrue(vm.revertToState(pristine), "could not restore the identical portfolio");
            pristine = vm.snapshotState();
        }
    }

    function testFuzz_batchPartitionsAndHeapTieOrderMatchAcrossRandomPortfolios(uint8 countSeed, bytes32 seed) public {
        uint256 count = bound(uint256(countSeed), 1, 8);
        MixedAccrualLoansHarness left = new MixedAccrualLoansHarness();
        MixedAccrualLoansHarness right = new MixedAccrualLoansHarness();
        left.initialize(T, 1000);
        right.initialize(T, 1000);
        AccrualLoans.MixedFunding[8] memory terms;
        uint256 random = uint256(seed);
        for (uint256 i; i < count; ++i) {
            random = uint256(keccak256(abi.encode(random, i)));
            uint256 id = i + 1;
            uint256 principal = (random % 900_000 + 100_000) * 1e18;
            uint16 cashRate = uint16((random >> 32) % 2500 + 1);
            uint16 pikRate = uint16((random >> 64) % (9999 - cashRate) + 1);
            terms[i] = _funding(principal, cashRate, pikRate);
            uint64 interval = uint64(((random >> 96) % 3 + 1) * 30 days);
            terms[i].pikTerms.nextPaymentDue = T + interval;
            terms[i].pikTerms.paymentInterval = interval;
            terms[i].pikTerms.maturity = T + 180 days;
            terms[i].pikTerms.keys = [bytes32(id), bytes32(id + 20), bytes32(id + 40)];
            left.fund(id, terms[i]);
        }
        for (uint256 i = count; i != 0; --i) {
            right.fund(i, terms[i - 1]);
        }

        bool leftFresh;
        bool rightFresh;
        uint256 rounds;
        while (!leftFresh || !rightFresh) {
            random = uint256(keccak256(abi.encode(random, rounds)));
            if (!leftFresh) (,, leftFresh) = left.checkpoint(T + 180 days, random % 32 + 1);
            if (!rightFresh) (,, rightFresh) = right.checkpoint(T + 180 days, (random >> 8) % 32 + 1);
            assertLt(++rounds, 64, "random batch partition failed to converge");
        }
        for (uint256 id = 1; id <= count; ++id) {
            _assertSameFinancialState(left, right, id, T + 180 days);
        }
        assertEq(left.snapshot(T + 180 days).gross, right.snapshot(T + 180 days).gross);
    }

    function test_subGridMixedCouponsAdvanceEveryDateAndTerminateWithoutPhantomDebt() public {
        uint256 tinyPrincipal = SCALE;
        AccrualLoans.MixedFunding memory f = _funding(tinyPrincipal, 1, 1);
        f.pikTerms.balanceCeiling = 2 * tinyPrincipal;
        h.fund(1, f);

        (, uint256 processed, bool fresh) = h.checkpoint(T + 4 * Q, 32);
        assertEq(processed, 4);
        assertTrue(fresh);
        AccrualLoans.Loan memory loan = h.loan(1);
        assertEq(loan.principal, tinyPrincipal);
        assertEq(loan.unpaidInterest, 0);
        assertEq(loan.unpaidCashInterest, 0);
        assertEq(loan.nextCapitalization, 0);
        assertFalse(loan.active);
        assertEq(h.snapshot(T + 4 * Q).gross, 0);
    }

    function test_maturityStubRemainsUncapitalizedAndCanBePaidOnItsCorrectLegs() public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        f.pikTerms.maturity = T + 365 days;
        f.pikTerms.balanceCeiling = 3 * P;
        h.fund(1, f);

        (, uint256 processed, bool fresh) = h.checkpoint(T + 365 days, 32);
        assertEq(processed, 5, "four coupons plus one maturity stub expected");
        assertTrue(fresh);
        AccrualLoans.Loan memory atMaturity = h.loan(1);
        (uint256 cash, uint256 pik,) = h.legs(1, T + 365 days);
        assertGt(pik, 0, "maturity stub was silently discarded or compounded");
        assertEq(cash + pik, atMaturity.unpaidInterest);
        assertEq(atMaturity.nextCapitalization, 0);
        assertFalse(atMaturity.active);

        AccrualLoans.LifecycleWork memory paid = h.repay(1, atMaturity.principal + pik, cash, T + 365 days);
        assertTrue(paid.repaid);
        assertEq(h.loan(1).principal, 0);
        assertEq(h.loan(1).unpaidInterest, 0);
        assertEq(h.loan(1).unpaidCashInterest, 0);
    }

    function test_bindingMixedCeilingPausesBothCurvesAndReceiptReopensOnlyFutureRoom() public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        f.pikTerms.balanceCeiling = P + 100e18;
        h.fund(1, f);

        (, uint256 firstProcessed, bool firstFresh) = h.checkpoint(T + 10 days, 32);
        assertGt(firstProcessed, 0, "the cap boundary was not independently scheduled");
        assertLe(firstProcessed, 2, "cap convergence exceeded its binary-search edge allowance");
        assertTrue(firstFresh);
        assertEq(h.loan(1).unpaidInterest, 100e18);
        assertEq(h.snapshot(T + 10 days).gross, 100e18);

        uint256 cashBefore = h.loan(1).unpaidCashInterest;
        assertGe(cashBefore, 10e18);
        h.repay(1, 0, 10e18, T + 10 days);
        assertEq(h.loan(1).unpaidInterest, 90e18);
        assertEq(h.loan(1).unpaidCashInterest, cashBefore - 10e18);
        assertEq(h.snapshot(T + 10 days).gross, 100e18, "receipt backfilled the clipped interval");

        (, uint256 secondProcessed, bool secondFresh) = h.checkpoint(T + 20 days, 32);
        assertGt(secondProcessed, 0);
        assertLe(secondProcessed, 2);
        assertTrue(secondFresh);
        assertEq(h.loan(1).unpaidInterest, 100e18);
        assertEq(h.snapshot(T + 20 days).gross, 110e18, "replenished room did not accrue prospectively once");
        assertEq(h.loan(1).frozenPikBasis, P, "cap replenishment rebased the PIK coupon");
    }

    function test_capPausedDueDateClassifiesVirtuallyCapitalizedPikAsPrincipalInEveryView() public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        f.pikTerms.balanceCeiling = P + 100e18;
        h.fund(1, f);
        (, uint256 processed, bool fresh) = h.checkpoint(T + 10 days, 32);
        assertGt(processed, 0);
        assertTrue(fresh);
        assertTrue(h.loan(1).active, "cap pause permanently stopped the loan");

        (uint256 principal, uint256 interest,) = h.face(1, T + Q);
        (uint256 cash, uint256 pik,) = h.legs(1, T + Q);
        assertGt(principal, P, "the due PIK was not virtually capitalized");
        assertEq(pik, 0, "the leg view still called virtually capitalized debt interest");
        assertEq(cash + pik, interest, "debt and leg views disagree on interest classification");
    }

    function testFuzz_principalTimingMatchesIndependentTwoLegReference(
        uint96 principalUnits,
        uint16 cashRateSeed,
        uint16 pikRateSeed,
        uint32 elapsedSeed,
        uint64 paidUnitsSeed
    ) public {
        PrincipalCase memory c;
        c.principal = (uint256(principalUnits) % 1_000_000_000 + 10_000) * SCALE;
        c.cashRate = uint16(uint256(cashRateSeed) % 4999 + 1);
        c.pikRate = uint16(uint256(pikRateSeed) % (9999 - c.cashRate) + 1);
        c.elapsed = uint64(uint256(elapsedSeed) % (Q - 1) + 1);
        c.paid = (uint256(paidUnitsSeed) % (c.principal / SCALE - 1) + 1) * SCALE;
        _runPrincipalCase(c);
    }

    function _runPrincipalCase(PrincipalCase memory c) private {
        h.fund(1, _funding(c.principal, c.cashRate, c.pikRate));
        AccrualLoans.LifecycleWork memory receipt = h.repay(1, c.paid, 0, T + c.elapsed);
        h.checkpoint(T + Q, 32);
        (uint256 expectedCash, uint256 expectedPik, uint256 expectedTotal) = _principalReference(c);
        assertEq(h.loan(1).principal, c.principal - c.paid + expectedPik);
        assertEq(h.loan(1).unpaidCashInterest, expectedCash);
        assertEq(h.loan(1).unpaidInterest, expectedCash);
        assertEq(h.snapshot(T + Q).gross - receipt.roundingLoss, expectedTotal);
    }

    function _principalReference(PrincipalCase memory c)
        private
        pure
        returns (uint256 cash, uint256 pik, uint256 total)
    {
        uint256 cashNumerator =
            c.principal * c.cashRate * c.elapsed + (c.principal - c.paid) * c.cashRate * (Q - c.elapsed);
        uint256 pikNumerator = c.principal * c.pikRate * Q;
        cash = _grid(cashNumerator / DENOMINATOR);
        total = _grid((cashNumerator + pikNumerator) / DENOMINATOR);
        pik = total - cash;
    }

    function testFuzz_rejectsEveryMalformedMixedFunding(uint8 mutation) public {
        AccrualLoans.MixedFunding memory f = _funding(P, CASH_RATE, PIK_RATE);
        mutation %= 6;
        if (mutation == 0) f.pikTerms.pik = false;
        else if (mutation == 1) f.pikTerms.frozenPikBasis = 1;
        else if (mutation == 2) f.pikTerms.rateBps = 0;
        else if (mutation == 3) f.cashRateBps = 0;
        else if (mutation == 4) f.cashRateBps = 9000;
        else f.pikTerms.yearSeconds = 365 days;
        vm.expectRevert(AccrualLoans.AccrualLoans_InvalidMixedTerms.selector);
        h.fund(1, f);
    }

    function testFuzz_longMixedSequencesMatchIndependentTwoLegReference(bytes32 seed) public {
        h.fund(1, _funding(P, CASH_RATE, PIK_RATE));
        MixedReference memory model = _reference(P, CASH_RATE, PIK_RATE);
        uint64 maturity = T + 4 * Q;

        for (uint256 period; period < 4; ++period) {
            uint64 periodStart = T + uint64(period) * Q;
            uint64 due = periodStart + Q;
            for (uint256 step = 1; step <= 5; ++step) {
                uint64 at = periodStart + uint64(uint256(Q) * step / 6);
                h.checkpoint(at, 32);
                uint256 entropy = uint256(keccak256(abi.encode(seed, period, step)));
                uint256 action = entropy % 5;

                if (action == 0 || action == 2) {
                    uint256 maximum = model.principal / 20 / SCALE;
                    if (maximum != 0) {
                        uint256 principalPaid = (entropy / 5 % maximum + 1) * SCALE;
                        uint256 cashPaid;
                        if (action == 2) {
                            (uint256 currentCash,) = _preview(model, at);
                            uint256 cashUnits = currentCash / SCALE;
                            if (cashUnits != 0) cashPaid = (entropy / 17 % cashUnits + 1) * SCALE;
                        }
                        h.repay(1, principalPaid, cashPaid, at);
                        _settle(model, at);
                        model.principal -= principalPaid;
                        model.totalUnpaid -= cashPaid;
                        model.cashUnpaid -= cashPaid;
                        model.cashBasis = model.principal;
                    }
                } else if (action == 1) {
                    (uint256 currentCash,) = _preview(model, at);
                    uint256 cashUnits = currentCash / SCALE;
                    if (cashUnits != 0) {
                        uint256 cashPaid = (entropy / 11 % cashUnits + 1) * SCALE;
                        h.repay(1, 0, cashPaid, at);
                        _settle(model, at);
                        model.totalUnpaid -= cashPaid;
                        model.cashUnpaid -= cashPaid;
                    }
                } else if (action == 3) {
                    _amendModel(model, at, due, maturity, entropy);
                }
                _assertReference(model, at);
            }

            h.checkpoint(due, 32);
            _settle(model, due);
            model.principal += model.totalUnpaid - model.cashUnpaid;
            model.totalUnpaid = model.cashUnpaid;
            _restart(model, due, true);
            _assertReference(model, due);
        }
        assertFalse(h.loan(1).active);
    }

    function testFuzz_stoppingMixedAccrualFreezesBothReferenceCurves(bytes32 seed) public {
        uint16 cashRate = uint16(uint256(seed) % 2500 + 1);
        uint16 pikRate = uint16(uint256(seed >> 16) % (9999 - cashRate) + 1);
        h.fund(1, _funding(P, cashRate, pikRate));
        MixedReference memory model = _reference(P, cashRate, pikRate);
        uint64 stoppedAt = T + uint64(uint256(seed >> 32) % (Q - 1) + 1);

        h.checkpoint(stoppedAt, 32);
        h.stop(1, stoppedAt);
        _settle(model, stoppedAt);
        (uint256 expectedCash, uint256 expectedTotal) = _preview(model, stoppedAt);
        vm.warp(stoppedAt + 365 days);
        (uint256 cash, uint256 pik,) = h.legs(1, stoppedAt + 365 days);
        assertEq(cash, expectedCash);
        assertEq(cash + pik, expectedTotal);
        assertFalse(h.loan(1).active);
        assertTrue(h.loan(1).permanentlyStopped);
    }

    function _amendModel(MixedReference memory model, uint64 at, uint64 due, uint64 maturity, uint256 entropy)
        private
    {
        uint16 cashRate = uint16(entropy / 19 % 1200 + 1);
        uint16 pikRate = uint16(entropy / 31 % 2400 + 1);
        AccrualLoans.Amendment memory pikTerms;
        pikTerms.balanceCeiling = 3 * P;
        pikTerms.yearSeconds = 360 days;
        pikTerms.rateBps = pikRate;
        pikTerms.nextPaymentDue = due;
        pikTerms.paymentInterval = Q;
        pikTerms.maturity = maturity;
        h.amendMixed(1, AccrualLoans.MixedAmendment({pikTerms: pikTerms, cashRateBps: cashRate}), at);
        _settle(model, at);
        model.cashRate = cashRate;
        model.pikRate = pikRate;
        _restart(model, at, false);
    }

    function _reference(uint256 principal, uint16 cashRate, uint16 pikRate)
        private
        pure
        returns (MixedReference memory r)
    {
        r.principal = principal;
        r.cashBasis = principal;
        r.pikBasis = principal;
        r.cashRate = cashRate;
        r.pikRate = pikRate;
        r.lastAt = T;
    }

    function _accrue(MixedReference memory r, uint64 at) private pure {
        uint256 elapsed = at - r.lastAt;
        r.cashNumerator += r.cashBasis * r.cashRate * elapsed;
        r.pikNumerator += r.pikBasis * r.pikRate * elapsed;
        r.lastAt = at;
    }

    function _cumulative(MixedReference memory r) private pure returns (uint256 cash, uint256 total) {
        uint256 cashWhole = r.cashNumerator / DENOMINATOR;
        cash = _grid(cashWhole);
        total = _grid((r.cashNumerator + r.pikNumerator) / DENOMINATOR);
    }

    function _preview(MixedReference memory r, uint64 at) private pure returns (uint256 cash, uint256 total) {
        uint256 elapsed = at - r.lastAt;
        uint256 cashNumerator = r.cashNumerator + r.cashBasis * r.cashRate * elapsed;
        uint256 pikNumerator = r.pikNumerator + r.pikBasis * r.pikRate * elapsed;
        uint256 cashWhole = cashNumerator / DENOMINATOR;
        cash = r.cashUnpaid + _grid(cashWhole) - r.settledCash;
        total = r.totalUnpaid + _grid((cashNumerator + pikNumerator) / DENOMINATOR) - r.settledTotal;
    }

    function _settle(MixedReference memory r, uint64 at) private pure {
        _accrue(r, at);
        (uint256 cash, uint256 total) = _cumulative(r);
        r.cashUnpaid += cash - r.settledCash;
        r.totalUnpaid += total - r.settledTotal;
        r.settledCash = cash;
        r.settledTotal = total;
    }

    function _restart(MixedReference memory r, uint64 at, bool rebasePik) private pure {
        r.cashNumerator = 0;
        r.pikNumerator = 0;
        r.settledCash = 0;
        r.settledTotal = 0;
        r.cashBasis = r.principal;
        if (rebasePik) r.pikBasis = r.principal;
        r.lastAt = at;
    }

    function _assertReference(MixedReference memory r, uint64 at) private view {
        (uint256 expectedCash, uint256 expectedTotal) = _preview(r, at);
        AccrualLoans.Loan memory actual = h.loan(1);
        (uint256 cash, uint256 pik,) = h.legs(1, at);
        assertEq(actual.principal, r.principal, "mixed principal drifted from reference");
        assertEq(cash, expectedCash, "cash leg drifted from reference");
        assertEq(cash + pik, expectedTotal, "aggregate interest drifted from reference");
        assertLe(cash, cash + pik, "cash subset exceeded aggregate interest");
    }

    function _assertSameFinancialState(
        MixedAccrualLoansHarness left,
        MixedAccrualLoansHarness right,
        uint256 id,
        uint64 at
    ) private view {
        AccrualLoans.Loan memory a = left.loan(id);
        AccrualLoans.Loan memory b = right.loan(id);
        assertEq(a.principal, b.principal, "receipt ordering changed principal");
        assertEq(a.unpaidInterest, b.unpaidInterest, "receipt ordering changed aggregate interest");
        assertEq(a.unpaidCashInterest, b.unpaidCashInterest, "receipt ordering changed cash interest");
        assertEq(a.mixedCashBasis, b.mixedCashBasis, "receipt ordering changed the forward cash basis");
        assertEq(a.frozenPikBasis, b.frozenPikBasis, "receipt ordering changed the frozen PIK basis");
        (uint256 aCash, uint256 aPik,) = left.legs(id, at);
        (uint256 bCash, uint256 bPik,) = right.legs(id, at);
        assertEq(aCash, bCash);
        assertEq(aPik, bPik);
        assertEq(left.snapshot(at).gross, right.snapshot(at).gross, "receipt ordering changed recognized income");
    }

    function _funding(uint256 principal, uint16 cashRate, uint16 pikRate)
        private
        pure
        returns (AccrualLoans.MixedFunding memory f)
    {
        f.pikTerms = AccrualLoans.Funding({
            principal: principal,
            balanceCeiling: 2 * principal,
            scale: SCALE,
            yearSeconds: 360 days,
            rateBps: pikRate,
            fundedAt: T,
            nextPaymentDue: T + Q,
            paymentInterval: Q,
            maturity: T + 4 * Q,
            pik: true,
            keys: [bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))],
            frozenPikBasis: 0,
            thirty360: false
        });
        f.cashRateBps = cashRate;
    }

    function _grid(uint256 amount) private pure returns (uint256) {
        return amount / SCALE * SCALE;
    }
}
