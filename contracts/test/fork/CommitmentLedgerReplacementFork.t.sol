// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {stdStorage, StdStorage} from "forge-std/StdStorage.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {CommitmentLedger} from "../../src/CommitmentLedger.sol";
import {ICommitmentLedger} from "../../src/interfaces/ICommitmentLedger.sol";
import {IDefaultManager} from "../../src/interfaces/IDefaultManager.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {Config} from "../../src/libraries/Config.sol";

/// @dev Foundry 1.3.2 returns account-access records ending at depth. The bundled
///      forge-std interface also expects two nonce fields, so decoding a CREATE
///      record through that newer interface reverts before the storage checks run.
interface ILedgerRehearsalStateDiff {
    struct AccountAccess {
        Vm.ChainInfo chainInfo;
        Vm.AccountAccessKind kind;
        address account;
        address accessor;
        bool initialized;
        uint256 oldBalance;
        uint256 newBalance;
        bytes deployedCode;
        uint256 value;
        bytes data;
        bool reverted;
        Vm.StorageAccess[] storageAccesses;
        uint64 depth;
    }

    function stopAndReturnStateDiff() external returns (AccountAccess[] memory accesses);
}

interface ILocalLedgerUpgrade {
    function upgradeToAndCall(address implementation, bytes calldata data) external payable;
}

