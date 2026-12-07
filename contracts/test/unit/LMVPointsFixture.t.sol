// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {LMVPointsFixture} from "../helpers/LMVPointsFixture.sol";

contract LMVPointsFixtureReader {
    function read() external view returns (bytes memory) {
        return LMVPointsFixture.read();
    }

    function verify(string memory wire) external pure {
        LMVPointsFixture.verify(wire);
    }
}

contract LMVPointsFixtureTest is Test {
    function test_exactReviewedFixtureLoads() public {
        assertGt(new LMVPointsFixtureReader().read().length, 0);
    }

    function test_anyUnreviewedTextEditRefuses() public {
        LMVPointsFixtureReader reader = new LMVPointsFixtureReader();
        string memory changed = string.concat(vm.readFile("test/fixtures/BscPointsLiveCheckpoint.abi.hex"), "\n");
        vm.expectRevert(abi.encodeWithSelector(LMVPointsFixture.PointsFixture_Changed.selector, sha256(bytes(changed))));
        reader.verify(changed);
    }
}
