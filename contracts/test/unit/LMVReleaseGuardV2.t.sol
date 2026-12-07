// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {LMVGuardReads, LMVGuardBatchTarget} from "./LMVReleaseGuard.t.sol";
import {LMVReleaseGuardV2} from "../../src/LMVReleaseGuardV2.sol";
import {ILMVReleaseHistoryMonitor} from "../../src/interfaces/ILMVReleaseHistoryMonitor.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";

contract LMVHistoryGuardReads is LMVGuardReads {
    uint256 public idleReserve = 250_000e18;
    uint256 public idleCustodyShortfall;
    ILMVReleaseHistoryMonitor.Observation private monitor;

    constructor() {
        monitor = ILMVReleaseHistoryMonitor.Observation({
            version: keccak256("frv-lmv-release-history-monitor-v1"),
            evidenceHash: keccak256("monitor genesis"),
            initializedBlock: uint64(block.number),
            initializedAt: uint64(block.timestamp),
            enabled: true,
            protectedRounding: 7,
            cashOutflows: 400e18
        });
    }

    function releaseHistoryMonitor() external view returns (ILMVReleaseHistoryMonitor.Observation memory) {
        return monitor;
    }

    function setMonitor(ILMVReleaseHistoryMonitor.Observation memory value) external {
        monitor = value;
    }

    function setIdle(uint256 value) external {
        idleReserve = value;
    }

    function setShortfall(uint256 value) external {
        idleCustodyShortfall = value;
    }
}

