// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ILMVReleaseHistoryMonitor} from "../interfaces/ILMVReleaseHistoryMonitor.sol";

/// @notice Append-only observations for a preliminary legacy-reserve upgrade.
/// @dev This library changes no prices or cash qualification. The final release checks its
///      observations together with impairmentRevision and the complete pinned history.
library ReleaseHistoryMonitorLib {
    /// @notice Version identifying the complete monitored legacy paths.
    bytes32 public constant VERSION = keccak256("frv-lmv-release-history-monitor-v1");
    /// @notice Exclusive final release horizon, 21 January 2027 at 00:00 UTC.
    uint256 public constant MAX_DEADLINE = 1_800_489_600;

    /// @custom:storage-location erc7201:forestroad.storage.ReleaseHistoryMonitor
    struct State {
        bytes32 evidenceHash;
        uint64 initializedBlock;
        uint64 initializedAt;
        bool enabled;
        uint256 protectedRounding;
        uint256 cashOutflows;
    }

    // keccak256(abi.encode(uint256(keccak256(namespace)) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant MONITOR_STORAGE_LOCATION =
        0x6469194660fd363c0ee6c152feae78ade9d8b8e62a0f164628c9a3cae3830f00;

    /// @notice The permanent monitor genesis cannot be reset or overwritten.
    error Monitor_AlreadyInitialized();
    /// @notice The reviewed evidence commitment is required.
    error Monitor_EmptyEvidence();
    /// @notice Initialization is expired or exceeds the final release horizon.
    error Monitor_InvalidDeadline(uint256 selected, uint256 nowTs);
    /// @notice The chain's block number or timestamp cannot be represented without truncation.
    error Monitor_InvalidContext(uint256 number, uint256 timestamp);

    /// @notice Monitoring began before subsequent protected-rounding and cash-outflow events.
    event ReleaseHistoryMonitorInitialized(bytes32 indexed evidenceHash, uint64 blockNumber, uint64 timestamp);
    /// @notice Junior capital consumed by one fractional loss and the new cumulative amount.
    event ReleaseHistoryRoundingRecorded(uint256 amount, uint256 cumulative);
    /// @notice One recorded reserve cash outflow and the new cumulative amount.
    event ReleaseHistoryOutflowRecorded(uint256 amount, uint256 cumulative);

    /// @notice Called only through the reserve's existing governed and idle-protected entry.
    function initialize(uint256 deadline, bytes32 evidenceHash) public {
        State storage s = _state();
        if (s.enabled) revert Monitor_AlreadyInitialized();
        if (evidenceHash == bytes32(0)) revert Monitor_EmptyEvidence();
        if (block.number > type(uint64).max || block.timestamp > type(uint64).max) {
            revert Monitor_InvalidContext(block.number, block.timestamp);
        }
        if (deadline <= block.timestamp || deadline > MAX_DEADLINE) {
            revert Monitor_InvalidDeadline(deadline, block.timestamp);
        }
        s.evidenceHash = evidenceHash;
        s.initializedBlock = uint64(block.number);
        s.initializedAt = uint64(block.timestamp);
        s.enabled = true;
        emit ReleaseHistoryMonitorInitialized(evidenceHash, s.initializedBlock, s.initializedAt);
    }

    /// @notice Record prepaid, curator and backstop capital consumed by native rounding.
    /// @dev An inactive monitor preserves legacy operation; final proposal tooling rejects it.
    ///      Checked arithmetic prevents any cumulative observation from wrapping or decreasing.
    function recordRounding(uint256 protectedCapital) public {
        State storage s = _state();
        if (!s.enabled || protectedCapital == 0) return;
        s.protectedRounding += protectedCapital;
        emit ReleaseHistoryRoundingRecorded(protectedCapital, s.protectedRounding);
    }

    /// @notice Record a release, deployment or reconciled custody write-down, exactly once.
    /// @dev Incoming receipts never subtract from this counter and cannot restore spent qualification.
    function recordOutflow(uint256 assets) public {
        State storage s = _state();
        if (!s.enabled || assets == 0) return;
        s.cashOutflows += assets;
        emit ReleaseHistoryOutflowRecorded(assets, s.cashOutflows);
    }

    /// @notice Encoded observation for the reserve's existing encoded-view return helper.
    function snapshotData() public view returns (bytes memory) {
        State storage s = _state();
        return abi.encode(
            ILMVReleaseHistoryMonitor.Observation({
                version: VERSION,
                evidenceHash: s.evidenceHash,
                initializedBlock: s.initializedBlock,
                initializedAt: s.initializedAt,
                enabled: s.enabled,
                protectedRounding: s.protectedRounding,
                cashOutflows: s.cashOutflows
            })
        );
    }

    function _state() private pure returns (State storage $) {
        bytes32 slot = MONITOR_STORAGE_LOCATION;
        assembly ("memory-safe") {
            $.slot := slot
        }
    }
}
