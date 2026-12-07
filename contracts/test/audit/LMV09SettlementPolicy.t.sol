// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ConservativeExitImpairmentSource} from "../../src/ConservativeExitImpairmentSource.sol";
import {IsUSDfr} from "../../src/interfaces/IsUSDfr.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @notice No test-side eligible-liquidity priming: cash ages through the existing cooldown or arrives as a real protocol receipt.
contract LMV09SettlementPolicyTest is CreditLayerFixture {
    uint256 private loan;
    uint256 private victimRequest;
    uint256 private victimShares;

    function setUp() public override {
        super.setUp();
        ConservativeExitImpairmentSource source =
            new ConservativeExitImpairmentSource(address(defaultManager), address(assessedImpairmentSource));
        vm.prank(admin);
        vault.setImpairmentSource(address(source));
        _mintUSDfrTo(alice, 2_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        victimShares = vault.balanceOf(alice) / 10;
        vault.approve(address(queue), victimShares);
        victimRequest = queue.requestRedeem(victimShares);
        vm.stopPrank();
        loan = _originateFilm(BORROWER_1, STATE_GA, 400_000e18);
        _fundFacility(loan, 400_000e18);
    }

    function _pastDue() private {
        vm.warp(uint256(bridge.facility(loan).nextPaymentDue) + defaultManager.graceWindow(1) + 1);
        defaultManager.markPastDue(loan);
        assertEq(vault.unresolvedPastDueExposure(), 400_000e18);
    }

    function _cashMint(address who, uint256 assets) private {
        usdc.mint(who, assets / 1e12);
        vm.startPrank(who);
        usdc.approve(address(controller), assets / 1e12);
        controller.mint(assets / 1e12);
        vm.stopPrank();
    }

    function _locked() private {
        bytes memory error = abi.encodeWithSelector(IsUSDfr.SUSDfr_UnresolvedPastDue.selector, 400_000e18);
        vm.expectRevert(error);
        queue.closeEpoch(10);
        vm.expectRevert(error);
        vm.prank(address(queue));
        vault.redeem(victimShares, alice, address(queue));
        vm.expectRevert(error);
        vm.prank(address(queue));
        vault.withdraw(1e18, alice, address(queue));
        assertEq(vault.maxRedeem(address(queue)), 0);
        assertEq(vault.maxWithdraw(address(queue)), 0);
        assertEq(queue.head(), victimRequest);
        (, uint256 remaining, uint256 claimable,,) = queue.request(victimRequest);
        assertEq(remaining, victimShares);
        assertEq(claimable, 0);
        assertFalse(queue.isSettling());
    }

    function test_unattestedRiskBlocksBothExitMethodsAndEveryKeeperChunk() public {
        _pastDue();
        _locked();
        // Prices remain readable, including the rate consumed by the immutable Morpho oracle.
        assertGt(vault.previewRedeem(victimShares), 0);
        assertGt(vault.currentExchangeRate(), 0);
        assertGt(vault.redemptionTotalAssets(), 0);
        uint256 beforeBudget = queue.availableLiquidity();
        _cashMint(bob, 6_000_000e18);
        _locked();
        assertEq(queue.availableLiquidity(), beforeBudget, "temporary primary mint enlarged settlement budget");
        assertFalse(queue.hasRole(Roles.SETTLEMENT_KEEPER_ROLE, bob));
        assertFalse(defaultManager.hasRole(Roles.SERVICER_ROLE, bob));
    }

    function test_cureUnlocksQualifiedCashWhileNewPrimaryCashCannotRaiseBudget() public {
        _pastDue();
        _clearPastDue(loan, keccak256("LMV09 verified cure"));
        assertEq(vault.unresolvedPastDueExposure(), 0);
        uint256 qualified = reserves.settlementLiquidity();
        uint256 budget = queue.availableLiquidity();
        assertGt(qualified, 0, "the original primary cash has completed the existing cooldown");
        _cashMint(bob, 6_000_000e18);
        assertEq(reserves.settlementLiquidity(), qualified);
        assertEq(queue.availableLiquidity(), budget);
        _repay(loan, 0, 100_000e18);
        assertEq(reserves.settlementLiquidity(), qualified + 100_000e18);
        queue.closeEpoch(10);
        (, uint256 remaining, uint256 claimable,,) = queue.request(victimRequest);
        assertLt(remaining, victimShares);
        assertGt(claimable, 0);
        vm.prank(alice);
        queue.claim(victimRequest);
    }

    function test_attestedDefaultUnlocksConservativeSettlementWithoutPretendingCure() public {
        _repay(loan, 0, 100_000e18);
        vm.warp(uint256(bridge.facility(loan).nextPaymentDue) + defaultManager.graceWindow(1) + 1);
        defaultManager.markPastDue(loan);
        assertGt(vault.unresolvedPastDueExposure(), 0);
        _attestDefault(loan);
        vm.prank(servicer);
        defaultManager.declareDefault(loan, FILM_REF);
        assertEq(vault.unresolvedPastDueExposure(), 0);
        assertGt(defaultManager.pendingSeniorImpairment(), 0, "legal default must retain conservative loss mark");
        queue.closeEpoch(10);
        (,, uint256 claimable,,) = queue.request(victimRequest);
        assertGt(claimable, 0);
    }

    function testFuzz_primaryCashNeverRaisesAnyBudget(uint64 seed) public {
        _repay(loan, 0, 100_000e18);
        uint256 beforeAllowance = reserves.settlementLiquidity();
        uint256 beforeBudget = queue.availableLiquidity();
        uint256 units = bound(seed, 1, 10_000_000e6);
        _cashMint(bob, units * 1e12);
        assertEq(reserves.settlementLiquidity(), beforeAllowance);
        assertEq(queue.availableLiquidity(), beforeBudget);
        vm.prank(bob);
        controller.redeem(units * 1e12, 0, block.timestamp);
        assertEq(reserves.settlementLiquidity(), beforeAllowance, "primary round trip changed qualified allowance");
        assertEq(queue.availableLiquidity(), beforeBudget);
        assertTrue(controller.backingInvariantHolds());
    }

    function test_existingFilledCashClaimsRemainAvailableDuringNewRisk() public {
        _repay(loan, 0, 400_000e18);
        vm.warp(queue.eligibleToSettleAt(victimRequest) + 1);
        queue.closeEpoch(10);
        (,, uint256 claimable,,) = queue.request(victimRequest);
        assertGt(claimable, 0);
        uint256 second = _originateFilm(BORROWER_2, STATE_GA, 100_000e18);
        _fundFacility(second, 100_000e18);
        vm.warp(uint256(bridge.facility(second).nextPaymentDue) + defaultManager.graceWindow(1) + 1);
        defaultManager.markPastDue(second);
        assertGt(vault.unresolvedPastDueExposure(), 0);
        uint256 before = usdfr.balanceOf(alice);
        vm.prank(alice);
        queue.claim(victimRequest);
        assertEq(usdfr.balanceOf(alice) - before, claimable);
    }

    function test_primaryRoundTripCannotConsumeQualifiedAllowance() public {
        _repay(loan, 0, 100_000e18);
        uint256 idle = reserves.idleReserve();
        assertEq(reserves.settlementLiquidity(), 100_000e18);
        _cashMint(bob, 200_000e18);
        vm.prank(bob);
        controller.redeem(200_000e18, 0, block.timestamp);
        assertEq(reserves.idleReserve(), idle);
        assertEq(reserves.settlementLiquidity(), 100_000e18, "primary round trip consumed qualified allowance");
        assertTrue(controller.backingInvariantHolds());
    }
}
