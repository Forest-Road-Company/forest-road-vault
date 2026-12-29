// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {V4PoolKey, V4SwapParams} from "../adapters/UniswapV4DexSwapAdapter.sol";
import {EquityCarryDiscountHook, IV4PoolManagerHookTarget} from "./EquityCarryDiscountHook.sol";

/// @title EquityCarryDiscountRouter
/// @notice Zero-custody, allowlisted single-transaction router for `EquityCarryDiscountHook`.
/// @dev Hardened against untrusted-hook approval drains and sanctions bypasses (`H-1`, `L-1`, `CRV-ECV-HOOK-FC1-01`):
///      - Strictly routes ONLY to `DEFAULT_ADMIN_ROLE`-allowlisted `EquityCarryDiscountHook` contracts.
///      - Enforces exact `settledIn == amountIn`, `key.hooks == address(hook)`, `deadline >= block.timestamp`,
///        a pending-unlock callback guard, `ComplianceRegistry.isJurisdictionBlocked()` screening on BOTH
///        `msg.sender` and `receiver`, and non-blackhole `receiver` checks (including `hook.targetAsset()`).
///        Because `EquityCarryDiscountHook` remains permissionless on canonical Uniswap v4 `PoolManager`
///        (Option B, `CRV-ECV-HOOK-03`), recipient sanctions screening on USDC exits is enforced at this router
///        layer (not at the pool level), while vault share transfers remain registry-enforced on-chain in
///        `EquityCarryVault._update()`.
///      - Invokes `poolManager.sync(inputCurrency)` strictly AFTER `poolManager.swap()` so Hook physical payouts
///        cannot overwrite the router's transient sync checkpoint (`CRV-ECV-HOOK-09`).
///      - Separated from `EquityCarryDiscountHook` because canonical Uniswap v4 `PoolManager` (`Hooks.sol`)
///        intentionally skips hook callbacks whenever `msg.sender == address(key.hooks)`.
///      - Non-upgradeable standalone contract (`R2-I3`): custom Router state lives in an ERC-7201 namespace
///        while inherited OpenZeppelin `AccessControlDefaultAdminRules` and `ReentrancyGuard` occupy conventional slots.
contract EquityCarryDiscountRouter is AccessControlDefaultAdminRules, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint160 internal constant MIN_SQRT_PRICE_PLUS_ONE = 4_295_128_740;
    uint160 internal constant MAX_SQRT_PRICE_MINUS_ONE =
        1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341;

    IV4PoolManagerHookTarget public immutable poolManager;

    /// @custom:storage-location erc7201:forestroad.storage.EquityCarryDiscountRouter
    struct Layout {
        mapping(address => bool) authorizedHooks;
        bool unlockActive;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.EquityCarryDiscountRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant DISCOUNT_ROUTER_STORAGE_LOCATION =
        0x430addb561b281f669d3596f583a943c565f36c0b4588af323775623cd68e700;

    event HookAuthorizationUpdated(address indexed hook, bool authorized);

    error DiscountRouter_ZeroAddress();
    error DiscountRouter_NotAContract(address target);
    error DiscountRouter_UnauthorizedHook(address hook);
    error DiscountRouter_InvalidReceiver(address receiver);
    error DiscountRouter_Expired(uint256 deadline, uint256 currentTimestamp);
    error DiscountRouter_ZeroAmount();
    error DiscountRouter_AmountOverflow();
    error DiscountRouter_OnlyPoolManager(address caller);
    error DiscountRouter_UnauthorizedUnlock();
    error DiscountRouter_ZeroOutput();
    error DiscountRouter_UnexpectedInputDelta(uint256 settledIn, uint256 expectedIn);
    error DiscountRouter_SlippageExceeded(uint256 actualOut, uint256 minOut);
    error DiscountRouter_PoolManagerMismatch();
    error DiscountRouter_SanctionedAddress(address account);

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := DISCOUNT_ROUTER_STORAGE_LOCATION
        }
    }

    /// @notice Binds this zero-custody router to canonical Uniswap v4 `PoolManager` and initial hooks.
    /// @param initialAdmin `TreasurySafe` (`DEFAULT_ADMIN_ROLE`, 2-day transfer delay).
    /// @param poolManager_ Canonical Uniswap v4 `PoolManager` address.
    /// @param initialHooks Initial Forest Road `EquityCarryDiscountHook` addresses to authorize at deploy.
    constructor(address initialAdmin, address poolManager_, address[] memory initialHooks)
        AccessControlDefaultAdminRules(2 days, initialAdmin)
    {
        if (initialAdmin == address(0) || poolManager_ == address(0)) {
            revert DiscountRouter_ZeroAddress();
        }
        if (poolManager_.code.length == 0) revert DiscountRouter_NotAContract(poolManager_);
        poolManager = IV4PoolManagerHookTarget(poolManager_);

        for (uint256 i = 0; i < initialHooks.length; i++) {
            _setHookAuthorized(initialHooks[i], true);
        }
    }

    /// @notice Returns whether `hook` is an authorized Forest Road `EquityCarryDiscountHook`.
    function isHookAuthorized(address hook) external view returns (bool) {
        return _s().authorizedHooks[hook];
    }

    /// @notice Authorizes or revokes an `EquityCarryDiscountHook` (`DEFAULT_ADMIN_ROLE` only).
    function setHookAuthorized(address hook, bool authorized) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setHookAuthorized(hook, authorized);
    }

    /// @notice Executes an exact-input swap against an allowlisted `EquityCarryDiscountHook` through canonical
    ///         Uniswap v4 `PoolManager` (zero ETH custody, zero Hook/Router pull-oracle dependency).
    /// @param hook Allowlisted `EquityCarryDiscountHook` (`frQQQ` or `frSPY`).
    /// @param isUserSell True to sell vault shares for USDC; false to buy vault shares with USDC.
    /// @param amountIn Exact input amount (18-dec shares if selling, 6-dec USDC if buying).
    /// @param minAmountOut Minimum acceptable output amount.
    /// @param receiver Non-blackhole recipient of output tokens.
    /// @param deadline Latest valid block timestamp for execution (`L-1`).
    /// @return amountOut Actual output received by `receiver`.
    function swapExactIn(
        EquityCarryDiscountHook hook,
        bool isUserSell,
        uint256 amountIn,
        uint256 minAmountOut,
        address receiver,
        uint256 deadline
    ) external nonReentrant returns (uint256 amountOut) {
        if (block.timestamp > deadline) revert DiscountRouter_Expired(deadline, block.timestamp);
        if (!_s().authorizedHooks[address(hook)]) revert DiscountRouter_UnauthorizedHook(address(hook));
        if (
            receiver == address(0) || receiver == address(this) || receiver == address(poolManager)
                || receiver == address(hook) || receiver == address(hook.vault()) || receiver == address(hook.usdc())
                || receiver == address(hook.targetAsset())
        ) {
            revert DiscountRouter_InvalidReceiver(receiver);
        }
        if (amountIn == 0) revert DiscountRouter_ZeroAmount();
        if (amountIn > uint256(uint128(type(int128).max))) revert DiscountRouter_AmountOverflow();

        if (hook.vault().compliance().isJurisdictionBlocked(msg.sender)) {
            revert DiscountRouter_SanctionedAddress(msg.sender);
        }
        if (receiver != msg.sender && hook.vault().compliance().isJurisdictionBlocked(receiver)) {
            revert DiscountRouter_SanctionedAddress(receiver);
        }

        Layout storage l = _s();
        if (l.unlockActive) revert DiscountRouter_UnauthorizedUnlock();
        l.unlockActive = true;
        bytes memory res =
            poolManager.unlock(abi.encode(address(hook), msg.sender, receiver, isUserSell, amountIn, minAmountOut));
        l.unlockActive = false;
        amountOut = abi.decode(res, (uint256));
    }

    /// @notice `PoolManager.unlock()` callback settling caller's exact `amountIn` straight to `PoolManager`
    ///         and taking output straight to `receiver` (zero residual custody in this router).
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert DiscountRouter_OnlyPoolManager(msg.sender);
        Layout storage l = _s();
        if (!l.unlockActive) revert DiscountRouter_UnauthorizedUnlock();
        l.unlockActive = false;

        (address hookAddr, address payer, address receiver, bool isUserSell, uint256 amountIn, uint256 minAmountOut) =
            abi.decode(data, (address, address, address, bool, uint256, uint256));

        EquityCarryDiscountHook hook = EquityCarryDiscountHook(hookAddr);
        V4PoolKey memory key = hook.poolKey();
        if (key.hooks != hookAddr) revert DiscountRouter_UnauthorizedHook(hookAddr);

        bool zeroForOne = isUserSell ? !hook.usdcIsCurrency0() : hook.usdcIsCurrency0();

        int256 swapDelta = poolManager.swap(
            key,
            V4SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_PLUS_ONE : MAX_SQRT_PRICE_MINUS_ONE
            }),
            ""
        );

        uint256 settledIn;
        uint256 amountOut;
        {
            int128 delta0 = int128(swapDelta >> 128);
            int128 delta1 = int128(swapDelta);
            int128 outSigned = zeroForOne ? delta1 : delta0;
            int128 inSigned = zeroForOne ? delta0 : delta1;
            if (outSigned <= 0 || inSigned >= 0) revert DiscountRouter_ZeroOutput();
            settledIn = uint256(uint128(-inSigned));
            amountOut = uint256(uint128(outSigned));
        }
        // Strictly reject over-pull or silent partial fill (`H-1`).
        if (settledIn != amountIn) revert DiscountRouter_UnexpectedInputDelta(settledIn, amountIn);
        if (amountOut < minAmountOut) revert DiscountRouter_SlippageExceeded(amountOut, minAmountOut);

        address inputCurrency = zeroForOne ? key.currency0 : key.currency1;
        address outputCurrency = zeroForOne ? key.currency1 : key.currency0;
        poolManager.sync(inputCurrency);
        IERC20(inputCurrency).safeTransferFrom(payer, address(poolManager), settledIn);
        poolManager.settle();

        poolManager.take(outputCurrency, receiver, amountOut);
        return abi.encode(amountOut);
    }

    function _setHookAuthorized(address hook, bool authorized) internal {
        if (hook == address(0)) revert DiscountRouter_ZeroAddress();
        if (authorized) {
            if (hook.code.length == 0) revert DiscountRouter_NotAContract(hook);
            EquityCarryDiscountHook h = EquityCarryDiscountHook(hook);
            if (address(h.poolManager()) != address(poolManager)) revert DiscountRouter_PoolManagerMismatch();
            if (h.poolKey().hooks != hook) revert DiscountRouter_UnauthorizedHook(hook);
        }
        _s().authorizedHooks[hook] = authorized;
        emit HookAuthorizationUpdated(hook, authorized);
    }
}
