// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {IDefaultManager} from "../../src/interfaces/IDefaultManager.sol";
import {IMintRedeemController} from "../../src/interfaces/IMintRedeemController.sol";
import {ICuratorModule} from "../../src/interfaces/ICuratorModule.sol";
import {IPointsModule} from "../../src/interfaces/IPointsModule.sol";
import {Config} from "../../src/libraries/Config.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {Vm} from "forge-std/Vm.sol";

contract FeeCheckpointReentryPoints {
    DefaultManager private immutable MANAGER;
    uint256 public attempts;
    bool public reentered;
    bytes4 public refusal;

    constructor(DefaultManager manager) {
        MANAGER = manager;
    }

    function onSharesTransfer(address, address, uint256) external {
        ++attempts;
        (bool ok, bytes memory output) = address(MANAGER).call(abi.encodeCall(MANAGER.drawForSeniorExit, (1)));
        reentered = ok;
        if (output.length >= 4) refusal = bytes4(output);
    }
}

/// @dev Post-fix financial regression tests; old counterexample remains outside this suite.
contract SeniorExitFeeCheckpointRegression is CreditLayerFixture {
    uint256 private constant FILM = Config.CLASS_FILM_TAX_CREDITS;
    uint256 private constant CAPITAL = 200_000e18;
    uint256 private constant PRINCIPAL = 500_000e18;
    uint256 private constant EXIT = 100_000e18;

    function setUp() public override {
        super.setUp();
        _postFirstLoss(anchorCurator, FILM, CAPITAL);
    }

    function test_FeeExit_managementOnlyEqualsAtomicExplicitCheckpoint() public {
        _prepareExit(false);
        _assertAutomaticMatchesExplicit();
    }

    function test_FeeExit_pendingPerformanceEqualsAtomicExplicitCheckpoint() public {
        _prepareExit(true);
        _assertAutomaticMatchesExplicit();
    }

    function test_FeeExit_healthyProductionPointsObserveFeeMint() public {
        _prepareExit(true);
        PointsModule points = PointsModule(
            address(
                new ERC1967Proxy(
                    address(new PointsModule()),
                    abi.encodeCall(
                        PointsModule.initialize, (admin, admin, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        vm.prank(admin);
        vault.setPointsModule(address(points));
        uint256 feeBefore = vault.balanceOf(feeRecipient);
        uint256 poolBefore = curator.poolBalance(FILM);
        uint256 snapshot = vm.snapshotState();
        vault.accrueFees();
        uint256 expectedMint = vault.balanceOf(feeRecipient) - feeBefore;
        vm.revertToStateAndDelete(snapshot);
        assertGt(expectedMint, 0);
        vm.expectCall(
            address(points), abi.encodeCall(IPointsModule.onSharesTransfer, (address(0), feeRecipient, expectedMint))
        );
        vm.recordLogs();
        vm.prank(alice);
        uint256 received = controller.redeem(EXIT, 0, block.timestamp);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 failedHook = keccak256("PointsHookFailed(address,address,uint256)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics.length != 0) {
                assertTrue(logs[i].topics[0] != failedHook, "healthy production callback must not fail open");
            }
        }
        assertGt(received, 0);
        assertGt(vault.balanceOf(feeRecipient), feeBefore, "fee checkpoint genuinely mints shares");
        (uint256 tracked,) = points.trackedBalances(feeRecipient);
        assertEq(tracked, 0, "production points deliberately excludes the protocol-exempt fee recipient");
        assertLt(curator.poolBalance(FILM), poolBefore, "real exit must still draw junior capital");
        assertEq(vault.lastFeeAccrual(), block.timestamp);
    }

    function test_FeeExit_feeHookCannotReenterDefaultManager() public {
        _prepareExit(true);
        FeeCheckpointReentryPoints points = new FeeCheckpointReentryPoints(defaultManager);
        vm.prank(admin);
        vault.setPointsModule(address(points));
        vm.prank(alice);
        uint256 received = controller.redeem(EXIT, 0, block.timestamp);
        assertGt(received, 0);
        assertGt(points.attempts(), 0, "fee mint actually exercised callback");
        assertFalse(points.reentered());
        assertEq(points.refusal(), ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        assertEq(vault.lastFeeAccrual(), block.timestamp);
    }

    function test_FeeExit_unauthorizedCallerCannotCheckpointOrDraw() public {
        _prepareExit(true);
        uint64 clockBefore = vault.lastFeeAccrual();
        uint256 feesBefore = vault.balanceOf(feeRecipient);
        uint256 poolBefore = curator.poolBalance(FILM);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IDefaultManager.DefaultManager_ExitDrawCallerNotController.selector, alice)
        );
        defaultManager.drawForSeniorExit(EXIT);
        assertEq(vault.lastFeeAccrual(), clockBefore);
        assertEq(vault.balanceOf(feeRecipient), feesBefore);
        assertEq(curator.poolBalance(FILM), poolBefore);
    }

    function test_FeeExit_downstreamSlippageRollsBackFeeAndJuniorDraw() public {
        _prepareExit(true);
        uint64 clockBefore = vault.lastFeeAccrual();
        uint256 feesBefore = vault.balanceOf(feeRecipient);
        uint256 poolBefore = curator.poolBalance(FILM);
        uint256 supplyBefore = controller.totalUSDfr();
        uint256 holderBefore = usdfr.balanceOf(alice);
        uint256 prepaidBefore = reserves.exitPrepaidAbsorption();
        uint256 revisionBefore = defaultManager.impairmentRevision();
        vm.prank(alice);
        vm.expectPartialRevert(IMintRedeemController.Controller_SlippageExceeded.selector);
        controller.redeem(EXIT, type(uint256).max, block.timestamp);
        assertEq(vault.lastFeeAccrual(), clockBefore);
        assertEq(vault.balanceOf(feeRecipient), feesBefore);
        assertEq(curator.poolBalance(FILM), poolBefore);
        assertEq(controller.totalUSDfr(), supplyBefore);
        assertEq(usdfr.balanceOf(alice), holderBefore);
        assertEq(reserves.exitPrepaidAbsorption(), prepaidBefore);
        assertEq(defaultManager.impairmentRevision(), revisionBefore);
    }

    function test_FeeExit_zeroDrawRetainsExistingSpecificRevertAndRollsBackFees() public {
        _prepareExit(true);
        uint64 clockBefore = vault.lastFeeAccrual();
        uint256 feesBefore = vault.balanceOf(feeRecipient);
        uint256 poolBefore = curator.poolBalance(FILM);
        vm.prank(address(controller));
        vm.expectRevert(ICuratorModule.Curator_ZeroAmount.selector);
        defaultManager.drawForSeniorExit(0);
        assertEq(vault.lastFeeAccrual(), clockBefore);
        assertEq(vault.balanceOf(feeRecipient), feesBefore);
        assertEq(curator.poolBalance(FILM), poolBefore);
    }

    function _prepareExit(bool donateProfit) private {
        _mintUSDfrTo(alice, 1_000_000e18);
        _mintUSDfrTo(bob, 1_000_000e18);
        vm.startPrank(bob);
        usdfr.approve(address(vault), 500_000e18);
        vault.deposit(500_000e18, bob);
        vm.stopPrank();
        uint256 id = _originateFilm(BORROWER_1, STATE_GA, PRINCIPAL);
        _fundFacility(id, PRINCIPAL);
        vm.prank(admin);
        vault.setManagementFee(200);
        _attestDefault(id);
        vm.prank(servicer);
        defaultManager.declareDefault(id, FILM_REF);
        if (donateProfit) {
            _mintUSDfrTo(bob, 600_000e18);
            vm.prank(bob);
            usdfr.transfer(address(vault), 600_000e18);
        }
        vm.prank(admin);
        reserves.recognizePrincipalImpairment(id, 100_000e18, keccak256("FeeExit-existing-real-mark"));
        vm.warp(block.timestamp + 30 days);
        assertLt(vault.lastFeeAccrual(), block.timestamp, "management fees genuinely pending");
    }

    function _assertAutomaticMatchesExplicit() private {
        uint256 snapshot = vm.snapshotState();
        uint256 poolBefore = curator.poolBalance(FILM);
        uint256 feesBefore = vault.balanceOf(feeRecipient);
        vault.accrueFees();
        vm.prank(alice);
        uint256 explicitCash = controller.redeem(EXIT, 0, block.timestamp);
        vault.accrueFees();
        uint256 explicitFees = vault.balanceOf(feeRecipient);
        assertGt(explicitFees, feesBefore, "non-vacuity: explicit pre-draw checkpoint earns actual fees");
        uint256 explicitFeeAssets = vault.convertToAssets(explicitFees);
        uint256 explicitPool = curator.poolBalance(FILM);
        uint256 explicitPrepaid = reserves.exitPrepaidAbsorption();
        uint256 explicitRevision = defaultManager.impairmentRevision();
        uint256 explicitSupply = vault.totalSupply();
        uint256 explicitHwm = vault.highWaterMark();
        vm.revertToStateAndDelete(snapshot);

        vm.prank(alice);
        uint256 automaticCash = controller.redeem(EXIT, 0, block.timestamp);
        assertEq(vault.lastFeeAccrual(), block.timestamp, "draw atomically checkpoints before moving junior capital");
        vault.accrueFees();
        assertLt(curator.poolBalance(FILM), poolBefore, "non-vacuity: actual layer-one draw");
        assertEq(automaticCash, explicitCash, "holder cash must match explicit pre-checkpoint");
        assertEq(vault.balanceOf(feeRecipient), explicitFees, "exact fee shares must be ordering independent");
        assertEq(vault.convertToAssets(vault.balanceOf(feeRecipient)), explicitFeeAssets, "exact fee claim must agree");
        assertEq(curator.poolBalance(FILM), explicitPool, "junior allocation remains exact");
        assertEq(reserves.exitPrepaidAbsorption(), explicitPrepaid);
        assertEq(defaultManager.impairmentRevision(), explicitRevision);
        assertEq(vault.totalSupply(), explicitSupply);
        assertEq(vault.highWaterMark(), explicitHwm);
    }
}
