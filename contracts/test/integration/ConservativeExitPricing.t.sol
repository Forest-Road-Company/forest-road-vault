// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ConservativeExitImpairmentSource} from "../../src/ConservativeExitImpairmentSource.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";

contract ConservativeExitPricingTest is CreditLayerFixture {
    ConservativeExitImpairmentSource internal exitSource;

    function setUp() public override {
        super.setUp();
        exitSource = new ConservativeExitImpairmentSource(address(defaultManager), address(assessedImpairmentSource));
        vm.prank(admin);
        vault.setImpairmentSource(address(exitSource));
    }

    function test_recoveryMemoPublicationAndExpiryNeverRepriceTheExit() public {
        _mintUSDfrTo(alice, 21_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 21_000e18);
        uint256 shares = vault.deposit(21_000e18, alice);
        vm.stopPrank();

        _postFirstLoss(anchorCurator, 1, 3_000e18);
        _mintUSDfrTo(bob, 1_500e18);
        vm.prank(bob);
        usdfr.transfer(address(backstopMock), 1_500e18);
        uint256 tokenId = _liveFilmFacility(6_000e18);
        _attestDefault(tokenId);
        vm.prank(servicer);
        defaultManager.declareDefault(tokenId, FILM_REF);

        assertEq(defaultManager.pendingSeniorImpairment(), 1_500e18);
        uint256 conservativeAssets = vault.redemptionTotalAssets();
        uint256 conservativePreview = vault.previewRedeem(shares);
        uint64 expiry = uint64(block.timestamp + 7 days);

        vm.prank(admin);
        assessedImpairmentSource.setAssessment(0, expiry, keccak256("full-recovery-memo"));
        assertEq(assessedImpairmentSource.pendingSeniorImpairment(), 0);
        assertEq(vault.redemptionTotalAssets(), conservativeAssets);
        assertEq(vault.previewRedeem(shares), conservativePreview);

        vm.prank(admin);
        assessedImpairmentSource.setAssessment(500e18, expiry, keccak256("partial-recovery-memo"));
        assertEq(assessedImpairmentSource.pendingSeniorImpairment(), 500e18);
        assertEq(vault.redemptionTotalAssets(), conservativeAssets);
        assertGe(exitSource.performanceFeeImpairment(), exitSource.pendingSeniorImpairment());

        vm.warp(uint256(expiry) + 1);
        assertEq(vault.redemptionTotalAssets(), conservativeAssets);
        assertEq(exitSource.pendingSeniorImpairment(), defaultManager.pendingSeniorImpairment());
    }
}
