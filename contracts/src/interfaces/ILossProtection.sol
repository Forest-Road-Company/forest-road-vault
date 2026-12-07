// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @notice Actual junior capital consumed by facility write-offs, never unused capacity.
interface ILossProtection {
    /// @notice Cumulative protected capital in underlying asset units; monotonically increasing.
    function cumulativeProtectedCapital() external view returns (uint256);
}
