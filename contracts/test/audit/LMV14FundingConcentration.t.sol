// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {Config} from "../../src/libraries/Config.sol";

/// @notice Replays both cancellation orders of the pending-denominator attack.
contract LMV14FundingConcentration is CreditLayerFixture {
    bytes32 private constant TARGET = keccak256("LMV14 target borrower");

    function setUp() public override {
        super.setUp();
        vm.startPrank(admin);
        ICollateralRegistry.ClassParams memory p = registry.classParams(1);
        p.concentrationLimitBps = 10_000;
        registry.setClass(1, p);
        registry.setBorrowerLimit(3_000);
        registry.setStateLimit(10_000);
        registry.setConcentrationFloor(1_000e18);
        vm.stopPrank();
        _mintUSDfrTo(alice, 10_000e18);
    }

    function _paddedTarget() internal returns (uint256[10] memory pads, uint256 target) {
        vm.expectRevert(
            abi.encodeWithSelector(
                ICollateralRegistry.Registry_BorrowerConcentrationExceeded.selector, TARGET, 400e18, uint16(3_000)
            )
        );
        registry.checkConcentration(1, TARGET, STATE_GA, 400e18);
        for (uint256 i; i < pads.length; ++i) {
            pads[i] = _originateFilm(keccak256(abi.encode("pending padding", i)), STATE_GA, 300e18);
        }
        target = _originateFilm(TARGET, STATE_GA, 400e18);
    }

    function _cancel(uint256[10] memory pads) internal {
        for (uint256 i; i < pads.length; ++i) {
            vm.prank(originator);
            bridge.cancelPending(pads[i]);
        }
    }

    function _expectFundingRefusal(uint256 target) internal {
        uint256 idle = reserves.idleReserve();
        vm.expectRevert(
            abi.encodeWithSelector(
                ICollateralRegistry.Registry_BorrowerConcentrationExceeded.selector, TARGET, 400e18, uint256(3_000)
            )
        );
        vm.prank(servicer);
        waterfall.fund(target, 400e6);
        assertEq(reserves.deployedTo(target), 0);
        assertEq(reserves.idleReserve(), idle);
    }

    function test_cancelledPaddingCannotAuthorizeFunding() public {
        (uint256[10] memory pads, uint256 target) = _paddedTarget();
        _cancel(pads);
        _expectFundingRefusal(target);
    }

    function test_stillPendingPaddingCannotAuthorizeFunding() public {
        (uint256[10] memory pads, uint256 target) = _paddedTarget();
        _expectFundingRefusal(target);
        _cancel(pads);
        _expectFundingRefusal(target);
    }

    function test_realFundedDiversificationAuthorizesFunding() public {
        (uint256[10] memory pads, uint256 target) = _paddedTarget();
        for (uint256 i; i < 4; ++i) {
            _fundFacility(pads[i], 300e18);
        }
        _fundFacility(target, 400e18);
        assertEq(reserves.deployedTo(target), 400e18);
        for (uint256 i = 4; i < pads.length; ++i) {
            vm.prank(originator);
            bridge.cancelPending(pads[i]);
        }
        assertEq(registry.totalBookExposure(), 1_600e18);
        (, bool borrowerOver,) = registry.isOverConcentrated(1, TARGET, STATE_GA);
        assertFalse(borrowerOver);
    }

    function test_pendingCancellationKeepsTheLedgerUsable() public {
        uint256 cancelled = _originateFilm(keccak256("cancelled"), STATE_GA, 200e18);
        vm.prank(originator);
        bridge.cancelPending(cancelled);
        uint256 funded = _originateFilm(keccak256("funded"), STATE_GA, 300e18);
        _fundFacility(funded, 300e18);
        assertEq(reserves.deployedTo(funded), 300e18);
        (bool ready,,) = bridge.fundingBookStatus();
        assertTrue(ready);
    }
}
