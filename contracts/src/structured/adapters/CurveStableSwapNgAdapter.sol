// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IDexSwapAdapter} from "../interfaces/IBestExecutionRoute.sol";

interface ICurveStableSwapNgMinimal {
    function coins(uint256 index) external view returns (address);
    function get_dy(int128 i, int128 j, uint256 dx) external view returns (uint256);
    // Omit `returns (uint256)` so both StableSwap-NG (returning uint256) and legacy Vyper 0.2/0.3
    // Curve pools (0-byte void return) execute cleanly; output is measured strictly via ERC-20 deltas.
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy, address receiver) external;
    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external;
}

/// @title CurveStableSwapNgAdapter
/// @notice Production, fail-closed, zero-custody `IDexSwapAdapter` for Curve StableSwap-NG and
///         standard Curve `int128`-indexed pools (e.g., `USDC <-> sUSDfr` or `USDC <-> USDfr`).
contract CurveStableSwapNgAdapter is AccessControlDefaultAdminRules, ReentrancyGuard, IDexSwapAdapter {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    uint256 public constant MAX_POOLS = 8;
    bytes4 private constant EXCHANGE_WITH_RECEIVER_SELECTOR =
        bytes4(keccak256("exchange(int128,int128,uint256,uint256,address)"));

    address public immutable tokenA;
    address public immutable tokenB;

    /// @notice Registered Curve StableSwap pool configuration.
    /// @dev LAYOUT-FROZEN: stored as dynamic-array elements in `Layout.pools`; never reorder or append fields.
    struct CurvePoolEntry {
        address pool;
        int128 indexA;
        int128 indexB;
        bool supportsReceiver;
        bool active;
    }

    /// @custom:storage-location erc7201:forestroad.storage.CurveStableSwapNgAdapter
    struct Layout {
        address authorizedCaller;
        bool paused;
        CurvePoolEntry[] pools;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.CurveStableSwapNgAdapter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant CURVE_STABLE_SWAP_NG_ADAPTER_STORAGE_LOCATION =
        0x10dfa6f9cd5ca682edcf6a81418708f507447217b9de00eac6a4fd84c72f2f00;

    event CallerBound(address indexed authorizedCaller);
    event PoolAdded(uint256 indexed index, address indexed pool, int128 indexA, int128 indexB, bool supportsReceiver);
    event PoolReplaced(
        uint256 indexed index, address indexed pool, int128 indexA, int128 indexB, bool supportsReceiver
    );
    event PoolActiveUpdated(uint256 indexed index, bool active);
    event PausedUpdated(bool paused);
    event StrayTokenRescued(address indexed token, address indexed to, uint256 amount);

    error CurveAdapter_ZeroAddress();
    error CurveAdapter_NotAContract(address target);
    error CurveAdapter_IdenticalTokens();
    error CurveAdapter_CallerAlreadyBound();
    error CurveAdapter_UnauthorizedCaller(address caller);
    error CurveAdapter_UnauthorizedGuardian(address caller);
    error CurveAdapter_Paused();
    error CurveAdapter_InvalidPair(address tokenIn, address tokenOut);
    error CurveAdapter_ZeroAmount();
    error CurveAdapter_InvalidRecipient();
    error CurveAdapter_InvalidPoolConfig();
    error CurveAdapter_PoolAlreadyRegistered(address pool);
    error CurveAdapter_MaxPoolsReached();
    error CurveAdapter_InvalidPoolIndex(uint256 index);
    error CurveAdapter_PoolMustBeInactive(uint256 index);
    error CurveAdapter_InvalidSwapData();
    error CurveAdapter_NoAvailablePool();
    error CurveAdapter_InputNotFullyConsumed(uint256 remaining);
    error CurveAdapter_SlippageExceeded(uint256 minOut, uint256 actualOut);

    constructor(address initialAdmin, address guardian, address tokenA_, address tokenB_)
        AccessControlDefaultAdminRules(2 days, initialAdmin)
    {
        if (initialAdmin == address(0) || guardian == address(0) || tokenA_ == address(0) || tokenB_ == address(0)) {
            revert CurveAdapter_ZeroAddress();
        }
        if (tokenA_ == tokenB_) revert CurveAdapter_IdenticalTokens();
        if (tokenA_.code.length == 0) revert CurveAdapter_NotAContract(tokenA_);
        if (tokenB_.code.length == 0) revert CurveAdapter_NotAContract(tokenB_);

        tokenA = tokenA_;
        tokenB = tokenB_;
        _grantRole(GUARDIAN_ROLE, guardian);
    }

    function _s() private pure returns (Layout storage $) {
        assembly {
            $.slot := CURVE_STABLE_SWAP_NG_ADAPTER_STORAGE_LOCATION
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
        if (s.authorizedCaller != address(0)) revert CurveAdapter_CallerAlreadyBound();
        if (caller == address(0)) revert CurveAdapter_ZeroAddress();
        if (caller.code.length == 0) revert CurveAdapter_NotAContract(caller);
        s.authorizedCaller = caller;
        emit CallerBound(caller);
    }

    function setPaused(bool paused_) external {
        if (!paused_) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert CurveAdapter_UnauthorizedGuardian(msg.sender);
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
        if (token == address(0) || to == address(0) || to == address(this)) revert CurveAdapter_ZeroAddress();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert CurveAdapter_ZeroAmount();
        IERC20(token).safeTransfer(to, amount);
        emit StrayTokenRescued(token, to, amount);
    }

    function addPool(address pool, int128 indexA, int128 indexB, bool supportsReceiver)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (uint256 index)
    {
        _validatePool(pool, indexA, indexB, supportsReceiver);
        Layout storage s = _s();
        if (s.pools.length >= MAX_POOLS) revert CurveAdapter_MaxPoolsReached();
        for (uint256 i = 0; i < s.pools.length; ++i) {
            if (s.pools[i].pool == pool) revert CurveAdapter_PoolAlreadyRegistered(pool);
        }
        index = s.pools.length;
        s.pools.push(
            CurvePoolEntry({
                pool: pool,
                indexA: indexA,
                indexB: indexB,
                supportsReceiver: supportsReceiver,
                active: true
            })
        );
        emit PoolAdded(index, pool, indexA, indexB, supportsReceiver);
    }

    function replaceInactivePool(uint256 index, address pool, int128 indexA, int128 indexB, bool supportsReceiver)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        Layout storage s = _s();
        if (index >= s.pools.length) revert CurveAdapter_InvalidPoolIndex(index);
        if (s.pools[index].active) revert CurveAdapter_PoolMustBeInactive(index);
        _validatePool(pool, indexA, indexB, supportsReceiver);
        for (uint256 i = 0; i < s.pools.length; ++i) {
            if (i != index && s.pools[i].pool == pool) revert CurveAdapter_PoolAlreadyRegistered(pool);
        }
        s.pools[index] = CurvePoolEntry({
            pool: pool,
            indexA: indexA,
            indexB: indexB,
            supportsReceiver: supportsReceiver,
            active: true
        });
        emit PoolReplaced(index, pool, indexA, indexB, supportsReceiver);
    }

    function setPoolActive(uint256 index, bool active) external {
        if (active) {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        } else if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert CurveAdapter_UnauthorizedGuardian(msg.sender);
        }
        Layout storage s = _s();
        if (index >= s.pools.length) revert CurveAdapter_InvalidPoolIndex(index);
        s.pools[index].active = active;
        emit PoolActiveUpdated(index, active);
    }

    function poolCount() external view returns (uint256) {
        return _s().pools.length;
    }

    function getPool(uint256 index) external view returns (CurvePoolEntry memory) {
        Layout storage s = _s();
        if (index >= s.pools.length) revert CurveAdapter_InvalidPoolIndex(index);
        return s.pools[index];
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

        if (swapData.length == 32) {
            uint256 idx = abi.decode(swapData, (uint256));
            if (idx >= s.pools.length || !s.pools[idx].active) return (0, false);
            return _quotePool(s.pools[idx], aToB, amountIn);
        }
        if (swapData.length != 0) return (0, false);
        return _quoteBestPool(aToB, amountIn);
    }

    function _quoteBestPool(bool aToB, uint256 amountIn) internal view returns (uint256 bestOut, bool found) {
        CurvePoolEntry[] storage list = _s().pools;
        uint256 len = list.length;
        for (uint256 i = 0; i < len; ++i) {
            if (!list[i].active) continue;
            (uint256 q, bool ok) = _quotePool(list[i], aToB, amountIn);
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
            revert CurveAdapter_UnauthorizedCaller(msg.sender);
        }
        if (s.paused) revert CurveAdapter_Paused();
        if (amountIn == 0) revert CurveAdapter_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert CurveAdapter_InvalidRecipient();

        (bool validPair, bool aToB) = _resolveDirection(tokenIn, tokenOut);
        if (!validPair) revert CurveAdapter_InvalidPair(tokenIn, tokenOut);

        uint256 chosenIdx = _selectPool(aToB, amountIn, swapData);
        return _executeCurveSwap(s.pools[chosenIdx], aToB, tokenIn, tokenOut, amountIn, minAmountOut, recipient);
    }

    function _executeCurveSwap(
        CurvePoolEntry storage entry,
        bool aToB,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient
    ) internal returns (uint256 actualOut) {
        address pool = entry.pool;
        (int128 idxIn, int128 idxOut) = aToB ? (entry.indexA, entry.indexB) : (entry.indexB, entry.indexA);
        bool directReceiver = entry.supportsReceiver;

        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(recipient);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenIn).forceApprove(pool, amountIn);

        if (directReceiver) {
            ICurveStableSwapNgMinimal(pool).exchange(idxIn, idxOut, amountIn, minAmountOut, recipient);
        } else {
            uint256 selfOutBefore = IERC20(tokenOut).balanceOf(address(this));
            ICurveStableSwapNgMinimal(pool).exchange(idxIn, idxOut, amountIn, minAmountOut);
            IERC20(tokenOut).safeTransfer(recipient, IERC20(tokenOut).balanceOf(address(this)) - selfOutBefore);
        }

        IERC20(tokenIn).forceApprove(pool, 0);

        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        if (inAfter > inBefore) revert CurveAdapter_InputNotFullyConsumed(inAfter - inBefore);

        actualOut = IERC20(tokenOut).balanceOf(recipient) - outBefore;
        if (actualOut < minAmountOut) revert CurveAdapter_SlippageExceeded(minAmountOut, actualOut);
    }

    function _selectPool(bool aToB, uint256 amountIn, bytes calldata swapData) internal view returns (uint256 idx) {
        Layout storage s = _s();
        if (swapData.length == 32) {
            idx = abi.decode(swapData, (uint256));
            if (idx >= s.pools.length || !s.pools[idx].active) revert CurveAdapter_InvalidPoolIndex(idx);
            return idx;
        }
        if (swapData.length != 0) revert CurveAdapter_InvalidSwapData();

        uint256 bestOut;
        bool found;
        uint256 len = s.pools.length;
        for (uint256 i = 0; i < len; ++i) {
            if (!s.pools[i].active) continue;
            (uint256 q, bool ok) = _quotePool(s.pools[i], aToB, amountIn);
            if (ok && q > bestOut) {
                bestOut = q;
                idx = i;
                found = true;
            }
        }
        if (!found) revert CurveAdapter_NoAvailablePool();
    }

    function _quotePool(CurvePoolEntry storage entry, bool aToB, uint256 amountIn)
        internal
        view
        returns (uint256 out, bool ok)
    {
        (int128 idxIn, int128 idxOut) = aToB ? (entry.indexA, entry.indexB) : (entry.indexB, entry.indexA);
        try ICurveStableSwapNgMinimal(entry.pool).get_dy(idxIn, idxOut, amountIn) returns (uint256 dy) {
            if (dy == 0) return (0, false);
            return (dy, true);
        } catch {
            return (0, false);
        }
    }

    function _resolveDirection(address tokenIn, address tokenOut) internal view returns (bool valid, bool aToB) {
        if (tokenIn == tokenA && tokenOut == tokenB) return (true, true);
        if (tokenIn == tokenB && tokenOut == tokenA) return (true, false);
        return (false, false);
    }

    function _validatePool(address pool, int128 indexA, int128 indexB, bool supportsReceiver) internal {
        if (pool == address(0) || pool.code.length == 0) revert CurveAdapter_NotAContract(pool);
        if (indexA < 0 || indexB < 0 || indexA == indexB) revert CurveAdapter_InvalidPoolConfig();
        address coinA = ICurveStableSwapNgMinimal(pool).coins(uint256(uint128(indexA)));
        address coinB = ICurveStableSwapNgMinimal(pool).coins(uint256(uint128(indexB)));
        if (coinA != tokenA || coinB != tokenB) revert CurveAdapter_InvalidPoolConfig();
        // Probe the 5-argument receiver overload on registration (CRV-ECV-CRUCIBLE-09):
        // Use `dx = 1, minDy = type(uint256).max` and require a non-empty revert (`!ok && ret.length > 0`).
        // - Real Curve StableSwap-NG (`CurveStableSwapNG.vy`) passes `assert _dx > 0` and reverts with
        //   non-empty ERC-20 error data (`USDC`/`sUSDfr`) or `"Exchange resulted in fewer coins than expected"`.
        // - Legacy 4-arg Curve Vyper pools execute `REVERT(0, 0)` (`ret.length == 0`) on unknown selector `0xddc1f59d`.
        // - Rejecting `ok == true` closes silent-`fallback()` bypasses and guarantees zero state mutation can commit.
        // - Pools whose `tokenA` reverts with empty data on failed `transferFrom` (e.g. `USDT`/`WETH`) must
        //   register with `supportsReceiver = false` (universal 4-arg `exchange` + `safeTransfer`).
        if (supportsReceiver) {
            (bool ok, bytes memory ret) = pool.call(
                abi.encodeWithSelector(
                    EXCHANGE_WITH_RECEIVER_SELECTOR, indexA, indexB, uint256(1), type(uint256).max, address(this)
                )
            );
            if (ok || ret.length == 0) revert CurveAdapter_InvalidPoolConfig();
        }
    }
}
