// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

interface IGovernor {
    function queue(address[] memory targets, uint256[] memory values, bytes[] memory calldatas, bytes32 descriptionHash)
        external
        returns (uint256);
    function execute(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) external payable returns (uint256);
    function hashProposal(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) external pure returns (uint256);
    function state(uint256 proposalId) external view returns (uint8);
    function proposalDeadline(uint256 proposalId) external view returns (uint256);
    function proposalEta(uint256 proposalId) external view returns (uint256);
    function proposalNeedsQueuing(uint256 proposalId) external view returns (bool);
    function votingPeriod() external view returns (uint256);
    function votingDelay() external view returns (uint256);
}

interface ITimelock {
    function getMinDelay() external view returns (uint256);
    function hashOperationBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external pure returns (bytes32);
    function isOperationReady(bytes32 id) external view returns (bool);
    function isOperationDone(bytes32 id) external view returns (bool);
}

interface IRegistryLimits {
    function limits() external view returns (uint16 borrowerLimitBps, uint16 stateLimitBps, uint256 floor);
}

interface ICuratorPreArm {
    function custodyPreArmDuration() external view returns (uint64);
    function custodyPreArmGovernancePath() external view returns (uint64);
    function custodyPreArmCoversLiveGovernancePath() external view returns (bool);
}

