// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";
import {VaultFeeMath} from "../../src/libraries/VaultFeeMath.sol";
import {VaultStreamLib} from "../../src/libraries/VaultStreamLib.sol";
import {LossProtectionLib} from "../../src/libraries/LossProtectionLib.sol";
import {Config} from "../../src/libraries/Config.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @dev Minimal symbolic token returning a configured balance for `VaultStreamLib.cap` / `notify`.
contract SymbolicVaultAssetToken {
    uint256 public heldBalance;

    function setBalance(uint256 bal) external {
        heldBalance = bal;
    }

    function balanceOf(address) external view returns (uint256) {
        return heldBalance;
    }

    function hasRole(bytes32 role, address account) external pure returns (bool) {
        return role == Roles.MINTER_ROLE && account != address(0);
    }
}

/// @dev Minimal symbolic controller + loss protection source for `LossProtectionLib.sync`.
contract SymbolicLossSource {
    uint256 public counter;

    function setCounter(uint256 c) external {
        counter = c;
    }

    function cumulativeProtectedCapital() external view returns (uint256) {
        return counter;
    }

    function hasRole(bytes32 role, address account) external pure returns (bool) {
        return role == Roles.LOSS_BURNER_ROLE && account != address(0);
    }

    function callSync(
        address harness,
        address token,
        address controller,
        uint256 supply,
        uint256 virtualShares,
        uint256 shareUnit
    ) external {
        VaultFeeAndStreamSymbolic(harness).invokeLossSync(token, controller, supply, virtualShares, shareUnit);
    }
}

