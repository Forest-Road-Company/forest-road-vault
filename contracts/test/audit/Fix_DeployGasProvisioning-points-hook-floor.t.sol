// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {console2} from "forge-std/console2.sol";

import {PointsModule} from "../../src/PointsModule.sol";
import {IPointsModule} from "../../src/interfaces/IPointsModule.sol";
import {PointsHookGas, PointsHook_InsufficientGas} from "../../src/libraries/PointsHookGas.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";

contract ProvisioningGasBurnerPoints is IPointsModule {
    function onSharesTransfer(address, address, uint256) external override {
        for (uint256 i = 1;; ++i) {
            assembly {
                sstore(0, i)
            }
        }
    }

    function onUSDfrTransfer(address, address, uint256) external override {
        for (uint256 i = 1;; ++i) {
            assembly {
                sstore(0, i)
            }
        }
    }

    function onCuratorStakeChange(address, uint256, uint256) external pure override {}
    function onCuratorLoss(uint256, uint256, uint256) external pure override {}
}

contract ProvisioningOversizedRevertPoints is IPointsModule {
    uint256 private constant RETURN_BYTES = 1_048_576;

    function onSharesTransfer(address, address, uint256) external pure override {
        _revertLarge();
    }

    function onUSDfrTransfer(address, address, uint256) external pure override {
        _revertLarge();
    }

    function onCuratorStakeChange(address, uint256, uint256) external pure override {}
    function onCuratorLoss(uint256, uint256, uint256) external pure override {}

    function _revertLarge() private pure {
        assembly ("memory-safe") {
            mstore(sub(RETURN_BYTES, 0x20), 1)
            revert(0, RETURN_BYTES)
        }
    }
}

