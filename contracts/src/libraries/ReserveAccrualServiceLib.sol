// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ReserveManager} from "../ReserveManager.sol";

import {ClaimBridge} from "../ClaimBridge.sol";
import {ICollateralRegistry} from "../interfaces/ICollateralRegistry.sol";
import {IAccrualLifecycle, IAccrualRegistry, IAccrualRisk, IAccrualBridge} from "../interfaces/IAccrualLifecycle.sol";
import {AccrualCeiling} from "./AccrualCeiling.sol";
import {AccrualLoans} from "./AccrualLoans.sol";
import {CivilDate30360} from "./CivilDate30360.sol";
import {ReserveAccrualLib} from "./ReserveAccrualLib.sol";
import {ReserveAccrualStorageLib} from "./ReserveAccrualStorageLib.sol";
import {ReserveRoundingLib} from "./ReserveRoundingLib.sol";
import {ReserveStorageLib} from "./ReserveStorageLib.sol";

/// @title ReserveAccrualServiceLib
/// @notice Bounded signed-date servicing and prospective term amendments for continuously accrued loans.
library ReserveAccrualServiceLib {
    using AccrualLoans for AccrualLoans.State;

    uint256 internal constant MAX_EXPOSURE = type(uint256).max / 10_000;

    error AccrualService_UnknownFacility(uint256 facilityId);
    error AccrualService_InvalidCeiling();
    error AccrualCredit_WrongCaller(address expected, address caller);
    error AccrualCredit_UnsupportedTerms(uint256 facilityId);
    error AccrualCredit_Unknown(uint256 facilityId);
    error AccrualCredit_ExposureCapacity();

    event AccrualBoundaryProcessed(
        uint256 indexed facilityId, uint64 indexed at, uint256 capitalized, uint64 nextDue, bool stopped
    );
    event AccruedLoanPosted(uint256 indexed facilityId, address indexed asset, uint256 amount, uint256 faceAfter);
    event AccrualLoanAligned(
        uint256 indexed facilityId,
        uint64 indexed closureNonce,
        uint64 at,
        uint256 positiveCorrection,
        uint256 roundingLoss,
        bool stopped
    );
    event AccrualCeilingReserved(uint256 indexed facilityId, uint256 previousCeiling, uint256 nextCeiling);

    /// @notice Commits only dormant signed-date work; positive scheduled curves are left intact.
    function service(ReserveManager.ReserveStorage storage native, uint256 id) public returns (uint256 capitalized) {
        ReserveAccrualLib.requireFresh();
        ReserveAccrualStorageLib.State storage s = _known(id);
        s.busy = true;
        AccrualLoans.LifecycleWork memory work = s.loans.serviceDormant(id, ReserveAccrualStorageLib.now64());
        capitalized = work.capitalized;
        AccrualLoans.Loan storage loan = s.loans.loans[id];
        if (loan.mixed && work.previousDue != 0) {
            IAccrualBridge(s.modules.bridge).setAccruedPaymentDue(id, work.nextDue);
        } else if (work.nextDue != 0 && work.nextDue > ClaimBridge(s.modules.bridge).facility(id).nextPaymentDue) {
            IAccrualBridge(s.modules.bridge).setAccruedPaymentDue(id, work.nextDue);
        }
        if (work.stopped) {
            uint256 face = native.deployed[id] + ReserveAccrualStorageLib.facilityUnposted(id);
            _trimCeiling(s, id, face);
        }
        s.busy = false;
        emit AccrualBoundaryProcessed(id, work.at, capitalized, work.nextDue, work.stopped);
    }

    /// @notice Replaces only future terms after the bridge consumes its exact signed amendment.
    function amend(ReserveManager.ReserveStorage storage native, uint256 id, IAccrualLifecycle.Terms memory terms)
        public
    {
        ReserveAccrualStorageLib.State storage s = _fresh();
        _caller(s.modules.bridge);
        _identity(s, id);
        AccrualLoans.Loan storage loan = s.loans.loans[id];
        if (loan.mixed) revert AccrualLoans.AccrualLoans_MixedLifecycleRequired(id);
        if (loan.permanentlyStopped) revert AccrualLoans.AccrualLoans_Inactive(id);
        bool thirty360 = terms.yearSeconds == CivilDate30360.THIRTY_360_CONVENTION;
        uint32 yearSeconds = thirty360 ? uint32(360 days) : terms.yearSeconds;
        if (yearSeconds != 360 days && (loan.pik || yearSeconds != 365 days)) {
            revert AccrualCredit_UnsupportedTerms(id);
        }
        uint64 at = ReserveAccrualStorageLib.now64();
        if (
            thirty360 && terms.nextPaymentDue < terms.maturity
                && CivilDate30360.isZeroNominalWindow(at, terms.nextPaymentDue)
        ) revert AccrualCredit_UnsupportedTerms(id);
        (uint256 principal, uint256 interest,) = s.loans.loanFace(id, at);
        AccrualCeiling.Terms memory remaining;
        remaining.face = principal + interest;
        remaining.frozenBasis = !loan.pik
            ? principal
            : (loan.nextCapitalization != 0 && loan.nextCapitalization <= at ? remaining.face : loan.frozenPikBasis);
        remaining.scale = loan.terms.scale;
        remaining.yearSeconds = yearSeconds;
        remaining.rateBps = terms.rateBps;
        remaining.at = at;
        remaining.nextCapitalization = terms.nextPaymentDue;
        remaining.paymentInterval = terms.paymentInterval;
        remaining.maturity = terms.maturity;
        remaining.thirty360 = thirty360;
        uint256 ceiling = ReserveAccrualLib.loanCeiling(remaining, loan.pik);
        if (ceiling > s.identities[id].reservedCeiling) {
            _admitAdditional(s, ceiling - s.identities[id].reservedCeiling);
        }
        if (thirty360 && !s.thirty360Used) ReserveAccrualLib.requireThirty360Ready();
        ReserveRoundingLib.prepare(native, id);
        s.busy = true;
        AccrualLoans.LifecycleWork memory work = s.loans.amend(
            id,
            AccrualLoans.Amendment({
                balanceCeiling: ceiling,
                yearSeconds: yearSeconds,
                rateBps: terms.rateBps,
                nextPaymentDue: terms.nextPaymentDue,
                paymentInterval: terms.paymentInterval,
                maturity: terms.maturity,
                thirty360: thirty360
            }),
            at
        );
        if (thirty360) s.thirty360Used = true;
        _aligned(native, s, work);
        _replaceCeiling(s, id, ceiling);
        s.busy = false;
    }

    /// @notice Replaces both future rates and the signed PIK schedule after exact bridge attestation.
    function amendMixed(
        ReserveManager.ReserveStorage storage native,
        uint256 id,
        IAccrualLifecycle.MixedTerms memory terms
    ) public {
        ReserveAccrualStorageLib.State storage s = _fresh();
        _caller(s.modules.bridge);
        _identity(s, id);
        AccrualLoans.Loan storage loan = s.loans.loans[id];
        if (!loan.mixed) revert AccrualLoans.AccrualLoans_MixedLifecycleRequired(id);
        if (loan.permanentlyStopped) revert AccrualLoans.AccrualLoans_Inactive(id);
        bool thirty360 = terms.yearSeconds == CivilDate30360.THIRTY_360_CONVENTION;
        uint32 yearSeconds = thirty360 ? uint32(360 days) : terms.yearSeconds;
        uint256 combinedRate = uint256(terms.cashRateBps) + terms.pikRateBps;
        if (yearSeconds != 360 days || terms.cashRateBps == 0 || terms.pikRateBps == 0 || combinedRate > 10_000) {
            revert AccrualCredit_UnsupportedTerms(id);
        }
        uint64 at = ReserveAccrualStorageLib.now64();
        if (
            thirty360 && terms.nextPikCapitalization < terms.maturity
                && CivilDate30360.isZeroNominalWindow(at, terms.nextPikCapitalization)
        ) revert AccrualCredit_UnsupportedTerms(id);
        uint256 ceiling = _mixedCeiling(s, loan, id, at, yearSeconds, uint16(combinedRate), terms, thirty360);
        if (ceiling > s.identities[id].reservedCeiling) {
            _admitAdditional(s, ceiling - s.identities[id].reservedCeiling);
        }
        if (thirty360 && !s.thirty360Used) ReserveAccrualLib.requireThirty360Ready();
        ReserveRoundingLib.prepare(native, id);
        s.busy = true;
        AccrualLoans.LifecycleWork memory work = s.loans.amendMixed(
            id,
            AccrualLoans.MixedAmendment({
                pikTerms: AccrualLoans.Amendment({
                    balanceCeiling: ceiling,
                    yearSeconds: yearSeconds,
                    rateBps: terms.pikRateBps,
                    nextPaymentDue: terms.nextPikCapitalization,
                    paymentInterval: terms.pikCapitalizationInterval,
                    maturity: terms.maturity,
                    thirty360: thirty360
                }),
                cashRateBps: terms.cashRateBps
            }),
            at
        );
        if (thirty360) s.thirty360Used = true;
        _aligned(native, s, work);
        _replaceCeiling(s, id, ceiling);
        s.busy = false;
    }

    /// @notice Whether this known facility has positive chronological work in the bounded queue.
    function scheduled(uint256 id) public view returns (bool) {
        ReserveAccrualStorageLib.State storage s = _known(id);
        return s.loans.book.entries[id].scheduled;
    }

    function _mixedCeiling(
        ReserveAccrualStorageLib.State storage s,
        AccrualLoans.Loan storage loan,
        uint256 id,
        uint64 at,
        uint32 yearSeconds,
        uint16 combinedRate,
        IAccrualLifecycle.MixedTerms memory terms,
        bool thirty360
    ) private view returns (uint256) {
        (uint256 principal, uint256 interest,) = s.loans.loanFace(id, at);
        uint256 face = principal + interest;
        // A principal receipt rebases only the cash curve. Until the next signed PIK
        // capitalization the PIK curve can therefore retain a basis above current face.
        // Replacing capacity from face alone would clip that already-signed coupon.
        principal = face > loan.frozenPikBasis ? face : loan.frozenPikBasis;
        return ReserveAccrualLib.loanCeiling(
            AccrualCeiling.Terms({
                face: face,
                frozenBasis: principal,
                scale: loan.terms.scale,
                yearSeconds: yearSeconds,
                rateBps: combinedRate,
                at: at,
                nextCapitalization: terms.nextPikCapitalization,
                paymentInterval: terms.pikCapitalizationInterval,
                maturity: terms.maturity,
                thirty360: thirty360
            }),
            true
        );
    }

    function _aligned(
        ReserveManager.ReserveStorage storage native,
        ReserveAccrualStorageLib.State storage s,
        AccrualLoans.LifecycleWork memory work
    ) private {
        _post(native, s, work.facilityId, work.posting);
        if (work.roundingLoss != 0) ReserveRoundingLib.allocate(native, work);
        emit AccrualLoanAligned(
            work.facilityId, work.closureNonce, work.at, work.positiveCorrection, work.roundingLoss, work.stopped
        );
    }

    function _post(
        ReserveManager.ReserveStorage storage native,
        ReserveAccrualStorageLib.State storage s,
        uint256 id,
        uint256 amount
    ) private {
        if (amount == 0) return;
        ReserveAccrualStorageLib.Identity storage identity = s.identities[id];
        native.deployed[id] += amount;
        native.totalDeployedPrincipal += amount;
        s.recordedFace += amount;
        IAccrualRegistry(s.modules.registry).recordAccruedExposure(
            identity.classId, identity.borrowerId, identity.stateId, amount
        );
        if (s.loans.book.entries[id].pastDue) IAccrualRisk(s.modules.defaultManager).onAccrualPosted(id, amount);
        emit AccruedLoanPosted(id, identity.asset, amount, native.deployed[id]);
    }

    function _admitAdditional(ReserveAccrualStorageLib.State storage s, uint256 additional) private view {
        uint256 effective = ICollateralRegistry(s.modules.registry).totalBookExposure();
        uint256 future = _reservedExposure(s);
        if (
            effective > MAX_EXPOSURE || future > MAX_EXPOSURE - effective
                || additional > MAX_EXPOSURE - effective - future
        ) revert AccrualCredit_ExposureCapacity();
    }

    function _reservedExposure(ReserveAccrualStorageLib.State storage s) private view returns (uint256 amount) {
        uint256 effectiveFace = s.recordedFace + ReserveAccrualStorageLib.unposted();
        return s.reservedCeilings > effectiveFace ? s.reservedCeilings - effectiveFace : 0;
    }

    function _replaceCeiling(ReserveAccrualStorageLib.State storage s, uint256 id, uint256 next) private {
        uint256 previous = s.identities[id].reservedCeiling;
        if (next > previous) _admitAdditional(s, next - previous);
        s.reservedCeilings = s.reservedCeilings - previous + next;
        s.identities[id].reservedCeiling = next;
        emit AccrualCeilingReserved(id, previous, next);
    }

    function _fresh() private view returns (ReserveAccrualStorageLib.State storage s) {
        ReserveAccrualLib.requireFresh();
        s = ReserveAccrualStorageLib.state();
        if (!s.enabled) revert ReserveAccrualLib.ReserveAccrual_NotEnabled();
    }

    function _identity(ReserveAccrualStorageLib.State storage s, uint256 id) private view {
        if (!s.identities[id].known) revert AccrualCredit_Unknown(id);
    }

    function _caller(address expected) private view {
        if (msg.sender != expected) revert AccrualCredit_WrongCaller(expected, msg.sender);
    }

    function _known(uint256 id) private view returns (ReserveAccrualStorageLib.State storage s) {
        s = ReserveAccrualStorageLib.state();
        if (!s.enabled || !s.identities[id].known) revert AccrualService_UnknownFacility(id);
    }

    function _trimCeiling(ReserveAccrualStorageLib.State storage s, uint256 id, uint256 face) private {
        uint256 prior = s.identities[id].reservedCeiling;
        if (face > prior) revert AccrualService_InvalidCeiling();
        s.reservedCeilings -= prior - face;
        s.identities[id].reservedCeiling = face;
        emit AccrualCeilingReserved(id, prior, face);
    }
}
