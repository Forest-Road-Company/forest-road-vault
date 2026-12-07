// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";
import {SettlementLiquidityLib} from "../../src/libraries/SettlementLiquidityLib.sol";
import {Config} from "../../src/libraries/Config.sol";

contract LMV09BudgetAccountingTest is TokenLayerFixture {
    bytes32 private constant ELIGIBLE = 0xd516499f8a4962dbaae5e8b618f43de5cd13920aac17c23e539a65240121de00;

    struct Lot {
        uint256 at;
        uint256 units;
    }

    function _receipt(uint256 units) private {
        usdc.mint(borrower, units);
        vm.prank(borrower);
        usdc.approve(address(reserves), units);
        vm.prank(creditModule);
        reserves.recordPayment(0, borrower, units, 0);
    }

    function _mint(uint256 units) private {
        usdc.mint(alice, units);
        _mintUSDfr(alice, units);
    }

    function testFuzz_independentCashLotsAcrossTimeReceiptsMintsAndOutflows(uint256 seed) public {
        Lot[] memory lots = new Lot[](32);
        uint256 count;
        uint256 idle;
        for (uint256 i; i < 32; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 units = 1 + (seed >> 8) % 1_000_000;
            uint256 action = seed % 5;
            if (action == 0) {
                _mint(units);
                lots[count++] = Lot(block.timestamp, units);
                idle += units;
            } else if (action == 1) {
                _receipt(units);
                idle += units;
            } else if (action == 2) {
                usdc.mint(bob, units);
                vm.prank(bob);
                usdc.approve(address(reserves), units);
                vm.prank(bob);
                reserves.recapitalize(units);
                idle += units;
            } else if (action == 3 && usdfr.balanceOf(alice) >= 1e12) {
                uint256 owned = usdfr.balanceOf(alice) / 1e12;
                units = units > owned ? owned : units;
                vm.prank(alice);
                assertEq(controller.redeem(units * 1e12, 0, block.timestamp), units);
                idle -= units;
                uint256 cancel = units;
                // Deliberately simple independent linear-lot reference; no checkpoint,
                // prefix search, logical truncation or contract qualification getter is reused.
                for (uint256 j = count; j != 0 && cancel != 0;) {
                    --j;
                    if (block.timestamp >= lots[j].at + Config.DEFAULT_REDEEM_COOLDOWN) continue;
                    uint256 take = cancel < lots[j].units ? cancel : lots[j].units;
                    lots[j].units -= take;
                    cancel -= take;
                }
            } else if (action == 4) {
                vm.warp(block.timestamp + seed % 5 days);
            }
            uint256 pending;
            for (uint256 j; j < count; ++j) {
                if (block.timestamp < lots[j].at + Config.DEFAULT_REDEEM_COOLDOWN) pending += lots[j].units;
            }
            assertLe(pending, idle);
            assertEq(reserves.idleUSDC(), idle);
            uint256 qualified = (idle - pending) * 1e12;
            assertEq(reserves.settlementLiquidity(), qualified);
            (bool ready, uint256 tracked) = reserves.settlementLiquidityStatus();
            assertTrue(ready);
            assertEq(tracked, qualified);
            assertTrue(controller.backingInvariantHolds());
        }
    }

    function test_primaryMaturesAtExactCooldownAndRoundTripCannotResetOlderCashAge() public {
        uint256 first = block.timestamp;
        _mint(100e6);
        assertEq(reserves.settlementLiquidity(), 0);
        vm.warp(first + Config.DEFAULT_REDEEM_COOLDOWN - 1);
        _mint(500e6);
        vm.prank(alice);
        controller.redeem(500e18, 0, block.timestamp);
        assertEq(reserves.settlementLiquidity(), 0);
        vm.warp(first + Config.DEFAULT_REDEEM_COOLDOWN);
        assertEq(reserves.settlementLiquidity(), 100e18);
    }

    function test_partialNewestCancellationPreservesBothOlderTimestamps() public {
        uint256 start = block.timestamp;
        _mint(100e6);
        vm.warp(start + 1 days);
        _mint(200e6);
        vm.prank(alice);
        controller.redeem(50e18, 0, block.timestamp);
        vm.warp(start + Config.DEFAULT_REDEEM_COOLDOWN);
        assertEq(reserves.settlementLiquidity(), 100e18);
        vm.warp(start + 1 days + Config.DEFAULT_REDEEM_COOLDOWN);
        assertEq(reserves.settlementLiquidity(), 250e18);
    }

    function test_largeTailCancellationHasLogarithmicWorkAndDiscardedSlotsAreOverwritten() public {
        for (uint256 i; i < 256; ++i) {
            _mint(1e6);
            vm.warp(block.timestamp + 1);
        }
        uint256 gasBefore = gasleft();
        vm.prank(alice);
        controller.redeem(256e18, 0, block.timestamp);
        assertLt(gasBefore - gasleft(), 600_000, "cancellation scaled with the number of deposits");
        assertEq(reserves.settlementLiquidity(), 0);
        _mint(3e6);
        uint256 at = block.timestamp;
        vm.warp(at + Config.DEFAULT_REDEEM_COOLDOWN);
        assertEq(reserves.settlementLiquidity(), 3e18);
    }

    function test_directSurplusDonationCannotBecomeEligibleByBalanceObservation() public {
        _mint(1000e6);
        _receipt(100e6);
        uint256 before_ = reserves.settlementLiquidity();
        vm.prank(alice);
        usdc.transfer(address(reserves), 500e6);
        assertEq(reserves.settlementLiquidity(), before_);
        assertEq(reserves.idleReserve(), 1100e18);
        vm.prank(bob);
        usdc.approve(address(reserves), 1e6);
        vm.prank(bob);
        reserves.recapitalize(1e6);
        assertEq(reserves.settlementLiquidity(), before_ + 1e18);
    }

    function _legacyNamespace() private {
        vm.store(address(reserves), bytes32(uint256(ELIGIBLE) + 1), bytes32(0));
    }

    function test_legacyOpeningRequiresGovernanceEvidenceAndFitsRecordedIdle() public {
        _mint(1000e6);
        _legacyNamespace();
        bytes32 evidence = keccak256("independently reconciled opening cash");
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, bytes32(0))
        );
        vm.prank(alice);
        reserves.initializeSettlementLiquidity(100e18, evidence);
        vm.expectRevert(IReserveManager.ReserveManager_ZeroEvidenceHash.selector);
        vm.prank(admin);
        reserves.initializeSettlementLiquidity(100e18, bytes32(0));
        vm.expectRevert(
            abi.encodeWithSelector(
                IReserveManager.ReserveManager_InvalidSettlementOpening.selector, uint256(1001e18), uint256(1000e18)
            )
        );
        vm.prank(admin);
        reserves.initializeSettlementLiquidity(1001e18, evidence);
        uint256 idle = reserves.idleUSDC();
        vm.prank(admin);
        reserves.initializeSettlementLiquidity(100e18, evidence);
        assertEq(reserves.settlementLiquidity(), 100e18);
        assertEq(reserves.idleUSDC(), idle);
        vm.expectRevert(IReserveManager.ReserveManager_SettlementLiquidityAlreadyInitialized.selector);
        vm.prank(admin);
        reserves.initializeSettlementLiquidity(1000e18, evidence);
        vm.warp(block.timestamp + Config.DEFAULT_REDEEM_COOLDOWN);
        assertEq(reserves.settlementLiquidity(), 1000e18);
    }

    function test_uninitializedLegacyBookFailsClosedUntilVerifiedOpening() public {
        _legacyNamespace();
        _receipt(100e6);
        assertEq(reserves.settlementLiquidity(), 0);
        vm.prank(admin);
        reserves.initializeSettlementLiquidity(0, keccak256("conservative zero opening"));
        assertEq(reserves.settlementLiquidity(), 0);
        _receipt(5e6);
        assertEq(reserves.settlementLiquidity(), 5e18);
    }

    function test_unrepresentableOrBackdatedPrimaryTimestampFailsAtomically() public {
        _mint(1e6);
        uint256 supply = usdfr.totalSupply();
        uint256 idle = reserves.idleReserve();
        vm.prank(alice);
        usdc.approve(address(controller), 1e6);
        vm.warp(type(uint64).max + uint256(1));
        vm.expectRevert(
            abi.encodeWithSelector(SettlementLiquidityLib.SettlementLiquidity_InvalidTime.selector, block.timestamp)
        );
        vm.prank(alice);
        controller.mint(1e6);
        assertEq(usdfr.totalSupply(), supply);
        assertEq(reserves.idleReserve(), idle);
        vm.warp(0);
        vm.expectRevert(
            abi.encodeWithSelector(SettlementLiquidityLib.SettlementLiquidity_InvalidTime.selector, block.timestamp)
        );
        vm.prank(alice);
        controller.mint(1e6);
        assertEq(usdfr.totalSupply(), supply);
        assertEq(reserves.idleReserve(), idle);
    }
}