/// @notice Regression for fixed-gas points-hook admission failures.
///
///         `forge script` sizes each broadcast transaction as (simulated consumption x 1.30).
///         A former up-front 500,000-gas check was absent from simulation consumption and could
///         therefore reject the real transaction even though the healthy hook fit comfortably.
///         The replacement tries the hook first: successful accounting is admitted at the gas
///         actually required, while an exhausted sub-threshold hook still rolls the movement back.
contract PointsHookGasProvisioningTest is TokenLayerFixture {
    PointsModule internal points;

    event PointsHookFailed(address indexed from, address indexed to, uint256 value);

    /// @dev The multiplier `forge script` applies to simulated consumption by default.
    uint256 internal constant FORGE_DEFAULT_MULTIPLIER_BPS = 13_000;
    uint256 internal constant FORMER_MINIMUM_GAS = 500_000;

    function setUp() public override {
        super.setUp();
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
        vault.setPointsModule(address(points));
        usdfr.setPointsModule(address(points));
        vm.stopPrank();
    }

    /// @dev Funds alice and returns a transfer size that leaves ample balance for repeat sends.
    function _fundAlice() internal returns (uint256 amount) {
        _mintUSDfr(alice, 1_000e6);
        uint256 bal = usdfr.balanceOf(alice);
        assertGt(bal, 0, "fixture must fund alice with USDfr");
        amount = bal / 100; // 1% per send, so every case below has headroom
        assertGt(amount, 0, "transfer size must be non-zero");
    }

    /// @dev Measures what a USDfr transfer consumes when gas is not scarce.
    function _measureTransferConsumption(uint256 amount) internal returns (uint256 consumed) {
        uint256 before = gasleft();
        vm.prank(alice);
        usdfr.transfer(bob, amount);
        consumed = before - gasleft();
        assertGt(consumed, 0, "measurement must observe real consumption");
    }

    /// @notice A healthy hook succeeds with a simulation-derived budget below the old floor.
    function test_simulationDerivedGasBudget_completesAndTracksBothLegs() public {
        uint256 amount = _fundAlice();
        uint256 consumed = _measureTransferConsumption(amount);

        uint256 forgeBudget = (consumed * FORGE_DEFAULT_MULTIPLIER_BPS) / 10_000;
        assertLt(forgeBudget, FORMER_MINIMUM_GAS, "premise: the default budget sits under the floor");

        vm.prank(alice);
        (bool ok, bytes memory ret) =
            address(usdfr).call{gas: forgeBudget}(abi.encodeCall(usdfr.transfer, (bob, amount)));

        assertTrue(ok, string(ret));
        (, uint256 aliceTracked) = points.trackedBalances(alice);
        (, uint256 bobTracked) = points.trackedBalances(bob);
        assertEq(aliceTracked, usdfr.balanceOf(alice), "sender ledger");
        assertEq(bobTracked, usdfr.balanceOf(bob), "recipient ledger");
    }

    /// @notice The former admission boundary is no longer a boundary for a healthy hook.
    function test_oneBelowFormerFloor_completesAndTracksBothLegs() public {
        uint256 amount = _fundAlice();
        vm.prank(alice);
        (bool ok,) = address(usdfr).call{gas: FORMER_MINIMUM_GAS - 1}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertTrue(ok, "a healthy hook must not face a fixed admission floor");
        (, uint256 aliceTracked) = points.trackedBalances(alice);
        (, uint256 bobTracked) = points.trackedBalances(bob);
        assertEq(aliceTracked, usdfr.balanceOf(alice), "sender ledger");
        assertEq(bobTracked, usdfr.balanceOf(bob), "recipient ledger");
    }

    /// @notice A caller still cannot make value move while exhausting a sub-threshold hook.
    function test_exhaustedSubThresholdHook_rollsBackValueAndLedger() public {
        uint256 amount = _fundAlice();
        uint256 aliceBefore = usdfr.balanceOf(alice);
        uint256 bobBefore = usdfr.balanceOf(bob);
        ProvisioningGasBurnerPoints burner = new ProvisioningGasBurnerPoints();
        vm.prank(admin);
        usdfr.setPointsModule(address(burner));

        vm.prank(alice);
        (bool ok, bytes memory ret) = address(usdfr).call{gas: 250_000}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertFalse(ok, "an exhausted sub-threshold hook must roll the movement back");
        assertGe(ret.length, 4, "typed failure");
        assertEq(bytes4(ret), PointsHook_InsufficientGas.selector, "underfunding classification");
        assertEq(usdfr.balanceOf(alice), aliceBefore, "sender unchanged");
        assertEq(usdfr.balanceOf(bob), bobBefore, "recipient unchanged");
    }

    /// @notice Historical rate epochs can make a dormant wallet's next checkpoint expensive.
    ///         A low cap must roll back; retrying with enough gas must move value and both ledgers.
    function test_epochHeavyHealthyHook_cannotBeSkippedByGasCap() public {
        uint256 amount = _fundAlice();
        for (uint256 i = 0; i < 64; ++i) {
            vm.warp(block.timestamp + 1 hours);
            vm.prank(admin);
            points.setRate(1e18 + i);
        }

        uint256 aliceBefore = usdfr.balanceOf(alice);
        uint256 bobBefore = usdfr.balanceOf(bob);
        vm.prank(alice);
        (bool lowOk, bytes memory ret) =
            address(usdfr).call{gas: 250_000}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertFalse(lowOk, "an exhausted epoch-heavy checkpoint must roll back");
        assertGe(ret.length, 4, "typed failure");
        assertEq(bytes4(ret), PointsHook_InsufficientGas.selector, "underfunding classification");
        assertEq(usdfr.balanceOf(alice), aliceBefore, "sender unchanged");
        assertEq(usdfr.balanceOf(bob), bobBefore, "recipient unchanged");

        vm.prank(alice);
        (bool highOk,) = address(usdfr).call{gas: 2_000_000}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertTrue(highOk, "the real module must complete when funded");
        (, uint256 aliceTracked) = points.trackedBalances(alice);
        (, uint256 bobTracked) = points.trackedBalances(bob);
        assertEq(aliceTracked, usdfr.balanceOf(alice), "sender ledger");
        assertEq(bobTracked, usdfr.balanceOf(bob), "recipient ledger");
    }

    /// @notice The failure classifier must still cover a checkpoint made expensive by historical
    ///         rate epochs after it grows beyond the former 500,000-gas classification boundary.
    function test_epochHeavyBudgetAboveFormerClassifierCannotSkipPoints() public {
        uint256 amount = _fundAlice();
        for (uint256 i = 0; i < 128; ++i) {
            vm.warp(block.timestamp + 1 hours);
            vm.prank(admin);
            points.setRate(1e18 + i);
        }

        uint256 aliceBefore = usdfr.balanceOf(alice);
        uint256 bobBefore = usdfr.balanceOf(bob);
        vm.prank(alice);
        (bool lowOk,) = address(usdfr).call{gas: 600_000}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertFalse(lowOk, "history-heavy transfer committed without an exact points checkpoint");
        assertEq(usdfr.balanceOf(alice), aliceBefore, "sender moved at underfunded budget");
        assertEq(usdfr.balanceOf(bob), bobBefore, "recipient moved at underfunded budget");

        vm.prank(alice);
        (bool fundedOk, bytes memory reason) =
            address(usdfr).call{gas: 1_000_000}(abi.encodeCall(usdfr.transfer, (bob, amount)));
        assertTrue(fundedOk, string(reason));
        (, uint256 aliceTracked) = points.trackedBalances(alice);
        (, uint256 bobTracked) = points.trackedBalances(bob);
        assertEq(aliceTracked, usdfr.balanceOf(alice), "sender ledger at funded budget");
        assertEq(bobTracked, usdfr.balanceOf(bob), "recipient ledger at funded budget");
    }

    function test_epochHeavyShareBudgetAboveFormerClassifierCannotSkipPoints() public {
        uint256 amount = _fundAlice();
        vm.startPrank(alice);
        usdfr.approve(address(vault), amount / 2);
        uint256 shares = vault.deposit(amount / 2, alice);
        vm.stopPrank();
        uint256 moved = shares / 10;
        for (uint256 i = 0; i < 128; ++i) {
            vm.warp(block.timestamp + 1 hours);
            vm.prank(admin);
            points.setRate(1e18 + i);
        }

        uint256 aliceBefore = vault.balanceOf(alice);
        uint256 bobBefore = vault.balanceOf(bob);
        vm.prank(alice);
        (bool lowOk,) = address(vault).call{gas: 600_000}(abi.encodeCall(vault.transfer, (bob, moved)));
        assertFalse(lowOk, "history-heavy share move committed without an exact points checkpoint");
        assertEq(vault.balanceOf(alice), aliceBefore, "share sender moved at underfunded budget");
        assertEq(vault.balanceOf(bob), bobBefore, "share recipient moved at underfunded budget");

        vm.prank(alice);
        (bool fundedOk, bytes memory reason) =
            address(vault).call{gas: 1_000_000}(abi.encodeCall(vault.transfer, (bob, moved)));
        assertTrue(fundedOk, string(reason));
        (uint256 aliceTracked,) = points.trackedBalances(alice);
        (uint256 bobTracked,) = points.trackedBalances(bob);
        assertEq(aliceTracked, vault.balanceOf(alice), "share sender ledger at funded budget");
        assertEq(bobTracked, vault.balanceOf(bob), "share recipient ledger at funded budget");
    }

    /// @notice A module cannot consume the token epilogue by reverting with a huge payload.
    function test_oversizedRevertDataRemainsFailOpenAndReleasesBothTokenEpilogues() public {
        uint256 amount = _fundAlice();
        vm.startPrank(alice);
        usdfr.approve(address(vault), amount / 2);
        uint256 shares = vault.deposit(amount / 2, alice);
        vm.stopPrank();
        ProvisioningOversizedRevertPoints oversized = new ProvisioningOversizedRevertPoints();
        vm.startPrank(admin);
        usdfr.setPointsModule(address(oversized));
        vault.setPointsModule(address(oversized));
        vm.stopPrank();

        vm.expectEmit(true, true, false, true, address(usdfr));
        emit PointsHookFailed(alice, bob, 1e18);
        vm.prank(alice);
        (bool tokenOk,) = address(usdfr).call{gas: 3_500_000}(abi.encodeCall(usdfr.transfer, (bob, 1e18)));
        assertTrue(tokenOk, "oversized token revert data consumed the epilogue");
        assertEq(usdfr.balanceOf(bob), 1e18, "token value did not move fail-open");

        uint256 movedShares = shares / 10;
        vm.expectEmit(true, true, false, true, address(vault));
        emit PointsHookFailed(alice, bob, movedShares);
        vm.prank(alice);
        (bool shareOk,) = address(vault).call{gas: 3_500_000}(abi.encodeCall(vault.transfer, (bob, movedShares)));
        assertTrue(shareOk, "oversized share revert data consumed the epilogue");
        assertEq(vault.balanceOf(bob), movedShares, "share value did not move fail-open");
    }
}

