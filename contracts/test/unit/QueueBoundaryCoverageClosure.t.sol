// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";

/// @notice Real queue, vault, USDfr, controller and reserve custody for the uncovered boundaries.
contract QueueBoundaryCoverageClosureTest is CreditLayerFixture {
    // QueueStorage packs reserves (20 bytes), epochDuration (8) and epochLiquidityBps (2)
    // TOGETHER at slot 2. Thus currentEpoch is 3; epochEndsAt/settling 4; budget 5;
    // distributed 6; head 7; queued 8; requests 9; cooldown 10; minimum 11;
    // captured minimum 12; and the standalone pricing-session scalar is 13.
    bytes32 private constant QUEUE_NAMESPACE = 0x6ab51628c59659b156fe1c17eb798f5494ec81abdf0900bd9a414fdd72270800;
    bytes32 private constant PRICING_COUNTER_SLOT = bytes32(uint256(QUEUE_NAMESPACE) + 13);

    function _queueHeaderBeforePricingCounter() private view returns (bytes32) {
        bytes32[13] memory slots;
        for (uint256 i; i < slots.length; ++i) {
            slots[i] = vm.load(address(queue), bytes32(uint256(QUEUE_NAMESPACE) + i));
        }
        return keccak256(abi.encode(slots));
    }

    function _request() private returns (uint256 shares) {
        _mintUSDfrTo(alice, 1000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1000e18);
        shares = vault.deposit(1000e18, alice);
        vault.approve(address(queue), shares);
        assertEq(queue.requestRedeem(shares), 0);
        vm.stopPrank();
    }

    function _financialState() private view returns (bytes32) {
        (, uint256 remaining, uint256 claimable,,) = queue.request(0);
        bytes32 custody = keccak256(
            abi.encode(
                vault.totalSupply(),
                vault.totalAssets(),
                vault.balanceOf(address(queue)),
                usdfr.balanceOf(address(queue)),
                reserves.idleReserve()
            )
        );
        return keccak256(
            abi.encode(
                custody,
                remaining,
                claimable,
                queue.totalQueuedShares(),
                queue.head(),
                queue.currentEpoch(),
                queue.settlementBudgetRemaining(),
                queue.isSettling()
            )
        );
    }

    function test_coolingTailBelowTheCapturedFloorRefusesInsideAnOpenSettlement() public {
        _mintUSDfrTo(alice, 1000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1000e18);
        uint256 allShares = vault.deposit(1000e18, alice);
        uint256 firstShares = vault.convertToShares(50e18);
        vault.approve(address(queue), allShares);
        assertEq(queue.requestRedeem(firstShares), 0);
        vm.stopPrank();
        uint256 firstEligible = queue.eligibleToSettleAt(0);

        vm.warp(block.timestamp + 20 days);
        vm.prank(alice);
        assertEq(queue.requestRedeem(allShares - firstShares), 1);
        uint256 tailEligible = queue.eligibleToSettleAt(1);
        // Both requests were valid under the original entry floor. Governance may legitimately
        // raise the floor BEFORE a settlement opens. Under CORR-DELTA-03, a chunk that distributes
        // less than the new floor must refuse to latch an open settlement while the next head is
        // already in cooldown.
        vm.startPrank(admin);
        queue.setMinRedemptionValue(100e18);
        queue.setEpochLiquidityBps(10_000);
        vm.stopPrank();
        vm.warp(firstEligible + 1);
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());

        // Once both requests are mature, the first chunk may legally open the settlement; if
        // governance then extends redeemCooldown before chunk 2, the continuation skips the
        // opening-time cooldown check, hits stopReason==2, and keeps the prior chunk intact.
        vm.warp(tailEligible + 1);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(queue.head(), 1);
        (, uint256 firstRemaining, uint256 firstClaimable,,) = queue.request(0);
        assertEq(firstRemaining, 0);
        assertGt(firstClaimable, 0);
        assertLt(firstClaimable, 100e18);
        assertEq(queue.pricingSessionCount(), 1);

        uint64 extendedCooldown = uint64(queue.redeemCooldown() + 7 days);
        vm.prank(admin);
        queue.setRedeemCooldown(extendedCooldown);
        uint256 extendedTailEligible = queue.eligibleToSettleAt(1);
        assertLt(block.timestamp, extendedTailEligible);

        bytes32 beforeState = _financialState();
        vm.expectRevert(abi.encodeWithSelector(IRedemptionQueue.Queue_AllInCooldown.selector, extendedTailEligible));
        queue.closeEpoch(1);
        assertEq(_financialState(), beforeState);
        assertEq(queue.pricingSessionCount(), 1);
        assertTrue(queue.isSettling());
    }

    /// @dev Constructed uint256 counter-boundary test: only the scalar counter is replaced.
    ///      No debt, balance, request, quote, epoch or authorization state is fabricated. This
    ///      abstracts the impractical max-uint-length history; it is not a live reachability claim.
    function test_constructedPricingCounterExhaustionRefusesAndRollsBackTheRealRedemption() public {
        _request();
        vm.warp(queue.eligibleToSettleAt(0) + 1);
        bytes32 beforeCounterChange = _financialState();
        bytes32 beforeHeader = _queueHeaderBeforePricingCounter();
        // Check the packing derivation against the real fixture, rather than assuming each
        // address is padded through the rest of its slot before the following scalar.
        uint256 packedReserveAndEpoch = uint256(vm.load(address(queue), bytes32(uint256(QUEUE_NAMESPACE) + 2)));
        (uint64 duration, uint16 liquidityBps) = queue.epochParams();
        assertEq(address(uint160(packedReserveAndEpoch)), address(reserves));
        assertEq(uint64(packedReserveAndEpoch >> 160), duration);
        assertEq(uint16(packedReserveAndEpoch >> 224), liquidityBps);
        assertEq(uint256(vm.load(address(queue), bytes32(uint256(QUEUE_NAMESPACE) + 3))), queue.currentEpoch());
        assertEq(queue.pricingSessionCount(), 0);
        vm.store(address(queue), PRICING_COUNTER_SLOT, bytes32(type(uint256).max));
        assertEq(vm.load(address(queue), PRICING_COUNTER_SLOT), bytes32(type(uint256).max));
        assertEq(queue.pricingSessionCount(), type(uint256).max, "only the documented counter must change");
        assertEq(_queueHeaderBeforePricingCounter(), beforeHeader);
        assertEq(_financialState(), beforeCounterChange);
        vm.expectRevert(IRedemptionQueue.Queue_PricingSessionExhausted.selector);
        queue.closeEpoch(1);
        assertEq(_queueHeaderBeforePricingCounter(), beforeHeader);
        assertEq(_financialState(), beforeCounterChange);
        assertEq(queue.pricingSessionCount(), type(uint256).max);
    }
}
