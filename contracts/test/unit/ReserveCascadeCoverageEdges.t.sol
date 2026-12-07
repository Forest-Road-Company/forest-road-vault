// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ReserveManager} from "../../src/ReserveManager.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";
import {ReserveCascadeLib} from "../../src/libraries/ReserveCascadeLib.sol";
import {LossEventIds} from "../../src/libraries/LossEventIds.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";

/// @dev Explicit defensive-state injection, not a claim of public reachability. Production
///      wrappers remain unmodified; the owner-only probe exercises the actual linked library.
contract ReserveLegacyCascadeProbe is ReserveManager {
    address private immutable fixtureOwner = msg.sender;

    function seed(uint256 active, uint256 required, uint256 reduction, uint256 usedId) external {
        require(msg.sender == fixtureOwner, "fixture owner");
        ReserveStorage storage state = _native();
        state.activeReserveLossIncidentId = active;
        state.recognizedSupplyReduction = required;
        state.recognizedBackingReduction = reduction;
        if (usedId != 0) state.reserveLossIncidentUsed[usedId] = true;
    }

    function clearModule(uint256 index) external {
        require(msg.sender == fixtureOwner, "fixture owner");
        ReserveStorage storage state = _native();
        if (index == 0) delete state.lossCurator;
        else if (index == 1) delete state.lossBackstop;
        else if (index == 2) delete state.lossVault;
        else if (index == 3) delete state.lossUSDfr;
        else revert("invalid fixture module");
    }

    function absorbForDefensiveTest(uint256 incident) external {
        require(msg.sender == fixtureOwner, "fixture owner");
        ReserveCascadeLib.absorb(_native(), incident);
    }

    function _native() private pure returns (ReserveStorage storage state) {
        bytes32 location = RESERVE_STORAGE_LOCATION;
        assembly ("memory-safe") {
            state.slot := location
        }
    }
}

contract ReserveCascadeBoundaryTest is TokenLayerFixture {
    function _probe() private returns (ReserveLegacyCascadeProbe probe) {
        ReserveLegacyCascadeProbe implementation = new ReserveLegacyCascadeProbe();
        vm.prank(admin);
        reserves.upgradeToAndCall(address(implementation), "");
        return ReserveLegacyCascadeProbe(address(reserves));
    }

    function test_cascadeLibraryRefusesAFacilityNamespaceBeforeReadingAllocationState() public {
        ReserveLegacyCascadeProbe probe = _probe();
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidReserveLossIncident.selector, 1));
        probe.absorbForDefensiveTest(1);
        assertEq(usdfr.totalSupply(), 0);
    }

    function _missing(uint256 index) private {
        ReserveLegacyCascadeProbe probe = _probe();
        uint256 incident = LossEventIds.custodyEventId(1);
        probe.seed(incident, 1e18, 1e18, 0);
        probe.clearModule(index);
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidLossAbsorber.selector, address(0)));
        probe.absorbForDefensiveTest(incident);
        assertEq(usdfr.totalSupply(), 0);
    }

    function test_missingCuratorCannotRunTheCascade() public {
        _missing(0);
    }

    function test_missingBackstopCannotRunTheCascade() public {
        _missing(1);
    }

    function test_missingVaultCannotRunTheCascade() public {
        _missing(2);
    }

    function test_missingTokenCannotRunTheCascade() public {
        _missing(3);
    }

    function test_inconsistentLegacyRecognitionRollsBackInsteadOfInventingAnAllocation() public {
        ReserveLegacyCascadeProbe probe = _probe();
        uint256 incident = LossEventIds.custodyEventId(1);
        probe.seed(incident, 1e18, 2e18, 0);
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_LossAllocationMismatch.selector, 0, 0, 2e18, 1e18)
        );
        probe.absorbForDefensiveTest(incident);
        assertEq(usdfr.totalSupply(), 0);
        (uint256 backingReduction,, uint256 supplyReduction) = reserves.recognizedReserveLoss();
        assertEq(backingReduction, 2e18);
        assertEq(supplyReduction, 1e18);
    }

    function _lyingBackstop(uint256 reported) private {
        ReserveLegacyCascadeProbe probe = _probe();
        uint256 incident = LossEventIds.custodyEventId(1);
        probe.seed(incident, 1e18, 1e18, 0);
        vm.mockCall(
            address(reserveLossBackstop),
            abi.encodeWithSignature("coverShortfall(uint256,uint256)", incident, 1e18),
            abi.encode(reported)
        );
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_LossAbsorberContractViolated.selector, reported, 0)
        );
        probe.absorbForDefensiveTest(incident);
        assertEq(usdfr.totalSupply(), 0);
        assertEq(usdfr.balanceOf(address(reserves)), 0);
    }

    function test_backstopCannotReportAnUnreceivedTransfer() public {
        _lyingBackstop(1e18);
    }

    function test_backstopCannotReportMoreThanTheRequestedResidual() public {
        _lyingBackstop(2e18);
    }

    function test_noopBurnCannotBeReportedAsConsumedSeniorCapital() public {
        _mintUSDfr(alice, 100e6);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 100e18);
        vault.deposit(100e18, alice);
        vm.stopPrank();
        _createReserveShortfall(1e18);
        (uint256 arm,) = _armReserveLoss(1);
        (,, bytes32 evidence,) = reserves.reserveLossArm();
        vm.mockCall(
            address(controller), abi.encodeWithSignature("burnLoss(address,uint256)", address(vault), 1e18), bytes("")
        );
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_LossAbsorberContractViolated.selector, 1e18, 0)
        );
        vm.prank(admin);
        reserves.ratifyAndOpen(arm, evidence, 1e18);
        assertEq(usdfr.totalSupply(), 100e18);
        assertEq(usdfr.balanceOf(address(vault)), 100e18);
        assertTrue(reserves.reserveLossExitsLocked());
    }

    function test_alreadyUsedIncidentCannotBeReopenedFromLegacyState() public {
        _mintUSDfr(alice, 100e6);
        _createReserveShortfall(1e18);
        ReserveLegacyCascadeProbe probe = _probe();
        (uint256 arm, uint256 incident) = _armReserveLoss(1);
        (,, bytes32 evidence,) = reserves.reserveLossArm();
        probe.seed(0, 0, 0, incident);
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_IncidentAlreadyUsed.selector, incident));
        vm.prank(admin);
        reserves.ratifyAndOpen(arm, evidence, 1e18);
        (uint256 active,) = reserves.activeReserveLossIncident();
        assertEq(active, 0);
        assertEq(usdfr.totalSupply(), 100e18);
    }

    function test_foreignActiveIncidentCannotBeUsedForTheCurrentArm() public {
        _mintUSDfr(alice, 100e6);
        _createReserveShortfall(1e18);
        ReserveLegacyCascadeProbe probe = _probe();
        (uint256 arm, uint256 incident) = _armReserveLoss(1);
        uint256 foreign = LossEventIds.custodyEventId(arm + 1);
        (,, bytes32 evidence,) = reserves.reserveLossArm();
        probe.seed(foreign, 0, 0, 0);
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_IncidentMismatch.selector, foreign, incident)
        );
        vm.prank(admin);
        reserves.ratifyAndOpen(arm, evidence, 1e18);
        (uint256 active,) = reserves.activeReserveLossIncident();
        assertEq(active, foreign);
        assertEq(usdfr.totalSupply(), 100e18);
    }
}