abstract contract PointsHookGasColdEpochProbe is TokenLayerFixture {
    PointsModule internal coldPoints;
    uint256 internal coldAmount;

    event PointsHookFailed(address indexed from, address indexed to, uint256 value);

    function _additionalEpochs() internal pure virtual returns (uint256);

    function setUp() public override {
        super.setUp();
        coldPoints = PointsModule(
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
        vault.setPointsModule(address(coldPoints));
        usdfr.setPointsModule(address(coldPoints));
        vm.stopPrank();

        _mintUSDfr(alice, 1_000e6);
        coldAmount = usdfr.balanceOf(alice) / 100;
        vm.prank(alice);
        usdfr.transfer(bob, coldAmount * 2);
        for (uint256 i = 0; i < _additionalEpochs(); ++i) {
            vm.warp(block.timestamp + 1 hours);
            vm.prank(admin);
            coldPoints.setRate(1e18 + i);
        }
    }

    function _measureColdTransfer() internal returns (uint256 consumed) {
        uint256 before = gasleft();
        vm.prank(alice);
        usdfr.transfer(bob, coldAmount);
        consumed = before - gasleft();
        (, uint256 aliceTracked) = coldPoints.trackedBalances(alice);
        (, uint256 bobTracked) = coldPoints.trackedBalances(bob);
        assertEq(aliceTracked, usdfr.balanceOf(alice), "cold sender ledger");
        assertEq(bobTracked, usdfr.balanceOf(bob), "cold recipient ledger");
    }

    function _tryColdTransfer(uint256 budget) internal returns (bool ok, bool exact) {
        vm.prank(alice);
        (ok,) = address(usdfr).call{gas: budget}(abi.encodeCall(usdfr.transfer, (bob, coldAmount)));
        (, uint256 aliceTracked) = coldPoints.trackedBalances(alice);
        (, uint256 bobTracked) = coldPoints.trackedBalances(bob);
        exact = aliceTracked == usdfr.balanceOf(alice) && bobTracked == usdfr.balanceOf(bob);
    }
}

contract PointsHookGasCold128EpochProbeTest is PointsHookGasColdEpochProbe {
    function _additionalEpochs() internal pure override returns (uint256) {
        return 128;
    }

    function test_coldTwoWalletCheckpointAt128EpochsHasOnlyNarrowClassifierHeadroom() public {
        uint256 consumed = _measureColdTransfer();
        console2.log("cold two-wallet consumption after 128 appended epochs", consumed);
        assertGt(consumed, 1_750_000, "the historical 2.6x margin claim unexpectedly became true");
        assertLt(consumed, 2_000_000, "128 epochs exceed the documented classifier boundary");
    }
}

contract PointsHookGasCold141EpochProbeTest is PointsHookGasColdEpochProbe {
    function _additionalEpochs() internal pure override returns (uint256) {
        return 141;
    }

    function test_141MissedEpochsStillCheckpointExactlyAtTheBoundaryBudget() public {
        (bool ok, bool exact) = _tryColdTransfer(2_080_000);
        assertTrue(ok, "141-epoch transfer did not complete");
        assertTrue(exact, "141 missed epochs admitted a stale points ledger");
    }
}

contract PointsHookGasCold142EpochProbeTest is PointsHookGasColdEpochProbe {
    function _additionalEpochs() internal pure override returns (uint256) {
        return 142;
    }

    /// @dev FRV-NEW-06: 2.08M at the token entry no longer masquerades as 2M
    ///      actually offered to the hook. Underfunded exhaustion must roll back, leaving
    ///      both balance ledgers exact; bounded fail-open beyond128 is tested separately.
    function test_142MissedEpochsRejectGasBelowTheActuallyForwardedClassifier() public {
        (bool ok, bool exact) = _tryColdTransfer(2_080_000);
        assertFalse(ok, "an underfunded cold checkpoint must roll the transfer back");
        assertTrue(exact, "the refused transfer must preserve both balance ledgers");
    }
}
