// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {LMVReleaseGuard} from "../../src/LMVReleaseGuard.sol";
import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";

contract LMVGuardReads {
    uint256 public pastDueExposure;
    uint256 public impairmentRevision = 1;
    mapping(uint256 => uint256) public pastDuePrincipal;
    mapping(uint256 => uint256) public accruedPastDue;
    IContinuousAccrual.Snapshot private snapshot;
    bool private assessmentActive;
    uint256 private amount;
    uint64 private validUntil;

    function setRevision(uint256 value) external {
        impairmentRevision = value;
    }

    function setExposure(uint256 value) external {
        pastDueExposure = value;
    }

    function setClass(uint256 id, uint256 principal, uint256 accrued) external {
        pastDuePrincipal[id] = principal;
        accruedPastDue[id] = accrued;
    }

    function setAccrual(bool enabled, bool fresh, uint64 through) external {
        snapshot.enabled = enabled;
        snapshot.fresh = fresh;
        snapshot.accruedThrough = through;
    }

    function setAssessment(uint256 value, uint64 until, bool active) external {
        amount = value;
        validUntil = until;
        assessmentActive = active;
    }

    function accrualSnapshot() external view returns (IContinuousAccrual.Snapshot memory) {
        return snapshot;
    }

    function currentAssessment() external view returns (uint256, uint64, bytes32, bool, uint256) {
        return (amount, validUntil, bytes32(0), assessmentActive, 0);
    }
}

contract LMVGuardBatchTarget {
    uint256 public calls;

    function record() external {
        ++calls;
    }

    function run(LMVReleaseGuard guard) external {
        guard.check();
        ++calls;
    }
}

