// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Vm} from "forge-std/Vm.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {ICuratorModule} from "../../src/interfaces/ICuratorModule.sol";
import {Config} from "../../src/libraries/Config.sol";
import {PointsHook_InsufficientGas} from "../../src/libraries/PointsHookGas.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";

contract CuratorHookBurner {
    fallback() external {
        assembly {
            for {} 1 {} {}
        }
    }
}

contract CuratorHookReturnBomb {
    bool private immutable fail;

    constructor(bool fail_) {
        fail = fail_;
    }

    fallback() external {
        bool revert_ = fail;
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore(p, 1)
            if revert_ { revert(p, 131072) }
            return(p, 131072)
        }
    }
}

contract CuratorHookRecorder {
    ICuratorModule private immutable curator;
    address private immutable token;
    address private immutable receiver;
    uint256 public losses;
    uint256 public stakeCalls;
    uint256 public largestEntryGas;
    mapping(uint256 => uint256) public beforeBalance;
    mapping(uint256 => uint256) public afterBalance;
    mapping(address => uint256) public posted;
    bool public transferAlreadyCompleted = true;

    constructor(ICuratorModule curator_, address token_, address receiver_) {
        curator = curator_;
        token = token_;
        receiver = receiver_;
    }

    function onCuratorLoss(uint256 classId, uint256 before_, uint256 after_) external {
        uint256 entry = gasleft();
        if (entry > largestEntryGas) largestEntryGas = entry;
        ++losses;
        beforeBalance[classId] = before_;
        afterBalance[classId] = after_;
        require(curator.poolBalance(classId) == after_, "callback must see committed pool");
        (bool ok, bytes memory result) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", receiver));
        require(ok && abi.decode(result, (uint256)) != 0, "mandatory transfer must precede observer");
    }

    function onCuratorStakeChange(address holder, uint256, uint256 amount) external {
        ++stakeCalls;
        posted[holder] = amount;
    }
}

contract CuratorHookReentrant {
    ICuratorModule private immutable target;
    bytes4 public refusal;
    bool public entered;

    constructor(ICuratorModule target_) {
        target = target_;
    }

    function onCuratorLoss(uint256, uint256, uint256) external {
        _attempt();
    }

    function onCuratorStakeChange(address, uint256, uint256) external {
        _attempt();
    }

    function _attempt() private {
        (bool ok, bytes memory reason) = address(target).call(abi.encodeCall(target.absorbGlobalLoss, (1)));
        entered = ok;
        refusal = bytes4(reason);
    }
}

