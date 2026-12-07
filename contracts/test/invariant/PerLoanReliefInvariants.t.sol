// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ReliefIndexHarness} from "../unit/PastDueReliefIndex.t.sol";

contract PerLoanReliefHandler is Test {
    ReliefIndexHarness public index;
    uint256[16] public amounts;
    uint64[16] public starts;
    bool[16] public active;

    constructor() {
        index = new ReliefIndexHarness();
    }

    function mark(uint8 seed, uint128 face) public {
        uint256 i = seed % 16;
        if (active[i]) return;
        active[i] = true;
        if (starts[i] == 0) starts[i] = uint64(block.timestamp);
        amounts[i] = 1 + uint256(face) % 1_000_000e18;
        index.open(i + 1, 1 + i % 5, starts[i], amounts[i]);
    }

    function payment(uint8 seed, uint128 cash) public {
        uint256 i = seed % 16;
        if (!active[i]) return;
        uint256 paid = uint256(cash) % (amounts[i] + 1);
        amounts[i] -= paid;
        index.replace(i + 1, amounts[i]);
    }

    function postInterest(uint8 seed, uint96 income) public {
        uint256 i = seed % 16;
        if (!active[i]) return;
        amounts[i] += uint256(income) % 1_000e18;
        index.replace(i + 1, amounts[i]);
    }

    function cure(uint8 seed, bool newPaymentEpisode) public {
        uint256 i = seed % 16;
        if (!active[i]) return;
        index.close(i + 1);
        active[i] = false;
        amounts[i] = 0;
        if (newPaymentEpisode) starts[i] = 0;
    }

    function elapse(uint32 seconds_) public {
        vm.warp(block.timestamp + uint256(seconds_) % (30 days));
    }

    function check() public view {
        for (uint256 classId = 1; classId <= 5; ++classId) {
            uint256 expected;
            for (uint256 i; i < 16; ++i) {
                uint256 age = block.timestamp - starts[i];
                if (active[i] && classId == 1 + i % 5 && age < 21 days) {
                    expected += amounts[i] * (21 days - age);
                }
            }
            assertEq(index.relief(classId), expected, "per-loan risk moments diverged from independent history");
        }
    }
}

/// @notice Per-loan accounting conservation under marks, income, paydown, cure and time.
contract PerLoanReliefInvariants is StdInvariant, Test {
    PerLoanReliefHandler private handler;

    function setUp() public {
        vm.warp(100 days);
        handler = new PerLoanReliefHandler();
        bytes4[] memory selectors = new bytes4[](5);
        selectors[0] = handler.mark.selector;
        selectors[1] = handler.payment.selector;
        selectors[2] = handler.postInterest.selector;
        selectors[3] = handler.cure.selector;
        selectors[4] = handler.elapse.selector;
        targetSelector(FuzzSelector(address(handler), selectors));
        targetContract(address(handler));
    }

    function invariant_eachLiveLoanKeepsExactlyItsOwnReliefClockAndFace() public view {
        handler.check();
    }
}
