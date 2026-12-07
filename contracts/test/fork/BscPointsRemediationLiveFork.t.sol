// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {LMVPointsFixture} from "../helpers/LMVPointsFixture.sol";

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {ComplianceRegistry} from "../../src/ComplianceRegistry.sol";
import {Roles} from "../../src/libraries/Roles.sol";

struct RemediationOrigin {
    uint32 srcEid;
    bytes32 sender;
    uint64 nonce;
}

interface IRemediationEndpoint {
    function verify(RemediationOrigin calldata, address, bytes32) external;
    function lzReceive(RemediationOrigin calldata, address, bytes32, bytes calldata, bytes calldata) external payable;
    function inboundNonce(address, uint32, bytes32) external view returns (uint64);
}

/// @notice Pinned live-state fork, exact JS history/proof and existing governance roles modeled locally.
contract BscPointsRemediationLiveForkTest is Test {
    address constant POINTS = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;
    address constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address constant ADAPTER = 0x9022D706D15273865DbF3deAa34d0DdC465524aB;
    address constant DEPOSIT = 0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1;
    address constant BUY = 0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7;
    address constant VAULT = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address constant OFT = 0xde6dDBFEbbEe79B5261A728d227ab3068fb21794;
    address constant EP = 0x1a44076050125825900e736c501f859c50fE728c;
    address constant RECV_LIB = 0xc02Ab410f0734EFa3F14628780e6e695156024C2;
    address constant OWNER = 0x010B23B2f2A5F6bC4ce0c68A5f65c248c1129831;
    bytes32 constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    PointsModule points = PointsModule(POINTS);
    address replacement;

    function setUp() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url, vm.envUint("POINTS_FORK_PIN"));
        assertEq(block.chainid, 1);
        assertTrue(points.hasRole(Roles.UPGRADER_ROLE, TIMELOCK));
        uint256 beforePoints = points.pointsOfWallet(OWNER);
        (uint256 beforeShares, uint256 beforeUsd) = points.trackedBalances(OWNER);
        replacement = address(new PointsModule());
        vm.prank(TIMELOCK);
        points.upgradeToAndCall(replacement, "");
        assertEq(points.pointsOfWallet(OWNER), beforePoints);
        (uint256 afterShares, uint256 afterUsd) = points.trackedBalances(OWNER);
        assertEq(beforeShares, afterShares);
        assertEq(beforeUsd, afterUsd);
    }

    function _retireCustody() internal {
        address[1] memory custody = [ADAPTER];
        for (uint256 i; i < custody.length; ++i) {
            uint256 tokens = IERC20(VAULT).balanceOf(custody[i]);
            vm.startPrank(TIMELOCK);
            ComplianceRegistry(COMPLIANCE).setProtocolExempt(custody[i], true);
            points.retireProtocolCustodyPoints(custody[i]);
            vm.stopPrank();
            assertEq(points.pointsOfWallet(custody[i]), 0, "protocol custody points retired");
            (uint256 s, uint256 u) = points.trackedBalances(custody[i]);
            assertEq(s + u, 0);
            assertEq(IERC20(VAULT).balanceOf(custody[i]), tokens, "custody token balance unchanged");
        }
    }

    function test_exactFinalizedHistoryRootCreditsRealWalletAndCustodyCannotDoubleCount() public {
        bytes memory raw = LMVPointsFixture.read();
        (
            PointsModule.BscPointsCheckpoint memory c,
            address[] memory wallets,
            uint256[] memory cumulative,
            bytes32[][] memory proofs
        ) = abi.decode(raw, (PointsModule.BscPointsCheckpoint, address[], uint256[], bytes32[][]));
        assertEq(wallets.length, 1);
        assertEq(wallets[0], OWNER);
        assertEq(c.token, OFT);
        uint256 ethereumPoints = points.pointsOfWallet(OWNER);
        uint256 locked = IERC20(VAULT).balanceOf(ADAPTER);
        _retireCustody();
        assertEq(points.pointsOfWallet(OWNER), ethereumPoints, "holder Ethereum points preserved");
        vm.prank(TIMELOCK);
        points.approveBscPointsCheckpoint(c);
        for (uint256 i; i < wallets.length; ++i) {
            points.creditBscPoints(wallets[i], cumulative[i], proofs[i]);
        }
        assertEq(points.pointsOfWallet(OWNER), ethereumPoints + cumulative[0]);
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(approved, c.cumulativeTotal);
        assertEq(credited, approved);
        assertEq(IERC20(VAULT).balanceOf(ADAPTER), locked);
        console2.log("verified historical BSC points raw18", cumulative[0]);
        vm.warp(block.timestamp + 7 days);
        points.reconcile(ADAPTER);
        assertEq(points.pointsOfWallet(ADAPTER), 0);
    }

    function _cool(address receiver) internal {
        vm.cool(EP);
        vm.cool(ADAPTER);
        vm.cool(VAULT);
        vm.cool(POINTS);
        vm.cool(receiver);
        vm.cool(replacement);
        vm.cool(address(uint160(uint256(vm.load(VAULT, IMPLEMENTATION_SLOT)))));
    }

    function _minimumGas(address receiver) internal returns (uint256 hi) {
        IRemediationEndpoint endpoint = IRemediationEndpoint(EP);
        bytes32 sender = bytes32(uint256(uint160(OFT)));
        uint64 nonce = endpoint.inboundNonce(ADAPTER, 30102, sender) + 1;
        RemediationOrigin memory origin = RemediationOrigin(30102, sender, nonce);
        bytes memory message = abi.encodePacked(bytes32(uint256(uint160(receiver))), uint64(1e6));
        bytes32 guid = keccak256("remediation-release");
        uint256 lo = 40000;
        hi = 500000;
        while (hi - lo > 500) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(RECV_LIB);
            endpoint.verify(origin, ADAPTER, keccak256(abi.encodePacked(guid, message)));
            _cool(receiver);
            (bool ok,) =
                EP.call{gas: mid}(abi.encodeCall(endpoint.lzReceive, (origin, ADAPTER, guid, message, bytes(""))));
            if (ok) assertEq(IERC20(VAULT).balanceOf(receiver) >= 1e24, true);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
    }

    function test_upgradedPointsAndExemptLockboxReleaseFitsEnforcedColdGas() public {
        _retireCustody();
        address[3] memory receivers = [makeAddr("fresh-bridge-recipient"), OWNER, DEPOSIT];
        for (uint256 i; i < receivers.length; ++i) {
            uint256 minimum = _minimumGas(receivers[i]);
            console2.log("cold release minimum gas", minimum);
            assertLt(minimum, 300000, "fits existing enforced OFT receive gas");
        }
    }
}
