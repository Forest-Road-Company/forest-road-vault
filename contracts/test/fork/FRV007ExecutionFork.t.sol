// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";

import {CuratorModule} from "../../src/CuratorModule.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {ReserveManager} from "../../src/ReserveManager.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";
import {USDfr} from "../../src/USDfr.sol";
import {Config} from "../../src/libraries/Config.sol";

interface IFRV007Governor {
    function hashProposal(address[] memory, uint256[] memory, bytes[] memory, bytes32)
        external
        pure
        returns (uint256);
    function state(uint256 proposalId) external view returns (uint8);
    function execute(address[] memory, uint256[] memory, bytes[] memory, bytes32) external payable returns (uint256);
}

interface IFRV007Timelock {
    function hashOperationBatch(
        address[] calldata targets,
        uint256[] calldata values,
        bytes[] calldata payloads,
        bytes32 predecessor,
        bytes32 salt
    ) external pure returns (bytes32);
    function getTimestamp(bytes32 id) external view returns (uint256);
    function isOperationReady(bytes32 id) external view returns (bool);
    function isOperationDone(bytes32 id) external view returns (bool);
}

/// @notice Rehearses the exact queued FRV-007 Governor execution from a current mainnet pin.
/// @dev The account and allowance census is generated from every relevant event between deployment
///      and the pin. Execution must write only the two EIP-1967 implementation slots and preserve
///      every observed holder, approval, points checkpoint and accounting view at the same time.
contract FRV007ExecutionForkTest is Test {
    uint256 private constant FORK_BLOCK = 26_081_610;
    bytes32 private constant FORK_PARENT_HASH = 0x1843795c67e32eddb4ba0e1cf415229957b7d15f15f5ca19f2318a9148d1be68;
    uint256 private constant ETA = 1_790_763_647;
    uint256 private constant PROPOSAL_ID = 0x114fdf3ff9bcb5c7403e07d8f7891e363eaca621544c201e068c5d32109a6d1b;
    bytes32 private constant OPERATION_ID = 0xf11bb9c348f401d837e586d7d4ed9236366d641c688f4a483cd1705590672ccf;
    bytes32 private constant DESCRIPTION_HASH = 0xcc6d684484ffa6d72195e5b8c51ca1d34ab5810794236a95bbf7815a738eeecd;
    bytes32 private constant EXECUTE_CALLDATA_HASH = 0x2aa2f04f153d49df20ada21ba50345a5d86790af75b9b69daf6a98505700049a;
    bytes32 private constant CENSUS_SHA256 = 0x921fc8fa73858e3fed8de2400da0460b48d2b890d77378cbc128c62ff12bb112;
    bytes32 private constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    address private constant GOVERNOR = 0x6CBb4Ca6769dD4B57F51d1E62a000110B7fD2D1B;
    address private constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address private constant USD_FR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant POINTS = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;
    address private constant CURATOR = 0x867e888AFC76F8b20C27698D886EA4180B555214;
    address private constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;

    address private constant OLD_USD_FR_IMPLEMENTATION = 0x85bDd5c28BD90b1613037e94f7D3fa62Caaa7661;
    address private constant OLD_SUSD_FR_IMPLEMENTATION = 0xAfd49ba90428cE4B6E70F1cb1142E4A637A43ca3;
    address private constant NEW_USD_FR_IMPLEMENTATION = 0x9EeF9b0b566C82E0802CED653Dc8c0A5dF1eDC26;
    address private constant NEW_SUSD_FR_IMPLEMENTATION = 0x0b78342501d67EC03Af1D8E0A60C900bb227D38b;
    bytes32 private constant NEW_USD_FR_CODEHASH = 0x9ab436fd9e980982fcf26556fe62e55c0d31d2846d5ea5127beb54d70100b0c8;
    bytes32 private constant NEW_SUSD_FR_CODEHASH = 0x9e945065108ae77fa67cf9f5bae03f798f985d7c81895696e2f03355c2e93436;
    address private constant VAULT_ACCRUAL_LIB = 0x27C8B66C3cF8afC43315a9Dd47E1B7b17B883c98;
    address private constant VAULT_FEE_MATH = 0x41ba1271B6bF0F41081E0AD825f7f5259Ad901fb;
    bytes32 private constant VAULT_ACCRUAL_LIB_CODEHASH =
        0xe3dcd06ca70e5416bd37c3e16357691284aa6f7785cb70921372aeed59ce8b2a;
    bytes32 private constant VAULT_FEE_MATH_CODEHASH =
        0x4f629cb97821b65c01c475f7b6c51cdaf19129e21799434d9c550408c7790c4a;

    bytes32 private constant UPGRADED_TOPIC = keccak256("Upgraded(address)");
    bytes32 private constant PROPOSAL_EXECUTED_TOPIC = keccak256("ProposalExecuted(uint256)");
    bytes32 private constant CALL_EXECUTED_TOPIC = keccak256("CallExecuted(bytes32,uint256,address,uint256,bytes)");
    string private constant PROPOSAL_PATH = "../handoff/governance/FRV-007/FRV_007_PROPOSAL.json";
    string private constant CENSUS_PATH = "../handoff/governance/FRV-007/FRV_007_CURRENT_CENSUS.json";

    struct AccountState {
        uint256 usdfrBalance;
        uint256 shares;
        uint256 shareAssets;
        uint256 redeemPreview;
        uint256 points;
        uint256 sharePoints;
        uint256 usdfrPoints;
        uint256 curatorPoints;
        uint256 trackedShares;
        uint256 trackedUsdfr;
        bytes32 curatorState;
    }

    struct GlobalState {
        uint256 usdfrSupply;
        uint256 shareSupply;
        uint256 totalAssets;
        uint256 exchangeRate;
        uint256 backing;
        uint256 trackedShares;
        uint256 trackedUsdfr;
        uint256 trackedCurator;
        uint256 pointsRate;
        uint256 pointsEpochs;
        uint32 usdfrMultiplier;
        uint32 curatorMultiplier;
        address usdfrPoints;
        address susdfrPoints;
        address usdfrCompliance;
        address usdfrAccrualReserve;
        address susdfrAccrualReserve;
    }

    IFRV007Governor private governor = IFRV007Governor(GOVERNOR);
    IFRV007Timelock private timelock = IFRV007Timelock(TIMELOCK);
    USDfr private usdfr = USDfr(USD_FR);
    SUSDfr private susdfr = SUSDfr(SUSD_FR);
    PointsModule private points = PointsModule(POINTS);
    CuratorModule private curator = CuratorModule(CURATOR);
    ReserveManager private reserves = ReserveManager(RESERVES);
    address[] private accounts;
    address[] private allowanceTokens;
    address[] private allowanceOwners;
    address[] private allowanceSpenders;
    bool private forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(block.chainid, 1, "mainnet fork required");
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");

        string memory census = vm.readFile(CENSUS_PATH);
        assertEq(sha256(bytes(census)), CENSUS_SHA256, "current account census bytes changed");
        accounts = abi.decode(vm.parseJson(census, ".accounts"), (address[]));
        allowanceTokens = abi.decode(vm.parseJson(census, ".allowanceTokens"), (address[]));
        allowanceOwners = abi.decode(vm.parseJson(census, ".allowanceOwners"), (address[]));
        allowanceSpenders = abi.decode(vm.parseJson(census, ".allowanceSpenders"), (address[]));
        assertEq(allowanceTokens.length, allowanceOwners.length, "allowance-owner census length");
        assertEq(allowanceTokens.length, allowanceSpenders.length, "allowance-spender census length");
        forkReady = true;
    }

    function test_exactExecutionChangesOnlyImplementationSlotsAndPreservesCurrentState() public onFork {
        _assertPreState();
        _assertCensusCoversSupply();
        vm.warp(ETA);

        AccountState[] memory accountsBefore = _snapshotAccounts();
        uint256[] memory allowancesBefore = _snapshotAllowances();
        GlobalState memory globalBefore = _snapshotGlobal();
        (address[] memory targets, uint256[] memory values, bytes[] memory calldatas) = _payload();

        vm.record();
        vm.recordLogs();
        uint256 gasBefore = gasleft();
        uint256 executed = governor.execute(targets, values, calldatas, DESCRIPTION_HASH);
        uint256 gasUsed = gasBefore - gasleft();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        emit log_named_uint("FRV-007 Governor.execute gas used", gasUsed);

        assertEq(executed, PROPOSAL_ID, "Governor returned another proposal id");
        _assertExecutionEvents(logs);
        _assertOnlyImplementationSlotWritten(USD_FR);
        _assertOnlyImplementationSlotWritten(SUSD_FR);
        _assertPostState();
        _assertAccountsEqual(accountsBefore, _snapshotAccounts());
        assertEq(
            keccak256(abi.encode(_snapshotAllowances())), keccak256(abi.encode(allowancesBefore)), "allowances changed"
        );
        assertEq(
            keccak256(abi.encode(_snapshotGlobal())), keccak256(abi.encode(globalBefore)), "global accounting changed"
        );
        _assertCensusCoversSupply();
    }

    function test_oneHourYieldPointsAndCheckpointsMatchUnchangedImplementation() public onFork {
        _assertPreState();
        _assertCensusCoversSupply();
        vm.warp(ETA);
        uint256 baseline = vm.snapshotState();

        vm.warp(ETA + 1 hours);
        _checkpointAll();
        bytes32 controlAccounts = _accountsHash();
        bytes32 controlGlobal = keccak256(abi.encode(_snapshotGlobal()));
        bytes32 controlAllowances = keccak256(abi.encode(_snapshotAllowances()));

        assertTrue(vm.revertToState(baseline), "could not restore ETA baseline");
        (address[] memory targets, uint256[] memory values, bytes[] memory calldatas) = _payload();
        assertEq(governor.execute(targets, values, calldatas, DESCRIPTION_HASH), PROPOSAL_ID);
        vm.warp(ETA + 1 hours);
        _checkpointAll();

        assertEq(_accountsHash(), controlAccounts, "one-hour holder or points trajectory changed");
        assertEq(keccak256(abi.encode(_snapshotGlobal())), controlGlobal, "one-hour global trajectory changed");
        assertEq(keccak256(abi.encode(_snapshotAllowances())), controlAllowances, "one-hour allowances changed");
        _assertPostState();
    }

    function test_mutatedTargetsCalldataOrderAndDescriptionCannotExecuteQueuedProposal() public onFork {
        _assertPreState();
        (address[] memory targets, uint256[] memory values, bytes[] memory calldatas) = _payload();
        assertEq(governor.hashProposal(targets, values, calldatas, DESCRIPTION_HASH), PROPOSAL_ID, "exact proposal id");
        assertEq(
            keccak256(abi.encodeCall(governor.execute, (targets, values, calldatas, DESCRIPTION_HASH))),
            EXECUTE_CALLDATA_HASH
        );

        address[] memory wrongTargets = _copyAddresses(targets);
        wrongTargets[0] = SUSD_FR;
        _assertMutationUnscheduled(wrongTargets, values, calldatas, DESCRIPTION_HASH);

        bytes[] memory wrongCalldatas = _copyBytes(calldatas);
        wrongCalldatas[0][35] ^= bytes1(uint8(1));
        _assertMutationUnscheduled(targets, values, wrongCalldatas, DESCRIPTION_HASH);

        address[] memory reversedTargets = _copyAddresses(targets);
        bytes[] memory reversedCalldatas = _copyBytes(calldatas);
        (reversedTargets[0], reversedTargets[1]) = (reversedTargets[1], reversedTargets[0]);
        (reversedCalldatas[0], reversedCalldatas[1]) = (reversedCalldatas[1], reversedCalldatas[0]);
        _assertMutationUnscheduled(reversedTargets, values, reversedCalldatas, DESCRIPTION_HASH);

        _assertMutationUnscheduled(targets, values, calldatas, bytes32(uint256(DESCRIPTION_HASH) ^ 1));
    }

    function _assertMutationUnscheduled(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) private {
        uint256 mutated = governor.hashProposal(targets, values, calldatas, descriptionHash);
        assertNotEq(mutated, PROPOSAL_ID, "mutation retained proposal id");
        vm.expectRevert();
        governor.state(mutated);
        vm.warp(ETA);
        vm.expectRevert();
        governor.execute(targets, values, calldatas, descriptionHash);
    }

    function _assertPreState() private view {
        assertEq(governor.state(PROPOSAL_ID), 5, "FRV-007 not queued");
        assertEq(timelock.getTimestamp(OPERATION_ID), ETA, "FRV-007 ETA drift");
        assertFalse(timelock.isOperationDone(OPERATION_ID), "FRV-007 already done");
        assertEq(_implementation(USD_FR), OLD_USD_FR_IMPLEMENTATION, "USDfr pre-implementation");
        assertEq(_implementation(SUSD_FR), OLD_SUSD_FR_IMPLEMENTATION, "sUSDfr pre-implementation");
        assertEq(NEW_USD_FR_IMPLEMENTATION.codehash, NEW_USD_FR_CODEHASH, "USDfr candidate runtime drift");
        assertEq(NEW_SUSD_FR_IMPLEMENTATION.codehash, NEW_SUSD_FR_CODEHASH, "sUSDfr candidate runtime drift");
        assertEq(VAULT_ACCRUAL_LIB.codehash, VAULT_ACCRUAL_LIB_CODEHASH, "VaultAccrualLib runtime drift");
        assertEq(VAULT_FEE_MATH.codehash, VAULT_FEE_MATH_CODEHASH, "VaultFeeMath runtime drift");

        (address[] memory targets, uint256[] memory values, bytes[] memory calldatas) = _payload();
        assertEq(
            governor.hashProposal(targets, values, calldatas, DESCRIPTION_HASH), PROPOSAL_ID, "proposal payload drift"
        );
        bytes32 salt = bytes20(GOVERNOR) ^ DESCRIPTION_HASH;
        assertEq(
            timelock.hashOperationBatch(targets, values, calldatas, bytes32(0), salt),
            OPERATION_ID,
            "operation payload drift"
        );
        assertEq(
            keccak256(abi.encodeCall(governor.execute, (targets, values, calldatas, DESCRIPTION_HASH))),
            EXECUTE_CALLDATA_HASH
        );
    }

    function _assertPostState() private view {
        assertEq(governor.state(PROPOSAL_ID), 7, "FRV-007 not executed");
        assertTrue(timelock.isOperationDone(OPERATION_ID), "FRV-007 Timelock operation not done");
        assertEq(_implementation(USD_FR), NEW_USD_FR_IMPLEMENTATION, "USDfr post-implementation");
        assertEq(_implementation(SUSD_FR), NEW_SUSD_FR_IMPLEMENTATION, "sUSDfr post-implementation");
    }

    function _assertOnlyImplementationSlotWritten(address proxy) private view {
        (, bytes32[] memory writes) = vm.accesses(proxy);
        assertEq(writes.length, 1, "proxy wrote unexpected storage slots");
        assertEq(writes[0], IMPLEMENTATION_SLOT, "proxy wrote outside implementation slot");
    }

    function _assertExecutionEvents(Vm.Log[] memory logs) private pure {
        bool usdfrUpgrade;
        bool susdfrUpgrade;
        bool proposalExecuted;
        uint256 timelockCalls;
        for (uint256 i = 0; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.emitter == USD_FR && entry.topics.length > 1 && entry.topics[0] == UPGRADED_TOPIC) {
                usdfrUpgrade = address(uint160(uint256(entry.topics[1]))) == NEW_USD_FR_IMPLEMENTATION;
            }
            if (entry.emitter == SUSD_FR && entry.topics.length > 1 && entry.topics[0] == UPGRADED_TOPIC) {
                susdfrUpgrade = address(uint160(uint256(entry.topics[1]))) == NEW_SUSD_FR_IMPLEMENTATION;
            }
            if (entry.emitter == GOVERNOR && entry.topics.length == 1 && entry.topics[0] == PROPOSAL_EXECUTED_TOPIC) {
                proposalExecuted = abi.decode(entry.data, (uint256)) == PROPOSAL_ID;
            }
            if (
                entry.emitter == TIMELOCK && entry.topics.length > 1 && entry.topics[0] == CALL_EXECUTED_TOPIC
                    && entry.topics[1] == OPERATION_ID
            ) timelockCalls += 1;
        }
        assertTrue(usdfrUpgrade, "USDfr Upgraded event missing");
        assertTrue(susdfrUpgrade, "sUSDfr Upgraded event missing");
        assertTrue(proposalExecuted, "ProposalExecuted event missing");
        assertEq(timelockCalls, 2, "Timelock CallExecuted event count");
    }

    function _payload()
        private
        view
        returns (address[] memory targets, uint256[] memory values, bytes[] memory calldatas)
    {
        string memory proposal = vm.readFile(PROPOSAL_PATH);
        targets = abi.decode(vm.parseJson(proposal, ".targets"), (address[]));
        values = abi.decode(vm.parseJson(proposal, ".values"), (uint256[]));
        calldatas = abi.decode(vm.parseJson(proposal, ".calldatas"), (bytes[]));
        assertEq(targets.length, 2, "FRV-007 target count");
        assertEq(values.length, 2, "FRV-007 value count");
        assertEq(calldatas.length, 2, "FRV-007 calldata count");
        assertEq(targets[0], USD_FR, "FRV-007 target zero");
        assertEq(targets[1], SUSD_FR, "FRV-007 target one");
        assertEq(values[0], 0, "FRV-007 value zero");
        assertEq(values[1], 0, "FRV-007 value one");
    }

    function _snapshotAccounts() private view returns (AccountState[] memory states) {
        states = new AccountState[](accounts.length);
        for (uint256 i = 0; i < accounts.length; ++i) {
            states[i] = _snapshotAccount(accounts[i]);
        }
    }

    function _snapshotAccount(address account) private view returns (AccountState memory state) {
        state.usdfrBalance = usdfr.balanceOf(account);
        state.shares = susdfr.balanceOf(account);
        state.shareAssets = susdfr.convertToAssets(state.shares);
        state.redeemPreview = susdfr.previewRedeem(state.shares);
        state.points = points.pointsOfWallet(account);
        (state.sharePoints, state.usdfrPoints, state.curatorPoints) = points.pointsBreakdown(account);
        (state.trackedShares, state.trackedUsdfr) = points.trackedBalances(account);
        for (uint256 classId = 1; classId <= Config.NUM_CLASSES; ++classId) {
            state.curatorState = keccak256(
                abi.encode(
                    state.curatorState, curator.postedOf(classId, account), points.curatorTracked(account, classId)
                )
            );
        }
    }

    function _snapshotAllowances() private view returns (uint256[] memory values) {
        values = new uint256[](allowanceTokens.length);
        for (uint256 i = 0; i < values.length; ++i) {
            values[i] = USDfr(allowanceTokens[i]).allowance(allowanceOwners[i], allowanceSpenders[i]);
        }
    }

    function _snapshotGlobal() private view returns (GlobalState memory state) {
        state.usdfrSupply = usdfr.totalSupply();
        state.shareSupply = susdfr.totalSupply();
        state.totalAssets = susdfr.totalAssets();
        state.exchangeRate = susdfr.currentExchangeRate();
        state.backing = reserves.totalBackingValue();
        (state.trackedShares, state.trackedUsdfr, state.trackedCurator) = points.totals();
        state.pointsRate = points.ratePerUnitDay();
        state.pointsEpochs = points.rateEpochCount();
        state.usdfrMultiplier = points.usdfrMultiplierBps();
        state.curatorMultiplier = points.curatorMultiplierBps();
        state.usdfrPoints = usdfr.pointsModule();
        state.susdfrPoints = susdfr.pointsModule();
        state.usdfrCompliance = address(usdfr.complianceModule());
        state.usdfrAccrualReserve = usdfr.accrualReserve();
        state.susdfrAccrualReserve = susdfr.accrualReserve();
    }

    function _assertCensusCoversSupply() private view {
        uint256 usdfrSum;
        uint256 sharesSum;
        for (uint256 i = 0; i < accounts.length; ++i) {
            usdfrSum += usdfr.balanceOf(accounts[i]);
            sharesSum += susdfr.balanceOf(accounts[i]);
        }
        assertEq(usdfrSum, usdfr.totalSupply(), "current census misses a USDfr holder");
        assertEq(sharesSum, susdfr.totalSupply(), "current census misses an sUSDfr holder");
    }

    function _checkpointAll() private {
        for (uint256 i = 0; i < accounts.length; ++i) {
            points.checkpoint(accounts[i]);
        }
    }

    function _accountsHash() private view returns (bytes32 digest) {
        for (uint256 i = 0; i < accounts.length; ++i) {
            digest = keccak256(abi.encode(digest, accounts[i], _snapshotAccount(accounts[i])));
        }
    }

    function _assertAccountsEqual(AccountState[] memory expected, AccountState[] memory actual) private pure {
        assertEq(actual.length, expected.length, "account-state length");
        for (uint256 i = 0; i < expected.length; ++i) {
            assertEq(keccak256(abi.encode(actual[i])), keccak256(abi.encode(expected[i])), "account state changed");
        }
    }

    function _implementation(address proxy) private view returns (address) {
        return address(uint160(uint256(vm.load(proxy, IMPLEMENTATION_SLOT))));
    }

    function _copyAddresses(address[] memory values) private pure returns (address[] memory copy) {
        copy = new address[](values.length);
        for (uint256 i = 0; i < values.length; ++i) {
            copy[i] = values[i];
        }
    }

    function _copyBytes(bytes[] memory values) private pure returns (bytes[] memory copy) {
        copy = new bytes[](values.length);
        for (uint256 i = 0; i < values.length; ++i) {
            copy[i] = values[i];
        }
    }
}
