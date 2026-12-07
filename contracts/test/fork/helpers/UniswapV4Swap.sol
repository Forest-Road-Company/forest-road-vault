// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Uniswap v4 pool key; `currency0 < currency1`.
struct V4PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @dev Uniswap v4 swap parameters. A negative `amountSpecified` is an exact input.
struct V4SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

/// @dev The PoolManager surface an exact-input swap needs.
interface IV4PoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(V4PoolKey memory key, V4SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

/// @notice Exact-input swaps through the mainnet Uniswap v4 PoolManager, for fork rehearsals only.
/// @dev The payer approves this contract for the input token. The whole swap settles inside one
///      `unlock`, so a partial fill is impossible to leave behind: an unsettled delta reverts it.
contract UniswapV4Swap {
    IV4PoolManager public constant POOL_MANAGER = IV4PoolManager(0x000000000004444c5dc75cB358380D2e3dE08A90);
    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4_295_128_740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    /// @notice Sells exactly `amountIn` of one side of `key` for the other, paid to `recipient`.
    /// @param zeroForOne True to sell currency0 for currency1.
    /// @return amountOut The output token amount delivered to `recipient`.
    function exactInput(V4PoolKey calldata key, bool zeroForOne, uint256 amountIn, address recipient)
        external
        returns (uint256 amountOut)
    {
        bytes memory result = POOL_MANAGER.unlock(abi.encode(key, zeroForOne, amountIn, recipient, msg.sender));
        amountOut = abi.decode(result, (uint256));
    }

    /// @dev PoolManager callback: swap, pay the input from the payer, take the output.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(POOL_MANAGER), "UniswapV4Swap: not the pool manager");
        (V4PoolKey memory key, bool zeroForOne, uint256 amountIn, address recipient, address payer) =
            abi.decode(data, (V4PoolKey, bool, uint256, address, address));
        int256 delta = POOL_MANAGER.swap(
            key,
            V4SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
            }),
            ""
        );
        int128 amount0 = int128(delta >> 128);
        int128 amount1 = int128(delta);
        (address input, address output, int128 owed, int128 received) = zeroForOne
            ? (key.currency0, key.currency1, amount0, amount1)
            : (key.currency1, key.currency0, amount1, amount0);
        require(owed < 0 && received > 0, "UniswapV4Swap: unexpected delta");
        POOL_MANAGER.sync(input);
        require(IERC20(input).transferFrom(payer, address(POOL_MANAGER), uint256(uint128(-owed))), "pay failed");
        POOL_MANAGER.settle();
        POOL_MANAGER.take(output, recipient, uint256(uint128(received)));
        return abi.encode(uint256(uint128(received)));
    }
}
