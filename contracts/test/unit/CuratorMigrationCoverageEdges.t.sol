// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {CuratorModule} from "../../src/CuratorModule.sol";
import {ICuratorModule} from "../../src/interfaces/ICuratorModule.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {Config} from "../../src/libraries/Config.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";

/// @dev Test-only legacy inventory injection. These shapes are not claimed reachable by
///      honest current entry points; they exercise defensive migration and rollback paths.
contract CuratorLegacyInventoryProbe is CuratorModule {
    address private immutable fixtureOwner = msg.sender;

    function seedLegacy(uint256 classId, address holder, uint256 rounds, uint256 shares, uint256 scale) external {
        require(msg.sender == fixtureOwner, "fixture owner");
        CuratorStorage storage state = _inventory();
        uint256 total = state.pools[classId].totalShares;
        state.pools[classId].round = rounds;
        state.stakes[classId][holder].shares = shares;
        state.stakes[classId][holder].shareScale = scale;
        for (uint256 i; i < rounds; ++i) {
            state.closedRounds[classId][i] = ClosedRound(total, total, 0, 0);
        }
    }

    function rawStake(uint256 classId, address holder)
        external
        view
        returns (uint256 shares, uint256 round, uint256 scale)
    {
        CuratorStake storage position = _inventory().stakes[classId][holder];
        return (position.shares, position.round, position.shareScale);
    }

    function _inventory() private pure returns (CuratorStorage storage state) {
        bytes32 location = 0x3ed45dc5309d95eb5c32609ee7ca79f82c5062e7efdb606949190d8a38c9b400;
        assembly ("memory-safe") {
            state.slot := location
        }
    }
}

