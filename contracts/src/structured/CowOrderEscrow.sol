// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IComposableCoW, ITwapHandlerMinimal} from "./interfaces/IComposableCoW.sol";
import {ICowOrderEscrow} from "./interfaces/ICowOrderEscrow.sol";
import {IGPv2Settlement} from "./interfaces/IGPv2Settlement.sol";

interface ICowVaultComplianceView {
    function compliance() external view returns (IComplianceRegistry);
    function cowOrderEscrow() external view returns (address);
    function depositsPaused() external view returns (bool);
}

/// @title CowOrderEscrow
/// @notice Physically isolated CoW Protocol escrow owned exclusively by an `EquityCarryVault` instance,
///         supporting BOTH single fill-or-kill pre-sign orders (`GPv2Settlement.setPreSignature`) AND
///         native `ComposableCoW` multi-part TWAP orders (`TWAP` conditional order handler + ERC-1271).
/// @dev SECURITY INVARIANTS:
///      - **Physical escrow isolation:** `GPv2VaultRelayer` receives ERC-20 approval strictly on this
///        escrow contract for the exact `totalSellAmount` of the single active order/TWAP - NEVER on
///        `EquityCarryVault`, guaranteeing that segregated LP deposit/redemption escrows inside the vault
///        are structurally unreachable by CoW solvers or relayers.
///      - **Exact `ComposableCoW` EIP-1271 Forwarder compatibility:** Does NOT implement `ISignatureVerifierMuxer`
///        (`supportsInterface` is absent), so canonical `ComposableCoW.getTradeableOrderWithSignature`
///        emits the native `abi.encode(GPv2Order.Data, PayloadStruct)` signature verified by `isValidSignature`.
///      - **Strict single-TWAP signature pin:** `isValidSignature` returns `0xffffffff` unless `s.active && s.isTwap`,
///        `payload.proof.length == 0`, `payload.params.handler == twapHandler`, and
///        `composableCow.hash(payload.params) == s.orderId` before delegating to `ComposableCoW.isValidSafeSignature`.
///      - **Anti-collision & tamper-proof fill accounting:** Every single order and every TWAP slice
///        verifies `GPv2Settlement.filledAmount(partUid) == 0` at creation time. `activeFilledSellAmount()`
///        and `reconcileOrder()` measure fills from consumed `GPv2VaultRelayer` allowance BEFORE zeroing
///        approval, making fill accounting immune to `GPv2Settlement.freeFilledAmountStorage(...)` calls
///        on expired slices and to unsolicited escrow token donations.
///      - **Storage layout:** Order state lives in ERC-7201 namespaced storage
///        (`COW_ORDER_ESCROW_STORAGE_LOCATION`); non-upgradeable `ReentrancyGuard` occupies conventional slot 0.
contract CowOrderEscrow is ICowOrderEscrow, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Canonical CoW Protocol `GPv2Order.TYPE_HASH`.
    bytes32 public constant ORDER_TYPE_HASH = 0xd5a25ba2e97094ad7d83dc28a6572da797d6b3e7fc6663bd93efb789fc17e489;
    /// @notice Canonical CoW Protocol `GPv2Order.KIND_SELL` (`keccak256("sell")`).
    bytes32 public constant KIND_SELL = 0xf3b277728b3fee749481eb3e0b3b48980dbbab78658fc419025cb16eee346775;
    /// @notice Canonical CoW Protocol `GPv2Order.BALANCE_ERC20` (`keccak256("erc20")`).
    bytes32 public constant BALANCE_ERC20 = 0x5a28e9363bb942b639270062aa6bb295f434bcdfc42c97267bf003f272060dc9;
    /// @notice Canonical ERC-1271 magic return value (`bytes4(keccak256("isValidSignature(bytes32,bytes)"))`).
    bytes4 public constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    /// @notice Hard upper bound on TWAP slice count so on-chain `filledAmount` verification stays O(1) gas-bounded.
    uint16 public constant MAX_TWAP_PARTS = 24;

    address public immutable override vault;
    address public immutable override usdc;
    address public immutable override targetAsset;
    address public immutable override settlement;
    address public immutable override vaultRelayer;
    address public immutable override composableCow;
    address public immutable override twapHandler;
    bytes32 public immutable override domainSeparator;

    /// @custom:storage-location erc7201:forestroad.storage.CowOrderEscrow
    struct Layout {
        bool active;
        bool isBuy;
        bool isTwap;
        uint16 numParts;
        uint32 startTime;
        uint32 partDuration;
        uint32 validTo;
        uint64 orderNonce;
        /// @dev For single orders: EIP-712 `orderDigest`; for TWAPs: `ComposableCoW.hash(params)`.
        bytes32 orderId;
        bytes32 appData;
        uint256 partSellAmount;
        uint256 minPartLimit;
        uint256 totalSellAmount;
        /// @dev Append-only emergency cleanup state (`CRV-ECV-COW-FC1-01`): set when `emergencyClearOrder()`
        ///      cannot complete token transfers, allowance zeroing, or CoW order revocation (e.g. frozen token).
        ///      Blocks new orders, `flushIdleTokens()`, and vault NAV-sensitive epoch transitions until
        ///      `completeEmergencyCleanup()` succeeds after unfreeze.
        bool pendingCleanup;
        bool pendingCleanupIsTwap;
        uint32 pendingCleanupValidTo;
        bytes32 pendingCleanupOrderId;
        /// @dev Verified target-asset balance trapped at `emergencyClearOrder()` (`CRV-ECV-COW-FC2-08`):
        ///      strictly `0` when target returned during clear so post-clear freeze donations cannot pollute
        ///      `EquityCarryVault.reservedTargetSurplus`.
        uint256 pendingCleanupTargetCap;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.CowOrderEscrow")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant COW_ORDER_ESCROW_STORAGE_LOCATION =
        0xf765a4d2c0bb2e675fc4f30e8e291163bf84b11afa9ff92b9c73077054aa9500;

    event CowEscrowSingleOrderOpened(
        bytes orderUid,
        bool indexed isBuy,
        address indexed sellToken,
        address indexed buyToken,
        uint256 sellAmount,
        uint256 minBuyAmount,
        uint32 validTo,
        bytes32 appData
    );
    event CowEscrowTwapOrderOpened(
        bytes32 indexed conditionalOrderHash,
        bool indexed isBuy,
        address indexed sellToken,
        address buyToken,
        uint256 partSellAmount,
        uint256 minPartLimit,
        uint32 startTime,
        uint16 numParts,
        uint32 partDuration,
        bytes32 salt,
        bytes32 appData
    );
    event CowEscrowOrderReconciled(
        bytes32 indexed orderId,
        bool indexed isTwap,
        bool fullyFilled,
        uint256 filledSellAmount,
        uint256 totalSellAmount,
        uint256 sellReturned,
        uint256 buyReceived
    );
    event CowEscrowOrderEmergencyCleared(
        bytes32 indexed orderId,
        bool indexed isTwap,
        uint256 filledSellAmount,
        uint256 totalSellAmount,
        uint256 sellReturned,
        uint256 buyReceived,
        bool sellTransferFailed,
        bool buyTransferFailed
    );
    event CowEscrowEmergencyCleanupCompleted(uint256 usdcReturned, uint256 targetReturned);
    event CowEscrowPendingUsdcFlushed(uint256 usdcReturned);
    event CowEscrowStrayTokenRescued(address indexed token, address indexed to, uint256 amount);

    error Cow_ZeroAddress();
    error Cow_NotAContract(address target);
    error Cow_IdenticalTokens();
    error Cow_InvalidSettlement();
    error Cow_InvalidComposableCow();
    error Cow_OnlyVault(address caller);
    error Cow_OnlyVaultAdmin(address caller);
    error Cow_SanctionedRecipient(address recipient);
    error Cow_ZeroAmount();
    error Cow_InvalidValidTo(uint32 validTo, uint256 nowTs);
    error Cow_InvalidTwapParams();
    error Cow_OrderAlreadyActive();
    error Cow_NoActiveOrder();
    error Cow_OrderUidAlreadyUsed(bytes orderUid);
    error Cow_InsufficientSellBalance(uint256 required, uint256 available);
    error Cow_OrderNotFullyFilled(uint256 filledSellAmount, uint256 totalSellAmount);
    error Cow_NothingToRescue();
    error Cow_UnsupportedRescueToken(address token);
    error Cow_PendingEmergencyCleanup();
    error Cow_NoPendingCleanup();
    error Cow_EmergencyCleanupIncomplete();

    modifier onlyVault() {
        if (msg.sender != vault) revert Cow_OnlyVault(msg.sender);
        _;
    }

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := COW_ORDER_ESCROW_STORAGE_LOCATION
        }
    }

    constructor(
        address vault_,
        address usdc_,
        address targetAsset_,
        address settlement_,
        address composableCow_,
        address twapHandler_
    ) {
        if (
            vault_ == address(0) || usdc_ == address(0) || targetAsset_ == address(0) || settlement_ == address(0)
                || composableCow_ == address(0) || twapHandler_ == address(0)
        ) {
            revert Cow_ZeroAddress();
        }
        if (vault_.code.length == 0) revert Cow_NotAContract(vault_);
        if (usdc_.code.length == 0) revert Cow_NotAContract(usdc_);
        if (targetAsset_.code.length == 0) revert Cow_NotAContract(targetAsset_);
        if (settlement_.code.length == 0) revert Cow_NotAContract(settlement_);
        if (composableCow_.code.length == 0) revert Cow_NotAContract(composableCow_);
        if (twapHandler_.code.length == 0) revert Cow_NotAContract(twapHandler_);
        if (usdc_ == targetAsset_) revert Cow_IdenticalTokens();

        address relayer = IGPv2Settlement(settlement_).vaultRelayer();
        bytes32 domSep = IGPv2Settlement(settlement_).domainSeparator();
        if (relayer == address(0) || relayer.code.length == 0 || domSep == bytes32(0)) {
            revert Cow_InvalidSettlement();
        }
        if (
            IComposableCoW(composableCow_).domainSeparator() != domSep
                || ITwapHandlerMinimal(twapHandler_).composableCow() != composableCow_
        ) {
            revert Cow_InvalidComposableCow();
        }

        vault = vault_;
        usdc = usdc_;
        targetAsset = targetAsset_;
        settlement = settlement_;
        vaultRelayer = relayer;
        composableCow = composableCow_;
        twapHandler = twapHandler_;
        domainSeparator = domSep;
    }

    // ── View Helpers ─────────────────────────────────────────────────────

    function isOrderActive() external view override returns (bool) {
        return _s().active;
    }

    function hasPendingCleanup() external view override returns (bool) {
        return _s().pendingCleanup;
    }

    function activeOrderId() external view override returns (bytes32) {
        return _s().orderId;
    }

    /// @notice Full live view of the active CoW single order or `ComposableCoW` TWAP state.
    function activeOrder()
        external
        view
        returns (
            bool active,
            bool isBuy,
            bool isTwap,
            uint16 numParts,
            uint32 startTime,
            uint32 partDuration,
            uint32 validTo,
            bytes32 orderId,
            bytes32 appData,
            uint256 partSellAmount,
            uint256 minPartLimit,
            uint256 totalSellAmount
        )
    {
        Layout storage s = _s();
        return (
            s.active,
            s.isBuy,
            s.isTwap,
            s.numParts,
            s.startTime,
            s.partDuration,
            s.validTo,
            s.orderId,
            s.appData,
            s.partSellAmount,
            s.minPartLimit,
            s.totalSellAmount
        );
    }

    /// @notice Returns exact on-chain filled sell amount and total sell amount for the active order/TWAP
    ///         measured from consumed `GPv2VaultRelayer` allowance (immune to `GPv2Settlement.freeFilledAmountStorage`
    ///         on expired parts and immune to unsolicited token donations to this escrow, `COW-01`).
    function activeFilledSellAmount()
        public
        view
        override
        returns (uint256 filledSellAmount, uint256 totalSellAmount)
    {
        Layout storage s = _s();
        if (!s.active) return (0, 0);
        totalSellAmount = s.totalSellAmount;
        address sellToken = s.isBuy ? usdc : targetAsset;
        uint256 remainingAllowance = IERC20(sellToken).allowance(address(this), vaultRelayer);
        filledSellAmount = remainingAllowance >= totalSellAmount ? 0 : totalSellAmount - remainingAllowance;
    }

    function computeSingleOrderUid(
        bool isBuy,
        uint256 sellAmount,
        uint256 minBuyAmount,
        uint32 validTo,
        bytes32 appData
    ) public view override returns (bytes32 orderDigest, bytes memory orderUid) {
        address sellToken = isBuy ? usdc : targetAsset;
        address buyToken = isBuy ? targetAsset : usdc;
        bytes32 structHash = keccak256(
            bytes.concat(
                abi.encode(ORDER_TYPE_HASH, sellToken, buyToken, address(this), sellAmount, minBuyAmount, validTo),
                abi.encode(appData, uint256(0), KIND_SELL, false, BALANCE_ERC20, BALANCE_ERC20)
            )
        );
        orderDigest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        orderUid = abi.encodePacked(orderDigest, address(this), validTo);
    }

    // ── ERC-1271 Signature Verification (Strictly Pinned to Active TWAP) ─

    /// @notice ERC-1271 verifier used exclusively by `GPv2Settlement` during active `ComposableCoW` TWAP execution.
    /// @dev Rejects all signatures when idle, during single pre-sign orders, or for any handler/params hash
    ///      other than the single active vault-opened TWAP conditional order.
    function isValidSignature(bytes32 _hash, bytes calldata _signature) external view returns (bytes4) {
        Layout storage s = _s();
        if (!s.active || !s.isTwap) return bytes4(0xffffffff);

        (IComposableCoW.GPv2OrderData memory order, IComposableCoW.PayloadStruct memory payload) =
            abi.decode(_signature, (IComposableCoW.GPv2OrderData, IComposableCoW.PayloadStruct));

        if (payload.proof.length != 0 || payload.params.handler != twapHandler) {
            return bytes4(0xffffffff);
        }
        if (IComposableCoW(composableCow).hash(payload.params) != s.orderId) {
            return bytes4(0xffffffff);
        }

        return IComposableCoW(composableCow).isValidSafeSignature(
            address(this), msg.sender, _hash, domainSeparator, ORDER_TYPE_HASH, abi.encode(order), abi.encode(payload)
        );
    }

    // ── Vault-Only Lifecycle ─────────────────────────────────────────────

    /// @notice Sweeps any idle `usdc` or `targetAsset` strictly back to `vault` when idle (`CRV-ECV-COW-FC2-06`).
    ///         Callable by `vault` (pre-open / escrow rotation) or `vault`'s `DEFAULT_ADMIN_ROLE` (even after unbind).
    function flushIdleTokens() external override nonReentrant {
        if (msg.sender != vault && !IAccessControl(vault).hasRole(bytes32(0), msg.sender)) {
            revert Cow_OnlyVaultAdmin(msg.sender);
        }
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (s.pendingCleanup) revert Cow_PendingEmergencyCleanup();
        uint256 usdcBal = IERC20(usdc).balanceOf(address(this));
        if (usdcBal > 0) IERC20(usdc).safeTransfer(vault, usdcBal);
        uint256 targetBal = IERC20(targetAsset).balanceOf(address(this));
        if (targetBal > 0) IERC20(targetAsset).safeTransfer(vault, targetBal);
    }

    /// @notice Returns up to `amount` of unaligned `targetAsset` dust back to `vault` after a rebasing transfer
    ///         prior to opening an order (`CRV-ECV-COW-02`), preventing `(numParts - 1)` wei dust stranding.
    function returnIdleTargetExcess(uint256 amount) external override onlyVault nonReentrant {
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (s.pendingCleanup) revert Cow_PendingEmergencyCleanup();
        if (amount == 0) return;
        uint256 bal = IERC20(targetAsset).balanceOf(address(this));
        uint256 toReturn = amount < bal ? amount : bal;
        if (toReturn > 0) IERC20(targetAsset).safeTransfer(vault, toReturn);
    }

    /// @notice Opens a single fill-or-kill CoW Protocol pre-sign order (`GPv2Settlement.setPreSignature`).
    function openSingleOrder(bool isBuy, uint256 sellAmount, uint256 minBuyAmount, uint32 validTo, bytes32 appData)
        external
        override
        onlyVault
        nonReentrant
        returns (bytes32 orderDigest, bytes memory orderUid)
    {
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (s.pendingCleanup) revert Cow_PendingEmergencyCleanup();
        if (sellAmount == 0 || minBuyAmount == 0) revert Cow_ZeroAmount();
        if (validTo <= block.timestamp) revert Cow_InvalidValidTo(validTo, block.timestamp);

        address sellToken = isBuy ? usdc : targetAsset;
        address buyToken = isBuy ? targetAsset : usdc;
        uint256 sellBal = IERC20(sellToken).balanceOf(address(this));
        if (sellBal < sellAmount) revert Cow_InsufficientSellBalance(sellAmount, sellBal);

        (orderDigest, orderUid) = computeSingleOrderUid(isBuy, sellAmount, minBuyAmount, validTo, appData);
        if (IGPv2Settlement(settlement).filledAmount(orderUid) != 0) {
            revert Cow_OrderUidAlreadyUsed(orderUid);
        }

        s.active = true;
        s.isBuy = isBuy;
        s.isTwap = false;
        s.numParts = 1;
        s.startTime = uint32(block.timestamp);
        s.partDuration = uint32(validTo - block.timestamp);
        s.validTo = validTo;
        s.orderId = orderDigest;
        s.appData = appData;
        s.partSellAmount = sellAmount;
        s.minPartLimit = minBuyAmount;
        s.totalSellAmount = sellAmount;

        IERC20(sellToken).forceApprove(vaultRelayer, sellAmount);
        IGPv2Settlement(settlement).setPreSignature(orderUid, true);

        emit CowEscrowSingleOrderOpened(
            orderUid, isBuy, sellToken, buyToken, sellAmount, minBuyAmount, validTo, appData
        );
    }

    /// @notice Opens a native `ComposableCoW` multi-part TWAP conditional order (`span = 0`, `numParts in [2..24]`).
    /// @dev Verifies every deterministic slice `orderUid` is unused in `GPv2Settlement` before registering on
    ///      `ComposableCoW` with `dispatch = true` so CoW Watch Tower automatically submits each slice on schedule.
    function openTwapOrder(
        bool isBuy,
        uint256 partSellAmount,
        uint256 minPartLimit,
        uint32 startTime,
        uint16 numParts,
        uint32 partDuration,
        bytes32 appData
    ) external override onlyVault nonReentrant returns (bytes32 conditionalOrderHash, bytes32 salt) {
        if (_s().active) revert Cow_OrderAlreadyActive();
        if (_s().pendingCleanup) revert Cow_PendingEmergencyCleanup();
        if (partSellAmount == 0 || minPartLimit == 0) revert Cow_ZeroAmount();
        if (numParts < 2 || numParts > MAX_TWAP_PARTS || partDuration == 0 || startTime < block.timestamp) {
            revert Cow_InvalidTwapParams();
        }

        uint256 lastValidTo = uint256(startTime) + (uint256(numParts) * uint256(partDuration)) - 1;
        if (lastValidTo > type(uint32).max) revert Cow_InvalidTwapParams();

        _assertTwapSlicesUnused(isBuy, partSellAmount, minPartLimit, startTime, numParts, partDuration, appData);

        Layout storage s = _s();
        uint256 totalSellAmount = partSellAmount * uint256(numParts);
        {
            address sellToken = isBuy ? usdc : targetAsset;
            uint256 sellBal = IERC20(sellToken).balanceOf(address(this));
            if (sellBal < totalSellAmount) revert Cow_InsufficientSellBalance(totalSellAmount, sellBal);
            IERC20(sellToken).forceApprove(vaultRelayer, totalSellAmount);
        }

        salt = keccak256(abi.encode(address(this), ++s.orderNonce, block.chainid));
        s.active = true;
        s.isBuy = isBuy;
        s.isTwap = true;
        s.numParts = numParts;
        s.startTime = startTime;
        s.partDuration = partDuration;
        s.validTo = uint32(lastValidTo);
        s.appData = appData;
        s.partSellAmount = partSellAmount;
        s.minPartLimit = minPartLimit;
        s.totalSellAmount = totalSellAmount;

        IComposableCoW.ConditionalOrderParams memory params = _buildTwapParams(s, salt);
        conditionalOrderHash = IComposableCoW(composableCow).hash(params);
        s.orderId = conditionalOrderHash;

        IComposableCoW(composableCow).create(params, true);

        _emitTwapOpened(s, salt);
    }

    function _buildTwapParams(Layout storage s, bytes32 salt)
        internal
        view
        returns (IComposableCoW.ConditionalOrderParams memory)
    {
        return IComposableCoW.ConditionalOrderParams({
            handler: twapHandler,
            salt: salt,
            staticInput: abi.encode(
                IComposableCoW.TwapOrderData({
                    sellToken: s.isBuy ? usdc : targetAsset,
                    buyToken: s.isBuy ? targetAsset : usdc,
                    receiver: address(this),
                    partSellAmount: s.partSellAmount,
                    minPartLimit: s.minPartLimit,
                    t0: uint256(s.startTime),
                    n: uint256(s.numParts),
                    t: uint256(s.partDuration),
                    span: 0,
                    appData: s.appData
                })
            )
        });
    }

    function _assertTwapSlicesUnused(
        bool isBuy,
        uint256 partSellAmount,
        uint256 minPartLimit,
        uint32 startTime,
        uint16 numParts,
        uint32 partDuration,
        bytes32 appData
    ) internal view {
        for (uint256 k = 0; k < numParts; ++k) {
            uint32 partValidTo = uint32(uint256(startTime) + ((k + 1) * uint256(partDuration)) - 1);
            (, bytes memory partUid) = computeSingleOrderUid(isBuy, partSellAmount, minPartLimit, partValidTo, appData);
            if (IGPv2Settlement(settlement).filledAmount(partUid) != 0) {
                revert Cow_OrderUidAlreadyUsed(partUid);
            }
        }
    }

    function _emitTwapOpened(Layout storage s, bytes32 salt) internal {
        emit CowEscrowTwapOrderOpened(
            s.orderId,
            s.isBuy,
            s.isBuy ? usdc : targetAsset,
            s.isBuy ? targetAsset : usdc,
            s.partSellAmount,
            s.minPartLimit,
            s.startTime,
            s.numParts,
            s.partDuration,
            salt,
            s.appData
        );
    }

    /// @notice Reconciles the active single order or TWAP: reads consumed `GPv2VaultRelayer` allowance BEFORE
    ///         revoking/removing and zeroing approval so solver fills racing a cancellation (or expired parts whose
    ///         settlement storage was freed) are always accounted cleanly, and returns all `buyToken` proceeds plus
    ///         any unfilled `sellToken` remainder to `vault`.
    function reconcileOrder(bool cancelIfUnfilled)
        external
        override
        onlyVault
        nonReentrant
        returns (uint256 filledSellAmount, uint256 totalSellAmount, uint256 sellReturned, uint256 buyReceived)
    {
        Layout storage s = _s();
        if (!s.active) revert Cow_NoActiveOrder();

        (filledSellAmount, totalSellAmount) = activeFilledSellAmount();
        bool fullyFilled = filledSellAmount == totalSellAmount;
        if (!fullyFilled && !cancelIfUnfilled) {
            revert Cow_OrderNotFullyFilled(filledSellAmount, totalSellAmount);
        }

        bool isBuy_ = s.isBuy;
        bool isTwap_ = s.isTwap;
        bytes32 orderId_ = s.orderId;
        uint32 validTo_ = s.validTo;

        _clearOrder(s);

        IERC20 sellToken = IERC20(isBuy_ ? usdc : targetAsset);
        IERC20 buyToken = IERC20(isBuy_ ? targetAsset : usdc);

        if (isTwap_) {
            IComposableCoW(composableCow).remove(orderId_);
        } else if (!fullyFilled) {
            bytes memory orderUid = abi.encodePacked(orderId_, address(this), validTo_);
            IGPv2Settlement(settlement).setPreSignature(orderUid, false);
            IGPv2Settlement(settlement).invalidateOrder(orderUid);
        }
        if (sellToken.allowance(address(this), vaultRelayer) != 0) {
            sellToken.forceApprove(vaultRelayer, 0);
        }

        buyReceived = buyToken.balanceOf(address(this));
        if (buyReceived > 0) buyToken.safeTransfer(vault, buyReceived);
        sellReturned = sellToken.balanceOf(address(this));
        if (sellReturned > 0) sellToken.safeTransfer(vault, sellReturned);

        emit CowEscrowOrderReconciled(
            orderId_, isTwap_, fullyFilled, filledSellAmount, totalSellAmount, sellReturned, buyReceived
        );
    }

    struct EmergencyClearCtx {
        bool isBuy;
        bool isTwap;
        uint32 validTo;
        bytes32 orderId;
        address sellTokenAddr;
        address buyTokenAddr;
    }

    /// @notice Best-effort emergency escape hatch invoked ONLY by `vault` after `reconcileOrder(true)` reverts
    ///         under `DEFAULT_ADMIN_ROLE` with `depositsPaused == true` (`COW-08`, `CRV-ECV-COW-FC1-01`). Guarantees
    ///         `s.active` is cleared in lockstep with the vault, persists `s.pendingCleanup` if any transfer,
    ///         allowance zeroing, or CoW revocation fails, records the verified trapped target cap (`CRV-ECV-COW-FC2-08`),
    ///         and returns whichever token is transferable.
    function emergencyClearOrder()
        external
        override
        onlyVault
        nonReentrant
        returns (uint256 filledSellAmount, uint256 totalSellAmount, uint256 sellReturned, uint256 buyReceived)
    {
        Layout storage s = _s();
        if (!s.active) revert Cow_NoActiveOrder();

        EmergencyClearCtx memory ctx = EmergencyClearCtx({
            isBuy: s.isBuy,
            isTwap: s.isTwap,
            validTo: s.validTo,
            orderId: s.orderId,
            sellTokenAddr: s.isBuy ? usdc : targetAsset,
            buyTokenAddr: s.isBuy ? targetAsset : usdc
        });
        totalSellAmount = s.totalSellAmount;

        try IERC20(ctx.sellTokenAddr).allowance(address(this), vaultRelayer) returns (uint256 rem) {
            filledSellAmount = rem >= totalSellAmount ? 0 : totalSellAmount - rem;
        } catch {
            filledSellAmount = 0;
        }

        _clearOrder(s);

        bool revokeFailed = _tryRevokeOrder(ctx.isTwap, ctx.orderId, ctx.validTo, filledSellAmount < totalSellAmount);
        bool approveFailed = _tryZeroApprove(ctx.sellTokenAddr, vaultRelayer);

        bool buyFailed;
        uint256 buyFailedBal;
        bool sellFailed;
        uint256 sellFailedBal;
        (buyReceived, buyFailed, buyFailedBal) = _tryTransferBalanceToVault(ctx.buyTokenAddr);
        (sellReturned, sellFailed, sellFailedBal) = _tryTransferBalanceToVault(ctx.sellTokenAddr);

        // CRV-ECV-COW-FC1-01 / CRV-ECV-COW-FC2-08: Persist pending emergency cleanup state whenever any transfer,
        // allowance zeroing, or order revocation could not complete (e.g., temporary token freeze). Record `0`
        // residual cap when `targetAsset` already returned cleanly and no unrevoked single BUY remains fill-able
        // (so freeze-window donations to escrow cannot pollute `reservedTargetSurplus`), while capping at
        // `type(uint256).max` if `targetAsset` itself was frozen (preserving 100% of positive stock-split/rebase
        // LP principal across a freeze) or if an unrevoked single BUY could still settle before cleanup completes.
        if (sellFailed || buyFailed || approveFailed || revokeFailed) {
            s.pendingCleanup = true;
            bool targetFailed = ctx.isBuy ? buyFailed : sellFailed;
            s.pendingCleanupTargetCap =
                (targetFailed || (ctx.isBuy && !ctx.isTwap && revokeFailed)) ? type(uint256).max : 0;
            if (revokeFailed) {
                s.pendingCleanupIsTwap = ctx.isTwap;
                s.pendingCleanupValidTo = ctx.validTo;
                s.pendingCleanupOrderId = ctx.orderId;
            }
        }

        emit CowEscrowOrderEmergencyCleared(
            ctx.orderId, ctx.isTwap, filledSellAmount, totalSellAmount, sellReturned, buyReceived, sellFailed, buyFailed
        );
    }

    function _tryRevokeOrder(bool isTwap_, bytes32 orderId_, uint32 validTo_, bool needsSingleRevoke)
        internal
        returns (bool revokeFailed)
    {
        if (isTwap_) {
            try IComposableCoW(composableCow).remove(orderId_) {}
            catch {
                revokeFailed = true;
            }
        } else if (needsSingleRevoke) {
            bytes memory orderUid = abi.encodePacked(orderId_, address(this), validTo_);
            try IGPv2Settlement(settlement).setPreSignature(orderUid, false) {}
            catch {
                revokeFailed = true;
            }
            try IGPv2Settlement(settlement).invalidateOrder(orderUid) {}
            catch {
                revokeFailed = true;
            }
        }
    }

    /// @notice Completes a pending emergency clear once a frozen token or CoW revocation unblocks (`CRV-ECV-COW-FC1-01`).
    ///         Strictly `onlyVault` (`F-02`): invoked via `vault.reconcileCowOrder(true)` whether the escrow is still
    ///         bound (`cowOrderEscrow`) or detached (`detachedPendingEscrow`), guaranteeing vault-side atomic
    ///         `reservedTargetSurplus` quarantine and Morpho auto-repayment. Guards zero-approvals with
    ///         `allowance != 0` (`CRV-ECV-COW-FC2-04`) and caps `verifiedResidualTarget` at `pendingCleanupTargetCap`
    ///         (`CRV-ECV-COW-FC2-08`).
    function completeEmergencyCleanup()
        external
        override
        onlyVault
        nonReentrant
        returns (uint256 usdcReturned, uint256 targetReturned, uint256 verifiedResidualTarget)
    {
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (!s.pendingCleanup) revert Cow_NoPendingCleanup();

        if (s.pendingCleanupOrderId != bytes32(0)) {
            if (s.pendingCleanupIsTwap) {
                IComposableCoW(composableCow).remove(s.pendingCleanupOrderId);
            } else {
                bytes memory orderUid =
                    abi.encodePacked(s.pendingCleanupOrderId, address(this), s.pendingCleanupValidTo);
                IGPv2Settlement(settlement).setPreSignature(orderUid, false);
                IGPv2Settlement(settlement).invalidateOrder(orderUid);
            }
        }

        if (IERC20(usdc).allowance(address(this), vaultRelayer) != 0) {
            IERC20(usdc).forceApprove(vaultRelayer, 0);
            if (IERC20(usdc).allowance(address(this), vaultRelayer) != 0) {
                revert Cow_EmergencyCleanupIncomplete();
            }
        }
        if (IERC20(targetAsset).allowance(address(this), vaultRelayer) != 0) {
            IERC20(targetAsset).forceApprove(vaultRelayer, 0);
            if (IERC20(targetAsset).allowance(address(this), vaultRelayer) != 0) {
                revert Cow_EmergencyCleanupIncomplete();
            }
        }

        uint256 usdcBal = IERC20(usdc).balanceOf(address(this));
        if (usdcBal > 0) {
            uint256 vaultUsdcBefore = IERC20(usdc).balanceOf(vault);
            IERC20(usdc).safeTransfer(vault, usdcBal);
            uint256 vaultUsdcAfter = IERC20(usdc).balanceOf(vault);
            if (vaultUsdcAfter <= vaultUsdcBefore && usdcBal > 2) revert Cow_EmergencyCleanupIncomplete();
            usdcReturned = vaultUsdcAfter > vaultUsdcBefore ? vaultUsdcAfter - vaultUsdcBefore : 0;
        }
        uint256 targetBal = IERC20(targetAsset).balanceOf(address(this));
        if (targetBal > 0) {
            uint256 vaultTargetBefore = IERC20(targetAsset).balanceOf(vault);
            IERC20(targetAsset).safeTransfer(vault, targetBal);
            uint256 vaultTargetAfter = IERC20(targetAsset).balanceOf(vault);
            if (vaultTargetAfter <= vaultTargetBefore && targetBal > 2) revert Cow_EmergencyCleanupIncomplete();
            targetReturned = vaultTargetAfter > vaultTargetBefore ? vaultTargetAfter - vaultTargetBefore : 0;
        }

        uint256 targetCap = s.pendingCleanupTargetCap;
        verifiedResidualTarget = targetReturned < targetCap ? targetReturned : targetCap;

        s.pendingCleanup = false;
        s.pendingCleanupIsTwap = false;
        s.pendingCleanupValidTo = 0;
        s.pendingCleanupOrderId = bytes32(0);
        s.pendingCleanupTargetCap = 0;

        emit CowEscrowEmergencyCleanupCompleted(usdcReturned, targetReturned);
    }

    /// @notice Recovers movable `usdc` strictly back to `vault` while `pendingCleanup` remains blocked on a frozen
    ///         `targetAsset` (`R3-01`, `F-02`). Strictly `DEFAULT_ADMIN_ROLE`; requires this escrow to be currently
    ///         bound (`vault.cowOrderEscrow() == address(this)`) or `vault.depositsPaused() == true` so a written-off
    ///         escrow cannot inject residual USDC after deposits reopen; never touches `targetAsset`, never clears
    ///         `pendingCleanup`, attempts best-effort `usdc` relayer allowance zeroing, and returns `usdc` solely to
    ///         the immutable `vault` (where `usdc` is non-sweepable).
    function flushPendingUsdcToVault() external override nonReentrant returns (uint256 usdcReturned) {
        if (!IAccessControl(vault).hasRole(bytes32(0), msg.sender)) revert Cow_OnlyVaultAdmin(msg.sender);
        if (
            ICowVaultComplianceView(vault).cowOrderEscrow() != address(this)
                && !ICowVaultComplianceView(vault).depositsPaused()
        ) {
            revert Cow_OnlyVault(msg.sender);
        }
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (!s.pendingCleanup) revert Cow_NoPendingCleanup();
        _tryZeroApprove(usdc, vaultRelayer);
        uint256 usdcBal = IERC20(usdc).balanceOf(address(this));
        if (usdcBal == 0) revert Cow_NothingToRescue();
        uint256 vaultUsdcBefore = IERC20(usdc).balanceOf(vault);
        IERC20(usdc).safeTransfer(vault, usdcBal);
        uint256 vaultUsdcAfter = IERC20(usdc).balanceOf(vault);
        if (vaultUsdcAfter <= vaultUsdcBefore && usdcBal > 2) revert Cow_EmergencyCleanupIncomplete();
        usdcReturned = vaultUsdcAfter > vaultUsdcBefore ? vaultUsdcAfter - vaultUsdcBefore : 0;
        emit CowEscrowPendingUsdcFlushed(usdcReturned);
    }

    function _tryZeroApprove(address token, address spender) internal returns (bool failed) {
        (bool preAlOk, bytes memory preAlData) =
            token.staticcall(abi.encodeCall(IERC20.allowance, (address(this), spender)));
        if (preAlOk && preAlData.length >= 32 && abi.decode(preAlData, (uint256)) == 0) {
            return false;
        }
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.approve, (spender, 0)));
        if (!ok || (ret.length > 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) {
            return true;
        }
        (bool alOk, bytes memory alData) = token.staticcall(abi.encodeCall(IERC20.allowance, (address(this), spender)));
        if (!alOk || alData.length < 32 || abi.decode(alData, (uint256)) != 0) {
            return true;
        }
        return false;
    }

    function _tryTransferBalanceToVault(address token)
        internal
        returns (uint256 transferred, bool failed, uint256 failedBalance)
    {
        (bool balOk, bytes memory balData) = token.staticcall(abi.encodeCall(IERC20.balanceOf, (address(this))));
        if (!balOk || balData.length < 32) return (0, true, type(uint256).max);
        uint256 bal = abi.decode(balData, (uint256));
        if (bal == 0) return (0, false, 0);

        (bool vbOk, bytes memory vbData) = token.staticcall(abi.encodeCall(IERC20.balanceOf, (vault)));
        if (!vbOk || vbData.length < 32) return (0, true, bal);
        uint256 vaultBefore = abi.decode(vbData, (uint256));

        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (vault, bal)));
        if (!ok || (ret.length > 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) {
            return (0, true, bal);
        }
        (bool vaOk, bytes memory vaData) = token.staticcall(abi.encodeCall(IERC20.balanceOf, (vault)));
        if (!vaOk || vaData.length < 32) return (0, true, bal);
        uint256 vaultAfter = abi.decode(vaData, (uint256));
        if (vaultAfter <= vaultBefore && bal > 2) return (0, true, bal);
        return (vaultAfter > vaultBefore ? vaultAfter - vaultBefore : 0, false, 0);
    }

    // ── Governance Stray Token Rescue (Idle Only) ────────────────────────

    /// @notice Rescues unrelated stray ERC-20 tokens sent directly to this escrow while idle.
    ///         Permanently blocks rescuing the bound vault's `usdc` or `targetAsset` (`CRV-ECV-COW-FC1-01`),
    ///         which may only ever return strictly to `vault`.
    function rescueStrayToken(address token, address to) external nonReentrant returns (uint256 amount) {
        if (!IAccessControl(vault).hasRole(bytes32(0), msg.sender)) revert Cow_OnlyVaultAdmin(msg.sender);
        Layout storage s = _s();
        if (s.active) revert Cow_OrderAlreadyActive();
        if (s.pendingCleanup) revert Cow_PendingEmergencyCleanup();
        if (token == address(0) || to == address(0) || to == address(this)) revert Cow_ZeroAddress();
        if (token == usdc || token == targetAsset) revert Cow_UnsupportedRescueToken(token);
        if (ICowVaultComplianceView(vault).compliance().isJurisdictionBlocked(to)) {
            revert Cow_SanctionedRecipient(to);
        }
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert Cow_NothingToRescue();
        IERC20(token).safeTransfer(to, amount);
        emit CowEscrowStrayTokenRescued(token, to, amount);
    }

    function _clearOrder(Layout storage s) internal {
        s.active = false;
        s.isBuy = false;
        s.isTwap = false;
        s.numParts = 0;
        s.startTime = 0;
        s.partDuration = 0;
        s.validTo = 0;
        s.orderId = bytes32(0);
        s.appData = bytes32(0);
        s.partSellAmount = 0;
        s.minPartLimit = 0;
        s.totalSellAmount = 0;
    }
}
