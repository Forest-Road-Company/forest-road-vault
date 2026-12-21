// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title IComposableCoW
/// @notice Minimal canonical interfaces for CoW Protocol's `ComposableCoW`
///         (`0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74` on Mainnet) and `TWAP` conditional order
///         handler (`0x6cF1e9cA41f7611dEf408122793c358a3d11E5a5` on Mainnet).
interface IComposableCoW {
    struct GPv2OrderData {
        address sellToken;
        address buyToken;
        address receiver;
        uint256 sellAmount;
        uint256 buyAmount;
        uint32 validTo;
        bytes32 appData;
        uint256 feeAmount;
        bytes32 kind;
        bool partiallyFillable;
        bytes32 sellTokenBalance;
        bytes32 buyTokenBalance;
    }

    struct ConditionalOrderParams {
        address handler;
        bytes32 salt;
        bytes staticInput;
    }

    struct PayloadStruct {
        bytes32[] proof;
        ConditionalOrderParams params;
        bytes offchainInput;
    }

    struct TwapOrderData {
        address sellToken;
        address buyToken;
        address receiver;
        uint256 partSellAmount;
        uint256 minPartLimit;
        uint256 t0;
        uint256 n;
        uint256 t;
        uint256 span;
        bytes32 appData;
    }

    function domainSeparator() external view returns (bytes32);

    function singleOrders(address owner, bytes32 singleOrderHash) external view returns (bool);

    function hash(ConditionalOrderParams calldata params) external pure returns (bytes32);

    function create(ConditionalOrderParams calldata params, bool dispatch) external;

    function remove(bytes32 singleOrderHash) external;

    function isValidSafeSignature(
        address safe,
        address sender,
        bytes32 _hash,
        bytes32 _domainSeparator,
        bytes32 typeHash,
        bytes calldata encodeData,
        bytes calldata payload
    ) external view returns (bytes4 magic);

    function getTradeableOrderWithSignature(
        address owner,
        ConditionalOrderParams calldata params,
        bytes calldata offchainInput,
        bytes32[] calldata proof
    ) external view returns (GPv2OrderData memory order, bytes memory signature);
}

interface ITwapHandlerMinimal {
    function composableCow() external view returns (address);
}
