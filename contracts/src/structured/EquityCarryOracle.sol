// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IImpairmentSource} from "../interfaces/IImpairmentSource.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {IAggregatorV3} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {
    IMorphoBlue,
    IMorphoIrm,
    IMorphoOracle,
    MorphoMarketParams,
    MorphoMarketState,
    MorphoPosition
} from "./interfaces/IMorphoBlue.sol";

interface IPausableToken {
    function paused() external view returns (bool);
}

interface IExitOracleWithModules {
    function reserves() external view returns (address);
    function controller() external view returns (address);
}

interface IReserveExitLock {
    function reserveLossExitsLocked() external view returns (bool);
    function idleCustodyShortfall() external view returns (uint256);
    function paused() external view returns (bool);
    function requireAccrualFresh() external view;
}

/// @title EquityCarryOracle
/// @notice Fail-closed multi-asset and Morpho Blue valuation oracle for `EquityCarryVault`.
/// @dev Enforces conservative valuation throughout while eliminating permanent feed-deprecation deadlocks:
///      - `sUSDfr` is priced exclusively via Forest Road's immutable `SUSDfrExitValueOracle`
///        (exact 1e36 Morpho scale: `collateralValueUsdc6 = collateral24 * price / 1e36`, rounded DOWN).
///      - Morpho Blue borrow debt accrues live uncheckpointed interest via `AdaptiveCurveIRM`
///        using Morpho's exact Taylor compounding approximation and rounds UP.
///      - Target equity feeds (`QQQx`, `SPYx`) live in ERC-7201 governable storage (`DEFAULT_ADMIN_ROLE`,
///        2-day admin transfer delay), support automatic secondary failover when `fallbackToSecondary` is
///        enabled (strict divergence cross-check whenever both are fresh), and provide an extended-staleness
///        `emergencyTargetToUsdcMin` floor for weekend/holiday emergency Morpho deleveraging.
///      - `ERC4626Share` mode uses EIP-4626 `convertToAssets` (never reverts on capped vaults) with
///        conservative fee-aware `previewRedeem` clamping that never truncates small sells to zero.
contract EquityCarryOracle is IEquityCarryOracle, AccessControlDefaultAdminRules {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant ORACLE_SCALE = 1e36;
    uint256 internal constant USDC_TO_WAD = 1e12;
    uint256 internal constant YEAR_SECONDS = 365 days;
    uint256 internal constant MORPHO_VIRTUAL_SHARES = 1e6;
    uint256 internal constant MORPHO_VIRTUAL_ASSETS = 1;

    uint64 public constant MIN_FEED_STALE = 1 hours;
    uint64 public constant MAX_FEED_STALE = 7 days;
    uint64 public constant EMERGENCY_MAX_STALE = 14 days;
    uint16 public constant MAX_EMERGENCY_DISCOUNT_BPS = 1_000; // 10.00% hard ceiling vs last close

    address public immutable override usdc;
    address public immutable override usdfr;
    address public immutable override susdfr;
    address public immutable override susdfrExitOracle;
    address public immutable override morpho;
    bytes32 public immutable override morphoMarketId;

    address public immutable override targetAsset;
    uint8 public immutable targetDecimals;
    uint256 public immutable targetUnit;
    TargetPriceMode public immutable targetPriceMode;

    /// @custom:storage-location erc7201:forestroad.storage.EquityCarryOracle
    struct Layout {
        IAggregatorV3 primaryFeed;
        uint256 primaryFeedScale;
        uint64 primaryMaxStale;
        IAggregatorV3 secondaryFeed;
        uint256 secondaryFeedScale;
        uint64 secondaryMaxStale;
        uint16 maxFeedDivergenceBps;
        bool fallbackToSecondary;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.EquityCarryOracle")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant EQUITY_CARRY_ORACLE_STORAGE_LOCATION =
        0x7ef9f41bdaae4360b17aa2b31734dc10d7bd5fbc509eecb38af780ab1bc67d00;

    event FeedConfigUpdated(
        address indexed primaryFeed,
        uint64 primaryMaxStale,
        address indexed secondaryFeed,
        uint64 secondaryMaxStale,
        uint16 maxFeedDivergenceBps,
        bool fallbackToSecondary
    );

    error Oracle_ZeroAddress();
    error Oracle_NoCode(address target);
    error Oracle_InvalidDecimals(address token, uint8 actual);
    error Oracle_InvalidFeedConfig();
    error Oracle_MorphoMarketMismatch();
    error Oracle_ZeroPrice();
    error Oracle_StaleFeed(address feed, uint256 updatedAt, uint256 currentTimestamp);
    error Oracle_IncompleteRound(address feed);
    error Oracle_FeedDivergence(uint256 primaryPriceWad, uint256 secondaryPriceWad);
    error Oracle_InvalidSlippageBps(uint16 bps);

    struct ConstructorParams {
        address initialAdmin;
        address usdc;
        address usdfr;
        address susdfr;
        address susdfrExitOracle;
        address morpho;
        bytes32 morphoMarketId;
        address targetAsset;
        TargetPriceMode targetPriceMode;
        address primaryFeed;
        uint64 primaryMaxStale;
        address secondaryFeed;
        uint64 secondaryMaxStale;
        uint16 maxFeedDivergenceBps;
        bool fallbackToSecondary;
    }

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := EQUITY_CARRY_ORACLE_STORAGE_LOCATION
        }
    }

    constructor(ConstructorParams memory p) AccessControlDefaultAdminRules(2 days, p.initialAdmin) {
        if (
            p.usdc == address(0) || p.usdfr == address(0) || p.susdfr == address(0) || p.susdfrExitOracle == address(0)
                || p.morpho == address(0) || p.targetAsset == address(0)
        ) {
            revert Oracle_ZeroAddress();
        }
        _requireCode(p.usdc);
        _requireCode(p.usdfr);
        _requireCode(p.susdfr);
        _requireCode(p.susdfrExitOracle);
        _requireCode(p.morpho);
        _requireCode(p.targetAsset);

        uint8 usdcDec = IERC20Metadata(p.usdc).decimals();
        if (usdcDec != 6) revert Oracle_InvalidDecimals(p.usdc, usdcDec);
        uint8 usdfrDec = IERC20Metadata(p.usdfr).decimals();
        if (usdfrDec != 18) revert Oracle_InvalidDecimals(p.usdfr, usdfrDec);
        uint8 susdfrDec = IERC20Metadata(p.susdfr).decimals();
        if (susdfrDec != 24) revert Oracle_InvalidDecimals(p.susdfr, susdfrDec);

        uint8 tgtDec = IERC20Metadata(p.targetAsset).decimals();
        if (tgtDec == 0 || tgtDec > 24) revert Oracle_InvalidDecimals(p.targetAsset, tgtDec);

        MorphoMarketParams memory mp = IMorphoBlue(p.morpho).idToMarketParams(p.morphoMarketId);
        if (mp.loanToken != p.usdc || mp.collateralToken != p.susdfr || mp.oracle != p.susdfrExitOracle || mp.lltv == 0)
        {
            revert Oracle_MorphoMarketMismatch();
        }

        usdc = p.usdc;
        usdfr = p.usdfr;
        susdfr = p.susdfr;
        susdfrExitOracle = p.susdfrExitOracle;
        morpho = p.morpho;
        morphoMarketId = p.morphoMarketId;
        targetAsset = p.targetAsset;
        targetDecimals = tgtDec;
        targetUnit = 10 ** tgtDec;
        targetPriceMode = p.targetPriceMode;

        if (p.targetPriceMode == TargetPriceMode.AggregatorFeed) {
            _applyFeedConfig(
                p.primaryFeed,
                p.primaryMaxStale,
                p.secondaryFeed,
                p.secondaryMaxStale,
                p.maxFeedDivergenceBps,
                p.fallbackToSecondary
            );
        } else {
            // ERC4626Share mode: underlying asset must be canonical USDC.
            if (IERC4626(p.targetAsset).asset() != p.usdc) revert Oracle_InvalidFeedConfig();
            if (
                p.primaryFeed != address(0) || p.secondaryFeed != address(0) || p.primaryMaxStale != 0
                    || p.secondaryMaxStale != 0 || p.maxFeedDivergenceBps != 0 || p.fallbackToSecondary
            ) {
                revert Oracle_InvalidFeedConfig();
            }
        }
    }

    // ── Governable Feed Rotation (`CRV-ECV-01`) ──────────────────────────

    /// @notice Rotates primary/secondary price feeds, staleness windows, divergence collar, or automatic
    ///         secondary failover mode. Prevents permanent lockup on Chainlink/Pyth feed deprecation or halt.
    function setFeedConfig(
        address primaryFeed_,
        uint64 primaryMaxStale_,
        address secondaryFeed_,
        uint64 secondaryMaxStale_,
        uint16 maxFeedDivergenceBps_,
        bool fallbackToSecondary_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (targetPriceMode != TargetPriceMode.AggregatorFeed) revert Oracle_InvalidFeedConfig();
        _applyFeedConfig(
            primaryFeed_,
            primaryMaxStale_,
            secondaryFeed_,
            secondaryMaxStale_,
            maxFeedDivergenceBps_,
            fallbackToSecondary_
        );
    }

    function _applyFeedConfig(
        address primaryFeed_,
        uint64 primaryMaxStale_,
        address secondaryFeed_,
        uint64 secondaryMaxStale_,
        uint16 maxFeedDivergenceBps_,
        bool fallbackToSecondary_
    ) internal {
        if (primaryFeed_ == address(0) || primaryMaxStale_ < MIN_FEED_STALE || primaryMaxStale_ > MAX_FEED_STALE) {
            revert Oracle_InvalidFeedConfig();
        }
        _requireCode(primaryFeed_);
        uint8 pDec = IAggregatorV3(primaryFeed_).decimals();
        if (pDec == 0 || pDec > 18) revert Oracle_InvalidDecimals(primaryFeed_, pDec);

        Layout storage s = _s();
        s.primaryFeed = IAggregatorV3(primaryFeed_);
        s.primaryFeedScale = 10 ** (18 - pDec);
        s.primaryMaxStale = primaryMaxStale_;

        if (secondaryFeed_ != address(0)) {
            if (
                secondaryFeed_ == primaryFeed_ || secondaryMaxStale_ < MIN_FEED_STALE
                    || secondaryMaxStale_ > MAX_FEED_STALE || maxFeedDivergenceBps_ == 0 || maxFeedDivergenceBps_ >= BPS
            ) {
                revert Oracle_InvalidFeedConfig();
            }
            _requireCode(secondaryFeed_);
            uint8 sDec = IAggregatorV3(secondaryFeed_).decimals();
            if (sDec == 0 || sDec > 18) revert Oracle_InvalidDecimals(secondaryFeed_, sDec);
            s.secondaryFeed = IAggregatorV3(secondaryFeed_);
            s.secondaryFeedScale = 10 ** (18 - sDec);
            s.secondaryMaxStale = secondaryMaxStale_;
            s.maxFeedDivergenceBps = maxFeedDivergenceBps_;
            s.fallbackToSecondary = fallbackToSecondary_;
        } else {
            if (secondaryMaxStale_ != 0 || maxFeedDivergenceBps_ != 0 || fallbackToSecondary_) {
                revert Oracle_InvalidFeedConfig();
            }
            s.secondaryFeed = IAggregatorV3(address(0));
            s.secondaryFeedScale = 0;
            s.secondaryMaxStale = 0;
            s.maxFeedDivergenceBps = 0;
            s.fallbackToSecondary = false;
        }

        emit FeedConfigUpdated(
            primaryFeed_,
            primaryMaxStale_,
            secondaryFeed_,
            secondaryMaxStale_,
            maxFeedDivergenceBps_,
            fallbackToSecondary_
        );
    }

    // ── Feed Config Views ────────────────────────────────────────────────

    function primaryFeed() external view returns (IAggregatorV3) {
        return _s().primaryFeed;
    }

    function primaryFeedScale() external view returns (uint256) {
        return _s().primaryFeedScale;
    }

    function primaryMaxStale() external view returns (uint64) {
        return _s().primaryMaxStale;
    }

    function secondaryFeed() external view returns (IAggregatorV3) {
        return _s().secondaryFeed;
    }

    function secondaryFeedScale() external view returns (uint256) {
        return _s().secondaryFeedScale;
    }

    function secondaryMaxStale() external view returns (uint64) {
        return _s().secondaryMaxStale;
    }

    function maxFeedDivergenceBps() external view returns (uint16) {
        return _s().maxFeedDivergenceBps;
    }

    function fallbackToSecondary() external view returns (bool) {
        return _s().fallbackToSecondary;
    }

    function _requireCode(address target) internal view {
        if (target.code.length == 0) revert Oracle_NoCode(target);
    }

    // ── Pricing Views ────────────────────────────────────────────────────

    /// @inheritdoc IEquityCarryOracle
    function susdfrExitPriceWad() public view override returns (uint256 priceWad) {
        priceWad = IMorphoOracle(susdfrExitOracle).price();
        if (priceWad == 0) revert Oracle_ZeroPrice();
    }

    /// @inheritdoc IEquityCarryOracle
    function targetPriceWad() public view override returns (uint256 priceWad) {
        if (targetPriceMode == TargetPriceMode.ERC4626Share) {
            return _readErc4626SharePriceWad();
        }

        Layout storage s = _s();
        if (address(s.secondaryFeed) == address(0)) {
            return _readFeedWad(s.primaryFeed, s.primaryFeedScale, s.primaryMaxStale);
        }

        (uint256 pWad, bool pOk) = _tryReadFeedWad(s.primaryFeed, s.primaryFeedScale, s.primaryMaxStale);
        (uint256 sWad, bool sOk) = _tryReadFeedWad(s.secondaryFeed, s.secondaryFeedScale, s.secondaryMaxStale);

        if (pOk && sOk) {
            uint256 diff = pWad > sWad ? pWad - sWad : sWad - pWad;
            uint256 maxDiff = Math.mulDiv(pWad, s.maxFeedDivergenceBps, BPS);
            if (diff > maxDiff) revert Oracle_FeedDivergence(pWad, sWad);
            return pWad;
        }
        if (s.fallbackToSecondary) {
            if (pOk) return pWad;
            if (sOk) return sWad;
        }
        // Fail closed with the specific primary/secondary failure reason.
        if (!pOk) return _readFeedWad(s.primaryFeed, s.primaryFeedScale, s.primaryMaxStale);
        return _readFeedWad(s.secondaryFeed, s.secondaryFeedScale, s.secondaryMaxStale);
    }

    /// @dev Uses EIP-4626 `convertToAssets` (never reverts on per-user caps or vault liquidity limits,
    ///      closing `CRV-ECV-04(c)`), probing a `1e6`-unit basket first to eliminate 6-decimal rounding
    ///      error and gracefully falling back to a `1`-unit basket if `1e6 * targetUnit` overflows.
    function _readErc4626SharePriceWad() internal view returns (uint256 priceWad) {
        uint256 basketShares = targetUnit * 1e6;
        try IERC4626(targetAsset).convertToAssets(basketShares) returns (uint256 usdcForBasket) {
            if (usdcForBasket > 0) {
                return Math.mulDiv(usdcForBasket, USDC_TO_WAD, 1e6);
            }
        } catch {}

        uint256 usdcForUnit = IERC4626(targetAsset).convertToAssets(targetUnit);
        if (usdcForUnit == 0) revert Oracle_ZeroPrice();
        return usdcForUnit * USDC_TO_WAD;
    }

    function _tryReadFeedWad(IAggregatorV3 feed, uint256 scale, uint64 maxStale)
        internal
        view
        returns (uint256 priceWad, bool ok)
    {
        try feed.latestRoundData() returns (
            uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound
        ) {
            if (
                answer <= 0 || roundId == 0 || answeredInRound < roundId || updatedAt == 0
                    || updatedAt > block.timestamp || block.timestamp - updatedAt > maxStale
                    || uint256(answer) > type(uint256).max / scale
            ) {
                return (0, false);
            }
            return (uint256(answer) * scale, true);
        } catch {
            return (0, false);
        }
    }

    function _readFeedWad(IAggregatorV3 feed, uint256 scale, uint64 maxStale) internal view returns (uint256) {
        (uint80 roundId, int256 answer,, uint256 updatedAt, uint80 answeredInRound) = feed.latestRoundData();
        if (answer <= 0) revert Oracle_ZeroPrice();
        if (answeredInRound < roundId || roundId == 0) revert Oracle_IncompleteRound(address(feed));
        if (updatedAt == 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxStale) {
            revert Oracle_StaleFeed(address(feed), updatedAt, block.timestamp);
        }
        return uint256(answer) * scale;
    }

    /// @inheritdoc IEquityCarryOracle
    function susdfrToUsdc(uint256 susdfrShares) public view override returns (uint256) {
        if (susdfrShares == 0) return 0;
        return Math.mulDiv(susdfrShares, susdfrExitPriceWad(), ORACLE_SCALE);
    }

    /// @inheritdoc IEquityCarryOracle
    function targetToUsdc(uint256 targetAmount) public view override returns (uint256) {
        if (targetAmount == 0) return 0;
        uint256 byRate = Math.mulDiv(targetAmount, targetPriceWad(), targetUnit * USDC_TO_WAD);
        if (targetPriceMode == TargetPriceMode.ERC4626Share) {
            // Preserve redemption-fee conservatism across both small and capped ERC-4626 vaults (`CRV-ECV-04(b)`, `M-02`):
            // - On direct success: clamp down to `previewRedeem`, falling back to `byRate` ONLY on sub-unit dust (< 1 share).
            // - On capped revert: probe 1 whole share (`targetUnit`) so withdrawal fees remain conservatively priced in NAV.
            try IERC4626(targetAsset).previewRedeem(targetAmount) returns (uint256 previewOut) {
                if (previewOut > 0) return previewOut < byRate ? previewOut : byRate;
                return targetAmount < targetUnit ? byRate : 0;
            } catch {
                try IERC4626(targetAsset).previewRedeem(targetUnit) returns (uint256 unitOut) {
                    if (unitOut == 0) return targetAmount < targetUnit ? byRate : 0;
                    uint256 byPreviewUnit = Math.mulDiv(targetAmount, unitOut, targetUnit);
                    return byPreviewUnit < byRate ? byPreviewUnit : byRate;
                } catch {}
            }
        }
        return byRate;
    }

    /// @inheritdoc IEquityCarryOracle
    function usdcToTargetMin(uint256 usdcAmount, uint16 maxSlippageBps) external view override returns (uint256) {
        if (maxSlippageBps >= BPS) revert Oracle_InvalidSlippageBps(maxSlippageBps);
        if (usdcAmount == 0) return 0;
        uint256 fairTarget = Math.mulDiv(usdcAmount, targetUnit * USDC_TO_WAD, targetPriceWad());
        return Math.mulDiv(fairTarget, BPS - maxSlippageBps, BPS);
    }

    /// @inheritdoc IEquityCarryOracle
    function targetToUsdcMin(uint256 targetAmount, uint16 maxSlippageBps) public view override returns (uint256) {
        if (maxSlippageBps >= BPS) revert Oracle_InvalidSlippageBps(maxSlippageBps);
        if (targetAmount == 0) return 0;
        uint256 fairUsdc = targetToUsdc(targetAmount);
        return Math.mulDiv(fairUsdc, BPS - maxSlippageBps, BPS);
    }

    /// @inheritdoc IEquityCarryOracle
    function emergencyTargetToUsdcMin(uint256 targetAmount, uint16 maxSlippageBps)
        external
        view
        override
        returns (uint256)
    {
        if (maxSlippageBps >= BPS) revert Oracle_InvalidSlippageBps(maxSlippageBps);
        if (targetAmount == 0) return 0;
        if (targetPriceMode == TargetPriceMode.ERC4626Share) {
            return targetToUsdcMin(targetAmount, maxSlippageBps);
        }

        Layout storage s = _s();
        (uint256 pWad, bool pOk) = _tryReadFeedWad(s.primaryFeed, s.primaryFeedScale, EMERGENCY_MAX_STALE);
        uint256 emergPriceWad;
        if (address(s.secondaryFeed) != address(0)) {
            (uint256 sWad, bool sOk) = _tryReadFeedWad(s.secondaryFeed, s.secondaryFeedScale, EMERGENCY_MAX_STALE);
            if (pOk && sOk) {
                // Enforce divergence ceiling even in emergency mode so a corrupted secondary feed cannot
                // collapse the deleveraging slippage floor (`H-03`).
                uint256 hi = pWad > sWad ? pWad : sWad;
                uint256 lo = pWad < sWad ? pWad : sWad;
                uint256 maxEmergDivBps = s.maxFeedDivergenceBps > MAX_EMERGENCY_DISCOUNT_BPS
                    ? s.maxFeedDivergenceBps
                    : MAX_EMERGENCY_DISCOUNT_BPS;
                if (hi - lo > Math.mulDiv(hi, maxEmergDivBps, BPS)) revert Oracle_FeedDivergence(pWad, sWad);
                emergPriceWad = lo;
            } else if (pOk) {
                emergPriceWad = pWad;
            } else if (sOk) {
                emergPriceWad = sWad;
            } else {
                emergPriceWad = _readFeedWad(s.primaryFeed, s.primaryFeedScale, EMERGENCY_MAX_STALE);
            }
        } else {
            emergPriceWad = pOk ? pWad : _readFeedWad(s.primaryFeed, s.primaryFeedScale, EMERGENCY_MAX_STALE);
        }

        uint256 emergDiscountBps = uint256(maxSlippageBps) * 5;
        if (emergDiscountBps > MAX_EMERGENCY_DISCOUNT_BPS) emergDiscountBps = MAX_EMERGENCY_DISCOUNT_BPS;
        uint256 fairUsdc = Math.mulDiv(targetAmount, emergPriceWad, targetUnit * USDC_TO_WAD);
        return Math.mulDiv(fairUsdc, BPS - emergDiscountBps, BPS);
    }

    /// @inheritdoc IEquityCarryOracle
    function usdcToSusdfrMin(uint256 usdcAmount, uint16 maxSlippageBps) external view override returns (uint256) {
        if (maxSlippageBps >= BPS) revert Oracle_InvalidSlippageBps(maxSlippageBps);
        if (usdcAmount == 0) return 0;
        uint256 fairShares = Math.mulDiv(usdcAmount, ORACLE_SCALE, susdfrExitPriceWad());
        return Math.mulDiv(fairShares, BPS - maxSlippageBps, BPS);
    }

    /// @inheritdoc IEquityCarryOracle
    function susdfrToUsdcMin(uint256 susdfrShares, uint16 maxSlippageBps) external view override returns (uint256) {
        if (maxSlippageBps >= BPS) revert Oracle_InvalidSlippageBps(maxSlippageBps);
        if (susdfrShares == 0) return 0;
        uint256 fairUsdc = susdfrToUsdc(susdfrShares);
        return Math.mulDiv(fairUsdc, BPS - maxSlippageBps, BPS);
    }

    /// @inheritdoc IEquityCarryOracle
    function isWithinTargetPriceCollar(uint256 usdcAmount, uint256 targetAmount, uint16 maxDeviationBps)
        external
        view
        override
        returns (bool)
    {
        if (maxDeviationBps >= BPS) revert Oracle_InvalidSlippageBps(maxDeviationBps);
        if (usdcAmount == 0 || targetAmount == 0) return false;
        uint256 priceWad = targetPriceWad();
        uint256 denom = targetUnit * USDC_TO_WAD;
        uint256 fairFloor = Math.mulDiv(targetAmount, priceWad, denom, Math.Rounding.Floor);
        uint256 fairCeil = Math.mulDiv(targetAmount, priceWad, denom, Math.Rounding.Ceil);
        uint256 minAllowed = Math.mulDiv(fairFloor, BPS - maxDeviationBps, BPS, Math.Rounding.Floor);
        uint256 maxAllowed = Math.mulDiv(fairCeil, BPS + maxDeviationBps, BPS, Math.Rounding.Ceil);
        return usdcAmount >= minAllowed && usdcAmount <= maxAllowed;
    }

    /// @inheritdoc IEquityCarryOracle
    function morphoPositionHealth(address vault)
        external
        view
        override
        returns (uint256 collateralUsdc, uint256 debtUsdc, uint256 ltvBps, uint256 borrowRateBps)
    {
        MorphoMarketParams memory mp = IMorphoBlue(morpho).idToMarketParams(morphoMarketId);
        MorphoMarketState memory ms = IMorphoBlue(morpho).market(morphoMarketId);
        MorphoPosition memory pos = IMorphoBlue(morpho).position(morphoMarketId, vault);

        uint256 liveBorrowAssets = uint256(ms.totalBorrowAssets);
        uint256 ratePerSec = mp.irm == address(0) ? 0 : IMorphoIrm(mp.irm).borrowRateView(mp, ms);
        borrowRateBps = Math.mulDiv(ratePerSec * YEAR_SECONDS, BPS, WAD);

        if (block.timestamp > ms.lastUpdate && liveBorrowAssets > 0 && ratePerSec > 0) {
            uint256 elapsed = block.timestamp - uint256(ms.lastUpdate);
            uint256 interest =
                Math.mulDiv(liveBorrowAssets, _wTaylorCompounded(ratePerSec, elapsed), WAD, Math.Rounding.Ceil);
            liveBorrowAssets += interest;
        }

        if (pos.collateral > 0) {
            collateralUsdc = susdfrToUsdc(uint256(pos.collateral));
        }
        if (pos.borrowShares > 0) {
            debtUsdc = Math.mulDiv(
                uint256(pos.borrowShares),
                liveBorrowAssets + MORPHO_VIRTUAL_ASSETS,
                uint256(ms.totalBorrowShares) + MORPHO_VIRTUAL_SHARES,
                Math.Rounding.Ceil
            );
        }

        if (debtUsdc == 0) {
            ltvBps = 0;
        } else if (collateralUsdc == 0) {
            ltvBps = type(uint256).max;
        } else {
            ltvBps = Math.mulDiv(debtUsdc, BPS, collateralUsdc, Math.Rounding.Ceil);
        }
    }

    /// @inheritdoc IEquityCarryOracle
    function isCreditExitHealthy() external view override returns (bool) {
        if (IPausableToken(usdfr).paused()) return false;
        if (IPausableToken(susdfr).paused()) return false;
        address imp = IsUSDfr(susdfr).impairmentSource();
        if (imp == address(0)) return false;
        if (IImpairmentSource(imp).unresolvedPastDueExposure() != 0) return false;

        // Fail closed if sUSDfr deposit/accrual admission is unavailable (`paused`, stale accrual, or degenerate).
        (bool okMaxDep, bytes memory retMaxDep) =
            susdfr.staticcall(abi.encodeCall(IERC4626.maxDeposit, (address(this))));
        if (!okMaxDep || retMaxDep.length != 32 || abi.decode(retMaxDep, (uint256)) == 0) return false;

        // Fail closed if RedemptionQueue is paused (when wired on sUSDfr).
        address queueAddr = IsUSDfr(susdfr).redemptionQueue();
        if (queueAddr != address(0) && _isPausedOrBad(queueAddr)) return false;

        // If the exit oracle exposes `controller()` (canonical `SUSDfrExitValueOracle`), fail closed if paused.
        address ctrlAddr = _readExitOracleModule(IExitOracleWithModules.controller.selector);
        if (ctrlAddr != address(0) && _isPausedOrBad(ctrlAddr)) return false;

        // If the exit oracle exposes `reserves()` (canonical `SUSDfrExitValueOracle`), verify full reserve health.
        address resAddr = _readExitOracleModule(IExitOracleWithModules.reserves.selector);
        if (resAddr != address(0) && !_isReserveHealthy(resAddr)) return false;
        return true;
    }

    function _readExitOracleModule(bytes4 selector) internal view returns (address) {
        (bool ok, bytes memory ret) = susdfrExitOracle.staticcall(abi.encodeWithSelector(selector));
        if (!ok || ret.length != 32) return address(0);
        return abi.decode(ret, (address));
    }

    function _isPausedOrBad(address target) internal view returns (bool) {
        (bool ok, bytes memory ret) = target.staticcall(abi.encodeCall(IPausableToken.paused, ()));
        return !ok || ret.length != 32 || abi.decode(ret, (bool));
    }

    function _isReserveHealthy(address resAddr) internal view returns (bool) {
        if (_isPausedOrBad(resAddr)) return false;
        (bool okLock, bytes memory retLock) =
            resAddr.staticcall(abi.encodeCall(IReserveExitLock.reserveLossExitsLocked, ()));
        if (!okLock || retLock.length != 32 || abi.decode(retLock, (bool))) return false;
        (bool okShort, bytes memory retShort) =
            resAddr.staticcall(abi.encodeCall(IReserveExitLock.idleCustodyShortfall, ()));
        if (!okShort || retShort.length != 32 || abi.decode(retShort, (uint256)) != 0) return false;
        (bool okFresh,) = resAddr.staticcall(abi.encodeCall(IReserveExitLock.requireAccrualFresh, ()));
        return okFresh;
    }

    /// @dev Morpho Blue's exact 3rd-order Taylor compounding approximation `exp(x * n) - 1`.
    function _wTaylorCompounded(uint256 x, uint256 n) internal pure returns (uint256) {
        uint256 firstTerm = x * n;
        uint256 secondTerm = Math.mulDiv(firstTerm, firstTerm, 2 * WAD);
        uint256 thirdTerm = Math.mulDiv(secondTerm, firstTerm, 3 * WAD);
        return firstTerm + secondTerm + thirdTerm;
    }
}
