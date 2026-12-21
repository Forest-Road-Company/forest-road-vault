// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IDexSwapAdapter} from "../interfaces/IBestExecutionRoute.sol";
import {UniV3SwapMathLib} from "./UniV3SwapMathLib.sol";

interface IUniswapV3FactoryMinimal {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

interface IUniswapV3PoolMinimal {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    function liquidity() external view returns (uint128);
    function tickSpacing() external view returns (int24);
    function tickBitmap(int16 wordPosition) external view returns (uint256);

    function ticks(int24 tick)
        external
        view
        returns (
            uint128 liquidityGross,
            int128 liquidityNet,
            uint256 feeGrowthOutside0X128,
            uint256 feeGrowthOutside1X128,
            int56 tickCumulativeOutside,
            uint160 secondsPerLiquidityOutsideX128,
            uint32 secondsOutside,
            bool initialized
        );
}

interface ISwapRouter02Minimal {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @title UniswapV3DexSwapAdapter
/// @notice Production, fail-closed, zero-custody `IDexSwapAdapter` for Uniswap v3 (`SwapRouter02`).
/// @dev Evaluates governance-allowlisted single-hop and multi-hop paths (up to 3 hops, e.g.
///      `USDC -> QQQx` or `USDC -> WETH -> QQQx`) using pure-view `UniV3SwapMathLib` quoting
///      inside `STATICCALL` and executes through canonical `SwapRouter02`.
///      Never trusts untrusted caller-supplied pools/paths; `swapData` may only be empty (auto-best)
///      or `abi.encode(uint256 pathIndex)` selecting one registered active path.
contract UniswapV3DexSwapAdapter is AccessControlDefaultAdminRules, ReentrancyGuard, IDexSwapAdapter {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant MAX_PATHS = 8;
    uint256 public constant MAX_HOPS = 3;

    ISwapRouter02Minimal public immutable swapRouter;
    IUniswapV3FactoryMinimal public immutable factory;
    address public immutable tokenA;
    address public immutable tokenB;
    /// @notice When `false`, disables `tokenB -> tokenA` sells (required for share-based rebasing tokens
    ///         such as Backed `QQQx`/`SPYx` whose 1-wei floor rounding reverts Uniswap v3 `swap()` with `'IIA'`).
    bool public immutable allowBtoA;

    /// @notice Allowlisted Uniswap v3 multi-hop path entry.
    /// @dev LAYOUT-FROZEN: stored as dynamic-array elements in `Layout.pathsAtoB`/`pathsBtoA`; never reorder or append fields.
    struct RoutePath {
        address[] tokens;
        uint24[] fees;
        address[] pools;
        bytes encodedPath;
        bool active;
    }

    /// @custom:storage-location erc7201:forestroad.storage.UniswapV3DexSwapAdapter
    struct Layout {
        address authorizedCaller;
        bool paused;
        RoutePath[] pathsAtoB;
        RoutePath[] pathsBtoA;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.UniswapV3DexSwapAdapter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant UNISWAP_V3_DEX_SWAP_ADAPTER_STORAGE_LOCATION =
        0xa91a8c5baa6ab06bc4a1e0c4bae0cbf3f6d6cc23cc3f3498ffeb15256f45c800;

    struct QuoteState {
        uint160 sqrtPriceX96;
        int24 tick;
        int24 tickSpacing;
        uint128 liq;
        uint256 amountRemaining;
        uint256 amountOut;
    }

    event CallerBound(address indexed authorizedCaller);
    event PathAdded(bool indexed aToB, uint256 indexed index, address[] tokens, uint24[] fees);
    event PathReplaced(bool indexed aToB, uint256 indexed index, address[] tokens, uint24[] fees);
    event PathActiveUpdated(bool indexed aToB, uint256 indexed index, bool active);
    event PausedUpdated(bool paused);
    event StrayTokenRescued(address indexed token, address indexed to, uint256 amount);

    error UniV3Adapter_ZeroAddress();
    error UniV3Adapter_NotAContract(address target);
    error UniV3Adapter_IdenticalTokens();
    error UniV3Adapter_CallerAlreadyBound();
    error UniV3Adapter_UnauthorizedCaller(address caller);
    error UniV3Adapter_UnauthorizedGuardian(address caller);
    error UniV3Adapter_Paused();
    error UniV3Adapter_BtoADisabled();
    error UniV3Adapter_InvalidPair(address tokenIn, address tokenOut);
    error UniV3Adapter_ZeroAmount();
    error UniV3Adapter_InvalidRecipient();
    error UniV3Adapter_InvalidPath();
    error UniV3Adapter_PoolNotFound(address token0, address token1, uint24 fee);
    error UniV3Adapter_MaxPathsReached();
    error UniV3Adapter_InvalidPathIndex(uint256 index);
    error UniV3Adapter_PathMustBeInactive(uint256 index);
    error UniV3Adapter_InvalidSwapData();
    error UniV3Adapter_NoAvailablePath();
    error UniV3Adapter_InputNotFullyConsumed(uint256 remaining);
    error UniV3Adapter_SlippageExceeded(uint256 minOut, uint256 actualOut);

    constructor(
        address initialAdmin,
        address guardian,
        address swapRouter_,
        address factory_,
        address tokenA_,
        address tokenB_,
        bool allowBtoA_
    ) AccessControlDefaultAdminRules(2 days, initialAdmin) {
        if (
            initialAdmin == address(0) || guardian == address(0) || swapRouter_ == address(0) || factory_ == address(0)
                || tokenA_ == address(0) || tokenB_ == address(0)
        ) {
            revert UniV3Adapter_ZeroAddress();
        }
        if (tokenA_ == tokenB_) revert UniV3Adapter_IdenticalTokens();
        if (swapRouter_.code.length == 0) revert UniV3Adapter_NotAContract(swapRouter_);
        if (factory_.code.length == 0) revert UniV3Adapter_NotAContract(factory_);
        if (tokenA_.code.length == 0) revert UniV3Adapter_NotAContract(tokenA_);
        if (tokenB_.code.length == 0) revert UniV3Adapter_NotAContract(tokenB_);

        swapRouter = ISwapRouter02Minimal(swapRouter_);
        factory = IUniswapV3FactoryMinimal(factory_);
        tokenA = tokenA_;
        tokenB = tokenB_;
        allowBtoA = allowBtoA_;
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    function _s() private pure returns (Layout storage $) {
        assembly {
            $.slot := UNISWAP_V3_DEX_SWAP_ADAPTER_STORAGE_LOCATION
        }
    }

    function authorizedCaller() external view returns (address) {
        return _s().authorizedCaller;
    }

    function paused() external view returns (bool) {
        return _s().paused;
    }

    /// @notice Permanently binds the single `DexSpotSwapRoute` caller allowed to execute swaps.
    function bindCallerOnce(address caller) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Layout storage s = _s();
        if (s.authorizedCaller != address(0)) revert UniV3Adapter_CallerAlreadyBound();
        if (caller == address(0)) revert UniV3Adapter_ZeroAddress();
        if (caller.code.length == 0) revert UniV3Adapter_NotAContract(caller);
        s.authorizedCaller = caller;
        emit CallerBound(caller);
    }

    function setPaused(bool paused_) external {
        if (!paused_) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert UniV3Adapter_UnauthorizedGuardian(msg.sender);
        }
        _s().paused = paused_;
        emit PausedUpdated(paused_);
    }

    /// @notice Rescues stray ERC-20 tokens accidentally sent directly to this zero-custody adapter.
    function rescueStrayToken(address token, address to)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (uint256 amount)
    {
        if (token == address(0) || to == address(0) || to == address(this)) revert UniV3Adapter_ZeroAddress();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert UniV3Adapter_ZeroAmount();
        IERC20(token).safeTransfer(to, amount);
        emit StrayTokenRescued(token, to, amount);
    }

    /// @notice Registers one allowlisted path for `A -> B` (`aToB = true`) or `B -> A` (`aToB = false`).
    function addPath(address[] calldata tokens, uint24[] calldata fees)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        returns (uint256 index)
    {
        (bool aToB, address[] memory pools, bytes memory encoded) = _validatePath(tokens, fees);
        Layout storage s = _s();
        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (list.length >= MAX_PATHS) revert UniV3Adapter_MaxPathsReached();
        index = list.length;
        list.push();
        _storePath(list[index], tokens, fees, pools, encoded);
        emit PathAdded(aToB, index, tokens, fees);
    }

    /// @notice Registers both `A -> B` and reversed `B -> A` paths atomically (only when `allowBtoA == true`).
    function addBidirectionalPath(address[] calldata tokensAtoB, uint24[] calldata feesAtoB)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        returns (uint256 indexAtoB, uint256 indexBtoA)
    {
        if (!allowBtoA) revert UniV3Adapter_BtoADisabled();
        (bool isForward, address[] memory poolsFwd, bytes memory encodedFwd) = _validatePath(tokensAtoB, feesAtoB);
        if (!isForward) revert UniV3Adapter_InvalidPath();
        Layout storage s = _s();
        if (s.pathsAtoB.length >= MAX_PATHS || s.pathsBtoA.length >= MAX_PATHS) {
            revert UniV3Adapter_MaxPathsReached();
        }

        indexAtoB = s.pathsAtoB.length;
        s.pathsAtoB.push();
        _storePath(s.pathsAtoB[indexAtoB], tokensAtoB, feesAtoB, poolsFwd, encodedFwd);
        emit PathAdded(true, indexAtoB, tokensAtoB, feesAtoB);

        indexBtoA = _pushReversedPath(tokensAtoB, feesAtoB, poolsFwd);
    }

    function _pushReversedPath(address[] calldata tokensFwd, uint24[] calldata feesFwd, address[] memory poolsFwd)
        internal
        returns (uint256 indexBtoA)
    {
        uint256 n = tokensFwd.length;
        uint256 hops = feesFwd.length;
        address[] memory revTokens = new address[](n);
        uint24[] memory revFees = new uint24[](hops);
        address[] memory revPools = new address[](hops);
        for (uint256 i = 0; i < n; ++i) {
            revTokens[i] = tokensFwd[n - 1 - i];
        }
        for (uint256 i = 0; i < hops; ++i) {
            revFees[i] = feesFwd[hops - 1 - i];
            revPools[i] = poolsFwd[hops - 1 - i];
        }
        bytes memory encodedRev = _encodePathMemory(revTokens, revFees);

        RoutePath[] storage revList = _s().pathsBtoA;
        indexBtoA = revList.length;
        revList.push();
        _storePathMemory(revList[indexBtoA], revTokens, revFees, revPools, encodedRev);
        emit PathAdded(false, indexBtoA, revTokens, revFees);
    }

    /// @notice Replaces a previously deactivated path slot so `MAX_PATHS` can never be permanently exhausted.
    function replaceInactivePath(uint256 index, address[] calldata tokens, uint24[] calldata fees)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        (bool aToB, address[] memory pools, bytes memory encoded) = _validatePath(tokens, fees);
        Layout storage s = _s();
        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV3Adapter_InvalidPathIndex(index);
        if (list[index].active) revert UniV3Adapter_PathMustBeInactive(index);
        _storePath(list[index], tokens, fees, pools, encoded);
        emit PathReplaced(aToB, index, tokens, fees);
    }

