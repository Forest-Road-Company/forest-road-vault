// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IContinuousAccrual} from "./interfaces/IContinuousAccrual.sol";

/// @notice The deployed DefaultManager reads required before the LMV upgrade.
interface ILMVGuardDefaultManager {
    /// @notice Recorded reversible past-due exposure.
    function pastDueExposure() external view returns (uint256);

    /// @notice Revision of the book impairment and credit-event state.
    function impairmentRevision() external view returns (uint256);

    /// @notice Recorded past-due principal for one collateral class.
    function pastDuePrincipal(uint256 classId) external view returns (uint256);
}

/// @notice The deployed ReserveManager reads required before the LMV upgrade.
interface ILMVGuardReserve {
    /// @notice Native accrued debt associated with past-due loans in one class.
    function accruedPastDue(uint256 classId) external view returns (uint256);

    /// @notice Current continuous-accrual state and freshness.
    function accrualSnapshot() external view returns (IContinuousAccrual.Snapshot memory);
}

/// @notice The deployed assessment read required before the LMV upgrade.
interface ILMVGuardAssessment {
    /// @notice Current assessment, including whether it remains active.
    function currentAssessment() external view returns (uint256, uint64, bytes32, bool, uint256);
}

/// @title LMVReleaseGuard
/// @notice First call of the atomic LMV release: require an unmarked, unassessed, fresh book before its deadline.
/// @dev Uses only pre-upgrade selectors. The immutable deadline expires an otherwise non-expiring Timelock batch.
///      Deploying or calling this guard grants no upgrade, signing or governance authority.
contract LMVReleaseGuard {
    /// @notice Latest permitted execution boundary, 21 January 2027 at 00:00:00 UTC (exclusive).
    uint256 public constant MAX_DEADLINE = 1_800_489_600;

    /// @notice Bound pre-upgrade DefaultManager proxy.
    ILMVGuardDefaultManager public immutable defaultManager;
    /// @notice Bound pre-upgrade ReserveManager proxy.
    ILMVGuardReserve public immutable reserve;
    /// @notice Bound pre-upgrade assessed-impairment proxy.
    ILMVGuardAssessment public immutable assessed;
    /// @notice Exclusive execution deadline, at or before MAX_DEADLINE.
    uint256 public immutable deadline;
    /// @notice Impairment revision used to compute the proposal's historical protection credit.
    uint256 public immutable expectedImpairmentRevision;

    /// @notice A required dependency has no deployed code.
    error Guard_InvalidDependency(address dependency);
    /// @notice The selected deadline is expired or exceeds the audited execution horizon.
    error Guard_InvalidDeadline(uint256 selected);
    /// @notice Reversible recorded past-due exposure remains unresolved.
    error Guard_PastDueExposure(uint256 recorded);
    /// @notice One collateral class still has marked principal or native accrued debt.
    error Guard_ClassPastDue(uint256 classId, uint256 principal, uint256 accrued);
    /// @notice An active assessment would change the economics of the migration.
    error Guard_ActiveAssessment(uint256 amount, uint64 validUntil);
    /// @notice Continuous accrual is disabled or stale.
    error Guard_AccrualStale(uint64 accruedThrough, bool enabled);
    /// @notice The immutable execution deadline has arrived.
    error Guard_DeadlinePassed(uint256 nowTs, uint256 deadline);
    /// @notice A credit event changed the history used by the one-time protected-capital initializer.
    error Guard_ImpairmentRevisionChanged(uint256 expected, uint256 actual);

    /// @param defaultManager_ Canonical DefaultManager proxy, read before any upgrade.
    /// @param reserve_ Canonical ReserveManager proxy, read before any upgrade.
    /// @param assessed_ Canonical assessed-impairment proxy, read before any upgrade.
    /// @param deadline_ Exclusive deadline, no later than 21 January 2027 at 00:00:00 UTC.
    /// @param expectedImpairmentRevision_ Revision observed with the reviewed historical protection evidence.
    constructor(
        address defaultManager_,
        address reserve_,
        address assessed_,
        uint256 deadline_,
        uint256 expectedImpairmentRevision_
    ) {
        if (defaultManager_.code.length == 0) revert Guard_InvalidDependency(defaultManager_);
        if (reserve_.code.length == 0) revert Guard_InvalidDependency(reserve_);
        if (assessed_.code.length == 0) revert Guard_InvalidDependency(assessed_);
        if (deadline_ <= block.timestamp || deadline_ > MAX_DEADLINE) revert Guard_InvalidDeadline(deadline_);
        defaultManager = ILMVGuardDefaultManager(defaultManager_);
        reserve = ILMVGuardReserve(reserve_);
        assessed = ILMVGuardAssessment(assessed_);
        deadline = deadline_;
        expectedImpairmentRevision = expectedImpairmentRevision_;
    }

    /// @notice Refuse execution unless all pre-upgrade release conditions hold in this transaction.
    /// @dev Any failed or malformed dependency read reverts. Place this call at index zero of the atomic batch.
    function check() public view virtual {
        uint256 recorded = defaultManager.pastDueExposure();
        if (recorded != 0) revert Guard_PastDueExposure(recorded);
        for (uint256 classId = 1; classId <= 5; ++classId) {
            uint256 principal = defaultManager.pastDuePrincipal(classId);
            uint256 accrued = reserve.accruedPastDue(classId);
            if (principal != 0 || accrued != 0) revert Guard_ClassPastDue(classId, principal, accrued);
        }
        (uint256 amount, uint64 validUntil,, bool active,) = assessed.currentAssessment();
        if (active) revert Guard_ActiveAssessment(amount, validUntil);
        IContinuousAccrual.Snapshot memory snapshot = reserve.accrualSnapshot();
        if (!snapshot.enabled || !snapshot.fresh) {
            revert Guard_AccrualStale(snapshot.accruedThrough, snapshot.enabled);
        }
        uint256 revision = defaultManager.impairmentRevision();
        if (revision != expectedImpairmentRevision) {
            revert Guard_ImpairmentRevisionChanged(expectedImpairmentRevision, revision);
        }
        if (block.timestamp >= deadline) revert Guard_DeadlinePassed(block.timestamp, deadline);
    }
}
