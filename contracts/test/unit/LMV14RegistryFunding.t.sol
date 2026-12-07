// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CollateralFixture} from "../helpers/CollateralFixture.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Independent funded-book reference and exact three-dimension boundary cases.
contract LMV14RegistryFunding is CollateralFixture {
    struct BorrowerCase {
        uint256 fundedA;
        uint256 fundedB;
        uint256 principal;
        uint256 pendingA;
        uint256 pendingB;
        uint256 floor;
        uint16 limit;
    }

    function setUp() public override {
        super.setUp();
        vm.startPrank(admin);
        ICollateralRegistry.ClassParams memory p = registry.classParams(1);
        p.concentrationLimitBps = 10_000;
        registry.setClass(1, p);
        registry.setBorrowerLimit(3_000);
        registry.setStateLimit(10_000);
        registry.setConcentrationFloor(1_000e18);
        vm.stopPrank();
    }

    function _record(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 amount) internal {
        if (amount == 0) return;
        vm.prank(creditModule);
        registry.recordCapitalizedExposure(classId, borrowerId, stateId, amount);
    }

    function testFuzz_pendingAmountsCannotRelaxBorrowerAdmission(uint96[6] memory seeds, uint16 limitSeed) public {
        BorrowerCase memory c = BorrowerCase({
            fundedA: bound(seeds[0], 0, 100_000e18),
            fundedB: bound(seeds[1], 0, 100_000e18),
            principal: bound(seeds[2], 1, 100_000e18),
            pendingA: 0,
            pendingB: bound(seeds[4], 0, 100_000e18),
            floor: bound(seeds[5], 0, 100_000e18),
            limit: uint16(bound(limitSeed, 1, 10_000))
        });
        c.pendingA = c.principal + bound(seeds[3], 0, 100_000e18);
        vm.startPrank(admin);
        registry.setBorrowerLimit(c.limit);
        registry.setConcentrationFloor(c.floor);
        vm.stopPrank();
        _record(1, BORROWER_1, bytes32(0), c.fundedA + c.pendingA);
        _record(1, BORROWER_2, bytes32(0), c.fundedB + c.pendingB);
        ICollateralRegistry.PendingExposure memory p = ICollateralRegistry.PendingExposure({
            total: c.pendingA + c.pendingB,
            classAmount: c.pendingA + c.pendingB,
            borrowerAmount: c.pendingA,
            stateAmount: 0
        });
        uint256 numerator = c.fundedA + c.principal;
        uint256 base = Math.max(c.fundedA + c.fundedB + c.principal, c.floor);
        bool allowed = numerator * 10_000 <= base * c.limit;
        _checkReference(c.principal, p, numerator, c.limit, allowed);
        uint256 extra = 20 * (c.pendingB + 1);
        _record(1, BORROWER_2, bytes32(0), extra);
        p.total += extra;
        p.classAmount += extra;
        _checkReference(c.principal, p, numerator, c.limit, allowed);
        assertEq(registry.totalBookExposure(), c.fundedA + c.fundedB + c.pendingA + c.pendingB + extra);
    }

    function _checkReference(
        uint256 principal,
        ICollateralRegistry.PendingExposure memory p,
        uint256 numerator,
        uint16 limit,
        bool allowed
    ) internal {
        if (!allowed) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    ICollateralRegistry.Registry_BorrowerConcentrationExceeded.selector,
                    BORROWER_1,
                    numerator,
                    uint256(limit)
                )
            );
        }
        registry.checkFundingConcentration(1, BORROWER_1, bytes32(0), principal, p);
    }

    function _largePendingBook() internal returns (ICollateralRegistry.PendingExposure memory p) {
        _record(1, BORROWER_1, STATE_GA, 600e18);
        _record(2, BORROWER_2, bytes32(0), 10_000e18);
        p = ICollateralRegistry.PendingExposure(10_600e18, 600e18, 600e18, 600e18);
    }

    function test_classBoundaryIsInclusiveAndOneWeiAboveFails() public {
        ICollateralRegistry.PendingExposure memory p = _largePendingBook();
        vm.startPrank(admin);
        ICollateralRegistry.ClassParams memory params = registry.classParams(1);
        params.concentrationLimitBps = 4_000;
        registry.setClass(1, params);
        registry.setBorrowerLimit(10_000);
        vm.stopPrank();
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 400e18, p);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICollateralRegistry.Registry_ConcentrationExceeded.selector, uint256(1), 400e18 + 1, uint256(4_000)
            )
        );
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 400e18 + 1, p);
    }

    function test_stateBoundaryIsInclusiveAndOneWeiAboveFails() public {
        ICollateralRegistry.PendingExposure memory p = _largePendingBook();
        vm.startPrank(admin);
        registry.setBorrowerLimit(10_000);
        registry.setStateLimit(2_500);
        vm.stopPrank();
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 250e18, p);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICollateralRegistry.Registry_StateConcentrationExceeded.selector, STATE_GA, 250e18 + 1, uint256(2_500)
            )
        );
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 250e18 + 1, p);
    }

    function test_borrowerOverrideIsAppliedAtFunding() public {
        ICollateralRegistry.PendingExposure memory p = _largePendingBook();
        vm.prank(admin);
        registry.setBorrowerLimitOverride(BORROWER_1, 1_000);
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 100e18, p);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICollateralRegistry.Registry_BorrowerConcentrationExceeded.selector,
                BORROWER_1,
                100e18 + 1,
                uint256(1_000)
            )
        );
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 100e18 + 1, p);
    }

    function test_inconsistentPendingSubtractionsFailByName() public {
        _record(1, BORROWER_1, STATE_GA, 100e18);
        for (uint256 which; which < 8; ++which) {
            ICollateralRegistry.PendingExposure memory p =
                ICollateralRegistry.PendingExposure(100e18, 100e18, 100e18, 100e18);
            uint256 invalid = which < 4 ? 100e18 + 1 : 0;
            if (which % 4 == 0) p.total = invalid;
            else if (which % 4 == 1) p.classAmount = invalid;
            else if (which % 4 == 2) p.borrowerAmount = invalid;
            else p.stateAmount = invalid;
            vm.expectRevert(ICollateralRegistry.Registry_InvalidPendingExposure.selector);
            registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 1, p);
        }
    }

    function test_unknownAndInactiveClassesKeepTheirErrors() public {
        ICollateralRegistry.PendingExposure memory p;
        vm.expectRevert(abi.encodeWithSelector(ICollateralRegistry.Registry_UnknownClass.selector, uint256(6)));
        registry.checkFundingConcentration(6, BORROWER_1, STATE_GA, 0, p);
        ICollateralRegistry.ClassParams memory params = registry.classParams(1);
        params.active = false;
        vm.prank(admin);
        registry.setClass(1, params);
        vm.expectRevert(abi.encodeWithSelector(ICollateralRegistry.Registry_ClassInactive.selector, uint256(1)));
        registry.checkFundingConcentration(1, BORROWER_1, STATE_GA, 0, p);
    }
}