/// @notice Rehearsal for the queue and execute steps of FRV-001 and FRV-002 against the LIVE
///         proposals, which are both `Succeeded` on chain and were never queued in their
///         first-eligible windows.
///
///         WHAT THIS BINDS. The earlier FRV-002 rehearsal proved the whole propose-vote-queue-execute
///         path on a synthetic proposal. This one is narrower and later: the proposals already exist,
///         so the only remaining question is whether the EXACT calldata bytes an operator will
///         broadcast (i) hash to the live proposal ids, (ii) queue cleanly from an arbitrary sender,
///         (iii) execute only once the timelock delay has elapsed, and (iv) leave the protocol in the
///         state the proposals describe, with the curator custody pre-arm untouched.
///
///         The broadcast bytes are embedded as constants and sent through a raw `.call`, so the test
///         exercises the bytes themselves rather than a re-encoding that could diverge from them.
contract FRVQueueExecuteRehearsal is Test {
    // Live mainnet addresses from `contracts/deployments/1-production-v1.json`.
    address constant GOVERNOR = 0x0A1c2A0deD7541c5C6ffdB0A0E70F151d88422aF;
    address constant TIMELOCK = 0x263289d62352f9326456d1430466337484c806Dc;
    address constant REGISTRY = 0x8C81397c6433fe2d65E5938516c62E644b1e3B03;
    address constant CURATOR = 0x30652De57A40448E22ee62C36F327656eAEE94FE;
    /// @dev The KMS-backed deployer EOA that will send the real transactions. It holds no protocol
    ///      role; queue and execute are permissionless, and this only proves nothing about it is
    ///      special-cased.
    address constant DEPLOYER = 0x89575b4FCfe2cf6833e96dE71765c6Ad15eAc11b;

    /// @dev Pinned AFTER FRV-002's voting deadline (1788671951), so both proposals are Succeeded.
    uint256 constant FORK_BLOCK = 25_916_465;

    uint256 constant FRV001_ID = 0xbb0f7c8ee839c7c9daec2e6cabb24c54e3f1b598f20904f895c6a604e34d7060;
    uint256 constant FRV002_ID = 0x812750f95f8aeb5e3ace0de3771a6263fd0b0ca47e2b92dae07636b7e57dfce5;
    bytes32 constant FRV001_DESC_HASH = 0x46a2b06d23b7a4444b5ec495dc9d57b69e70e7ecca22b93914438cfae4c26215;
    bytes32 constant FRV002_DESC_HASH = 0x2cfdc16603d1066e9074352abd34a7ce55384b7609875176c6db38eebcdbb6d1;

    uint256 constant OLD_FLOOR = 25_000_000e18;
    uint256 constant NEW_FLOOR = 100_000_000e18;
    uint32 constant NEW_VOTING_PERIOD = 2 days;

    // OZ v5 ProposalState.
    uint8 constant SUCCEEDED = 4;
    uint8 constant QUEUED = 5;
    uint8 constant EXECUTED = 7;

    // ── The exact bytes to be broadcast, generated with `cast calldata` and recorded in
    //    docs/remediation/FRV_QUEUE_EXECUTE_2026-09-06.md. ──────────────────────────────────────
    bytes constant FRV001_QUEUE_CALLDATA =
        hex"160cbed7000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000010046a2b06d23b7a4444b5ec495dc9d57b69e70e7ecca22b93914438cfae4c2621500000000000000000000000000000000000000000000000000000000000000010000000000000000000000008c81397c6433fe2d65e5938516c62e644b1e3b030000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002470e89f5b00000000000000000000000000000000000000000052b7d2dcc80cd2e400000000000000000000000000000000000000000000000000000000000000";
    bytes constant FRV001_EXECUTE_CALLDATA =
        hex"2656227d000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000010046a2b06d23b7a4444b5ec495dc9d57b69e70e7ecca22b93914438cfae4c2621500000000000000000000000000000000000000000000000000000000000000010000000000000000000000008c81397c6433fe2d65e5938516c62e644b1e3b030000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002470e89f5b00000000000000000000000000000000000000000052b7d2dcc80cd2e400000000000000000000000000000000000000000000000000000000000000";
    bytes constant FRV002_QUEUE_CALLDATA =
        hex"160cbed7000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001002cfdc16603d1066e9074352abd34a7ce55384b7609875176c6db38eebcdbb6d100000000000000000000000000000000000000000000000000000000000000010000000000000000000000000a1c2a0ded7541c5c6ffdb0a0e70f151d88422af00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000024e540d01d000000000000000000000000000000000000000000000000000000000002a30000000000000000000000000000000000000000000000000000000000";
    bytes constant FRV002_EXECUTE_CALLDATA =
        hex"2656227d000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001002cfdc16603d1066e9074352abd34a7ce55384b7609875176c6db38eebcdbb6d100000000000000000000000000000000000000000000000000000000000000010000000000000000000000000a1c2a0ded7541c5c6ffdb0a0e70f151d88422af00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000024e540d01d000000000000000000000000000000000000000000000000000000000002a30000000000000000000000000000000000000000000000000000000000";

    /// @dev The `contracts` CI job carries no fork RPC secret; skip there rather than fail.
    bool internal forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory forkUrl = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(forkUrl).length == 0) return;
        vm.createSelectFork(forkUrl, FORK_BLOCK);
        forkReady = true;
    }

    // ── proposal args, exactly as proposed ─────────────────────────────────────────────────────

    function _frv001() internal pure returns (address[] memory t, uint256[] memory v, bytes[] memory c) {
        t = new address[](1);
        v = new uint256[](1);
        c = new bytes[](1);
        t[0] = REGISTRY;
        v[0] = 0;
        c[0] = abi.encodeWithSignature("setConcentrationFloor(uint256)", NEW_FLOOR);
    }

    function _frv002() internal pure returns (address[] memory t, uint256[] memory v, bytes[] memory c) {
        t = new address[](1);
        v = new uint256[](1);
        c = new bytes[](1);
        t[0] = GOVERNOR;
        v[0] = 0;
        c[0] = abi.encodeWithSignature("setVotingPeriod(uint32)", NEW_VOTING_PERIOD);
    }

    /// @dev OZ v5 GovernorTimelockControl salt: `bytes20(address(governor)) ^ descriptionHash`.
    function _timelockOperationId(address[] memory t, uint256[] memory v, bytes[] memory c, bytes32 descHash)
        internal
        pure
        returns (bytes32)
    {
        bytes32 salt = bytes20(GOVERNOR) ^ descHash;
        return ITimelock(TIMELOCK).hashOperationBatch(t, v, c, bytes32(0), salt);
    }

    function _send(address from, bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(from);
        (ok, ret) = GOVERNOR.call(data);
    }

    function _floor() internal view returns (uint256 floor) {
        (,, floor) = IRegistryLimits(REGISTRY).limits();
    }

    // ── 1. the live state everything below assumes ─────────────────────────────────────────────

    function test_preconditions_both_live_proposals_are_succeeded_and_unqueued() public onFork {
        assertGt(block.timestamp, IGovernor(GOVERNOR).proposalDeadline(FRV002_ID), "FRV-002 voting still open");
        assertGt(block.timestamp, IGovernor(GOVERNOR).proposalDeadline(FRV001_ID), "FRV-001 voting still open");

        assertEq(IGovernor(GOVERNOR).state(FRV001_ID), SUCCEEDED, "FRV-001 is not Succeeded");
        assertEq(IGovernor(GOVERNOR).state(FRV002_ID), SUCCEEDED, "FRV-002 is not Succeeded");
        assertTrue(IGovernor(GOVERNOR).proposalNeedsQueuing(FRV001_ID), "FRV-001 must need queuing");
        assertTrue(IGovernor(GOVERNOR).proposalNeedsQueuing(FRV002_ID), "FRV-002 must need queuing");
        assertEq(IGovernor(GOVERNOR).proposalEta(FRV001_ID), 0, "FRV-001 already queued");
        assertEq(IGovernor(GOVERNOR).proposalEta(FRV002_ID), 0, "FRV-002 already queued");

        assertEq(_floor(), OLD_FLOOR, "floor is not the launch value");
        assertEq(IGovernor(GOVERNOR).votingPeriod(), 7 days, "voting period is not the launch value");
        assertEq(IGovernor(GOVERNOR).votingDelay(), 1 days, "voting delay is not the launch value");
        assertEq(ITimelock(TIMELOCK).getMinDelay(), 2 days, "timelock min delay is not 2 days");

        assertEq(ICuratorPreArm(CURATOR).custodyPreArmGovernancePath(), 10 days, "path is not 10 days");
        assertEq(ICuratorPreArm(CURATOR).custodyPreArmDuration(), 15 days, "pre-arm is not 15 days");
        assertTrue(ICuratorPreArm(CURATOR).custodyPreArmCoversLiveGovernancePath(), "pre-arm must outlast the path");
    }

    // ── 2. the broadcast bytes are the live proposals, not a re-encoding of them ───────────────

    function test_broadcastCalldata_binds_to_the_live_proposal_ids() public onFork {
        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();
        (address[] memory t2, uint256[] memory v2, bytes[] memory c2) = _frv002();

        // The struct-built args hash to the ids the proposals were voted under.
        assertEq(IGovernor(GOVERNOR).hashProposal(t1, v1, c1, FRV001_DESC_HASH), FRV001_ID, "FRV-001 args mismatch");
        assertEq(IGovernor(GOVERNOR).hashProposal(t2, v2, c2, FRV002_DESC_HASH), FRV002_ID, "FRV-002 args mismatch");

        // And the embedded broadcast bytes are exactly those args under the queue/execute selectors.
        assertEq(
            keccak256(abi.encodeCall(IGovernor.queue, (t1, v1, c1, FRV001_DESC_HASH))),
            keccak256(FRV001_QUEUE_CALLDATA),
            "FRV-001 queue bytes drift"
        );
        assertEq(
            keccak256(abi.encodeCall(IGovernor.execute, (t1, v1, c1, FRV001_DESC_HASH))),
            keccak256(FRV001_EXECUTE_CALLDATA),
            "FRV-001 execute bytes drift"
        );
        assertEq(
            keccak256(abi.encodeCall(IGovernor.queue, (t2, v2, c2, FRV002_DESC_HASH))),
            keccak256(FRV002_QUEUE_CALLDATA),
            "FRV-002 queue bytes drift"
        );
        assertEq(
            keccak256(abi.encodeCall(IGovernor.execute, (t2, v2, c2, FRV002_DESC_HASH))),
            keccak256(FRV002_EXECUTE_CALLDATA),
            "FRV-002 execute bytes drift"
        );
    }

    // ── 3. queue: from the real sender, and the failure shape of an accidental re-send ─────────

    function test_queue_both_from_the_deployer_sets_a_two_day_eta() public onFork {
        uint256 t0 = block.timestamp;

        (bool ok1,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        assertTrue(ok1, "FRV-001 queue reverted");
        assertEq(IGovernor(GOVERNOR).state(FRV001_ID), QUEUED, "FRV-001 not Queued");
        assertEq(IGovernor(GOVERNOR).proposalEta(FRV001_ID), t0 + 2 days, "FRV-001 eta is not queue time + minDelay");

        (bool ok2,) = _send(DEPLOYER, FRV002_QUEUE_CALLDATA);
        assertTrue(ok2, "FRV-002 queue reverted");
        assertEq(IGovernor(GOVERNOR).state(FRV002_ID), QUEUED, "FRV-002 not Queued");
        assertEq(IGovernor(GOVERNOR).proposalEta(FRV002_ID), t0 + 2 days, "FRV-002 eta is not queue time + minDelay");

        // Nothing has changed yet: queueing is a scheduling act, not an execution.
        assertEq(_floor(), OLD_FLOOR, "floor changed at queue time");
        assertEq(IGovernor(GOVERNOR).votingPeriod(), 7 days, "voting period changed at queue time");

        // The timelock sees both operations as pending, not ready.
        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();
        bytes32 op1 = _timelockOperationId(t1, v1, c1, FRV001_DESC_HASH);
        assertFalse(ITimelock(TIMELOCK).isOperationReady(op1), "FRV-001 must not be ready before the delay");
    }

    function test_queue_twice_reverts_with_the_state_error_and_is_harmless() public onFork {
        (bool ok,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        assertTrue(ok, "first queue reverted");
        uint256 eta = IGovernor(GOVERNOR).proposalEta(FRV001_ID);
        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();

        // OZ v5: GovernorUnexpectedProposalState(proposalId, current, expectedBitmap). queue()
        // requires Succeeded (bit 4); the proposal is now Queued (5).
        vm.prank(DEPLOYER);
        vm.expectRevert(
            abi.encodeWithSignature(
                "GovernorUnexpectedProposalState(uint256,uint8,bytes32)",
                FRV001_ID,
                QUEUED,
                bytes32(uint256(1) << SUCCEEDED)
            )
        );
        IGovernor(GOVERNOR).queue(t1, v1, c1, FRV001_DESC_HASH);

        assertEq(IGovernor(GOVERNOR).proposalEta(FRV001_ID), eta, "a failed re-queue must not move the eta");
    }

    // ── 4. execute: refused before the eta, effective after it ─────────────────────────────────

    function test_execute_before_eta_reverts_with_the_timelock_state_error() public onFork {
        (bool ok,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        assertTrue(ok, "queue reverted");

        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();
        bytes32 op1 = _timelockOperationId(t1, v1, c1, FRV001_DESC_HASH);

        // One second short of the eta. TimelockUnexpectedOperationState(id, expected=Ready bit 2).
        vm.warp(IGovernor(GOVERNOR).proposalEta(FRV001_ID) - 1);
        vm.prank(DEPLOYER);
        vm.expectRevert(
            abi.encodeWithSignature("TimelockUnexpectedOperationState(bytes32,bytes32)", op1, bytes32(uint256(1) << 2))
        );
        IGovernor(GOVERNOR).execute(t1, v1, c1, FRV001_DESC_HASH);

        assertEq(_floor(), OLD_FLOOR, "a refused execute must not change the floor");
        assertEq(IGovernor(GOVERNOR).state(FRV001_ID), QUEUED, "still Queued after the refusal");
    }

    function test_rehearsal_queue_then_execute_both_with_the_exact_broadcast_bytes() public onFork {
        uint64 preArmBefore = ICuratorPreArm(CURATOR).custodyPreArmDuration();
        uint64 pathBefore = ICuratorPreArm(CURATOR).custodyPreArmGovernancePath();

        (bool q1,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        (bool q2,) = _send(DEPLOYER, FRV002_QUEUE_CALLDATA);
        assertTrue(q1 && q2, "queue reverted");

        // Exactly at the eta the timelock considers the operation ready (`>=`).
        vm.warp(IGovernor(GOVERNOR).proposalEta(FRV002_ID));

        (bool x1,) = _send(DEPLOYER, FRV001_EXECUTE_CALLDATA);
        assertTrue(x1, "FRV-001 execute reverted");
        assertEq(IGovernor(GOVERNOR).state(FRV001_ID), EXECUTED, "FRV-001 not Executed");

        (bool x2,) = _send(DEPLOYER, FRV002_EXECUTE_CALLDATA);
        assertTrue(x2, "FRV-002 execute reverted");
        assertEq(IGovernor(GOVERNOR).state(FRV002_ID), EXECUTED, "FRV-002 not Executed");

        // FRV-001: only the floor moves; both limit bps are untouched, as the description claims.
        (uint16 borrowerBps, uint16 stateBps, uint256 floor) = IRegistryLimits(REGISTRY).limits();
        assertEq(floor, NEW_FLOOR, "floor did not change");
        assertEq(borrowerBps, 1500, "borrower limit bps changed");
        assertEq(stateBps, 2500, "state limit bps changed");

        // FRV-002: the live period shortens, and the delay is untouched.
        assertEq(IGovernor(GOVERNOR).votingPeriod(), NEW_VOTING_PERIOD, "voting period did not change");
        assertEq(IGovernor(GOVERNOR).votingDelay(), 1 days, "voting delay changed");

        // THE SAFETY PROPERTY, restated on the live proposal: the curator pre-arm is floored on
        // Config's launch path, so the shorter live period must not shorten it.
        assertEq(ICuratorPreArm(CURATOR).custodyPreArmGovernancePath(), pathBefore, "governance path moved");
        assertEq(ICuratorPreArm(CURATOR).custodyPreArmDuration(), preArmBefore, "curator pre-arm shortened");
        assertTrue(ICuratorPreArm(CURATOR).custodyPreArmCoversLiveGovernancePath(), "pre-arm must outlast the path");

        // Both timelock operations are done, so neither can be replayed.
        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();
        (address[] memory t2, uint256[] memory v2, bytes[] memory c2) = _frv002();
        assertTrue(ITimelock(TIMELOCK).isOperationDone(_timelockOperationId(t1, v1, c1, FRV001_DESC_HASH)));
        assertTrue(ITimelock(TIMELOCK).isOperationDone(_timelockOperationId(t2, v2, c2, FRV002_DESC_HASH)));
    }

    /// @dev The two executions are independent: FRV-002 changing `votingPeriod` first must not
    ///      disturb FRV-001, whose vote window was fixed at propose time.
    function test_execute_order_is_irrelevant() public onFork {
        (bool q1,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        (bool q2,) = _send(DEPLOYER, FRV002_QUEUE_CALLDATA);
        assertTrue(q1 && q2, "queue reverted");
        vm.warp(IGovernor(GOVERNOR).proposalEta(FRV001_ID) + 1);

        address stranger = makeAddr("stranger");
        (bool x2,) = _send(stranger, FRV002_EXECUTE_CALLDATA);
        assertTrue(x2, "FRV-002 execute reverted");
        assertEq(IGovernor(GOVERNOR).votingPeriod(), NEW_VOTING_PERIOD, "period did not change");

        (bool x1,) = _send(stranger, FRV001_EXECUTE_CALLDATA);
        assertTrue(x1, "FRV-001 execute reverted after FRV-002");
        assertEq(_floor(), NEW_FLOOR, "floor did not change");
        assertEq(IGovernor(GOVERNOR).state(FRV001_ID), EXECUTED, "FRV-001 not Executed");
        assertEq(IGovernor(GOVERNOR).state(FRV002_ID), EXECUTED, "FRV-002 not Executed");
    }

    /// @dev A re-sent execute after success must fail cleanly rather than re-apply anything.
    function test_execute_twice_reverts_and_leaves_state_alone() public onFork {
        (bool q1,) = _send(DEPLOYER, FRV001_QUEUE_CALLDATA);
        assertTrue(q1, "queue reverted");
        vm.warp(IGovernor(GOVERNOR).proposalEta(FRV001_ID));
        (bool x1,) = _send(DEPLOYER, FRV001_EXECUTE_CALLDATA);
        assertTrue(x1, "execute reverted");
        (address[] memory t1, uint256[] memory v1, bytes[] memory c1) = _frv001();

        // execute() requires Succeeded (4) or Queued (5); the proposal is now Executed (7).
        vm.prank(DEPLOYER);
        vm.expectRevert(
            abi.encodeWithSignature(
                "GovernorUnexpectedProposalState(uint256,uint8,bytes32)",
                FRV001_ID,
                EXECUTED,
                bytes32((uint256(1) << SUCCEEDED) | (uint256(1) << QUEUED))
            )
        );
        IGovernor(GOVERNOR).execute(t1, v1, c1, FRV001_DESC_HASH);
        assertEq(_floor(), NEW_FLOOR, "floor must survive the failed replay");
    }
}
