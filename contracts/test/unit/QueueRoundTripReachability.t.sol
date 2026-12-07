// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {RedemptionQueue} from "../../src/RedemptionQueue.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {QueueQuoteAsset, QueueLinearVault} from "./QueueWithholdingBound.t.sol";
import {RepairQualifiedLiquidity} from "./QueueAuditRepairRegression.t.sol";
import {RedemptionQueueTest} from "./RedemptionQueue.t.sol";
import {MockImpairmentSource} from "../helpers/MockImpairmentSource.sol";

/// @dev Rational-price model of the actual queue. No production economics or privilege change.
contract QueueRoundTripReachabilityTest is Test {
    QueueQuoteAsset private asset;
    QueueLinearVault private vault;
    RepairQualifiedLiquidity private reserve;
    RedemptionQueue private queue;

    function setUp() public {
        asset = new QueueQuoteAsset();
        vault = new QueueLinearVault(asset);
        reserve = new RepairQualifiedLiquidity();
        queue = RedemptionQueue(
            address(
                new ERC1967Proxy(
                    address(new RedemptionQueue()),
                    abi.encodeCall(
                        RedemptionQueue.initialize,
                        (address(this), address(this), address(this), address(vault), address(asset), address(reserve))
                    )
                )
            )
        );
        queue.grantRole(Roles.SETTLEMENT_KEEPER_ROLE, address(this));
        queue.setEpochLiquidityBps(10_000);
        vault.approve(address(queue), type(uint256).max);
        asset.mint(address(vault), 1_000_000e18);
    }

    function _request(uint256 shares) private {
        vault.mint(address(this), shares);
        queue.requestRedeem(shares);
    }

    function _ready() private {
        vm.warp(queue.eligibleToSettleAt(0) + 1);
    }

    function _paid(uint256 id) private view returns (uint256 paid) {
        (,, paid,,) = queue.request(id);
    }

    function _roundTripMiss(uint256 budget) private {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(6, 1);
        _request(20e18);
        _request(500e18);
        reserve.setLiquidity(budget);
        _ready();
    }

    function test_QRR_oneWeiConversionMissCannotCommitAnOpenSettlement() public {
        _roundTripMiss(100e18);
        uint256 endsAt = queue.epochEndsAt();
        uint256 vaultAssets = asset.balanceOf(address(vault));
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 1);
        assertEq(queue.epochEndsAt(), endsAt, "refusal must not burn the heartbeat");
        assertEq(queue.head(), 0);
        assertEq(queue.totalQueuedShares(), 520e18);
        assertEq(_paid(0), 0);
        assertEq(_paid(1), 0);
        assertEq(asset.balanceOf(address(vault)), vaultAssets, "all receipt transfers roll back");
        assertEq(vault.balanceOf(address(queue)), 520e18);
    }

    function test_QRR_refusedFirstChunkCanResnapshotMoreQualifiedLiquidity() public {
        _roundTripMiss(100e18);
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        reserve.setLiquidity(101e18);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(_paid(0), 30e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertGe(_paid(0) + _paid(1), 100e18);
        assertLe(_paid(0) + _paid(1), 101e18);
        uint256 claimable = _paid(0);
        uint256 balanceBefore = asset.balanceOf(address(this));
        assertEq(queue.claim(0), claimable, "already-filled claims remain ordinary claims");
        assertEq(asset.balanceOf(address(this)) - balanceBefore, claimable);
        assertEq(_paid(0), 0, "claim consumes exactly the filled amount");
    }

    function testFuzz_QRR_roundingReachabilityMatchesExactQuote(uint256 firstShares) public {
        firstShares = bound(firstShares, 17e18, 60e18);
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(6, 1);
        _request(firstShares);
        _request(500e18);
        reserve.setLiquidity(100e18);
        _ready();
        uint256 firstQuote = vault.previewRedeem(firstShares);
        uint256 rest = 100e18 - firstQuote;
        bool reachable = vault.previewRedeem(vault.convertToSharesAtRedemption(rest)) == rest;
        if (!reachable) vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertEq(queue.isSettling(), reachable);
        assertEq(queue.head(), reachable ? 1 : 0);
        assertEq(_paid(0), reachable ? firstQuote : 0);
    }

    function test_QRR_exactlyExecutableEconomicFloorStillAllowsChunking() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(2, 1);
        vault.setRealizedRate(6, 1);
        _request(20e18);
        _request(500e18);
        reserve.setLiquidity(100e18);
        _ready();
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(_paid(0), 40e18);
        assertEq(queue.settlementBudgetRemaining(), 60e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(_paid(0) + _paid(1), 100e18);
    }

    function test_QRR_floorDisabledDoesNotIntroduceAnEconomicMinimum() public {
        _roundTripMiss(100e18);
        queue.setMinRedemptionValue(0);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(_paid(0) + _paid(1), 100e18 - 1);
    }

    function test_QRR_affordableWholeHeadAboveRoundedShareCapStillCounts() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 5);
        vault.setRealizedRate(6, 1);
        _request(20e18); // exactly12assets, with realized entry value120
        uint256 remaining = 88e18;
        uint256 fullHead = (remaining * 5 + 2) / 3;
        _request(fullHead);
        reserve.setLiquidity(100e18);
        _ready();
        assertEq(vault.previewRedeem(vault.convertToSharesAtRedemption(remaining)), remaining - 1);
        assertEq(vault.previewRedeem(fullHead), remaining, "Q-01's complete head actually fits");
        queue.closeEpoch(1);
        assertTrue(queue.isSettling(), "a valid whole-head completion must not be refused");
        assertEq(_paid(0), 12e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 2);
        assertEq(_paid(0) + _paid(1), 100e18);
    }

    function test_QRR_floorAlreadyMetDoesNotBlockLaterRounding() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(6, 1);
        _request(100e18);
        _request(500e18);
        reserve.setLiquidity(220e18);
        _ready();
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(_paid(0), 150e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(_paid(0) + _paid(1), 220e18 - 1);
    }

    function _setupMultiHeadQ01Tail(uint256 secondShares, uint256 thirdShares) private {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(10, 1);
        _request(20e18); // 30e18 at 3/2, leaving 70e18 budget and 70e18 remaining floor
        _request(secondShares);
        _request(thirdShares);
        _request(500e18);
        reserve.setLiquidity(100e18);
        _ready();
    }

    function test_QRR_multiHeadQ01TailAdmitsChunkedSettlementAndClosesInContinuation() public {
        uint256 tail = (uint256(70e18) * 2 + 2) / 3 - 10e18;
        _setupMultiHeadQ01Tail(10e18, tail);
        assertEq(vault.previewRedeem(vault.convertToSharesAtRedemption(70e18)), 70e18 - 1);
        assertEq(vault.previewRedeem(10e18 + tail), 70e18);

        queue.closeEpoch(1);
        assertTrue(queue.isSettling(), "executable multi-head Q-01 batch must not be falsely refused");
        assertEq(queue.head(), 1);
        assertEq(_paid(0), 30e18);

        queue.closeEpoch(2);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertEq(queue.head(), 3);
        assertEq(_paid(0) + _paid(1) + _paid(2), 100e18);
    }

    function test_QRR_multiHeadQ01TailAlsoClosesSingleRequestPerChunk() public {
        uint256 tail = (uint256(70e18) * 2 + 2) / 3 - 10e18;
        _setupMultiHeadQ01Tail(10e18, tail);

        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(queue.head(), 2);
        assertEq(_paid(1), 15e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertEq(queue.head(), 3);
        assertEq(_paid(0) + _paid(1) + _paid(2), 100e18);
    }

    function test_QRR_multiHeadLookaheadStillRejectsOversizedOrWithheldLaterTail() public {
        uint256 tail = (uint256(70e18) * 2 + 2) / 3 - 10e18;
        // One share above Q-01 affordability triggers Q-01 withholding rather than whole completion.
        _setupMultiHeadQ01Tail(10e18, tail + 1);
        assertGt(vault.previewRedeem(10e18 + tail + 1), 70e18);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
        assertEq(_paid(0), 0);
    }

    function test_QRR_multiHeadLookaheadRespectsCapAndFailsClosedWithoutLatch() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(1_000, 1);
        _request(20e18); // index 0 -> 30e18
        uint256 small = 0.2e18; // realized 200e18 >= 100e18 floor; 64 * 0.2e18 = 12.8e18 shares
        for (uint256 i; i < 64; ++i) {
            _request(small); // indices 1..64
        }
        uint256 tail = (uint256(70e18) * 2 + 2) / 3 - 64 * small;
        _request(tail); // index 65 sits strictly past the 64-head lookahead cap
        _request(500e18); // index 66
        reserve.setLiquidity(100e18);
        _ready();
        assertEq(vault.previewRedeem(64 * small + tail), 70e18);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling(), "hitting lookahead cap must fail closed without latching");
        assertEq(queue.head(), 0);

        // One larger chunk covering all 66 heads settles the exact 100e18 without a latch.
        queue.closeEpoch(66);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertEq(queue.head(), 66);
    }

    function test_QRR_budgetZeroSharesInKnifeEdgeBandRevertsCleanly() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(60e18, 1);
        vault.setRealizedRate(200e18, 1);
        _request(1); // 60e18 assets, leaving budget = 40e18 == need, convertToSharesAtRedemption(40e18) == 0
        _request(1);
        reserve.setLiquidity(100e18);
        _ready();
        assertEq(vault.convertToSharesAtRedemption(40e18), 0);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
    }

    function test_QRR_unredeemableLaterHeadStopsLookaheadAndRevertsCleanly() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 5);
        vault.setRealizedRate(200e18, 1);
        // At rate 3/5: 20e18 -> 12e18, leaving 88e18 budget == 88e18 floor; 1 share quotes 0.
        // convertToSharesAtRedemption(88e18) = floor(88e18 * 5 / 3) -> previewRedeem == 88e18 - 1.
        _request(20e18);
        _request(1);
        _request(500e18);
        reserve.setLiquidity(100e18);
        _ready();
        assertEq(vault.previewRedeem(1), 0);
        assertEq(vault.previewRedeem(vault.convertToSharesAtRedemption(88e18)), 88e18 - 1);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
    }

    function test_QRR_shortQueueBelowFloorRefusesPartialChunkPreventingMidSettlementLatch() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 2);
        vault.setRealizedRate(10, 1);
        _request(20e18); // 30e18
        _request(10e18); // 15e18; queue ends at 45e18 < 100e18
        reserve.setLiquidity(100e18);
        _ready();

        // Refusing closeEpoch(1) stops a mid-settlement requestRedeem from preventing drain and latching.
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());

        // Draining the short queue in one call closes cleanly below minRedemptionValue.
        queue.closeEpoch(2);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertEq(queue.head(), 2);
        assertEq(_paid(0) + _paid(1), 45e18);
    }

    function testFuzz_QRR_multiHeadReachabilityMatchesContinuationOutcome(uint256 secondShares, uint8 mode) public {
        uint256 exactPair = (uint256(70e18) * 2 + 2) / 3;
        secondShares = bound(secondShares, 10e18, exactPair - 10e18);
        uint256 exactTail = exactPair - secondShares;
        uint256 m = mode % 3;
        uint256 thirdShares = m == 0 ? exactTail : (m == 1 ? exactTail + 1 : 500e18);
        _setupMultiHeadQ01Tail(secondShares, thirdShares);

        if (m == 0) {
            queue.closeEpoch(1);
            assertTrue(queue.isSettling());
            queue.closeEpoch(2);
            assertFalse(queue.isSettling());
            assertEq(queue.currentEpoch(), 2);
            assertEq(_paid(0) + _paid(1) + _paid(2), 100e18);
        } else {
            vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
            queue.closeEpoch(1);
            assertFalse(queue.isSettling());
            assertEq(queue.head(), 0);
        }
    }

    function test_CORR_DELTA_03_coolingNextHeadRefusesLatchInRoundingBand() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(3, 5);
        vault.setRealizedRate(6, 1);

        _request(20e18); // fills 12e18 < 100e18
        uint256 req0Eligible = queue.eligibleToSettleAt(0);
        vm.warp(req0Eligible - 1 days);
        uint256 tailShares = (uint256(88e18) * 5 + 2) / 3;
        _request(20e18);
        _request(tailShares - 20e18);
        _request(500e18);

        vm.warp(req0Eligible + 1);
        assertLt(block.timestamp, queue.eligibleToSettleAt(1));
        reserve.setLiquidity(100e18);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);

        // Once the cooling heads mature, the exact same chunked settlement succeeds cleanly.
        vm.warp(queue.eligibleToSettleAt(3) + 1);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        queue.closeEpoch(2);
        assertFalse(queue.isSettling());
        assertEq(_paid(0) + _paid(1) + _paid(2), 100e18);
    }

    function test_CORR_DELTA_03_coolingNextHeadRefusesLatchUnderLargeBudget() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(1, 1);
        vault.setRealizedRate(4, 1);

        _request(50e18); // 50e18 < 100e18 floor
        uint256 req0Eligible = queue.eligibleToSettleAt(0);
        vm.warp(req0Eligible - 1 hours);
        _request(200e18); // cooling when req0 matures

        vm.warp(req0Eligible + 1);
        assertLt(block.timestamp, queue.eligibleToSettleAt(1));
        reserve.setLiquidity(1_000_000e18);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
    }

    function test_CORR_DELTA_03_maturePlusCoolingPrefixBelowFloorRefusesLatch() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(1, 1);
        vault.setRealizedRate(4, 1);

        _request(30e18);
        _request(30e18); // combined mature prefix is 60e18 < 100e18
        uint256 req1Eligible = queue.eligibleToSettleAt(1);
        vm.warp(req1Eligible - 1 hours);
        _request(500e18); // cooling behind mature prefix

        vm.warp(req1Eligible + 1);
        assertLt(block.timestamp, queue.eligibleToSettleAt(2));
        reserve.setLiquidity(1_000_000e18);

        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
    }

    function test_CORR_DELTA_04_zeroValueIntermediateHeadStopsLookaheadAndKillsMutantM3() public {
        queue.setMinRedemptionValue(100e18);
        vault.setRate(1, 2); // 1 share previews to 0 conservative assets
        vault.setRealizedRate(200e18, 1);

        _request(100e18); // 50e18 < 100e18 floor
        _request(1); // previewRedeem(1) == 0 -> _selectPricingBatch halts with stopReason 3
        _request(500e18); // 250e18 behind the zero-value blocker

        reserve.setLiquidity(1_000e18);
        _ready();
        assertEq(vault.previewRedeem(1), 0, "precondition: middle head previews to 0");

        // Must refuse closeEpoch(1) rather than looking past the zero-value head to request 2.
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.head(), 0);
    }
}

