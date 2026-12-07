// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @notice A caller supplied too little gas for a token's configured points hook to complete
///         while retaining enough gas to complete the token epilogue safely.
error PointsHook_InsufficientGas(uint256 available, uint256 required);

/// @title PointsHookGas
/// @notice Shared gas policy for the USDfr and sUSDfr participation-points hooks.
/// @dev A healthy hook may complete at any gas budget above the epilogue reserve. An empty-data
///      failure below the classification threshold is treated as caller-controlled exhaustion
///      and rolls the token movement back. Once that threshold was actually offered, an ordinary
///      module failure remains fail-open and observable. Reserving gas explicitly avoids relying
///      on EIP-150's retained 1/64 to fund catch telemetry and, for sUSDfr, release the
///      share-update lock.
library PointsHookGas {
    /// @dev This is deliberately not an up-front floor: a healthy hook measured at materially
    ///      less gas is allowed to succeed. Cold two-wallet tests cover 128 historical rate
    ///      epochs with narrow headroom. Longer stale histories may need reconciliation.
    uint256 internal constant FAILURE_CLASSIFICATION_GAS = 2_000_000;

    /// @dev Bounds an optional failure so two exhausted hooks fit the queue's 8M budget.
    ///      This cap is independent of the 2M classifier; it does not guarantee arbitrary
    ///      historical catch-up. Permissionless checkpoint/reconcile remains available.
    uint256 internal constant MAX_HOOK_GAS = 2_500_000;

    /// @dev Retained by the token rather than offered to the hook, so an exhausted hook can be
    ///      classified and the catch path can emit telemetry or roll the movement back.
    uint256 internal constant POST_HOOK_RESERVE = 30_000;

    /// @dev Covers fixed-size ABI preparation and the cold CALL charge before EIP-150 applies.
    ///      Both callers encode exactly three static words; no dynamic returndata is copied.
    uint256 internal constant CALL_PREPARATION_GAS = 5_000;

    /// @notice Offers a bounded allowance while retaining the token's epilogue.
    function hookGasLimit() internal view returns (uint256) {
        return hookGasLimit(0);
    }

    /// @notice Also retains the next mandatory financial leg's allowance when one is pending.
    /// @dev The requested allowance never exceeds the conservative EIP-150 forwarding bound.
    ///      In particular, the classifier cannot mistake gas retained by the caller for gas
    ///      supplied to the hook. Capping each optional call also leaves later hooks usable.
    function hookGasLimit(uint256 followingReserve) internal view returns (uint256 hookGas) {
        uint256 available = gasleft();
        uint256 retained = POST_HOOK_RESERVE + followingReserve + CALL_PREPARATION_GAS;
        if (available <= retained) {
            revert PointsHook_InsufficientGas(available, retained + 1);
        }
        unchecked {
            uint256 afterCallCost = available - CALL_PREPARATION_GAS;
            uint256 eip150 = afterCallCost - afterCallCost / 64;
            hookGas = available - retained;
            if (hookGas > eip150) hookGas = eip150;
            if (hookGas > MAX_HOOK_GAS) hookGas = MAX_HOOK_GAS;
        }
    }

    /// @notice Rolls back an ambiguous empty-data failure below the classification budget.
    /// @dev Callers pass only the returndata size, avoiding an unbounded returndata allocation in
    ///      the token catch path. Non-empty failures and sufficiently funded empty failures remain
    ///      fail-open so a broken optional module cannot freeze financial movements indefinitely.
    function requireSafeFailure(uint256 hookGas, uint256 returnSize) internal pure {
        if (returnSize == 0 && hookGas < FAILURE_CLASSIFICATION_GAS) {
            revert PointsHook_InsufficientGas(hookGas, FAILURE_CLASSIFICATION_GAS);
        }
    }
}
