// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {ITargetAssetRoute, TargetRouteKind} from "../interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "../interfaces/IEquityCarryOracle.sol";

/// @title AtomicDvPRoute
/// @notice Atomic EIP-712 / EIP-1271 signed RFQ Delivery-versus-Payment route for `USDC <-> QQQx / SPYx`.
/// @dev Enables zero-custody-gap primary/institutional execution with whitelisted counterparties
///      (e.g., Kraken Institutional OTC, Backed Authorized Participants, Wintermute, Flow Traders)
///      strictly collared within `±maxOracleDeviationBps` of the live Chainlink/Pyth ETF price oracle.
///      Supports both exact-size (`minAmountIn == maxAmountIn`) and bounded pro-rata range fills
///      (`minAmountIn <= amountIn <= maxAmountIn`) so 12-second Morpho interest accrual never breaks
///      institutional OTC quotes. Supports both EOA signers and Safe smart wallets via `SignatureChecker`.
///      All mutable state lives in ERC-7201 namespaced storage (`ATOMIC_DVP_ROUTE_STORAGE_LOCATION`).
contract AtomicDvPRoute is ITargetAssetRoute, EIP712, AccessControlDefaultAdminRules {
    using SafeERC20 for IERC20;

    uint16 public constant HARD_MAX_DEVIATION_BPS = 200; // 2.00% hard ceiling

    bytes32 public constant DVP_QUOTE_TYPEHASH = keccak256(
        "DvPQuote(address maker,address tokenIn,address tokenOut,uint256 minAmountIn,uint256 maxAmountIn,uint256 maxAmountOut,uint256 nonce,uint256 deadline,bytes32 quoteId)"
    );

    /// @notice Signed maker RFQ order settled atomically in a single transaction.
    struct DvPQuote {
        address maker;
        address tokenIn;
        address tokenOut;
        uint256 minAmountIn;
        uint256 maxAmountIn;
        uint256 maxAmountOut;
        uint256 nonce;
        uint256 deadline;
        bytes32 quoteId;
    }

    address public immutable override usdc;
    address public immutable override targetAsset;
    /// @notice Sole router authorized to execute fills (prevents arbitrary external MEV fill theft).
    address public immutable authorizedCaller;

    /// @custom:storage-location erc7201:forestroad.storage.AtomicDvPRoute
    struct Layout {
        IEquityCarryOracle oracle;
        uint16 maxOracleDeviationBps;
        mapping(address => bool) whitelistedMakers;
        mapping(address => mapping(uint256 => bool)) usedNonces;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.AtomicDvPRoute")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ATOMIC_DVP_ROUTE_STORAGE_LOCATION =
        0xc0ecbc5dbbd69c2c0ffb9144703c7f6fed3ab781d401bd6c143c004c6ffb3000;

    event MakerStatusUpdated(address indexed maker, bool allowed);
    event MaxOracleDeviationUpdated(uint16 oldBps, uint16 newBps);
    event OracleUpdated(address indexed oldOracle, address indexed newOracle);
    event DvPNonceCancelled(address indexed maker, uint256 indexed nonce);
    event DvPSettled(
        bytes32 indexed quoteId,
        address indexed maker,
        address indexed tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 nonce
    );

    error DvP_ZeroAddress();
    error DvP_NotAContract(address target);
    error DvP_UnauthorizedCaller(address caller);
    error DvP_InvalidDeviationBps(uint16 bps);
    error DvP_InvalidOracleBinding();
    error DvP_InvalidRecipient();
    error DvP_ZeroAmount();
    error DvP_InvalidQuoteEncoding();
    error DvP_InvalidQuoteBounds();
    error DvP_MakerNotWhitelisted(address maker);
    error DvP_QuoteExpired(uint256 deadline, uint256 currentTimestamp);
    error DvP_NonceAlreadyUsed(address maker, uint256 nonce);
    error DvP_TokenMismatch();
    error DvP_AmountOutOfRange(uint256 amountIn, uint256 minAmountIn, uint256 maxAmountIn);
    error DvP_InvalidSignature();
    error DvP_OutsideOracleCollar(uint256 usdcAmount, uint256 targetAmount);
    error DvP_SlippageExceeded(uint256 minOut, uint256 actualOut);

    function _s() private pure returns (Layout storage l) {
        assembly {
            l.slot := ATOMIC_DVP_ROUTE_STORAGE_LOCATION
        }
    }

    constructor(
        address initialAdmin,
        address usdc_,
        address targetAsset_,
        address oracle_,
        address authorizedCaller_,
        uint16 maxOracleDeviationBps_
    ) EIP712("ForestRoadAtomicDvP", "1") AccessControlDefaultAdminRules(2 days, initialAdmin) {
        if (
            usdc_ == address(0) || targetAsset_ == address(0) || oracle_ == address(0)
                || authorizedCaller_ == address(0)
        ) {
            revert DvP_ZeroAddress();
        }
        if (usdc_.code.length == 0) revert DvP_NotAContract(usdc_);
        if (targetAsset_.code.length == 0) revert DvP_NotAContract(targetAsset_);
        if (oracle_.code.length == 0) revert DvP_NotAContract(oracle_);
        if (authorizedCaller_.code.length == 0) revert DvP_NotAContract(authorizedCaller_);
        if (maxOracleDeviationBps_ == 0 || maxOracleDeviationBps_ > HARD_MAX_DEVIATION_BPS) {
            revert DvP_InvalidDeviationBps(maxOracleDeviationBps_);
        }
        if (IEquityCarryOracle(oracle_).usdc() != usdc_ || IEquityCarryOracle(oracle_).targetAsset() != targetAsset_) {
            revert DvP_InvalidOracleBinding();
        }

        usdc = usdc_;
        targetAsset = targetAsset_;
        authorizedCaller = authorizedCaller_;

        Layout storage s = _s();
        s.oracle = IEquityCarryOracle(oracle_);
        s.maxOracleDeviationBps = maxOracleDeviationBps_;
    }

    // ── View Getters ─────────────────────────────────────────────────────

    function oracle() external view returns (IEquityCarryOracle) {
        return _s().oracle;
    }

    function maxOracleDeviationBps() external view returns (uint16) {
        return _s().maxOracleDeviationBps;
    }

    function whitelistedMakers(address maker) external view returns (bool) {
        return _s().whitelistedMakers[maker];
    }

    function usedNonces(address maker, uint256 nonce) external view returns (bool) {
        return _s().usedNonces[maker][nonce];
    }

    function routeKind() external pure override returns (TargetRouteKind) {
        return TargetRouteKind.AtomicDvP;
    }

    // ── Governance ───────────────────────────────────────────────────────

    function setMakerWhitelisted(address maker, bool allowed) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (maker == address(0)) revert DvP_ZeroAddress();
        _s().whitelistedMakers[maker] = allowed;
        emit MakerStatusUpdated(maker, allowed);
    }

    function setMaxOracleDeviationBps(uint16 newBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newBps == 0 || newBps > HARD_MAX_DEVIATION_BPS) revert DvP_InvalidDeviationBps(newBps);
        Layout storage s = _s();
        uint16 oldBps = s.maxOracleDeviationBps;
        s.maxOracleDeviationBps = newBps;
        emit MaxOracleDeviationUpdated(oldBps, newBps);
    }

    /// @notice Rotates the oracle collar reference to match a rotated `EquityCarryVault` oracle (`CRV-ECV-01`).
    function setOracle(address newOracle) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newOracle == address(0)) revert DvP_ZeroAddress();
        if (newOracle.code.length == 0) revert DvP_NotAContract(newOracle);
        if (IEquityCarryOracle(newOracle).usdc() != usdc || IEquityCarryOracle(newOracle).targetAsset() != targetAsset)
        {
            revert DvP_InvalidOracleBinding();
        }
        Layout storage s = _s();
        address oldOracle = address(s.oracle);
        s.oracle = IEquityCarryOracle(newOracle);
        emit OracleUpdated(oldOracle, newOracle);
    }

    /// @notice Lets a maker cancel an unused quote nonce on-chain without revoking token allowances (`L-13`).
    function cancelNonce(uint256 nonce) external {
        Layout storage s = _s();
        if (s.usedNonces[msg.sender][nonce]) revert DvP_NonceAlreadyUsed(msg.sender, nonce);
        s.usedNonces[msg.sender][nonce] = true;
        emit DvPNonceCancelled(msg.sender, nonce);
    }

    // ── Quoting & Execution ──────────────────────────────────────────────

    function hashQuote(DvPQuote memory q) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    DVP_QUOTE_TYPEHASH,
                    q.maker,
                    q.tokenIn,
                    q.tokenOut,
                    q.minAmountIn,
                    q.maxAmountIn,
                    q.maxAmountOut,
                    q.nonce,
                    q.deadline,
                    q.quoteId
                )
            )
        );
    }

    function quoteBuy(uint256 usdcIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedTargetOut, bool available)
    {
        return _quote(usdc, targetAsset, usdcIn, routeData);
    }

    function executeBuy(uint256 usdcIn, uint256 minTargetOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualTargetOut)
    {
        return _execute(usdc, targetAsset, usdcIn, minTargetOut, recipient, routeData);
    }

    function quoteSell(uint256 targetIn, bytes calldata routeData)
        external
        view
        override
        returns (uint256 expectedUsdcOut, bool available)
    {
        return _quote(targetAsset, usdc, targetIn, routeData);
    }

    function executeSell(uint256 targetIn, uint256 minUsdcOut, address recipient, bytes calldata routeData)
        external
        override
        returns (uint256 actualUsdcOut)
    {
        return _execute(targetAsset, usdc, targetIn, minUsdcOut, recipient, routeData);
    }

    function _quote(address expectedIn, address expectedOut, uint256 amountIn, bytes calldata routeData)
        internal
        view
        returns (uint256 expectedOutAmount, bool available)
    {
        if (amountIn == 0 || routeData.length == 0) return (0, false);

        Layout storage s = _s();
        (DvPQuote memory q, bytes memory sig) = abi.decode(routeData, (DvPQuote, bytes));
        if (!s.whitelistedMakers[q.maker]) return (0, false);
        if (block.timestamp > q.deadline) return (0, false);
        if (s.usedNonces[q.maker][q.nonce]) return (0, false);
        if (q.tokenIn != expectedIn || q.tokenOut != expectedOut) return (0, false);
        if (q.minAmountIn == 0 || q.maxAmountIn < q.minAmountIn || q.maxAmountOut == 0) return (0, false);
        if (amountIn < q.minAmountIn || amountIn > q.maxAmountIn) return (0, false);

        uint256 fillOut =
            amountIn == q.maxAmountIn ? q.maxAmountOut : Math.mulDiv(q.maxAmountOut, amountIn, q.maxAmountIn);
        if (fillOut == 0) return (0, false);
        if (!SignatureChecker.isValidSignatureNow(q.maker, hashQuote(q), sig)) return (0, false);

        if (
            IERC20(expectedOut).balanceOf(q.maker) < fillOut
                || IERC20(expectedOut).allowance(q.maker, address(this)) < fillOut
        ) {
            return (0, false);
        }

        uint256 usdcAmt = expectedIn == usdc ? amountIn : fillOut;
        uint256 targetAmt = expectedIn == usdc ? fillOut : amountIn;
        (bool okCollar, bytes memory retCollar) = address(s.oracle).staticcall(
            abi.encodeCall(IEquityCarryOracle.isWithinTargetPriceCollar, (usdcAmt, targetAmt, s.maxOracleDeviationBps))
        );
        if (!okCollar || retCollar.length != 32 || !abi.decode(retCollar, (bool))) return (0, false);

        return (fillOut, true);
    }

    function _execute(
        address expectedIn,
        address expectedOut,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        bytes calldata routeData
    ) internal returns (uint256 actualOut) {
        if (msg.sender != authorizedCaller) revert DvP_UnauthorizedCaller(msg.sender);
        if (amountIn == 0) revert DvP_ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert DvP_InvalidRecipient();
        if (routeData.length == 0) revert DvP_InvalidQuoteEncoding();

        (DvPQuote memory q, uint256 fillOut) = _verifyAndConsumeQuote(expectedIn, expectedOut, amountIn, routeData);

        uint256 outBefore = IERC20(expectedOut).balanceOf(recipient);
        IERC20(expectedIn).safeTransferFrom(msg.sender, q.maker, amountIn);
        IERC20(expectedOut).safeTransferFrom(q.maker, recipient, fillOut);
        actualOut = IERC20(expectedOut).balanceOf(recipient) - outBefore;
        if (actualOut < minOut) revert DvP_SlippageExceeded(minOut, actualOut);

        emit DvPSettled(q.quoteId, q.maker, expectedIn, expectedOut, amountIn, actualOut, q.nonce);
    }

    function _verifyAndConsumeQuote(address expectedIn, address expectedOut, uint256 amountIn, bytes calldata routeData)
        internal
        returns (DvPQuote memory q, uint256 fillOut)
    {
        Layout storage s = _s();
        bytes memory sig;
        (q, sig) = abi.decode(routeData, (DvPQuote, bytes));

        if (!s.whitelistedMakers[q.maker]) revert DvP_MakerNotWhitelisted(q.maker);
        if (block.timestamp > q.deadline) revert DvP_QuoteExpired(q.deadline, block.timestamp);
        if (s.usedNonces[q.maker][q.nonce]) revert DvP_NonceAlreadyUsed(q.maker, q.nonce);
        if (q.tokenIn != expectedIn || q.tokenOut != expectedOut) revert DvP_TokenMismatch();
        if (q.minAmountIn == 0 || q.maxAmountIn < q.minAmountIn || q.maxAmountOut == 0) {
            revert DvP_InvalidQuoteBounds();
        }
        if (amountIn < q.minAmountIn || amountIn > q.maxAmountIn) {
            revert DvP_AmountOutOfRange(amountIn, q.minAmountIn, q.maxAmountIn);
        }

        fillOut = amountIn == q.maxAmountIn ? q.maxAmountOut : Math.mulDiv(q.maxAmountOut, amountIn, q.maxAmountIn);
        if (fillOut == 0) revert DvP_InvalidQuoteBounds();
        if (!SignatureChecker.isValidSignatureNow(q.maker, hashQuote(q), sig)) revert DvP_InvalidSignature();

        uint256 usdcAmt = expectedIn == usdc ? amountIn : fillOut;
        uint256 targetAmt = expectedIn == usdc ? fillOut : amountIn;
        if (!s.oracle.isWithinTargetPriceCollar(usdcAmt, targetAmt, s.maxOracleDeviationBps)) {
            revert DvP_OutsideOracleCollar(usdcAmt, targetAmt);
        }

        s.usedNonces[q.maker][q.nonce] = true;
    }
}
