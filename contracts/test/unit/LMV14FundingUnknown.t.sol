// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";

/// @notice Invalid IDs fail before any facility, documentary or funding-book access.
contract LMV14UnknownFundingGuardsTest is CreditLayerFixture {
    function test_zeroIdCannotReachFundingAdmission() public {
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_UnknownToken.selector, uint256(0)));
        bridge.checkFundable(0);
    }

    function testFuzz_nonexistentIdCannotReachFundingAdmission(uint256 id) public {
        uint256 nonexistent = bound(id, bridge.totalOriginated() + 1, type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_UnknownToken.selector, nonexistent));
        bridge.checkFundable(nonexistent);
    }
}
