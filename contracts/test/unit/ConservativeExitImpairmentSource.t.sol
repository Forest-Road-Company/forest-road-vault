// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ConservativeExitImpairmentSource} from "../../src/ConservativeExitImpairmentSource.sol";

contract ExitSourceBaseMock {
    uint256 public pending;
    uint256 public fee;
    bool public broken;

    error Unreadable();

    function set(uint256 p, uint256 f) external {
        pending = p;
        fee = f;
    }

    function breakRead() external {
        broken = true;
    }

    function pendingSeniorImpairment() external view returns (uint256) {
        if (broken) revert Unreadable();
        return pending;
    }

    function performanceFeeImpairment() external view returns (uint256) {
        if (broken) revert Unreadable();
        return fee;
    }
}

contract ExitAssessmentMock is ExitSourceBaseMock {
    address public baseSource;

    constructor(address base) {
        baseSource = base;
    }

    function repoint(address next) external {
        baseSource = next;
    }
}

contract ConservativeExitImpairmentSourceTest is Test {
    ExitSourceBaseMock private base;
    ExitAssessmentMock private assessment;
    ConservativeExitImpairmentSource private source;

    function setUp() public {
        base = new ExitSourceBaseMock();
        assessment = new ExitAssessmentMock(address(base));
        source = new ConservativeExitImpairmentSource(address(base), address(assessment));
    }

    function test_constructorValidatesBothSourcesAndTheirBinding() public {
        assertEq(address(source.base()), address(base));
        assertEq(address(source.assessed()), address(assessment));
        vm.expectRevert(ConservativeExitImpairmentSource.ConservativeExit_ZeroOrCodelessSource.selector);
        new ConservativeExitImpairmentSource(address(0), address(assessment));
        vm.expectRevert(ConservativeExitImpairmentSource.ConservativeExit_ZeroOrCodelessSource.selector);
        new ConservativeExitImpairmentSource(address(base), address(0x1234));
        assessment.repoint(address(0x5678));
        vm.expectRevert(
            abi.encodeWithSelector(
                ConservativeExitImpairmentSource.ConservativeExit_AssessmentBaseMismatch.selector,
                address(base),
                address(0x5678)
            )
        );
        new ConservativeExitImpairmentSource(address(base), address(assessment));
    }

    function testFuzz_exitIgnoresAssessmentWhileFeeMarkNeverFallsBelowExit(uint128 pending, uint128 fee) public {
        base.set(pending, uint256(pending) + 100);
        assessment.set(0, fee);
        assertEq(source.pendingSeniorImpairment(), pending);
        assertEq(source.performanceFeeImpairment(), fee < pending ? pending : fee);
    }

    function test_repointUsesThisBooksGrossFeeMarkAndReadFailureIsExplicit() public {
        base.set(200, 400);
        assessment.repoint(address(0x5678));
        assertEq(source.performanceFeeImpairment(), 400);
        assessment.repoint(address(base));
        assessment.breakRead();
        assertEq(source.pendingSeniorImpairment(), 200);
        vm.expectRevert(ExitSourceBaseMock.Unreadable.selector);
        source.performanceFeeImpairment();
        base.breakRead();
        vm.expectRevert(ExitSourceBaseMock.Unreadable.selector);
        source.pendingSeniorImpairment();
    }
}
