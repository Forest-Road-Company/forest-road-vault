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
    uint256 internal constant MAX_BUCKET_PARTICIPANTS = 64;
    uint8 internal constant FLAG_KYC_DEPOSITOR = 1;
    uint8 internal constant FLAG_DEX_DEPOSITOR = 2;
    uint8 internal constant FLAG_KYC_REDEEMER = 4;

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

    /// @dev Per-deposit-epoch segregated KYC vs. DEX-only bucket telemetry.
    ///      `twoBucketSettled == false` on legacy epochs preserves exact legacy `claimableDepositShares` math.
    struct DepositBucketEpoch {
        uint256 kycAssetsUsdc;
        uint256 dexAssetsUsdc;
        uint256 kycSharesMinted;
        uint256 dexSharesMinted;
        uint256 kycRemainingAssetsUsdc;
        uint256 dexRemainingAssetsUsdc;
        uint256 kycRemainingShares;
        uint256 dexRemainingShares;
        bool twoBucketSettled;
        bool legacyUnbucketed;
    }

    /// @dev Per-redeem-epoch segregated KYC vs. DEX-only unwind & payout telemetry.
    ///      `twoBucketFinalized == false` on legacy epochs preserves exact legacy `claimableRedeemUsdc` math.
    struct RedeemBucketEpoch {
        uint256 kycShares;
        uint256 dexShares;
        uint256 kycRemainingShares;
        uint256 dexRemainingShares;
        uint256 kycUsdcPayout;
        uint256 dexUsdcPayout;
        uint256 kycRemainingUsdcPayout;
        uint256 dexRemainingUsdcPayout;
        uint256 claimedUsdfrTotal;
        uint256 primaryUsdfrRedeemed;
        uint256 primaryUsdcReceived;
        uint256 dexUsdfrSold;
        uint256 dexUsdcReceived;
        bool twoBucketFinalized;
        bool legacyUnbucketed;
        uint256 kycUsdfrConsumed;
        uint256 dexUsdfrConsumed;
        int256 kycConvPnlUsdc;
        int256 dexConvPnlUsdc;
        uint256 maxEpochUsdfrCap;
        /// @dev Direct `sUSDfr -> USDC` DEX exit cap consumption tracked separately from `claimedUsdfrTotal`
        ///      so direct sUSDfr exits never inflate KYC primary `USDfr` redemption quota (`CRV-ECV-O3-FC1-01`).
        uint256 susdfrDexCapUsed;
        /// @dev Dedicated mid-unwind revoked-KYC accounting pool isolating already-realized Non-KYC DEX PnL
        ///      from late-revoked KYC redeemers (`CRV-ECV-O3-FC1-07`).
        uint256 revokedShares;
        uint256 revokedRemainingShares;
        uint256 revokedUsdcPayout;
        uint256 revokedRemainingUsdcPayout;
        uint256 revokedUsdfrConsumed;
        int256 revokedConvPnlUsdc;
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
        // ── UUPS Append-Only Tail Extension: Two-Bucket KYC / Non-KYC Secondary Routing ──
        /// @dev Secondary DEX route (`DexUSDfrStakeSUSDfrRoute`) supporting `USDC -> USDfr -> sUSDfr` and
        ///      `USDfr -> USDC` without calling `MintRedeemController`. Non-zero activates two-bucket routing.
        address secondaryUsdfrRoute;
        mapping(uint256 => DepositBucketEpoch) depositBucketEpochs;
        mapping(uint256 => mapping(address => uint256)) pendingKycDepositByUser;
        mapping(uint256 => mapping(address => uint256)) pendingDexDepositByUser;
        mapping(uint256 => RedeemBucketEpoch) redeemBucketEpochs;
        mapping(uint256 => mapping(address => uint256)) pendingKycRedeemByUser;
        mapping(uint256 => mapping(address => uint256)) pendingDexRedeemByUser;
        /// @dev Tracks strictly `USDfr` claimed from `RedemptionQueue` positions belonging to the active
        ///      `currentRedeemEpoch` unwind so prior-epoch queue tails cannot contaminate current-epoch
        ///      KYC caps or conversion PnL (`C-1`, `H-2`).
        uint256 currentUnwindUsdfrPool;
        /// @dev Bounded enumerable participant sets (`<= MAX_BUCKET_PARTICIPANTS`) enabling automatic
        ///      on-chain revocation sweeps before primary mint/redeem (`CRV-ECV-O3-01`) and atomic
        ///      Non-KYC deposit rollover (`CRV-ECV-O3-08`).
        mapping(uint256 => address[]) pendingKycDepositors;
        mapping(uint256 => address[]) pendingDexDepositors;
        mapping(uint256 => address[]) pendingKycRedeemers;
        mapping(uint256 => mapping(address => uint8)) epochListFlags;
        /// @dev O(1) swap-and-pop index maps (`idx + 1`) so cancelled/reclassified deposit participants never leave
        ///      tombstones in `pendingKycDepositors` / `pendingDexDepositors` (`CRV-ECV-O3-FC1-02`).
        mapping(uint256 => mapping(address => uint256)) kycDepositorIdxPlusOne;
        mapping(uint256 => mapping(address => uint256)) dexDepositorIdxPlusOne;
        /// @dev Post-upgrade verified KYC amounts tracked separately from inherited pre-upgrade balances so
        ///      pre-activation windows (`secondaryUsdfrRoute == 0`) cannot certify inherited escrow (`CRV-ECV-O3-FC1-06`).
        mapping(uint256 => mapping(address => uint256)) preActVerifiedDepositByUser;
        mapping(uint256 => mapping(address => uint256)) preActVerifiedRedeemByUser;
        /// @dev Shares moved out of `pendingKycRedeemByUser` during `Unwinding` into the isolated `revoked` pool
        ///      (`CRV-ECV-O3-FC1-07`).
        mapping(uint256 => mapping(address => uint256)) pendingRevokedRedeemByUser;
        /// @dev Per-epoch pre-activation claimed `USDfr` provenance (`secondaryUsdfrRoute == 0`) so queue tails
        ///      from revoked/inherited epochs can never burn via regulated primary (`CRV-ECV-O3-FC2-01`).
        mapping(uint256 => uint256) preActUsdfrByEpoch;
        /// @dev Bounded per-epoch list & per-user quota/PnL/payout ledgers for mid-unwind revoked KYC redeemers
        ///      (`<= MAX_BUCKET_PARTICIPANTS`) isolating arbitrary multi-wave revocations (`CRV-ECV-O3-FC2-03`).
        mapping(uint256 => address[]) revokedRedeemers;
        mapping(uint256 => mapping(address => uint256)) revokedUsdfrConsumedByUser;
        mapping(uint256 => mapping(address => int256)) revokedConvPnlByUser;
        mapping(uint256 => mapping(address => uint256)) revokedUsdcPayoutByUser;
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
    error ECV_ReclassifyNotApplicable();
    error ECV_PendingDexBucketActive();
    error ECV_EpochParticipantCapReached();

    event DepositBucketReclassified(uint256 indexed epochId, address indexed account, uint256 assetsUsdc);
    event RedeemBucketReclassified(uint256 indexed epochId, address indexed account, uint256 shares);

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

    function execAdminOp(uint8 op, uint256 arg) external {
        Layout storage s = vaultStorage();
        if (op == 0) {
            address newOracle = s.pendingOracle;
            if (newOracle == address(0)) revert ECV_NoPendingOracle();
            if (block.timestamp < s.pendingOracleEta) {
                revert ECV_OracleRotationTooEarly(s.pendingOracleEta, block.timestamp);
            }
            _validateOracleBindings(s.bindings, newOracle);
            address oldOracle = s.bindings.oracle;
            s.bindings.oracle = newOracle;
            s.pendingOracle = address(0);
            s.pendingOracleEta = 0;
            emit OracleUpdated(oldOracle, newOracle);
        } else if (op == 1) {
            address pending = s.pendingOracle;
            if (pending == address(0)) revert ECV_NoPendingOracle();
            s.pendingOracle = address(0);
            s.pendingOracleEta = 0;
            emit OracleProposalCancelled(pending);
        } else if (op == 2) {
            uint256 oldCap = s.tvlCapUsdc;
            s.tvlCapUsdc = arg;
            emit TvlCapUpdated(oldCap, arg);
        } else if (op == 3) {
            bool paused_ = arg != 0;
            if (!paused_ && s.detachedPendingEscrow != address(0)) {
                revert ECV_CowEmergencyCleanupPending();
            }
            s.depositsPaused = paused_;
            emit DepositsPausedUpdated(paused_);
        } else {
            bool enabled = arg != 0;
            s.allowlistEnabled = enabled;
            emit AllowlistEnabledUpdated(enabled);
        }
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

    function applyRiskParamsPacked(uint256 packed) external {
        uint16 targetLtvBps = uint16(packed);
        uint16 maxOpenLtvBps = uint16(packed >> 16);
        uint16 rebalanceTriggerLtvBps = uint16(packed >> 32);
        uint16 emergencyDeleverageLtvBps = uint16(packed >> 48);
        uint16 minBufferBps = uint16(packed >> 64);
        uint16 maxSlippageBps = uint16(packed >> 80);
        uint16 maxOpenBorrowRateBps = uint16(packed >> 96);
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

    function queryUserEpoch(uint8 kind, uint256 epochId, address account) external view returns (uint256) {
        Layout storage s = vaultStorage();
        if (kind == 0) {
            return s.depositEpochs[epochId].status == DepositEpochStatus.Open
                ? s.pendingDepositByUser[epochId][account]
                : 0;
        }
        if (kind == 1) {
            return s.redeemEpochs[epochId].status == RedeemEpochStatus.Claimable
                ? 0
                : s.pendingRedeemByUser[epochId][account];
        }
        if (kind == 2) return claimableDepositShares(epochId, account);
        if (kind == 3) return claimableRedeemUsdc(epochId, account);
        if (kind == 4) return claimableRedeemShares(epochId, account);
        if (kind == 5) return s.depositorAllowed[account] ? 1 : 0;
        return uint256(uint160(s.distributorOf[account]));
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
        DepositBucketEpoch storage b = s.depositBucketEpochs[epochId];
        if (b.twoBucketSettled) {
            uint256 kycSh = _bucketProRata(
                s.pendingKycDepositByUser[epochId][owner],
                b.kycAssetsUsdc,
                b.kycSharesMinted,
                b.kycRemainingAssetsUsdc,
                b.kycRemainingShares
            );
            uint256 dexSh = _bucketProRata(
                s.pendingDexDepositByUser[epochId][owner],
                b.dexAssetsUsdc,
                b.dexSharesMinted,
                b.dexRemainingAssetsUsdc,
                b.dexRemainingShares
            );
            return kycSh + dexSh;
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
        RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (rb.twoBucketFinalized) {
            uint256 kycUsdc = _bucketProRata(
                s.pendingKycRedeemByUser[epochId][owner],
                rb.kycShares,
                rb.kycUsdcPayout,
                rb.kycRemainingShares,
                rb.kycRemainingUsdcPayout
            );
            uint256 dexUsdc = _bucketProRata(
                s.pendingDexRedeemByUser[epochId][owner],
                rb.dexShares,
                rb.dexUsdcPayout,
                rb.dexRemainingShares,
                rb.dexRemainingUsdcPayout
            );
            uint256 revSh = s.pendingRevokedRedeemByUser[epochId][owner];
            uint256 revUsdc = revSh == 0 ? 0 : s.revokedUsdcPayoutByUser[epochId][owner];
            if (revUsdc > rb.revokedRemainingUsdcPayout) revUsdc = rb.revokedRemainingUsdcPayout;
            return kycUsdc + dexUsdc + revUsdc;
        }
        uint256 userShares = s.pendingRedeemByUser[epochId][owner];
        if (userShares == 0 || ep.totalShares == 0) return 0;
        if (userShares == ep.remainingShares) return ep.remainingUsdcPayout;
        uint256 q = Math.mulDiv(userShares, ep.totalUsdcPayout, ep.totalShares);
        return q > ep.remainingUsdcPayout ? ep.remainingUsdcPayout : q;
    }

    function _bucketProRata(uint256 userAmt, uint256 totalAmt, uint256 totalOut, uint256 remAmt, uint256 remOut)
        internal
        pure
        returns (uint256)
    {
        if (userAmt == 0 || totalAmt == 0 || remOut == 0) return 0;
        if (userAmt == remAmt) return remOut;
        uint256 q = Math.mulDiv(userAmt, totalOut, totalAmt);
        return q > remOut ? remOut : q;
    }

    function claimableRedeemShares(uint256 epochId, address owner) public view returns (uint256) {
        Layout storage s = vaultStorage();
        RedeemEpoch storage ep = s.redeemEpochs[epochId];
        if (ep.status != RedeemEpochStatus.Claimable || s.redeemClaimedByUser[epochId][owner]) {
            return 0;
        }
        return s.pendingRedeemByUser[epochId][owner];
    }

    function recordDepositRequest(
        uint256 assetsUsdc,
        address receiver,
        uint256 totalSupply_,
        uint256 activeNavUsdc,
        bool recordBucket,
        bool isKyc
    ) external returns (uint256 epochId) {
        Layout storage s = vaultStorage();
        if (s.depositsPaused) revert ECV_DepositsPaused();
        epochId = s.currentDepositEpoch;
        if (s.depositBucketEpochs[epochId].legacyUnbucketed) revert ECV_PendingDexBucketActive();
        uint256 minReq = (totalSupply_ == 0 && s.depositEpochs[epochId].totalAssetsUsdc == 0)
            ? s.minFirstDepositUsdc
            : s.minDepositUsdc;
        if (assetsUsdc < minReq) revert ECV_DepositBelowMinimum(assetsUsdc, minReq);

        uint256 projectedTvl = activeNavUsdc + s.pendingDepositEscrowUsdc + assetsUsdc;
        if (projectedTvl > s.tvlCapUsdc) revert ECV_TvlCapExceeded(projectedTvl, s.tvlCapUsdc);

        s.pendingDepositEscrowUsdc += assetsUsdc;
        s.depositEpochs[epochId].totalAssetsUsdc += assetsUsdc;
        s.pendingDepositByUser[epochId][receiver] += assetsUsdc;

        if (recordBucket) {
            DepositBucketEpoch storage b = s.depositBucketEpochs[epochId];
            if (isKyc) {
                s.pendingKycDepositByUser[epochId][receiver] += assetsUsdc;
                b.kycAssetsUsdc += assetsUsdc;
                _addDepositParticipant(s, epochId, receiver, true, true);
            } else {
                s.pendingDexDepositByUser[epochId][receiver] += assetsUsdc;
                b.dexAssetsUsdc += assetsUsdc;
                _addDepositParticipant(s, epochId, receiver, false, true);
            }
        } else {
            // Pre-activation deposit intake requires KYC (`CRV-ECV-O3-05`); track verified post-upgrade amount
            // separately from inherited pre-upgrade escrow (`CRV-ECV-O3-FC1-06`).
            s.preActVerifiedDepositByUser[epochId][receiver] += assetsUsdc;
            _addDepositParticipant(s, epochId, receiver, true, true);
        }
    }

    function recordCancelDeposit(address owner) external returns (uint256 epochId, uint256 refundedUsdc) {
        Layout storage s = vaultStorage();
        epochId = s.currentDepositEpoch;
        refundedUsdc = s.pendingDepositByUser[epochId][owner];
        if (refundedUsdc == 0) revert ECV_NothingPending();

        s.pendingDepositByUser[epochId][owner] = 0;
        s.preActVerifiedDepositByUser[epochId][owner] = 0;
        s.depositEpochs[epochId].totalAssetsUsdc -= refundedUsdc;
        s.pendingDepositEscrowUsdc -= refundedUsdc;

        DepositBucketEpoch storage b = s.depositBucketEpochs[epochId];
        uint256 kycAmt = s.pendingKycDepositByUser[epochId][owner];
        uint256 dexAmt = s.pendingDexDepositByUser[epochId][owner];
        if (kycAmt > 0 || dexAmt > 0) {
            if (kycAmt > 0) {
                s.pendingKycDepositByUser[epochId][owner] = 0;
                b.kycAssetsUsdc = kycAmt >= b.kycAssetsUsdc ? 0 : b.kycAssetsUsdc - kycAmt;
            }
            if (dexAmt > 0) {
                s.pendingDexDepositByUser[epochId][owner] = 0;
                b.dexAssetsUsdc = dexAmt >= b.dexAssetsUsdc ? 0 : b.dexAssetsUsdc - dexAmt;
            }
        }
        // Swap-and-pop participant lists so deposit+cancel cycles leave zero tombstones (`CRV-ECV-O3-FC1-02`).
        _removeDepositParticipant(s, epochId, owner, true);
        _removeDepositParticipant(s, epochId, owner, false);
        // Clear `legacyUnbucketed` when the final legacy pending deposit cancels so the empty epoch
        // resumes normal two-bucket deposit intake instead of bricking (`CRV-ECV-O3-FC1-03`).
        if (b.legacyUnbucketed && s.depositEpochs[epochId].totalAssetsUsdc == 0) {
            b.legacyUnbucketed = false;
        }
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

        shares = _consumeDepositClaim(s, ep, epochId, owner);
        if (shares == 0) revert ECV_NothingPending();
        emit DepositClaimed(epochId, owner, receiver, shares);
    }

    function recordRequestRedeemUnclaimed(uint256 depositEpochId, address owner)
        external
        returns (uint256 redeemEpochId, uint256 shares)
    {
        Layout storage s = vaultStorage();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (reg.isJurisdictionBlocked(owner)) revert ECV_SanctionedAddress(owner);
        DepositEpoch storage dep = s.depositEpochs[depositEpochId];
        if (dep.status != DepositEpochStatus.Settled) {
            revert ECV_EpochNotSettled(depositEpochId);
        }
        if (s.depositClaimedByUser[depositEpochId][owner]) revert ECV_AlreadyClaimed(depositEpochId, owner);

        redeemEpochId = s.currentRedeemEpoch;
        RedeemEpoch storage rep = s.redeemEpochs[redeemEpochId];
        if (rep.status != RedeemEpochStatus.Open) revert ECV_RedeemEpochUnwinding();
        if (block.timestamp > rep.noticeCutoffAt) {
            revert ECV_RedeemNoticeCutoffPassed(rep.noticeCutoffAt, block.timestamp);
        }

        shares = _consumeDepositClaim(s, dep, depositEpochId, owner);
        if (shares == 0) revert ECV_NothingPending();

        rep.totalShares += shares;
        s.pendingRedeemSharesTotal += shares;
        s.pendingRedeemByUser[redeemEpochId][owner] += shares;
        _recordRedeemBucket(s, reg, redeemEpochId, owner, shares);
        emit DepositClaimed(depositEpochId, owner, address(this), shares);
        emit RedeemRequested(redeemEpochId, owner, shares);
    }

    function recordRequestRedeem(address owner, uint256 shares) external returns (uint256 epochId) {
        Layout storage s = vaultStorage();
        IComplianceRegistry reg = IComplianceRegistry(s.compliance);
        if (reg.isJurisdictionBlocked(owner)) revert ECV_SanctionedAddress(owner);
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
        _recordRedeemBucket(s, reg, epochId, owner, shares);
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

        RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        if (rb.twoBucketFinalized) {
            uint256 kycSh = s.pendingKycRedeemByUser[epochId][owner];
            uint256 dexSh = s.pendingDexRedeemByUser[epochId][owner];
            uint256 revSh = s.pendingRevokedRedeemByUser[epochId][owner];
            uint256 kycUsdc =
                _bucketProRata(kycSh, rb.kycShares, rb.kycUsdcPayout, rb.kycRemainingShares, rb.kycRemainingUsdcPayout);
            uint256 dexUsdc =
                _bucketProRata(dexSh, rb.dexShares, rb.dexUsdcPayout, rb.dexRemainingShares, rb.dexRemainingUsdcPayout);
            uint256 revUsdc = revSh == 0 ? 0 : s.revokedUsdcPayoutByUser[epochId][owner];
            if (revUsdc > rb.revokedRemainingUsdcPayout) revUsdc = rb.revokedRemainingUsdcPayout;
            usdcPaid = kycUsdc + dexUsdc + revUsdc;
            rb.kycRemainingShares -= kycSh;
            rb.kycRemainingUsdcPayout -= kycUsdc;
            rb.dexRemainingShares -= dexSh;
            rb.dexRemainingUsdcPayout -= dexUsdc;
            rb.revokedRemainingShares -= revSh;
            rb.revokedRemainingUsdcPayout -= revUsdc;
        } else {
            usdcPaid = claimableRedeemUsdc(epochId, owner);
        }
        s.redeemClaimedByUser[epochId][owner] = true;
        ep.remainingShares -= userShares;
        ep.remainingUsdcPayout -= usdcPaid;
        s.claimableRedemptionEscrowUsdc -= usdcPaid;
    }

    function _addDepositParticipant(Layout storage s, uint256 epochId, address account, bool isKyc, bool enforceCap)
        internal
    {
        mapping(address => uint256) storage idxMap =
            isKyc ? s.kycDepositorIdxPlusOne[epochId] : s.dexDepositorIdxPlusOne[epochId];
        if (idxMap[account] != 0) return;
        address[] storage list = isKyc ? s.pendingKycDepositors[epochId] : s.pendingDexDepositors[epochId];
        if (
            enforceCap
                && s.pendingKycDepositors[epochId].length + s.pendingDexDepositors[epochId].length
                    >= MAX_BUCKET_PARTICIPANTS
        ) {
            revert ECV_EpochParticipantCapReached();
        }
        list.push(account);
        idxMap[account] = list.length;
        s.epochListFlags[epochId][account] |= (isKyc ? FLAG_KYC_DEPOSITOR : FLAG_DEX_DEPOSITOR);
    }

    function _removeDepositParticipant(Layout storage s, uint256 epochId, address account, bool isKyc) internal {
        mapping(address => uint256) storage idxMap =
            isKyc ? s.kycDepositorIdxPlusOne[epochId] : s.dexDepositorIdxPlusOne[epochId];
        uint256 idxPlusOne = idxMap[account];
        if (idxPlusOne == 0) return;
        address[] storage list = isKyc ? s.pendingKycDepositors[epochId] : s.pendingDexDepositors[epochId];
        uint256 idx = idxPlusOne - 1;
        uint256 lastIdx = list.length - 1;
        if (idx != lastIdx) {
            address moved = list[lastIdx];
            list[idx] = moved;
            idxMap[moved] = idxPlusOne;
        }
        list.pop();
        delete idxMap[account];
        s.epochListFlags[epochId][account] &= ~(isKyc ? FLAG_KYC_DEPOSITOR : FLAG_DEX_DEPOSITOR);
    }

    function _trackParticipant(
        Layout storage s,
        uint256 epochId,
        address account,
        uint8 flag,
        address[] storage list,
        bool enforceCap
    ) internal {
        uint8 cur = s.epochListFlags[epochId][account];
        if ((cur & flag) == 0) {
            if (enforceCap && list.length >= MAX_BUCKET_PARTICIPANTS) revert ECV_EpochParticipantCapReached();
            s.epochListFlags[epochId][account] = cur | flag;
            list.push(account);
        }
    }

    function _consumeDepositClaim(Layout storage s, DepositEpoch storage ep, uint256 epochId, address owner)
        internal
        returns (uint256 shares)
    {
        DepositBucketEpoch storage b = s.depositBucketEpochs[epochId];
        if (b.twoBucketSettled) {
            uint256 kycAmt = s.pendingKycDepositByUser[epochId][owner];
            uint256 dexAmt = s.pendingDexDepositByUser[epochId][owner];
            uint256 kycSh = _bucketProRata(
                kycAmt, b.kycAssetsUsdc, b.kycSharesMinted, b.kycRemainingAssetsUsdc, b.kycRemainingShares
            );
            uint256 dexSh = _bucketProRata(
                dexAmt, b.dexAssetsUsdc, b.dexSharesMinted, b.dexRemainingAssetsUsdc, b.dexRemainingShares
            );
            shares = kycSh + dexSh;
            if (shares == 0) return 0;
            b.kycRemainingAssetsUsdc -= kycAmt;
            b.kycRemainingShares -= kycSh;
            b.dexRemainingAssetsUsdc -= dexAmt;
            b.dexRemainingShares -= dexSh;
        } else {
            shares = claimableDepositShares(epochId, owner);
            if (shares == 0) return 0;
        }
        s.depositClaimedByUser[epochId][owner] = true;
        ep.remainingAssetsUsdc -= s.pendingDepositByUser[epochId][owner];
        ep.remainingShares -= shares;
        s.unclaimedDepositShares -= shares;
    }

    function _recordRedeemBucket(
        Layout storage s,
        IComplianceRegistry reg,
        uint256 epochId,
        address owner,
        uint256 shares
    ) internal {
        if (s.secondaryUsdfrRoute == address(0)) {
            // Pre-activation KYC provenance tracking (`CRV-ECV-O3-FC1-06`): only post-upgrade redeemers who
            // pass `ComplianceRegistry.isAllowed` are recorded so revoked or inherited pre-upgrade redeemers
            // cannot burn via primary `MintRedeemController.redeem()` prior to route activation.
            if (reg.isAllowed(owner)) {
                s.preActVerifiedRedeemByUser[epochId][owner] += shares;
                _trackParticipant(s, epochId, owner, FLAG_KYC_REDEEMER, s.pendingKycRedeemers[epochId], true);
            }
            return;
        }
        RedeemBucketEpoch storage rb = s.redeemBucketEpochs[epochId];
        // Carried-over `legacyUnbucketed` epochs convert 100% via secondary DEX (zero primary access,
        // `CRV-ECV-O3-05`), so no primary KYC bucket tracking is needed on them.
        if (rb.legacyUnbucketed) return;
        if (reg.isAllowed(owner)) {
            s.pendingKycRedeemByUser[epochId][owner] += shares;
            rb.kycShares += shares;
            _trackParticipant(s, epochId, owner, FLAG_KYC_REDEEMER, s.pendingKycRedeemers[epochId], true);
        } else {
            s.pendingDexRedeemByUser[epochId][owner] += shares;
            rb.dexShares += shares;
        }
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
