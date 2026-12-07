// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {MtmAtomicExecutor} from "../../src/MtmAtomicExecutor.sol";
import {IDefaultManager} from "../../src/interfaces/IDefaultManager.sol";
import {IAttestationOracle} from "../../src/interfaces/IAttestationOracle.sol";
import {RealOracleFixture} from "../helpers/RealOracleFixture.sol";

/// @dev Models an unexpected downstream cure failure, including an error with a
///      canonical-length body and a different selector. It cannot impersonate a cure miss.
contract UnexpectedCureFailureManager {
    bytes private reason;
    uint256 public marginCalls;

    constructor(bytes memory payload) {
        reason = payload;
    }

    function cureDeadline(uint256) external pure returns (uint64) {
        return 1;
    }

    function liquidate(uint256 id) external pure {
        revert IDefaultManager.DefaultManager_ThresholdNotBreached(id, 6500, 8000);
    }

    function clearMarginCall(uint256) external view {
        bytes memory payload = reason;
        assembly ("memory-safe") {
            revert(add(payload, 32), mload(payload))
        }
    }

    function marginCall(uint256) external {
        ++marginCalls;
    }
}

contract MtmCurePayloadBoundaryTest is RealOracleFixture {
    error ProbeCureFailure();
    error OtherThresholdShape(uint256 id, uint256 ltv, uint256 threshold);

    function _reject(bytes memory reason) private {
        uint256 id = 997;
        IAttestationOracle.AttestationInput memory input = IAttestationOracle.AttestationInput({
            facilityId: id,
            kind: IAttestationOracle.AttestationKind.Valuation,
            payload: bytes32(uint256(4e18)),
            asOf: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 1 hours),
            nonce: ++nonceCounter
        });
        bytes[] memory signatures = _signedBundle(input);
        bytes32 digest = realOracle.attestationDigest(input);
        UnexpectedCureFailureManager manager = new UnexpectedCureFailureManager(reason);
        MtmAtomicExecutor executor = new MtmAtomicExecutor(address(realOracle), address(manager));
        (uint256 beforeValue, uint64 beforeAt) = realOracle.latestValuation(id);
        vm.expectRevert(reason);
        executor.execute(input, signatures);
        assertFalse(realOracle.digestUsed(digest), "malformed cure failure consumed a real valuation digest");
        assertEq(manager.marginCalls(), 0);
        (uint256 afterValue, uint64 afterAt) = realOracle.latestValuation(id);
        assertEq(afterValue, beforeValue);
        assertEq(afterAt, beforeAt);
    }

    function test_shortCureErrorBubblesAndRollsBackTheEntireValuation() public {
        _reject(abi.encodeWithSelector(ProbeCureFailure.selector));
    }

    function test_sameLengthWrongSelectorCannotMasqueradeAsAnUncuredThreshold() public {
        _reject(abi.encodeWithSelector(OtherThresholdShape.selector, 997, 6500, 6500));
    }
}
