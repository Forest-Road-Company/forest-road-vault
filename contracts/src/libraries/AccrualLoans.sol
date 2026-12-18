// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {AccrualBook} from "./AccrualBook.sol";
import {AccrualMath} from "./AccrualMath.sol";
import {AccrualSchedule} from "./AccrualSchedule.sol";
import {AccrualSegments} from "./AccrualSegments.sol";
import {CivilDate30360} from "./CivilDate30360.sol";

/// @title AccrualLoans
/// @notice Reserve-local coordination of proved fixed cash and PIK loan terms.
/// @dev All functions are internal. The host authenticates funding, amendments, payments and
///      declaration times; locks callback-visible accounting; executes returned native posting,
///      receipt, rounding-loss and bridge work atomically; and emits the corresponding events.
///      This library makes no external calls or token/custody/registry writes. A caller must never
///      expose an external arbitrary timestamp, term, correction or loss setter around these APIs.
library AccrualLoans {
    using AccrualBook for AccrualBook.Book;
    using AccrualSchedule for AccrualSchedule.Heap;

    /// @notice Work reservations use an elapsed 365-day engineering year.
    uint256 internal constant YEAR = 365 days;
    /// @notice Conservative aggregate autonomous boundary envelope; no individual interval floor.
    /// @dev The contract can close 32 boundaries per transaction. Cold mixed-state measurement
    ///      fixes the funded keeper at 24 and 128 maintenance transactions per day. At this cap,
    ///      normal maximum work needs 12 checkpoint transactions per day; seven completely missed
    ///      days create fewer than 1,920 boundaries and use at most 80 catch-up transactions.
    ///      The former `YEAR + 400` value admitted one boundary every second (86,400 per day),
    ///      which no configured keeper could ever service and could hold every price-writing path
    ///      behind the global freshness gate indefinitely. This remains an aggregate capacity
    ///      limit: each note still selects its own contractual compounding interval.
    uint256 internal constant MAX_ANNUAL_WORK = 100_000;
    /// @notice Maximum chronological work returned by one keeper call.
    uint256 internal constant MAX_BATCH = 32;
    /// @notice The admitted AccrualMath basis domain also bounds every future contractual basis.
    uint256 internal constant MAX_BASIS = type(uint256).max / 10_000;

    /// @notice Embedded in the reserve's own ERC-7201 namespace.
    /// @dev LAYOUT-FROZEN: embedded or array storage; changing its width shifts later live fields.
    struct State {
        AccrualBook.Book book;
        mapping(uint256 facilityId => Loan) loans;
        uint256 annualWork;
    }

    /// @notice Contractual debt and the current arithmetic epoch, distinct from booked history.
    /// @dev unpaidInterest is canonical through the last closed technical segment. Current
    ///      unclosed interest is supplied by loanFace. Cash never adds unpaidInterest to basis.
    ///      Cap-paused loans retain active and their work reservation. nextCapitalization is zero
    ///      when no further signed boundary fits before maturity; for cash Actual/360 and Actual/365
    ///      it stores the signed payment due date, and for cash US 30/360 it tracks the internal
    ///      coupon period boundary without advancing ClaimBridge.nextPaymentDue.
    struct Loan {
        AccrualSegments.Terms terms;
        uint256 principal;
        uint256 unpaidInterest;
        uint256 balanceCeiling;
        uint256 frozenPikBasis;
        uint256 segmentBookBase;
        uint256 segmentCumulativeStart;
        uint256 workWeight;
        uint64 nextCapitalization;
        uint64 paymentInterval;
        uint64 legalMaturity;
        uint64 lastSettlement;
        uint64 closureNonce;
        bool pik;
        bool active;
        bool configured;
        bool permanentlyStopped;
        // Mixed cash/PIK fields are tail-appended to this mapping value. Legacy entries read zero.
        uint256 unpaidCashInterest;
        uint256 mixedCashBasis;
        uint256 mixedCashCarry;
        uint256 mixedPikCarry;
        uint256 mixedCashRemainder;
        uint256 mixedPikRemainder;
        uint256 mixedCashSegmentCumulativeStart;
        uint64 mixedRateStart;
        uint16 mixedCashRateBps;
        bool mixed;
        // Period-exact linearized US 30/360 fields pack into the remaining 21 bytes of this tail slot
        // (1 + 8 + 8 + 1 = 18 bytes used; 3 bytes remain free; 0 new storage slots).
        // Existing live entries read zero (thirty360 == false), preserving exact Actual/360 and Actual/365 curves.
        bool thirty360;
        uint64 periodNominalSeconds;
        uint64 periodActualSeconds;
        uint8 anchorDay;
    }

    /// @notice Validated funded terms; rate/day-count support is explicit in this representation.
    /// @dev frozenPikBasis == 0 uses principal for ordinary funding. A nonzero PIK value is only
    ///      for an authenticated prospective migration of an existing frozen contractual cursor;
    ///      it does not import or recreate any historical interest in Book. Cash requires zero.
    struct Funding {
        uint256 principal;
        uint256 balanceCeiling;
        uint256 scale;
        uint256 yearSeconds;
        uint16 rateBps;
        uint64 fundedAt;
        uint64 nextPaymentDue;
        uint64 paymentInterval;
        uint64 maturity;
        bool pik;
        bytes32[3] keys;
        uint256 frozenPikBasis;
        bool thirty360;
    }

    /// @notice New-facility terms for concurrent cash and PIK accrual.
    /// @dev `pikTerms.rateBps` is the PIK rate and its dates are capitalization dates. Cash and
    ///      PIK share Actual/360 or US 30/360, maturity, scale and the admitted aggregate ceiling.
    struct MixedFunding {
        Funding pikTerms;
        uint16 cashRateBps;
    }

    /// @notice Authenticated opening debt at terms.fundedAt, used as the migration cutoff.
    /// @dev recordedFace is the reserve face already backing issued tokens. Only the excess
    ///      of principal plus interest over that face enters Book as newly recognized income.
    ///      periodStart preserves the original contractual rounding cursor. The host must prove
    ///      every field, the legacy asset/identity mapping, the complete portfolio and stop status.
    ///      This internal routine authorizes no migration and performs no native ledger writes.
    struct Opening {
        Funding terms;
        uint256 recordedFace;
        uint256 interest;
        uint64 periodStart;
        bool permanentlyStopped;
    }

    /// @notice Forward terms proved by the bridge's existing signed amendment process.
    /// @dev nextPaymentDue replaces the future signed PIK boundary without capitalizing now.
    struct Amendment {
        uint256 balanceCeiling;
        uint256 yearSeconds;
        uint16 rateBps;
        uint64 nextPaymentDue;
        uint64 paymentInterval;
        uint64 maturity;
        bool thirty360;
    }

    /// @notice Prospective concurrent-leg terms proved by the bridge's mixed amendment path.
    struct MixedAmendment {
        Amendment pikTerms;
        uint16 cashRateBps;
    }

    /// @notice Work that the host must execute once, within its protected accounting operation.
    /// @dev posting raises recorded reserve/registry face; roundingLoss then reduces that face
    ///      through the native loss policy. Receipt reductions are separate from those effects.
    ///      A checkpoint's posting is zero: its income remains virtually backed until post or a
    ///      lifecycle operation. capitalized is only a PIK debt reclassification, never new yield.
    struct LifecycleWork {
        uint256 facilityId;
        uint64 closureNonce;
        uint64 at;
        uint256 positiveCorrection;
        uint256 roundingLoss;
        uint256 posting;
        uint256 principalReduction;
        uint256 interestReduction;
        uint256 capitalized;
        uint64 previousDue;
        uint64 nextDue;
        bool stopped;
        bool repaid;
    }

    /// @dev One aggregate segment backed by two fixed-rate curves.
    struct MixedSegment {
        uint256 cumulativeStart;
        uint256 cashCumulativeStart;
        uint256 amount;
        uint64 end;
    }

    /// @notice No contractual metadata was configured for this identifier.
    error AccrualLoans_Unknown(uint256 facilityId);
    /// @notice Default/declaration or complete repayment cannot be reversed by an amendment.
    error AccrualLoans_Inactive(uint256 facilityId);
    /// @notice Funded principal, ceiling or optional PIK migration basis is invalid.
    error AccrualLoans_InvalidFunding();
    /// @notice Opening debt cannot reduce recognized backing or discard its contractual cursor.
    error AccrualLoans_InvalidOpening();
    /// @notice Signed due, interval and maturity must define a valid forward schedule.
    error AccrualLoans_InvalidSchedule();
    /// @notice A future balance ceiling exceeds the admitted math domain.
    error AccrualLoans_InvalidCeiling(uint256 ceiling);
    /// @notice The resulting aggregate annual work reservation exceeds the engineering ceiling.
    error AccrualLoans_WorkCapacity(uint256 requested);
    /// @notice A maintenance request must process between one and 32 boundaries.
    error AccrualLoans_BadBatch(uint256 maximum);
    /// @notice A payment must be positive and its combined legs must lie on the reserve grid.
    error AccrualLoans_BadPayment();
    /// @notice Existing PIK payment semantics require a zero separately designated interest leg.
    error AccrualLoans_PikInterestLeg();
    /// @notice A payment cannot discharge more than its contractual claim.
    error AccrualLoans_PaymentAboveDebt();
    /// @notice A closure failed the mathematically proved canonical/interpolation discrepancy bound.
    error AccrualLoans_CorrectionOutsideBound(uint256 discrepancy, uint256 scale);
    /// @notice Retirement requires the entire contractual debt to be discharged and stopped.
    error AccrualLoans_Unsettled(uint256 facilityId);
    /// @notice An amount or closure sequence would exceed its stored integer domain.
    error AccrualLoans_Overflow();
    /// @notice Mixed entry points require two positive fixed rates whose sum fits the protocol cap.
    error AccrualLoans_InvalidMixedTerms();
    /// @notice A mixed facility cannot be changed through a legacy single-leg lifecycle entry point.
    error AccrualLoans_MixedLifecycleRequired(uint256 facilityId);

    /// @notice Initializes the reserve-local book at the host's accepted current timestamp.
    function initialize(State storage self, uint64 at, uint16 feeBps) internal {
        self.book.initialize(at, feeBps);
    }

    /// @notice Registers funded fixed-rate debt and opens its first eligible segment.
    /// @dev principal includes the host's proved financed-fee treatment. Both principal and the
    ///      entire future balance ceiling must fit AccrualMath's existing basis domain.
    function fund(State storage self, uint256 facilityId, Funding memory funded) internal {
        _fund(self, facilityId, funded, 0, false);
    }

    /// @notice Registers one facility with concurrent cash and PIK curves.
    function fundMixed(State storage self, uint256 facilityId, MixedFunding memory funded) internal {
        Funding memory pikTerms = funded.pikTerms;
        if (
            !pikTerms.pik || pikTerms.frozenPikBasis != 0 || pikTerms.rateBps == 0 || funded.cashRateBps == 0
                || uint256(pikTerms.rateBps) + funded.cashRateBps > 10_000 || pikTerms.yearSeconds != 360 days
        ) revert AccrualLoans_InvalidMixedTerms();
        _fund(self, facilityId, pikTerms, funded.cashRateBps, true);
    }

    function _fund(State storage self, uint256 facilityId, Funding memory funded, uint16 cashRateBps, bool mixed)
        private
    {
        if (funded.principal == 0 || funded.principal > MAX_BASIS || funded.balanceCeiling < funded.principal) {
            revert AccrualLoans_InvalidFunding();
        }
        if (funded.frozenPikBasis > MAX_BASIS || (!funded.pik && funded.frozenPikBasis != 0)) {
            revert AccrualLoans_InvalidFunding();
        }
        if (funded.thirty360 && funded.yearSeconds != 360 days) revert AccrualLoans_InvalidFunding();
        _validateCeiling(funded.balanceCeiling);
        _validateSchedule(funded.fundedAt, funded.nextPaymentDue, funded.paymentInterval, funded.maturity);
        AccrualMath.periodAmount(
            funded.principal, funded.rateBps, 0, funded.yearSeconds, funded.scale, funded.balanceCeiling
        );
        self.book.register(facilityId, funded.keys, funded.fundedAt);
        Loan storage loan = self.loans[facilityId];
        loan.principal = funded.principal;
        loan.balanceCeiling = funded.balanceCeiling;
        loan.frozenPikBasis = funded.frozenPikBasis == 0 ? funded.principal : funded.frozenPikBasis;
        loan.nextCapitalization = funded.nextPaymentDue;
        loan.paymentInterval = funded.paymentInterval;
        loan.legalMaturity = funded.maturity;
        loan.lastSettlement = funded.fundedAt;
        loan.pik = funded.pik;
        loan.active = true;
        loan.configured = true;
        loan.mixed = mixed;
        loan.thirty360 = funded.thirty360;
        loan.anchorDay = funded.thirty360 ? CivilDate30360.anchorDayOf(funded.nextPaymentDue) : 0;
        loan.mixedCashBasis = mixed ? funded.principal : 0;
        loan.mixedCashRateBps = cashRateBps;
        loan.mixedRateStart = mixed ? funded.fundedAt : 0;
        loan.terms.rateBps = funded.rateBps;
        loan.terms.yearSeconds = funded.yearSeconds;
        loan.terms.scale = funded.scale;
        uint16 workRate = mixed ? funded.rateBps + cashRateBps : funded.rateBps;
        _replaceWork(self, loan, _weight(funded.pik || funded.thirty360, workRate, funded.paymentInterval));
        _newEpoch(loan, funded.fundedAt);
        _open(self, facilityId, loan, funded.fundedAt);
    }

    /// @notice Imports one proved opening debt without charging already recognized principal twice.
    /// @dev Zero new income represents an opening already settled through the legacy system.
    ///      Active PIK inputs must already identify their next future contractual boundary;
    ///      zero is permitted for the final maturity stub. Historical capitalization and all
    ///      balance assertions are proved by the host, not reconstructed from a guessed history.
    ///      Future increments subtract the original period's cumulative entitlement at cutoff,
    ///      retaining fractional entitlement instead of restarting its rounding clock.
    function importOpening(State storage self, uint256 facilityId, Opening memory opening)
        internal
        returns (uint256 income)
    {
        Loan memory imported = _openingLoan(opening);
        uint64 at = opening.terms.fundedAt;
        self.book.register(facilityId, opening.terms.keys, at);
        self.loans[facilityId] = imported;
        Loan storage loan = self.loans[facilityId];
        income = _add(loan.principal, loan.unpaidInterest) - opening.recordedFace;
        if (income != 0) self.book.creditStoppedCorrection(facilityId, income, at);
        if (loan.active) {
            _replaceWork(self, loan, _weight(loan.pik, loan.terms.rateBps, loan.paymentInterval));
            _openLegacySingle(self, facilityId, loan, at);
        }
    }

    /// @dev Constructs the validated opening without mutating the book or its reservation totals.
    function _openingLoan(Opening memory opening) private pure returns (Loan memory loan) {
        Funding memory f = opening.terms;
        uint64 at = f.fundedAt;
        uint256 face = _add(f.principal, opening.interest);
        if (face == 0 || face > f.balanceCeiling || opening.recordedFace > face) {
            revert AccrualLoans_InvalidOpening();
        }
        _validateCeiling(f.balanceCeiling);
        if (f.frozenPikBasis > MAX_BASIS || (!f.pik && f.frozenPikBasis != 0) || f.thirty360) {
            revert AccrualLoans_InvalidOpening();
        }
        bool active = !opening.permanentlyStopped && at < f.maturity;
        if (
            opening.periodStart > at || opening.periodStart >= f.maturity || f.paymentInterval == 0
                || (f.nextPaymentDue != 0 && (f.nextPaymentDue > f.maturity || f.paymentInterval > f.nextPaymentDue))
                || (active && f.pik && f.nextPaymentDue != 0 && f.nextPaymentDue <= at)
        ) revert AccrualLoans_InvalidOpening();
        uint256 basis = f.pik && f.frozenPikBasis != 0 ? f.frozenPikBasis : f.principal;
        uint64 periodEnd =
            f.pik && f.nextPaymentDue != 0 && f.nextPaymentDue > opening.periodStart ? f.nextPaymentDue : f.maturity;
        uint64 through = at < periodEnd ? at : periodEnd;
        uint256 previous = AccrualMath.periodAmount(
            basis, f.rateBps, through - opening.periodStart, f.yearSeconds, f.scale, type(uint256).max
        );
        loan.principal = f.principal;
        loan.unpaidInterest = opening.interest;
        loan.balanceCeiling = f.balanceCeiling;
        loan.frozenPikBasis = basis;
        loan.nextCapitalization = f.nextPaymentDue;
        loan.paymentInterval = f.paymentInterval;
        loan.legalMaturity = f.maturity;
        loan.lastSettlement = at;
        loan.pik = f.pik;
        loan.active = active;
        loan.configured = true;
        loan.permanentlyStopped = opening.permanentlyStopped;
        loan.terms = AccrualSegments.Terms({
            basis: basis,
            yearSeconds: f.yearSeconds,
            scale: f.scale,
            cap: _add(previous, f.balanceCeiling - face),
            periodStart: opening.periodStart,
            periodEnd: periodEnd,
            maturity: f.maturity,
            rateBps: f.rateBps
        });
    }

    /// @notice Processes at most 32 chronological boundaries and commits partial progress.
    /// @return work Fixed-capacity result array; only its first processed elements are populated.
    /// @return processed Number of populated work entries and completed boundaries.
    /// @return fresh Whether all due boundaries have been processed through at.
    function checkpoint(State storage self, uint64 at, uint256 maximum)
        internal
        returns (LifecycleWork[] memory work, uint256 processed, bool fresh)
    {
        if (maximum == 0 || maximum > MAX_BATCH) revert AccrualLoans_BadBatch(maximum);
        work = new LifecycleWork[](maximum);
        while (processed < maximum && self.book.schedule.count() != 0) {
            if (self.book.schedule.peek().deadline > at) break;
            (uint256 id, uint64 boundary,) = self.book.finishNext(at);
            Loan storage loan = _loan(self, id);
            LifecycleWork memory item = _work(id, boundary);
            (uint256 earned, uint256 cashEarned) = _segmentEarned(loan, boundary);
            loan.unpaidInterest = _add(loan.unpaidInterest, earned);
            if (loan.mixed) loan.unpaidCashInterest = _add(loan.unpaidCashInterest, cashEarned);
            loan.lastSettlement = boundary;
            if (loan.pik && boundary == loan.nextCapitalization) {
                _capitalize(loan, item);
                loan.nextCapitalization = _nextDue(loan, boundary);
                item.nextDue = loan.nextCapitalization;
                if (boundary < loan.legalMaturity) _newEpoch(loan, boundary);
            } else if (!loan.pik && loan.thirty360 && boundary == loan.nextCapitalization) {
                // Cash-only 30/360 rolls its internal coupon period without capitalizing interest
                // and without advancing the bridge's delinquency due date (item.nextDue remains 0).
                loan.nextCapitalization = _nextDue(loan, boundary);
                if (boundary < loan.legalMaturity) _newEpoch(loan, boundary);
            }
            if (boundary == loan.legalMaturity) {
                _deactivate(self, loan);
                item.stopped = true;
            } else {
                _open(self, id, loan, boundary);
            }
            work[processed++] = item;
        }
        fresh = self.book.schedule.count() == 0 || self.book.schedule.peek().deadline > at;
        if (fresh) self.book.checkpoint(at);
    }

    /// @notice Aligns exact contractual debt, returns native receipt work, then resumes forward.
    /// @dev The host proves the original attested legs and measured custody. A PIK principal leg
    ///      can discharge uncapitalized interest after capitalized principal; its interest leg is
    ///      zero. Cash legs discharge their own separate balances. Only the sum must lie on-grid.
    function repay(State storage self, uint256 facilityId, uint256 principalLeg, uint256 interestLeg, uint64 at)
        internal
        returns (LifecycleWork memory work)
    {
        Loan storage loan = _loan(self, facilityId);
        uint256 paid = _add(principalLeg, interestLeg);
        if (paid == 0 || paid % loan.terms.scale != 0) revert AccrualLoans_BadPayment();
        if (loan.pik && !loan.mixed && interestLeg != 0) revert AccrualLoans_PikInterestLeg();
        bool capPaused = loan.mixed ? _mixedCapReached(loan, at) : _capReached(loan, at);
        work = _close(self, facilityId, loan, at);
        if (loan.mixed) {
            uint256 unpaidPik = loan.unpaidInterest - loan.unpaidCashInterest;
            if (principalLeg > _add(loan.principal, unpaidPik) || interestLeg > loan.unpaidCashInterest) {
                revert AccrualLoans_PaymentAboveDebt();
            }
            work.principalReduction = principalLeg < loan.principal ? principalLeg : loan.principal;
            uint256 pikReduction = principalLeg - work.principalReduction;
            work.interestReduction = pikReduction + interestLeg;
            loan.principal -= work.principalReduction;
            loan.unpaidInterest -= work.interestReduction;
            loan.unpaidCashInterest -= interestLeg;
        } else if (loan.pik) {
            if (principalLeg > _add(loan.principal, loan.unpaidInterest)) revert AccrualLoans_PaymentAboveDebt();
            work.principalReduction = principalLeg < loan.principal ? principalLeg : loan.principal;
            work.interestReduction = principalLeg - work.principalReduction;
        } else {
            if (principalLeg > loan.principal || interestLeg > loan.unpaidInterest) {
                revert AccrualLoans_PaymentAboveDebt();
            }
            work.principalReduction = principalLeg;
            work.interestReduction = interestLeg;
        }
        if (!loan.mixed) {
            loan.principal -= work.principalReduction;
            loan.unpaidInterest -= work.interestReduction;
        }
        // CX-01: a quote can land after another block has earned interest. Once every
        // unit of capital is returned, that small unpaid interest is still owed, but
        // the old capital must never remain the basis of another PIK coupon. Preserve
        // mixed-leg fractional carry before changing its prospective basis; interest
        // itself compounds only at the signed capitalization boundary.
        bool retiredPikCapital = loan.pik && loan.principal == 0 && loan.frozenPikBasis != 0;
        if (retiredPikCapital) {
            if (loan.mixed && loan.active && !capPaused && at < loan.legalMaturity && at < loan.terms.periodEnd) {
                _rollMixedRates(loan, at);
            }
            loan.frozenPikBasis = 0;
        }
        if (loan.principal == 0 && loan.unpaidInterest == 0) {
            _deactivate(self, loan);
            loan.permanentlyStopped = true;
            work.stopped = true;
            work.repaid = true;
        } else if (loan.active && at < loan.legalMaturity) {
            if (!loan.pik && loan.thirty360) _advanceCashPeriod(loan, at);
            // Replenishing a binding cap starts now; it cannot backfill clipped historical time.
            // Cash principal changes rebase only prospectively. On US 30/360 mid-period rebases
            // preserve the epoch's fixed (periodNominalSeconds / periodActualSeconds) slope so
            // partial principal repayments or cap recoveries never double-count February or leak
            // 31-day months. Otherwise keep the original epoch/curve, especially for a partial
            // PIK principal payment in a frozen period.
            if (at >= loan.terms.periodEnd) {
                _newEpoch(loan, at);
            } else if (
                loan.thirty360 && (capPaused || (!loan.pik && principalLeg != 0) || (retiredPikCapital && !loan.mixed))
            ) {
                _rebaseThirty360(loan, at);
            } else if (capPaused || (!loan.pik && principalLeg != 0) || (retiredPikCapital && !loan.mixed)) {
                _newEpoch(loan, at);
            } else if (loan.mixed && (work.principalReduction != 0 || retiredPikCapital)) {
                if (!retiredPikCapital) _rollMixedRates(loan, at);
                loan.mixedCashBasis = loan.principal;
                loan.terms.cap = _add(loan.terms.cap, paid);
            } else {
                // No clipped time exists before the cap is reached. Retain the same cumulative
                // curve and expand its ceiling by the proved debt repayment instead of losing
                // the original period's fractional entitlement through an unnecessary restart.
                loan.terms.cap = _add(loan.terms.cap, paid);
            }
            _open(self, facilityId, loan, at);
        } else if (at >= loan.legalMaturity) {
            _deactivate(self, loan);
            work.stopped = true;
        }
    }

    /// @notice Applies authenticated forward terms after closing the old arithmetic at at.
    /// @dev The signed nextPaymentDue replaces the future PIK capitalization date. No principal
    ///      reclassification or PIK rebasing occurs merely because this amendment was signed.
    function amend(State storage self, uint256 facilityId, Amendment memory changed, uint64 at)
        internal
        returns (LifecycleWork memory work)
    {
        Loan storage loan = _loan(self, facilityId);
        if (loan.mixed) revert AccrualLoans_MixedLifecycleRequired(facilityId);
        if (loan.permanentlyStopped) revert AccrualLoans_Inactive(facilityId);
        if (changed.thirty360 && changed.yearSeconds != 360 days) revert AccrualLoans_InvalidFunding();
        _validateCeiling(changed.balanceCeiling);
        _validateSchedule(at, changed.nextPaymentDue, changed.paymentInterval, changed.maturity);
        AccrualMath.periodAmount(loan.terms.basis, changed.rateBps, 0, changed.yearSeconds, loan.terms.scale, 0);
        uint64 previousDue = loan.nextCapitalization;
        work = _close(self, facilityId, loan, at);
        _replaceWork(self, loan, _weight(loan.pik || changed.thirty360, changed.rateBps, changed.paymentInterval));
        loan.active = true;
        work.previousDue = previousDue;
        work.nextDue = changed.nextPaymentDue;
        loan.nextCapitalization = changed.nextPaymentDue;
        loan.paymentInterval = changed.paymentInterval;
        loan.legalMaturity = changed.maturity;
        loan.balanceCeiling = changed.balanceCeiling;
        loan.terms.rateBps = changed.rateBps;
        loan.terms.yearSeconds = changed.yearSeconds;
        loan.thirty360 = changed.thirty360;
        loan.anchorDay = changed.thirty360 ? CivilDate30360.anchorDayOf(changed.nextPaymentDue) : 0;
        _newEpoch(loan, at);
        _open(self, facilityId, loan, at);
    }

    /// @notice Applies authenticated prospective rates and PIK dates to a mixed facility.
    function amendMixed(State storage self, uint256 facilityId, MixedAmendment memory changed, uint64 at)
        internal
        returns (LifecycleWork memory work)
    {
        Loan storage loan = _loan(self, facilityId);
        Amendment memory pikTerms = changed.pikTerms;
        if (!loan.mixed) revert AccrualLoans_MixedLifecycleRequired(facilityId);
        if (
            loan.permanentlyStopped || pikTerms.rateBps == 0 || changed.cashRateBps == 0
                || uint256(pikTerms.rateBps) + changed.cashRateBps > 10_000 || pikTerms.yearSeconds != 360 days
        ) {
            if (loan.permanentlyStopped) revert AccrualLoans_Inactive(facilityId);
            revert AccrualLoans_InvalidMixedTerms();
        }
        _validateCeiling(pikTerms.balanceCeiling);
        _validateSchedule(at, pikTerms.nextPaymentDue, pikTerms.paymentInterval, pikTerms.maturity);
        AccrualMath.periodAmount(loan.frozenPikBasis, pikTerms.rateBps, 0, pikTerms.yearSeconds, loan.terms.scale, 0);
        AccrualMath.periodAmount(loan.principal, changed.cashRateBps, 0, pikTerms.yearSeconds, loan.terms.scale, 0);
        uint64 previousDue = loan.nextCapitalization;
        work = _close(self, facilityId, loan, at);
        _replaceWork(self, loan, _weight(true, pikTerms.rateBps + changed.cashRateBps, pikTerms.paymentInterval));
        loan.active = true;
        work.previousDue = previousDue;
        work.nextDue = pikTerms.nextPaymentDue;
        loan.nextCapitalization = pikTerms.nextPaymentDue;
        loan.paymentInterval = pikTerms.paymentInterval;
        loan.legalMaturity = pikTerms.maturity;
        loan.balanceCeiling = pikTerms.balanceCeiling;
        loan.terms.rateBps = pikTerms.rateBps;
        loan.terms.yearSeconds = pikTerms.yearSeconds;
        loan.mixedCashRateBps = changed.cashRateBps;
        loan.thirty360 = pikTerms.thirty360;
        loan.anchorDay = pikTerms.thirty360 ? CivilDate30360.anchorDayOf(pikTerms.nextPaymentDue) : 0;
        _newEpoch(loan, at);
        _open(self, facilityId, loan, at);
    }

    /// @notice Aligns and permanently stops accrual before the host's default/acceleration action.
    /// @dev The host posts the returned face and resolves any rounding loss before default snapshots.
    function stop(State storage self, uint256 facilityId, uint64 at) internal returns (LifecycleWork memory work) {
        Loan storage loan = _loan(self, facilityId);
        work = _close(self, facilityId, loan, at);
        _deactivate(self, loan);
        loan.permanentlyStopped = true;
        work.stopped = true;
    }

    /// @notice Services signed PIK dates that have no positive queued interest work.
    /// @dev Scheduled loans, non-30/360 cash loans, inactive loans and future dormant dates are
    ///      unchanged. Dormant cash-only 30/360 loans deactivate cleanly at or after legal maturity.
    ///      Existing unpaid PIK is capitalized once; only proven zero-income successors are
    ///      skipped arithmetically. The shared Book checkpoint stores already-visible growth
    ///      without adding entitlement, posting, closing/reopening a segment or minting yield.
    ///      The host applies only a nonzero later signed nextDue to its bridge and uses legal
    ///      maturity as the balloon deadline once no signed capitalization boundary remains.
    function serviceDormant(State storage self, uint256 facilityId, uint64 at)
        internal
        returns (LifecycleWork memory work)
    {
        Loan storage loan = _loan(self, facilityId);
        self.book.requireFresh(at);
        work = _work(facilityId, at);
        if (self.book.entries[facilityId].scheduled || !loan.active) return work;
        if (!loan.pik && (!loan.thirty360 || at < loan.legalMaturity)) return work;
        if (at < loan.legalMaturity && (loan.nextCapitalization == 0 || loan.nextCapitalization > at)) return work;
        self.book.checkpoint(at);
        if (loan.pik) _settleDormantPik(loan, work, at);
        loan.lastSettlement = at;
        if (at >= loan.legalMaturity) {
            _deactivate(self, loan);
            work.stopped = true;
        }
    }

    /// @notice Takes already-recognized posting work without resetting a contractual curve.
    function post(State storage self, uint256 facilityId, uint64 at) internal returns (uint256 amount) {
        _loan(self, facilityId);
        self.book.requireFresh(at);
        amount = self.book.takePosting(facilityId, at);
    }

    /// @notice Retires a completely paid, stopped, posted facility while retaining its known-ID tombstone.
    function retire(State storage self, uint256 facilityId, uint64 at) internal {
        Loan storage loan = _loan(self, facilityId);
        if (loan.active || loan.principal != 0 || loan.unpaidInterest != 0) revert AccrualLoans_Unsettled(facilityId);
        self.book.retire(facilityId, at);
    }

    /// @notice Exact contractual face through the book's coherent current frontier, in O(1).
    /// @dev This is not a replacement for the booked accounting carrier used by reserve NAV.
    function loanFace(State storage self, uint256 facilityId, uint64 at)
        internal
        view
        returns (uint256 principal, uint256 interest, uint64 accruedThrough)
    {
        Loan storage loan = _loan(self, facilityId);
        accruedThrough = self.book.snapshot(at).accruedThrough;
        principal = loan.principal;
        interest = loan.unpaidInterest;
        if (self.book.entries[facilityId].scheduled) {
            (uint256 earned,) = _segmentEarned(loan, accruedThrough);
            interest = _add(interest, earned);
        }
        if (
            loan.active && loan.pik && !self.book.entries[facilityId].scheduled && loan.nextCapitalization != 0
                && loan.nextCapitalization <= accruedThrough && loan.nextCapitalization <= loan.legalMaturity
        ) {
            if (loan.mixed) {
                uint256 cashInterest = loan.unpaidCashInterest;
                principal = _add(principal, interest - cashInterest);
                interest = cashInterest;
            } else {
                principal = _add(principal, interest);
                interest = 0;
            }
        }
    }

    /// @notice Current unpaid cash and PIK interest through the coherent Book frontier.
    function loanInterestLegs(State storage self, uint256 facilityId, uint64 at)
        internal
        view
        returns (uint256 cash, uint256 pik, uint64 accruedThrough)
    {
        Loan storage loan = _loan(self, facilityId);
        accruedThrough = self.book.snapshot(at).accruedThrough;
        cash = loan.unpaidCashInterest;
        uint256 total = loan.unpaidInterest;
        if (self.book.entries[facilityId].scheduled) {
            (uint256 earned, uint256 cashEarned) = _segmentEarned(loan, accruedThrough);
            total = _add(total, earned);
            cash = _add(cash, cashEarned);
        }
        pik = total - cash;
        // A binding ceiling can leave a live mixed loan unscheduled before its signed PIK
        // date. The servicing path capitalizes that stored PIK in O(1) when the date arrives,
        // and loanFace already presents the same debt as principal. Mirror that virtual
        // classification here so callers cannot add a stale PIK-interest leg to a principal
        // balance that already includes it.
        if (
            loan.mixed && loan.active && !self.book.entries[facilityId].scheduled && loan.nextCapitalization != 0
                && loan.nextCapitalization <= accruedThrough && loan.nextCapitalization <= loan.legalMaturity
        ) pik = 0;
    }

    /// @dev Stops the local interpolation, aligns the canonical contribution and consumes posting.
    function _close(State storage self, uint256 id, Loan storage loan, uint64 at)
        private
        returns (LifecycleWork memory work)
    {
        self.book.requireFresh(at);
        work = _work(id, at);
        if (loan.closureNonce == type(uint64).max) revert AccrualLoans_Overflow();
        work.closureNonce = ++loan.closureNonce;
        if (self.book.entries[id].scheduled) {
            self.book.stop(id, at);
            uint256 recognized = self.book.earned(id, at) - loan.segmentBookBase;
            (uint256 canonical, uint256 cashCanonical) = _segmentEarned(loan, at);
            if (canonical > recognized) {
                work.positiveCorrection = canonical - recognized;
                if (work.positiveCorrection > loan.terms.scale) {
                    revert AccrualLoans_CorrectionOutsideBound(work.positiveCorrection, loan.terms.scale);
                }
                self.book.creditStoppedCorrection(id, work.positiveCorrection, at);
            } else {
                work.roundingLoss = recognized - canonical;
                if (work.roundingLoss >= loan.terms.scale) {
                    revert AccrualLoans_CorrectionOutsideBound(work.roundingLoss, loan.terms.scale);
                }
            }
            loan.unpaidInterest = _add(loan.unpaidInterest, canonical);
            if (loan.mixed) loan.unpaidCashInterest = _add(loan.unpaidCashInterest, cashCanonical);
        } else if (loan.active) {
            _settleDormantPik(loan, work, at);
        }
        work.posting = self.book.takePosting(id, at);
        loan.lastSettlement = at;
    }

    /// @dev Opens only useful positive-entitlement work; zero-rate/cap-paused periods do not loop.
    function _open(State storage self, uint256 id, Loan storage loan, uint64 at) private {
        if (!loan.active || at >= loan.legalMaturity) return;
        if (loan.mixed) {
            MixedSegment memory mixed = _planMixed(loan, at);
            if (mixed.end == at) return;
            loan.segmentBookBase = self.book.earned(id, at);
            loan.segmentCumulativeStart = mixed.cumulativeStart;
            loan.mixedCashSegmentCumulativeStart = mixed.cashCumulativeStart;
            self.book.open(id, mixed.amount, at, mixed.end);
            return;
        }
        if (loan.terms.rateBps == 0 || (!loan.pik && loan.terms.basis == 0)) return;
        // An imported zero-basis PIK period can still capitalize existing unpaid interest,
        // creating a positive basis at its next signed date. Keep that boundary scheduled.
        // A dormant PIK period is skipped only if both its remaining entitlement and every
        // unchanged successor are zero. The prospective next basis includes existing unpaid
        // income, so a pending capitalization that enables a positive next coupon is scheduled.
        // A longer first period is not mistaken for a zero regular short coupon.
        if (loan.pik) {
            uint256 remaining = _cumulativeSingle(loan, loan.terms.periodEnd) - _cumulativeSingle(loan, at);
            uint256 nextBasis = _add(_add(loan.principal, loan.unpaidInterest), remaining);
            uint256 room = nextBasis < loan.balanceCeiling ? loan.balanceCeiling - nextBasis : 0;
            uint64 nextSpan = loan.thirty360 && loan.paymentInterval <= type(uint64).max - 2 days
                ? loan.paymentInterval + 2 days
                : loan.paymentInterval;
            if (
                remaining == 0
                    && AccrualMath.periodAmount(
                        nextBasis, loan.terms.rateBps, nextSpan, loan.terms.yearSeconds, loan.terms.scale, room
                    ) == 0
            ) return;
        } else if (loan.thirty360) {
            uint64 effectiveEnd = loan.terms.periodEnd < loan.legalMaturity ? loan.terms.periodEnd : loan.legalMaturity;
            uint256 remaining = _cumulativeSingle(loan, effectiveEnd) - _cumulativeSingle(loan, at);
            uint256 face = _add(loan.principal, loan.unpaidInterest);
            uint256 room = face < loan.balanceCeiling ? loan.balanceCeiling - face : 0;
            uint64 nextSpan =
                loan.paymentInterval <= type(uint64).max - 2 days ? loan.paymentInterval + 2 days : loan.paymentInterval;
            if (
                remaining == 0
                    && (
                        effectiveEnd == loan.legalMaturity
                            || AccrualMath.periodAmount(
                                loan.terms.basis, loan.terms.rateBps, nextSpan, loan.terms.yearSeconds, loan.terms.scale, room
                            ) == 0
                    )
            ) return;
        } else {
            if (AccrualSegments.cumulative(loan.terms, loan.legalMaturity) == 0) return;
        }
        AccrualSegments.Segment memory segment = loan.thirty360
            ? CivilDate30360.planThirty360(loan.terms, loan.periodNominalSeconds, loan.periodActualSeconds, at)
            : AccrualSegments.plan(loan.terms, at);
        if (segment.end == at) return;
        loan.segmentBookBase = self.book.earned(id, at);
        loan.segmentCumulativeStart = segment.cumulativeStart;
        self.book.open(id, segment.amount, at, segment.end);
    }

    /// @dev Legacy-migration opener for non-mixed, non-30/360 single-leg loans.
    function _openLegacySingle(State storage self, uint256 id, Loan storage loan, uint64 at) private {
        if (!loan.active || at >= loan.legalMaturity) return;
        if (loan.terms.rateBps == 0 || (!loan.pik && loan.terms.basis == 0)) return;
        if (loan.pik) {
            uint256 remaining = AccrualSegments.cumulative(loan.terms, loan.terms.periodEnd)
                - AccrualSegments.cumulative(loan.terms, at);
            uint256 nextBasis = _add(_add(loan.principal, loan.unpaidInterest), remaining);
            uint256 room = nextBasis < loan.balanceCeiling ? loan.balanceCeiling - nextBasis : 0;
            if (
                remaining == 0
                    && AccrualMath.periodAmount(
                        nextBasis, loan.terms.rateBps, loan.paymentInterval, loan.terms.yearSeconds, loan.terms.scale, room
                    ) == 0
            ) return;
        } else {
            if (AccrualSegments.cumulative(loan.terms, loan.legalMaturity) == 0) return;
        }
        AccrualSegments.Segment memory segment = AccrualSegments.plan(loan.terms, at);
        if (segment.end == at) return;
        loan.segmentBookBase = self.book.earned(id, at);
        loan.segmentCumulativeStart = segment.cumulativeStart;
        self.book.open(id, segment.amount, at, segment.end);
    }

    /// @dev A new arithmetic epoch preserves the signed PIK basis while refreshing available room.
    function _newEpoch(Loan storage loan, uint64 at) private {
        loan.terms.basis = loan.pik ? loan.frozenPikBasis : loan.principal;
        loan.terms.periodStart = at;
        loan.terms.periodEnd =
            (loan.pik || loan.thirty360) && loan.nextCapitalization != 0 ? loan.nextCapitalization : loan.legalMaturity;
        loan.terms.maturity = loan.legalMaturity;
        uint256 face = _add(loan.principal, loan.unpaidInterest);
        loan.terms.cap = face < loan.balanceCeiling ? loan.balanceCeiling - face : 0;
        if (loan.thirty360) {
            uint64 effectiveEnd = loan.terms.periodEnd < loan.legalMaturity ? loan.terms.periodEnd : loan.legalMaturity;
            loan.periodActualSeconds = at < effectiveEnd ? effectiveEnd - at : 0;
            loan.periodNominalSeconds = at < effectiveEnd ? CivilDate30360.us30360Seconds(at, effectiveEnd) : 0;
        } else {
            loan.periodNominalSeconds = 0;
            loan.periodActualSeconds = 0;
        }
        if (loan.mixed) {
            loan.mixedCashBasis = loan.principal;
            loan.mixedCashCarry = 0;
            loan.mixedPikCarry = 0;
            loan.mixedCashRemainder = 0;
            loan.mixedPikRemainder = 0;
            loan.mixedRateStart = at;
            loan.mixedCashSegmentCumulativeStart = 0;
        }
    }

    /// @dev Mid-period US 30/360 rebase preserving the epoch's original linearized nominal slope.
    function _rebaseThirty360(Loan storage loan, uint64 at) private {
        loan.terms.basis = loan.pik ? loan.frozenPikBasis : loan.principal;
        loan.terms.periodStart = at;
        uint256 face = _add(loan.principal, loan.unpaidInterest);
        loan.terms.cap = face < loan.balanceCeiling ? loan.balanceCeiling - face : 0;
        if (loan.mixed) {
            loan.mixedCashBasis = loan.principal;
            loan.mixedCashCarry = 0;
            loan.mixedPikCarry = 0;
            loan.mixedCashRemainder = 0;
            loan.mixedPikRemainder = 0;
            loan.mixedRateStart = at;
            loan.mixedCashSegmentCumulativeStart = 0;
        }
    }

    /// @dev Advances a dormant cash-only 30/360 loan's internal accrual boundary past `at` before rebasing.
    function _advanceCashPeriod(Loan storage loan, uint64 at) private {
        uint64 due = loan.nextCapitalization;
        if (due == 0 || due > at || due > loan.legalMaturity) return;
        loan.nextCapitalization =
            CivilDate30360.advanceDate(due, loan.paymentInterval, loan.legalMaturity, at, loan.anchorDay);
    }

    /// @dev A paused cap or zero-rate interval has no unseen interest recurrence. Capitalize its
    ///      existing PIK U once, then skip only further zero-income dates arithmetically in O(1).
    function _settleDormantPik(Loan storage loan, LifecycleWork memory work, uint64 at) private {
        uint64 due = loan.nextCapitalization;
        if (!loan.pik || due == 0 || due > at || due > loan.legalMaturity) return;
        _capitalize(loan, work);
        if (loan.thirty360) {
            loan.nextCapitalization =
                CivilDate30360.advanceDate(due, loan.paymentInterval, loan.legalMaturity, at, loan.anchorDay);
        } else {
            uint64 through = at < loan.legalMaturity ? at : loan.legalMaturity;
            uint256 count = uint256(through - due) / loan.paymentInterval + 1;
            uint256 remaining = uint256(loan.legalMaturity - due) / loan.paymentInterval;
            loan.nextCapitalization = count > remaining ? 0 : due + uint64(count * loan.paymentInterval);
        }
        work.nextDue = loan.nextCapitalization;
    }

    /// @dev Reclassifies already accrued PIK debt; does not recognize/post/mint it again.
    function _capitalize(Loan storage loan, LifecycleWork memory work) private {
        work.previousDue = loan.nextCapitalization;
        work.capitalized = loan.mixed ? loan.unpaidInterest - loan.unpaidCashInterest : loan.unpaidInterest;
        loan.principal = _add(loan.principal, work.capitalized);
        loan.unpaidInterest = loan.mixed ? loan.unpaidCashInterest : 0;
        loan.frozenPikBasis = loan.principal;
    }

    /// @notice Canonical current-segment entitlement used by the native rounding preparer.
    function canonicalSegment(Loan storage loan, uint64 at) internal view returns (uint256 total, uint256 cash) {
        return _segmentEarned(loan, at);
    }

    function _cumulativeSingle(Loan storage loan, uint64 at) private view returns (uint256) {
        return loan.thirty360
            ? CivilDate30360.cumulativeThirty360(loan.terms, loan.periodNominalSeconds, loan.periodActualSeconds, at)
            : AccrualSegments.cumulative(loan.terms, at);
    }

    function _segmentEarned(Loan storage loan, uint64 at) private view returns (uint256 total, uint256 cash) {
        if (!loan.mixed) {
            total = _cumulativeSingle(loan, at) - loan.segmentCumulativeStart;
            return (total, 0);
        }
        (uint256 cumulative, uint256 cashCumulative) = _mixedCumulative(loan, at);
        total = cumulative - loan.segmentCumulativeStart;
        cash = cashCumulative - loan.mixedCashSegmentCumulativeStart;
    }

    /// @dev Plans one aggregate Book segment while retaining separate contractual leg arithmetic.
    function _planMixed(Loan storage loan, uint64 at) private view returns (MixedSegment memory segment) {
        uint64 effectiveEnd = loan.terms.periodEnd < loan.legalMaturity ? loan.terms.periodEnd : loan.legalMaturity;
        if (at < loan.terms.periodStart || at > effectiveEnd) revert AccrualLoans_InvalidSchedule();
        (segment.cumulativeStart, segment.cashCumulativeStart) = _mixedCumulative(loan, at);
        segment.end = at;
        uint256 gridCap = loan.terms.cap - loan.terms.cap % loan.terms.scale;
        if (at == effectiveEnd || segment.cumulativeStart == gridCap) return segment;

        uint64 technicalRemaining =
            AccrualSegments.MAX_SEGMENT_SECONDS - (at - loan.terms.periodStart) % AccrualSegments.MAX_SEGMENT_SECONDS;
        uint64 remaining = effectiveEnd - at;
        segment.end = at + (remaining < technicalRemaining ? remaining : technicalRemaining);

        (uint256 finalCumulative,) = _mixedCumulative(loan, effectiveEnd);
        if (finalCumulative == gridCap) {
            uint64 low = at + 1;
            uint64 high = effectiveEnd;
            while (low < high) {
                uint64 middle = low + (high - low) / 2;
                (uint256 value,) = _mixedCumulative(loan, middle);
                if (value >= gridCap) high = middle;
                else low = middle + 1;
            }
            uint64 capBoundary = low;
            if (capBoundary - at > 1) --capBoundary;
            if (capBoundary < segment.end) segment.end = capBoundary;
        }
        (uint256 cumulativeEnd,) = _mixedCumulative(loan, segment.end);
        segment.amount = cumulativeEnd - segment.cumulativeStart;
    }

    /// @dev Returns the shared mixed-leg denominator and per-second nominal weight for the current epoch.
    function _mixedClock(Loan storage loan) private view returns (uint256 denominator, uint256 timeWeight) {
        if (!loan.thirty360) return (10_000 * loan.terms.yearSeconds, 1);
        if (loan.periodActualSeconds == 0) revert AccrualLoans_InvalidSchedule();
        denominator = 10_000 * uint256(360 days) * uint256(loan.periodActualSeconds);
        timeWeight = uint256(loan.periodNominalSeconds);
    }

    /// @dev Aggregate grid rounding occurs once; any cross-leg grid remainder belongs to PIK.
    function _mixedCumulative(Loan storage loan, uint64 at) private view returns (uint256 total, uint256 cash) {
        (uint256 denominator, uint256 timeWeight) = _mixedClock(loan);
        (uint256 cashWhole, uint256 cashRemainder) = _legPreview(
            loan.mixedCashCarry,
            loan.mixedCashRemainder,
            loan.mixedCashBasis,
            loan.mixedCashRateBps,
            loan.mixedRateStart,
            at,
            denominator,
            timeWeight
        );
        (uint256 pikWhole, uint256 pikRemainder) = _legPreview(
            loan.mixedPikCarry,
            loan.mixedPikRemainder,
            loan.frozenPikBasis,
            loan.terms.rateBps,
            loan.mixedRateStart,
            at,
            denominator,
            timeWeight
        );
        uint256 raw;
        if (cashWhole > type(uint256).max - pikWhole) {
            raw = loan.terms.cap;
        } else {
            raw = cashWhole + pikWhole;
            // Both legs share one denominator (Actual/360 or Period-Exact Linearized US 30/360).
            // Carry their fractional wei into the aggregate before applying the native asset grid.
            if (cashRemainder >= denominator - pikRemainder && raw < type(uint256).max) ++raw;
            if (raw > loan.terms.cap) raw = loan.terms.cap;
        }
        total = raw - raw % loan.terms.scale;
        cash = cashWhole - cashWhole % loan.terms.scale;
        if (cash > total) cash = total;
    }

    /// @dev Carries exact rational remainders when a principal change alters only the cash basis.
    function _rollMixedRates(Loan storage loan, uint64 at) private {
        (uint256 denominator, uint256 timeWeight) = _mixedClock(loan);
        (loan.mixedCashCarry, loan.mixedCashRemainder) = _legPreview(
            loan.mixedCashCarry,
            loan.mixedCashRemainder,
            loan.mixedCashBasis,
            loan.mixedCashRateBps,
            loan.mixedRateStart,
            at,
            denominator,
            timeWeight
        );
        (loan.mixedPikCarry, loan.mixedPikRemainder) = _legPreview(
            loan.mixedPikCarry,
            loan.mixedPikRemainder,
            loan.frozenPikBasis,
            loan.terms.rateBps,
            loan.mixedRateStart,
            at,
            denominator,
            timeWeight
        );
        loan.mixedRateStart = at;
    }

    function _legPreview(
        uint256 carry,
        uint256 remainder,
        uint256 basis,
        uint16 rateBps,
        uint64 start,
        uint64 at,
        uint256 denominator,
        uint256 timeWeight
    ) private pure returns (uint256 whole, uint256 nextRemainder) {
        if (at < start) revert AccrualLoans_InvalidSchedule();
        uint256 coefficient = basis * rateBps;
        uint256 scaledElapsed = uint256(at - start) * timeWeight;
        (uint256 high,) = Math.mul512(coefficient, scaledElapsed);
        if (high >= denominator) return (type(uint256).max, 0);
        uint256 quotient = Math.mulDiv(coefficient, scaledElapsed, denominator);
        nextRemainder = mulmod(coefficient, scaledElapsed, denominator) + remainder;
        if (nextRemainder >= denominator) {
            nextRemainder -= denominator;
            if (quotient == type(uint256).max) return (type(uint256).max, 0);
            ++quotient;
        }
        if (quotient > type(uint256).max - carry) return (type(uint256).max, 0);
        whole = carry + quotient;
    }

    function _mixedCapReached(Loan storage loan, uint64 at) private view returns (bool) {
        uint64 end = loan.terms.periodEnd < loan.legalMaturity ? loan.terms.periodEnd : loan.legalMaturity;
        uint64 through = at < end ? at : end;
        uint256 gridCap = loan.terms.cap - loan.terms.cap % loan.terms.scale;
        (uint256 current,) = _mixedCumulative(loan, through);
        if (current != gridCap) return false;
        (uint256 finalAmount,) = _mixedCumulative(loan, end);
        return finalAmount == gridCap;
    }

    function _capReached(Loan storage loan, uint64 at) private view returns (bool) {
        AccrualSegments.Segment memory prior = loan.thirty360
            ? CivilDate30360.planThirty360(
                loan.terms, loan.periodNominalSeconds, loan.periodActualSeconds, loan.terms.periodStart
            )
            : AccrualSegments.plan(loan.terms, loan.terms.periodStart);
        return prior.capReachable && prior.capHit <= at;
    }

    /// @dev Returns only a real next contractual boundary, never inventing maturity compounding.
    function _nextDue(Loan storage loan, uint64 previous) private view returns (uint64) {
        if (loan.thirty360) {
            return CivilDate30360.nextDate(previous, loan.paymentInterval, loan.legalMaturity, loan.anchorDay);
        }
        return loan.paymentInterval <= loan.legalMaturity - previous ? previous + loan.paymentInterval : 0;
    }

    /// @dev Reservations persist during cap pauses and are released only on permanent stopping.
    function _deactivate(State storage self, Loan storage loan) private {
        if (loan.active) {
            _replaceWork(self, loan, 0);
            loan.active = false;
        }
    }

    /// @dev Conservative autonomous annual work plus phase/technical/cap allowance, per active loan.
    function _weight(bool pik, uint16 rateBps, uint64 interval) private pure returns (uint256) {
        if (rateBps == 0) return 0;
        return pik ? YEAR / interval + (YEAR % interval == 0 ? 0 : 1) + 4 : 4;
    }

    /// @dev Replacement is atomic: a rejected amendment preserves the prior reservation and terms.
    function _replaceWork(State storage self, Loan storage loan, uint256 replacement) private {
        uint256 requested = self.annualWork - loan.workWeight + replacement;
        // An upgraded historical book may already exceed the newly funded keeper envelope.
        // Refusing a strict reduction would trap that book above the cap forever: even default,
        // repayment or a safer amendment could not release its old reservation. While over cap,
        // admit only a replacement that lowers this loan's contribution. New admissions,
        // unchanged schedules and increases continue to fail until the portfolio is back inside.
        if (requested > MAX_ANNUAL_WORK && replacement >= loan.workWeight) {
            revert AccrualLoans_WorkCapacity(requested);
        }
        self.annualWork = requested;
        loan.workWeight = replacement;
    }

    /// @dev Validates signed funding/amendment dates without imposing a minimum individual interval.
    function _validateSchedule(uint64 at, uint64 due, uint64 interval, uint64 maturity) private pure {
        if (interval == 0 || due <= at || due > maturity || interval > due || maturity <= at) {
            revert AccrualLoans_InvalidSchedule();
        }
    }

    /// @dev Every future PIK basis must remain inside the already-admitted math domain.
    function _validateCeiling(uint256 ceiling) private pure {
        if (ceiling > MAX_BASIS) revert AccrualLoans_InvalidCeiling(ceiling);
    }

    /// @dev Lookup is separate from Book registration so retired contractual metadata remains readable.
    function _loan(State storage self, uint256 facilityId) private view returns (Loan storage loan) {
        loan = self.loans[facilityId];
        if (!loan.configured) revert AccrualLoans_Unknown(facilityId);
    }

    /// @dev Initializes a result without any externally supplied posting or correction amount.
    function _work(uint256 id, uint64 at) private pure returns (LifecycleWork memory work) {
        work.facilityId = id;
        work.at = at;
    }

    /// @dev Uses a stable named error instead of a generic arithmetic panic at capacity bounds.
    function _add(uint256 first, uint256 second) private pure returns (uint256) {
        if (second > type(uint256).max - first) revert AccrualLoans_Overflow();
        return first + second;
    }
}
