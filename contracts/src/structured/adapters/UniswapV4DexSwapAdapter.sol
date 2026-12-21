// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IDexSwapAdapter} from "../interfaces/IBestExecutionRoute.sol";
import {UniV3SwapMathLib} from "./UniV3SwapMathLib.sol";

/// @notice Canonical Uniswap v4 pool key (`hooks == address(0)` enforced at registration).
/// @dev LAYOUT-FROZEN: stored as dynamic-array elements inside `V4RoutePath.keys`; never reorder or append fields.
struct V4PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct V4SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IV4PoolManagerMinimal {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(V4PoolKey memory key, V4SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IV4StateViewMinimal {
    function getSlot0(bytes32 poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee);
    function getLiquidity(bytes32 poolId) external view returns (uint128 liquidity);
    function getTickBitmap(bytes32 poolId, int16 tick) external view returns (uint256 tickBitmap);
    function getTickInfo(bytes32 poolId, int24 tick)
        external
        view
        returns (
            uint128 liquidityGross,
            int128 liquidityNet,
            uint256 feeGrowthOutside0X128,
            uint256 feeGrowthOutside1X128
        );
}

/// @title UniswapV4DexSwapAdapter
/// @notice Production, fail-closed, zero-custody `IDexSwapAdapter` directly targeting canonical
///         Uniswap v4 `PoolManager` (`0x0000...8A90`) and `StateView` (`0x7fFE...7227`).
/// @dev Enforces hookless (`hooks == address(0)`), fixed-fee, ERC-20-only pools so pure-view
///      `StateView` + `UniV3SwapMathLib` quoting matches atomic `unlock()` / `swap()` execution.
///      Uses **settle-first flash accounting** (`sync -> transfer -> settled = settle() -> swap(-settled) -> take`)
///      bounded by `MAX_REBASE_ROUNDING_WEI = 64`, enabling native lossless buys AND sells of
///      share-based rebasing xStocks (`QQQx`, `SPYx` on `BackedAutoFeeTokenImplementation`, which can
///      truncate 1 wei per share transfer) while still failing closed on fee-on-transfer tokens.
contract UniswapV4DexSwapAdapter is AccessControlDefaultAdminRules, ReentrancyGuard, IDexSwapAdapter {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant MAX_PATHS = 8;
    uint256 public constant MAX_HOPS = 3;
    uint256 public constant MAX_REBASE_ROUNDING_WEI = 64;
    uint24 public constant DYNAMIC_FEE_FLAG = 0x800000;
    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4_295_128_740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    IV4PoolManagerMinimal public immutable poolManager;
    IV4StateViewMinimal public immutable stateView;
    address public immutable tokenA;
    address public immutable tokenB;

    /// @notice Allowlisted Uniswap v4 multi-hop path entry.
    /// @dev LAYOUT-FROZEN: stored as dynamic-array elements in `Layout.pathsAtoB`/`pathsBtoA`; never reorder or append fields.
    struct V4RoutePath {
        V4PoolKey[] keys;
        bytes32[] poolIds;
        bool[] zeroForOnes;
        bool active;
    }

    /// @custom:storage-location erc7201:forestroad.storage.UniswapV4DexSwapAdapter
    struct Layout {
        address authorizedCaller;
        bool paused;
        bool inUnlock;
        V4RoutePath[] pathsAtoB;
        V4RoutePath[] pathsBtoA;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.UniswapV4DexSwapAdapter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant UNISWAP_V4_DEX_SWAP_ADAPTER_STORAGE_LOCATION =
        0xfd254c6a2bc752d45cd9783f2e0b945bb1651829b8c3b0e994fbd497ce512900;

    struct V4QuoteState {
        uint160 sqrtPriceX96;
        int24 tick;
        uint24 swapFee;
        uint128 liq;
        uint256 amountRemaining;
        uint256 amountOut;
    }

    event CallerBound(address indexed authorizedCaller);
    event PathAdded(bool indexed aToB, uint256 indexed index, bytes32[] poolIds);
    event PathReplaced(bool indexed aToB, uint256 indexed index, bytes32[] poolIds);
    event PathActiveUpdated(bool indexed aToB, uint256 indexed index, bool active);
    event PausedUpdated(bool paused);
    event StrayTokenRescued(address indexed token, address indexed to, uint256 amount);

    error UniV4Adapter_ZeroAddress();
    error UniV4Adapter_NotAContract(address target);
    error UniV4Adapter_IdenticalTokens();
    error UniV4Adapter_CallerAlreadyBound();
    error UniV4Adapter_UnauthorizedCaller(address caller);
    error UniV4Adapter_UnauthorizedGuardian(address caller);
    error UniV4Adapter_UnauthorizedCallback(address caller);
    error UniV4Adapter_Paused();
    error UniV4Adapter_InvalidPair(address tokenIn, address tokenOut);
    error UniV4Adapter_ZeroAmount();
    error UniV4Adapter_InvalidRecipient();
    error UniV4Adapter_InvalidPath();
    error UniV4Adapter_HooksForbidden(address hooks);
    error UniV4Adapter_DynamicFeeForbidden(uint24 fee);
    error UniV4Adapter_PoolUninitialized(bytes32 poolId);
    error UniV4Adapter_MaxPathsReached();
    error UniV4Adapter_InvalidPathIndex(uint256 index);
    error UniV4Adapter_PathMustBeInactive(uint256 index);
    error UniV4Adapter_InvalidSwapData();
    error UniV4Adapter_NoAvailablePath();
    error UniV4Adapter_UnexpectedDelta();
    error UniV4Adapter_InputNotFullyConsumed(uint256 remaining);
    error UniV4Adapter_SlippageExceeded(uint256 minOut, uint256 actualOut);

    constructor(
        address initialAdmin,
        address guardian,
        address poolManager_,
        address stateView_,
        address tokenA_,
        address tokenB_
    ) AccessControlDefaultAdminRules(2 days, initialAdmin) {
        if (
            initialAdmin == address(0) || guardian == address(0) || poolManager_ == address(0)
                || stateView_ == address(0) || tokenA_ == address(0) || tokenB_ == address(0)
        ) {
            revert UniV4Adapter_ZeroAddress();
        }
        if (tokenA_ == tokenB_) revert UniV4Adapter_IdenticalTokens();
        if (poolManager_.code.length == 0) revert UniV4Adapter_NotAContract(poolManager_);
        if (stateView_.code.length == 0) revert UniV4Adapter_NotAContract(stateView_);
        if (tokenA_.code.length == 0) revert UniV4Adapter_NotAContract(tokenA_);
        if (tokenB_.code.length == 0) revert UniV4Adapter_NotAContract(tokenB_);

        poolManager = IV4PoolManagerMinimal(poolManager_);
        stateView = IV4StateViewMinimal(stateView_);
        tokenA = tokenA_;
        tokenB = tokenB_;
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    function _s() private pure returns (Layout storage $) {
        assembly {
            $.slot := UNISWAP_V4_DEX_SWAP_ADAPTER_STORAGE_LOCATION
        }
    }

    function authorizedCaller() external view returns (address) {
        return _s().authorizedCaller;
    }

    function paused() external view returns (bool) {
        return _s().paused;
    }

    function bindCallerOnce(address caller) external onlyRole(DEFAULT_ADMIN_ROLE) {
        Layout storage s = _s();
        if (s.authorizedCaller != address(0)) revert UniV4Adapter_CallerAlreadyBound();
        if (caller == address(0)) revert UniV4Adapter_ZeroAddress();
        if (caller.code.length == 0) revert UniV4Adapter_NotAContract(caller);
        s.authorizedCaller = caller;
        emit CallerBound(caller);
    }

    function setPaused(bool paused_) external {
        if (!paused_) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert UniV4Adapter_UnauthorizedGuardian(msg.sender);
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
        if (token == address(0) || to == address(0) || to == address(this)) revert UniV4Adapter_ZeroAddress();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert UniV4Adapter_ZeroAmount();
        IERC20(token).safeTransfer(to, amount);
        emit StrayTokenRescued(token, to, amount);
    }

    /// @notice Registers one allowlisted V4 path (`aToB` derived strictly from ordered hop endpoints).
    function addPath(V4PoolKey[] calldata keys, bool[] calldata zeroForOnes)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        returns (uint256 index)
    {
        (bool aToB, bytes32[] memory poolIds) = _validatePath(keys, zeroForOnes);
        Layout storage s = _s();
        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (list.length >= MAX_PATHS) revert UniV4Adapter_MaxPathsReached();
        index = list.length;
        list.push();
        _storePath(list[index], keys, poolIds, zeroForOnes);
        emit PathAdded(aToB, index, poolIds);
    }

    /// @notice Registers both `A -> B` and reversed `B -> A` V4 paths atomically.
    function addBidirectionalPath(V4PoolKey[] calldata keysAtoB, bool[] calldata zeroForOnesAtoB)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        returns (uint256 indexAtoB, uint256 indexBtoA)
    {
        (bool isForward, bytes32[] memory poolIdsFwd) = _validatePath(keysAtoB, zeroForOnesAtoB);
        if (!isForward) revert UniV4Adapter_InvalidPath();
        Layout storage s = _s();
        if (s.pathsAtoB.length >= MAX_PATHS || s.pathsBtoA.length >= MAX_PATHS) {
            revert UniV4Adapter_MaxPathsReached();
        }

        indexAtoB = s.pathsAtoB.length;
        s.pathsAtoB.push();
        _storePath(s.pathsAtoB[indexAtoB], keysAtoB, poolIdsFwd, zeroForOnesAtoB);
        emit PathAdded(true, indexAtoB, poolIdsFwd);

        indexBtoA = _pushReversedPath(keysAtoB, poolIdsFwd, zeroForOnesAtoB);
    }

    function _pushReversedPath(V4PoolKey[] calldata keysFwd, bytes32[] memory poolIdsFwd, bool[] calldata zfoFwd)
        internal
        returns (uint256 indexBtoA)
    {
        uint256 hops = keysFwd.length;
        V4PoolKey[] memory revKeys = new V4PoolKey[](hops);
        bytes32[] memory revIds = new bytes32[](hops);
        bool[] memory revZfo = new bool[](hops);
        for (uint256 i = 0; i < hops; ++i) {
            revKeys[i] = keysFwd[hops - 1 - i];
            revIds[i] = poolIdsFwd[hops - 1 - i];
            revZfo[i] = !zfoFwd[hops - 1 - i];
        }

        V4RoutePath[] storage revList = _s().pathsBtoA;
        indexBtoA = revList.length;
        revList.push();
        _storePathMemory(revList[indexBtoA], revKeys, revIds, revZfo);
        emit PathAdded(false, indexBtoA, revIds);
    }

    function replaceInactivePath(uint256 index, V4PoolKey[] calldata keys, bool[] calldata zeroForOnes)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
    {
        (bool aToB, bytes32[] memory poolIds) = _validatePath(keys, zeroForOnes);
        Layout storage s = _s();
        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV4Adapter_InvalidPathIndex(index);
        if (list[index].active) revert UniV4Adapter_PathMustBeInactive(index);
        _storePath(list[index], keys, poolIds, zeroForOnes);
        emit PathReplaced(aToB, index, poolIds);
    }

    function setPathActive(bool aToB, uint256 index, bool active) external {
        if (active) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert UniV4Adapter_UnauthorizedGuardian(msg.sender);
        }
        Layout storage s = _s();
        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV4Adapter_InvalidPathIndex(index);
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
        returns (V4PoolKey[] memory keys, bytes32[] memory poolIds, bool[] memory zeroForOnes, bool active)
    {
        Layout storage s = _s();
        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (index >= list.length) revert UniV4Adapter_InvalidPathIndex(index);
        V4RoutePath storage p = list[index];
        return (p.keys, p.poolIds, p.zeroForOnes, p.active);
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

        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        if (swapData.length == 32) {
            uint256 idx = abi.decode(swapData, (uint256));
            if (idx >= list.length || !list[idx].active) return (0, false);
            return _quotePath(list[idx], amountIn);
        }
        if (swapData.length != 0) return (0, false);
        return _quoteBestPath(list, amountIn);
    }

    function _quoteBestPath(V4RoutePath[] storage list, uint256 amountIn)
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
            revert UniV4Adapter_UnauthorizedCaller(msg.sender);
        }
        if (s.paused) revert UniV4Adapter_Paused();
        if (amountIn == 0) revert UniV4Adapter_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert UniV4Adapter_InvalidRecipient();

        (bool validPair, bool aToB) = _resolveDirection(tokenIn, tokenOut);
        if (!validPair) revert UniV4Adapter_InvalidPair(tokenIn, tokenOut);

        V4RoutePath[] storage list = aToB ? s.pathsAtoB : s.pathsBtoA;
        uint256 chosenIdx = _selectExecutionPath(list, amountIn, swapData);
        return _executeV4Swap(aToB, chosenIdx, tokenIn, tokenOut, amountIn, minAmountOut, recipient);
    }

    function _executeV4Swap(
        bool aToB,
        uint256 chosenIdx,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) internal returns (uint256 actualOut) {
        Layout storage s = _s();
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(recipient);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 receivedIn = IERC20(tokenIn).balanceOf(address(this)) - inBefore;
        if (receivedIn == 0 || receivedIn > amountIn) revert UniV4Adapter_UnexpectedDelta();
        if (amountIn - receivedIn > MAX_REBASE_ROUNDING_WEI) {
            revert UniV4Adapter_InputNotFullyConsumed(amountIn - receivedIn);
        }

        s.inUnlock = true;
        poolManager.unlock(abi.encode(aToB, chosenIdx, tokenIn, tokenOut, amountIn, receivedIn, recipient));
        s.inUnlock = false;

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert UniV4Adapter_InputNotFullyConsumed(inAfter - inBefore);

        actualOut = IERC20(tokenOut).balanceOf(recipient) - outBefore;
        if (actualOut < minAmountOut) revert UniV4Adapter_SlippageExceeded(minAmountOut, actualOut);
    }

    /// @dev Transfers input tokens into `poolManager` with zero leftover dust across BOTH token models:
    ///      - Standard ERC-20 (`receivedIn == amountIn`): single `safeTransfer(poolManager, receivedIn)`.
    ///      - Share-based rebasing tokens (`BackedAutoFeeTokenImplementation` QQQx/SPYx, `receivedIn < amountIn`):
    ///        attempting `transfer(poolManager, amountIn)` moves 100% of received shares (`0` residual dust) and
    ///        works end-to-end through `BestExecutionRouter -> DexTargetSwapRoute -> UniswapV4DexSwapAdapter`.
    ///      - Strict-balance truncating tokens (`CRV-ECV-CRUCIBLE-08`, direct adapter callers): when
    ///        `transfer(poolManager, amountIn)` reverts or returns false because `balanceOf(this) == receivedIn < amountIn`,
    ///        falls back cleanly to `safeTransfer(poolManager, receivedIn)` (`0` residual dust).
    function _transferInToPoolManager(address tokenIn, uint256 amountIn, uint256 receivedIn) internal {
        if (receivedIn < amountIn) {
            (bool ok, bytes memory ret) =
                tokenIn.call(abi.encodeCall(IERC20.transfer, (address(poolManager), amountIn)));
            if (ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (uint256)) != 0))) {
                return;
            }
        }
        IERC20(tokenIn).safeTransfer(address(poolManager), receivedIn);
    }

    /// @notice Canonical Uniswap v4 `PoolManager` unlock callback using settle-first flash accounting.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        Layout storage s = _s();
        if (msg.sender != address(poolManager) || !s.inUnlock) {
            revert UniV4Adapter_UnauthorizedCallback(msg.sender);
        }
        s.inUnlock = false;
        (
            bool aToB,
            uint256 pathIdx,
            address tokenIn,
            address tokenOut,
            uint256 amountIn,
            uint256 receivedIn,
            address recipient
        ) = abi.decode(data, (bool, uint256, address, address, uint256, uint256, address));

        // Settle input into PoolManager FIRST so rebasing and strict-balance 1-wei truncating tokens
        // both clear with zero leftover adapter dust (`CRV-ECV-CRUCIBLE-08`), while capping cumulative
        // rounding loss against nominal `amountIn` at `MAX_REBASE_ROUNDING_WEI = 64`.
        poolManager.sync(tokenIn);
        _transferInToPoolManager(tokenIn, amountIn, receivedIn);
        uint256 settledIn = poolManager.settle();
        if (settledIn == 0 || settledIn > amountIn) revert UniV4Adapter_UnexpectedDelta();
        if (amountIn - settledIn > MAX_REBASE_ROUNDING_WEI) {
            revert UniV4Adapter_InputNotFullyConsumed(amountIn - settledIn);
        }

        V4RoutePath storage path = aToB ? s.pathsAtoB[pathIdx] : s.pathsBtoA[pathIdx];
        uint256 hops = path.keys.length;
        uint256 curAmountIn = settledIn;

        for (uint256 h = 0; h < hops; ++h) {
            if (curAmountIn > uint256(uint128(type(int128).max))) revert UniV4Adapter_UnexpectedDelta();
            bool zfo = path.zeroForOnes[h];
            int256 delta = poolManager.swap(
                path.keys[h],
                V4SwapParams({
                    zeroForOne: zfo,
                    amountSpecified: -int256(curAmountIn),
                    sqrtPriceLimitX96: zfo ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
                }),
                ""
            );
            int128 amount0 = int128(delta >> 128);
            int128 amount1 = int128(delta);
            (int128 owed, int128 received) = zfo ? (amount0, amount1) : (amount1, amount0);
            if (owed >= 0 || received <= 0) revert UniV4Adapter_UnexpectedDelta();
            uint256 absOwed = uint256(-int256(owed));
            if (absOwed > curAmountIn) revert UniV4Adapter_UnexpectedDelta();
            if (absOwed < curAmountIn) revert UniV4Adapter_InputNotFullyConsumed(curAmountIn - absOwed);
            curAmountIn = uint256(uint128(received));
        }

        poolManager.take(tokenOut, recipient, curAmountIn);
        return abi.encode(curAmountIn);
    }

    // ── Internal Pure-View Quoting & Validation ──────────────────────────

    function _selectExecutionPath(V4RoutePath[] storage list, uint256 amountIn, bytes calldata swapData)
        internal
        view
        returns (uint256 chosenIdx)
    {
        if (swapData.length == 32) {
            uint256 idx = abi.decode(swapData, (uint256));
            if (idx >= list.length || !list[idx].active) revert UniV4Adapter_InvalidPathIndex(idx);
            return idx;
        }
        if (swapData.length != 0) revert UniV4Adapter_InvalidSwapData();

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
        if (!found) revert UniV4Adapter_NoAvailablePath();
    }

    function _quotePath(V4RoutePath storage path, uint256 amountIn)
        internal
        view
        returns (uint256 amountOut, bool ok)
    {
        uint256 curAmount = amountIn;
        uint256 hops = path.keys.length;
        for (uint256 h = 0; h < hops; ++h) {
            (curAmount, ok) =
                _quoteSingleV4Pool(path.poolIds[h], path.keys[h].tickSpacing, path.zeroForOnes[h], curAmount);
            if (!ok || curAmount == 0) return (0, false);
        }
        return (curAmount, true);
    }

    function _quoteSingleV4Pool(bytes32 poolId, int24 tickSpacing, bool zeroForOne, uint256 amountIn)
        internal
        view
        returns (uint256 amountOut, bool ok)
    {
        V4QuoteState memory st;
        uint24 protocolFee;
        uint24 lpFee;
        try stateView.getSlot0(poolId) returns (uint160 s, int24 t, uint24 pf, uint24 lf) {
            st.sqrtPriceX96 = s;
            st.tick = t;
            protocolFee = pf;
            lpFee = lf;
        } catch {
            return (0, false);
        }
        if (st.sqrtPriceX96 == 0) return (0, false);

        bool feeOk;
        (st.swapFee, feeOk) = UniV3SwapMathLib.combineV4SwapFee(protocolFee, lpFee, zeroForOne);
        if (!feeOk) return (0, false);

        try stateView.getLiquidity(poolId) returns (uint128 l) {
            st.liq = l;
        } catch {
            return (0, false);
        }

        st.amountRemaining = amountIn;
        for (uint256 step = 0; step < UniV3SwapMathLib.MAX_TICK_STEPS && st.amountRemaining > 0; ++step) {
            (bool stepOk, bool done) = _stepV4Pool(poolId, st, tickSpacing, zeroForOne);
            if (!stepOk) return (0, false);
            if (done) break;
        }

        if (st.amountRemaining > 0 || st.amountOut == 0) return (0, false);
        return (st.amountOut, true);
    }

    function _stepV4Pool(bytes32 poolId, V4QuoteState memory st, int24 tickSpacing, bool zeroForOne)
        internal
        view
        returns (bool ok, bool done)
    {
        (int24 tickNext, bool initialized, bool wordOk) = _nextV4Tick(poolId, st.tick, tickSpacing, zeroForOne);
        if (!wordOk) return (false, false);

        (uint160 sqrtPriceNextTickX96, bool tickOk) = UniV3SwapMathLib.getSqrtRatioAtTick(tickNext);
        if (!tickOk) return (false, false);

        UniV3SwapMathLib.StepResult memory sr = UniV3SwapMathLib.computeExactInStep(
            st.sqrtPriceX96, sqrtPriceNextTickX96, st.liq, st.amountRemaining, st.swapFee
        );
        if (!sr.ok) return (false, false);

        st.sqrtPriceX96 = sr.sqrtRatioNextX96;
        st.amountRemaining -= (sr.amountIn + sr.feeAmount);
        st.amountOut += sr.amountOut;

        if (st.sqrtPriceX96 == sqrtPriceNextTickX96) {
            if (initialized) {
                (bool crossed, uint128 newLiq) = _crossV4Tick(poolId, tickNext, st.liq, zeroForOne);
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

    function _nextV4Tick(bytes32 poolId, int24 tick, int24 tickSpacing, bool zeroForOne)
        internal
        view
        returns (int24 tickNext, bool initialized, bool ok)
    {
        (int24 compressed, int16 wordPos, uint8 bitPos) =
            UniV3SwapMathLib.nextTickSearchWord(tick, tickSpacing, zeroForOne);
        uint256 bitmapWord;
        try stateView.getTickBitmap(poolId, wordPos) returns (uint256 w) {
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

    function _crossV4Tick(bytes32 poolId, int24 tickNext, uint128 liq, bool zeroForOne)
        internal
        view
        returns (bool ok, uint128 newLiq)
    {
        int128 liquidityNet;
        try stateView.getTickInfo(poolId, tickNext) returns (uint128, int128 ln, uint256, uint256) {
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
        if (tokenIn == tokenB && tokenOut == tokenA) return (true, false);
        return (false, false);
    }

    function _validatePath(V4PoolKey[] calldata keys, bool[] calldata zeroForOnes)
        internal
        view
        returns (bool aToB, bytes32[] memory poolIds)
    {
        uint256 hops = keys.length;
        if (hops == 0 || hops > MAX_HOPS || zeroForOnes.length != hops) revert UniV4Adapter_InvalidPath();

        poolIds = new bytes32[](hops);
        address[] memory visited = new address[](hops + 1);

        for (uint256 i = 0; i < hops; ++i) {
            V4PoolKey calldata k = keys[i];
            if (k.currency0 == address(0) || k.currency1 == address(0) || k.currency0 >= k.currency1) {
                revert UniV4Adapter_InvalidPath();
            }
            if (k.currency0.code.length == 0 || k.currency1.code.length == 0) revert UniV4Adapter_InvalidPath();
            if (k.hooks != address(0)) revert UniV4Adapter_HooksForbidden(k.hooks);
            if ((k.fee & DYNAMIC_FEE_FLAG) != 0 || k.fee >= UniV3SwapMathLib.FEE_PIPS_DENOM) {
                revert UniV4Adapter_DynamicFeeForbidden(k.fee);
            }
            if (k.tickSpacing <= 0) revert UniV4Adapter_InvalidPath();

            bytes32 pid = keccak256(abi.encode(k));
            (uint160 sqrtPriceX96,,,) = stateView.getSlot0(pid);
            if (sqrtPriceX96 == 0) revert UniV4Adapter_PoolUninitialized(pid);
            poolIds[i] = pid;

            address hopIn = zeroForOnes[i] ? k.currency0 : k.currency1;
            address hopOut = zeroForOnes[i] ? k.currency1 : k.currency0;
            if (i == 0) {
                visited[0] = hopIn;
            } else if (hopIn != visited[i]) {
                revert UniV4Adapter_InvalidPath();
            }
            visited[i + 1] = hopOut;
        }

        for (uint256 i = 0; i <= hops; ++i) {
            for (uint256 j = i + 1; j <= hops; ++j) {
                if (visited[i] == visited[j]) revert UniV4Adapter_InvalidPath();
            }
        }

        (bool validPair, bool forward) = _resolveDirection(visited[0], visited[hops]);
        if (!validPair) revert UniV4Adapter_InvalidPath();
        aToB = forward;
    }

    function _storePath(
        V4RoutePath storage slot,
        V4PoolKey[] calldata keys,
        bytes32[] memory poolIds,
        bool[] calldata zeroForOnes
    ) internal {
        delete slot.keys;
        delete slot.poolIds;
        delete slot.zeroForOnes;
        for (uint256 i = 0; i < keys.length; ++i) {
            slot.keys.push(keys[i]);
            slot.poolIds.push(poolIds[i]);
            slot.zeroForOnes.push(zeroForOnes[i]);
        }
        slot.active = true;
    }

    function _storePathMemory(
        V4RoutePath storage slot,
        V4PoolKey[] memory keys,
        bytes32[] memory poolIds,
        bool[] memory zeroForOnes
    ) internal {
        delete slot.keys;
        delete slot.poolIds;
        delete slot.zeroForOnes;
        for (uint256 i = 0; i < keys.length; ++i) {
            slot.keys.push(keys[i]);
            slot.poolIds.push(poolIds[i]);
            slot.zeroForOnes.push(zeroForOnes[i]);
        }
        slot.active = true;
    }
}
