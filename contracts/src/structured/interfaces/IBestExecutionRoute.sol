// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @notice Category of route used to acquire or exit `sUSDfr`.
enum SUSDfrRouteKind {
    PrimaryMint,
    SecondaryDex
}

/// @notice Category of route used to acquire or exit the target asset (`QQQx`, `SPYx`, or Sentora ERC-4626).
enum TargetRouteKind {
    AtomicDvP,
    SecondaryDex,
    PrimaryIssuer,
    ERC4626Vault
}

/// @title ISUSDfrRoute
/// @notice Uniform stateless execution adapter for buying or selling `sUSDfr` against `USDC`.
/// @dev Implementations must hold zero residual custody between calls, transfer exact net outputs
///      to `recipient`, and revert loudly if `minOut` is not met.
interface ISUSDfrRoute {
    function routeKind() external view returns (SUSDfrRouteKind);

    function usdc() external view returns (address);

    function susdfr() external view returns (address);

    /// @notice Returns `(expectedSusdfrOut, available)` for spending `usdcIn`.
    /// @dev Returning `available = false` signals the route cannot currently fill (e.g., paused,
    ///      unfunded, or not KYC-allowlisted); the router will skip it and pick the best available route.
    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        returns (uint256 expectedSusdfrOut, bool available);

    /// @notice Spends exact `usdcIn` pulled from `msg.sender` and delivers `>= minSusdfrOut` to `recipient`.
    function executeBuy(uint256 usdcIn, uint256 minSusdfrOut, address recipient, bytes calldata routeData)
        external
        returns (uint256 actualSusdfrOut);

    /// @notice Returns `(expectedUsdcOut, available)` for selling `susdfrIn` on secondary liquidity.
    function quoteSell(uint256 susdfrIn, bytes calldata routeData)
        external
        view
        returns (uint256 expectedUsdcOut, bool available);

    /// @notice Sells exact `susdfrIn` pulled from `msg.sender` and delivers `>= minUsdcOut` to `recipient`.
    function executeSell(uint256 susdfrIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        returns (uint256 actualUsdcOut);
}

/// @title ITargetAssetRoute
/// @notice Uniform stateless execution adapter for buying or selling the vault's target asset
///         (`QQQx`, `SPYx`, or an ERC-4626 yield vault share) against `USDC`.
interface ITargetAssetRoute {
    function routeKind() external view returns (TargetRouteKind);

    function usdc() external view returns (address);

    function targetAsset() external view returns (address);

    /// @notice Returns `(expectedTargetOut, available)` for spending `usdcIn`.
    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        returns (uint256 expectedTargetOut, bool available);

    /// @notice Spends exact `usdcIn` pulled from `msg.sender` and delivers `>= minTargetOut` to `recipient`.
    function executeBuy(uint256 usdcIn, uint256 minTargetOut, address recipient, bytes calldata routeData)
        external
        returns (uint256 actualTargetOut);

    /// @notice Returns `(expectedUsdcOut, available)` for selling `targetIn`.
    function quoteSell(uint256 targetIn, bytes calldata routeData)
        external
        view
        returns (uint256 expectedUsdcOut, bool available);

    /// @notice Sells exact `targetIn` pulled from `msg.sender` and delivers `>= minUsdcOut` to `recipient`.
    function executeSell(uint256 targetIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        returns (uint256 actualUsdcOut);
}

/// @title IDexSwapAdapter
/// @notice Minimal pluggable DEX adapter interface (Uniswap V3/V4, Curve StableSwap-NG, CoW, etc.)
///         consumed by `DexSpotSwapRoute`.
interface IDexSwapAdapter {
    function quoteExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata swapData)
        external
        view
        returns (uint256 expectedOut, bool available);

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata swapData
    ) external returns (uint256 actualOut);
}

/// @title IAggregatorV3
/// @notice Standard Chainlink / Pyth-compatible price feed interface.
interface IAggregatorV3 {
    function decimals() external view returns (uint8);

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice One slice of an optimal multi-route split execution.
struct SplitLeg {
    uint256 routeIndex;
    uint256 amountIn;
    uint256 minAmountOut;
    bytes routeData;
}

/// @title IDexUsdfrSecondaryRoute
/// @notice Bidirectional secondary-market DEX route for `USDC -> USDfr -> sUSDfr` (buy + permissionless stake)
///         and `USDfr -> USDC` (sell) with zero `MintRedeemController` primary mint/redeem access.
interface IDexUsdfrSecondaryRoute is ISUSDfrRoute {
    function usdfr() external view returns (address);

    function adapter() external view returns (address);

    function authorizedRouter() external view returns (address);

    function authorizedVault() external view returns (address);

    /// @notice Returns `(expectedUsdcOut, available)` for selling `usdfrIn` on secondary DEX liquidity.
    function quoteUsdfrToUsdc(uint256 usdfrIn, bytes calldata routeData)
        external
        view
        returns (uint256 expectedUsdcOut, bool available);

    /// @notice Sells exact `usdfrIn` pulled from `authorizedVault` on secondary DEX liquidity and delivers
    ///         `>= minUsdcOut` USDC directly to `recipient`.
    function executeUsdfrToUsdc(uint256 usdfrIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        returns (uint256 actualUsdcOut);
}