/// @dev Actual vault/reserve implementations; controlled impairment source and100floor/10%cap.
///      This preserves the earlier reproduction's explicit production-reachability qualification.
contract QueueActualVaultRoundTripReachabilityTest is RedemptionQueueTest {
    function test_QRR_realVaultRefusesLatchAtomicallyThenAcceptsLargerQualifiedBudget() public {
        uint256 first = _stake(alice, 100e18);
        uint256 second = _stake(bob, 900e18);
        MockImpairmentSource mark = new MockImpairmentSource();
        vm.startPrank(admin);
        vault.setImpairmentSource(address(mark));
        queue.setMinRedemptionValue(100e18);
        queue.setEpochLiquidityBps(1000);
        vm.stopPrank();
        _request(alice, first);
        _request(bob, second);
        mark.setImpairment(700e18);
        _endEpoch();
        assertEq(queue.availableLiquidity(), 100e18);
        uint256 endsAt = queue.epochEndsAt();
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 1);
        assertEq(queue.epochEndsAt(), endsAt);
        assertEq(queue.head(), 0);
        assertEq(queue.totalQueuedShares(), first + second);
        (,, uint256 paid,,) = queue.request(0);
        assertEq(paid, 0);
        assertEq(vault.balanceOf(address(queue)), first + second);

        vm.prank(complianceAdmin);
        compliance.setAllowed(carol, true);
        _mintUSDfrTo(carol, 1000e18);
        vm.warp(block.timestamp + queue.redeemCooldown());
        assertEq(queue.availableLiquidity(), 200e18);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        (,, uint256 firstPaid,,) = queue.request(0);
        (,, uint256 secondPaid,,) = queue.request(1);
        assertGe(firstPaid + secondPaid, 100e18);
        assertLe(firstPaid + secondPaid, 200e18);
    }
}
