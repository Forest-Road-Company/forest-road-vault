// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PastDueReliefIndex} from "../../src/libraries/PastDueReliefIndex.sol";
import {Config} from "../../src/libraries/Config.sol";

contract ReliefIndexHarness {
    using PastDueReliefIndex for PastDueReliefIndex.Book;

    PastDueReliefIndex.Book private book;

    function open(uint256 id, uint256 classId, uint64 start, uint256 face) external {
        book.open(id, classId, start, face);
    }

    function replace(uint256 id, uint256 face) external {
        book.replace(id, face);
    }

    function close(uint256 id) external {
        book.close(id);
    }

    function relief(uint256 classId) external view returns (uint256) {
        return book.reliefSeconds(classId);
    }

    function remaining(uint256 id) external view returns (uint256) {
        return book.remaining(id);
    }
}

contract PastDueReliefIndexTest is Test {
    ReliefIndexHarness private index;
    uint256 private constant RAMP = 21 days;
    uint256 private constant WIDTH = 1 << 21;

    function setUp() public {
        index = new ReliefIndexHarness();
    }

    function test_crossEpochBoundaryAndExactExpiry() public {
        vm.warp(WIDTH - 1);
        index.open(1, 1, uint64(block.timestamp), 100);
        vm.warp(WIDTH + 1);
        index.open(2, 1, uint64(block.timestamp), 200);
        assertEq(index.relief(1), 100 * (RAMP - 2) + 200 * RAMP);
        vm.warp(WIDTH - 1 + RAMP);
        assertEq(index.relief(1), 400);
        assertEq(index.remaining(1), 0);
        vm.warp(block.timestamp + 2);
        assertEq(index.relief(1), 0);
    }

    function test_replacementClosureAndUnknownOldMark() public {
        vm.warp(100 days);
        index.replace(999, 100);
        assertEq(index.relief(1), 0);
        index.open(1, 1, uint64(block.timestamp), 100);
        vm.warp(block.timestamp + 1 days);
        index.replace(1, 70);
        assertEq(index.relief(1), 70 * 20 days);
        index.close(1);
        assertEq(index.relief(1), 0);
        index.close(999);
    }

    function test_expiredRowsCannotReturnInLaterEpochs() public {
        vm.warp(1);
        index.open(1, 1, 1, 100);
        vm.warp(3 * WIDTH + 1);
        index.replace(1, 900);
        assertEq(index.relief(1), 0);
        index.open(2, 1, uint64(block.timestamp), 30);
        assertEq(index.relief(1), 30 * RAMP);
        index.close(1);
        assertEq(index.relief(1), 30 * RAMP);
    }

    function test_representationalOverflowPricesTheEpochAtFullWeight() public {
        vm.warp(100 days);
        index.open(1, 1, uint64(block.timestamp), type(uint112).max);
        index.open(2, 1, uint64(block.timestamp), 1);
        assertEq(index.relief(1), 0);
        assertEq(index.remaining(1), 0);
        index.replace(1, 1);
        index.close(2);
        assertEq(index.relief(1), 0);
    }

    function test_zeroAnchorAndPastMaturityAreFullWeight() public {
        vm.warp(100 days);
        index.open(1, 1, 0, 100);
        index.open(2, 1, uint64(block.timestamp - RAMP), 100);
        assertEq(index.remaining(1), 0);
        assertEq(index.remaining(2), 0);
        assertEq(index.relief(1), 0);
    }

    /// @dev Independent loan-by-loan moments across epoch boundaries and live face changes.
    function testFuzz_indexMatchesIndependentPerLoanSum(bytes32 seed, uint64 clock) public {
        uint256 at = bound(clock, 2 * WIDTH, 300 * WIDTH);
        vm.warp(at);
        uint64[16] memory starts;
        uint256[16] memory amounts;
        uint256[16] memory classes;
        for (uint256 i; i < 16; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            starts[i] = uint64(at - r % (2 * RAMP));
            amounts[i] = 1 + (r >> 64) % 1_000_000e18;
            classes[i] = 1 + (r >> 192) % 5;
            index.open(i + 1, classes[i], starts[i], amounts[i]);
        }
        vm.warp(at + uint256(seed) % (2 days));
        for (uint256 i; i < 16; ++i) {
            if (i % 3 == 0) {
                index.close(i + 1);
                amounts[i] = 0;
            } else if (i % 3 == 1) {
                amounts[i] /= 3;
                index.replace(i + 1, amounts[i]);
            }
        }
        for (uint256 classId = 1; classId <= 5; ++classId) {
            uint256 expected;
            for (uint256 i; i < 16; ++i) {
                uint256 age = block.timestamp - starts[i];
                if (classes[i] == classId && age < RAMP) expected += amounts[i] * (RAMP - age);
            }
            assertEq(index.relief(classId), expected);
        }
        assertEq(RAMP, Config.DEFAULT_REDEEM_COOLDOWN);
    }
}
