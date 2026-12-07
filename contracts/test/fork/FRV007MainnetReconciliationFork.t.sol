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

interface IFRV007ExecutedGovernor {
    function state(uint256 proposalId) external view returns (uint8);
}

interface IFRV007ExecutedTimelock {
    function isOperationDone(bytes32 id) external view returns (bool);
}

/// @notice Reconciles FRV-007 as it executed on mainnet: block 26,089,665 on 30 September 2026,
///         transaction 0x72df28c5dcae5d4d1779bbf790dd183226b425450a8fe8961ab7bb2b821e83f5, whose
///         calldata hashes to the rehearsed `EXECUTE_CALLDATA_HASH` in `FRV007ExecutionFork.t.sol`.
/// @dev Three checks the rehearsal made on a fork, now made against the chain. First, the real
///      transaction, replayed on the block before, writes only the implementation slot of each
///      proxy: no balance, allowance or points state can have moved, for any holder. Second, on
///      mainnet after the block, every census holder, approval, points view and global accounting
///      view equals what the old implementation reads at the same moment. No other transaction in
///      the block touched USDfr, sUSDfr, PointsModule or CuratorModule, so the two must be equal.
///      Third, an hour on from that state, yield and points match the old implementation's hour.
contract FRV007MainnetReconciliationForkTest is Test {
    uint256 private constant PRE_BLOCK = 26_089_664;
    uint256 private constant EXECUTION_BLOCK = 26_089_665;
    bytes32 private constant EXECUTION_TX = 0x72df28c5dcae5d4d1779bbf790dd183226b425450a8fe8961ab7bb2b821e83f5;
    uint256 private constant PROPOSAL_ID = 0x114fdf3ff9bcb5c7403e07d8f7891e363eaca621544c201e068c5d32109a6d1b;
    bytes32 private constant OPERATION_ID = 0xf11bb9c348f401d837e586d7d4ed9236366d641c688f4a483cd1705590672ccf;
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

    bytes32 private constant UPGRADED_TOPIC = keccak256("Upgraded(address)");
    bytes32 private constant PROPOSAL_EXECUTED_TOPIC = keccak256("ProposalExecuted(uint256)");
    bytes32 private constant CALL_EXECUTED_TOPIC = keccak256("CallExecuted(bytes32,uint256,address,uint256,bytes)");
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

    IFRV007ExecutedGovernor private governor = IFRV007ExecutedGovernor(GOVERNOR);
    IFRV007ExecutedTimelock private timelock = IFRV007ExecutedTimelock(TIMELOCK);
    USDfr private usdfr = USDfr(USD_FR);
    SUSDfr private susdfr = SUSDfr(SUSD_FR);
    PointsModule private points = PointsModule(POINTS);
    CuratorModule private curator = CuratorModule(CURATOR);
    ReserveManager private reserves = ReserveManager(RESERVES);
    string private rpc;
    address[] private accounts;
    address[] private allowanceTokens;
    address[] private allowanceOwners;
    address[] private allowanceSpenders;

    modifier onFork() {
        vm.skip(bytes(rpc).length == 0);
        _;
    }

    function setUp() public {
        rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        string memory census = vm.readFile(CENSUS_PATH);
        assertEq(sha256(bytes(census)), CENSUS_SHA256, "current account census bytes changed");
        accounts = abi.decode(vm.parseJson(census, ".accounts"), (address[]));
        allowanceTokens = abi.decode(vm.parseJson(census, ".allowanceTokens"), (address[]));
        allowanceOwners = abi.decode(vm.parseJson(census, ".allowanceOwners"), (address[]));
        allowanceSpenders = abi.decode(vm.parseJson(census, ".allowanceSpenders"), (address[]));
    }

    /// @notice The mainnet transaction, replayed on the block before, writes only the two
    ///         implementation slots and emits exactly the rehearsed events.
    function test_executedTransactionWroteOnlyTheTwoImplementationSlots() public onFork {
        vm.createSelectFork(rpc, PRE_BLOCK);
        assertEq(governor.state(PROPOSAL_ID), 5, "FRV-007 not queued before its block");
        assertEq(_implementation(USD_FR), OLD_USD_FR_IMPLEMENTATION, "USDfr pre-implementation");
        assertEq(_implementation(SUSD_FR), OLD_SUSD_FR_IMPLEMENTATION, "sUSDfr pre-implementation");

        vm.record();
        vm.recordLogs();
        vm.transact(EXECUTION_TX);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        _assertExecutionEvents(logs);
        _assertOnlyImplementationSlotWritten(USD_FR);
        _assertOnlyImplementationSlotWritten(SUSD_FR);
        _assertPostState();
    }

    /// @notice On mainnet after the block, every census holder, approval and accounting view reads
    ///         exactly what the old implementation reads at the same moment.
    function test_mainnetStateAfterExecutionEqualsTheOldImplementationAtTheSameMoment() public onFork {
        vm.createSelectFork(rpc, EXECUTION_BLOCK);
        _assertPostState();
        uint256 executedAt = block.timestamp;
        AccountState[] memory actual = _snapshotAccounts();
        uint256[] memory actualAllowances = _snapshotAllowances();
        GlobalState memory actualGlobal = _snapshotGlobal();
        _logCensusCoverage();

        vm.createSelectFork(rpc, PRE_BLOCK);
        assertEq(_implementation(USD_FR), OLD_USD_FR_IMPLEMENTATION, "control is not the old USDfr");
        assertEq(_implementation(SUSD_FR), OLD_SUSD_FR_IMPLEMENTATION, "control is not the old sUSDfr");
        vm.roll(EXECUTION_BLOCK);
        vm.warp(executedAt);

        _assertAccountsEqual(_snapshotAccounts(), actual);
        assertEq(
            keccak256(abi.encode(_snapshotAllowances())), keccak256(abi.encode(actualAllowances)), "allowances changed"
        );
        assertEq(
            keccak256(abi.encode(_snapshotGlobal())), keccak256(abi.encode(actualGlobal)), "global accounting changed"
        );
    }

    /// @notice One hour on from the real post-execution state, yield, points and checkpoints for
    ///         every census holder match the old implementation run over the same hour.
    function test_oneHourYieldPointsAndCheckpointsMatchTheOldImplementation() public onFork {
        vm.createSelectFork(rpc, EXECUTION_BLOCK);
        uint256 later = block.timestamp + 1 hours;
        vm.roll(EXECUTION_BLOCK + 300);
        vm.warp(later);
        _checkpointAll();
        bytes32 actualAccounts = _accountsHash();
        bytes32 actualGlobal = keccak256(abi.encode(_snapshotGlobal()));
        bytes32 actualAllowances = keccak256(abi.encode(_snapshotAllowances()));

        vm.createSelectFork(rpc, PRE_BLOCK);
        assertEq(_implementation(SUSD_FR), OLD_SUSD_FR_IMPLEMENTATION, "control is not the old sUSDfr");
        vm.roll(EXECUTION_BLOCK + 300);
        vm.warp(later);
        _checkpointAll();
        assertEq(_accountsHash(), actualAccounts, "one-hour holder or points trajectory changed");
        assertEq(keccak256(abi.encode(_snapshotGlobal())), actualGlobal, "one-hour global accounting changed");
        assertEq(keccak256(abi.encode(_snapshotAllowances())), actualAllowances, "one-hour allowances changed");
    }

    function _assertPostState() private view {
        assertEq(governor.state(PROPOSAL_ID), 7, "FRV-007 not executed");
        assertTrue(timelock.isOperationDone(OPERATION_ID), "FRV-007 Timelock operation not done");
        assertEq(_implementation(USD_FR), NEW_USD_FR_IMPLEMENTATION, "USDfr post-implementation");
        assertEq(_implementation(SUSD_FR), NEW_SUSD_FR_IMPLEMENTATION, "sUSDfr post-implementation");
        assertEq(NEW_USD_FR_IMPLEMENTATION.codehash, NEW_USD_FR_CODEHASH, "USDfr implementation runtime");
        assertEq(NEW_SUSD_FR_IMPLEMENTATION.codehash, NEW_SUSD_FR_CODEHASH, "sUSDfr implementation runtime");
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

    /// @dev The census was taken at block 26,081,610; holders since then are covered by the
    ///      storage-write check, not by the view comparison, so coverage is reported, not asserted.
    function _logCensusCoverage() private {
        uint256 usdfrSum;
        uint256 sharesSum;
        for (uint256 i = 0; i < accounts.length; ++i) {
            usdfrSum += usdfr.balanceOf(accounts[i]);
            sharesSum += susdfr.balanceOf(accounts[i]);
        }
        emit log_named_uint("census USDfr held", usdfrSum);
        emit log_named_uint("USDfr total supply", usdfr.totalSupply());
        emit log_named_uint("census sUSDfr shares held", sharesSum);
        emit log_named_uint("sUSDfr total supply", susdfr.totalSupply());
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
}
