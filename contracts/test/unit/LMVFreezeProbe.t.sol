// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditGateFixture} from "../helpers/CreditGateFixture.sol";
import {CreditGateAuthorisationHandler} from "../invariant/CreditGateAuthorisationHandler.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @notice PG-03: the invariant probes the only owner with a real exit capacity.
/// @dev Independently exercises the round-three queue-balance witness. Removing either
///      max-view risk check must make the frozen handler probe record a failure.
contract LMVFreezeProbeTest is CreditGateFixture {
    CreditGateAuthorisationHandler private handler;

    function setUp() public override {
        super.setUp();
        handler = _newCreditGateHandler();
        vm.prank(admin);
        queue.grantRole(Roles.SETTLEMENT_KEEPER_ROLE, address(handler));
        handler.seedShapes();
    }

    function _seed(uint256 mode, uint256 value) private pure returns (uint256 s) {
        s = value << 8;
        while (s % 3 != mode) ++s;
    }

    function _queueShares() private {
        for (uint256 i; i < 3; ++i) {
            handler.userFlow(_seed(0, 200_000e6));
        }
        handler.userFlow(_seed(1, 400_000e18));
        handler.userFlow(_seed(2, 100_000e24));
        assertGt(vault.balanceOf(address(queue)), 0, "queue must escrow shares");
        assertGt(vault.balanceOf(alice), 0, "the user must retain shares");
    }

    function test_PG03_queueOwnerHasPositiveCapacityWithoutAnUnresolvedMark() public {
        _queueShares();
        assertEq(vault.unresolvedPastDueExposure(), 0);
        assertEq(vault.maxRedeem(alice), 0, "ordinary owner is always excluded");
        assertEq(vault.maxWithdraw(alice), 0, "ordinary owner is always excluded");
        assertGt(vault.maxRedeem(address(queue)), 0, "positive maxRedeem control");
        assertGt(vault.maxWithdraw(address(queue)), 0, "positive maxWithdraw control");
    }

    function test_PG03_frozenHandlerChecksTheFundedQueueOwner() public {
        _seedUnresolvedCreditShape(handler);
        _queueShares();
        assertGt(vault.unresolvedPastDueExposure(), 0);
        uint256 beforeChecks = handler.ghostUnresolvedExitChecks();
        uint256 beforeFailures = handler.ghostUnresolvedExitFailures();
        assertEq(beforeFailures, 0, "seed freeze already violated");
        handler.permissionlessAndProbeLiveness(0);
        assertEq(handler.ghostUnresolvedExitChecks() - beforeChecks, 5, "all five entrances checked");
        assertEq(handler.ghostUnresolvedExitFailures(), 0, "funded queue freeze probe failed");
    }
}
