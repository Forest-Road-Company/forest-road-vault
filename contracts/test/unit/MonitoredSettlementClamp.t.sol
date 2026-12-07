// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, Vm} from "forge-std/Test.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";
import {ILMVReleaseHistoryMonitor} from "../../src/interfaces/ILMVReleaseHistoryMonitor.sol";
import {SettlementLiquidityLib} from "../../src/libraries/SettlementLiquidityLib.sol";
import {ReleaseHistoryMonitorLib} from "../../src/libraries/ReleaseHistoryMonitorLib.sol";

/// @notice One proxy-like storage context that runs BOTH the real preliminary monitor library (the writer,
///         as the preliminary reserve does) and the release's monitored initializer (the reader, through its
///         read-only mirror). Nothing is written with vm.store: the layout is proven by the real writer.
contract MonitoredSettlementHarness {
    function monitorInit(uint256 deadline, bytes32 evidence) external {
        ReleaseHistoryMonitorLib.initialize(deadline, evidence);
    }

    function outflow(uint256 assets) external {
        ReleaseHistoryMonitorLib.recordOutflow(assets);
    }

    function rounding(uint256 capital) external {
        ReleaseHistoryMonitorLib.recordRounding(capital);
    }

    function observation() external view returns (ILMVReleaseHistoryMonitor.Observation memory) {
        return abi.decode(ReleaseHistoryMonitorLib.snapshotData(), (ILMVReleaseHistoryMonitor.Observation));
    }

    function open(IReserveManager.MonitoredOpening calldata t, uint256 idle, bytes32 evidence)
        external
        returns (uint256)
    {
        return SettlementLiquidityLib.initializeMonitored(t, idle, evidence);
    }

    function legacyOpen(uint256 opening, uint256 idle, bytes32 evidence) external {
        SettlementLiquidityLib.initializeLegacy(opening, idle, evidence);
    }

    function available(uint256 idle) external view returns (uint256) {
        return SettlementLiquidityLib.available(idle);
    }
}

