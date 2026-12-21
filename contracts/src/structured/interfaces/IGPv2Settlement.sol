// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title IGPv2Settlement
/// @notice Minimal canonical CoW Protocol `GPv2Settlement` (`0x9008D19f58AAbD9eD0D60971565AA8510560ab41`
///         on Ethereum Mainnet) interface used by `CowOrderEscrow` for pre-signed order settlement.
interface IGPv2Settlement {
    /// @notice Immutable `GPv2VaultRelayer` spender (`0xC92E8bdf79f0507f65a392b0ab4667716BFE0110` on Mainnet).
    function vaultRelayer() external view returns (address);

    /// @notice Immutable EIP-712 domain separator of `GPv2Settlement`.
    function domainSeparator() external view returns (bytes32);

    /// @notice Sets or revokes an on-chain pre-signature for `orderUid` (where `owner == msg.sender`).
    function setPreSignature(bytes calldata orderUid, bool signed) external;

    /// @notice Permanently invalidates an order (`filledAmount[orderUid] = type(uint256).max`).
    function invalidateOrder(bytes calldata orderUid) external;

    /// @notice Amount of `sellToken` already filled for `orderUid` (`type(uint256).max` if invalidated).
    function filledAmount(bytes calldata orderUid) external view returns (uint256);

    /// @notice Non-zero (`keccak256("GPv2Signing.Scheme.PreSign")`) when `orderUid` is currently pre-signed.
    function preSignature(bytes calldata orderUid) external view returns (uint256);
}
