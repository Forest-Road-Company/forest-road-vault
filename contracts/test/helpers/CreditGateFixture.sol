// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {RealOracleFixture} from "./RealOracleFixture.sol";
import {CreditGateAuthorisationHandler} from "../invariant/CreditGateAuthorisationHandler.sol";

/// @notice Shared real-oracle wiring for broad authorization and focused LMV-09 campaigns.
abstract contract CreditGateFixture is RealOracleFixture {
    function _newCreditGateHandler() internal returns (CreditGateAuthorisationHandler) {
        return new CreditGateAuthorisationHandler(
            CreditGateAuthorisationHandler.Wiring({
                bridge: bridge,
                registry: registry,
                oracle: realOracle,
                controller: controller,
                reserves: reserves,
                vault: vault,
                queue: queue,
                waterfall: waterfall,
                defaultManager: defaultManager,
                curator: curator,
                usdfr: usdfr,
                compliance: compliance,
                usdc: usdc
            }),
            CreditGateAuthorisationHandler.Actors({
                admin: admin,
                guardian: guardian,
                complianceAdmin: complianceAdmin,
                originator: originator,
                servicer: servicer,
                custodian: custodian,
                curatorAddr: anchorCurator,
                user: alice,
                outsider: carol,
                borrower: borrower,
                backstop: address(backstopMock),
                pk1: attesterPk1,
                pk2: attesterPk2
            })
        );
    }

    /// @dev Preserve the saved, real-stack permissionless-mark sequence as a reproducible floor.
    function _seedUnresolvedCreditShape(CreditGateAuthorisationHandler handler) internal {
        handler.tryOriginate();
        handler.fundOrDefault(139453621656189212580314407799);
        handler.warp(3092952499960291455);
        handler.warp(114);
        handler.warp(33005367621091399692901150358276470876503009);
        handler.warp(8081563644115272459971617824966705733939425979);
        handler.warp(3038);
        handler.warp(64441535523589548329827600290080213099408201855500297447099904643220146192516);
        handler.permissionlessAndProbeLiveness(15353);
        assertGt(vault.unresolvedPastDueExposure(), 0, "marked-loan floor must remain unresolved");
    }
}
