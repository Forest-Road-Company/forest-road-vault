// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {Config} from "../../src/libraries/Config.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {LossProtectionLib} from "../../src/libraries/LossProtectionLib.sol";
import {IDefaultManager} from "../../src/interfaces/IDefaultManager.sol";
import {IsUSDfr} from "../../src/interfaces/IsUSDfr.sol";

contract ForgedProtectionRecord {
    uint256 public cumulativeProtectedCapital = type(uint128).max;

    function sync(IsUSDfr vault, address controller) external {
        vault.syncProtectedCapital(controller);
    }

    function hasRole(bytes32, address) external pure returns (bool) {
        return true;
    }
}

contract LMV18ProtectionBasisTest is CreditLayerFixture {
    function _prepareLoss(uint256 curatorAmount, uint256 backstopAmount) internal returns (uint256 id) {
        _mintUSDfrTo(alice, 2_000_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 1_000_000e18);
        vault.deposit(1_000_000e18, alice);
        vm.stopPrank();
        if (curatorAmount != 0) _postFirstLoss(anchorCurator, Config.CLASS_FILM_TAX_CREDITS, curatorAmount);
        if (backstopAmount != 0) {
            _mintUSDfrTo(bob, backstopAmount);
            vm.prank(bob);
            usdfr.transfer(address(backstopMock), backstopAmount);
        }
        id = _originateFilm(BORROWER_1, STATE_GA, 400_000e18);
        _fundFacility(id, 400_000e18);
        _attestDefault(id);
        vm.prank(servicer);
        defaultManager.declareDefault(id, FILM_REF);
    }

    function _donate(uint256 amount) internal {
        vm.prank(alice);
        usdfr.transfer(address(vault), amount);
    }

    function _basisIncrement(uint256 protected, uint256 supply) private view returns (uint256) {
        return Math.mulDiv(protected, 10 ** vault.decimals(), supply + 1e6, Math.Rounding.Ceil);
    }

    function test_consumedProtectionCannotBecomeDelayedFeeProfit() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        _realizeLoss(id, 400_000e18, bytes32(0));
        (, uint256 first) = vault.accrueFees();
        assertEq(first, 0, "immediate checkpoint alone misses the delayed case");
        _donate(450_000e18);
        uint256 assets = vault.redemptionTotalAssets();
        uint256 effectiveSupply = vault.totalSupply() + 1e6;
        uint256 hurdle = Math.mulDiv(vault.highWaterMark(), effectiveSupply, 10 ** vault.decimals(), Math.Rounding.Ceil);
        uint256 profit = assets + 1 - hurdle;
        uint256 feeAssets = profit * vault.performanceFeeBps() / 10_000;
        uint256 expectedShares = Math.mulDiv(feeAssets, effectiveSupply, assets + 1 - feeAssets);
        uint256 beforeFee = vault.balanceOf(feeRecipient);
        (, uint256 performanceShares) = vault.accrueFees();
        assertEq(performanceShares, expectedShares, "exact independently computed fee shares");
        assertEq(vault.balanceOf(feeRecipient) - beforeFee, performanceShares);
        // True investment profit = 450k earned less the 400k gross loan loss. The
        // only fee residue is the upward-rounded HWM's exact asset-unit granularity.
        assertLe(feeAssets, 5_000e18);
        uint256 oneRateUnitInAssets = (effectiveSupply + 10 ** vault.decimals() - 1) / 10 ** vault.decimals();
        assertLe(5_000e18 - feeAssets, oneRateUnitInAssets);
        (, uint256 repeated) = vault.accrueFees();
        assertEq(repeated, 0, "same-state replay minted more performance fees");
    }

    function testFuzz_exactProtectedBasisAndSupply(uint64 curatorSeed, uint64 backstopSeed) public {
        uint256 c = bound(curatorSeed, 0, 400_000e6) * 1e12;
        uint256 b = bound(backstopSeed, 0, 400_000e6) * 1e12;
        uint256 protected = c + b > 400_000e18 ? 400_000e18 : c + b;
        uint256 id = _prepareLoss(c, b);
        uint256 hwm = vault.highWaterMark();
        uint256 shares = vault.totalSupply();
        uint256 assets = vault.totalAssets();
        uint256 supply = usdfr.totalSupply();
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertEq(defaultManager.cumulativeProtectedCapital(), protected);
        assertEq(vault.highWaterMark(), hwm + _basisIncrement(protected, shares));
        assertEq(vault.totalSupply(), shares, "protection must not issue or burn shares");
        assertEq(vault.totalAssets(), assets - (400_000e18 - protected));
        assertEq(usdfr.totalSupply(), supply - 400_000e18);
        assertTrue(controller.backingInvariantHolds());
        (, uint256 fee) = vault.accrueFees();
        assertEq(fee, 0);
    }

    function test_partialWriteoffsCreditEachConsumedDollarOnce() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        uint256 hwm = vault.highWaterMark();
        uint256 supply = vault.totalSupply();
        _realizeLoss(id, 125_000e18, bytes32(0));
        assertEq(defaultManager.cumulativeProtectedCapital(), 125_000e18);
        assertEq(vault.highWaterMark(), hwm + _basisIncrement(125_000e18, supply));
        uint256 middle = vault.highWaterMark();
        _realizeLoss(id, 275_000e18, bytes32(0));
        assertEq(defaultManager.cumulativeProtectedCapital(), 250_000e18);
        assertEq(vault.highWaterMark(), middle + _basisIncrement(125_000e18, supply));
        vm.prank(address(defaultManager));
        vault.syncProtectedCapital(address(controller));
        assertEq(vault.highWaterMark(), middle + _basisIncrement(125_000e18, supply), "counter replay credited twice");
    }

    function test_unusedCapacityAndCureDoNotCreditConsumedCapital() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        assertEq(defaultManager.cumulativeProtectedCapital(), 0);
        assertEq(reserves.deployedTo(id), 400_000e18);
        uint256 hwm = vault.highWaterMark();
        vm.prank(address(defaultManager));
        vault.syncProtectedCapital(address(controller));
        assertEq(vault.highWaterMark(), hwm);
    }

    function test_prepaidProtectionIsCreditedAtRealizationOnly() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        vm.prank(admin);
        reserves.recognizePrincipalImpairment(id, 400_000e18, keccak256("LMV18 prepaid principal fact"));
        vm.prank(alice);
        controller.redeem(500_000e18, 0, block.timestamp);
        uint256 prepaid = reserves.exitPrepaidAbsorption();
        assertGt(prepaid, 0);
        assertEq(defaultManager.cumulativeProtectedCapital(), 0, "prepayment cannot credit an unreleased fee mark");
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertEq(
            defaultManager.cumulativeProtectedCapital(), 250_000e18, "prepaid plus fresh capital must be counted once"
        );
        assertEq(reserves.exitPrepaidAbsorption(), 0);
        assertTrue(controller.backingInvariantHolds());
    }

    function test_newEntrantCarriesCapitalHurdleWithoutPayingOldFee() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        _realizeLoss(id, 400_000e18, bytes32(0));
        uint256 supply = vault.totalSupply();
        uint256 oldHurdle = Math.mulDiv(vault.highWaterMark(), supply + 1e6, 10 ** vault.decimals(), Math.Rounding.Ceil);
        _mintUSDfrTo(bob, 100_000e18);
        vm.startPrank(bob);
        usdfr.approve(address(vault), 100_000e18);
        vault.deposit(100_000e18, bob);
        vm.stopPrank();
        uint256 newHurdle =
            Math.mulDiv(vault.highWaterMark(), vault.totalSupply() + 1e6, 10 ** vault.decimals(), Math.Rounding.Ceil);
        assertGe(newHurdle, oldHurdle + 100_000e18);
        _donate(400_000e18);
        (, uint256 fee) = vault.accrueFees();
        assertEq(fee, 0, "recovering the gross investment loss must not fee junior capital");
    }

    function test_ordinaryAndFeeOnlyActorsCannotForgeCapital() public {
        ForgedProtectionRecord fake = new ForgedProtectionRecord();
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, Roles.FEE_ACCOUNTING_ROLE
            )
        );
        vm.prank(alice);
        vault.syncProtectedCapital(address(controller));
        vm.prank(admin);
        vault.grantRole(Roles.FEE_ACCOUNTING_ROLE, address(fake));
        vm.expectRevert(
            abi.encodeWithSelector(
                IsUSDfr.SUSDfr_InvalidLossProtectionSource.selector, address(fake), address(controller)
            )
        );
        fake.sync(vault, address(controller));
        vm.expectRevert(
            abi.encodeWithSelector(IsUSDfr.SUSDfr_InvalidLossProtectionSource.selector, address(fake), address(fake))
        );
        fake.sync(vault, address(fake));
        assertEq(vault.highWaterMark(), 1e18);
    }

    function test_counterRegressionFailsClosedWithoutChangingBasis() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        _realizeLoss(id, 400_000e18, bytes32(0));
        uint256 hwm = vault.highWaterMark();
        vm.store(
            address(defaultManager), 0xf64a7ee24f8409b017a7c1aebfd9f66f7a715ea2eb41b4abdf03dba6bd218a00, bytes32(0)
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IsUSDfr.SUSDfr_LossProtectionCounterDecreased.selector,
                address(defaultManager),
                uint256(250_000e18),
                uint256(0)
            )
        );
        vm.prank(address(defaultManager));
        vault.syncProtectedCapital(address(controller));
        assertEq(vault.highWaterMark(), hwm);
    }

    function test_emptySupplyCannotGiveFutureInvestorsOldProtectionCredit() public {
        _mintUSDfrTo(alice, 1_000_000e18);
        _postFirstLoss(anchorCurator, Config.CLASS_FILM_TAX_CREDITS, 400_000e18);
        uint256 id = _originateFilm(BORROWER_1, STATE_GA, 400_000e18);
        _fundFacility(id, 400_000e18);
        _attestDefault(id);
        vm.prank(servicer);
        defaultManager.declareDefault(id, FILM_REF);
        uint256 hwm = vault.highWaterMark();
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertEq(vault.totalSupply(), 0);
        assertEq(vault.highWaterMark(), hwm);
        assertEq(defaultManager.cumulativeProtectedCapital(), 400_000e18);
        vm.startPrank(alice);
        usdfr.approve(address(vault), 100_000e18);
        vault.deposit(100_000e18, alice);
        vm.stopPrank();
        hwm = vault.highWaterMark();
        vm.prank(address(defaultManager));
        vault.syncProtectedCapital(address(controller));
        assertEq(vault.highWaterMark(), hwm, "empty-supply record was replayed for new investors");
    }

    function test_managementDilutionUsesActualPostCheckpointSupplyForCredit() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        vm.prank(admin);
        vault.setManagementFee(100);
        vm.warp(block.timestamp + 365 days);
        vault.accrueFees();
        uint256 hwm = vault.highWaterMark();
        uint256 supply = vault.totalSupply();
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertEq(vault.highWaterMark(), hwm + _basisIncrement(250_000e18, supply));
    }

    function test_oneTimeLegacyCreditAddsOnlyHistoricalDeltaWithoutMintingFees() public {
        uint256 id = _prepareLoss(100_000e18, 150_000e18);
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertTrue(defaultManager.protectedCapitalBasisInitialized());
        // Historical proxies have a zero appended flag. Keep already recorded prospective
        // protection to prove that a late migration adds its delta rather than overwriting it.
        vm.store(
            address(defaultManager),
            bytes32(uint256(0xf64a7ee24f8409b017a7c1aebfd9f66f7a715ea2eb41b4abdf03dba6bd218a00) + 2),
            bytes32(0)
        );
        assertFalse(defaultManager.protectedCapitalBasisInitialized());
        uint256 capital = 2_222_222_222_220;
        uint256 hwm = vault.highWaterMark();
        uint256 supply = vault.totalSupply();
        uint256 assetSupply = usdfr.totalSupply();
        uint256 balance = vault.totalAssets();
        bytes32 evidence = keccak256("canonical historical junior-protection reconciliation");
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, bytes32(0))
        );
        vm.prank(alice);
        defaultManager.initializeProtectedCapitalBasis(capital, evidence);
        vm.expectRevert(IDefaultManager.DefaultManager_ZeroEvidenceHash.selector);
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(capital, bytes32(0));
        vm.prank(admin);
        vault.revokeRole(Roles.FEE_ACCOUNTING_ROLE, address(defaultManager));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                address(defaultManager),
                Roles.FEE_ACCOUNTING_ROLE
            )
        );
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(capital, evidence);
        assertFalse(defaultManager.protectedCapitalBasisInitialized(), "failed vault sync consumed migration flag");
        assertEq(defaultManager.cumulativeProtectedCapital(), 250_000e18, "failed migration changed counter");
        assertEq(vault.highWaterMark(), hwm);
        vm.prank(admin);
        vault.grantRole(Roles.FEE_ACCOUNTING_ROLE, address(defaultManager));
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(capital, evidence);
        assertTrue(defaultManager.protectedCapitalBasisInitialized());
        assertEq(defaultManager.cumulativeProtectedCapital(), 250_000e18 + capital);
        assertEq(vault.highWaterMark(), hwm + _basisIncrement(capital, supply));
        assertEq(vault.totalSupply(), supply);
        assertEq(usdfr.totalSupply(), assetSupply);
        assertEq(vault.totalAssets(), balance);
        vm.expectRevert(LossProtectionLib.LossProtection_HistoricalAlreadyInitialized.selector);
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(capital, evidence);
    }

    function test_freshDeploymentsSealZeroHistoryAndRejectLaterHistoricalCredits() public {
        assertTrue(defaultManager.protectedCapitalBasisInitialized());
        vm.expectRevert(LossProtectionLib.LossProtection_HistoricalAlreadyInitialized.selector);
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(1e18, keccak256("not a legacy proxy"));
        assertEq(defaultManager.cumulativeProtectedCapital(), 0);
    }

    function test_zeroHistoricalCreditConsumesOnlyTheFlagAndNoVaultOperation() public {
        vm.store(
            address(defaultManager),
            bytes32(uint256(0xf64a7ee24f8409b017a7c1aebfd9f66f7a715ea2eb41b4abdf03dba6bd218a00) + 2),
            bytes32(0)
        );
        vm.prank(admin);
        vault.revokeRole(Roles.FEE_ACCOUNTING_ROLE, address(defaultManager));
        vm.prank(admin);
        defaultManager.initializeProtectedCapitalBasis(0, keccak256("independently verified zero history"));
        assertTrue(defaultManager.protectedCapitalBasisInitialized());
        assertEq(defaultManager.cumulativeProtectedCapital(), 0);
        assertEq(vault.highWaterMark(), 1e18);
    }

    function test_seniorOnlyLossCreatesNoProtectionCredit() public {
        uint256 id = _prepareLoss(0, 0);
        uint256 hwm = vault.highWaterMark();
        _realizeLoss(id, 400_000e18, bytes32(0));
        assertEq(defaultManager.cumulativeProtectedCapital(), 0);
        assertEq(vault.highWaterMark(), hwm);
        assertEq(vault.totalAssets(), 600_000e18);
    }
}