contract LMVReleaseGuardV2Test is Test {
    LMVHistoryGuardReads private reads;
    LMVReleaseGuardV2 private guard;
    uint256 private constant DEADLINE = 1_800_489_600;
    uint256 private constant QUALIFIED = 100e18;
    uint256 private constant OPENING = 90e18;

    function setUp() public {
        vm.warp(1_794_441_600);
        vm.roll(26_398_000);
        reads = new LMVHistoryGuardReads();
        reads.setAccrual(true, true, uint64(block.timestamp));
        guard = _guard(reads.releaseHistoryMonitor(), QUALIFIED, OPENING);
    }

    /// @dev Rounding-credit cap zero: the exact policy (pin after the last coupon).
    function _guard(ILMVReleaseHistoryMonitor.Observation memory observation, uint256 qualified, uint256 opening)
        private
        returns (LMVReleaseGuardV2)
    {
        return _capped(observation, qualified, opening, 0);
    }

    function _capped(
        ILMVReleaseHistoryMonitor.Observation memory observation,
        uint256 qualified,
        uint256 opening,
        uint256 cap
    ) private returns (LMVReleaseGuardV2) {
        return new LMVReleaseGuardV2(
            address(reads),
            address(reads),
            address(reads),
            DEADLINE,
            1,
            observation,
            qualified,
            opening,
            cap,
            keccak256("unit history fixture"),
            0
        );
    }

    function _projected(LMVReleaseGuardV2 g) private view returns (uint256 opening) {
        (opening,,) = g.projectedOpening();
    }

    function test_healthyMonitoredStatePassesAndExposesItsExactPin() public view {
        guard.check();
        assertEq(abi.encode(guard.expectedMonitor()), abi.encode(reads.releaseHistoryMonitor()));
        assertEq(guard.qualifiedOpening(), QUALIFIED);
        assertEq(guard.selectedOpening(), OPENING);
        assertEq(guard.expectedHistoryEvidence(), keccak256("unit history fixture"));
        assertEq(guard.expectedHistoricalProtection(), 0, "zero historical protection is a valid reviewed amount");
    }

    function test_constructorRefusesAnUncommittedHistory() public {
        ILMVReleaseHistoryMonitor.Observation memory observation = reads.releaseHistoryMonitor();
        vm.expectRevert(LMVReleaseGuardV2.Guard_MissingHistoryEvidence.selector);
        new LMVReleaseGuardV2(
            address(reads),
            address(reads),
            address(reads),
            DEADLINE,
            1,
            observation,
            QUALIFIED,
            OPENING,
            0,
            bytes32(0),
            0
        );
    }

    function test_constructorRejectsMissingOrFutureMonitorGenesis() public {
        for (uint256 i; i < 7; ++i) {
            ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
            if (i == 0) m.enabled = false;
            else if (i == 1) m.version = bytes32(0);
            else if (i == 2) m.evidenceHash = bytes32(0);
            else if (i == 3) m.initializedBlock = 0;
            else if (i == 4) m.initializedAt = 0;
            else if (i == 5) m.initializedBlock = uint64(block.number + 1);
            else m.initializedAt = uint64(block.timestamp + 1);
            vm.expectRevert(LMVReleaseGuardV2.Guard_InvalidMonitor.selector);
            _guard(m, QUALIFIED, OPENING);
        }
    }

    function test_constructorRejectsOpeningAboveThePinnedQualification() public {
        ILMVReleaseHistoryMonitor.Observation memory observation = reads.releaseHistoryMonitor();
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuardV2.Guard_InvalidOpening.selector, QUALIFIED + 1, QUALIFIED)
        );
        _guard(observation, QUALIFIED, QUALIFIED + 1);
    }

    function test_everyMonitorIdentityChangeRefuses() public {
        ILMVReleaseHistoryMonitor.Observation memory original = reads.releaseHistoryMonitor();
        for (uint256 i; i < 5; ++i) {
            ILMVReleaseHistoryMonitor.Observation memory m =
                abi.decode(abi.encode(original), (ILMVReleaseHistoryMonitor.Observation));
            if (i == 0) m.enabled = false;
            else if (i == 1) m.version = keccak256("lookalike");
            else if (i == 2) m.evidenceHash = keccak256("replacement");
            else if (i == 3) m.initializedBlock++;
            else m.initializedAt++;
            reads.setMonitor(m);
            vm.expectRevert(LMVReleaseGuardV2.Guard_InvalidMonitor.selector);
            guard.check();
        }
    }

    function test_oneWeiOfUnrevisionedJuniorRoundingRefuses() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.protectedRounding++;
        reads.setMonitor(m);
        assertEq(reads.impairmentRevision(), 1, "regression needs unchanged credit revision");
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 8));
        guard.check();
    }

    function test_roundingCounterCannotRegress() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.protectedRounding--;
        reads.setMonitor(m);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 6));
        guard.check();
    }

    function test_outflowCounterCannotRegress() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.cashOutflows--;
        reads.setMonitor(m);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuardV2.Guard_OutflowCounterRegressed.selector, 400e18, 400e18 - 1)
        );
        guard.check();
    }

    function test_outflowsWithinReviewedQualificationHeadroomPass() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.cashOutflows += QUALIFIED - OPENING;
        reads.setMonitor(m);
        guard.check();
    }

    function test_freshCashCannotRestoreSpentQualification() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.cashOutflows += 11e18;
        reads.setMonitor(m);
        reads.setIdle(250_000e18); // The synthetic outflow and equal fresh inflow restored physical idle.
        guard.check(); // An outflow never refuses the release.
        (uint256 opening, uint256 spent, uint256 buffered) = guard.projectedOpening();
        assertEq(spent, 11e18);
        assertEq(buffered, 200_000e18);
        assertEq(opening, 89e18, "opening is the unspent pinned qualification, not the selected cap");
    }

    function test_physicalBufferIsReclampedAtExecution() public {
        reads.setIdle(50_000e18 + OPENING - 1);
        guard.check();
        assertEq(_projected(guard), OPENING - 1);
        reads.setIdle(50_000e18);
        assertEq(_projected(guard), 0);
        reads.setIdle(1);
        guard.check();
        assertEq(_projected(guard), 0);
    }

    function test_roundingWithinTheCreditCapPassesAndAboveItRefuses() public {
        LMVReleaseGuardV2 credit = _capped(reads.releaseHistoryMonitor(), QUALIFIED, OPENING, 1e15);
        assertEq(credit.roundingCreditCap(), 1e15);
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.protectedRounding = 7 + 1e15;
        reads.setMonitor(m);
        credit.check();
        m.protectedRounding = 7 + 1e15 + 1;
        reads.setMonitor(m);
        vm.expectRevert(
            abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 7 + 1e15 + 1)
        );
        credit.check();
        m.protectedRounding = 6;
        reads.setMonitor(m);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 6));
        credit.check();
    }

    function test_constructorRejectsACapAboveTheReviewedMaximum() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_InvalidRoundingCreditCap.selector, 1e15 + 1));
        _capped(m, QUALIFIED, OPENING, 1e15 + 1);
    }

    function test_openingTermsAreExactlyThePinnedImmutables() public {
        LMVReleaseGuardV2 credit = _capped(reads.releaseHistoryMonitor(), QUALIFIED, OPENING, 1e15);
        IReserveManager.MonitoredOpening memory t = credit.openingTerms();
        assertEq(t.monitorEvidence, keccak256("monitor genesis"));
        assertEq(t.pinnedCashOutflows, 400e18);
        assertEq(t.pinnedProtectedRounding, 7);
        assertEq(t.qualified, QUALIFIED);
        assertEq(t.selected, OPENING);
        assertEq(t.buffer, 50_000e18);
        assertEq(t.roundingCreditCap, 1e15);
    }

    function test_observableCustodyShortfallRefuses() public {
        reads.setShortfall(1);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_IdleCustodyShortfall.selector, 1));
        guard.check();
    }

    function test_missingMalformedOrRevertingMonitorReadFailsClosed() public {
        bytes memory selector = abi.encodeCall(ILMVReleaseHistoryMonitor.releaseHistoryMonitor, ());
        vm.mockCall(address(reads), selector, hex"");
        vm.expectRevert();
        guard.check();
        vm.clearMockedCalls();
        vm.mockCall(address(reads), selector, hex"01");
        vm.expectRevert();
        guard.check();
        vm.clearMockedCalls();
        vm.mockCallRevert(address(reads), selector, abi.encodeWithSignature("Error(string)", "unavailable"));
        vm.expectRevert();
        guard.check();
    }

    function test_zeroOpeningRemainsSafeAfterAllQualificationWasSpent() public {
        LMVReleaseGuardV2 zero = _guard(reads.releaseHistoryMonitor(), 0, 0);
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.cashOutflows += 500e18;
        reads.setMonitor(m);
        reads.setIdle(0);
        zero.check();
    }

    function testFuzz_qualificationBoundNeverCreditsFreshIncomingCash(
        uint96 qualifiedRaw,
        uint96 selectedRaw,
        uint128 spent
    ) public {
        uint256 qualified = qualifiedRaw;
        uint256 selected = bound(selectedRaw, 0, qualified);
        LMVReleaseGuardV2 chosen = _guard(reads.releaseHistoryMonitor(), qualified, selected);
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.cashOutflows += spent;
        reads.setMonitor(m);
        reads.setIdle(qualified + 50_000e18);
        uint256 remaining = qualified > spent ? qualified - spent : 0;
        chosen.check();
        uint256 expected = selected < remaining ? selected : remaining;
        assertEq(_projected(chosen), expected);
        assertLe(_projected(chosen), remaining, "never above the unspent pinned qualification");
    }

    function test_atomicCallerCannotAdvanceOnAStaleHistory() public {
        LMVGuardBatchTarget target = new LMVGuardBatchTarget();
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.protectedRounding++;
        reads.setMonitor(m);
        vm.expectRevert(abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 8));
        target.run(guard);
        assertEq(target.calls(), 0);
    }

    function test_noTransactionGasBudgetMakesStaleRoundingPass() public {
        ILMVReleaseHistoryMonitor.Observation memory m = reads.releaseHistoryMonitor();
        m.protectedRounding += 1;
        reads.setMonitor(m);
        uint256[4] memory budgets = [uint256(10_000), 40_000, 100_000, 500_000];
        for (uint256 i; i < budgets.length; ++i) {
            (bool ok, bytes memory ret) =
                address(guard).staticcall{gas: budgets[i]}(abi.encodeCall(LMVReleaseGuardV2.check, ()));
            assertFalse(ok);
            if (i == 3) {
                assertEq(ret, abi.encodeWithSelector(LMVReleaseGuardV2.Guard_RoundingHistoryChanged.selector, 7, 8));
            }
        }
    }
}
