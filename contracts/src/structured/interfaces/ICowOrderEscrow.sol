// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title ICowOrderEscrow
/// @notice Narrow interface between `EquityCarryVault` (via `EquityCarryVaultCowLib` / `EquityCarryVaultLogic`)
///         and its physically isolated CoW Protocol escrow supporting BOTH single fill-or-kill pre-sign orders
///         (`numParts == 1`) AND native `ComposableCoW` multi-part TWAP orders (`numParts in [2..24]`).
interface ICowOrderEscrow {
    function vault() external view returns (address);

    function usdc() external view returns (address);

    function targetAsset() external view returns (address);

    function settlement() external view returns (address);

    function vaultRelayer() external view returns (address);

    function composableCow() external view returns (address);

    function twapHandler() external view returns (address);

    function domainSeparator() external view returns (bytes32);

    function isOrderActive() external view returns (bool);

    function hasPendingCleanup() external view returns (bool);

    function activeOrderId() external view returns (bytes32);

    function activeFilledSellAmount() external view returns (uint256 filledSellAmount, uint256 totalSellAmount);

    function computeSingleOrderUid(
        bool isBuy,
        uint256 sellAmount,
        uint256 minBuyAmount,
        uint32 validTo,
        bytes32 appData
    ) external view returns (bytes32 orderDigest, bytes memory orderUid);

    function flushIdleTokens() external;

    function returnIdleTargetExcess(uint256 amount) external;

    function openSingleOrder(bool isBuy, uint256 sellAmount, uint256 minBuyAmount, uint32 validTo, bytes32 appData)
        external
        returns (bytes32 orderDigest, bytes memory orderUid);

    function openTwapOrder(
        bool isBuy,
        uint256 partSellAmount,
        uint256 minPartLimit,
        uint32 startTime,
        uint16 numParts,
        uint32 partDuration,
        bytes32 appData
    ) external returns (bytes32 conditionalOrderHash, bytes32 salt);

    function reconcileOrder(bool cancelIfUnfilled)
        external
        returns (uint256 filledSellAmount, uint256 totalSellAmount, uint256 sellReturned, uint256 buyReceived);

    function emergencyClearOrder()
        external
        returns (uint256 filledSellAmount, uint256 totalSellAmount, uint256 sellReturned, uint256 buyReceived);

    function completeEmergencyCleanup()
        external
        returns (uint256 usdcReturned, uint256 targetReturned, uint256 verifiedResidualTarget);

    function flushPendingUsdcToVault() external returns (uint256 usdcReturned);
}
