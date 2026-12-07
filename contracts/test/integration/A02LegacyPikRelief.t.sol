// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";

contract A02LegacyPikReliefTest is CreditLayerFixture {
    function _pikFacilities() internal pure override returns (bool) {
        return true;
    }

    function _fixturePaymentInterval() internal pure override returns (uint64) {
        return 7 days;
    }

    function test_postedLegacyPikKeepsTheExistingPaymentEpisode() public {
        _mintUSDfrTo(alice, 1_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        vm.stopPrank();
        uint256 id = _liveFilmFacility(400_000e18);
        uint64 due = bridge.facility(id).nextPaymentDue;
        vm.startPrank(admin);
        defaultManager.setGraceWindow(1, 1 days);
        vm.stopPrank();
        vm.prank(guardian);
        waterfall.pause();
        vm.warp(uint256(due) + 2 days + 1);
        defaultManager.markPastDue(id);
        uint256 startedAt = block.timestamp;
        vm.prank(guardian);
        waterfall.unpause();
        vm.warp(uint256(due) + 7 days);
        _attestDefault(id);
        vm.prank(servicer);
        (uint256 processed,) = defaultManager.settleLegacyPikForDefault(id, FILM_REF, 1);
        assertEq(processed, 1);
        uint256 face = reserves.deployedTo(id);
        assertGt(face, 400_000e18);
        assertEq(defaultManager.pastDueContribution(id), face);
        (, uint64 afterStart) = defaultManager.pastDueReliefEpisode(id);
        assertEq(afterStart, startedAt);
        uint256 discount = face * (21 days - (block.timestamp - startedAt)) * 5_000 / (21 days * 10_000);
        assertEq(defaultManager.pendingSeniorImpairment(), face - discount);
    }
}
