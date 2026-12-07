// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {DefaultReliefHarness} from "./DefaultRelief.t.sol";

/// @notice Cache equivalence and invalidation, including an aggregate-collision posting sequence.
contract DefaultReliefCacheTest is Test {
    DefaultReliefHarness private book;
    bytes32 private constant KEY =
        bytes32(uint256(0x4b0973138cf75f3ade1481fd963d865f6007f2781863cc6d56e5905b7fa97100) + 5);

    function setUp() public {
        vm.warp(100 days);
        book = new DefaultReliefHarness();
        book.add(1, 1, 100e18, uint64(block.timestamp - 7 days), true);
        book.add(2, 1, 200e18, uint64(block.timestamp), true);
        book.virtualInterest(1, 1, 50e18);
        book.virtualInterest(2, 1, 60e18);
    }

    function _prime() private {
        uint256 before = book.pending();
        book.prime();
        assertTrue(vm.load(address(book), KEY) != bytes32(0), "the cache must actually be populated");
        assertEq(book.pending(), before, "preparation cannot change the price");
    }

    function _sameAsUncached() private {
        uint256 cached = book.pending();
        uint256 snapshot = vm.snapshotState();
        vm.store(address(book), KEY, bytes32(0));
        assertEq(vm.load(address(book), KEY), bytes32(0));
        uint256 uncached = book.pending();
        assertTrue(vm.revertToStateAndDelete(snapshot));
        assertEq(cached, uncached, "cached and fresh relief prices diverged");
    }

    function test_cacheHitAvoidsTheBatchButNewBlockRequiresItAgain() public {
        _prime();
        uint256 expected = book.pending();
        bytes memory selector = abi.encodeWithSelector(bytes4(keccak256("unpostedAccruedLoans(uint256[])")));
        vm.mockCallRevert(address(book), selector, hex"deadbeef");
        assertEq(book.pending(), expected, "same-key view must reuse the measured discount");
        vm.roll(block.number + 1);
        vm.expectRevert(bytes(hex"deadbeef"));
        book.pending();
    }

    function test_timeAndWeightAndNativeCohortEachInvalidateAView() public {
        _prime();
        vm.warp(block.timestamp + 1);
        _sameAsUncached();
        _prime();
        book.setWeight(8_000);
        _sameAsUncached();
        _prime();
        book.virtualInterest(2, 1, 90e18); // positive recognition, no posting callback needed
        _sameAsUncached();
    }

    function test_postingCallbackBreaksAnOtherwiseIdenticalAggregateKey() public {
        _prime();
        bytes32 oldKey = vm.load(address(book), KEY);
        uint256 oldCohort = book.accruedPastDue(1);
        // Earn 50 on loan 2, then post 50 on loan 1. The native cohort returns
        // to exactly its old total, but the recorded relief moment changed.
        book.virtualInterest(2, 1, 110e18);
        book.virtualInterest(1, 1, 0);
        book.change(1, 1, 150e18); // production's onAccrualPosted -> sync callback
        assertEq(book.accruedPastDue(1), oldCohort);
        assertTrue(oldKey != bytes32(0));
        _sameAsUncached(); // the mutation must fail on the financial price, before the metadata assertion
        assertEq(vm.load(address(book), KEY), bytes32(0), "posting must invalidate even when the cohort collides");
        _prime();
        _sameAsUncached();
    }

    function test_markSyncTrackAndLegacyCloseInvalidateTheBookCache() public {
        _prime();
        book.change(1, 1, 110e18);
        _sameAsUncached();
        assertEq(vm.load(address(book), KEY), bytes32(0));
        _prime();
        book.add(3, 2, 100e18, uint64(block.timestamp), false);
        _sameAsUncached();
        assertEq(vm.load(address(book), KEY), bytes32(0));
        _prime();
        book.setDeclared(2, 100e18);
        book.close(3, 2); // no native roster entry: invalidate before the early return
        _sameAsUncached();
        assertEq(vm.load(address(book), KEY), bytes32(0));
        book.add(4, 4, 100e18, uint64(block.timestamp), false);
        book.virtualInterest(4, 4, 50e18);
        _prime();
        book.track(4);
        _sameAsUncached();
        assertEq(vm.load(address(book), KEY), bytes32(0));
        _prime();
        book.virtualInterest(1, 1, 0);
        book.close(1, 1);
        assertEq(vm.load(address(book), KEY), bytes32(0));
        _sameAsUncached();
    }

    function test_curatorCoverageVaultAndDeclaredRiskStayLiveWhileDiscountsAreCached() public {
        _prime();
        book.setPool(1, 100e18);
        _sameAsUncached();
        book.setCoverage(50e18);
        _sameAsUncached();
        book.setDeclared(2, 80e18);
        _sameAsUncached();
        book.setAssets(60e18);
        _sameAsUncached();
        assertTrue(vm.load(address(book), KEY) != bytes32(0), "exercise a populated discount cache throughout");
    }

    function testFuzz_cachedPricesMatchFreshBookAfterChangingLiveCapacities(uint96 pool, uint96 coverage, uint96 assets)
        public
    {
        _prime();
        book.setPool(1, bound(pool, 0, 1_000e18));
        book.setCoverage(bound(coverage, 0, 1_000e18));
        book.setAssets(bound(assets, 0, 1_000e18));
        _sameAsUncached();
    }
}
