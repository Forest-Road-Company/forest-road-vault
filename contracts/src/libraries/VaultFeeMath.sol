// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {VaultAccrualLib} from "./VaultAccrualLib.sol";
import {SUSDfr} from "../sUSDfr.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {Config} from "./Config.sol";
import {IContinuousAccrual} from "../interfaces/IContinuousAccrual.sol";

/// @title VaultFeeMath
/// @notice Existing vault management-fee arithmetic, linked to preserve deployment-size headroom.
/// @dev This is the unchanged fractional-year retention formula from SUSDfr. The vault validates
///      the configured fee bound and computes elapsed time; no financial rule changes here.
library VaultFeeMath {
    /// @notice Original collapsed-rate and stranded-stream admission boundaries.
    function isDegenerate(
        uint256 supply,
        uint256 assets,
        uint256 unvested,
        uint256 shareUnit,
        uint256 virtualShares,
        uint256 par
    ) public pure returns (bool) {
        if (assets == 0) return true;
        if (
            Math.mulDiv(shareUnit, assets + 1, supply + virtualShares, Math.Rounding.Floor)
                * Config.SUSDFR_DEGENERATE_RATE_DIVISOR < par
        ) return true;
        return unvested >= Config.SUSDFR_MAX_STRANDED_YIELD_RATIO * assets;
    }

    /// @notice Existing asset-flow HWM inputs, moved together without changing rounding.
    struct Flow {
        uint256 hurdleBefore;
        uint256 supplyBefore;
        uint256 supplyAfter;
        uint256 assets;
        bool increase;
        uint256 uncheckpointedGain;
        uint256 markedAssets;
        uint256 virtualShares;
        uint256 shareUnit;
    }

    /// @notice Preserves the original additive-deposit and dual-carry withdrawal hurdle.
    /// @dev The guarded vault passes its actual post-flow assets and supply. This linked
    ///      extraction preserves headroom for consumed-protection accounting.
    function adjustForAssetFlow(SUSDfr.SUSDfrStorage storage $, Flow memory f) public {
        uint256 hurdleAfter;
        if (f.increase) {
            hurdleAfter = f.hurdleBefore + f.assets;
        } else {
            uint256 assetCarry = f.assets >= f.hurdleBefore ? 0 : f.hurdleBefore - f.assets;
            uint256 proRataCarry = Math.mulDiv(
                f.hurdleBefore, f.supplyAfter + f.virtualShares, f.supplyBefore + f.virtualShares, Math.Rounding.Ceil
            );
            hurdleAfter = Math.max(assetCarry, proRataCarry);
        }
        uint256 adjusted = Math.mulDiv(hurdleAfter, f.shareUnit, f.supplyAfter + f.virtualShares, Math.Rounding.Ceil);
        uint256 markedAssets = f.markedAssets > f.uncheckpointedGain ? f.markedAssets - f.uncheckpointedGain : 0;
        uint256 currentRate =
            Math.mulDiv(f.shareUnit, markedAssets + 1, f.supplyAfter + f.virtualShares, Math.Rounding.Ceil);
        if (currentRate > adjusted) adjusted = currentRate;
        if (adjusted != $.highWaterMark) {
            emit IsUSDfr.HighWaterMarkAdjusted($.highWaterMark, adjusted);
            $.highWaterMark = adjusted;
        }
    }

    /// @notice Original sequential management/performance accounting inputs.
    struct Inputs {
        uint256 supply;
        uint256 markedAssets;
        uint256 performanceMarkedAssets;
        uint256 highWaterMark;
        uint256 elapsed;
        uint256 virtualShares;
        uint256 shareUnit;
        uint16 managementFeeBps;
        uint16 performanceFeeBps;
    }

    /// @notice Asset and share attribution used by the vault's existing fee events.
    struct Calculation {
        uint256 elapsed;
        uint256 managementAssets;
        uint256 managementShares;
        uint256 profitAssets;
        uint256 performanceAssets;
        uint256 performanceShares;
    }

    /// @notice Calculates fees from one coherent pair of impairment marks.
    function calculateForVault(
        SUSDfr.SUSDfrStorage storage $,
        uint256 supply,
        uint256 unvested,
        address token,
        uint256 virtualShares,
        uint256 shareUnit
    ) public view returns (Calculation memory calc) {
        if (supply == 0) {
            uint64 last = $.lastFeeAccrual;
            calc.elapsed = last == 0 ? 0 : block.timestamp - uint256(last);
            return calc;
        }
        IContinuousAccrual.PricingState memory pricing =
            VaultAccrualLib.capture(token, unvested, address($.impairmentSource), supply, false);
        return _calculateAtPricing($, supply, pricing, virtualShares, shareUnit);
    }

    /// @notice Captures the price and pending fee shares without querying the relief book twice.
    /// @param $ The vault's existing fee settings and impairment source.
    /// @param supply Its current concrete share supply.
    /// @param unvested Yield excluded from realized NAV.
    /// @param token The vault's asset token.
    /// @param virtualShares The existing ERC-4626 virtual share offset.
    /// @param shareUnit One whole share in native share units.
    /// @param allowed Whether the host can admit neutral accrual delivery.
    /// @param simulateFees Whether the host's existing accounting locks allow fee simulation.
    /// @return pricing The coherent pricing bases and fee-adjusted supply, honoring an active snapshot.
    function captureForVault(
        SUSDfr.SUSDfrStorage storage $,
        uint256 supply,
        uint256 unvested,
        address token,
        uint256 virtualShares,
        uint256 shareUnit,
        bool allowed,
        bool simulateFees
    ) public view returns (IContinuousAccrual.PricingState memory pricing) {
        (bool cached,) = VaultAccrualLib.cachedPrice(4);
        pricing = VaultAccrualLib.capture(token, unvested, address($.impairmentSource), supply, allowed);
        if (simulateFees && !cached) {
            Calculation memory calc = _calculateAtPricing($, supply, pricing, virtualShares, shareUnit);
            pricing.feeAdjustedShares = supply + calc.managementShares + calc.performanceShares;
        }
    }

    function _calculateAtPricing(
        SUSDfr.SUSDfrStorage storage $,
        uint256 supply,
        IContinuousAccrual.PricingState memory pricing,
        uint256 virtualShares,
        uint256 shareUnit
    ) private view returns (Calculation memory) {
        uint64 last = $.lastFeeAccrual;
        Inputs memory p;
        p.supply = supply;
        p.markedAssets = pricing.redemptionAssets;
        p.performanceMarkedAssets = pricing.performanceAssets;
        p.highWaterMark = $.highWaterMark;
        p.elapsed = last == 0 ? 0 : block.timestamp - uint256(last);
        p.virtualShares = virtualShares;
        p.shareUnit = shareUnit;
        p.managementFeeBps = $.managementFeeBps;
        p.performanceFeeBps = $.performanceFeeBps;
        return calculate(p);
    }

    /// @notice Unchanged sequential fee calculation from SUSDfr, with no external reads.
    /// @dev Management uses redemption NAV. Performance excludes junior-capital credit and
    ///      uses the original-supply hurdle after management dilution. Combined shares ensure
    ///      that fees paid to the same recipient do not dilute one another.
    function calculate(Inputs memory p) public pure returns (Calculation memory calc) {
        calc.elapsed = p.elapsed;
        if (p.supply == 0) return calc;
        uint256 baseEffectiveSupply = p.supply + p.virtualShares;
        if (p.managementFeeBps != 0 && p.elapsed != 0 && p.markedAssets != 0) {
            calc.managementAssets = managementFeeAssets(p.markedAssets, p.managementFeeBps, p.elapsed);
            calc.managementShares = _feeSharesForAssets(calc.managementAssets, p.markedAssets, baseEffectiveSupply);
        }
        if (p.highWaterMark == 0) return calc;
        uint256 supplyAfterManagement = baseEffectiveSupply + calc.managementShares;
        uint256 netPerformanceAssets =
            Math.mulDiv(p.performanceMarkedAssets + 1, baseEffectiveSupply, supplyAfterManagement, Math.Rounding.Floor);
        uint256 hurdleAssets = Math.mulDiv(p.highWaterMark, baseEffectiveSupply, p.shareUnit, Math.Rounding.Ceil);
        if (netPerformanceAssets <= hurdleAssets) return calc;
        calc.profitAssets = netPerformanceAssets - hurdleAssets;
        calc.performanceAssets = Math.mulDiv(calc.profitAssets, p.performanceFeeBps, Config.BPS, Math.Rounding.Floor);
        uint256 totalFeeShares =
            _feeSharesForAssets(calc.managementAssets + calc.performanceAssets, p.markedAssets, baseEffectiveSupply);
        calc.performanceShares = totalFeeShares - calc.managementShares;
    }

    /// @notice Asset-denominated management fee on the conservative AUM base for elapsed seconds.
    /// @dev Raising annual retention to fractional years makes checkpoints frequency neutral,
    ///      apart from the existing fixed-point approximation and integer rounding.
    function managementFeeAssets(uint256 assets, uint16 feeBps, uint256 elapsed) public pure returns (uint256) {
        uint256 wad = 1e18;
        uint256 annualFeeWad = Math.mulDiv(feeBps, wad, Config.BPS, Math.Rounding.Floor);
        uint256 annualRetentionWad = wad - annualFeeWad;
        uint256 elapsedYearsWad = Math.mulDiv(elapsed, wad, Config.MANAGEMENT_FEE_YEAR, Math.Rounding.Floor);
        uint256 retentionWad = uint256(FixedPointMathLib.powWad(int256(annualRetentionWad), int256(elapsedYearsWad)));
        return Math.mulDiv(assets, wad - retentionWad, wad, Math.Rounding.Floor);
    }

    /// @dev Virtual asset/share conversion, rounded down to the configured asset-denominated fee.
    function _feeSharesForAssets(uint256 feeAssets, uint256 markedAssets, uint256 effectiveSupply)
        private
        pure
        returns (uint256)
    {
        return Math.mulDiv(feeAssets, effectiveSupply, markedAssets + 1 - feeAssets, Math.Rounding.Floor);
    }
}
