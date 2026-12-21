// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IEquityCarryVaultEventsErrors} from "./interfaces/IEquityCarryVaultEventsErrors.sol";
import {IMorphoBlue, MorphoMarketParams} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVaultMath
/// @notice External linked library holding ERC-7201 namespaced storage and core accounting helpers
///         for `EquityCarryVault` (keeps vault runtime well below the EIP-170 24 KB ceiling).
library EquityCarryVaultMath {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant YEAR_SECONDS = 365 days;
    /// @dev Matched 1:1 par virtual offsets (`1e12` 18-dec share wei == `1` 6-dec USDC wei == `$1e-6`).
    uint256 internal constant VIRTUAL_SHARES = 1e12;
    uint256 internal constant VIRTUAL_ASSETS_USDC = 1;
    uint256 internal constant USDC_TO_WAD = 1e12;

    uint16 internal constant HARD_MAX_OPEN_LTV_BPS = 7_500; // 75.00% (>= 1100 bps below 86% Morpho LLTV)
    uint16 internal constant HARD_MAX_DELEVERAGE_LTV_BPS = 8_100; // 81.00%
    uint16 internal constant HARD_MAX_MGMT_FEE_BPS = 200; // 2.00% p.a.
    uint16 internal constant HARD_MAX_PERF_FEE_BPS = 2_000; // 20.00% above HWM
    uint16 internal constant HARD_MAX_SLIPPAGE_BPS = 200; // 2.00% max oracle collar
    uint64 internal constant MIN_EPOCH_DURATION = 30 days;
    uint64 internal constant MIN_NOTICE_PERIOD = 25 days; // > 21d RedemptionQueue cooldown + settlement margin
    uint64 internal constant ORACLE_ROTATION_DELAY = 2 days;

    enum DepositEpochStatus {
        Open,
        Settled
    }

    enum RedeemEpochStatus {
        Open,
        Unwinding,
        Claimable
    }

    struct DepositEpoch {
        uint256 totalAssetsUsdc;
        uint256 totalSharesMinted;
        uint256 remainingAssetsUsdc;
        uint256 remainingShares;
        uint64 settledAt;
        DepositEpochStatus status;
    }

    struct RedeemEpoch {
        uint64 epochEndsAt;
        uint64 noticeCutoffAt;
        uint256 totalShares;
        uint256 targetUsdcLocked;
        uint256 totalUsdcPayout;
        uint256 remainingShares;
        uint256 remainingUsdcPayout;
        uint64 finalizedAt;
        RedeemEpochStatus status;
    }

    struct QueuePosition {
        uint256 redeemEpochId;
        uint256 sharesQueued;
        bool active;
    }

    /// @dev LAYOUT-FROZEN: embedded directly at the tail of `Layout`; changing its width shifts later fields.
    ///      Tracks the single active asynchronous CoW Protocol order (`numParts == 1`) or `ComposableCoW` TWAP
    ///      (`numParts in [2..24]`) escrowed in `cowOrderEscrow`.
    struct CowOrder {
        bytes32 orderId;
        uint256 sellAmount;
        uint256 minBuyAmount;
        uint256 maxCreditedBuyAmount;
        uint32 validTo;
        uint16 numParts;
        bool active;
        bool isBuy;
        bool repayMorphoOnSettle;
    }

    /// @dev LAYOUT-FROZEN: embedded directly inside `Layout`; changing its width shifts later fields.
    ///      Canonical protocol bindings mirrored in storage for zero-ABI-overhead `DELEGATECALL` access
    ///      by `EquityCarryVaultLogic`. Only `oracle` is rotatable via the 2-day timelock (`CRV-ECV-01`).
    struct ModuleBindings {
        address usdc;
        address usdfr;
        address susdfr;
        address controller;
        address queue;
        address morpho;
        bytes32 morphoMarketId;
        address targetAsset;
        address oracle;
        address router;
    }

    /// @custom:storage-location erc7201:forestroad.storage.EquityCarryVault
    struct Layout {
        // ── Canonical Module Bindings (only `oracle` timelock-rotatable) ─
        ModuleBindings bindings;
        // ── Risk, Fee & Epoch Configuration ──────────────────────────────
        uint256 tvlCapUsdc;
        uint256 minDepositUsdc;
        uint256 minFirstDepositUsdc;
        uint16 targetLtvBps;
        uint16 maxOpenLtvBps;
        uint16 rebalanceTriggerLtvBps;
        uint16 emergencyDeleverageLtvBps;
        uint16 minBufferBps;
        uint16 maxSlippageBps;
        uint16 maxOpenBorrowRateBps;
        uint16 managementFeeBps;
        uint16 performanceFeeBps;
        uint16 distributorFeeShareBps;
        uint64 epochDuration;
        uint64 noticePeriod;
        bool depositsPaused;
        bool allowlistEnabled;
        address protocolFeeRecipient;
        address distributorFeeRecipient;
        // ── Fee & HWM State ──────────────────────────────────────────────
        uint64 lastFeeAccrualAt;
        uint256 highWaterMarkWad; // 18-dec USDC NAV per 1e18 share
        // ── Segregated Escrow & Queue Telemetry ──────────────────────────
        uint256 pendingDepositEscrowUsdc;
        uint256 claimableRedemptionEscrowUsdc;
        uint256 unclaimedDepositShares;
        uint256 pendingRedeemSharesTotal;
        uint256 totalQueuedSusdfrShares;
        uint256 pendingRedeemTargetUsdc;
        // ── Epoch State ──────────────────────────────────────────────────
        uint256 currentDepositEpoch;
        uint256 currentRedeemEpoch;
        mapping(uint256 => DepositEpoch) depositEpochs;
        mapping(uint256 => mapping(address => uint256)) pendingDepositByUser;
        mapping(uint256 => mapping(address => bool)) depositClaimedByUser;
        mapping(uint256 => RedeemEpoch) redeemEpochs;
        mapping(uint256 => mapping(address => uint256)) pendingRedeemByUser;
        mapping(uint256 => mapping(address => bool)) redeemClaimedByUser;
        // ── RedemptionQueue Positions Owned by This Vault ────────────────
        mapping(uint256 => QueuePosition) queuePositions;
        // ── Compliance & Distributor Tagging ─────────────────────────────
        mapping(address => bool) depositorAllowed;
        mapping(address => address) distributorOf;
        // ── Active RedemptionQueue Position Tracking (R3-H1 live NAV) ────
        uint256[] activeQueueRequestIds;
        mapping(uint256 => uint256) queueIndexPlusOne;
        // ── Governable Oracle Rotation Timelock (`CRV-ECV-01`) ───────────
        address pendingOracle;
        uint64 pendingOracleEta;
        // ── Donation-Resistant Tracked Non-USDC Positions (`CRV-ECV-02`) ─
        uint256 trackedMorphoCollateralShares;
        uint256 trackedIdleSusdfr;
        uint256 trackedIdleUsdfr;
        uint256 trackedTargetBalance;
        // ── UUPS Append-Only Tail Extension: Compliance Registry Binding ─
        address compliance;
        // ── UUPS Append-Only Tail Extension: Vault-Native CoW Escrow ─────
        address cowOrderEscrow;
        CowOrder cowOrder;
        /// @dev Non-sweepable quarantine for above-cap target surplus delivered from CoW order reconciliation
        ///      (`CRV-ECV-COW-11` / `CRV-ECV-COW-03`). Protected from `sweepUntrackedDonation` and adoptable
        ///      into `trackedTargetBalance` via governance `adoptTargetRebase`.
        uint256 reservedTargetSurplus;
        /// @dev Append-only tail slot (`F-02`): records a `pendingCleanup` escrow detached via paused
        ///      `setCowOrderEscrow(address(0))` so existing LPs can unwind/redeem while deposits stay
        ///      closed until `reconcileCowOrder(true)` completes recovery (through `reservedTargetSurplus`
        ///      and Morpho auto-repayment) or admin explicitly writes off the dead escrow at `totalSupply == 0`.
        address detachedPendingEscrow;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.EquityCarryVault")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant EQUITY_CARRY_VAULT_STORAGE_LOCATION =
        0xb07af83391b26b9c1bc5fa14fb7252d51d9ccbfb29d82ec09c54f76f261b4f00;

    function storageSlot() external pure returns (bytes32) {
        return EQUITY_CARRY_VAULT_STORAGE_LOCATION;
    }

    function vaultStorage() internal pure returns (Layout storage l) {
        assembly {
            l.slot := EQUITY_CARRY_VAULT_STORAGE_LOCATION
        }
    }

    /// @notice Computes active NAV per 1e18 share in 18-dec WAD (1e18 == $1.00 USDC/share).
    function navPerShareWad(uint256 activeNavUsdc, uint256 totalShares) public pure returns (uint256) {
        if (totalShares == 0) return WAD;
        return Math.mulDiv(activeNavUsdc + VIRTUAL_ASSETS_USDC, USDC_TO_WAD * WAD, totalShares + VIRTUAL_SHARES);
    }

    /// @notice Computes shares minted for `assetsUsdc` entering at `preDepositNavUsdc`.
    function previewDepositBatchShares(uint256 assetsUsdc, uint256 preDepositNavUsdc, uint256 totalShares)
        external
        pure
        returns (uint256)
    {
        if (assetsUsdc == 0) return 0;
        if (totalShares == 0) return assetsUsdc * USDC_TO_WAD;
        return Math.mulDiv(assetsUsdc, totalShares + VIRTUAL_SHARES, preDepositNavUsdc + VIRTUAL_ASSETS_USDC);
    }

    struct FeeCalcInput {
        uint256 activeNavUsdc;
        uint256 totalShares;
        uint64 lastAccrualAt;
        uint64 nowTs;
        uint256 highWaterMarkWad;
        uint16 mgmtFeeBps;
        uint16 perfFeeBps;
    }

    function computeFeeShares(FeeCalcInput memory p) external pure returns (uint256 feeShares, uint256 newHwmWad) {
        newHwmWad = p.highWaterMarkWad;
        if (p.totalShares == 0 || p.activeNavUsdc == 0) {
            return (0, newHwmWad);
        }

        uint256 mgmtFeeUsdc;
        if (p.mgmtFeeBps > 0 && p.nowTs > p.lastAccrualAt) {
            mgmtFeeUsdc = Math.mulDiv(
                p.activeNavUsdc, uint256(p.mgmtFeeBps) * uint256(p.nowTs - p.lastAccrualAt), BPS * YEAR_SECONDS
            );
        }

        uint256 navAfterMgmt = p.activeNavUsdc > mgmtFeeUsdc ? p.activeNavUsdc - mgmtFeeUsdc : 0;
        uint256 perfFeeUsdc;
        uint256 priceAfterMgmtWad;
        if (p.perfFeeBps > 0 && navAfterMgmt > 0) {
            priceAfterMgmtWad = navPerShareWad(navAfterMgmt, p.totalShares);
            if (priceAfterMgmtWad > p.highWaterMarkWad) {
                uint256 totalGainUsdc = Math.mulDiv(
                    priceAfterMgmtWad - p.highWaterMarkWad, p.totalShares + VIRTUAL_SHARES, WAD * USDC_TO_WAD
                );
                perfFeeUsdc = Math.mulDiv(totalGainUsdc, p.perfFeeBps, BPS);
                if (perfFeeUsdc == 0 && priceAfterMgmtWad > newHwmWad) {
                    newHwmWad = priceAfterMgmtWad;
                }
            }
        }

        uint256 totalFeeUsdc = mgmtFeeUsdc + perfFeeUsdc;
        if (totalFeeUsdc == 0 || totalFeeUsdc >= p.activeNavUsdc) {
            if (totalFeeUsdc >= p.activeNavUsdc && p.perfFeeBps > 0) {
                uint256 curPriceWad = navPerShareWad(p.activeNavUsdc, p.totalShares);
                if (curPriceWad > newHwmWad) newHwmWad = curPriceWad;
            }
            return (0, newHwmWad);
        }

        feeShares = Math.mulDiv(
            p.totalShares + VIRTUAL_SHARES, totalFeeUsdc, p.activeNavUsdc + VIRTUAL_ASSETS_USDC - totalFeeUsdc
        );
        if (perfFeeUsdc > 0) {
            uint256 postFeePriceWad =
                feeShares > 0 ? navPerShareWad(p.activeNavUsdc, p.totalShares + feeShares) : priceAfterMgmtWad;
            if (postFeePriceWad > newHwmWad) newHwmWad = postFeePriceWad;
        }
    }

    function computeTargetBorrowUsdc(
        uint256 collateralUsdc,
        uint256 existingDebtUsdc,
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps
    ) external pure returns (uint256 borrowUsdc) {
        uint16 effectiveBps = targetLtvBps <= maxOpenLtvBps ? targetLtvBps : maxOpenLtvBps;
        uint256 targetDebt = Math.mulDiv(collateralUsdc, effectiveBps, BPS);
        if (targetDebt <= existingDebtUsdc) return 0;
        return targetDebt - existingDebtUsdc;
    }

    event RiskParamsUpdated(
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps,
        uint16 rebalanceTriggerLtvBps,
        uint16 emergencyDeleverageLtvBps,
        uint16 minBufferBps,
        uint16 maxSlippageBps,
        uint16 maxOpenBorrowRateBps
    );
    event FeeParamsUpdated(
        uint16 managementFeeBps,
        uint16 performanceFeeBps,
        uint16 distributorFeeShareBps,
        address protocolFeeRecipient,
        address distributorFeeRecipient
    );
    event FeeRecipientsUpdated(address protocolFeeRecipient, address distributorFeeRecipient);

    error ECV_InvalidConfig();
    error ECV_ZeroAddress();
    error ECV_NotAContract(address target);
    error ECV_InvalidDecimals(address token, uint8 expected, uint8 actual);
    error ECV_InvalidProtocolBinding();
    error ECV_SanctionedAddress(address account);
    error ECV_NotAllowlisted(address account);
    error ECV_ZeroAmount();
    error ECV_DepositsPaused();
    error ECV_DepositBelowMinimum(uint256 amount, uint256 minimum);
    error ECV_TvlCapExceeded(uint256 projected, uint256 cap);
    error ECV_NothingPending();
    error ECV_EpochNotSettled(uint256 epochId);
    error ECV_AlreadyClaimed(uint256 epochId, address account);
    error ECV_RedeemEpochUnwinding();
    error ECV_RedeemNoticeCutoffPassed(uint64 cutoffAt, uint256 nowTs);
    error ECV_RedeemEpochNotClaimable(uint256 epochId);
    error ECV_InsolventNav();
    error ECV_NoPendingOracle();
    error ECV_OracleRotationTooEarly(uint64 eta, uint256 nowTs);
    error ECV_CowEmergencyCleanupPending();

    event DepositorAllowedUpdated(address indexed account, bool allowed, address indexed distributor);
    event TvlCapUpdated(uint256 oldCap, uint256 newCap);
    event DepositsPausedUpdated(bool paused);
    event AllowlistEnabledUpdated(bool enabled);
    event OracleProposed(address indexed currentOracle, address indexed newOracle, uint64 eta);
    event OracleUpdated(address indexed oldOracle, address indexed newOracle);
    event OracleProposalCancelled(address indexed cancelledOracle);
    event DepositClaimed(uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 shares);
    event RedeemRequested(uint256 indexed epochId, address indexed owner, uint256 shares);

    function initStorage(IEquityCarryVaultEventsErrors.InitParams calldata p) external {
        if (
            p.initialAdmin == address(0) || p.upgrader == address(0) || p.operator == address(0)
                || p.guardian == address(0) || p.complianceAdmin == address(0)
        ) {
            revert ECV_ZeroAddress();
        }
        ModuleBindings memory b = ModuleBindings({
            usdc: p.usdc,
            usdfr: p.usdfr,
            susdfr: p.susdfr,
            controller: p.controller,
            queue: p.queue,
            morpho: p.morpho,
            morphoMarketId: p.morphoMarketId,
            targetAsset: p.targetAsset,
            oracle: p.oracle,
            router: p.router
        });
        _validateInitBindings(b, p.compliance, p.protocolFeeRecipient, p.distributorFeeRecipient);
        validateRiskParams(
            p.targetLtvBps,
            p.maxOpenLtvBps,
            p.rebalanceTriggerLtvBps,
            p.emergencyDeleverageLtvBps,
            p.minBufferBps,
            p.maxSlippageBps,
            p.maxOpenBorrowRateBps
        );
        validateFeeParams(
            p.managementFeeBps,
            p.performanceFeeBps,
            p.distributorFeeShareBps,
            p.protocolFeeRecipient,
            p.distributorFeeRecipient
        );
        if (p.protocolFeeRecipient == address(this) || p.distributorFeeRecipient == address(this)) {
            revert ECV_InvalidConfig();
        }
        if (
            p.epochDuration < MIN_EPOCH_DURATION || p.noticePeriod < MIN_NOTICE_PERIOD
                || p.noticePeriod >= p.epochDuration || p.minDepositUsdc == 0 || p.minFirstDepositUsdc < p.minDepositUsdc
        ) {
            revert ECV_InvalidConfig();
        }
        _validateOracleBindings(b, b.oracle);

        Layout storage s = vaultStorage();
        s.bindings = b;
        s.compliance = p.compliance;
        s.tvlCapUsdc = p.tvlCapUsdc;
        s.minDepositUsdc = p.minDepositUsdc;
        s.minFirstDepositUsdc = p.minFirstDepositUsdc;
        s.targetLtvBps = p.targetLtvBps;
        s.maxOpenLtvBps = p.maxOpenLtvBps;
        s.rebalanceTriggerLtvBps = p.rebalanceTriggerLtvBps;
        s.emergencyDeleverageLtvBps = p.emergencyDeleverageLtvBps;
        s.minBufferBps = p.minBufferBps;
        s.maxSlippageBps = p.maxSlippageBps;
        s.maxOpenBorrowRateBps = p.maxOpenBorrowRateBps;
        s.managementFeeBps = p.managementFeeBps;
        s.performanceFeeBps = p.performanceFeeBps;
        s.distributorFeeShareBps = p.distributorFeeShareBps;
        s.protocolFeeRecipient = p.protocolFeeRecipient;
        s.distributorFeeRecipient = p.distributorFeeRecipient;
        s.epochDuration = p.epochDuration;
        s.noticePeriod = p.noticePeriod;
        s.allowlistEnabled = true;
        s.lastFeeAccrualAt = uint64(block.timestamp);
        s.highWaterMarkWad = WAD;

        s.currentDepositEpoch = 1;
        s.currentRedeemEpoch = 1;
        uint64 firstEnd = uint64(block.timestamp) + p.epochDuration;
        s.redeemEpochs[1] = RedeemEpoch({
            epochEndsAt: firstEnd,
            noticeCutoffAt: firstEnd - p.noticePeriod,
            totalShares: 0,
            targetUsdcLocked: 0,
            totalUsdcPayout: 0,
            remainingShares: 0,
            remainingUsdcPayout: 0,
            finalizedAt: 0,
            status: RedeemEpochStatus.Open
        });
    }

    function proposeOracle(address newOracle) external returns (uint64 eta) {
        Layout storage s = vaultStorage();
        _validateOracleBindings(s.bindings, newOracle);
        eta = uint64(block.timestamp) + ORACLE_ROTATION_DELAY;
        s.pendingOracle = newOracle;
        s.pendingOracleEta = eta;
        emit OracleProposed(s.bindings.oracle, newOracle, eta);
    }

    function executeOracle() external returns (address oldOracle, address newOracle) {
        Layout storage s = vaultStorage();
        newOracle = s.pendingOracle;
        if (newOracle == address(0)) revert ECV_NoPendingOracle();
        if (block.timestamp < s.pendingOracleEta) {
            revert ECV_OracleRotationTooEarly(s.pendingOracleEta, block.timestamp);
        }
        _validateOracleBindings(s.bindings, newOracle);
        oldOracle = s.bindings.oracle;
        s.bindings.oracle = newOracle;
        s.pendingOracle = address(0);
        s.pendingOracleEta = 0;
        emit OracleUpdated(oldOracle, newOracle);
    }

    function cancelOracleProposal() external {
        Layout storage s = vaultStorage();
        address pending = s.pendingOracle;
        if (pending == address(0)) revert ECV_NoPendingOracle();
        s.pendingOracle = address(0);
        s.pendingOracleEta = 0;
        emit OracleProposalCancelled(pending);
    }

    function _validateInitBindings(
        ModuleBindings memory b,
        address complianceAddr,
        address protoFeeRec,
        address distFeeRec
    ) internal view {
        if (
            b.usdc == address(0) || b.usdfr == address(0) || b.susdfr == address(0) || b.controller == address(0)
                || b.queue == address(0) || complianceAddr == address(0) || b.morpho == address(0)
                || b.targetAsset == address(0) || b.oracle == address(0) || b.router == address(0)
                || protoFeeRec == address(0)
        ) {
            revert ECV_ZeroAddress();
        }
        _requireContract(b.usdc);
        _requireContract(b.usdfr);
        _requireContract(b.susdfr);
        _requireContract(b.controller);
        _requireContract(b.queue);
        _requireContract(complianceAddr);
        _requireContract(b.morpho);
        _requireContract(b.targetAsset);
        _requireContract(b.oracle);
        _requireContract(b.router);

        uint8 usdcDec = IERC20Metadata(b.usdc).decimals();
        if (usdcDec != 6) revert ECV_InvalidDecimals(b.usdc, 6, usdcDec);
        uint8 usdfrDec = IERC20Metadata(b.usdfr).decimals();
        if (usdfrDec != 18) revert ECV_InvalidDecimals(b.usdfr, 18, usdfrDec);
        uint8 susdfrDec = IERC20Metadata(b.susdfr).decimals();
        if (susdfrDec != 24) revert ECV_InvalidDecimals(b.susdfr, 24, susdfrDec);

        (address ctrlUsdfr, address ctrlCompliance, address ctrlReserve) = IMintRedeemController(b.controller).modules();
        if (
            ctrlUsdfr != b.usdfr || ctrlCompliance != complianceAddr || ctrlReserve == address(0)
                || IsUSDfr(b.susdfr).asset() != b.usdfr || IsUSDfr(b.susdfr).redemptionQueue() != b.queue
        ) {
            revert ECV_InvalidProtocolBinding();
        }
        MorphoMarketParams memory mp = IMorphoBlue(b.morpho).idToMarketParams(b.morphoMarketId);
        if (mp.loanToken != b.usdc || mp.collateralToken != b.susdfr || mp.lltv == 0) {
            revert ECV_InvalidProtocolBinding();
        }
        if (
            address(BestExecutionRouter(b.router).usdc()) != b.usdc
                || address(BestExecutionRouter(b.router).susdfr()) != b.susdfr
                || address(BestExecutionRouter(b.router).targetAsset()) != b.targetAsset
        ) {
            revert ECV_InvalidProtocolBinding();
        }
        _requireUnsanctionedFeeRecipients(IComplianceRegistry(complianceAddr), protoFeeRec, distFeeRec);
    }

    function _requireUnsanctionedFeeRecipients(IComplianceRegistry reg, address proto, address dist) internal view {
        if (reg.isJurisdictionBlocked(proto)) revert ECV_SanctionedAddress(proto);
        if (dist != address(0) && reg.isJurisdictionBlocked(dist)) revert ECV_SanctionedAddress(dist);
    }

    function checkShareUpdate(address from, address to) external view {
        Layout storage s = vaultStorage();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (from != address(0) && from != address(this)) {
            if (reg.isJurisdictionBlocked(from)) revert ECV_SanctionedAddress(from);
        }
        if (to != address(0) && to != address(this)) {
            if (reg.isJurisdictionBlocked(to)) revert ECV_SanctionedAddress(to);
            // Fee-recipient allowlist exemption applies strictly to protocol fee mints (`from == address(0)`),
            // never to arbitrary peer-to-peer share transfers (`L-7`).
            bool isFeeMint = from == address(0) && (to == s.protocolFeeRecipient || to == s.distributorFeeRecipient);
            if (s.allowlistEnabled && !s.depositorAllowed[to] && !isFeeMint) {
                revert ECV_NotAllowlisted(to);
            }
        }
    }

    function _requireContract(address target) internal view {
        if (target.code.length == 0) revert ECV_NotAContract(target);
    }

    function _validateOracleBindings(ModuleBindings memory b, address candidate) internal view {
        if (candidate == address(0)) revert ECV_ZeroAddress();
        if (candidate.code.length == 0) revert ECV_NotAContract(candidate);
        IEquityCarryOracle o = IEquityCarryOracle(candidate);
        address morphoExitOracle = IMorphoBlue(b.morpho).idToMarketParams(b.morphoMarketId).oracle;
        if (
            o.usdc() != b.usdc || o.usdfr() != b.usdfr || o.susdfr() != b.susdfr || o.morpho() != b.morpho
                || o.morphoMarketId() != b.morphoMarketId || o.targetAsset() != b.targetAsset
                || o.susdfrExitOracle() != morphoExitOracle
        ) {
            revert ECV_InvalidProtocolBinding();
        }
    }

    function validateRiskParams(
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps,
        uint16 rebalanceTriggerLtvBps,
        uint16 emergencyDeleverageLtvBps,
        uint16 minBufferBps,
        uint16 maxSlippageBps,
        uint16 maxOpenBorrowRateBps
    ) public pure {
        if (
            maxOpenLtvBps == 0 || maxOpenLtvBps > HARD_MAX_OPEN_LTV_BPS || targetLtvBps >= maxOpenLtvBps
                || rebalanceTriggerLtvBps <= maxOpenLtvBps || emergencyDeleverageLtvBps < rebalanceTriggerLtvBps
                || emergencyDeleverageLtvBps > HARD_MAX_DELEVERAGE_LTV_BPS || minBufferBps >= BPS / 2 || maxSlippageBps == 0
                || maxSlippageBps > HARD_MAX_SLIPPAGE_BPS || maxOpenBorrowRateBps == 0
        ) {
            revert ECV_InvalidConfig();
        }
    }

    function applyRiskParams(
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps,
        uint16 rebalanceTriggerLtvBps,
        uint16 emergencyDeleverageLtvBps,
        uint16 minBufferBps,
        uint16 maxSlippageBps,
        uint16 maxOpenBorrowRateBps
    ) external {
        validateRiskParams(
            targetLtvBps,
            maxOpenLtvBps,
            rebalanceTriggerLtvBps,
            emergencyDeleverageLtvBps,
            minBufferBps,
            maxSlippageBps,
            maxOpenBorrowRateBps
        );
        Layout storage s = vaultStorage();
        s.targetLtvBps = targetLtvBps;
        s.maxOpenLtvBps = maxOpenLtvBps;
        s.rebalanceTriggerLtvBps = rebalanceTriggerLtvBps;
        s.emergencyDeleverageLtvBps = emergencyDeleverageLtvBps;
        s.minBufferBps = minBufferBps;
        s.maxSlippageBps = maxSlippageBps;
        s.maxOpenBorrowRateBps = maxOpenBorrowRateBps;
        emit RiskParamsUpdated(
            targetLtvBps,
            maxOpenLtvBps,
            rebalanceTriggerLtvBps,
            emergencyDeleverageLtvBps,
            minBufferBps,
            maxSlippageBps,
            maxOpenBorrowRateBps
        );
    }

    function validateFeeParams(
        uint16 managementFeeBps,
        uint16 performanceFeeBps,
        uint16 distributorFeeShareBps,
        address protocolFeeRecipient,
        address distributorFeeRecipient
    ) public pure {
        if (
            managementFeeBps > HARD_MAX_MGMT_FEE_BPS || performanceFeeBps > HARD_MAX_PERF_FEE_BPS
                || distributorFeeShareBps > BPS || protocolFeeRecipient == address(0)
                || (distributorFeeShareBps > 0 && distributorFeeRecipient == address(0))
        ) {
            revert ECV_InvalidConfig();
        }
    }

    function applyFeeParams(
        uint16 managementFeeBps,
        uint16 performanceFeeBps,
        uint16 distributorFeeShareBps,
        address protocolFeeRecipient,
        address distributorFeeRecipient,
        uint256 activeNavUsdc,
        uint256 totalSupply_
    ) external {
        validateFeeParams(
            managementFeeBps, performanceFeeBps, distributorFeeShareBps, protocolFeeRecipient, distributorFeeRecipient
        );
        if (protocolFeeRecipient == address(this) || distributorFeeRecipient == address(this)) {
            revert ECV_InvalidConfig();
        }
        Layout storage s = vaultStorage();
        _requireUnsanctionedFeeRecipients(
            IComplianceRegistry(s.compliance), protocolFeeRecipient, distributorFeeRecipient
        );
        if (s.performanceFeeBps == 0 && performanceFeeBps > 0 && totalSupply_ > 0) {
            uint256 curWad = navPerShareWad(activeNavUsdc, totalSupply_);
            if (curWad > s.highWaterMarkWad) s.highWaterMarkWad = curWad;
        }
        s.managementFeeBps = managementFeeBps;
        s.performanceFeeBps = performanceFeeBps;
        s.distributorFeeShareBps = distributorFeeShareBps;
        s.protocolFeeRecipient = protocolFeeRecipient;
        s.distributorFeeRecipient = distributorFeeRecipient;
        emit FeeParamsUpdated(
            managementFeeBps, performanceFeeBps, distributorFeeShareBps, protocolFeeRecipient, distributorFeeRecipient
        );
    }

    function setTvlCap(uint256 newCapUsdc) external {
        Layout storage s = vaultStorage();
        uint256 oldCap = s.tvlCapUsdc;
        s.tvlCapUsdc = newCapUsdc;
        emit TvlCapUpdated(oldCap, newCapUsdc);
    }

    function setDepositsPaused(bool paused_) external {
        Layout storage s = vaultStorage();
        if (!paused_ && s.detachedPendingEscrow != address(0)) {
            revert ECV_CowEmergencyCleanupPending();
        }
        s.depositsPaused = paused_;
        emit DepositsPausedUpdated(paused_);
    }

    function setAllowlistEnabled(bool enabled) external {
        vaultStorage().allowlistEnabled = enabled;
        emit AllowlistEnabledUpdated(enabled);
    }

    function applyFeeRecipients(address protocolFeeRecipient, address distributorFeeRecipient) external {
        Layout storage s = vaultStorage();
        if (
            protocolFeeRecipient == address(0) || protocolFeeRecipient == address(this)
                || distributorFeeRecipient == address(this)
                || (s.distributorFeeShareBps > 0 && distributorFeeRecipient == address(0))
        ) {
            revert ECV_InvalidConfig();
        }
        _requireUnsanctionedFeeRecipients(
            IComplianceRegistry(s.compliance), protocolFeeRecipient, distributorFeeRecipient
        );
        s.protocolFeeRecipient = protocolFeeRecipient;
        s.distributorFeeRecipient = distributorFeeRecipient;
        emit FeeRecipientsUpdated(protocolFeeRecipient, distributorFeeRecipient);
    }

    function claimableDepositShares(uint256 epochId, address owner) public view returns (uint256) {
        Layout storage s = vaultStorage();
        DepositEpoch storage ep = s.depositEpochs[epochId];
        if (ep.status != DepositEpochStatus.Settled || s.depositClaimedByUser[epochId][owner]) {
            return 0;
        }
        uint256 userAssets = s.pendingDepositByUser[epochId][owner];
        if (userAssets == 0 || ep.totalAssetsUsdc == 0) return 0;
        if (userAssets == ep.remainingAssetsUsdc) return ep.remainingShares;
        uint256 q = Math.mulDiv(userAssets, ep.totalSharesMinted, ep.totalAssetsUsdc);
        return q > ep.remainingShares ? ep.remainingShares : q;
    }

    function claimableRedeemUsdc(uint256 epochId, address owner) public view returns (uint256) {
        Layout storage s = vaultStorage();
        RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != RedeemEpochStatus.Claimable || s.redeemClaimedByUser[epochId][owner]) {
            return 0;
        }
        uint256 userShares = s.pendingRedeemByUser[epochId][owner];
        if (userShares == 0 || ep.totalShares == 0) return 0;
        if (userShares == ep.remainingShares) return ep.remainingUsdcPayout;
        uint256 q = Math.mulDiv(userShares, ep.totalUsdcPayout, ep.totalShares);
        return q > ep.remainingUsdcPayout ? ep.remainingUsdcPayout : q;
    }

    function claimableRedeemShares(uint256 epochId, address owner) public view returns (uint256) {
        Layout storage s = vaultStorage();
        RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != RedeemEpochStatus.Claimable || s.redeemClaimedByUser[epochId][owner]) {
            return 0;
        }
        return s.pendingRedeemByUser[epochId][owner];
    }

    function recordDepositRequest(uint256 assetsUsdc, address receiver, uint256 totalSupply_, uint256 activeNavUsdc)
        external
        returns (uint256 epochId)
    {
        Layout storage s = vaultStorage();
        if (s.depositsPaused) revert ECV_DepositsPaused();
        epochId = s.currentDepositEpoch;
        uint256 minReq = (totalSupply_ == 0 && s.depositEpochs[epochId].totalAssetsUsdc == 0)
            ? s.minFirstDepositUsdc
            : s.minDepositUsdc;
        if (assetsUsdc < minReq) revert ECV_DepositBelowMinimum(assetsUsdc, minReq);

        uint256 projectedTvl = activeNavUsdc + s.pendingDepositEscrowUsdc + assetsUsdc;
        if (projectedTvl > s.tvlCapUsdc) revert ECV_TvlCapExceeded(projectedTvl, s.tvlCapUsdc);

        s.pendingDepositEscrowUsdc += assetsUsdc;
        s.depositEpochs[epochId].totalAssetsUsdc += assetsUsdc;
        s.pendingDepositByUser[epochId][receiver] += assetsUsdc;
    }

    function recordCancelDeposit(address owner) external returns (uint256 epochId, uint256 refundedUsdc) {
        Layout storage s = vaultStorage();
        epochId = s.currentDepositEpoch;
        refundedUsdc = s.pendingDepositByUser[epochId][owner];
        if (refundedUsdc == 0) revert ECV_NothingPending();

        s.pendingDepositByUser[epochId][owner] = 0;
        s.depositEpochs[epochId].totalAssetsUsdc -= refundedUsdc;
        s.pendingDepositEscrowUsdc -= refundedUsdc;
    }

    function recordClaimDeposit(uint256 epochId, address owner, address receiver) external returns (uint256 shares) {
        if (receiver == address(0) || receiver == address(this)) revert ECV_ZeroAddress();
        Layout storage s = vaultStorage();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (reg.isJurisdictionBlocked(owner)) revert ECV_SanctionedAddress(owner);
        if (reg.isJurisdictionBlocked(receiver)) revert ECV_SanctionedAddress(receiver);
        if (s.allowlistEnabled && !s.depositorAllowed[receiver]) revert ECV_NotAllowlisted(receiver);

        DepositEpoch storage ep = s.depositEpochs[epochId];
        if (ep.status != DepositEpochStatus.Settled) revert ECV_EpochNotSettled(epochId);
        if (s.depositClaimedByUser[epochId][owner]) revert ECV_AlreadyClaimed(epochId, owner);

        shares = claimableDepositShares(epochId, owner);
        if (shares == 0) revert ECV_NothingPending();

        s.depositClaimedByUser[epochId][owner] = true;
        ep.remainingAssetsUsdc -= s.pendingDepositByUser[epochId][owner];
        ep.remainingShares -= shares;
        s.unclaimedDepositShares -= shares;
        emit DepositClaimed(epochId, owner, receiver, shares);
    }

    function recordRequestRedeemUnclaimed(uint256 depositEpochId, address owner)
        external
        returns (uint256 redeemEpochId, uint256 shares)
    {
        Layout storage s = vaultStorage();
        if (IComplianceRegistry(s.compliance).isJurisdictionBlocked(owner)) revert ECV_SanctionedAddress(owner);
        DepositEpoch storage dep = s.depositEpochs[depositEpochId];
        if (dep.status != DepositEpochStatus.Settled) {
            revert ECV_EpochNotSettled(depositEpochId);
        }
        if (s.depositClaimedByUser[depositEpochId][owner]) revert ECV_AlreadyClaimed(depositEpochId, owner);

        shares = claimableDepositShares(depositEpochId, owner);
        if (shares == 0) revert ECV_NothingPending();

        redeemEpochId = s.currentRedeemEpoch;
        RedeemEpoch storage rep = s.redeemEpochs[redeemEpochId];
        if (rep.status != RedeemEpochStatus.Open) revert ECV_RedeemEpochUnwinding();
        if (block.timestamp > rep.noticeCutoffAt) {
            revert ECV_RedeemNoticeCutoffPassed(rep.noticeCutoffAt, block.timestamp);
        }

        s.depositClaimedByUser[depositEpochId][owner] = true;
        dep.remainingAssetsUsdc -= s.pendingDepositByUser[depositEpochId][owner];
        dep.remainingShares -= shares;
        s.unclaimedDepositShares -= shares;
        rep.totalShares += shares;
        s.pendingRedeemSharesTotal += shares;
        s.pendingRedeemByUser[redeemEpochId][owner] += shares;
        emit DepositClaimed(depositEpochId, owner, address(this), shares);
        emit RedeemRequested(redeemEpochId, owner, shares);
    }

    function recordRequestRedeem(address owner, uint256 shares) external returns (uint256 epochId) {
        Layout storage s = vaultStorage();
        if (IComplianceRegistry(s.compliance).isJurisdictionBlocked(owner)) revert ECV_SanctionedAddress(owner);
        if (shares == 0) revert ECV_ZeroAmount();

        epochId = s.currentRedeemEpoch;
        RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != RedeemEpochStatus.Open) revert ECV_RedeemEpochUnwinding();
        if (block.timestamp > ep.noticeCutoffAt) {
            revert ECV_RedeemNoticeCutoffPassed(ep.noticeCutoffAt, block.timestamp);
        }

        ep.totalShares += shares;
        s.pendingRedeemSharesTotal += shares;
        s.pendingRedeemByUser[epochId][owner] += shares;
        emit RedeemRequested(epochId, owner, shares);
    }

    function recordClaimRedeem(uint256 epochId, address owner) external returns (uint256 usdcPaid) {
        Layout storage s = vaultStorage();
        RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != RedeemEpochStatus.Claimable) {
            revert ECV_RedeemEpochNotClaimable(epochId);
        }
        if (s.redeemClaimedByUser[epochId][owner]) revert ECV_AlreadyClaimed(epochId, owner);

        uint256 userShares = s.pendingRedeemByUser[epochId][owner];
        if (userShares == 0) revert ECV_NothingPending();

        usdcPaid = claimableRedeemUsdc(epochId, owner);
        s.redeemClaimedByUser[epochId][owner] = true;
        ep.remainingShares -= userShares;
        ep.remainingUsdcPayout -= usdcPaid;
        s.claimableRedemptionEscrowUsdc -= usdcPaid;
    }

    function settleDepositEpochAccounting(uint256 preNav, uint256 totalSupply_)
        external
        returns (uint256 epochId, uint256 batchUsdc, uint256 sharesMinted)
    {
        Layout storage s = vaultStorage();
        epochId = s.currentDepositEpoch;
        DepositEpoch storage ep = s.depositEpochs[epochId];
        batchUsdc = ep.totalAssetsUsdc;
        if (batchUsdc == 0) revert ECV_NothingPending();
        // Enforce `minFirstDepositUsdc` at settlement time so cancel-after-second-deposit cannot bypass (`CRV-ECV-06`).
        if (totalSupply_ == 0 && batchUsdc < s.minFirstDepositUsdc) {
            revert ECV_DepositBelowMinimum(batchUsdc, s.minFirstDepositUsdc);
        }
        if (totalSupply_ > 0 && preNav == 0) revert ECV_InsolventNav();

        sharesMinted = totalSupply_ == 0
            ? batchUsdc * USDC_TO_WAD
            : Math.mulDiv(batchUsdc, totalSupply_ + VIRTUAL_SHARES, preNav + VIRTUAL_ASSETS_USDC);
        if (sharesMinted == 0) revert ECV_ZeroAmount();

        // Prevent immediate HWM performance fee if any unsweepable pre-entry dust remained on zero-supply re-entry (`CRV-ECV-08`).
        if (totalSupply_ == 0 && preNav > 0) {
            uint256 entryWad = navPerShareWad(preNav + batchUsdc, sharesMinted);
            if (entryWad > s.highWaterMarkWad) s.highWaterMarkWad = entryWad;
        }

        s.pendingDepositEscrowUsdc -= batchUsdc;
        ep.totalSharesMinted = sharesMinted;
        ep.remainingAssetsUsdc = batchUsdc;
        ep.remainingShares = sharesMinted;
        ep.settledAt = uint64(block.timestamp);
        ep.status = DepositEpochStatus.Settled;
        s.currentDepositEpoch = epochId + 1;
        s.unclaimedDepositShares += sharesMinted;
    }

    function setDepositorsAllowed(address[] calldata accounts, bool allowed, address distributor) external {
        Layout storage s = vaultStorage();
        for (uint256 i = 0; i < accounts.length; ++i) {
            address acct = accounts[i];
            if (acct == address(0)) revert ECV_ZeroAddress();
            s.depositorAllowed[acct] = allowed;
            if (allowed && distributor != address(0)) {
                s.distributorOf[acct] = distributor;
            }
            emit DepositorAllowedUpdated(acct, allowed, distributor);
        }
    }

    function openNextRedeemEpoch(uint64 previousEndAt) external {
        Layout storage s = vaultStorage();
        uint256 nextId = s.currentRedeemEpoch + 1;
        s.currentRedeemEpoch = nextId;
        uint64 baseStart = uint64(block.timestamp) > previousEndAt ? uint64(block.timestamp) : previousEndAt;
        uint64 nextEnd = baseStart + s.epochDuration;
        s.redeemEpochs[nextId] = RedeemEpoch({
            epochEndsAt: nextEnd,
            noticeCutoffAt: nextEnd - s.noticePeriod,
            totalShares: 0,
            targetUsdcLocked: 0,
            totalUsdcPayout: 0,
            remainingShares: 0,
            remainingUsdcPayout: 0,
            finalizedAt: 0,
            status: RedeemEpochStatus.Open
        });
    }

    function computeMaxWithdrawableCollateral(
        uint256 totalCollateralShares,
        uint256 collateralUsdc,
        uint256 debtUsdc,
        uint16 maxPostWithdrawLtvBps
    ) external pure returns (uint256 withdrawableShares) {
        if (totalCollateralShares == 0) return 0;
        if (debtUsdc == 0) return totalCollateralShares;
        if (collateralUsdc == 0 || maxPostWithdrawLtvBps == 0) return 0;

        uint256 requiredCollateralUsdc = Math.mulDiv(debtUsdc, BPS, maxPostWithdrawLtvBps, Math.Rounding.Ceil);
        if (collateralUsdc <= requiredCollateralUsdc) return 0;

        uint256 excessUsdc = collateralUsdc - requiredCollateralUsdc;
        withdrawableShares = Math.mulDiv(totalCollateralShares, excessUsdc, collateralUsdc, Math.Rounding.Floor);
        if (withdrawableShares > totalCollateralShares) withdrawableShares = totalCollateralShares;
    }
}
