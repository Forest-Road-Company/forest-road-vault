// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SUSDfrExitValueOracle} from "../../src/SUSDfrExitValueOracle.sol";
import {IImpairmentSource} from "../../src/interfaces/IImpairmentSource.sol";
import {IMorphoBlue, MorphoMarketParams} from "./helpers/MorphoBlue.sol";

interface IParityPoints {
    function pointsOfWallet(address wallet) external view returns (uint256);
    function trackedBalances(address wallet) external view returns (uint256 shares, uint256 usdfr);
    function setRate(uint256 ratePerUnitDay) external;
    function setUSDfrMultiplier(uint32 multiplierBps) external;
    function rateEpochCount() external view returns (uint256);
}

interface IParityVault {
    function totalAssets() external view returns (uint256);
}

interface IParityOraclePrice {
    function price() external view returns (uint256);
}

/// @notice Measures the live PointsModule's share points for the schedules in
///         deployments/fixtures/morpho-collateral-points-parity.json and requires every read to
///         equal the fixture. `frontend/src/lib/morphoPoints.test.ts` replays the same schedules as
///         Morpho Blue events and requires the same values, so the fixture is the single record of
///         parity between the off-chain Morpho credit and the on-chain formula (Morpho plan,
///         Phase 3).
///
///         `wholeShares` runs through a real Morpho market beside the holder: the borrower's
///         collateral mirrors the holder's balance at every step (asserted), including a real
///         liquidation, a full exit and a re-entry. `oddAmounts` targets the integer arithmetic:
///         odd amounts at odd-second instants, two transfers in one block, rate epochs appended
///         before and after a transfer in the same block, a multiplier-only epoch boundary, dust
///         and a zero-amount transfer. Nothing is broadcast.
contract MorphoCollateralPointsParityForkTest is Test {
    string private constant FIXTURE = "deployments/fixtures/morpho-collateral-points-parity.json";
    uint256 private constant FORK_BLOCK = 26_073_916;
    bytes32 private constant FORK_PARENT_HASH = 0x0493c3af99e778cb761c53dbfb0d93842c427bafccb793d7c4ba6b9af54415cb;
    /// @dev Timestamp of FORK_BLOCK; the schedules are laid out from it.
    uint256 private constant T0 = 1_790_573_999;

    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address private constant POINTS = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;
    address private constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address private constant IMPAIRMENT_SOURCE = 0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address private constant ADAPTIVE_CURVE_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
    address private constant SUSD_FR_V2_PAIR = 0xA3A922Ecfa8cb41154AcA336462c822F16FEfab4;
    uint256 private constant LLTV = 0.86e18;

    IMorphoBlue private constant morpho = IMorphoBlue(MORPHO);
    IParityPoints private constant points = IParityPoints(POINTS);
    MorphoMarketParams private params;
    bytes32 private id;
    address private holder = makeAddr("points-parity-holder");
    address private borrower = makeAddr("points-parity-borrower");
    address private sink = makeAddr("points-parity-sink");
    address private liquidator = makeAddr("points-parity-liquidator");
    bool private forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(block.number, FORK_BLOCK, "fork block drift");
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");
        assertEq(block.timestamp, T0, "fork timestamp drift");
        forkReady = true;
    }

    function test_fork_whole_shares_schedule_matches_the_fixture_through_morpho() public onFork {
        _run("wholeShares");
        // Without the off-chain credit, Morpho Blue itself accrues the collateral's points.
        assertGt(points.pointsOfWallet(MORPHO), 0);
    }

    function test_fork_odd_amounts_schedule_matches_the_fixture() public onFork {
        _run("oddAmounts");
    }

    function _run(string memory key) private {
        string memory json = vm.readFile(FIXTURE);
        assertEq(vm.parseJsonUint(json, ".t0"), T0, "fixture t0");
        assertEq(vm.parseJsonUint(json, ".forkBlock"), FORK_BLOCK, "fixture fork block");
        string memory root = string.concat(".", key);
        bool mirrored = vm.parseJsonBool(json, string.concat(root, ".morphoMirrored"));
        uint256[] memory at = vm.parseJsonUintArray(json, string.concat(root, ".at"));
        uint256[] memory kind = vm.parseJsonUintArray(json, string.concat(root, ".kind"));
        uint256[] memory value = vm.parseJsonUintArray(json, string.concat(root, ".value"));
        assertEq(kind.length, at.length, "fixture arrays");
        assertEq(value.length, at.length, "fixture arrays");
        assertEq(points.rateEpochCount(), 1, "schedules assume the genesis epoch alone");
        if (mirrored) _openMarket();

        uint256 mismatches;
        for (uint256 i = 0; i < at.length; ++i) {
            if (block.timestamp != T0 + at[i]) vm.warp(T0 + at[i]);
            uint256 k = kind[i];
            if (k == 0) {
                _in(value[i], mirrored);
            } else if (k == 1 || k == 2) {
                _out(value[i], mirrored, k == 2);
            } else if (k == 3) {
                vm.prank(TIMELOCK);
                points.setRate(value[i]);
            } else if (k == 4) {
                vm.prank(TIMELOCK);
                points.setUSDfrMultiplier(uint32(value[i]));
            } else if (k == 5) {
                uint256 actual = points.pointsOfWallet(holder);
                console.log(key, i, actual);
                if (actual != value[i]) ++mismatches;
            } else {
                revert("unknown fixture action");
            }
            if (k <= 2) _assertTracked(mirrored);
        }
        assertEq(mismatches, 0, "a read differs from the fixture; see the logged values");
    }

    function _openMarket() private {
        SUSDfrExitValueOracle oracle = new SUSDfrExitValueOracle(SUSD_FR, CONTROLLER, USDC);
        params = MorphoMarketParams({
            loanToken: USDC,
            collateralToken: SUSD_FR,
            oracle: address(oracle),
            irm: ADAPTIVE_CURVE_IRM,
            lltv: LLTV
        });
        id = keccak256(abi.encode(params));
        morpho.createMarket(params);
        deal(USDC, address(this), 100_000e6);
        IERC20(USDC).approve(MORPHO, type(uint256).max);
        morpho.supply(params, 100_000e6, 0, address(this), "");
    }

    function _in(uint256 amount, bool mirrored) private {
        vm.startPrank(SUSD_FR_V2_PAIR);
        assertTrue(IERC20(SUSD_FR).transfer(holder, amount));
        if (mirrored) assertTrue(IERC20(SUSD_FR).transfer(borrower, amount));
        vm.stopPrank();
        if (!mirrored || amount == 0) return;
        vm.startPrank(borrower);
        IERC20(SUSD_FR).approve(MORPHO, amount);
        morpho.supplyCollateral(params, amount, borrower, "");
        vm.stopPrank();
    }

    function _out(uint256 amount, bool mirrored, bool liquidation) private {
        vm.prank(holder);
        assertTrue(IERC20(SUSD_FR).transfer(sink, amount));
        if (!mirrored) return;
        if (liquidation) {
            _liquidate(amount);
            return;
        }
        (, uint128 borrowShares,) = morpho.position(id, borrower);
        if (borrowShares != 0) {
            deal(USDC, borrower, 10_000e6);
            vm.startPrank(borrower);
            IERC20(USDC).approve(MORPHO, type(uint256).max);
            morpho.repay(params, 0, borrowShares, borrower, "");
            vm.stopPrank();
        }
        vm.prank(borrower);
        morpho.withdrawCollateral(params, amount, borrower, borrower);
    }

    /// @dev Borrows 99% of capacity, marks the vault down 10% and has a liquidator seize `seize`.
    function _liquidate(uint256 seize) private {
        (,, uint128 collateral) = morpho.position(id, borrower);
        uint256 borrowable = uint256(collateral) * IParityOraclePrice(params.oracle).price() / 1e36 * LLTV / 1e18;
        vm.prank(borrower);
        morpho.borrow(params, borrowable * 99 / 100, 0, borrower, borrower);

        uint256 mark = IParityVault(SUSD_FR).totalAssets() / 10;
        vm.mockCall(
            IMPAIRMENT_SOURCE,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(mark)
        );
        vm.mockCall(
            IMPAIRMENT_SOURCE,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(mark)
        );
        deal(USDC, liquidator, 10_000e6);
        vm.startPrank(liquidator);
        IERC20(USDC).approve(MORPHO, type(uint256).max);
        (uint256 seized,) = morpho.liquidate(params, borrower, seize, 0, "");
        vm.stopPrank();
        vm.clearMockedCalls();
        assertEq(seized, seize);
    }

    function _assertTracked(bool mirrored) private view {
        (uint256 tracked,) = points.trackedBalances(holder);
        assertEq(tracked, IERC20(SUSD_FR).balanceOf(holder), "points hook dropped a transition");
        if (!mirrored) return;
        (,, uint128 collateral) = morpho.position(id, borrower);
        assertEq(uint256(collateral), IERC20(SUSD_FR).balanceOf(holder), "holder no longer mirrors the collateral");
    }
}