/// @dev Local fork only. There is no broadcaster, key, timelock operation or live transaction here.
contract CommitmentLedgerReplacementForkTest is Test {
    using stdStorage for StdStorage;

    uint256 private constant PINNED_BLOCK = 25_963_259;
    address private constant MANAGER = 0xc939B6c988649253509050Da7FF7144644FdAE83;
    address private constant ORIGINAL_LEDGER = 0xBfD49F9988125e67297BE0fF619F82d60c438322;
    address private constant AUTHORITY = 0x263289d62352f9326456d1430466337484c806Dc;
    bytes32 private constant IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 private constant LEDGER_SLOT = bytes32(uint256(
        0x336a2060fa754acf2cdfdb8c351983bf3b455537ad219c0e1b705a95a2f8a200) + 28);
    DefaultManager private manager = DefaultManager(MANAGER);

    function setUp() public {
        if (block.chainid != 1 || block.number != PINNED_BLOCK) {
            vm.skip(true);
            return;
        }
        assertEq(MANAGER.codehash, 0xc935d7fce89600f808e1ee0728689f34cf1b9aa6d7163bdf56db81bd6350cf32);
        assertEq(ORIGINAL_LEDGER.codehash, 0xf1bfb8bae92bb9ebff42888a9d142ae5fbd617301af88bc2ae0af42255a5212c);
        address installed = address(uint160(uint256(vm.load(MANAGER, IMPLEMENTATION_SLOT))));
        assertEq(installed.codehash, 0xd409fe08764052fa00a5cdebf57d607b72bb1f72b455f846bf214ea3af8dbc24);
        assertEq(_ledger(), ORIGINAL_LEDGER);
        assertEq(address(uint160(uint256(vm.load(MANAGER, LEDGER_SLOT)))), ORIGINAL_LEDGER,
            "pinned ledger slot differs from the recorded namespace");
        assertTrue(manager.hasRole(bytes32(0), AUTHORITY));
        assertTrue(manager.hasRole(Roles.UPGRADER_ROLE, AUTHORITY));
        _assertEmpty();
        assertEq(CommitmentLedger(ORIGINAL_LEDGER).remainingAggregate(), 0);
    }

    function _ledger() private view returns (address ledger) { (,,,,,,, ledger) = manager.modules(); }

    function _assertEmpty() private view {
        assertEq(ICommitmentLedger(_ledger()).eventCount(), 0);
        assertEq(manager.liveDefaultCoverageConsumed(), 0);
        assertEq(manager.pendingSeniorImpairment(), 0);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(manager.declaredDefaultedPrincipal(c), 0);
        }
    }

    function _upgrade(DefaultManager next, bytes memory data) private {
        vm.prank(AUTHORITY);
        manager.upgradeToAndCall(address(next), data);
    }

    function test_fork_implementationUpgradeAlonePreservesTheOldLedger() public {
        DefaultManager next = new DefaultManager();
        address factory = vm.computeCreateAddress(address(next), 2);
        uint64 nonce = vm.getNonce(factory);
        _upgrade(next, bytes(""));
        assertEq(address(uint160(uint256(vm.load(MANAGER, IMPLEMENTATION_SLOT)))), address(next));
        assertEq(_ledger(), ORIGINAL_LEDGER, "implementation upgrade unexpectedly replaced the plain ledger");
        assertEq(vm.getNonce(factory), nonce, "upgrade alone created a ledger");
        _assertEmpty();
    }

    function _checkWrites(ILedgerRehearsalStateDiff.AccountAccess[] memory accesses, address next, address ledger) private pure {
        uint256 implementationWrites;
        uint256 ledgerWrites;
        for (uint256 i; i < accesses.length; ++i) {
            assertEq(accesses[i].value, 0, "rehearsal forwarded native value");
            for (uint256 j; j < accesses[i].storageAccesses.length; ++j) {
                Vm.StorageAccess memory change = accesses[i].storageAccesses[j];
                if (!change.isWrite || change.reverted) continue;
                assertEq(change.account, MANAGER, "replacement changed another contract's storage");
                if (change.slot == IMPLEMENTATION_SLOT) {
                    ++implementationWrites;
                    assertEq(address(uint160(uint256(change.newValue))), next);
                } else if (change.slot == LEDGER_SLOT) {
                    ++ledgerWrites;
                    assertEq(address(uint160(uint256(change.previousValue))), ORIGINAL_LEDGER);
                    assertEq(address(uint160(uint256(change.newValue))), ledger);
                } else {
                    revert("replacement wrote an unrelated proxy slot");
                }
            }
        }
        assertEq(implementationWrites, 1, "implementation write was missing or repeated");
        assertEq(ledgerWrites, 1, "ledger write was missing or repeated");
    }

    function test_fork_atomicUpgradeAndRepointPreserveAllOtherStorage() public {
        DefaultManager next = new DefaultManager();
        address factory = vm.computeCreateAddress(address(next), 2);
        address expected = vm.computeCreateAddress(factory, vm.getNonce(factory));
        bytes memory replacement = abi.encodeCall(IDefaultManager.replaceCommitmentLedger, ());
        bytes memory transactionData = abi.encodeCall(ILocalLedgerUpgrade.upgradeToAndCall, (address(next), replacement));
        vm.expectEmit(true, true, false, true, MANAGER);
        emit IDefaultManager.CommitmentLedgerReplaced(ORIGINAL_LEDGER, expected);
        vm.startStateDiffRecording();
        _upgrade(next, replacement);
        ILedgerRehearsalStateDiff.AccountAccess[] memory accesses = ILedgerRehearsalStateDiff(address(vm)).stopAndReturnStateDiff();
        _checkWrites(accesses, address(next), expected);
        assertEq(_ledger(), expected);
        assertEq(CommitmentLedger(expected).manager(), MANAGER);
        assertEq(CommitmentLedger(expected).remainingAggregate(), 0);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            assertEq(CommitmentLedger(expected).remainingPrincipalForClass(c), 0);
        }
        assertEq(CommitmentLedger(ORIGINAL_LEDGER).eventCount(), 0);
        assertEq(ORIGINAL_LEDGER.codehash, 0xf1bfb8bae92bb9ebff42888a9d142ae5fbd617301af88bc2ae0af42255a5212c);
        _assertEmpty();
        emit log_named_address("local implementation", address(next));
        emit log_named_address("local factory", factory);
        emit log_named_address("local replacement ledger", expected);
        emit log_named_bytes("replacement calldata", replacement);
        emit log_named_bytes("atomic upgrade calldata", transactionData);
        emit log_named_bytes32("local implementation codehash", address(next).codehash);
        emit log_named_bytes32("local ledger codehash", expected.codehash);
    }

    /// @dev Synthetic declared rows price the view path against the otherwise pinned mainnet state.
    ///      Seeding and snapshot restoration are excluded from the measured call's gas.
    function _seedRows(uint256 count) private {
        ICommitmentLedger ledger = ICommitmentLedger(_ledger());
        uint256[] memory totals = new uint256[](Config.NUM_CLASSES);
        for (uint256 i; i < count; ++i) {
            uint256 c = 1 + i % Config.NUM_CLASSES;
            vm.prank(MANAGER);
            ledger.register(1_000_000 + i, c, 1_000_000e18);
            totals[c - 1] += 1_000_000e18;
        }
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            stdstore.target(MANAGER).sig("declaredDefaultedPrincipal(uint256)").with_key(c).checked_write(totals[c - 1]);
            assertEq(manager.declaredDefaultedPrincipal(c), totals[c - 1]);
        }
    }

    function _coldManagerGas() private returns (uint256 used, uint256 residual) {
        vm.startStateDiffRecording();
        uint256 expected = manager.pendingSeniorImpairment();
        ILedgerRehearsalStateDiff.AccountAccess[] memory accesses = ILedgerRehearsalStateDiff(address(vm)).stopAndReturnStateDiff();
        for (uint256 i; i < accesses.length; ++i) {
            address target = accesses[i].account;
            if (target != address(this) && target != address(vm)) vm.cool(target);
            for (uint256 j; j < accesses[i].storageAccesses.length; ++j) {
                address storageAccount = accesses[i].storageAccesses[j].account;
                if (storageAccount != address(this) && storageAccount != address(vm)) vm.cool(storageAccount);
            }
        }
        uint256 before_ = gasleft();
        residual = manager.pendingSeniorImpairment();
        used = before_ - gasleft();
        assertEq(residual, expected, "cooling changed the result");
    }

    function test_fork_managerReadGasAtZeroFiftyAndTwoHundredRows() public {
        uint256[3] memory counts = [uint256(0), 50, 200];
        uint256 fiftyGas;
        for (uint256 k; k < counts.length; ++k) {
            uint256 beforeState = vm.snapshotState();
            _seedRows(counts[k]);
            (uint256 originalGas, uint256 originalResidual) = _coldManagerGas();
            assertTrue(vm.revertToState(beforeState));
            uint256 afterState = vm.snapshotState();
            DefaultManager next = new DefaultManager();
            _upgrade(next, abi.encodeCall(IDefaultManager.replaceCommitmentLedger, ()));
            _seedRows(counts[k]);
            (uint256 newGas, uint256 newResidual) = _coldManagerGas();
            assertEq(newResidual, originalResidual, "pinned manager residual differs after replacement");
            emit log_named_uint(string.concat("original manager gas at ", vm.toString(counts[k]), " rows"), originalGas);
            emit log_named_uint(string.concat("new manager gas at ", vm.toString(counts[k]), " rows"), newGas);
            if (counts[k] == 50) fiftyGas = newGas;
            if (counts[k] == 200) assertEq(newGas, fiftyGas, "populated manager read grows with declared row count");
            assertTrue(vm.revertToState(afterState));
        }
    }
}