contract LMVReleaseGuardTest is Test {
    LMVGuardReads private reads;
    LMVReleaseGuard private guard;
    uint256 private constant DEADLINE = 1_800_489_600;

    function setUp() public {
        vm.warp(1_794_441_600);
        reads = new LMVGuardReads();
        reads.setAccrual(true, true, uint64(block.timestamp));
        guard = new LMVReleaseGuard(address(reads), address(reads), address(reads), DEADLINE, 1);
    }

    function test_healthyPreUpgradeStatePassesWithoutStateChange() public view {
        guard.check();
        assertEq(address(guard.defaultManager()), address(reads));
        assertEq(address(guard.reserve()), address(reads));
        assertEq(address(guard.assessed()), address(reads));
        assertEq(guard.deadline(), DEADLINE);
        assertEq(guard.expectedImpairmentRevision(), reads.impairmentRevision());
    }

    function test_invalidDependencyIsRejectedAtEachPosition() public {
        address missing = makeAddr("guard missing dependency");
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_InvalidDependency.selector, missing));
        new LMVReleaseGuard(missing, address(reads), address(reads), DEADLINE, 1);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_InvalidDependency.selector, missing));
        new LMVReleaseGuard(address(reads), missing, address(reads), DEADLINE, 1);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_InvalidDependency.selector, missing));
        new LMVReleaseGuard(address(reads), address(reads), missing, DEADLINE, 1);
    }

    function test_expiredAndBeyondHorizonDeadlinesAreRejected() public {
        uint256[4] memory invalid = [uint256(0), block.timestamp, DEADLINE + 1, type(uint256).max];
        for (uint256 i; i < invalid.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_InvalidDeadline.selector, invalid[i]));
            new LMVReleaseGuard(address(reads), address(reads), address(reads), invalid[i], 1);
        }
    }

    function test_shorterDeadlineAndExactBoundaryAreEnforced() public {
        uint256 shortDeadline = block.timestamp + 7 days;
        LMVReleaseGuard shortGuard = new LMVReleaseGuard(
            address(reads), address(reads), address(reads), shortDeadline, reads.impairmentRevision()
        );
        vm.warp(shortDeadline - 1);
        shortGuard.check();
        vm.warp(shortDeadline);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuard.Guard_DeadlinePassed.selector, shortDeadline, shortDeadline)
        );
        shortGuard.check();
    }

    function test_deadlineMinusOnePassesAndDeadlineOrLaterRefuses() public {
        vm.warp(DEADLINE - 1);
        guard.check();
        vm.warp(DEADLINE);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_DeadlinePassed.selector, DEADLINE, DEADLINE));
        guard.check();
        vm.warp(DEADLINE + 90 days);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuard.Guard_DeadlinePassed.selector, block.timestamp, DEADLINE)
        );
        guard.check();
    }

    function testFuzz_recordedPastDueExposureRefuses(uint256 exposure) public {
        exposure = bound(exposure, 1, type(uint256).max);
        reads.setExposure(exposure);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_PastDueExposure.selector, exposure));
        guard.check();
    }

    function testFuzz_everyClassPrincipalAndNativeAccruedMarkRefuses(uint8 id, uint256 value, bool nativeMark) public {
        uint256 classId = bound(id, 1, 5);
        value = bound(value, 1, type(uint256).max);
        uint256 principal = nativeMark ? 0 : value;
        uint256 accrued = nativeMark ? value : 0;
        reads.setClass(classId, principal, accrued);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuard.Guard_ClassPastDue.selector, classId, principal, accrued)
        );
        guard.check();
    }

    function test_activeAssessmentRefusesEvenWithZeroAmountOrExpiredDate() public {
        reads.setAssessment(0, 1, true);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_ActiveAssessment.selector, 0, uint64(1)));
        guard.check();
        reads.setAssessment(42, uint64(block.timestamp + 1 days), true);
        vm.expectRevert(
            abi.encodeWithSelector(
                LMVReleaseGuard.Guard_ActiveAssessment.selector, 42, uint64(block.timestamp + 1 days)
            )
        );
        guard.check();
    }

    function test_disabledAndStaleAccrualRefuseWithExactData() public {
        reads.setAccrual(false, true, 17);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_AccrualStale.selector, uint64(17), false));
        guard.check();
        reads.setAccrual(true, false, 19);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_AccrualStale.selector, uint64(19), true));
        guard.check();
    }

    function test_malformedDependencyReadsFailClosed() public {
        vm.etch(address(reads), hex"00");
        (bool ok,) = address(guard).staticcall(abi.encodeCall(LMVReleaseGuard.check, ()));
        assertFalse(ok, "malformed pre-upgrade reads must never admit execution");
    }

    function test_guardRefusalPreventsEveryLaterBatchEffect() public {
        LMVGuardBatchTarget target = new LMVGuardBatchTarget();
        reads.setExposure(1);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuard.Guard_PastDueExposure.selector, 1));
        target.run(guard);
        assertEq(target.calls(), 0);
        reads.setExposure(0);
        target.run(guard);
        assertEq(target.calls(), 1, "healthy-state positive control must reach the next call");
    }

    function testFuzz_creditEventRevisionRefusesEvenAfterMarksAreResolved(uint256 revision) public {
        revision = bound(revision, 2, type(uint256).max);
        reads.setRevision(revision);
        // A declared and realized loss may leave exposure, class marks and assessment all zero.
        assertEq(reads.pastDueExposure(), 0);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuard.Guard_ImpairmentRevisionChanged.selector, uint256(1), revision)
        );
        guard.check();
    }

    function test_revisionReadRevertFailsClosedWithExactData() public {
        bytes memory query = abi.encodeWithSignature("impairmentRevision()");
        vm.mockCallRevert(address(reads), query, hex"11223344");
        (bool ok, bytes memory data) = address(guard).staticcall(abi.encodeCall(LMVReleaseGuard.check, ()));
        assertFalse(ok);
        bytes memory expected = hex"11223344";
        assertEq(data, expected);
        vm.clearMockedCalls();
        guard.check();
    }

    function test_malformedRevisionReadFailsClosed() public {
        vm.mockCall(address(reads), abi.encodeWithSignature("impairmentRevision()"), hex"");
        (bool ok, bytes memory data) = address(guard).staticcall(abi.encodeCall(LMVReleaseGuard.check, ()));
        assertFalse(ok);
        assertEq(data.length, 0);
        vm.clearMockedCalls();
        guard.check();
    }
}