    function setPathActive(bool aToB, uint256 index, bool active) external {
        if (active) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert UniV3Adapter_UnauthorizedGuardian(msg.sender);
        }
        Layout storage s = _s();
        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV3Adapter_InvalidPathIndex(index);
        list[index].active = active;
        emit PathActiveUpdated(aToB, index, active);
    }

    function pathCount(bool aToB) external view returns (uint256) {
        Layout storage s = _s();
        return aToB ? s.pathsAtoB.length : s.pathsBtoA.length;
    }

    function getPath(bool aToB, uint256 index)
        external
        view
        returns (address[] memory tokens, uint24[] memory fees, address[] memory pools, bool active)
    {
        Layout storage s = _s();
        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV3Adapter_InvalidPathIndex(index);
        RoutePath storage p = list[index];
        return (p.tokens, p.fees, p.pools, p.active);
    }

    /// @inheritdoc IDexSwapAdapter
    function quoteExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata swapData)
        external
        view
        override
        returns (uint256 expectedOut, bool available)
    {
        Layout storage s = _s();
        if (s.paused || amountIn == 0) return (0, false);
        (bool validPair, bool aToB) = _resolveDirection(tokenIn, tokenOut);
        if (!validPair) return (0, false);

        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (swapData.length == 32) {
            uint256 idx = abi.decode(swapData, (uint256));
            if (idx >= list.length || !list[idx].active) return (0, false);
            return _quotePath(list[idx], amountIn);
        }
        if (swapData.length != 0) return (0, false);
        return _quoteBestPath(list, amountIn);
    }

    function _quoteBestPath(RoutePath[] storage list, uint256 amountIn)
        internal
        view
        returns (uint256 bestOut, bool found)
    {
        uint256 len = list.length;
        for (uint256 i = 0; i < len; ++i) {
            if (!list[i].active) continue;
            (uint256 q, bool ok) = _quotePath(list[i], amountIn);
            if (ok && q > bestOut) {
                bestOut = q;
                found = true;
            }
        }
    }

    /// @inheritdoc IDexSwapAdapter
    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata swapData
    ) external override nonReentrant returns (uint256 actualOut) {
        Layout storage s = _s();
        if (s.authorizedCaller == address(0) || msg.sender != s.authorizedCaller) {
            revert UniV3Adapter_UnauthorizedCaller(msg.sender);
        }
        if (s.paused) revert UniV3Adapter_Paused();
        if (amountIn == 0) revert UniV3Adapter_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert UniV3Adapter_InvalidRecipient();

        (bool validPair, bool aToB) = _resolveDirection(tokenIn, tokenOut);
        if (!validPair) revert UniV3Adapter_InvalidPair(tokenIn, tokenOut);

        RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        uint256 chosenIdx = _selectExecutionPath(list, amountIn, swapData);
        return _executeV3Swap(list[chosenIdx], tokenIn, tokenOut, amountIn, minAmountOut, recipient);
    }

    function _executeV3Swap(
        RoutePath storage path,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) internal returns (uint256 actualOut) {
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(recipient);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(address(swapRouter), amountIn);

        if (path.fees.length == 1) {
            swapRouter.exactInputSingle(
                ISwapRouter02Minimal.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: tokenOut,
                    fee: path.fees[0],
                    recipient: recipient,
                    amountIn: amountIn,
                    amountOutMinimum: minAmountOut,
                    sqrtPriceLimitX96: 0
                })
            );
        } else {
            swapRouter.exactInput(
                ISwapRouter02Minimal.ExactInputParams({
                    path: path.encodedPath,
                    recipient: recipient,
                    amountIn: amountIn,
                    amountOutMinimum: minAmountOut
                })
            );
        }

        IERC20(tokenIn).forceApprove(address(swapRouter), 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert UniV3Adapter_InputNotFullyConsumed(inAfter - inBefore);

        actualOut = IERC20(tokenOut).balanceOf(recipient) - outBefore;
        if (actualOut < minAmountOut) revert UniV3Adapter_SlippageExceeded(minAmountOut, actualOut);
    }

    // ── Internal Pure-View Quoting & Validation ──────────────────────────

    function _selectExecutionPath(RoutePath[] storage list, uint256 amountIn, bytes calldata swapData)
        internal
        view
        returns (uint256 chosenIdx)
    {
        if (swapData.length == 32) {
            uint256 idx = abi.decode(swapData, (uint256));
            if (idx >= list.length || !list[idx].active) revert UniV3Adapter_InvalidPathIndex(idx);
            return idx;
        }
        if (swapData.length != 0) revert UniV3Adapter_InvalidSwapData();

        uint256 bestOut;
        bool found;
        uint256 len = list.length;
        for (uint256 i = 0; i < len; ++i) {
            if (!list[i].active) continue;
            (uint256 q, bool ok) = _quotePath(list[i], amountIn);
            if (ok && q > bestOut) {
                bestOut = q;
                chosenIdx = i;
                found = true;
            }
        }
        if (!found) revert UniV3Adapter_NoAvailablePath();
    }

    function _quotePath(RoutePath storage path, uint256 amountIn) internal view returns (uint256 amountOut, bool ok) {
        uint256 curAmount = amountIn;
        uint256 hops = path.fees.length;
        for (uint256 h = 0; h < hops; ++h) {
            bool zeroForOne = path.tokens[h] < path.tokens[h + 1];
            (curAmount, ok) = _quoteSingleV3Pool(path.pools[h], path.fees[h], zeroForOne, curAmount);
            if (!ok || curAmount == 0) return (0, false);
        }
        return (curAmount, true);
    }

    function _quoteSingleV3Pool(address poolAddr, uint24 feePips, bool zeroForOne, uint256 amountIn)
        internal
        view
        returns (uint256 amountOut, bool ok)
    {
        IUniswapV3PoolMinimal pool = IUniswapV3PoolMinimal(poolAddr);
        QuoteState memory st;
        bool unlocked;
        try pool.slot0() returns (uint160 s, int24 t, uint16, uint16, uint16, uint8, bool u) {
            st.sqrtPriceX96 = s;
            st.tick = t;
            unlocked = u;
        } catch {
            return (0, false);
        }
        if (!unlocked || st.sqrtPriceX96 == 0) return (0, false);

        try pool.liquidity() returns (uint128 l) {
            st.liq = l;
        } catch {
            return (0, false);
        }
        try pool.tickSpacing() returns (int24 ts) {
            st.tickSpacing = ts;
        } catch {
            return (0, false);
        }
        if (st.tickSpacing <= 0) return (0, false);

        st.amountRemaining = amountIn;
        for (uint256 step = 0; step < UniV3SwapMathLib.MAX_TICK_STEPS && st.amountRemaining > 0; ++step) {
            (bool stepOk, bool done) = _stepV3Pool(pool, st, feePips, zeroForOne);
            if (!stepOk) return (0, false);
            if (done) break;
        }

        if (st.amountRemaining > 0 || st.amountOut == 0) return (0, false);
        return (st.amountOut, true);
    }

    function _stepV3Pool(IUniswapV3PoolMinimal pool, QuoteState memory st, uint24 feePips, bool zeroForOne)
        internal
        view
        returns (bool ok, bool done)
    {
        (int24 tickNext, bool initialized, bool wordOk) = _nextV3Tick(pool, st.tick, st.tickSpacing, zeroForOne);
        if (!wordOk) return (false, false);

        (uint160 sqrtPriceNextTickX96, bool tickOk) = UniV3SwapMathLib.getSqrtRatioAtTick(tickNext);
        if (!tickOk) return (false, false);

        UniV3SwapMathLib.StepResult memory sr = UniV3SwapMathLib.computeExactInStep(
            st.sqrtPriceX96, sqrtPriceNextTickX96, st.liq, st.amountRemaining, feePips
        );
        if (!sr.ok) return (false, false);

        st.sqrtPriceX96 = sr.sqrtRatioNextX96;
        st.amountRemaining -= (sr.amountIn + sr.feeAmount);
        st.amountOut += sr.amountOut;

        if (st.sqrtPriceX96 == sqrtPriceNextTickX96) {
            if (initialized) {
                (bool crossed, uint128 newLiq) = _crossV3Tick(pool, tickNext, st.liq, zeroForOne);
                if (!crossed) return (false, false);
                st.liq = newLiq;
            }
            if (st.amountRemaining == 0) return (true, true);
            if (zeroForOne) {
                if (tickNext <= UniV3SwapMathLib.MIN_TICK) return (false, false);
                st.tick = tickNext - 1;
            } else {
                if (tickNext >= UniV3SwapMathLib.MAX_TICK) return (false, false);
                st.tick = tickNext;
            }
            return (true, false);
        }
        return (true, true);
    }

    function _nextV3Tick(IUniswapV3PoolMinimal pool, int24 tick, int24 tickSpacing, bool zeroForOne)
        internal
        view
        returns (int24 tickNext, bool initialized, bool ok)
    {
        (int24 compressed, int16 wordPos, uint8 bitPos) =
            UniV3SwapMathLib.nextTickSearchWord(tick, tickSpacing, zeroForOne);
        uint256 bitmapWord;
        try pool.tickBitmap(wordPos) returns (uint256 w) {
            bitmapWord = w;
        } catch {
            return (0, false, false);
        }
        (tickNext, initialized) =
            UniV3SwapMathLib.resolveNextTick(compressed, tickSpacing, bitPos, bitmapWord, zeroForOne);
        if (tickNext < UniV3SwapMathLib.MIN_TICK) tickNext = UniV3SwapMathLib.MIN_TICK;
        else if (tickNext > UniV3SwapMathLib.MAX_TICK) tickNext = UniV3SwapMathLib.MAX_TICK;
        return (tickNext, initialized, true);
    }

    function _crossV3Tick(IUniswapV3PoolMinimal pool, int24 tickNext, uint128 liq, bool zeroForOne)
        internal
        view
        returns (bool ok, uint128 newLiq)
    {
        int128 liquidityNet;
        try pool.ticks(tickNext) returns (uint128, int128 ln, uint256, uint256, int56, uint160, uint32, bool) {
            liquidityNet = ln;
        } catch {
            return (false, 0);
        }
        if (zeroForOne) {
            if (liquidityNet == type(int128).min) return (false, 0);
            liquidityNet = -liquidityNet;
        }
        (newLiq, ok) = UniV3SwapMathLib.addLiquidityDelta(liq, liquidityNet);
    }

    function _resolveDirection(address tokenIn, address tokenOut) internal view returns (bool valid, bool aToB) {
        if (tokenIn == tokenA && tokenOut == tokenB) return (true, true);
        if (allowBtoA && tokenIn == tokenB && tokenOut == tokenA) return (true, false);
        return (false, false);
    }

    function _validatePath(address[] calldata tokens, uint24[] calldata fees)
        internal
        view
        returns (bool aToB, address[] memory pools, bytes memory encoded)
    {
        uint256 n = tokens.length;
        if (n < 2 || n > MAX_HOPS + 1 || fees.length != n - 1) revert UniV3Adapter_InvalidPath();
        (bool validPair, bool forward) = _resolveDirection(tokens[0], tokens[n - 1]);
        if (!validPair) revert UniV3Adapter_InvalidPath();
        aToB = forward;

        for (uint256 i = 0; i < n; ++i) {
            if (tokens[i] == address(0) || tokens[i].code.length == 0) revert UniV3Adapter_InvalidPath();
            for (uint256 j = i + 1; j < n; ++j) {
                if (tokens[i] == tokens[j]) revert UniV3Adapter_InvalidPath();
            }
        }

        pools = new address[](fees.length);
        for (uint256 i = 0; i < fees.length; ++i) {
            if (fees[i] == 0 || fees[i] >= UniV3SwapMathLib.FEE_PIPS_DENOM) revert UniV3Adapter_InvalidPath();
            address pool = factory.getPool(tokens[i], tokens[i + 1], fees[i]);
            if (pool == address(0) || pool.code.length == 0) {
                revert UniV3Adapter_PoolNotFound(tokens[i], tokens[i + 1], fees[i]);
            }
            if (IUniswapV3PoolMinimal(pool).tickSpacing() <= 0) revert UniV3Adapter_InvalidPath();
            pools[i] = pool;
        }

        encoded = _encodePathCalldata(tokens, fees);
    }

    function _encodePathCalldata(address[] calldata tokens, uint24[] calldata fees)
        internal
        pure
        returns (bytes memory out)
    {
        out = abi.encodePacked(tokens[0]);
        for (uint256 i = 0; i < fees.length; ++i) {
            out = abi.encodePacked(out, fees[i], tokens[i + 1]);
        }
    }

    function _encodePathMemory(address[] memory tokens, uint24[] memory fees)
        internal
        pure
        returns (bytes memory out)
    {
        out = abi.encodePacked(tokens[0]);
        for (uint256 i = 0; i < fees.length; ++i) {
            out = abi.encodePacked(out, fees[i], tokens[i + 1]);
        }
    }

    function _storePath(
        RoutePath storage slot,
        address[] calldata tokens,
        uint24[] calldata fees,
        address[] memory pools,
        bytes memory encoded
    ) internal {
        delete slot.tokens;
        delete slot.fees;
        delete slot.pools;
        for (uint256 i = 0; i < tokens.length; ++i) {
            slot.tokens.push(tokens[i]);
        }
        for (uint256 i = 0; i < fees.length; ++i) {
            slot.fees.push(fees[i]);
            slot.pools.push(pools[i]);
        }
        slot.encodedPath = encoded;
        slot.active = true;
    }

    function _storePathMemory(
        RoutePath storage slot,
        address[] memory tokens,
        uint24[] memory fees,
        address[] memory pools,
        bytes memory encoded
    ) internal {
        delete slot.tokens;
        delete slot.fees;
        delete slot.pools;
        for (uint256 i = 0; i < tokens.length; ++i) {
            slot.tokens.push(tokens[i]);
        }
        for (uint256 i = 0; i < fees.length; ++i) {
            slot.fees.push(fees[i]);
            slot.pools.push(pools[i]);
        }
        slot.encodedPath = encoded;
        slot.active = true;
    }
}