contract MonitoredSettlementClampTest is Test {
    bytes32 internal constant EVIDENCE = keccak256("vd monitor genesis");
    bytes32 internal constant HISTORY = keccak256("vd history evidence");
    uint256 internal constant DEADLINE = 1_800_489_600;
    bytes32 internal constant MONITOR_SLOT = 0x6469194660fd363c0ee6c152feae78ade9d8b8e62a0f164628c9a3cae3830f00;

    MonitoredSettlementHarness internal host;

    function setUp() public {
        vm.warp(1_763_000_000);
        vm.roll(23_000_000);
        host = new MonitoredSettlementHarness();
        host.monitorInit(DEADLINE, EVIDENCE);
    }

    function _terms(ILMVReleaseHistoryMonitor.Observation memory pin, uint256 q, uint256 s, uint256 cap)
        internal
        pure
        returns (IReserveManager.MonitoredOpening memory t)
    {
        t = IReserveManager.MonitoredOpening({
            monitorEvidence: pin.evidenceHash,
            pinnedCashOutflows: pin.cashOutflows,
            pinnedProtectedRounding: pin.protectedRounding,
            qualified: q,
            selected: s,
            buffer: 50_000e18,
            roundingCreditCap: cap
        });
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// @dev Independent model of the specified clamp: min(selected, qualified - spent, idle - buffer), floors at 0.
    function _model(uint256 s, uint256 q, uint256 spent, uint256 idle, uint256 buffer)
        internal
        pure
        returns (uint256)
    {
        uint256 a = q > spent ? q - spent : 0;
        uint256 b = idle > buffer ? idle - buffer : 0;
        return _min(s, _min(a, b));
    }

    /// The mirror reads exactly what the real monitor library wrote, including the packed slot 1 and both counters.
    function test_VDU1_mirrorReadsTheRealMonitorWriterExactly() public {
        host.outflow(7e18);
        host.rounding(3e11);
        ILMVReleaseHistoryMonitor.Observation memory pin = host.observation();
        assertEq(pin.cashOutflows, 7e18);
        assertEq(pin.protectedRounding, 3e11);
        // Raw layout cross-check against the mirror struct order.
        assertEq(vm.load(address(host), MONITOR_SLOT), EVIDENCE);
        uint256 packed = uint256(vm.load(address(host), bytes32(uint256(MONITOR_SLOT) + 1)));
        assertEq(uint64(packed), pin.initializedBlock);
        assertEq(uint64(packed >> 64), pin.initializedAt);
        assertEq(uint8(packed >> 128), 1);
        assertEq(uint256(vm.load(address(host), bytes32(uint256(MONITOR_SLOT) + 2))), 3e11);
        assertEq(uint256(vm.load(address(host), bytes32(uint256(MONITOR_SLOT) + 3))), 7e18);
        // Post-pin activity through the real writer.
        host.outflow(11e18);
        host.rounding(4e11);
        host.rounding(5e11);
        vm.recordLogs();
        uint256 credit = host.open(_terms(pin, 100e18, 90e18, 1e15), 1_000_000e18, HISTORY);
        assertEq(credit, 9e11, "credit is exactly the post-pin rounding delta");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool clamped;
        bool credited;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IReserveManager.SettlementOpeningClamped.selector) {
                (uint256 s, uint256 q, uint256 spent, uint256 buffered, uint256 opening) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256));
                assertEq(s, 90e18);
                assertEq(q, 100e18);
                assertEq(spent, 11e18, "spent is exactly the post-pin outflow delta");
                assertEq(buffered, 950_000e18);
                assertEq(opening, 89e18);
                clamped = true;
            }
            if (logs[i].topics[0] == IReserveManager.PreReleaseRoundingCredited.selector) {
                assertEq(logs[i].data, abi.encode(uint256(3e11), uint256(12e11), uint256(9e11)));
                credited = true;
            }
        }
        assertTrue(clamped && credited, "both events emitted");
        assertEq(host.available(1_000_000e18), 89e18, "the live quote equals the clamped opening");
    }

    /// Independent-model fuzz of every branch: mismatch, both regressions, cap, and the clamp value.
    function testFuzz_VDU2_clampMatchesIndependentModel(
        uint128 preOut,
        uint128 postOut,
        uint64 preRound,
        uint64 postRound,
        uint128 q,
        uint128 s,
        uint128 idle,
        uint64 cap,
        uint8 tamper
    ) public {
        s = uint128(bound(s, 0, q));
        cap = uint64(bound(cap, 0, 1e15));
        postRound = uint64(bound(postRound, 0, 2e15));
        host.outflow(preOut);
        host.rounding(preRound);
        ILMVReleaseHistoryMonitor.Observation memory pin = host.observation();
        host.outflow(postOut);
        host.rounding(postRound);
        IReserveManager.MonitoredOpening memory t = _terms(pin, q, s, cap);
        tamper = uint8(bound(tamper, 0, 5));
        if (tamper == 1) {
            t.monitorEvidence = keccak256("other monitor");
            vm.expectRevert(IReserveManager.ReserveManager_MonitorMismatch.selector);
            host.open(t, idle, HISTORY);
            return;
        }
        if (tamper == 2) {
            t.pinnedCashOutflows = uint256(preOut) + uint256(postOut) + 1;
            vm.expectRevert(
                abi.encodeWithSelector(
                    IReserveManager.ReserveManager_MonitorRegressed.selector,
                    t.pinnedCashOutflows,
                    uint256(preOut) + uint256(postOut)
                )
            );
            host.open(t, idle, HISTORY);
            return;
        }
        if (tamper == 3) {
            t.pinnedProtectedRounding = uint256(preRound) + uint256(postRound) + 1;
            vm.expectRevert(
                abi.encodeWithSelector(
                    IReserveManager.ReserveManager_MonitorRegressed.selector,
                    t.pinnedProtectedRounding,
                    uint256(preRound) + uint256(postRound)
                )
            );
            host.open(t, idle, HISTORY);
            return;
        }
        if (uint256(postRound) > cap) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    IReserveManager.ReserveManager_RoundingCreditExceeded.selector, uint256(postRound), uint256(cap)
                )
            );
            host.open(t, idle, HISTORY);
            return;
        }
        uint256 expected = _model(s, q, postOut, idle, 50_000e18);
        uint256 credit = host.open(t, idle, HISTORY);
        assertEq(credit, postRound);
        assertEq(host.available(idle), expected, "opening differs from the independent clamp model");
        assertLe(host.available(idle), uint256(q) > postOut ? uint256(q) - postOut : 0, "R3-M01: above unspent q");
        // One-time: neither initializer can run again.
        vm.expectRevert(IReserveManager.ReserveManager_SettlementLiquidityAlreadyInitialized.selector);
        host.open(t, idle, HISTORY);
        vm.expectRevert(IReserveManager.ReserveManager_SettlementLiquidityAlreadyInitialized.selector);
        host.legacyOpen(0, idle, HISTORY);
        // Everything above the opening is one fresh lot, qualifying only after the full 21-day cooldown.
        vm.warp(block.timestamp + 21 days - 1);
        assertEq(host.available(idle), expected);
        vm.warp(block.timestamp + 1);
        assertEq(host.available(idle), idle);
    }

    /// A disabled (never-initialized) monitor namespace refuses even when the caller supplies a zero commitment.
    function test_VDU3_absentMonitorRefusesEvenWithZeroCommitment() public {
        MonitoredSettlementHarness fresh = new MonitoredSettlementHarness();
        IReserveManager.MonitoredOpening memory t;
        t.buffer = 50_000e18;
        t.qualified = 1e18;
        t.selected = 1e18;
        vm.expectRevert(IReserveManager.ReserveManager_MonitorMismatch.selector);
        fresh.open(t, 100e18, HISTORY);
    }

    /// VD-03: terms are checked by the accounting library, independently of the builder/guard.
    function test_VDU4_initializerRefusesAnExcessiveCreditCap() public {
        IReserveManager.MonitoredOpening memory t = _terms(host.observation(), 1e18, 1e18, 1e15 + 1);
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidRoundingCreditCap.selector, 1e15 + 1)
        );
        host.open(t, 100_000e18, HISTORY);
        t.roundingCreditCap = type(uint256).max;
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidRoundingCreditCap.selector, type(uint256).max)
        );
        host.open(t, 100_000e18, HISTORY);
    }

    function test_initializerRefusesEveryNoncanonicalBuffer() public {
        IReserveManager.MonitoredOpening memory t = _terms(host.observation(), 1e18, 1e18, 0);
        uint256[4] memory bad = [uint256(0), 50_000e18 - 1, 50_000e18 + 1, type(uint256).max];
        for (uint256 i; i < bad.length; ++i) {
            t.buffer = bad[i];
            vm.expectRevert(
                abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidOpeningBuffer.selector, bad[i])
            );
            host.open(t, 100_000e18, HISTORY);
        }
    }

    function test_selectionCannotExceedQualificationEvenByOneWei() public {
        IReserveManager.MonitoredOpening memory t = _terms(host.observation(), 0, 1, 0);
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidMonitoredSelection.selector, 1, 0));
        host.open(t, 100_000e18, HISTORY);
        t.qualified = 1e18;
        t.selected = 1e18 + 1;
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidMonitoredSelection.selector, 1e18 + 1, 1e18)
        );
        host.open(t, 100_000e18, HISTORY);
    }

    function test_exactRoundingCapAndExactSelectionExecute() public {
        IReserveManager.MonitoredOpening memory t = _terms(host.observation(), 1e18, 1e18, 1e15);
        host.rounding(1e15);
        assertEq(host.open(t, 50_001e18, HISTORY), 1e15);
        assertEq(host.available(50_001e18), 1e18);
    }

    function test_zeroCapRefusesOneWeiAndZeroSelectionIsPermitted() public {
        IReserveManager.MonitoredOpening memory t = _terms(host.observation(), 0, 0, 0);
        host.rounding(1);
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_RoundingCreditExceeded.selector, 1, 0));
        host.open(t, 100_000e18, HISTORY);
        t.roundingCreditCap = 1;
        assertEq(host.open(t, 100_000e18, HISTORY), 1);
        assertEq(host.available(100_000e18), 0);
    }

    function test_legacyOpeningCannotBypassTheEnabledMonitor() public {
        vm.expectRevert(IReserveManager.ReserveManager_MonitoredOpeningRequired.selector);
        host.legacyOpen(100_000e18, 100_000e18, HISTORY);
        MonitoredSettlementHarness fresh = new MonitoredSettlementHarness();
        fresh.legacyOpen(1e18, 100_000e18, HISTORY);
        assertEq(fresh.available(100_000e18), 1e18);
    }
}
