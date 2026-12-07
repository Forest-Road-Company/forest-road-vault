// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Vm} from "forge-std/Vm.sol";

/// @notice The independently replayed historical BSC checkpoint, pinned as exact fixture bytes.
library LMVPointsFixture {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    bytes32 internal constant SHA256 = 0xd1a000a73ed7f80304fd7ccd8f87ed870de0d0ad2f0cd63d45a213bed6f38d57;

    error PointsFixture_Changed(bytes32 actual);

    function read() internal view returns (bytes memory) {
        string memory wire = VM.readFile("test/fixtures/BscPointsLiveCheckpoint.abi.hex");
        verify(wire);
        return VM.parseBytes(wire);
    }

    function verify(string memory wire) internal pure {
        bytes32 actual = sha256(bytes(wire));
        if (actual != SHA256) revert PointsFixture_Changed(actual);
    }
}
