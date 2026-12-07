// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";
import {MutableCuratorBalance} from "./PointsModule.t.sol";

/// @notice Upgrade the exact source-bound predecessor bytecode, preserving every accessed legacy storage slot.
contract BscPointsUpgradeTest is TokenLayerFixture {
    PointsModule internal points;
    address internal governance;
    address internal custody;
    MutableCuratorBalance internal curator;
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function setUp() public override {
        super.setUp();
        vm.warp(1_750_000_000);
        bytes memory code = vm.parseBytes(vm.readFile("test/fixtures/PointsModuleLegacy.creation.hex"));
        address legacy;
        assembly {
            legacy := create(0, add(code, 0x20), mload(code))
        }
        assertTrue(legacy != address(0), "exact predecessor creation succeeds");
        governance = makeAddr("existing-governance");
        custody = makeAddr("custody");
        points = PointsModule(
            address(
                new ERC1967Proxy(
                    legacy,
                    abi.encodeCall(
                        PointsModule.initialize,
                        (admin, governance, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        vm.startPrank(admin);
        vault.setPointsModule(address(points));
        usdfr.setPointsModule(address(points));
        curator = new MutableCuratorBalance();
        points.setCuratorModule(address(curator));
        vm.stopPrank();
        uint256 assets = _mintUSDfr(alice, 100e6);
        vm.startPrank(alice);
        usdfr.approve(address(vault), assets);
        vault.deposit(assets / 2, alice);
        vm.stopPrank();
        _mintUSDfr(bob, 20e6);
        uint256 transferAmount = vault.balanceOf(alice) / 4;
        vm.prank(alice);
        vault.transfer(bob, transferAmount);
        curator.setPosted(1, alice, 20e18);
        curator.notify(points, alice, 1, 20e18);
        curator.setPosted(2, bob, 100e18);
        curator.notify(points, bob, 2, 100e18);
        vm.warp(block.timestamp + 80 days);
        vm.prank(admin);
        points.setRate(2e18);
        vm.warp(block.timestamp + 20 days);
        vm.prank(admin);
        points.setUSDfrMultiplier(40_000);
        vm.prank(admin);
        points.setCuratorMultiplier(60_000);
        vm.prank(address(curator));
        points.onCuratorLoss(2, 100e18, 40e18);
        vm.warp(block.timestamp + 30 days);
        points.checkpoint(alice);
    }

    function _readLegacy() internal view returns (bytes32) {
        bytes[] memory calls = new bytes[](20);
        calls[0] = abi.encodeCall(points.pointsOfWallet, (alice));
        calls[1] = abi.encodeCall(points.pointsOfWallet, (bob));
        calls[2] = abi.encodeCall(points.rateEpochCount, ());
        calls[3] = abi.encodeCall(points.ratePerUnitDay, ());
        calls[4] = abi.encodeCall(points.usdfrMultiplierBps, ());
        calls[5] = abi.encodeCall(points.curatorMultiplierBps, ());
        calls[6] = abi.encodeCall(points.curatorModule, ());
        calls[7] = abi.encodeCall(points.totals, ());
        calls[8] = abi.encodeCall(points.curatorTracked, (alice, 1));
        calls[9] = abi.encodeCall(points.curatorTracked, (bob, 2));
        calls[10] = abi.encodeCall(points.lastCuratorLossAt, (2));
        calls[11] = abi.encodeCall(points.curatorLossEpochCount, (2));
        calls[12] = abi.encodeCall(points.curatorLossAt, (2, 0));
        calls[13] = abi.encodeCall(points.pointsBreakdown, (alice));
        calls[14] = abi.encodeCall(points.pointsBreakdown, (bob));
        calls[15] = abi.encodeCall(points.curatorDilutionState, (2));
        calls[16] = abi.encodeCall(points.trackedBalances, (alice));
        calls[17] = abi.encodeCall(points.trackedBalances, (bob));
        calls[18] = abi.encodeCall(points.hasRole, (Roles.UPGRADER_ROLE, governance));
        calls[19] = abi.encodeCall(points.hasRole, (bytes32(0), admin));
        bytes memory result;
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory value) = address(points).staticcall(calls[i]);
            require(ok, "legacy view read");
            result = abi.encodePacked(result, keccak256(value));
        }
        return keccak256(result);
    }

    function _leaf(PointsModule.BscPointsCheckpoint memory c) internal view returns (bytes32) {
        bytes memory prefix =
            abi.encode(keccak256("forestroad.bsc-share-points.v1"), block.chainid, address(points), uint256(56));
        bytes memory suffix = abi.encode(c.token, c.blockNumber, c.blockHash, c.timestamp, alice, uint256(10e18));
        return keccak256(bytes.concat(keccak256(bytes.concat(prefix, suffix))));
    }

    function test_exactLegacyUpgradePreservesPositionsMaturityEpochsLossesRolesAndTotals() public {
        vm.record();
        bytes32 beforeViews = _readLegacy();
        (bytes32[] memory slots,) = vm.accesses(address(points));
        bytes32[] memory values = new bytes32[](slots.length);
        for (uint256 i; i < slots.length; ++i) {
            values[i] = vm.load(address(points), slots[i]);
        }
        PointsModule replacement = new PointsModule();
        vm.prank(governance);
        points.upgradeToAndCall(address(replacement), bytes(""));
        assertEq(_readLegacy(), beforeViews, "all legacy views exact after upgrade");
        assertGt(slots.length, 40, "nonvacuous storage census");
        for (uint256 i; i < slots.length; ++i) {
            if (slots[i] != IMPLEMENTATION_SLOT) {
                assertEq(vm.load(address(points), slots[i]), values[i], "legacy slot unchanged");
            }
        }
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(approved, 0);
        assertEq(credited, 0);
        assertEq(points.bscPointsCredited(alice), 0);
        assertEq(points.bscPointsCheckpoint().token, address(0));
        uint256 ethereumPoints = points.pointsOfWallet(alice);
        PointsModule.BscPointsCheckpoint memory checkpoint_ = PointsModule.BscPointsCheckpoint({
            token: address(0x56),
            blockNumber: 100,
            timestamp: uint64(block.timestamp - 1),
            blockHash: keccak256("BSC100"),
            root: bytes32(0),
            evidenceHash: keccak256("complete history"),
            cumulativeTotal: 10e18
        });
        checkpoint_.root = _leaf(checkpoint_);
        vm.prank(governance);
        points.approveBscPointsCheckpoint(checkpoint_);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        assertEq(points.pointsOfWallet(alice), ethereumPoints + 10e18, "new tail storage independent");
        vm.warp(block.timestamp + 1 days);
        assertGt(points.pointsOfWallet(alice), ethereumPoints + 10e18, "legacy accrual continues");
    }
}

/// @notice The exact deployed predecessor predates the existing local capped-age correction. Keep that change explicit.
contract BscPointsLiveAgeUpgradeTest is TokenLayerFixture {
    function _depositHundred() internal {
        uint256 assets = _mintUSDfr(alice, 100e6);
        vm.startPrank(alice);
        usdfr.approve(address(vault), assets);
        vault.deposit(assets, alice);
        vm.stopPrank();
    }

    function test_exactLivePredecessorPreservesEarnedPointsAndCorrectsOnlyAgeCarriedIntoNewCapital() public {
        super.setUp();
        vm.warp(1_750_000_000);
        bytes memory code = vm.parseBytes(vm.readFile("test/fixtures/PointsModuleLegacy.creation.hex"));
        address legacy;
        assembly {
            legacy := create(0, add(code, 32), mload(code))
        }
        address governance = makeAddr("existing-points-upgrader");
        PointsModule ledger = PointsModule(
            address(
                new ERC1967Proxy(
                    legacy,
                    abi.encodeCall(
                        PointsModule.initialize,
                        (admin, governance, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        // Only shares are wired for this isolated maturity comparison; it does not introduce a USDfr position.
        vm.prank(admin);
        vault.setPointsModule(address(ledger));
        _depositHundred();
        vm.warp(block.timestamp + 730 days);
        uint256 earned = ledger.pointsOfWallet(alice);
        assertEq(earned, 127750e18);
        uint256 snapshot = vm.snapshotState();
        _depositHundred();
        vm.warp(block.timestamp + 1 days);
        assertEq(
            ledger.pointsOfWallet(alice) - earned,
            400e18,
            "live predecessor lets a fresh top-up inherit the full 2x ramp"
        );
        vm.revertToState(snapshot);
        PointsModule replacement = new PointsModule();
        vm.prank(governance);
        ledger.upgradeToAndCall(address(replacement), "");
        assertEq(ledger.pointsOfWallet(alice), earned, "no earned points rewritten at upgrade");
        _depositHundred();
        assertEq(ledger.pointsOfWallet(alice), earned, "top-up preserves all earlier accrual");
        vm.warp(block.timestamp + 1 days);
        uint256 age = 365 days / 2;
        uint256 dF = 1 days * 1e18 + (2 * age * 1 days + 1 days * 1 days) * 1e18 / (2 * 365 days);
        uint256 expected = 200e24 * dF / 1e18 * 1e18 / (1 days * 1e24);
        assertEq(
            ledger.pointsOfWallet(alice) - earned,
            expected,
            "new capital blends only the age that affects the 365-day capped multiplier"
        );
    }
}
