// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @notice Morpho Blue isolated market parameters (exact canonical struct).
struct MorphoMarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

/// @notice Morpho Blue live market accounting state.
struct MorphoMarketState {
    uint128 totalSupplyAssets;
    uint128 totalSupplyShares;
    uint128 totalBorrowAssets;
    uint128 totalBorrowShares;
    uint128 lastUpdate;
    uint128 fee;
}

/// @notice Morpho Blue per-user position state.
struct MorphoPosition {
    uint256 supplyShares;
    uint128 borrowShares;
    uint128 collateral;
}

/// @title IMorphoBlue
/// @notice Minimal canonical Morpho Blue interface (`0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb`).
interface IMorphoBlue {
    function idToMarketParams(bytes32 id) external view returns (MorphoMarketParams memory);

    function market(bytes32 id) external view returns (MorphoMarketState memory);

    function position(bytes32 id, address user) external view returns (MorphoPosition memory);

    function accrueInterest(MorphoMarketParams memory marketParams) external;

    function supplyCollateral(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        address onBehalf,
        bytes memory data
    ) external;

    function withdrawCollateral(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        address onBehalf,
        address receiver
    ) external;

    function borrow(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        address receiver
    ) external returns (uint256 assetsBorrowed, uint256 sharesBorrowed);

    function repay(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        bytes memory data
    ) external returns (uint256 assetsRepaid, uint256 sharesRepaid);
}

/// @title IMorphoIrm
/// @notice Minimal Morpho AdaptiveCurveIRM read interface.
interface IMorphoIrm {
    function borrowRateView(MorphoMarketParams memory marketParams, MorphoMarketState memory marketState)
        external
        view
        returns (uint256);
}

/// @title IMorphoOracle
/// @notice Canonical Morpho oracle interface (collateral base units -> loan base units, scaled by 1e36).
interface IMorphoOracle {
    function price() external view returns (uint256);
}
