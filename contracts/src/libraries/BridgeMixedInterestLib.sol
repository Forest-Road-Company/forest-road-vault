// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IAttestationOracle} from "../interfaces/IAttestationOracle.sol";
import {ICollateralRegistry} from "../interfaces/ICollateralRegistry.sol";
import {IContinuousAccrual} from "../interfaces/IContinuousAccrual.sol";
import {IAccrualLifecycle} from "../interfaces/IAccrualLifecycle.sol";
import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {CivilDate30360} from "./CivilDate30360.sol";

/// @title BridgeMixedInterestLib
/// @notice Signed metadata and monotone cash/PIK clocks for one-facility mixed-interest notes.
/// @dev Public methods execute by delegatecall in ClaimBridge's context. Authority, class checks,
///      attestation consumption and reentrancy protection remain in ClaimBridge. This library owns
///      an independent ERC-7201 namespace so no historical bridge field moves.
library BridgeMixedInterestLib {
    bytes32 internal constant FEATURE_VERSION = keccak256("forestroad.mixed-interest.v1");
    bytes32 private constant ORIGINATION_DOMAIN = keccak256("forestroad.mixed-interest.origination.v1");
    bytes32 private constant AMENDMENT_DOMAIN = keccak256("forestroad.mixed-interest.amendment.v2");
    bytes32 private constant SINGLE_AMENDMENT_DOMAIN = keccak256("forestroad.credit-amendment.v2");
    bytes32 private constant SERVICING_DOMAIN = keccak256("forestroad.servicing-state.v1");

    /// @notice The two authenticated rates and servicing clocks.
    /// @dev LAYOUT-FROZEN: stored as a mapping value and embedded in PendingAmendment; changing
    ///      its width or field order would shift live proxy storage.
    struct InterestLegTerms {
        uint16 cashRateBps;
        uint16 pikRateBps;
        uint64 cashPaymentInterval;
        uint64 nextCashPaymentDue;
        uint64 pikCapitalizationInterval;
        uint64 nextPikCapitalization;
    }

    /// @dev ABI-identical mirror of ClaimBridge.OriginationTerms. Enums encode as uint8.
    struct OriginationTerms {
        uint256 classId;
        bytes32 borrowerId;
        bytes32 stateId;
        uint256 principal;
        uint16 ltvBps;
        uint16 interestRateBps;
        uint64 maturity;
        address fundingRecipient;
        uint64 paymentInterval;
        uint64 nextPaymentDue;
        uint8 rateType;
        uint8 dayCountConvention;
        bool renewable;
        bytes32 paymentScheduleHash;
        bytes32 rateIndexRef;
        bytes32 renewalTermsHash;
        bytes32 offchainRef;
        bool pik;
    }

    /// @dev ABI-identical mirror of ClaimBridge.Amendment. Enums encode as uint8.
    struct Amendment {
        uint16 interestRateBps;
        uint64 maturity;
        uint64 paymentInterval;
        uint64 nextPaymentDue;
        uint8 rateType;
        uint8 dayCountConvention;
        bool renewable;
        bytes32 paymentScheduleHash;
        bytes32 rateIndexRef;
        bytes32 renewalTermsHash;
    }

    /// @dev Storage-identical mirror of ClaimBridge.Facility. Enums encode in one byte.
    struct Facility {
        uint256 classId;
        bytes32 borrowerId;
        bytes32 stateId;
        uint256 principal;
        uint16 ltvBps;
        uint16 interestRateBps;
        uint64 maturity;
        address fundingRecipient;
        uint64 paymentInterval;
        uint64 nextPaymentDue;
        uint8 rateType;
        uint8 dayCountConvention;
        bool renewable;
        bytes32 paymentScheduleHash;
        bytes32 rateIndexRef;
        bytes32 renewalTermsHash;
        bytes32 offchainRef;
        uint8 loanState;
        bool pik;
    }

    /// @dev Storage-identical mirror of ClaimBridge.BridgeStorage.
    struct BridgeStorage {
        ICollateralRegistry registry;
        IAttestationOracle oracle;
        uint256 nextId;
        mapping(uint256 tokenId => Facility) facilities;
        mapping(uint256 classId => uint256) requiredMintAttestations;
        address accrualReserve;
        mapping(uint256 tokenId => uint256) servicingNonce;
    }

    /// @custom:storage-location erc7201:forestroad.storage.ClaimBridgeMixedInterest
    struct State {
        mapping(uint256 facilityId => InterestLegTerms) terms;
        mapping(uint256 facilityId => bytes32) commitment;
        mapping(uint256 facilityId => bytes32) originationCommonHash;
        mapping(uint256 facilityId => PendingAmendment) pendingAmendment;
        bool enabled;
        IComplianceRegistry borrowerPayoutRegistry;
        // A cancelled preparation is rejected history, even when an originator later presents
        // byte-identical terms at the still-current next id. The generation domain makes every
        // post-cancellation commitment fresh, so the prior attester quorum cannot be replayed.
        mapping(uint256 facilityId => uint256) originationGeneration;
        // Irreversible latch appended after every historical field: set once any US 30/360
        // facility is originated or amended so the bridge cannot downgrade away 30/360 support.
        bool thirty360Used;
    }

    struct PendingAmendment {
        InterestLegTerms terms;
        bytes32 commonHash;
        bytes32 amendmentId;
        bytes32 attestationHash;
    }

    bytes32 private constant MIXED_STORAGE_LOCATION = 0x5b29875874efdde9f2b0d1556dcca4e06c98ca7e47c1bf35a515d9037c1efb00;
    bytes32 private constant BRIDGE_SLOT = 0xc9c2da543a2a10e4b712709fb6548fb2c0c97cecbac3457453966d18f1663f00;

    uint8 private constant _ACTIVE = 1;
    uint8 private constant _AMORTIZING = 2;
    uint8 private constant _FIXED = 0;
    uint8 private constant _ACTUAL_360 = 0;
    uint8 private constant _ACTUAL_365 = 1;
    uint8 private constant _THIRTY_360 = 2;
    uint16 private constant _MAX_INTEREST_RATE_BPS = 10_000;

    error MixedInterest_NotEnabled();
    error MixedInterest_AlreadyEnabled();
    error MixedInterest_InvalidTerms();
    error MixedInterest_AlreadyConfigured(uint256 facilityId);
    error MixedInterest_NotConfigured(uint256 facilityId);
    /// @notice A signed one-shot amendment must be applied or revoked before staging its replacement.
    error MixedInterest_UnconsumedAmendment(uint256 facilityId, bytes32 payload);
    /// @notice A prepared plan belongs to the servicing state before an intervening receipt or amendment.
    error MixedInterest_StalePreparedAmendment(uint256 facilityId);
    error Bridge_BadFacility();
    error Bridge_UnknownToken(uint256 tokenId);
    error Bridge_InvalidTransition(uint256 tokenId, uint8 from, uint8 to);
    error Bridge_LegacyPikScheduleRequiresMigration(uint256 tokenId);
    error Bridge_TermsAmendmentNotAttested(uint256 tokenId);
    error Bridge_AccrualUnsupportedTerms(uint256 tokenId);
    error Bridge_MixedInterestUnavailable();
    error Bridge_AccrualReserveOnly(address caller);
    error Bridge_AccrualDueManaged(uint256 tokenId);
    error BorrowerPayout_RegistryAlreadySet(address registry);
    error BorrowerPayout_InvalidRegistry(address registry);
    error BorrowerPayout_RecipientNotAllowed(address recipient);

    event BorrowerPayoutRegistrySet(address indexed registry);

    event MixedInterestEnabled(bytes32 indexed version);
    /// @notice Exact leg metadata staged for an origination (`actionId == 0`) or amendment.
    /// @dev A later Originated/TermsAmended event carrying `termsHash` makes the staged record live;
    ///      cancellation or replacement leaves it as rejected history. This keeps the mixed-leg
    ///      register reconstructable from logs without trusting transaction calldata archives.
    event MixedInterestTermsStaged(
        uint256 indexed facilityId,
        bytes32 indexed actionId,
        bytes32 indexed termsHash,
        uint16 cashRateBps,
        uint16 pikRateBps,
        uint64 cashPaymentInterval,
        uint64 nextCashPaymentDue,
        uint64 pikCapitalizationInterval,
        uint64 nextPikCapitalization
    );
    event MixedInterestLegDueSet(uint256 indexed facilityId, uint8 indexed leg, uint64 previousDue, uint64 nextDue);
    event NextPaymentDueSet(uint256 indexed tokenId, uint64 previousDue, uint64 nextDue);
    event TermsAmended(uint256 indexed tokenId, bytes32 indexed amendmentId, bytes32 termsHash);
    /// @notice A receipt or amendment advanced the signed servicing generation at the host proxy.
    event ServicingStateAdvanced(uint256 indexed tokenId, uint256 nonce);

    /// @notice The host authenticates the receipt; a failed surrounding operation rolls this back.
    /// @dev Delegatecall only; the host enforces its trusted CREDIT_ROLE or amendment quorum.
    /// @param id Known facility whose current generation must advance.
    function advanceServicingState(uint256 id) public {
        BridgeStorage storage bridge = _bridgeStorage();
        _liveFacility(bridge, id);
        uint256 nonce = ++bridge.servicingNonce[id];
        emit ServicingStateAdvanced(id, nonce);
    }

    function enable() public {
        State storage s = _state();
        if (s.enabled) revert MixedInterest_AlreadyEnabled();
        s.enabled = true;
        emit MixedInterestEnabled(FEATURE_VERSION);
    }

    function enabled() public view returns (bool) {
        return _state().enabled;
    }

    function markThirty360() public {
        _state().thirty360Used = true;
    }

    function thirty360Used() public view returns (bool) {
        return _state().thirty360Used;
    }

    function bindBorrowerPayoutRegistry(address registry_) public returns (address bound) {
        State storage s = _state();
        address current = address(s.borrowerPayoutRegistry);
        if (current != address(0)) revert BorrowerPayout_RegistryAlreadySet(current);
        if (!_isBorrowerPayoutRegistry(registry_)) revert BorrowerPayout_InvalidRegistry(registry_);
        s.borrowerPayoutRegistry = IComplianceRegistry(registry_);
        emit BorrowerPayoutRegistrySet(registry_);
        return registry_;
    }

    function borrowerPayoutRegistry() public view returns (address) {
        return address(_state().borrowerPayoutRegistry);
    }

    function requireFundingRecipientAllowed(address recipient) public view returns (bool allowed) {
        IComplianceRegistry policy = _state().borrowerPayoutRegistry;
        if (address(policy) == address(0) || !policy.isFundingRecipientAllowed(recipient)) {
            revert BorrowerPayout_RecipientNotAllowed(recipient);
        }
        return true;
    }

    function configured(uint256 id) public view returns (bool) {
        return _state().terms[id].cashRateBps != 0;
    }

    function terms(uint256 id) public view returns (InterestLegTerms memory result) {
        result = _state().terms[id];
        if (result.cashRateBps == 0) revert MixedInterest_NotConfigured(id);
    }

    function commitment(uint256 id) public view returns (bytes32) {
        return _state().commitment[id];
    }

    /// @notice Validates and stores a mixed origination before the host's safe-mint callback.
    function stageOrigination(uint256 id, bytes calldata encoded) public returns (bytes32 termsHash) {
        State storage s = _state();
        if (!s.enabled) revert MixedInterest_NotEnabled();
        if (s.terms[id].cashRateBps != 0) revert MixedInterest_AlreadyConfigured(id);
        (OriginationTerms memory common, InterestLegTerms memory legs) =
            abi.decode(encoded, (OriginationTerms, InterestLegTerms));
        _validateOrigination(common, legs);
        termsHash = _originationHash(s.originationGeneration[id], common, legs);
        s.terms[id] = legs;
        s.commitment[id] = termsHash;
        s.originationCommonHash[id] = keccak256(abi.encode(common));
        emit MixedInterestTermsStaged(
            id,
            bytes32(0),
            termsHash,
            legs.cashRateBps,
            legs.pikRateBps,
            legs.cashPaymentInterval,
            legs.nextCashPaymentDue,
            legs.pikCapitalizationInterval,
            legs.nextPikCapitalization
        );
    }

    /// @notice Confirms the ordinary origination calldata is the common half staged for this id.
    function preparedOrigination(uint256 id, bytes calldata encodedCommon) public view returns (bytes32 termsHash) {
        State storage s = _state();
        termsHash = s.commitment[id];
        if (
            termsHash == bytes32(0) || s.originationCommonHash[id] == bytes32(0)
                || s.originationCommonHash[id] != keccak256(encodedCommon)
        ) revert MixedInterest_InvalidTerms();
    }

    function clearPreparedOrigination(uint256 id) public {
        State storage s = _state();
        if (s.originationCommonHash[id] == bytes32(0)) revert MixedInterest_NotConfigured(id);
        delete s.terms[id];
        delete s.commitment[id];
        delete s.originationCommonHash[id];
        ++s.originationGeneration[id];
    }

    /// @notice Validates and stages prospective mixed terms without changing the live clocks.
    function stageAmendment(uint256 id, bytes32 amendmentId, bytes calldata encoded)
        public
        returns (bytes32 attestationHash)
    {
        State storage s = _state();
        if (!s.enabled) revert MixedInterest_NotEnabled();
        if (s.terms[id].cashRateBps == 0) revert MixedInterest_NotConfigured(id);
        (bytes32 standing,, bool satisfied) =
            _bridgeStorage().oracle.latestPayload(id, IAttestationOracle.AttestationKind.TermsAmended);
        if (satisfied) revert MixedInterest_UnconsumedAmendment(id, standing);
        (Amendment memory common, InterestLegTerms memory legs) = abi.decode(encoded, (Amendment, InterestLegTerms));
        _validateAmendment(common, legs);
        attestationHash =
            keccak256(abi.encode(AMENDMENT_DOMAIN, amendmentId, id, common, legs, _servicingStateHash(id)));
        s.pendingAmendment[id] = PendingAmendment({
            terms: legs,
            commonHash: keccak256(abi.encode(common)),
            amendmentId: amendmentId,
            attestationHash: attestationHash
        });
        emit MixedInterestTermsStaged(
            id,
            amendmentId,
            attestationHash,
            legs.cashRateBps,
            legs.pikRateBps,
            legs.cashPaymentInterval,
            legs.nextCashPaymentDue,
            legs.pikCapitalizationInterval,
            legs.nextPikCapitalization
        );
    }

    /// @notice Applies either the historical one-leg amendment or a prepared two-leg amendment.
    /// @dev The host supplies role, pause, reentrancy and source-freshness gates. This linked
    ///      implementation preserves the original bridge namespace and emits from the proxy.
    function amendTerms(uint256 id, bytes32 amendmentId, bytes calldata encoded) public {
        Amendment memory a = abi.decode(encoded, (Amendment));
        BridgeStorage storage bridge = _bridgeStorage();
        if (id == 0 || id >= bridge.nextId) revert Bridge_UnknownToken(id);
        Facility storage facility = bridge.facilities[id];
        if (facility.loanState != _ACTIVE && facility.loanState != _AMORTIZING) revert Bridge_BadFacility();
        bool mixed = _state().terms[id].cashRateBps != 0;
        ICollateralRegistry.ClassParams memory classTerms = bridge.registry.classParams(facility.classId);
        bool continuous =
            bridge.accrualReserve != address(0) && IContinuousAccrual(bridge.accrualReserve).accrualSnapshot().enabled;
        _validateCommonAmendment(facility, a, amendmentId, classTerms.maxMaturity, mixed, continuous);
        if (continuous) _requireAccrualTerms(id, facility.pik, a.rateType, a.dayCountConvention);
        if (
            !continuous && facility.pik
                && (
                    a.paymentInterval != facility.paymentInterval || a.nextPaymentDue != facility.nextPaymentDue
                        || a.dayCountConvention != facility.dayCountConvention
                )
        ) revert Bridge_LegacyPikScheduleRequiresMigration(id);

        bytes32 expected;
        InterestLegTerms memory legs;
        if (mixed) (expected, legs) = _preparedAmendment(id, amendmentId, encoded);
        else expected = singleAmendmentHash(id, amendmentId, encoded);
        (bytes32 payload,, bool ok) = bridge.oracle.latestPayload(id, IAttestationOracle.AttestationKind.TermsAmended);
        if (!ok || payload != expected) revert Bridge_TermsAmendmentNotAttested(id);
        bridge.oracle.consume(id, IAttestationOracle.AttestationKind.TermsAmended);
        advanceServicingState(id);

        _checkpointAmendment(bridge.accrualReserve, id, amendmentId, a, continuous, mixed, legs);
        _writeAmendment(facility, a);
        if (a.dayCountConvention == _THIRTY_360) _state().thirty360Used = true;
        emit TermsAmended(id, amendmentId, mixed ? expected : _creditTermsHash(facility));
    }

    /// @notice Hash for a facility's first preparation, before any cancellation history.
    /// @dev After cancellation, use the hash returned by `stageOrigination`; its generation is
    ///      deliberately private to the bridge so callers cannot mistake a stale preview for the
    ///      commitment that attesters must sign.
    function originationHash(bytes calldata encoded) public pure returns (bytes32 termsHash) {
        (OriginationTerms memory common, InterestLegTerms memory legs) =
            abi.decode(encoded, (OriginationTerms, InterestLegTerms));
        return _originationHash(0, common, legs);
    }

    /// @notice Current state-bound two-leg amendment payload, evaluated in the host proxy context.
    /// @param id Known facility being amended.
    /// @param amendmentId Identity of this amendment.
    /// @param encoded ABI-encoded Amendment and InterestLegTerms tuple.
    /// @return termsHash Commitment for a quorum TermsAmended fact.
    function amendmentHash(uint256 id, bytes32 amendmentId, bytes calldata encoded)
        public
        view
        returns (bytes32 termsHash)
    {
        (Amendment memory common, InterestLegTerms memory legs) = abi.decode(encoded, (Amendment, InterestLegTerms));
        return keccak256(abi.encode(AMENDMENT_DOMAIN, amendmentId, id, common, legs, _servicingStateHash(id)));
    }

    /// @notice A one-leg payload has no legacy-unbound fallback.
    /// @param id Known facility being amended.
    /// @param amendmentId Identity of this amendment.
    /// @param encoded ABI-encoded prospective Amendment tuple.
    /// @return Commitment bound to the current facility and receipt generation.
    function singleAmendmentHash(uint256 id, bytes32 amendmentId, bytes memory encoded) public view returns (bytes32) {
        Amendment memory common = abi.decode(encoded, (Amendment));
        return keccak256(abi.encode(SINGLE_AMENDMENT_DOMAIN, amendmentId, id, common, _servicingStateHash(id)));
    }

    /// @notice Advances the cash clock while preserving the aggregate earliest-due bridge field.
    /// @dev The host supplies CREDIT_ROLE, reentrancy and source-idle gates.
    function setCashDue(uint256 id, uint64 nextDue) public {
        BridgeStorage storage bridge = _bridgeStorage();
        Facility storage facility = _liveFacility(bridge, id);
        if (facility.loanState != _ACTIVE && facility.loanState != _AMORTIZING) {
            revert Bridge_InvalidTransition(id, facility.loanState, facility.loanState);
        }
        if (_state().terms[id].cashRateBps != 0) {
            (uint64 previousAggregate, uint64 nextAggregate) = _setCashDue(id, facility.maturity, nextDue);
            facility.nextPaymentDue = nextAggregate;
            if (nextAggregate != previousAggregate) emit NextPaymentDueSet(id, previousAggregate, nextAggregate);
            return;
        }
        if (
            facility.pik && bridge.accrualReserve != address(0)
                && IContinuousAccrual(bridge.accrualReserve).accrualSnapshot().enabled
        ) revert Bridge_AccrualDueManaged(id);
        uint64 previous = facility.nextPaymentDue;
        if (nextDue <= previous || nextDue > facility.maturity) revert Bridge_BadFacility();
        facility.nextPaymentDue = nextDue;
        emit NextPaymentDueSet(id, previous, nextDue);
    }

    /// @notice Advances or completes the PIK clock from the permanently bound reserve only.
    function setPikDue(uint256 id, uint64 nextDue) public {
        BridgeStorage storage bridge = _bridgeStorage();
        if (bridge.accrualReserve == address(0) || msg.sender != bridge.accrualReserve) {
            revert Bridge_AccrualReserveOnly(msg.sender);
        }
        Facility storage facility = _liveFacility(bridge, id);
        if (!facility.pik) revert Bridge_BadFacility();
        if (facility.loanState != _ACTIVE && facility.loanState != _AMORTIZING) {
            revert Bridge_InvalidTransition(id, facility.loanState, facility.loanState);
        }
        if (_state().terms[id].cashRateBps != 0) {
            (uint64 previousAggregate, uint64 nextAggregate) = _setPikDue(id, facility.maturity, nextDue);
            facility.nextPaymentDue = nextAggregate;
            if (nextAggregate != previousAggregate) emit NextPaymentDueSet(id, previousAggregate, nextAggregate);
            return;
        }
        uint64 previous = facility.nextPaymentDue;
        if (nextDue <= previous || nextDue > facility.maturity) revert Bridge_BadFacility();
        facility.nextPaymentDue = nextDue;
        emit NextPaymentDueSet(id, previous, nextDue);
    }

    function _validateOrigination(OriginationTerms memory common, InterestLegTerms memory legs) private view {
        if (
            !common.pik || common.rateType != 0
                || (common.dayCountConvention != _ACTUAL_360 && common.dayCountConvention != _THIRTY_360)
                || (
                    common.dayCountConvention == _THIRTY_360
                        && (
                            legs.cashPaymentInterval != legs.pikCapitalizationInterval
                                || legs.nextCashPaymentDue != legs.nextPikCapitalization
                        )
                ) || common.paymentInterval != legs.cashPaymentInterval
                || common.nextPaymentDue != _aggregate(legs.nextCashPaymentDue, legs.nextPikCapitalization, common.maturity)
        ) revert MixedInterest_InvalidTerms();
        _validateLegs(common.interestRateBps, common.maturity, legs);
    }

    function _validateAmendment(Amendment memory common, InterestLegTerms memory legs) private view {
        if (
            common.rateType != 0
                || (common.dayCountConvention != _ACTUAL_360 && common.dayCountConvention != _THIRTY_360)
                || (
                    common.dayCountConvention == _THIRTY_360
                        && (
                            legs.cashPaymentInterval != legs.pikCapitalizationInterval
                                || legs.nextCashPaymentDue != legs.nextPikCapitalization
                                || (
                                    common.nextPaymentDue < common.maturity
                                        && CivilDate30360.isZeroNominalWindow(uint64(block.timestamp), common.nextPaymentDue)
                                )
                        )
                ) || common.paymentInterval != legs.cashPaymentInterval
                || common.nextPaymentDue != _aggregate(legs.nextCashPaymentDue, legs.nextPikCapitalization, common.maturity)
        ) revert MixedInterest_InvalidTerms();
        _validateLegs(common.interestRateBps, common.maturity, legs);
    }

    function _validateLegs(uint16 totalRate, uint64 maturity, InterestLegTerms memory legs) private view {
        if (
            legs.cashRateBps == 0 || legs.pikRateBps == 0 || uint256(legs.cashRateBps) + legs.pikRateBps != totalRate
                || totalRate > 10_000 || legs.cashPaymentInterval == 0 || legs.pikCapitalizationInterval == 0
                || legs.nextCashPaymentDue <= block.timestamp || legs.nextCashPaymentDue > maturity
                || legs.nextPikCapitalization <= block.timestamp || legs.nextPikCapitalization > maturity
                || legs.cashPaymentInterval > legs.nextCashPaymentDue
                || legs.pikCapitalizationInterval > legs.nextPikCapitalization
        ) revert MixedInterest_InvalidTerms();
    }

    function _validateCommonAmendment(
        Facility storage facility,
        Amendment memory a,
        bytes32 amendmentId,
        uint64 maxMaturity,
        bool mixed,
        bool continuous
    ) private view {
        if (
            amendmentId == bytes32(0) || a.interestRateBps == 0 || a.interestRateBps > _MAX_INTEREST_RATE_BPS
                || a.paymentInterval == 0 || a.nextPaymentDue <= block.timestamp || a.nextPaymentDue > a.maturity
                || (!mixed && a.paymentInterval > a.nextPaymentDue) || a.maturity <= block.timestamp
                || a.maturity > block.timestamp + maxMaturity || a.paymentScheduleHash == bytes32(0)
                || (a.maturity > facility.maturity && !facility.renewable)
                || (a.rateType == _FIXED) != (a.rateIndexRef == bytes32(0))
                || a.renewable != (a.renewalTermsHash != bytes32(0)) || a.dayCountConvention > _THIRTY_360
                || (
                    a.dayCountConvention == _THIRTY_360 && a.nextPaymentDue < a.maturity
                        && CivilDate30360.isZeroNominalWindow(uint64(block.timestamp), a.nextPaymentDue)
                )
                || (
                    facility.pik
                        && (
                            a.rateType != _FIXED
                                || (a.dayCountConvention != _ACTUAL_360 && !(continuous && a.dayCountConvention == _THIRTY_360))
                        )
                )
        ) revert Bridge_BadFacility();
    }

    function _checkpointAmendment(
        address reserve,
        uint256 id,
        bytes32 amendmentId,
        Amendment memory a,
        bool continuous,
        bool mixed,
        InterestLegTerms memory legs
    ) private {
        if (mixed) {
            if (!continuous) revert Bridge_MixedInterestUnavailable();
            IAccrualLifecycle(reserve).amendMixedAccruingLoan(
                id,
                IAccrualLifecycle.MixedTerms({
                    cashRateBps: legs.cashRateBps,
                    pikRateBps: legs.pikRateBps,
                    yearSeconds: a.dayCountConvention == _THIRTY_360
                        ? CivilDate30360.THIRTY_360_CONVENTION
                        : uint32(360 days),
                    nextPikCapitalization: legs.nextPikCapitalization,
                    pikCapitalizationInterval: legs.pikCapitalizationInterval,
                    maturity: a.maturity
                })
            );
            _commitAmendment(id, amendmentId, abi.encode(a));
        } else if (continuous) {
            uint32 yearSeconds = a.dayCountConvention == _THIRTY_360
                ? CivilDate30360.THIRTY_360_CONVENTION
                : (a.dayCountConvention == _ACTUAL_360 ? uint32(360 days) : uint32(365 days));
            IAccrualLifecycle(reserve).amendAccruingLoan(
                id,
                IAccrualLifecycle.Terms({
                    rateBps: a.interestRateBps,
                    yearSeconds: yearSeconds,
                    nextPaymentDue: a.nextPaymentDue,
                    paymentInterval: a.paymentInterval,
                    maturity: a.maturity
                })
            );
        }
    }

    function _preparedAmendment(uint256 id, bytes32 amendmentId, bytes memory encodedCommon)
        private
        view
        returns (bytes32 attestationHash, InterestLegTerms memory legs)
    {
        PendingAmendment storage pending = _state().pendingAmendment[id];
        if (
            pending.attestationHash == bytes32(0) || pending.amendmentId != amendmentId
                || pending.commonHash != keccak256(encodedCommon)
        ) revert MixedInterest_InvalidTerms();
        bytes32 current = keccak256(
            abi.encode(
                AMENDMENT_DOMAIN,
                amendmentId,
                id,
                abi.decode(encodedCommon, (Amendment)),
                pending.terms,
                _servicingStateHash(id)
            )
        );
        if (pending.attestationHash != current) revert MixedInterest_StalePreparedAmendment(id);
        return (pending.attestationHash, pending.terms);
    }

    function _servicingStateHash(uint256 id) private view returns (bytes32) {
        BridgeStorage storage bridge = _bridgeStorage();
        Facility storage facility = _liveFacility(bridge, id);
        return keccak256(
            abi.encode(
                SERVICING_DOMAIN,
                block.chainid,
                address(this),
                id,
                bridge.servicingNonce[id],
                _creditTermsHash(facility),
                _state().terms[id]
            )
        );
    }

    function _commitAmendment(uint256 id, bytes32 amendmentId, bytes memory encodedCommon)
        private
        returns (InterestLegTerms memory legs)
    {
        State storage s = _state();
        PendingAmendment storage pending = s.pendingAmendment[id];
        if (
            pending.attestationHash == bytes32(0) || pending.amendmentId != amendmentId
                || pending.commonHash != keccak256(encodedCommon)
        ) revert MixedInterest_InvalidTerms();
        legs = pending.terms;
        s.terms[id] = legs;
        s.commitment[id] = pending.attestationHash;
        delete s.pendingAmendment[id];
    }

    function _writeAmendment(Facility storage facility, Amendment memory a) private {
        facility.interestRateBps = a.interestRateBps;
        facility.maturity = a.maturity;
        facility.paymentInterval = a.paymentInterval;
        facility.nextPaymentDue = a.nextPaymentDue;
        facility.rateType = a.rateType;
        facility.dayCountConvention = a.dayCountConvention;
        facility.renewable = a.renewable;
        facility.paymentScheduleHash = a.paymentScheduleHash;
        facility.rateIndexRef = a.rateIndexRef;
        facility.renewalTermsHash = a.renewalTermsHash;
    }

    function _creditTermsHash(Facility storage f) private view returns (bytes32) {
        OriginationTerms memory original = OriginationTerms({
            classId: f.classId,
            borrowerId: f.borrowerId,
            stateId: f.stateId,
            principal: f.principal,
            ltvBps: f.ltvBps,
            interestRateBps: f.interestRateBps,
            maturity: f.maturity,
            fundingRecipient: f.fundingRecipient,
            paymentInterval: f.paymentInterval,
            nextPaymentDue: f.nextPaymentDue,
            rateType: f.rateType,
            dayCountConvention: f.dayCountConvention,
            renewable: f.renewable,
            paymentScheduleHash: f.paymentScheduleHash,
            rateIndexRef: f.rateIndexRef,
            renewalTermsHash: f.renewalTermsHash,
            offchainRef: f.offchainRef,
            pik: f.pik
        });
        return keccak256(abi.encode(original));
    }

    function _requireAccrualTerms(uint256 id, bool pik, uint8 rateType, uint8 dayCount) private pure {
        bool supportedDayCount = dayCount == _ACTUAL_360 || dayCount == _THIRTY_360 || (!pik && dayCount == _ACTUAL_365);
        if (rateType != _FIXED || !supportedDayCount) {
            revert Bridge_AccrualUnsupportedTerms(id);
        }
    }

    function _aggregate(uint64 cashDue, uint64 pikDue, uint64 maturity) private pure returns (uint64) {
        uint64 effectivePik = pikDue == 0 ? maturity : pikDue;
        return cashDue < effectivePik ? cashDue : effectivePik;
    }

    function _originationHash(uint256 generation, OriginationTerms memory common, InterestLegTerms memory legs)
        private
        pure
        returns (bytes32)
    {
        // Generation zero preserves the reviewed first-preparation commitment. Only a deliberate
        // cancellation changes the domain, minimizing tooling churn while making that act durable.
        if (generation == 0) return keccak256(abi.encode(ORIGINATION_DOMAIN, common, legs));
        return keccak256(abi.encode(ORIGINATION_DOMAIN, generation, common, legs));
    }

    function _setCashDue(uint256 id, uint64 maturity, uint64 nextDue)
        private
        returns (uint64 previousAggregate, uint64 nextAggregate)
    {
        InterestLegTerms storage leg = _known(id);
        uint64 previous = leg.nextCashPaymentDue;
        // A bullet cash schedule can receive more than one partial payment after its cash clock
        // has reached legal maturity. The aggregate bridge clock may still expose an earlier PIK
        // boundary, so WaterfallEngine cannot identify this no-op from Facility.nextPaymentDue.
        // Admit only the exact terminal repetition; every other cash-clock update stays strict.
        if (nextDue == previous && nextDue == maturity) {
            previousAggregate = _aggregate(previous, leg.nextPikCapitalization, maturity);
            return (previousAggregate, previousAggregate);
        }
        if (nextDue <= previous || nextDue > maturity) revert MixedInterest_InvalidTerms();
        previousAggregate = _aggregate(previous, leg.nextPikCapitalization, maturity);
        leg.nextCashPaymentDue = nextDue;
        nextAggregate = _aggregate(nextDue, leg.nextPikCapitalization, maturity);
        emit MixedInterestLegDueSet(id, 0, previous, nextDue);
    }

    function _setPikDue(uint256 id, uint64 maturity, uint64 nextDue)
        private
        returns (uint64 previousAggregate, uint64 nextAggregate)
    {
        InterestLegTerms storage leg = _known(id);
        uint64 previous = leg.nextPikCapitalization;
        if (previous == 0 || (nextDue != 0 && (nextDue <= previous || nextDue > maturity))) {
            revert MixedInterest_InvalidTerms();
        }
        previousAggregate = _aggregate(leg.nextCashPaymentDue, previous, maturity);
        leg.nextPikCapitalization = nextDue;
        nextAggregate = _aggregate(leg.nextCashPaymentDue, nextDue, maturity);
        emit MixedInterestLegDueSet(id, 1, previous, nextDue);
    }

    function _liveFacility(BridgeStorage storage bridge, uint256 id) private view returns (Facility storage facility) {
        if (id == 0 || id >= bridge.nextId) revert Bridge_UnknownToken(id);
        return bridge.facilities[id];
    }

    function _known(uint256 id) private view returns (InterestLegTerms storage leg) {
        leg = _state().terms[id];
        if (leg.cashRateBps == 0) revert MixedInterest_NotConfigured(id);
    }

    function _state() private pure returns (State storage $) {
        assembly {
            $.slot := MIXED_STORAGE_LOCATION
        }
    }

    function _isBorrowerPayoutRegistry(address registry_) private view returns (bool valid) {
        if (registry_.code.length == 0) return false;
        (bool ok, bytes memory data) =
            registry_.staticcall(abi.encodeCall(IComplianceRegistry.isFundingRecipientAllowed, (address(0))));
        if (!ok || data.length != 32) return false;
        uint256 word;
        assembly ("memory-safe") {
            word := mload(add(data, 0x20))
        }
        return word <= 1;
    }

    function _bridgeStorage() private pure returns (BridgeStorage storage bridge) {
        assembly {
            bridge.slot := BRIDGE_SLOT
        }
    }
}
