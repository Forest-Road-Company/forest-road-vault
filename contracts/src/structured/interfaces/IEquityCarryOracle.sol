// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title IEquityCarryOracle
/// @notice Fail-closed multi-asset and Morpho Blue valuation oracle for `EquityCarryVault`.
interface IEquityCarryOracle {
    /// @notice Target-asset pricing mode.
    /// @dev `AggregatorFeed` prices ERC-20 equities (`QQQx`, `SPYx`) via Chainlink/Pyth feeds;
    ///      `ERC4626Share` prices ERC-4626 yield vaults (e.g., Sentora USDC vault) via `convertToAssets`/`previewRedeem`.
    enum TargetPriceMode {
        AggregatorFeed,
        ERC4626Share
    }

    function usdc() external view returns (address);

    function usdfr() external view returns (address);

    function susdfr() external view returns (address);

    function susdfrExitOracle() external view returns (address);

    function morpho() external view returns (address);

    function morphoMarketId() external view returns (bytes32);

    function targetAsset() external view returns (address);

    function susdfrExitPriceWad() external view returns (uint256);

    function targetPriceWad() external view returns (uint256);

    function susdfrToUsdc(uint256 susdfrShares) external view returns (uint256 usdcValue);

    function targetToUsdc(uint256 targetAmount) external view returns (uint256 usdcValue);

    function usdcToTargetMin(uint256 usdcAmount, uint16 maxSlippageBps) external view returns (uint256 minTargetOut);

    function targetToUsdcMin(uint256 targetAmount, uint16 maxSlippageBps) external view returns (uint256 minUsdcOut);

    /// @notice Extended-staleness conservative floor (up to 14 days from last valid close, bounded
    ///         by `min(5 * maxSlippageBps, 1000 bps)`) used ONLY by emergency LTV deleveraging when
    ///         routine equity feeds are closed over extended weekends/holidays or temporarily halted.
    function emergencyTargetToUsdcMin(uint256 targetAmount, uint16 maxSlippageBps)
        external
        view
        returns (uint256 minUsdcOut);

    function usdcToSusdfrMin(uint256 usdcAmount, uint16 maxSlippageBps) external view returns (uint256 minSusdfrOut);

    function susdfrToUsdcMin(uint256 susdfrShares, uint16 maxSlippageBps) external view returns (uint256 minUsdcOut);

    /// @notice Live Morpho Blue collateral (in 6-dec USDC, rounded down), accrued debt (in 6-dec USDC,
    ///         rounded up), current LTV in bps (`0..10000+`), and live annualized borrow rate in bps.
    function morphoPositionHealth(address vault)
        external
        view
        returns (uint256 collateralUsdc, uint256 debtUsdc, uint256 ltvBps, uint256 borrowRateBps);

    /// @notice True only when `USDfr` is unpaused and `sUSDfr` has zero unresolved past-due exposure.
    function isCreditExitHealthy() external view returns (bool);

    /// @notice Validates that an executed buy/sell price sits within `±maxDeviationBps` of oracle NAV.
    function isWithinTargetPriceCollar(uint256 usdcAmount, uint256 targetAmount, uint16 maxDeviationBps)
        external
        view
        returns (bool);
}
