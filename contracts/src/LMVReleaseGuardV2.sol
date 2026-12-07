// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {LMVReleaseGuard} from "./LMVReleaseGuard.sol";
import {ILMVReleaseHistoryMonitor} from "./interfaces/ILMVReleaseHistoryMonitor.sol";
import {IReserveManager} from "./interfaces/IReserveManager.sol";

/// @notice Legacy reserve reads used to bound qualified cash at final execution.
interface ILMVGuardCashReserve is ILMVReleaseHistoryMonitor {
    /// @notice Recorded idle assets in 18-decimal USDfr units.
    function idleReserve() external view returns (uint256);
    /// @notice Observable physical custody shortfall, in 18-decimal USDfr units.
    function idleCustodyShortfall() external view returns (uint256);
}

/// @notice The final LMV guard binds the monitor genesis, its pinned observation and protected rounding.
/// @dev Requires the separately governed legacy monitor. Cash outflows after the pin never refuse the
///      release: the reserve's monitored initializer opens min(selected, qualified - spent, idle - buffer)
///      in the same transaction. Incoming cash cannot subtract from cumulative outflows or raise the opening.
contract LMVReleaseGuardV2 is LMVReleaseGuard {
    /// @notice Reviewed monitor ABI and event coverage.
    bytes32 public constant MONITOR_VERSION = keccak256("frv-lmv-release-history-monitor-v1");
    /// @notice Physical idle cash retained in addition to the opening.
    uint256 public constant OPENING_BUFFER = 50_000e18;
    /// @notice Largest permitted rounding-credit cap. Each native rounding event is below one USDC unit (1e12).
    uint256 public constant MAX_ROUNDING_CREDIT = 1e15;
    /// @notice Permanent commitment recorded by the preliminary upgrade.
    bytes32 public immutable monitorEvidenceHash;
    /// @notice Permanent monitor genesis block.
    uint64 public immutable monitorInitializedBlock;
    /// @notice Permanent monitor genesis timestamp.
    uint64 public immutable monitorInitializedAt;
    /// @notice Junior protection consumed by fractional losses through the history pin.
    uint256 public immutable expectedProtectedRounding;
    /// @notice Recorded cash outflows through the history pin.
    uint256 public immutable expectedCashOutflows;
    /// @notice Conservative eligible-cash lower bound at the history pin.
    uint256 public immutable qualifiedOpening;
    /// @notice Reviewed upper cap on the opening; execution may open less, never more.
    uint256 public immutable selectedOpening;
    /// @notice Largest post-pin protected rounding credited at execution; zero requires an unchanged counter.
    uint256 public immutable roundingCreditCap;
    /// @notice Complete reviewed canonical history preimage, including its economic values and purpose.
    bytes32 public immutable expectedHistoryEvidence;
    /// @notice Historical junior protection reviewed when this guard was prepared, in 18-decimal assets.
    uint256 public immutable expectedHistoricalProtection;

    /// @notice A missing, inactive, reset or different monitor cannot authenticate this history.
    error Guard_InvalidMonitor();
    /// @notice The selected opening exceeds its pinned eligible-cash lower bound.
    error Guard_InvalidOpening(uint256 selected, uint256 qualified);
    /// @notice The rounding-credit cap exceeds the reviewed maximum.
    error Guard_InvalidRoundingCreditCap(uint256 cap);
    /// @notice Junior rounding regressed, or grew beyond the reviewed credit cap, without a credit revision.
    error Guard_RoundingHistoryChanged(uint256 expected, uint256 actual);
    /// @notice A cumulative outflow observation was reset or decreased.
    error Guard_OutflowCounterRegressed(uint256 expected, uint256 actual);
    /// @notice Recorded idle is observably under-custodied.
    error Guard_IdleCustodyShortfall(uint256 shortfall);
    /// @notice A guard cannot be prepared without a complete reviewed history commitment.
    error Guard_MissingHistoryEvidence();

    /// @param defaultManager_ Canonical pre-upgrade DefaultManager.
    /// @param reserve_ Canonical reserve with the reviewed preliminary monitor installed.
    /// @param assessed_ Canonical assessment source.
    /// @param deadline_ Exclusive execution deadline.
    /// @param revision_ Impairment revision from the same complete history record.
    /// @param monitor_ Monitor observation from that history pin.
    /// @param qualified_ Conservative qualified opening at that pin.
    /// @param selected_ Reviewed upper cap on the opening.
    /// @param roundingCreditCap_ Largest post-pin protected rounding credited into the LMV-18 basis.
    /// @param historyEvidence_ Keccak-256 of the complete reviewed canonical history preimage.
    /// @param historicalProtection_ Historical protection from that same committed preimage.
    constructor(
        address defaultManager_,
        address reserve_,
        address assessed_,
        uint256 deadline_,
        uint256 revision_,
        ILMVReleaseHistoryMonitor.Observation memory monitor_,
        uint256 qualified_,
        uint256 selected_,
        uint256 roundingCreditCap_,
        bytes32 historyEvidence_,
        uint256 historicalProtection_
    ) LMVReleaseGuard(defaultManager_, reserve_, assessed_, deadline_, revision_) {
        if (
            !monitor_.enabled || monitor_.version != MONITOR_VERSION || monitor_.evidenceHash == bytes32(0)
                || monitor_.initializedBlock == 0 || monitor_.initializedBlock > block.number || monitor_.initializedAt == 0
                || monitor_.initializedAt > block.timestamp
        ) revert Guard_InvalidMonitor();
        if (selected_ > qualified_) revert Guard_InvalidOpening(selected_, qualified_);
        if (roundingCreditCap_ > MAX_ROUNDING_CREDIT) revert Guard_InvalidRoundingCreditCap(roundingCreditCap_);
        if (historyEvidence_ == bytes32(0)) revert Guard_MissingHistoryEvidence();
        monitorEvidenceHash = monitor_.evidenceHash;
        monitorInitializedBlock = monitor_.initializedBlock;
        monitorInitializedAt = monitor_.initializedAt;
        expectedProtectedRounding = monitor_.protectedRounding;
        expectedCashOutflows = monitor_.cashOutflows;
        qualifiedOpening = qualified_;
        selectedOpening = selected_;
        roundingCreditCap = roundingCreditCap_;
        expectedHistoryEvidence = historyEvidence_;
        expectedHistoricalProtection = historicalProtection_;
    }

    /// @notice Reconstruct the exact pinned monitor observation for source-bound tooling.
    function expectedMonitor() public view returns (ILMVReleaseHistoryMonitor.Observation memory) {
        return ILMVReleaseHistoryMonitor.Observation({
            version: MONITOR_VERSION,
            evidenceHash: monitorEvidenceHash,
            initializedBlock: monitorInitializedBlock,
            initializedAt: monitorInitializedAt,
            enabled: true,
            protectedRounding: expectedProtectedRounding,
            cashOutflows: expectedCashOutflows
        });
    }

    /// @notice The exact terms the batch passes to the reserve's monitored initializer.
    function openingTerms() public view returns (IReserveManager.MonitoredOpening memory) {
        return IReserveManager.MonitoredOpening({
            monitorEvidence: monitorEvidenceHash,
            pinnedCashOutflows: expectedCashOutflows,
            pinnedProtectedRounding: expectedProtectedRounding,
            qualified: qualifiedOpening,
            selected: selectedOpening,
            buffer: OPENING_BUFFER,
            roundingCreditCap: roundingCreditCap
        });
    }

    /// @notice Opening the batch would install if executed now; operator monitoring only, never a refusal.
    function projectedOpening() external view returns (uint256 opening, uint256 spent, uint256 bufferedIdle) {
        ILMVGuardCashReserve cash = ILMVGuardCashReserve(address(reserve));
        uint256 outflows = cash.releaseHistoryMonitor().cashOutflows;
        spent = outflows > expectedCashOutflows ? outflows - expectedCashOutflows : 0;
        opening = qualifiedOpening > spent ? qualifiedOpening - spent : 0;
        uint256 idle = cash.idleReserve();
        bufferedIdle = idle > OPENING_BUFFER ? idle - OPENING_BUFFER : 0;
        if (bufferedIdle < opening) opening = bufferedIdle;
        if (selectedOpening < opening) opening = selectedOpening;
    }

    /// @notice Require the complete old guard, the pinned monitor identity and the rounding bound atomically.
    function check() public view override {
        super.check();
        ILMVGuardCashReserve cash = ILMVGuardCashReserve(address(reserve));
        ILMVReleaseHistoryMonitor.Observation memory current = cash.releaseHistoryMonitor();
        if (
            !current.enabled || current.version != MONITOR_VERSION || current.evidenceHash != monitorEvidenceHash
                || current.initializedBlock != monitorInitializedBlock || current.initializedAt != monitorInitializedAt
        ) revert Guard_InvalidMonitor();
        if (
            current.protectedRounding < expectedProtectedRounding
                || current.protectedRounding - expectedProtectedRounding > roundingCreditCap
        ) revert Guard_RoundingHistoryChanged(expectedProtectedRounding, current.protectedRounding);
        if (current.cashOutflows < expectedCashOutflows) {
            revert Guard_OutflowCounterRegressed(expectedCashOutflows, current.cashOutflows);
        }
        uint256 shortfall = cash.idleCustodyShortfall();
        if (shortfall != 0) revert Guard_IdleCustodyShortfall(shortfall);
    }
}
