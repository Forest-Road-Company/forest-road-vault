// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {Roles} from "../../src/libraries/Roles.sol";

contract A02ProxyUpgradeTest is CreditLayerFixture {
    struct Creation {
        bytes accrual;
        bytes backstop;
        bytes init;
        bytes loss;
        bytes manager;
        uint256[] lossAccrual;
        uint256[] managerAccrual;
        uint256[] managerBackstop;
        uint256[] managerInit;
        uint256[] managerLoss;
    }

    function test_realPredecessorUpgradeKeepsExistingRiskFullyWeighted() public {
        address previous = _predecessor();
        vm.prank(admin);
        defaultManager.upgradeToAndCall(previous, "");
        _mintUSDfrTo(alice, 1_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        vm.stopPrank();
        uint256 id = _liveFilmFacility(400_000e18);
        uint64 due = bridge.facility(id).nextPaymentDue;
        vm.warp(uint256(due) + defaultManager.graceWindow(1) + 1);
        defaultManager.markPastDue(id);
        uint256 started = block.timestamp;
        assertEq(defaultManager.pendingSeniorImpairment(), 200_000e18, "predecessor fixture must carry old relief");

        DefaultManager next = new DefaultManager();
        vm.prank(admin);
        defaultManager.upgradeToAndCall(address(next), "");
        assertEq(defaultManager.pastDueContribution(id), 400_000e18);
        assertEq(defaultManager.pendingSeniorImpairment(), 400_000e18, "unindexed old proxy risk cannot disappear");
        assertEq(defaultManager.pastDueReliefAnchor(), started);
        (uint64 savedDue, uint64 savedStart) = defaultManager.pastDueReliefEpisode(id);
        assertEq(savedDue, due);
        assertEq(savedStart, started);
        assertTrue(defaultManager.hasRole(defaultManager.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(defaultManager.hasRole(Roles.CREDIT_ROLE, address(waterfall)));
        assertFalse(defaultManager.paused());

        _clearPastDue(id, FILM_REF);
        assertEq(defaultManager.pendingSeniorImpairment(), 0);
        defaultManager.markPastDue(id);
        assertEq(defaultManager.pendingSeniorImpairment(), 200_000e18);
        (, savedStart) = defaultManager.pastDueReliefEpisode(id);
        assertEq(savedStart, started, "upgrade/clear/re-mark rewound an existing payment episode");
    }

    function _predecessor() private returns (address) {
        bytes memory raw = vm.parseBytes(vm.readFile("test/fixtures/PreRepairDefaultManager.abi.hex"));
        Creation memory c = abi.decode(abi.encodePacked(uint256(32), raw), (Creation));
        address accrual = _create(c.accrual);
        address backstop = _create(c.backstop);
        address init = _create(c.init);
        _link(c.loss, c.lossAccrual, accrual);
        address loss = _create(c.loss);
        _link(c.manager, c.managerAccrual, accrual);
        _link(c.manager, c.managerBackstop, backstop);
        _link(c.manager, c.managerInit, init);
        _link(c.manager, c.managerLoss, loss);
        return _create(c.manager);
    }

    function _create(bytes memory code) private returns (address deployed) {
        assembly ("memory-safe") {
            deployed := create(0, add(code, 32), mload(code))
        }
        assertTrue(deployed != address(0), "exact predecessor creation failed");
    }

    function _link(bytes memory code, uint256[] memory offsets, address target) private pure {
        bytes20 value = bytes20(target);
        for (uint256 i; i < offsets.length; ++i) {
            for (uint256 j; j < 20; ++j) {
                code[offsets[i] + j] = value[j];
            }
        }
    }
}