/// @notice Real-bytecode Halmos symbolic proofs for VaultFeeMath, VaultStreamLib, and LossProtectionLib.
contract VaultFeeAndStreamSymbolic is Test {
    SUSDfr.SUSDfrStorage private vaultStorage;
    SymbolicVaultAssetToken private mockToken;
    SymbolicLossSource private mockLossSource;

    uint256 private constant SHARE_UNIT = 1e24;
    uint256 private constant VIRTUAL_SHARES = 1e6;

    function setUp() public {
        mockToken = new SymbolicVaultAssetToken();
        mockLossSource = new SymbolicLossSource();
    }

    function invokeLossSync(address token, address controller, uint256 supply, uint256 virtualShares, uint256 shareUnit)
        external
    {
        LossProtectionLib.sync(vaultStorage, token, controller, supply, virtualShares, shareUnit);
    }

    // -------------------------------------------------------------------------
    // VaultFeeMath
    // -------------------------------------------------------------------------

    /// @notice Performance fee is strictly 0 when performanceMarkedAssets + 1 <= ceil(highWaterMark * effectiveSupply / shareUnit).
    function check_vaultFee_zero_below_hurdle(
        uint96 markedAssets,
        uint96 perfMarkedAssets,
        uint96 highWaterMark,
        uint16 perfFeeBps
    ) public pure {
        uint128 supply = 1_000_000e24;
        vm.assume(perfFeeBps <= 5_000);
        vm.assume(highWaterMark > 0);
        vm.assume(perfMarkedAssets <= markedAssets);

        uint256 baseEffective = uint256(supply) + VIRTUAL_SHARES;
        uint256 hurdleAssets = Math.mulDiv(highWaterMark, baseEffective, SHARE_UNIT, Math.Rounding.Ceil);
        vm.assume(uint256(perfMarkedAssets) + 1 <= hurdleAssets);

        VaultFeeMath.Inputs memory p = VaultFeeMath.Inputs({
            supply: supply,
            markedAssets: markedAssets,
            performanceMarkedAssets: perfMarkedAssets,
            highWaterMark: highWaterMark,
            elapsed: 0,
            virtualShares: VIRTUAL_SHARES,
            shareUnit: SHARE_UNIT,
            managementFeeBps: 0,
            performanceFeeBps: perfFeeBps
        });

        VaultFeeMath.Calculation memory calc = VaultFeeMath.calculate(p);
        assert(calc.managementAssets == 0);
        assert(calc.managementShares == 0);
        assert(calc.profitAssets == 0);
        assert(calc.performanceAssets == 0);
        assert(calc.performanceShares == 0);
    }

    /// @notice Above hurdle (elapsed == 0), performance fee never exceeds perfFeeBps of profitAssets
    ///         (depositor-favorable Floor rounding on performanceAssets).
    function check_vaultFee_bounded_and_depositor_favorable(uint96 markedAssets) public pure {
        uint128 supply = 1_000_000e24;
        uint96 highWaterMark = 1e18;
        uint16 perfFeeBps = 1_000;
        uint256 baseEffective = uint256(supply) + VIRTUAL_SHARES;
        uint256 hurdleAssets = Math.mulDiv(highWaterMark, baseEffective, SHARE_UNIT, Math.Rounding.Ceil);
        vm.assume(uint256(markedAssets) + 1 > hurdleAssets);

        VaultFeeMath.Inputs memory p = VaultFeeMath.Inputs({
            supply: supply,
            markedAssets: markedAssets,
            performanceMarkedAssets: markedAssets,
            highWaterMark: highWaterMark,
            elapsed: 0,
            virtualShares: VIRTUAL_SHARES,
            shareUnit: SHARE_UNIT,
            managementFeeBps: 0,
            performanceFeeBps: perfFeeBps
        });

        VaultFeeMath.Calculation memory calc = VaultFeeMath.calculate(p);

        assert(calc.profitAssets == uint256(markedAssets) + 1 - hurdleAssets);
        assert(calc.performanceAssets <= calc.profitAssets);
        assert(calc.performanceAssets * Config.BPS <= calc.profitAssets * uint256(perfFeeBps));
        assert(calc.managementAssets == 0 && calc.managementShares == 0);
    }

    /// @notice VaultFeeMath.isDegenerate returns true on zero assets, collapsed rate (< par/100), or stranded yield >= 3x assets.
    function check_vaultFee_isDegenerate_boundaries(uint96 assets, uint96 unvested) public pure {
        uint128 supply = 1_000_000e24;
        uint256 par = 1e18;
        assert(Config.SUSDFR_DEGENERATE_RATE_DIVISOR == 100);
        assert(Config.SUSDFR_MAX_STRANDED_YIELD_RATIO == 3);
        bool degen = VaultFeeMath.isDegenerate(supply, assets, unvested, SHARE_UNIT, VIRTUAL_SHARES, par);
        if (assets == 0) {
            assert(degen);
        } else if (uint256(unvested) >= Config.SUSDFR_MAX_STRANDED_YIELD_RATIO * uint256(assets)) {
            assert(degen);
        } else if (
            Math.mulDiv(SHARE_UNIT, uint256(assets) + 1, uint256(supply) + VIRTUAL_SHARES, Math.Rounding.Floor)
                * Config.SUSDFR_DEGENERATE_RATE_DIVISOR < par
        ) {
            assert(degen);
        } else {
            assert(!degen);
        }
    }

    /// @notice Deposit adjustForAssetFlow rounds hurdle Ceil and clamps at or above current marked rate.
    function check_adjustForAssetFlow_deposit_never_below_marked_rate(
        uint96 hurdleBefore,
        uint96 flowAssets,
        uint96 uncheckpointedGain,
        uint96 markedAssets
    ) public {
        uint128 supplyBefore = 1_000_000e24;
        uint128 supplyAfter = 1_100_000e24;

        VaultFeeMath.Flow memory f = VaultFeeMath.Flow({
            hurdleBefore: hurdleBefore,
            supplyBefore: supplyBefore,
            supplyAfter: supplyAfter,
            assets: flowAssets,
            increase: true,
            uncheckpointedGain: uncheckpointedGain,
            markedAssets: markedAssets,
            virtualShares: VIRTUAL_SHARES,
            shareUnit: SHARE_UNIT
        });

        VaultFeeMath.adjustForAssetFlow(vaultStorage, f);

        uint256 effMarked = markedAssets > uncheckpointedGain ? uint256(markedAssets) - uint256(uncheckpointedGain) : 0;
        uint256 floorRate =
            Math.mulDiv(SHARE_UNIT, effMarked + 1, uint256(supplyAfter) + VIRTUAL_SHARES, Math.Rounding.Ceil);
        uint256 expectedDepositHwm = Math.mulDiv(
            uint256(hurdleBefore) + uint256(flowAssets),
            SHARE_UNIT,
            uint256(supplyAfter) + VIRTUAL_SHARES,
            Math.Rounding.Ceil
        );

        assert(vaultStorage.highWaterMark >= floorRate);
        assert(vaultStorage.highWaterMark >= expectedDepositHwm);
    }

    function _assertWithdrawFlowFloors(
        uint96 baseCarry,
        uint96 flowAssets,
        bool flowExceedsHurdle,
        uint96 netMarked,
        uint96 uncheckpointedGain,
        bool gainExceedsMarked
    ) private {
        uint128 supplyBefore = uint128(2 * SHARE_UNIT - VIRTUAL_SHARES);
        uint128 supplyAfter = uint128(SHARE_UNIT - VIRTUAL_SHARES);
        uint256 hurdleBefore;
        uint256 expectedAssetCarry;
        if (flowExceedsHurdle) {
            vm.assume(baseCarry < flowAssets);
            hurdleBefore = baseCarry;
            expectedAssetCarry = 0;
        } else {
            hurdleBefore = uint256(baseCarry) + uint256(flowAssets);
            expectedAssetCarry = baseCarry;
        }

        uint256 markedAssets;
        uint256 effMarked;
        if (gainExceedsMarked) {
            vm.assume(netMarked <= uncheckpointedGain);
            markedAssets = netMarked;
            effMarked = 0;
        } else {
            markedAssets = uint256(netMarked) + uint256(uncheckpointedGain);
            effMarked = netMarked;
        }

        VaultFeeMath.Flow memory f = VaultFeeMath.Flow({
            hurdleBefore: hurdleBefore,
            supplyBefore: supplyBefore,
            supplyAfter: supplyAfter,
            assets: flowAssets,
            increase: false,
            uncheckpointedGain: uncheckpointedGain,
            markedAssets: markedAssets,
            virtualShares: VIRTUAL_SHARES,
            shareUnit: SHARE_UNIT
        });

        VaultFeeMath.adjustForAssetFlow(vaultStorage, f);

        uint256 hwm = vaultStorage.highWaterMark;
        uint256 effBefore = uint256(supplyBefore) + VIRTUAL_SHARES;
        uint256 effAfter = uint256(supplyAfter) + VIRTUAL_SHARES;

        // Explicit no-overflow bound (`2^128 * 2e24 < 2^209 << 2^256`) avoids Solc emitting
        // symbolic-divisor `bvudiv(prod, x)` overflow checks inside the test assertions.
        assert(hwm <= type(uint128).max);
        unchecked {
            // 1. Marked-rate floor: `newHwm * effAfter >= shareUnit * (effMarked + 1)`
            assert(hwm * effAfter >= SHARE_UNIT * (effMarked + 1));
            // 2. Asset-carry floor: `newHwm * effAfter >= expectedAssetCarry * shareUnit`
            assert(hwm * effAfter >= expectedAssetCarry * SHARE_UNIT);
            // 3. Pro-rata carry floor: `newHwm * effBefore >= hurdleBefore * shareUnit`
            //    (implies `newHwm >= oldHwm` whenever `hurdleBefore = ceil(oldHwm * effBefore / shareUnit)`)
            assert(hwm * effBefore >= hurdleBefore * SHARE_UNIT);
        }
    }

    /// @notice Withdraw adjustForAssetFlow (flow <= hurdleBefore) preserves marked-rate, asset-carry,
    ///         and pro-rata-carry HWM floors across arbitrary `uint96` flows.
    /// @dev Unbounded-magnitude withdrawal HWM monotonicity is also proved universally in Lean 4
    ///      (`VaultFeeHWM.adjustForAssetFlow_withdraw_never_lowers_hwm`) and differential-fuzzed.
    function check_adjustForAssetFlow_withdraw_flowWithinHurdle(
        uint96 baseCarry,
        uint96 flowAssets,
        uint96 netMarked,
        uint96 uncheckpointedGain,
        bool gainExceedsMarked
    ) public {
        _assertWithdrawFlowFloors(baseCarry, flowAssets, false, netMarked, uncheckpointedGain, gainExceedsMarked);
    }

    /// @notice Withdraw adjustForAssetFlow (flow > hurdleBefore, `assetCarry == 0`) preserves marked-rate
    ///         and pro-rata-carry HWM floors across arbitrary `uint96` flows.
    function check_adjustForAssetFlow_withdraw_flowExceedsHurdle(
        uint96 baseCarry,
        uint96 flowAssets,
        uint96 netMarked,
        uint96 uncheckpointedGain,
        bool gainExceedsMarked
    ) public {
        _assertWithdrawFlowFloors(baseCarry, flowAssets, true, netMarked, uncheckpointedGain, gainExceedsMarked);
    }

    // -------------------------------------------------------------------------
    // VaultStreamLib
    // -------------------------------------------------------------------------

    /// @notice unvested decreases monotonically across arbitrary symbolic time checkpoints on a 7-day stream
    ///         and equals 0 at streamEnd.
    function check_vaultStream_unvested_monotonic_in_time(uint32 rem1, uint32 rem2) public {
        uint64 lastYieldAt = 1_750_000_000;
        uint64 period = 7 days;
        uint64 endTs = lastYieldAt + period;
        uint96 vestingAmount = 100_000e18;
        vm.assume(rem2 <= rem1 && rem1 <= period);

        vaultStorage.vestingAmount = vestingAmount;
        vaultStorage.lastYieldAt = lastYieldAt;
        vaultStorage.yieldVestingPeriod = period;
        vaultStorage.vestingEndsAt = endTs;

        vm.warp(uint256(endTs) - uint256(rem1));
        uint256 u1 = VaultStreamLib.unvested(vaultStorage);
        vm.warp(uint256(endTs) - uint256(rem2));
        uint256 u2 = VaultStreamLib.unvested(vaultStorage);
        vm.warp(uint256(endTs));
        uint256 uEnd = VaultStreamLib.unvested(vaultStorage);

        assert(u1 <= vestingAmount);
        assert(u2 <= u1);
        assert(uEnd == 0);
    }

    /// @notice unvested is monotone in vestingAmount and bounded by vestingAmount for arbitrary symbolic amounts.
    function check_vaultStream_unvested_monotonic_in_amount(uint96 amount1, uint96 amount2) public {
        uint64 lastYieldAt = 1_750_000_000;
        uint64 period = 7 days;
        vm.assume(amount1 <= amount2);

        vaultStorage.lastYieldAt = lastYieldAt;
        vaultStorage.yieldVestingPeriod = period;
        vaultStorage.vestingEndsAt = lastYieldAt + period;
        vm.warp(lastYieldAt + 2 days);

        vaultStorage.vestingAmount = amount1;
        uint256 u1 = VaultStreamLib.unvested(vaultStorage);
        vaultStorage.vestingAmount = amount2;
        uint256 u2 = VaultStreamLib.unvested(vaultStorage);

        assert(u1 <= u2);
        assert(u2 <= amount2);
    }

    /// @notice notify() and setPeriod() NEVER extend an active earlier stream deadline.
    function check_vaultStream_notify_and_setPeriod_never_extend_deadline(
        uint96 existingAmount,
        uint96 newAmount,
        uint64 newPeriod,
        uint96 tokenHeld
    ) public {
        uint64 start = 1_750_000_000;
        uint64 oldPeriod = 7 days;
        uint64 elapsed = 2 days;
        vm.assume(existingAmount > 0 && newAmount > 0);
        vm.assume(newPeriod > 0 && newPeriod <= 365 days);

        uint64 oldEnd = start + oldPeriod;
        vaultStorage.vestingAmount = existingAmount;
        vaultStorage.lastYieldAt = start;
        vaultStorage.yieldVestingPeriod = oldPeriod;
        vaultStorage.vestingEndsAt = oldEnd;
        mockToken.setBalance(tokenHeld);

        vm.warp(start + elapsed);
        uint256 pendingBefore = VaultStreamLib.unvested(vaultStorage);
        vm.assume(pendingBefore > 0);

        VaultStreamLib.notify(vaultStorage, address(mockToken), 1e24, newAmount);
        if (vaultStorage.vestingEndsAt != 0) {
            assert(vaultStorage.vestingEndsAt <= oldEnd);
        }

        // Also enforce stranded-yield cap after notify.
        uint256 maxRetained = uint256(tokenHeld) / (Config.SUSDFR_MAX_STRANDED_YIELD_RATIO + 1);
        assert(vaultStorage.vestingAmount <= maxRetained);

        // Now call setPeriod: if a stream remains, its deadline cannot exceed the pre-existing deadline.
        uint64 endBeforeSet = VaultStreamLib.streamEnd(vaultStorage);
        uint256 unvestedBeforeSet = VaultStreamLib.unvested(vaultStorage);
        VaultStreamLib.setPeriod(vaultStorage, newPeriod);
        if (unvestedBeforeSet > 0 && vaultStorage.vestingEndsAt != 0 && endBeforeSet > block.timestamp) {
            assert(vaultStorage.vestingEndsAt <= endBeforeSet);
        }
    }

    /// @notice cap() conserves pending == retained + instantlyRecognized and enforces stranded-yield ratio.
    function check_vaultStream_cap_conservation(uint96 vestingAmount, uint96 held, uint96 pendingOutflow) public {
        uint64 start = 1_750_000_000;
        uint64 period = 7 days;
        uint64 elapsed = 2 days;

        vaultStorage.vestingAmount = vestingAmount;
        vaultStorage.lastYieldAt = start;
        vaultStorage.yieldVestingPeriod = period;
        vaultStorage.vestingEndsAt = start + period;
        mockToken.setBalance(held);

        vm.warp(start + elapsed);
        uint256 pendingBefore = VaultStreamLib.unvested(vaultStorage);
        uint256 instant = VaultStreamLib.cap(vaultStorage, address(mockToken), 1e24, pendingOutflow);
        uint256 unvestedAfter = VaultStreamLib.unvested(vaultStorage);

        assert(unvestedAfter + instant == pendingBefore);
        uint256 effHeld = held > pendingOutflow ? uint256(held) - uint256(pendingOutflow) : 0;
        assert(unvestedAfter <= effHeld / (Config.SUSDFR_MAX_STRANDED_YIELD_RATIO + 1));
    }

    // -------------------------------------------------------------------------
    // LossProtectionLib
    // -------------------------------------------------------------------------

    /// @notice sync() credits exact counter delta using Ceil HWM adjustment, and zero supply gifts no HWM bump.
    function check_lossProtection_sync_delta_and_zero_supply(
        uint96 initialHwm,
        uint96 prevCounter,
        uint96 delta,
        bool nonzeroSupply
    ) public {
        uint128 supply = nonzeroSupply ? uint128(1_000_000e24) : 0;
        vaultStorage.highWaterMark = initialHwm;
        mockLossSource.setCounter(prevCounter);

        // First sync establishes baseline seen = prevCounter on zero supply (no HWM change).
        mockLossSource.callSync(
            address(this), address(mockToken), address(mockLossSource), 0, VIRTUAL_SHARES, SHARE_UNIT
        );
        assert(vaultStorage.highWaterMark == initialHwm);

        // Second sync advances counter by `delta` with `supply`.
        mockLossSource.setCounter(uint256(prevCounter) + uint256(delta));
        mockLossSource.callSync(
            address(this), address(mockToken), address(mockLossSource), supply, VIRTUAL_SHARES, SHARE_UNIT
        );

        if (supply == 0) {
            assert(vaultStorage.highWaterMark == initialHwm);
        } else {
            uint256 bump = Math.mulDiv(delta, SHARE_UNIT, uint256(supply) + VIRTUAL_SHARES, Math.Rounding.Ceil);
            assert(vaultStorage.highWaterMark == uint256(initialHwm) + bump);
        }
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_vaultFeeAndStreamSymbolic_nonVacuous() public {
        check_vaultFee_zero_below_hurdle(1_000_000e18, 1_000_000e18, 1.05e18, 1000);
        check_vaultFee_bounded_and_depositor_favorable(1_100_000e18);
        check_vaultFee_isDegenerate_boundaries(1_000_000e18, 10_000e18);
        check_vaultFee_isDegenerate_boundaries(0, 0);
        check_adjustForAssetFlow_deposit_never_below_marked_rate(1_000_000e18, 100_000e18, 0, 1_100_000e18);
        check_adjustForAssetFlow_withdraw_flowWithinHurdle(900_000e18, 100_000e18, 850_000e18, 50_000e18, false);
        check_adjustForAssetFlow_withdraw_flowWithinHurdle(900_000e18, 100_000e18, 10_000e18, 50_000e18, true);
        check_adjustForAssetFlow_withdraw_flowExceedsHurdle(50_000e18, 100_000e18, 850_000e18, 50_000e18, false);
        check_adjustForAssetFlow_withdraw_flowExceedsHurdle(50_000e18, 100_000e18, 10_000e18, 50_000e18, true);
        check_vaultStream_unvested_monotonic_in_time(5 days, 2 days);
        check_vaultStream_unvested_monotonic_in_amount(50_000e18, 100_000e18);
        check_vaultStream_notify_and_setPeriod_never_extend_deadline(10_000e18, 5_000e18, 14 days, 1_000_000e18);
        check_vaultStream_cap_conservation(100_000e18, 200_000e18, 10_000e18);
        check_lossProtection_sync_delta_and_zero_supply(1.05e18, 1_000e18, 500e18, true);
    }

    function test_witness_lossProtection_zeroSupply_nonVacuous() public {
        check_lossProtection_sync_delta_and_zero_supply(1.05e18, 1_000e18, 500e18, false);
    }
}
