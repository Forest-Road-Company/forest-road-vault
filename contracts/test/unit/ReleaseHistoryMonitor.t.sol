// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ILMVReleaseHistoryMonitor} from "../../src/interfaces/ILMVReleaseHistoryMonitor.sol";
import {ReleaseHistoryMonitorLib} from "../../src/libraries/ReleaseHistoryMonitorLib.sol";

contract ReleaseHistoryMonitorHarness {
    function initialize(uint256 deadline, bytes32 evidence) external {
        ReleaseHistoryMonitorLib.initialize(deadline, evidence);
    }

    function rounding(uint256 assets) external {
        ReleaseHistoryMonitorLib.recordRounding(assets);
    }

    function outflow(uint256 assets) external {
        ReleaseHistoryMonitorLib.recordOutflow(assets);
    }

    function observation() external view returns (ILMVReleaseHistoryMonitor.Observation memory) {
        return abi.decode(ReleaseHistoryMonitorLib.snapshotData(), (ILMVReleaseHistoryMonitor.Observation));
    }
}

contract ReleaseHistoryMonitorTest is Test {
    ReleaseHistoryMonitorHarness private h;
    bytes32 private constant EVIDENCE = keccak256("reviewed-preliminary-evidence");
    uint256 private constant DEADLINE = 1_800_489_600;

    event ReleaseHistoryMonitorInitialized(bytes32 indexed evidenceHash, uint64 blockNumber, uint64 timestamp);
    event ReleaseHistoryRoundingRecorded(uint256 amount, uint256 cumulative);
    event ReleaseHistoryOutflowRecorded(uint256 amount, uint256 cumulative);

    function setUp() public {
        vm.warp(1_794_000_000);
        vm.roll(26_398_000);
        h = new ReleaseHistoryMonitorHarness();
    }

    function test_inactiveObservationIsExplicit() public view {
        ILMVReleaseHistoryMonitor.Observation memory s = h.observation();
        assertEq(s.version, keccak256("frv-lmv-release-history-monitor-v1"));
        assertFalse(s.enabled);
        assertEq(s.evidenceHash, bytes32(0));
        assertEq(s.initializedBlock, 0);
        assertEq(s.initializedAt, 0);
        assertEq(s.protectedRounding, 0);
        assertEq(s.cashOutflows, 0);
    }

    function test_inactiveCountersPreserveLegacyOperationWithoutClaimingCoverage() public {
        vm.recordLogs();
        h.rounding(type(uint256).max);
        h.outflow(type(uint256).max);
        assertEq(vm.getRecordedLogs().length, 0);
        assertEq(h.observation().protectedRounding, 0);
        assertEq(h.observation().cashOutflows, 0);
        h.initialize(DEADLINE, EVIDENCE);
        assertEq(h.observation().protectedRounding, 0, "pre-genesis events belong to canonical history");
        assertEq(h.observation().cashOutflows, 0);
    }

    function test_initializationCommitsThePermanentGenesis() public {
        vm.expectEmit(true, false, false, true, address(h));
        emit ReleaseHistoryMonitorInitialized(EVIDENCE, uint64(block.number), uint64(block.timestamp));
        h.initialize(DEADLINE, EVIDENCE);
        ILMVReleaseHistoryMonitor.Observation memory s = h.observation();
        assertTrue(s.enabled);
        assertEq(s.evidenceHash, EVIDENCE);
        assertEq(s.initializedBlock, block.number);
        assertEq(s.initializedAt, block.timestamp);
    }

    function test_genesisCannotBeResetAfterCounterActivity() public {
        h.initialize(DEADLINE, EVIDENCE);
        h.rounding(7);
        h.outflow(13e18);
        vm.expectRevert(ReleaseHistoryMonitorLib.Monitor_AlreadyInitialized.selector);
        h.initialize(DEADLINE, keccak256("replacement"));
        assertEq(h.observation().evidenceHash, EVIDENCE);
        assertEq(h.observation().protectedRounding, 7);
        assertEq(h.observation().cashOutflows, 13e18);
    }

    function test_emptyEvidenceRefusesInitialization() public {
        vm.expectRevert(ReleaseHistoryMonitorLib.Monitor_EmptyEvidence.selector);
        h.initialize(DEADLINE, bytes32(0));
        assertFalse(h.observation().enabled);
    }

    function test_initializationDeadlineIsExclusive() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                ReleaseHistoryMonitorLib.Monitor_InvalidDeadline.selector, block.timestamp, block.timestamp
            )
        );
        h.initialize(block.timestamp, EVIDENCE);
    }

    function test_initializationCannotExceedTheReleaseHorizon() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                ReleaseHistoryMonitorLib.Monitor_InvalidDeadline.selector, DEADLINE + 1, block.timestamp
            )
        );
        h.initialize(DEADLINE + 1, EVIDENCE);
    }

    function test_expiredInitializationRefuses() public {
        vm.warp(DEADLINE + 1);
        vm.expectRevert(
            abi.encodeWithSelector(ReleaseHistoryMonitorLib.Monitor_InvalidDeadline.selector, DEADLINE, block.timestamp)
        );
        h.initialize(DEADLINE, EVIDENCE);
    }

    function test_blockNumberCannotBeTruncated() public {
        vm.roll(uint256(type(uint64).max) + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReleaseHistoryMonitorLib.Monitor_InvalidContext.selector, block.number, block.timestamp
            )
        );
        h.initialize(DEADLINE, EVIDENCE);
    }

    function test_timestampCannotBeTruncated() public {
        vm.warp(uint256(type(uint64).max) + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReleaseHistoryMonitorLib.Monitor_InvalidContext.selector, block.number, block.timestamp
            )
        );
        h.initialize(DEADLINE, EVIDENCE);
    }

    function test_zeroAmountsDoNotInventHistoryEvents() public {
        h.initialize(DEADLINE, EVIDENCE);
        vm.recordLogs();
        h.rounding(0);
        h.outflow(0);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_roundingIsAnExactIndependentCumulativeObservation() public {
        h.initialize(DEADLINE, EVIDENCE);
        h.rounding(5);
        vm.expectEmit(false, false, false, true, address(h));
        emit ReleaseHistoryRoundingRecorded(7, 12);
        h.rounding(7);
        assertEq(h.observation().protectedRounding, 12);
        assertEq(h.observation().cashOutflows, 0);
    }

    function test_outflowAndRoundingObservationsRemainIndependent() public {
        h.initialize(DEADLINE, EVIDENCE);
        h.outflow(1000e18);
        h.rounding(13);
        vm.expectEmit(false, false, false, true, address(h));
        emit ReleaseHistoryOutflowRecorded(500e18, 1500e18);
        h.outflow(500e18);
        assertEq(h.observation().cashOutflows, 1500e18);
        assertEq(h.observation().protectedRounding, 13);
    }

    function testFuzz_countersConserveEveryObservedUnit(uint128 a, uint128 b, uint128 c) public {
        h.initialize(DEADLINE, EVIDENCE);
        h.rounding(a);
        h.outflow(b);
        h.rounding(c);
        h.outflow(a);
        ILMVReleaseHistoryMonitor.Observation memory s = h.observation();
        assertEq(s.protectedRounding, uint256(a) + c);
        assertEq(s.cashOutflows, uint256(b) + a);
        assertEq(s.evidenceHash, EVIDENCE);
    }

    function test_roundingOverflowRefusesWithoutDecreasingTheObservation() public {
        h.initialize(DEADLINE, EVIDENCE);
        h.rounding(type(uint256).max);
        vm.expectRevert(abi.encodeWithSignature("Panic(uint256)", 0x11));
        h.rounding(1);
        assertEq(h.observation().protectedRounding, type(uint256).max);
    }

    function test_outflowOverflowRefusesWithoutDecreasingTheObservation() public {
        h.initialize(DEADLINE, EVIDENCE);
        h.outflow(type(uint256).max);
        vm.expectRevert(abi.encodeWithSignature("Panic(uint256)", 0x11));
        h.outflow(1);
        assertEq(h.observation().cashOutflows, type(uint256).max);
    }
}
