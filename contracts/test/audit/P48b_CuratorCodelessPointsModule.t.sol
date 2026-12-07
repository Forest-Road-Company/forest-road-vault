// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IPointsModule} from "../../src/interfaces/IPointsModule.sol";
import {Config} from "../../src/libraries/Config.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";

/// @dev Control module: a real contract that does nothing.
contract NoopCuratorPoints is IPointsModule {
    function onSharesTransfer(address, address, uint256) external pure {}
    function onUSDfrTransfer(address, address, uint256) external pure {}
    function onCuratorStakeChange(address, uint256, uint256) external pure {}
    function onCuratorLoss(uint256, uint256, uint256) external pure {}
}

/// @title P-48b — refuse codeless installs and keep legacy observer failures non-financial.
/// @notice The historical setter discriminator remains. Bounded low-level observer calls now
///         also tolerate code disappearing from a previously configured legacy module. The old
///         hazard pins are intentionally replaced by exact capital/accounting regressions.
contract P48bCuratorCodelessPointsModuleTest is CreditLayerFixture {
    uint256 internal constant FILM = Config.CLASS_FILM_TAX_CREDITS;

    /// @dev Reach the bricked state through the ERC-7201 slot rather than the setter, so the
    ///      hazard pins below stay GREEN after a fix (the setter then refuses this address —
    ///      which is the discriminator's job to assert, not theirs).
    function _storeCuratorPoints(address module) internal {
        bytes32 base =
            keccak256(abi.encode(uint256(keccak256("forestroad.storage.CuratorModule")) - 1)) & ~bytes32(uint256(0xff));
        for (uint256 i = 0; i < 24; ++i) {
            bytes32 slot = bytes32(uint256(base) + i);
            bytes32 before = vm.load(address(curator), slot);
            vm.store(address(curator), slot, bytes32(uint256(uint160(module))));
            if (curator.pointsModule() == module) return;
            vm.store(address(curator), slot, before);
        }
        revert("could not locate the curator points-module slot");
    }

    /// @notice ⚠ THE DISCRIMINATOR — the only test here expected to flip. Mechanism-agnostic:
    ///         asserts only that the install FAILS, so any correct remedy satisfies it.
    ///         Paired with `test_P48b_control_theSetterStillAcceptsARealContractAndZero`, which
    ///         is green in BOTH arms and rules out "refuse every module".
    function test_P48b_DISCRIMINATOR_theCuratorSetterMustRefuseACodelessModule() public {
        address eoa = makeAddr("codeless-curator-points");
        assertEq(eoa.code.length, 0, "precondition: the address really is codeless");

        vm.prank(admin);
        (bool installed,) = address(curator).call(abi.encodeWithSignature("setPointsModule(address)", eoa));

        assertFalse(installed, "the curator module must refuse a codeless points module, as USDfr does");
        assertEq(curator.pointsModule(), address(0), "and must not have installed it");
    }

    /// @notice CONTROL — green in BOTH arms: a real contract and zero must still be accepted.
    function test_P48b_control_theSetterStillAcceptsARealContractAndZero() public {
        NoopCuratorPoints real = new NoopCuratorPoints();
        vm.prank(admin);
        curator.setPointsModule(address(real));
        assertEq(curator.pointsModule(), address(real), "a real contract module must still install");

        vm.prank(admin);
        curator.setPointsModule(address(0));
        assertEq(curator.pointsModule(), address(0), "clearing to zero must still be permitted");
    }

    function test_P48b_legacyCodelessModuleCannotBlockFundedPosting() public {
        // Baseline: posting works before the module is installed.
        _postFirstLoss(anchorCurator, FILM, 100_000e18);

        _storeCuratorPoints(makeAddr("codeless-curator-points"));

        // The historical boolean-only hazard pin had no new funds/allowance and could fail
        // before reaching its observer. Establish both to test the actual notification path.
        _mintUSDfrTo(anchorCurator, 1_000e18);
        vm.prank(anchorCurator);
        usdfr.approve(address(curator), 1_000e18);

        vm.prank(anchorCurator);
        (bool ok,) =
            address(curator).call(abi.encodeWithSignature("postFirstLoss(uint256,uint256)", FILM, uint256(1_000e18)));

        assertTrue(ok);
        assertEq(curator.postedOf(FILM, anchorCurator), 101_000e18);
        assertEq(curator.poolBalance(FILM), 101_000e18);
        assertEq(usdfr.balanceOf(address(curator)), 101_000e18);
    }

    function test_P48b_legacyCodelessModuleCannotBlockWithdrawal() public {
        _postFirstLoss(anchorCurator, FILM, 100_000e18);

        _storeCuratorPoints(makeAddr("codeless-curator-points"));
        uint256 before = usdfr.balanceOf(anchorCurator);

        vm.prank(anchorCurator);
        (bool ok,) = address(curator).call(
            abi.encodeWithSignature("withdrawFirstLoss(uint256,uint256)", FILM, uint256(1_000e18))
        );

        assertTrue(ok);
        assertEq(usdfr.balanceOf(anchorCurator) - before, 1_000e18);
        assertEq(curator.postedOf(FILM, anchorCurator), 99_000e18);
        assertEq(curator.poolBalance(FILM), 99_000e18);
    }

    function test_P48b_legacyCodelessModuleCannotBlockCascadeAbsorption() public {
        _postFirstLoss(anchorCurator, FILM, 100_000e18);

        _storeCuratorPoints(makeAddr("codeless-curator-points"));
        uint256 before = usdfr.balanceOf(address(defaultManager));

        vm.prank(address(defaultManager));
        (bool ok,) =
            address(curator).call(abi.encodeWithSignature("absorbLoss(uint256,uint256)", FILM, uint256(10_000e18)));

        assertTrue(ok);
        assertEq(usdfr.balanceOf(address(defaultManager)) - before, 10_000e18);
        assertEq(curator.poolBalance(FILM), 90_000e18);
        assertEq(usdfr.balanceOf(address(curator)), 90_000e18);
    }

    /// @notice CONTROL — a REAL contract module leaves every path above working, so the failures
    ///         are caused by CODELESSNESS and not by installing a module, nor by the fixture.
    function test_P48b_control_aRealModuleLeavesEveryPathWorking() public {
        _postFirstLoss(anchorCurator, FILM, 100_000e18);

        // Deploy FIRST: `new` is itself a call and would consume the prank, leaving
        // `setPointsModule` to be sent by the test contract (which holds no admin role).
        NoopCuratorPoints real = new NoopCuratorPoints();
        vm.prank(admin);
        curator.setPointsModule(address(real));

        _postFirstLoss(anchorCurator, FILM, 1_000e18);

        vm.prank(anchorCurator);
        curator.withdrawFirstLoss(FILM, 1_000e18);

        vm.prank(address(defaultManager));
        (uint256 absorbed,) = curator.absorbLoss(FILM, 10_000e18);
        assertGt(absorbed, 0, "the cascade absorb leg works with a real module installed");
    }
}