contract CuratorHookGasRepairTest is CreditLayerFixture {
    uint256 private constant FILM = Config.CLASS_FILM_TAX_CREDITS;
    bytes32 private constant FAILED = keccak256("CuratorPointsHookFailed(address,bytes4,uint256,address,uint256)");

    function _bind(address module) private {
        vm.prank(admin);
        curator.setPointsModule(module);
    }

    function _fundFive() private {
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            _postFirstLoss(anchorCurator, c, 100e18);
        }
    }

    function _failureCount() private view returns (uint256 count) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(curator) && logs[i].topics[0] == FAILED) ++count;
        }
    }

    function _realPoints() private returns (PointsModule points) {
        points = PointsModule(
            address(
                new ERC1967Proxy(
                    address(new PointsModule()),
                    abi.encodeCall(
                        PointsModule.initialize, (admin, admin, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        vm.startPrank(admin);
        points.setCuratorModule(address(curator));
        curator.setPointsModule(address(points));
        vm.stopPrank();
    }

    function test_measureHealthyCuratorLossColdGas() public {
        PointsModule points = _realPoints();
        vm.cool(address(points));
        vm.prank(address(curator));
        uint256 before = gasleft();
        points.onCuratorLoss(FILM, 100e18, 90e18);
        uint256 used = before - gasleft();
        emit log_named_uint("cold healthy first-loss points callback gas", used);
        assertLt(used, 200_000);
        vm.cool(address(points));
        vm.prank(address(curator));
        before = gasleft();
        points.onCuratorLoss(FILM, 90e18, 0);
        used = before - gasleft();
        emit log_named_uint("cold healthy wiped-loss points callback gas", used);
        assertLt(used, 200_000);
    }

    function test_measureHealthyCuratorStake128ColdEpochGas() public {
        PointsModule points = _realPoints();
        vm.prank(address(curator));
        points.onCuratorStakeChange(anchorCurator, FILM, 100e18);
        for (uint256 i; i < 128; ++i) {
            vm.warp(block.timestamp + 1 days);
            vm.prank(admin);
            points.setRate(1e18 + i + 1);
        }
        vm.cool(address(points));
        vm.prank(address(curator));
        uint256 before = gasleft();
        points.onCuratorStakeChange(anchorCurator, FILM, 101e18);
        uint256 used = before - gasleft();
        emit log_named_uint("cold healthy128epoch curator-stake callback gas", used);
        assertLt(used, 2_500_000);
        assertEq(points.curatorTracked(anchorCurator, FILM), 101e18);
    }

    function test_fivePoolBurningHooksCompleteExactTransferAt12M() public {
        _fundFive();
        _bind(address(new CuratorHookBurner()));
        uint256 before = usdfr.balanceOf(address(defaultManager));
        vm.recordLogs();
        vm.prank(address(defaultManager));
        (uint256 absorbed, uint256 residual) = curator.absorbGlobalLoss{gas: 12_000_000}(50e18);
        assertEq(absorbed, 50e18);
        assertEq(residual, 0);
        assertEq(usdfr.balanceOf(address(defaultManager)) - before, 50e18);
        assertEq(usdfr.balanceOf(address(curator)), 450e18);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(curator.poolBalance(c), 90e18);
        }
        assertEq(_failureCount(), 5, "every failed observer remains visible");
    }

    function test_singleClassBurningHookCannotBlockExactCapitalTransfer() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        _bind(address(new CuratorHookBurner()));
        vm.recordLogs();
        vm.prank(address(defaultManager));
        (uint256 absorbed, uint256 residual) = curator.absorbLoss{gas: 1_000_000}(FILM, 40e18);
        assertEq(absorbed, 40e18);
        assertEq(residual, 0);
        assertEq(curator.poolBalance(FILM), 60e18);
        assertEq(usdfr.balanceOf(address(defaultManager)), 40e18);
        assertEq(_failureCount(), 1);
    }

    function test_burningStakeObserverCannotBlockPostOrWithdrawal() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        _bind(address(new CuratorHookBurner()));
        vm.recordLogs();
        _postFirstLoss(anchorCurator, FILM, 1e18);
        uint256 before = usdfr.balanceOf(anchorCurator);
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss{gas: 4_000_000}(FILM, 1e18);
        assertEq(curator.postedOf(FILM, anchorCurator), 100e18);
        assertEq(usdfr.balanceOf(anchorCurator) - before, 1e18);
        assertEq(_failureCount(), 2);
    }

    function test_lossFailureEventBindsModuleHookClassAndRequestedGas() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        address bad = address(new CuratorHookBurner());
        _bind(bad);
        vm.expectEmit(true, true, true, true, address(curator));
        emit ICuratorModule.CuratorPointsHookFailed(
            bad, bytes4(keccak256("onCuratorLoss(uint256,uint256,uint256)")), FILM, address(0), 200_000
        );
        vm.prank(address(defaultManager));
        curator.absorbLoss(FILM, 1e18);
    }

    function test_legacyCodeDisappearanceEmitsSkippedFailureAfterExactTransfer() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        address bad = address(new CuratorHookBurner());
        _bind(bad);
        // Defensive legacy-state fixture, not an asserted current-chain SELFDESTRUCT route.
        vm.etch(bad, hex"");
        vm.expectEmit(true, true, true, true, address(curator));
        emit ICuratorModule.CuratorPointsHookFailed(
            bad, bytes4(keccak256("onCuratorLoss(uint256,uint256,uint256)")), FILM, address(0), 0
        );
        vm.prank(address(defaultManager));
        curator.absorbLoss(FILM, 1e18);
        assertEq(curator.poolBalance(FILM), 99e18);
        assertEq(usdfr.balanceOf(address(defaultManager)), 1e18);
    }

    function test_minimumSuccessfulFinancialGasCanSkipObserverWithTelemetry() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        _bind(address(new CuratorHookBurner()));
        bool observedSkip;
        for (uint256 budget = 50_000; budget <= 250_000; budget += 2_000) {
            uint256 state = vm.snapshotState();
            vm.recordLogs();
            vm.prank(address(defaultManager));
            (bool ok,) = address(curator).call{gas: budget}(abi.encodeCall(curator.absorbLoss, (FILM, 1e18)));
            Vm.Log[] memory logs = vm.getRecordedLogs();
            if (ok) {
                assertEq(curator.poolBalance(FILM), 99e18);
                assertEq(usdfr.balanceOf(address(defaultManager)), 1e18);
                for (uint256 i; i < logs.length; ++i) {
                    if (logs[i].emitter == address(curator) && logs[i].topics[0] == FAILED) {
                        (, uint256 supplied) = abi.decode(logs[i].data, (address, uint256));
                        if (supplied == 0) observedSkip = true;
                    }
                }
            } else {
                assertEq(curator.poolBalance(FILM), 100e18);
                assertEq(usdfr.balanceOf(address(defaultManager)), 0);
            }
            vm.revertToStateAndDelete(state);
            if (observedSkip) break;
        }
        assertTrue(observedSkip, "skipped optional call must still report its failure");
    }

    function test_hugeRevertDataCannotBlockFivePoolTransferOrAllocateCallerMemory() public {
        _fundFive();
        _bind(address(new CuratorHookReturnBomb(true)));
        vm.recordLogs();
        vm.prank(address(defaultManager));
        (uint256 absorbed, uint256 residual) = curator.absorbGlobalLoss{gas: 2_000_000}(50e18);
        assertEq(absorbed, 50e18);
        assertEq(residual, 0);
        assertEq(usdfr.balanceOf(address(defaultManager)), 50e18);
        assertEq(_failureCount(), 5);
    }

    function test_hugeSuccessDataIsIgnoredWithoutFailureTelemetry() public {
        _fundFive();
        _bind(address(new CuratorHookReturnBomb(false)));
        vm.recordLogs();
        vm.prank(address(defaultManager));
        (uint256 absorbed,) = curator.absorbGlobalLoss{gas: 2_000_000}(50e18);
        assertEq(absorbed, 50e18);
        assertEq(_failureCount(), 0);
    }

    function test_healthyLossCallbacksReceiveExactRatiosAfterTransfer() public {
        _fundFive();
        CuratorHookRecorder recorder = new CuratorHookRecorder(curator, address(usdfr), address(defaultManager));
        _bind(address(recorder));
        vm.recordLogs();
        vm.prank(address(defaultManager));
        curator.absorbGlobalLoss{gas: 2_000_000}(50e18);
        assertEq(recorder.losses(), 5);
        assertEq(_failureCount(), 0);
        assertLe(recorder.largestEntryGas(), 200_000);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(recorder.beforeBalance(c), 100e18);
            assertEq(recorder.afterBalance(c), 90e18);
        }
    }

    function test_realPointsStakePostWithdrawalAndLossAccountingRemainHealthy() public {
        PointsModule points = _realPoints();
        _postFirstLoss(anchorCurator, FILM, 100e18);
        assertEq(points.curatorTracked(anchorCurator, FILM), 100e18);
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss(FILM, 10e18);
        assertEq(points.curatorTracked(anchorCurator, FILM), 90e18);
        vm.warp(block.timestamp + 30 days);
        vm.prank(address(defaultManager));
        curator.absorbGlobalLoss(40e18);
        (,, uint256 frozen) = points.pointsBreakdown(anchorCurator);
        vm.warp(block.timestamp + 30 days);
        (,, uint256 afterWaiting) = points.pointsBreakdown(anchorCurator);
        assertEq(afterWaiting, frozen);
        points.reconcile(anchorCurator);
        assertEq(points.curatorTracked(anchorCurator, FILM), 50e18);
    }

    function test_realPoints128ColdEpochStakeHookCompletesWithinBound() public {
        PointsModule points = _realPoints();
        _postFirstLoss(anchorCurator, FILM, 100e18);
        for (uint256 i; i < 128; ++i) {
            vm.warp(block.timestamp + 1 days);
            vm.prank(admin);
            points.setRate(1e18 + i + 1);
        }
        vm.cool(address(points));
        vm.recordLogs();
        _postFirstLoss(anchorCurator, FILM, 1e18);
        assertEq(points.curatorTracked(anchorCurator, FILM), 101e18);
        assertEq(_failureCount(), 0);
    }

    function test_insufficientFinancialGasRollsBackEveryPoolAndTransfer() public {
        _fundFive();
        _bind(address(new CuratorHookBurner()));
        vm.prank(address(defaultManager));
        (bool ok,) = address(curator).call{gas: 20_000}(abi.encodeCall(curator.absorbGlobalLoss, (50e18)));
        assertFalse(ok);
        assertEq(usdfr.balanceOf(address(defaultManager)), 0);
        assertEq(usdfr.balanceOf(address(curator)), 500e18);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(curator.poolBalance(c), 100e18);
        }
    }

    function test_hardenedObserversDoNotBypassCreditRoleOrZeroLoss() public {
        _fundFive();
        _bind(address(new CuratorHookBurner()));
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, Roles.CREDIT_ROLE)
        );
        vm.prank(alice);
        curator.absorbGlobalLoss(1e18);
        vm.expectRevert(ICuratorModule.Curator_ZeroAmount.selector);
        vm.prank(address(defaultManager));
        curator.absorbGlobalLoss(0);
    }

    function test_privilegedLossObserverCannotReenterTheCompletedFinancialLeg() public {
        _fundFive();
        CuratorHookReentrant bad = new CuratorHookReentrant(curator);
        vm.prank(admin);
        curator.grantRole(Roles.CREDIT_ROLE, address(bad));
        _bind(address(bad));
        vm.prank(address(defaultManager));
        curator.absorbGlobalLoss(50e18);
        assertFalse(bad.entered());
        assertEq(bad.refusal(), bytes4(keccak256("ReentrancyGuardReentrantCall()")));
        assertEq(usdfr.balanceOf(address(defaultManager)), 50e18);
        assertEq(usdfr.balanceOf(address(bad)), 0);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(curator.poolBalance(c), 90e18);
        }
    }

    function test_privilegedStakeObserverCannotStartANestedCascade() public {
        CuratorHookReentrant bad = new CuratorHookReentrant(curator);
        vm.prank(admin);
        curator.grantRole(Roles.CREDIT_ROLE, address(bad));
        _bind(address(bad));
        _postFirstLoss(anchorCurator, FILM, 100e18);
        assertFalse(bad.entered());
        assertEq(bad.refusal(), bytes4(keccak256("ReentrancyGuardReentrantCall()")));
        assertEq(curator.poolBalance(FILM), 100e18);
        assertEq(usdfr.balanceOf(address(curator)), 100e18);
        assertEq(usdfr.balanceOf(address(bad)), 0);
    }

    function test_CORR_DELTA_02_withdrawFirstLossTightGasCannotSkipLivePoints() public {
        PointsModule points = _realPoints();
        vm.prank(admin);
        usdfr.setPointsModule(address(points));

        uint256 stakeAmt = 100_000e18;
        _postFirstLoss(anchorCurator, FILM, stakeAmt);
        assertEq(points.curatorTracked(anchorCurator, FILM), stakeAmt);
        vm.warp(block.timestamp + 1 days);

        bytes memory callData = abi.encodeCall(curator.withdrawFirstLoss, (FILM, stakeAmt));
        uint256 succeededWithSync;
        for (uint256 g = 140_000; g <= 700_000; g += 2_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(anchorCurator);
            (bool ok,) = address(curator).call{gas: g}(callData);
            if (ok) {
                assertEq(points.curatorTracked(anchorCurator, FILM), 0, "withdrawal must never leave stale points");
                ++succeededWithSync;
            } else {
                assertEq(curator.postedOf(FILM, anchorCurator), stakeAmt, "failed withdrawal must roll back stake");
                assertEq(usdfr.balanceOf(anchorCurator), 0, "failed withdrawal must roll back USDfr");
            }
            vm.revertToStateAndDelete(snap);
        }
        assertGt(succeededWithSync, 0, "sufficient gas inside sweep must still complete normally");
    }

    function test_CORR_DELTA_02_underfundedBurningStakeHookRevertsThenSucceedsAboveClassifier() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        _bind(address(new CuratorHookBurner()));

        uint256 beforeBal = usdfr.balanceOf(anchorCurator);
        vm.prank(anchorCurator);
        (bool okLow, bytes memory lowData) =
            address(curator).call{gas: 1_500_000}(abi.encodeCall(curator.withdrawFirstLoss, (FILM, 10e18)));
        assertFalse(okLow, "underfunded empty-data stake hook failure must revert");
        assertEq(bytes4(lowData), PointsHook_InsufficientGas.selector);
        assertEq(curator.postedOf(FILM, anchorCurator), 100e18);
        assertEq(usdfr.balanceOf(anchorCurator), beforeBal);

        vm.recordLogs();
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss{gas: 3_500_000}(FILM, 10e18);
        assertEq(curator.postedOf(FILM, anchorCurator), 90e18);
        assertEq(usdfr.balanceOf(anchorCurator) - beforeBal, 10e18);
        assertEq(_failureCount(), 1);
    }

    function test_CORR_DELTA_02_stakeHookReturnBombAndLegacyCodelessRemainFailOpen() public {
        _postFirstLoss(anchorCurator, FILM, 100e18);
        _bind(address(new CuratorHookReturnBomb(true)));

        vm.recordLogs();
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss{gas: 600_000}(FILM, 10e18);
        assertEq(curator.postedOf(FILM, anchorCurator), 90e18);
        assertEq(_failureCount(), 1, "non-empty return bomb remains fail-open");

        address legacy = address(new CuratorHookBurner());
        _bind(legacy);
        vm.etch(legacy, hex"");
        vm.expectEmit(true, true, true, true, address(curator));
        emit ICuratorModule.CuratorPointsHookFailed(
            legacy, bytes4(keccak256("onCuratorStakeChange(address,uint256,uint256)")), FILM, anchorCurator, 0
        );
        vm.prank(anchorCurator);
        curator.withdrawFirstLoss{gas: 400_000}(FILM, 10e18);
        assertEq(curator.postedOf(FILM, anchorCurator), 80e18);
    }

    function test_CORR_DELTA_05_incompleteMultiHopClaimClosedRoundSkipsIntermediatePointsNotify() public {
        _postFirstLoss(anchorCurator, FILM, 1_000e18);

        // Advance 33 near-wipe closed rounds (> MAX_CLOSED_ROUND_HOPS = 32) leaving a 1-wei carry
        // so hop 1 settles 32 rounds and stays strictly behind pool.round (33).
        for (uint256 r; r < 33; ++r) {
            if (r > 0) {
                address c = address(uint160(0xC0000 + r));
                vm.prank(complianceAdmin);
                compliance.setAllowed(c, true);
                vm.prank(admin);
                curator.setCuratorApproved(FILM, c, true);
                _postFirstLoss(c, FILM, 1e18);
            }
            uint256 bal = curator.poolBalance(FILM);
            vm.prank(address(defaultManager));
            curator.absorbLoss(FILM, bal - 1);
        }
        address cEnd = address(uint160(0xC0000 + 33));
        vm.prank(complianceAdmin);
        compliance.setAllowed(cEnd, true);
        vm.prank(admin);
        curator.setCuratorApproved(FILM, cEnd, true);
        _postFirstLoss(cEnd, FILM, 1e18);
        assertEq(curator.poolRound(FILM), 33);

        CuratorHookRecorder recorder = new CuratorHookRecorder(curator, address(usdfr), address(defaultManager));
        _bind(address(recorder));

        // Hop 1 settles 32 of 33 rounds (incomplete): must NOT notify PointsModule with 0 balance.
        curator.claimClosedRound(FILM, anchorCurator);
        assertEq(recorder.stakeCalls(), 0, "incomplete claimClosedRound hop must not notify points");

        // Hop 2 finishes round 33: notifies PointsModule once with the final settled 1-wei balance.
        curator.claimClosedRound(FILM, anchorCurator);
        assertEq(recorder.stakeCalls(), 1, "completed claimClosedRound must notify points once");
        assertEq(recorder.posted(anchorCurator), 1);
    }
}
