// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";
import {LMVPointsFixture} from "../helpers/LMVPointsFixture.sol";

/// @notice Exercises the exact freshly collected, transit-aware proof at its bound
///         destination proxy address without touching a live chain.
contract BscPointsFreshCheckpointTest is TokenLayerFixture {
    address internal constant POINTS_PROXY = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function test_freshHistoricalProofCreditsOnlyTheRecordedCumulativeAmount() public {
        // FG-05: the same sha256-pinned reader every release path uses.
        bytes memory raw = LMVPointsFixture.read();
        (
            PointsModule.BscPointsCheckpoint memory checkpoint,
            address[] memory wallets,
            uint256[] memory cumulative,
            bytes32[][] memory proofs
        ) = abi.decode(raw, (PointsModule.BscPointsCheckpoint, address[], uint256[], bytes32[][]));
        assertEq(wallets.length, 1);
        assertEq(cumulative[0], 40_285_654_416_576_903_442);
        assertEq(checkpoint.cumulativeTotal, cumulative[0]);

        PointsModule implementation = new PointsModule();
        ERC1967Proxy templateProxy = new ERC1967Proxy(address(implementation), "");
        vm.etch(POINTS_PROXY, address(templateProxy).code);
        vm.store(POINTS_PROXY, IMPLEMENTATION_SLOT, bytes32(uint256(uint160(address(implementation)))));
        PointsModule points = PointsModule(POINTS_PROXY);
        points.initialize(admin, admin, address(compliance), address(vault), address(usdfr));
        vm.chainId(1);
        vm.warp(uint256(checkpoint.timestamp) + 1);

        vm.prank(admin);
        points.approveBscPointsCheckpoint(checkpoint);
        points.creditBscPoints(wallets[0], cumulative[0], proofs[0]);
        assertEq(points.bscPointsCredited(wallets[0]), cumulative[0]);
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(approved, cumulative[0]);
        assertEq(credited, approved);
        vm.expectRevert(PointsModule.Points_NoNewBscPoints.selector);
        points.creditBscPoints(wallets[0], cumulative[0], proofs[0]);
    }
}