contract CuratorMigrationBoundaryTest is CreditLayerFixture {
    uint256 private constant CLASS = Config.CLASS_FILM_TAX_CREDITS;

    function _legacy(uint256 rounds, uint256 shares, uint256 scale)
        private
        returns (CuratorLegacyInventoryProbe probe)
    {
        _postFirstLoss(anchorCurator, CLASS, 100e18);
        CuratorLegacyInventoryProbe implementation = new CuratorLegacyInventoryProbe();
        vm.prank(admin);
        curator.upgradeToAndCall(address(implementation), "");
        probe = CuratorLegacyInventoryProbe(address(curator));
        probe.seedLegacy(CLASS, anchorCurator, rounds, shares, scale);
    }

    function test_longLegacyChainRefusesWithdrawalAtomicallyAndPermissionlessClaimsProgress() public {
        CuratorLegacyInventoryProbe probe = _legacy(34, 100e18, 0);
        vm.expectRevert(abi.encodeWithSelector(ICuratorModule.Curator_UnsettledClosedRound.selector, CLASS, 0, 34));
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss(CLASS, 1e18);
        (uint256 shares, uint256 round,) = probe.rawStake(CLASS, anchorCurator);
        assertEq(shares, 100e18);
        assertEq(round, 0, "refused withdrawal must roll back intermediate claim writes");
        (uint256 denominator, uint256 carry) = curator.closedRound(CLASS, 0);
        assertEq(denominator, 100e18);
        assertEq(carry, 100e18);
        curator.claimClosedRound(CLASS, anchorCurator);
        (, round,) = probe.rawStake(CLASS, anchorCurator);
        assertEq(round, 32, "permissionless chunk must retain progress");
        curator.claimClosedRound(CLASS, anchorCurator);
        (, round,) = probe.rawStake(CLASS, anchorCurator);
        assertEq(round, 34);
        assertEq(curator.postedOf(CLASS, anchorCurator), 100e18);
        assertEq(curator.poolBalance(CLASS), 100e18);
        assertEq(usdfr.balanceOf(address(curator)), 100e18);
    }

    function test_legacyScaleRewindConvertsExactUnitsWithoutChangingBacking() public {
        CuratorLegacyInventoryProbe probe = _legacy(1, 25e18, 2);
        assertEq(curator.postedOf(CLASS, anchorCurator), 100e18);
        curator.claimClosedRound(CLASS, anchorCurator);
        (uint256 shares, uint256 round, uint256 scale) = probe.rawStake(CLASS, anchorCurator);
        assertEq(shares, 100e18);
        assertEq(round, 1);
        assertEq(scale, 0);
        assertEq(curator.poolBalance(CLASS), 100e18);
        assertEq(usdfr.balanceOf(address(curator)), 100e18);
    }

    function _rejectOverflow(uint256 shares, uint256 scale) private {
        CuratorLegacyInventoryProbe probe = _legacy(1, shares, scale);
        assertEq(curator.postedOf(CLASS, anchorCurator), 0, "unsafe quote must be conservative");
        vm.expectRevert(
            abi.encodeWithSelector(ICuratorModule.Curator_ShareCapacityExceeded.selector, shares, type(uint256).max)
        );
        curator.claimClosedRound(CLASS, anchorCurator);
        (uint256 remaining, uint256 round, uint256 originalScale) = probe.rawStake(CLASS, anchorCurator);
        assertEq(remaining, shares);
        assertEq(round, 0);
        assertEq(originalScale, scale);
        assertEq(curator.poolBalance(CLASS), 100e18);
    }

    function test_legacyShiftAtTheWordWidthRefusesWithoutConsumingClaim() public {
        _rejectOverflow(1, 256);
    }

    function test_legacyShiftOverflowRefusesWithoutConsumingClaim() public {
        _rejectOverflow(type(uint256).max, 1);
    }

    function _points() private returns (PointsModule points) {
        points = PointsModule(
            address(
                new ERC1967Proxy(
                    address(new PointsModule()),
                    abi.encodeCall(
                        PointsModule.initialize, (admin, admin, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        vm.startPrank(admin);
        points.setCuratorModule(address(curator));
        curator.setPointsModule(address(points));
        curator.grantRole(Roles.CREDIT_ROLE, address(this));
        vm.stopPrank();
    }

    function test_globalLossFreezesPointsUntilReconciliationAtActualRemainingCapital() public {
        PointsModule points = _points();
        _postFirstLoss(anchorCurator, CLASS, 100e18);
        vm.warp(block.timestamp + 30 days);
        (uint256 absorbed, uint256 residual) = curator.absorbGlobalLoss(40e18);
        assertEq(absorbed, 40e18);
        assertEq(residual, 0);
        assertEq(curator.poolBalance(CLASS), 60e18);
        (,, uint256 frozen) = points.pointsBreakdown(anchorCurator);
        vm.warp(block.timestamp + 30 days);
        (,, uint256 afterWaiting) = points.pointsBreakdown(anchorCurator);
        assertEq(afterWaiting, frozen, "destroyed global-loss capital must not continue earning");
        points.reconcile(anchorCurator);
        assertEq(points.curatorTracked(anchorCurator, CLASS), 60e18);
        vm.warp(block.timestamp + 30 days);
        (,, uint256 resumed) = points.pointsBreakdown(anchorCurator);
        assertGt(resumed, frozen);
    }

    function test_failingGlobalLossPointsHookCannotBlockRealCapitalAbsorption() public {
        PointsModule points = _points();
        _postFirstLoss(anchorCurator, CLASS, 100e18);
        vm.mockCallRevert(
            address(points),
            abi.encodeWithSignature("onCuratorLoss(uint256,uint256,uint256)", CLASS, 100e18, 60e18),
            abi.encodeWithSignature("PointsUnavailable()")
        );
        uint256 before = usdfr.balanceOf(address(this));
        (uint256 absorbed, uint256 residual) = curator.absorbGlobalLoss(40e18);
        assertEq(absorbed, 40e18);
        assertEq(residual, 0);
        assertEq(curator.poolBalance(CLASS), 60e18);
        assertEq(usdfr.balanceOf(address(this)) - before, 40e18);
        assertEq(usdfr.balanceOf(address(curator)), 60e18);
    }
}
