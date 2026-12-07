// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {CollateralRegistry} from "../../src/CollateralRegistry.sol";
import {CuratorModule} from "../../src/CuratorModule.sol";
import {ICascadeBackstop} from "../../src/interfaces/ICascadeBackstop.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";

/// @notice Test-only loan-by-loan economic model, independent of the production relief index.
/// @dev Enumerates published facility contributions and episode clocks. It never reads the
///      production mark, index buckets, risk moments, or native-interest roster.
library PerLoanReliefReference {
    struct Book {
        DefaultManager manager;
        ClaimBridge bridge;
        CollateralRegistry registry;
        CuratorModule curator;
        address backstop;
        SUSDfr vault;
    }

    function pending(
        DefaultManager manager,
        ClaimBridge bridge,
        CollateralRegistry registry,
        CuratorModule curator,
        address backstop,
        SUSDfr vault
    ) internal view returns (uint256) {
        return _pending(Book(manager, bridge, registry, curator, backstop, vault));
    }

    function _pending(Book memory b) private view returns (uint256) {
        uint256[5] memory discountNumerators;
        uint256 denominator = 21 days * 10_000;
        for (uint256 id = 1; id <= b.bridge.totalOriginated(); ++id) {
            uint256 face = b.manager.pastDueContribution(id);
            if (face == 0) continue;
            (, uint64 startedAt) = b.manager.pastDueReliefEpisode(id);
            if (startedAt == 0 || block.timestamp >= uint256(startedAt) + 21 days) continue;
            uint256 remaining = uint256(startedAt) + 21 days - block.timestamp;
            uint256 c = b.bridge.facility(id).classId;
            discountNumerators[c - 1] += face * remaining * (10_000 - b.registry.pastDueWeightBps());
        }
        uint256 grossSenior;
        uint256 weightedSenior;
        uint256 declaredSenior;
        for (uint256 c = 1; c <= 5; ++c) {
            uint256 gross = b.manager.pastDuePrincipal(c);
            uint256 junior = b.curator.poolBalance(c);
            uint256 discount = discountNumerators[c - 1] / denominator;
            require(discount <= gross, "reference discount exceeds independently reported gross");
            if (gross > junior) {
                uint256 residual = gross - junior;
                grossSenior += residual;
                weightedSenior += Math.mulDiv(gross - discount, residual, gross, Math.Rounding.Ceil);
            }
            uint256 remainingJunior = junior > gross ? junior - gross : 0;
            uint256 declared = b.manager.declaredDefaultedPrincipal(c);
            if (declared > remainingJunior) declaredSenior += declared - remainingJunior;
        }
        uint256 coverage = b.backstop == address(0) ? 0 : ICascadeBackstop(b.backstop).coverageReserve();
        uint256 residualPast = grossSenior > coverage ? grossSenior - coverage : 0;
        uint256 remainingCoverage = coverage > grossSenior ? coverage - grossSenior : 0;
        declaredSenior = declaredSenior > remainingCoverage ? declaredSenior - remainingCoverage : 0;
        if (residualPast == 0) return declaredSenior;
        uint256 weightedAfterCoverage = Math.mulDiv(weightedSenior, residualPast, grossSenior, Math.Rounding.Ceil);
        uint256 totalAssets = b.vault.totalAssets();
        uint256 executable = totalAssets > declaredSenior ? totalAssets - declaredSenior : 0;
        return declaredSenior
            + Math.mulDiv(weightedAfterCoverage, Math.min(residualPast, executable), residualPast, Math.Rounding.Ceil);
    }
}
