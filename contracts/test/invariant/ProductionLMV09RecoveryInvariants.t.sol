// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {console2} from "forge-std/console2.sol";
import {CreditGateFixture} from "../helpers/CreditGateFixture.sol";
import {CreditGateAuthorisationHandler} from "./CreditGateAuthorisationHandler.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @notice Fuzz unresolved marks deliberately, rather than relying on broad random credit actions
///         to leave a funded loan unserviced. Implements the owner's 13 November INV-21 ruling.
contract INV_LMV09VerifiedRecovery is CreditGateFixture {
    CreditGateAuthorisationHandler private handler;
    uint256 private seedExitChecks;
    uint256 private seedResolutions;
    uint256 private seedCascadeChecks;

    function setUp() public override {
        super.setUp();
        handler = _newCreditGateHandler();
        vm.prank(admin);
        queue.grantRole(Roles.SETTLEMENT_KEEPER_ROLE, address(handler));
        handler.seedShapes();
        _seedUnresolvedCreditShape(handler);
        seedExitChecks = handler.ghostUnresolvedExitChecks();
        seedResolutions = handler.ghostVerifiedResolutions();
        seedCascadeChecks = handler.ghostCascadeWithUnresolvedRisk();
        assertGt(seedExitChecks, 0);
        assertGt(seedResolutions, 0);
        assertGt(seedCascadeChecks, 0);
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](3);
        selectors[0] = CreditGateAuthorisationHandler.permissionlessAndProbeLiveness.selector;
        selectors[1] = CreditGateAuthorisationHandler.warp.selector;
        selectors[2] = CreditGateAuthorisationHandler.userFlow.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// @notice Exact direct and queued exit refusals hold throughout the unresolved period.
    function invariant_INV21_unresolvedExitsFailClosed() public view {
        assertGt(vault.unresolvedPastDueExposure(), 0, "synthetic servicing leaked into the campaign");
        assertEq(handler.ghostUnresolvedExitFailures(), 0, "unresolved exit bypass or wrong refusal");
    }

    /// @notice Real quorum servicing restores settlement, and its privilege is visible and bounded.
    function invariant_INV21_verifiedServicingRestoresSettlement() public view {
        assertEq(handler.ghostSettleBlocked(), 0, "verified servicing did not restore settlement");
        assertEq(handler.ghostIncompleteResolutions(), 0, "a marked loan escaped resolution accounting");
        assertEq(handler.ghostVerifiedResolutions(), handler.ghostResolutionCandidates(), "resolution count mismatch");
        assertLe(handler.ghostOracleUnpauses(), handler.ghostSettleProbesNeedingResolution(), "unbounded unpause");
    }

    /// @notice An unresolved mark must not disable the independent pre-servicing loss cascade.
    function invariant_INV21_cascadeWorksBeforeServicing() public view {
        assertEq(handler.ghostCascadeBlocked(), 0, "pre-resolution cascade failed");
        assertGt(handler.ghostCascadeWithUnresolvedRisk(), 0, "cascade was never tested with unresolved risk");
    }

    function afterInvariant() public view {
        // Every completed run must go beyond its deterministic floor in the marked state.
        assertGt(handler.ghostUnresolvedExitChecks(), seedExitChecks, "fuzz never checked a frozen exit");
        assertGt(handler.ghostVerifiedResolutions(), seedResolutions, "fuzz never performed verified recovery");
        assertGt(handler.ghostCascadeWithUnresolvedRisk(), seedCascadeChecks, "fuzz never checked the original cascade");
        console2.log(
            "LMV09 unresolved exit checks/failures",
            handler.ghostUnresolvedExitChecks(),
            handler.ghostUnresolvedExitFailures()
        );
        console2.log(
            "LMV09 verified resolutions/candidates",
            handler.ghostVerifiedResolutions(),
            handler.ghostResolutionCandidates()
        );
        console2.log("LMV09 cascade checks with unresolved risk", handler.ghostCascadeWithUnresolvedRisk());
    }
}
