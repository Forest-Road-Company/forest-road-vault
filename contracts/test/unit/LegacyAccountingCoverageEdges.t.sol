// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {IReserveLossAbsorber} from "../../src/interfaces/IReserveLossAbsorber.sol";
import {DefaultAccrualLib} from "../../src/libraries/DefaultAccrualLib.sol";
import {WaterfallEngine} from "../../src/WaterfallEngine.sol";
import {LossEventIds} from "../../src/libraries/LossEventIds.sol";

contract LossNamespaceBoundaryHarness {
    function custody(uint256 arm) external pure returns (uint256) {
        return LossEventIds.custodyEventId(arm);
    }

    function partitions(uint256 id) external pure returns (bool facility, bool custody_) {
        return (LossEventIds.isFacilityEvent(id), LossEventIds.isCustodyEvent(id));
    }
}

contract LegacyLossNamespaceBoundaryTest is Test {
    LossNamespaceBoundaryHarness private harness = new LossNamespaceBoundaryHarness();

    function test_invalidArmIdentifiersCannotAliasFacilityOrCustodyEvents() public {
        uint256[3] memory invalid = [uint256(0), uint256(1) << 255, type(uint256).max];
        for (uint256 i; i < invalid.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(LossEventIds.LossEventIds_InvalidCustodyArm.selector, invalid[i]));
            harness.custody(invalid[i]);
        }
    }

    function testFuzz_validArmsHaveAnExactDisjointAndInvertibleIdentifier(uint256 arm) public view {
        arm = bound(arm, 1, (uint256(1) << 255) - 1);
        uint256 id = harness.custody(arm);
        assertEq(id + arm, type(uint256).max, "custody identifier cannot lose its arm binding");
        (bool facility, bool custody_) = harness.partitions(id);
        assertFalse(facility);
        assertTrue(custody_);
        (facility, custody_) = harness.partitions(arm);
        assertTrue(facility);
        assertFalse(custody_);
    }
}

/// @notice Negative native-module wiring, unreadable controller and retained ABI boundaries.
/// @dev Direct reserve-loss ABI tests are compatibility evidence only. The shipped reserve
///      cascade runs internally; these do not substitute for testing that public custody path.
contract LegacyAccountingBoundaryTest is CreditLayerFixture {
    function test_unboundBridgeCannotEnableMixedInterest() public {
        vm.expectRevert(ClaimBridge.Bridge_MixedInterestUnavailable.selector);
        vm.prank(admin);
        bridge.enableMixedInterest();
    }

    function test_boundNativeModulesRejectForeignWaterfallAndDefaultManager() public {
        vm.startPrank(admin);
        reserves.configureContinuousAccrual(
            IContinuousAccrual.Modules(
                address(usdfr),
                address(controller),
                address(vault),
                address(waterfall),
                address(bridge),
                address(registry),
                address(defaultManager)
            )
        );
        usdfr.setAccrualReserve(address(reserves));
        defaultManager.setAccrualReserve(address(reserves));
        waterfall.setAccrualReserve(address(reserves));
        vm.expectRevert(DefaultAccrualLib.DefaultAccrual_WrongModules.selector);
        defaultManager.setWaterfall(address(bridge));
        vm.expectRevert(WaterfallEngine.Waterfall_AccrualModuleMismatch.selector);
        waterfall.setDefaultManager(address(bridge));
        // The original exact bindings remain legal and both failed changes were atomic.
        defaultManager.setWaterfall(address(waterfall));
        waterfall.setDefaultManager(address(defaultManager));
        vm.stopPrank();
        assertEq(defaultManager.accrualReserve(), address(reserves));
        assertEq(waterfall.accrualReserve(), address(reserves));
    }

    function test_unreadableSupplyAndBackingEachKeepCustodyExitsLocked() public {
        assertFalse(reserves.curatorWithdrawalsLocked(), "healthy fixture must start open");
        vm.mockCallRevert(
            address(controller), abi.encodeWithSignature("totalUSDfr()"), abi.encodeWithSignature("UnreadableSupply()")
        );
        assertTrue(reserves.curatorWithdrawalsLocked(), "unreadable supply must not unlock curators");
        assertTrue(reserves.reserveLossExitsLocked(), "unreadable supply must not unlock senior exits");
        vm.clearMockedCalls();
        assertFalse(reserves.curatorWithdrawalsLocked());
        vm.mockCallRevert(
            address(controller),
            abi.encodeWithSignature("backingValue()"),
            abi.encodeWithSignature("UnreadableBacking()")
        );
        assertTrue(reserves.curatorWithdrawalsLocked(), "unreadable backing must not unlock curators");
        assertTrue(reserves.reserveLossExitsLocked());
        vm.clearMockedCalls();
        assertFalse(reserves.curatorWithdrawalsLocked());
    }

    function _compatibilityAllocation(uint256 required, uint256 expectedBurn, uint256 expectedResidual) private {
        uint256 beforeSupply = usdfr.totalSupply();
        uint256 beforeVault = usdfr.balanceOf(address(vault));
        vm.prank(address(reserves));
        IReserveLossAbsorber.ReserveLossAllocation memory allocation =
            defaultManager.absorbReserveLoss(LossEventIds.custodyEventId(1), required);
        assertEq(allocation.curatorAbsorbed, 0);
        assertEq(allocation.backstopCovered, 0);
        assertEq(allocation.seniorBurned, expectedBurn);
        assertEq(allocation.residualDeficit, expectedResidual);
        assertEq(usdfr.totalSupply(), beforeSupply - expectedBurn);
        assertEq(usdfr.balanceOf(address(vault)), beforeVault - expectedBurn);
        assertEq(expectedBurn + expectedResidual, required);
    }

    function _depositOneHundred() private {
        _mintUSDfr(alice, 100e6);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 100e18);
        vault.deposit(100e18, alice);
        vm.stopPrank();
        assertEq(usdfr.balanceOf(address(vault)), 100e18);
    }

    function test_retainedReserveLossAbiBurnsOnlyTheRequiredSeniorAmount() public {
        _depositOneHundred();
        _compatibilityAllocation(50e18, 50e18, 0);
    }

    function test_retainedReserveLossAbiCapsSeniorBurnAndReportsExactResidual() public {
        _depositOneHundred();
        _compatibilityAllocation(150e18, 100e18, 50e18);
    }

    function test_retainedReserveLossAbiLeavesAnEmptyVaultUntouched() public {
        _compatibilityAllocation(150e18, 0, 150e18);
    }
}
