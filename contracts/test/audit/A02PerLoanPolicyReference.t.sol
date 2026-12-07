// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {Config} from "../../src/libraries/Config.sol";

/// @notice Owner-selected per-loan policy exercised through real manager and vault modules.
contract A02PerLoanPolicyReference is CreditLayerFixture {
    function test_freshLoanKeepsItsOwnRampWhenAnotherLoanIsFullyWeighted() public {
        _mintUSDfrTo(alice, 1_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        vm.stopPrank();

        uint256 older = _liveFilmFacility(400_000e18);
        uint256 newer = _liveFilmFacility(400_000e18);
        uint64 due = bridge.facility(older).nextPaymentDue;
        vm.warp(uint256(due) + defaultManager.graceWindow(Config.CLASS_FILM_TAX_CREDITS) + 1);
        defaultManager.markPastDue(older);
        uint256 oldStartedAt = block.timestamp;
        assertEq(defaultManager.pendingSeniorImpairment(), 200_000e18);

        vm.warp(block.timestamp + Config.DEFAULT_REDEEM_COOLDOWN);
        defaultManager.markPastDue(newer);
        uint256 newStartedAt = block.timestamp;
        assertEq(defaultManager.pastDueReliefAnchor(), oldStartedAt);
        assertEq(registry.pastDueRampWeightBps(block.timestamp - oldStartedAt), Config.BPS);
        assertEq(registry.pastDueRampWeightBps(block.timestamp - newStartedAt), 5_000);

        uint256 currentMark = defaultManager.pendingSeniorImpairment();
        uint256 perLoanReference = 400_000e18 + 400_000e18 * 5_000 / Config.BPS;
        assertEq(currentMark, 600_000e18);
        assertEq(perLoanReference, 600_000e18);
        assertEq(currentMark, perLoanReference, "another loan cannot age this loan's relief");
        (, uint64 actualStart) = defaultManager.pastDueReliefEpisode(newer);
        assertEq(actualStart, newStartedAt);
    }

    function test_markAndDeclarationOrderProduceTheSameEconomicBook() public {
        _mintUSDfrTo(alice, 1_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        vm.stopPrank();
        _postFirstLoss(anchorCurator, 1, 100_000e18);
        uint256 declared = _liveFilmFacility(400_000e18);
        uint256 marked = _liveFilmFacility(400_000e18);
        vm.warp(uint256(bridge.facility(marked).nextPaymentDue) + defaultManager.graceWindow(1) + 1);
        _attestDefault(declared);
        uint256 snapshot = vm.snapshotState();
        defaultManager.markPastDue(marked);
        vm.prank(servicer);
        defaultManager.declareDefault(declared, FILM_REF);
        uint256 markFirst = defaultManager.pendingSeniorImpairment();
        assertTrue(vm.revertToState(snapshot));
        vm.prank(servicer);
        defaultManager.declareDefault(declared, FILM_REF);
        defaultManager.markPastDue(marked);
        assertEq(defaultManager.pendingSeniorImpairment(), markFirst);
        assertEq(markFirst, 550_000e18);
    }
}
