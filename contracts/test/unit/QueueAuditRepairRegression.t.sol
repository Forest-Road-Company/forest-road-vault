// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {RedemptionQueue} from "../../src/RedemptionQueue.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {QueueQuoteAsset, QueueLinearVault} from "./QueueWithholdingBound.t.sol";

contract RepairQualifiedLiquidity {
    uint256 public settlementLiquidity;

    function setLiquidity(uint256 value) external {
        settlementLiquidity = value;
    }

    function reserveLossExitsLocked() external pure returns (bool) {
        return false;
    }
}

/// @dev Rational pricing independently exercises the actual queue's integer and chunk state
///      machine. Qualified liquidity is a controlled reserve output, not a fresh-deposit bypass.
contract QueueAuditRepairRegressionTest is Test {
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
        asset.mint(address(vault), 100e18);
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

    function test_withholdingNamesTheUnfilledHeadAfterAnEarlierFill() public {
        queue.setMinRedemptionValue(0);
        vault.setRate(2, 3);
        _request(2);
        _request(1_500_000_000_001);
        reserve.setLiquidity(1e12);
        _ready();
        vm.recordLogs();
        queue.closeEpoch(2);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 seen;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(queue)
                    && logs[i].topics[0] == keccak256("SettlementWithheld(uint256,uint256,uint256)")
            ) {
                assertEq(uint256(logs[i].topics[2]), 1, "withholding belongs to the skipped second head");
                assertGt(abi.decode(logs[i].data, (uint256)), 0);
                ++seen;
            }
        }
        assertEq(seen, 1);
        assertEq(_paid(0), 1);
        assertEq(_paid(1), 0);
        (, uint256 remaining,,,) = queue.request(1);
        assertEq(remaining, 1_500_000_000_001);
    }

    function test_positiveAffordableWholeHeadIsNotRejectedForItsNominalZeroFragment() public {
        queue.setMinRedemptionValue(0);
        vault.setRate(2, 3);
        _request(2);
        _request(2);
        reserve.setLiquidity(2);
        _ready();
        queue.closeEpoch(2);
        assertEq(queue.head(), 2);
        assertEq(_paid(0), 1);
        assertEq(_paid(1), 1);
        assertEq(queue.totalQueuedShares(), 0);
        assertEq(asset.balanceOf(address(queue)), 2);
    }

    function test_markedDownWholeHeadCannotUseTheMultiRequestRoundingException() public {
        queue.setMinRedemptionValue(0);
        vault.setRate(2, 3);
        vault.setRealizedRate(25_000e18, 1);
        _request(2);
        _request(2);
        reserve.setLiquidity(2);
        _ready();
        // Both conservative quotes are one wei; the second whole position retains the
        // historical zero-fragment guard despite a positive prior aggregate fill.
        queue.closeEpoch(2);
        (, uint256 remaining, uint256 claimable,,) = queue.request(1);
        assertEq(remaining, 2, "a marked-down zero-fragment head must keep its shares");
        assertEq(claimable, 0);
        assertEq(vault.convertToAssets(remaining), 50_000e18);
        assertEq(_paid(0), 1);
    }

    function _openBelowFloorChunk() private returns (uint256 original, uint256 endsAt) {
        _request(2e18);
        _request(2e18);
        _ready();
        // Admitted at $2; a later conservative rate prices each request at $0.50.
        vault.setRate(1, 4);
        reserve.setLiquidity(2e18);
        original = queue.availableLiquidity();
        endsAt = queue.epochEndsAt();
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(queue.currentEpoch(), 1);
        assertEq(_paid(0), 0.5e18);
        assertEq(queue.settlementBudgetRemaining(), original - _paid(0));
    }

    function test_existingEpochSurvivesAnUnderFloorCashDipAndResumesWithoutResnapshot() public {
        (uint256 original, uint256 endsAt) = _openBelowFloorChunk();
        reserve.setLiquidity(0);
        vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
        queue.closeEpoch(1);
        assertTrue(queue.isSettling());
        assertEq(queue.epochEndsAt(), endsAt);
        assertEq(queue.settlementBudgetRemaining(), original - _paid(0));
        assertEq(queue.claim(0), 0.5e18, "old claims remain payable during a later liquidity wait");
        reserve.setLiquidity(10e18); // cannot expand the original epoch ceiling
        queue.closeEpoch(10);
        assertEq(queue.head(), 2);
        assertFalse(queue.isSettling());
        assertEq(queue.currentEpoch(), 2);
        assertEq(queue.claim(1), 0.5e18);
        assertEq(asset.balanceOf(address(this)), 1e18);
    }

    function test_aSmallRetryMayDrainTheRemainingHeadWithoutBreakingTheFloor() public {
        (uint256 original,) = _openBelowFloorChunk();
        // Below the original ceiling, but enough to clear the $1 floor cumulatively.
        reserve.setLiquidity(0.5e18);
        queue.closeEpoch(1);
        assertFalse(queue.isSettling());
        assertEq(_paid(0) + _paid(1), 1e18);
        assertLe(_paid(0) + _paid(1), original);
    }

    function test_zeroHeadStillCannotBeBurnedAtAnAffordablePositiveBudget() public {
        queue.setMinRedemptionValue(0);
        _request(1);
        _ready();
        vault.setRate(1, 2);
        reserve.setLiquidity(1);
        vm.expectRevert(abi.encodeWithSelector(IRedemptionQueue.Queue_HeadNotRedeemable.selector, 0, 1));
        queue.closeEpoch(1);
        assertEq(queue.totalQueuedShares(), 1);
        assertEq(_paid(0), 0);
    }

    function testFuzz_retriesNeverGrowTheEpochCap(uint64 liquiditySeed, uint8 retries) public {
        (uint256 original, uint256 endsAt) = _openBelowFloorChunk();
        uint256 waitLiquidity = uint256(liquiditySeed) % (0.5e18);
        reserve.setLiquidity(waitLiquidity);
        for (uint256 i; i < uint256(retries) % 5 + 1; ++i) {
            vm.expectRevert(IRedemptionQueue.Queue_NoLiquidity.selector);
            queue.closeEpoch(1);
            assertEq(queue.settlementBudgetRemaining(), original - _paid(0));
            assertEq(queue.epochEndsAt(), endsAt);
            assertEq(_paid(1), 0);
        }
        reserve.setLiquidity(original * 2);
        queue.closeEpoch(10);
        assertEq(_paid(0) + _paid(1), 1e18);
        assertLe(_paid(0) + _paid(1), original);
    }
}
