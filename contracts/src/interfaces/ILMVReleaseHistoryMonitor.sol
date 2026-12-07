// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @notice Counters added to the legacy reserve before preparing the final LMV proposal.
interface ILMVReleaseHistoryMonitor {
    /// @notice A permanent genesis and two monotonic observations, in 18-decimal USDfr assets.
    struct Observation {
        bytes32 version;
        bytes32 evidenceHash;
        uint64 initializedBlock;
        uint64 initializedAt;
        bool enabled;
        uint256 protectedRounding;
        uint256 cashOutflows;
    }

    /// @notice Read the monitor without changing pricing, liquidity qualification or accrual.
    function releaseHistoryMonitor() external view returns (Observation memory);

    /// @notice Start monitoring once, in the atomic preliminary upgrade, before its deadline.
    /// @param deadline Exclusive deadline for this preliminary initialization.
    /// @param evidenceHash Commitment to the reviewed preliminary release evidence.
    function initializeReleaseHistoryMonitor(uint256 deadline, bytes32 evidenceHash) external;
}
