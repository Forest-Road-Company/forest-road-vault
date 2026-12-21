// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IAggregatorV3} from "../interfaces/IBestExecutionRoute.sol";

interface IPythMinimal {
    struct Price {
        int64 price;
        uint64 conf;
        int32 expo;
        uint256 publishTime;
    }

    function getPriceUnsafe(bytes32 id) external view returns (Price memory price);
    function getUpdateFee(bytes[] calldata updateData) external view returns (uint256 feeAmount);
    function updatePriceFeeds(bytes[] calldata updateData) external payable;
}

/// @title PythAggregatorV3Adapter
/// @notice Fail-closed `IAggregatorV3` adapter over canonical Pyth Network price feeds
///         (e.g., Ethereum mainnet `0x4305FB66699C3B2702D4d05CF36551390A4c69C6` for Crypto.QQQX/USD,
///         Crypto.SPYX/USD, Equity.US.QQQ/USD, and Equity.US.SPY/USD), directly consumable as
///         `primaryFeed` or `secondaryFeed` in `EquityCarryOracle`.
/// @dev Enforces strictly positive price, bounded negative exponent (`-18 <= expo <= 0`), bounded
///      future publish-time tolerance (`<= block.timestamp + MAX_FUTURE_SKEW`, clamped to `block.timestamp`
///      on return so `EquityCarryOracle` never rejects fresh same-slot Hermes updates), and a strict
///      confidence-ratio ceiling (`conf * 10_000 <= price * maxConfidenceBps`).
///      `updatePriceFeeds()` is permissionless when caller-funded (`msg.value > 0`) and role-gated to
///      `OPERATOR_ROLE`/`DEFAULT_ADMIN_ROLE` (with strict single-VAA advancement check) when drawing
///      from the adapter's pre-funded ETH fee buffer (`msg.value == 0`, for zero-value KMS keepers).
contract PythAggregatorV3Adapter is AccessControlDefaultAdminRules, ReentrancyGuard, IAggregatorV3 {
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    uint256 public constant BPS = 10_000;
    uint16 public constant MAX_CONFIDENCE_CEILING_BPS = 1_000; // 10% hard ceiling
    uint256 public constant MAX_FUTURE_SKEW = 60; // 60s block timestamp tolerance

    IPythMinimal public immutable pyth;
    bytes32 public immutable priceId;
    uint16 public immutable maxConfidenceBps;
    uint8 private immutable _decimals;

    event PriceFeedsUpdated(address indexed caller, uint256 feePaid, bool usedFeeBuffer);
    event FeeBufferWithdrawn(address indexed to, uint256 amount);

    error PythAdapter_ZeroAddress();
    error PythAdapter_NotAContract(address target);
    error PythAdapter_ZeroPriceId();
    error PythAdapter_InvalidConfig();
    error PythAdapter_InvalidPrice(int64 price);
    error PythAdapter_InvalidPublishTime(uint256 publishTime);
    error PythAdapter_UnsupportedExponent(int32 expo);
    error PythAdapter_ConfidenceTooWide(uint64 conf, uint64 price, uint16 maxBps);
    error PythAdapter_UnauthorizedFeeBufferCaller(address caller);
    error PythAdapter_InvalidBufferUpdateBatch(uint256 length);
    error PythAdapter_StaleOrUnrelatedUpdate(uint256 previousPublishTime, uint256 newPublishTime);
    error PythAdapter_InsufficientUpdateFee(uint256 sent, uint256 required);
    error PythAdapter_ZeroAmount();
    error PythAdapter_RefundFailed();

    constructor(
        address initialAdmin,
        address operator,
        address pyth_,
        bytes32 priceId_,
        uint16 maxConfidenceBps_,
        uint8 outputDecimals_
    ) AccessControlDefaultAdminRules(2 days, initialAdmin) {
        if (initialAdmin == address(0) || operator == address(0) || pyth_ == address(0)) {
            revert PythAdapter_ZeroAddress();
        }
        if (pyth_.code.length == 0) revert PythAdapter_NotAContract(pyth_);
        if (priceId_ == bytes32(0)) revert PythAdapter_ZeroPriceId();
        if (maxConfidenceBps_ == 0 || maxConfidenceBps_ > MAX_CONFIDENCE_CEILING_BPS) {
            revert PythAdapter_InvalidConfig();
        }
        if (outputDecimals_ < 6 || outputDecimals_ > 18) revert PythAdapter_InvalidConfig();

        pyth = IPythMinimal(pyth_);
        priceId = priceId_;
        maxConfidenceBps = maxConfidenceBps_;
        _decimals = outputDecimals_;
        _grantRole(OPERATOR_ROLE, operator);
    }

    function decimals() external view override returns (uint8) {
        return _decimals;
    }

    /// @notice Reads the latest stored Pyth price and converts it to standard `IAggregatorV3` format.
    /// @dev Clamps within-slot future `publishTime` (up to `MAX_FUTURE_SKEW`) to `block.timestamp` so
    ///      downstream `EquityCarryOracle` (`updatedAt > block.timestamp` check) accepts fresh same-slot updates.
    function latestRoundData()
        external
        view
        override
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)
    {
        IPythMinimal.Price memory p = pyth.getPriceUnsafe(priceId);
        if (p.price <= 0) revert PythAdapter_InvalidPrice(p.price);
        if (p.publishTime == 0 || p.publishTime > block.timestamp + MAX_FUTURE_SKEW) {
            revert PythAdapter_InvalidPublishTime(p.publishTime);
        }
        if (p.expo > 0 || p.expo < -18) revert PythAdapter_UnsupportedExponent(p.expo);

        uint64 uPrice = uint64(p.price);
        if (uint256(p.conf) * BPS > uint256(uPrice) * uint256(maxConfidenceBps)) {
            revert PythAdapter_ConfidenceTooWide(p.conf, uPrice, maxConfidenceBps);
        }

        uint8 pythDec = uint8(uint32(-p.expo));
        uint256 scaled;
        if (pythDec == _decimals) {
            scaled = uint256(uPrice);
        } else if (pythDec < _decimals) {
            scaled = uint256(uPrice) * (10 ** uint256(_decimals - pythDec));
        } else {
            scaled = uint256(uPrice) / (10 ** uint256(pythDec - _decimals));
        }
        if (scaled == 0) revert PythAdapter_InvalidPrice(p.price);

        uint256 effectiveTime = p.publishTime > block.timestamp ? block.timestamp : p.publishTime;
        uint80 rid = uint80(p.publishTime);
        return (rid, int256(scaled), effectiveTime, effectiveTime, rid);
    }

    /// @notice Allows funding a small ETH fee buffer so zero-value KMS keepers can push Pyth updates.
    receive() external payable {}

    /// @notice Pushes signed Pyth Hermes VAA update data.
    /// @dev Caller-funded updates (`msg.value > 0`) are permissionless and refund excess ETH.
    ///      Zero-value updates (`msg.value == 0`) draw from the adapter's pre-funded ETH fee buffer and
    ///      are restricted to `OPERATOR_ROLE` / `DEFAULT_ADMIN_ROLE` with `updateData.length == 1` and a
    ///      strict advancement check on this adapter's bound `priceId` (`newPubTime > prevPubTime`) so
    ///      third parties cannot freeload unrelated feeds or drain the buffer. Note that a single Pyth
    ///      Hermes accumulator VAA blob (`updateData.length == 1`) may carry multiple Merkle-proved feeds
    ///      when intentionally submitted by a trusted `OPERATOR_ROLE` caller; the fee buffer pays only
    ///      the exact `getUpdateFee(updateData)` required for that authorized single-blob update.
    function updatePriceFeeds(bytes[] calldata updateData) external payable nonReentrant {
        uint256 fee = pyth.getUpdateFee(updateData);
        if (msg.value > 0) {
            if (msg.value < fee) revert PythAdapter_InsufficientUpdateFee(msg.value, fee);
            pyth.updatePriceFeeds{value: fee}(updateData);
            emit PriceFeedsUpdated(msg.sender, fee, false);

            uint256 excess = msg.value - fee;
            if (excess > 0) {
                (bool ok,) = msg.sender.call{value: excess}("");
                if (!ok) revert PythAdapter_RefundFailed();
            }
            return;
        }

        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(OPERATOR_ROLE, msg.sender)) {
            revert PythAdapter_UnauthorizedFeeBufferCaller(msg.sender);
        }
        if (updateData.length != 1) revert PythAdapter_InvalidBufferUpdateBatch(updateData.length);
        if (address(this).balance < fee) revert PythAdapter_InsufficientUpdateFee(address(this).balance, fee);

        uint256 prevPubTime;
        try pyth.getPriceUnsafe(priceId) returns (IPythMinimal.Price memory prev) {
            prevPubTime = prev.publishTime;
        } catch {}

        pyth.updatePriceFeeds{value: fee}(updateData);

        uint256 newPubTime = pyth.getPriceUnsafe(priceId).publishTime;
        if (newPubTime <= prevPubTime) {
            revert PythAdapter_StaleOrUnrelatedUpdate(prevPubTime, newPubTime);
        }
        emit PriceFeedsUpdated(msg.sender, fee, true);
    }

    /// @notice Allows `DEFAULT_ADMIN_ROLE` to withdraw unused ETH from the fee buffer upon adapter retirement.
    function withdrawFeeBuffer(address payable to, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (to == address(0)) revert PythAdapter_ZeroAddress();
        if (amount == 0) revert PythAdapter_ZeroAmount();
        if (address(this).balance < amount) revert PythAdapter_InsufficientUpdateFee(address(this).balance, amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PythAdapter_RefundFailed();
        emit FeeBufferWithdrawn(to, amount);
    }
}
