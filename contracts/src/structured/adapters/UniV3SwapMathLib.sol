// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title UniV3SwapMathLib
/// @notice Pure-view Q96 concentrated-liquidity swap math shared by `UniswapV3DexSwapAdapter` and
///         `UniswapV4DexSwapAdapter` to simulate multi-tick exact-input swaps strictly inside
///         `STATICCALL` (`view`) without mutating storage or transient storage.
/// @dev Matches Uniswap v3/v4 `TickMath`, `SqrtPriceMath`, `SwapMath`, and `TickBitmap` rounding
///      directionality so on-chain `quoteExactIn()` agrees with live `SwapRouter02` and
///      `PoolManager.swap()` execution while remaining bounded in gas (`MAX_TICK_STEPS = 64`).
library UniV3SwapMathLib {
    uint256 internal constant Q96 = 1 << 96;
    uint256 internal constant FEE_PIPS_DENOM = 1_000_000;
    int24 internal constant MIN_TICK = -887_272;
    int24 internal constant MAX_TICK = 887_272;
    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;
    uint256 internal constant MAX_TICK_STEPS = 64;

    struct StepResult {
        uint160 sqrtRatioNextX96;
        uint256 amountIn;
        uint256 amountOut;
        uint256 feeAmount;
        bool ok;
    }

    /// @notice Calculates `sqrt(1.0001^tick) * 2^96` matching Uniswap v3/v4 `TickMath.getSqrtRatioAtTick`.
    function getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96, bool ok) {
        if (tick < MIN_TICK || tick > MAX_TICK) return (0, false);
        unchecked {
            uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
            uint256 ratio =
                absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

            if (tick > 0) ratio = type(uint256).max / ratio;
            sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
            ok = true;
        }
    }

    /// @notice Computes the bitmap word position and bit position for searching the next initialized tick.
    function nextTickSearchWord(int24 tick, int24 tickSpacing, bool zeroForOne)
        internal
        pure
        returns (int24 compressed, int16 wordPos, uint8 bitPos)
    {
        compressed = tick / tickSpacing;
        if (tick < 0 && tick % tickSpacing != 0) {
            compressed -= 1;
        }
        if (zeroForOne) {
            wordPos = int16(compressed >> 8);
            bitPos = uint8(uint24(compressed) & 0xff);
        } else {
            int24 nextCompressed = compressed + 1;
            wordPos = int16(nextCompressed >> 8);
            bitPos = uint8(uint24(nextCompressed) & 0xff);
        }
    }

    /// @notice Resolves the next initialized (or word-boundary) tick from a fetched bitmap word.
    function resolveNextTick(int24 compressed, int24 tickSpacing, uint8 bitPos, uint256 bitmapWord, bool zeroForOne)
        internal
        pure
        returns (int24 tickNext, bool initialized)
    {
        if (zeroForOne) {
            uint256 mask = (uint256(1) << bitPos) - 1 + (uint256(1) << bitPos);
            uint256 masked = bitmapWord & mask;
            initialized = masked != 0;
            tickNext = initialized
                ? (compressed - int24(uint24(bitPos - mostSignificantBit(masked)))) * tickSpacing
                : (compressed - int24(uint24(bitPos))) * tickSpacing;
        } else {
            uint256 mask = ~((uint256(1) << bitPos) - 1);
            uint256 masked = bitmapWord & mask;
            initialized = masked != 0;
            tickNext = initialized
                ? (compressed + 1 + int24(uint24(leastSignificantBit(masked) - bitPos))) * tickSpacing
                : (compressed + 1 + int24(uint24(type(uint8).max - bitPos))) * tickSpacing;
        }
    }

    /// @notice Computes one exact-input swap step between `sqrtRatioCurrentX96` and `sqrtRatioTargetX96`.
    function computeExactInStep(
        uint160 sqrtRatioCurrentX96,
        uint160 sqrtRatioTargetX96,
        uint128 liquidity,
        uint256 amountRemaining,
        uint24 feePips
    ) internal pure returns (StepResult memory res) {
        if (feePips >= FEE_PIPS_DENOM || sqrtRatioCurrentX96 == 0 || sqrtRatioTargetX96 == 0) {
            return res;
        }

        bool zeroForOne = sqrtRatioCurrentX96 >= sqrtRatioTargetX96;

        // Zero liquidity inside this tick range: advance price directly to target tick with zero fill.
        if (liquidity == 0) {
            res.sqrtRatioNextX96 = sqrtRatioTargetX96;
            res.ok = true;
            return res;
        }

        uint256 amountRemainingLessFee = Math.mulDiv(amountRemaining, FEE_PIPS_DENOM - feePips, FEE_PIPS_DENOM);

        uint256 amountInToTarget = zeroForOne
            ? getAmount0Delta(sqrtRatioTargetX96, sqrtRatioCurrentX96, liquidity, true)
            : getAmount1Delta(sqrtRatioCurrentX96, sqrtRatioTargetX96, liquidity, true);

        if (amountRemainingLessFee >= amountInToTarget) {
            res.sqrtRatioNextX96 = sqrtRatioTargetX96;
        } else {
            (uint160 nextSqrt, bool ok) =
                getNextSqrtPriceFromInput(sqrtRatioCurrentX96, liquidity, amountRemainingLessFee, zeroForOne);
            if (!ok) return res;
            res.sqrtRatioNextX96 = nextSqrt;
        }

        bool reachedTarget = sqrtRatioTargetX96 == res.sqrtRatioNextX96;

        if (zeroForOne) {
            res.amountIn = reachedTarget
                ? amountInToTarget
                : getAmount0Delta(res.sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, true);
            res.amountOut = getAmount1Delta(res.sqrtRatioNextX96, sqrtRatioCurrentX96, liquidity, false);
        } else {
            res.amountIn = reachedTarget
                ? amountInToTarget
                : getAmount1Delta(sqrtRatioCurrentX96, res.sqrtRatioNextX96, liquidity, true);
            res.amountOut = getAmount0Delta(sqrtRatioCurrentX96, res.sqrtRatioNextX96, liquidity, false);
        }

        if (!reachedTarget) {
            if (res.amountIn > amountRemaining) return StepResult(0, 0, 0, 0, false);
            res.feeAmount = amountRemaining - res.amountIn;
        } else {
            res.feeAmount = Math.mulDiv(res.amountIn, feePips, FEE_PIPS_DENOM - feePips, Math.Rounding.Ceil);
            if (res.amountIn + res.feeAmount > amountRemaining) {
                res.feeAmount = amountRemaining - res.amountIn;
            }
        }
        res.ok = true;
    }

    /// @notice Applies a signed liquidity delta cleanly, returning `ok = false` on underflow/overflow.
    function addLiquidityDelta(uint128 x, int128 y) internal pure returns (uint128 z, bool ok) {
        if (y < 0) {
            uint128 absY = y == type(int128).min ? uint128(1) << 127 : uint128(-y);
            if (absY > x) return (0, false);
            unchecked {
                z = x - absY;
            }
            return (z, true);
        }
        uint128 posY = uint128(y);
        if (posY > type(uint128).max - x) return (0, false);
        unchecked {
            z = x + posY;
        }
        return (z, true);
    }

    /// @notice Combines Uniswap v4 protocol fee (packed 24-bit: low 12 bits zeroForOne, high 12 bits oneForZero)
    ///         and LP fee into the exact total swap fee in pips (`1e6` denominator).
    function combineV4SwapFee(uint24 protocolFeePacked, uint24 lpFee, bool zeroForOne)
        internal
        pure
        returns (uint24 swapFee, bool ok)
    {
        if (lpFee >= FEE_PIPS_DENOM) return (0, false);
        uint256 pFee = zeroForOne ? uint256(protocolFeePacked & 0xfff) : uint256((protocolFeePacked >> 12) & 0xfff);
        if (pFee == 0) return (lpFee, true);
        if (pFee >= FEE_PIPS_DENOM) return (0, false);
        // Exact v4 `ProtocolFeeLibrary.calculateSwapFee`: pFee + lpFee - (pFee * lpFee / 1e6)
        uint256 combined = pFee + uint256(lpFee) - ((pFee * uint256(lpFee)) / FEE_PIPS_DENOM);
        if (combined >= FEE_PIPS_DENOM) return (0, false);
        return (uint24(combined), true);
    }

    function getAmount0Delta(uint160 sqrtRatioAX96, uint160 sqrtRatioBX96, uint128 liquidity, bool roundUp)
        internal
        pure
        returns (uint256 amount0)
    {
        if (sqrtRatioAX96 > sqrtRatioBX96) (sqrtRatioAX96, sqrtRatioBX96) = (sqrtRatioBX96, sqrtRatioAX96);
        uint256 numerator1 = uint256(liquidity) << 96;
        uint256 numerator2 = sqrtRatioBX96 - sqrtRatioAX96;
        if (roundUp) {
            return Math.ceilDiv(Math.mulDiv(numerator1, numerator2, sqrtRatioBX96, Math.Rounding.Ceil), sqrtRatioAX96);
        }
        return Math.mulDiv(numerator1, numerator2, sqrtRatioBX96) / sqrtRatioAX96;
    }

    function getAmount1Delta(uint160 sqrtRatioAX96, uint160 sqrtRatioBX96, uint128 liquidity, bool roundUp)
        internal
        pure
        returns (uint256 amount1)
    {
        if (sqrtRatioAX96 > sqrtRatioBX96) (sqrtRatioAX96, sqrtRatioBX96) = (sqrtRatioBX96, sqrtRatioAX96);
        return Math.mulDiv(
            liquidity, sqrtRatioBX96 - sqrtRatioAX96, Q96, roundUp ? Math.Rounding.Ceil : Math.Rounding.Floor
        );
    }

    function getNextSqrtPriceFromInput(uint160 sqrtPX96, uint128 liquidity, uint256 amountIn, bool zeroForOne)
        internal
        pure
        returns (uint160 sqrtQX96, bool ok)
    {
        if (sqrtPX96 == 0 || liquidity == 0) return (0, false);
        if (amountIn == 0) return (sqrtPX96, true);

        if (zeroForOne) {
            uint256 numerator1 = uint256(liquidity) << 96;
            uint256 product;
            unchecked {
                product = amountIn * sqrtPX96;
            }
            uint256 next;
            if (product / amountIn == sqrtPX96) {
                uint256 denominator;
                unchecked {
                    denominator = numerator1 + product;
                }
                if (denominator >= numerator1) {
                    next = Math.mulDiv(numerator1, sqrtPX96, denominator, Math.Rounding.Ceil);
                    if (next < MIN_SQRT_RATIO || next > MAX_SQRT_RATIO) return (0, false);
                    return (uint160(next), true);
                }
            }
            uint256 denomFallback = (numerator1 / sqrtPX96) + amountIn;
            if (denomFallback == 0) return (0, false);
            next = Math.ceilDiv(numerator1, denomFallback);
            if (next < MIN_SQRT_RATIO || next > MAX_SQRT_RATIO) return (0, false);
            return (uint160(next), true);
        } else {
            uint256 quotient =
                amountIn <= type(uint160).max ? (amountIn << 96) / liquidity : Math.mulDiv(amountIn, Q96, liquidity);
            uint256 next = uint256(sqrtPX96) + quotient;
            if (next > MAX_SQRT_RATIO) return (0, false);
            return (uint160(next), true);
        }
    }

    function mostSignificantBit(uint256 x) internal pure returns (uint8 r) {
        unchecked {
            if (x >= 0x100000000000000000000000000000000) {
                x >>= 128;
                r += 128;
            }
            if (x >= 0x10000000000000000) {
                x >>= 64;
                r += 64;
            }
            if (x >= 0x100000000) {
                x >>= 32;
                r += 32;
            }
            if (x >= 0x10000) {
                x >>= 16;
                r += 16;
            }
            if (x >= 0x100) {
                x >>= 8;
                r += 8;
            }
            if (x >= 0x10) {
                x >>= 4;
                r += 4;
            }
            if (x >= 0x4) {
                x >>= 2;
                r += 2;
            }
            if (x >= 0x2) r += 1;
        }
    }

    function leastSignificantBit(uint256 x) internal pure returns (uint8 r) {
        unchecked {
            r = 255;
            if (x & type(uint128).max > 0) {
                r -= 128;
            } else {
                x >>= 128;
            }
            if (x & type(uint64).max > 0) {
                r -= 64;
            } else {
                x >>= 64;
            }
            if (x & type(uint32).max > 0) {
                r -= 32;
            } else {
                x >>= 32;
            }
            if (x & type(uint16).max > 0) {
                r -= 16;
            } else {
                x >>= 16;
            }
            if (x & type(uint8).max > 0) {
                r -= 8;
            } else {
                x >>= 8;
            }
            if (x & 0xf > 0) {
                r -= 4;
            } else {
                x >>= 4;
            }
            if (x & 0x3 > 0) {
                r -= 2;
            } else {
                x >>= 2;
            }
            if (x & 0x1 > 0) r -= 1;
        }
    }
}
