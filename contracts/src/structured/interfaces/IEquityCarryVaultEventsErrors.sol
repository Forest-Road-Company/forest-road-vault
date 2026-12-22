// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title IEquityCarryVaultEventsErrors
/// @notice Zero-bytecode ABI surface exposing all events and custom errors emitted via `DELEGATECALL`
///         by `EquityCarryVaultMath`, `EquityCarryVaultLogic`, and `EquityCarryVaultRedeemLib` so
///         indexers, frontends, and off-chain tooling can decode every `EquityCarryVault` log and revert.
interface IEquityCarryVaultEventsErrors {
    /// @notice Initialization payload for `EquityCarryVault.initialize` behind `ERC1967Proxy`.
    struct InitParams {
        string name;
        string symbol;
        address initialAdmin;
        address upgrader;
        address operator;
        address guardian;
        address complianceAdmin;
        address usdc;
        address usdfr;
        address susdfr;
        address controller;
        address queue;
        address compliance;
        address morpho;
        bytes32 morphoMarketId;
        address targetAsset;
        address oracle;
        address router;
        address protocolFeeRecipient;
        address distributorFeeRecipient;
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
    }

    // ── Events emitted by EquityCarryVaultMath & EquityCarryVaultRedeemLib ─
    event DepositRequested(
        uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 assetsUsdc
    );
    event DepositEpochSettled(
        uint256 indexed epochId, uint256 totalAssetsUsdc, uint256 totalSharesMinted, uint256 preDepositNavUsdc
    );
    event DepositClaimed(uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 shares);
    event RedeemRequested(uint256 indexed epochId, address indexed owner, uint256 shares);
    event DepositRequestCancelled(uint256 indexed epochId, address indexed owner, uint256 assetsUsdc);
    event RedeemClaimed(uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 usdcPaid);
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
    event TvlCapUpdated(uint256 oldCap, uint256 newCap);
    event DepositsPausedUpdated(bool paused);
    event AllowlistEnabledUpdated(bool enabled);
    event DepositorAllowedUpdated(address indexed account, bool allowed, address indexed distributor);
    event OracleProposed(address indexed currentOracle, address indexed newOracle, uint64 eta);
    event OracleUpdated(address indexed oldOracle, address indexed newOracle);
    event OracleProposalCancelled(address indexed cancelledOracle);

    // ── Events emitted by EquityCarryVaultLogic ──────────────────────────
    event CapitalDeployed(
        uint256 usdcForSusdfr, uint256 susdfrAcquired, uint256 usdcBorrowed, uint256 targetAcquired, uint256 postLtvBps
    );
    event TargetTrancheDeployed(uint256 usdcBorrowed, uint256 targetAcquired, uint256 postLtvBps);
    event LtvRebalanced(
        address indexed caller, uint256 targetSold, uint256 usdcRepaid, uint256 preLtvBps, uint256 postLtvBps
    );
    event TrackedBalancesSynced(
        uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance
    );
    event TargetRebaseAdopted(uint256 exactDelta, uint256 newTrackedTargetBalance);
    event UntrackedDonationSwept(address indexed token, address indexed to, uint256 amount);
    event ResidualDustSwept(address indexed to, uint256 amountUsdc);
    event FeesCrystallized(
        uint256 totalFeeShares, uint256 protocolFeeShares, uint256 distributorFeeShares, uint256 newHwmWad
    );
    event FeeRedirectedFromSanctionedDistributor(
        address indexed blockedDistributor, address indexed protocolRecipient, uint256 redirectedShares
    );
    event FeeMintSkippedSanctioned(address indexed blockedProtocolRecipient, uint256 skippedShares);

    // ── Events emitted by EquityCarryVaultRedeemLib ──────────────────────
    event TargetUnwoundForEpoch(
        uint256 indexed epochId, uint256 targetSold, uint256 usdcReceived, uint256 morphoRepaid
    );
    event SUSDfrExitedViaDex(uint256 indexed epochId, uint256 susdfrSold, uint256 usdcReceived);
    event SUSDfrQueuedForRedeem(uint256 indexed epochId, uint256 indexed queueRequestId, uint256 susdfrShares);
    event SUSDfrQueueClaimed(
        uint256 indexed epochId, uint256 indexed queueRequestId, uint256 usdfrClaimed, uint256 usdcReceived
    );
    event IdleUsdfrRedeemed(uint256 usdfrBurned, uint256 usdcReceived);
    event UnwindDustBoughtOut(
        uint256 indexed epochId,
        address indexed buyer,
        address indexed recipient,
        uint256 usdcPaid,
        uint256 susdfrSwept,
        uint256 usdfrSwept,
        uint256 targetSwept
    );
    event RedeemEpochUnwindStarted(uint256 indexed epochId, uint256 totalShares, uint256 estimatedTargetUsdc);
    event RedeemEpochFinalized(uint256 indexed epochId, uint256 sharesBurned, uint256 totalUsdcPayout);

    // ── Events emitted by EquityCarryVaultCowLib ─────────────────────────
    event CowOrderEscrowUpdated(address indexed oldEscrow, address indexed newEscrow);
    event CowOrderOpened(
        bytes32 indexed orderId,
        bool indexed isBuy,
        uint16 numParts,
        uint256 sellAmount,
        uint256 minBuyAmount,
        uint32 partDuration,
        uint32 validTo,
        bytes32 appData,
        bool repayMorphoOnSettle
    );
    event CowOrderReconciled(
        bytes32 indexed orderId,
        bool indexed isBuy,
        bool fullyFilled,
        uint256 filledSellAmount,
        uint256 totalSellAmount,
        uint256 targetCredited,
        uint256 usdcRepaid
    );
    event CowOrderEmergencyCleared(
        bytes32 indexed orderId, bool indexed isBuy, uint256 filledSellAmount, uint256 totalSellAmount
    );
    event CowOrderEmergencyCleanupCompleted(address indexed escrow, uint256 targetReserved, uint256 usdcRepaid);
    event CowDetachedEscrowWrittenOff(address indexed escrow);
    event ReservedTargetSurplusReleased(uint256 amount, uint256 remainingReserved);

    // ── Events emitted by EquityCarryVaultBucketLib / Two-Bucket Routing ─
    event SecondaryUsdfrRouteUpdated(address indexed oldRoute, address indexed newRoute);
    event DepositBucketReclassified(uint256 indexed epochId, address indexed account, uint256 assetsUsdc);
    event RedeemBucketReclassified(uint256 indexed epochId, address indexed account, uint256 shares);
    event DepositBucketsSettled(
        uint256 indexed epochId,
        uint256 kycAssetsUsdc,
        uint256 dexAssetsUsdc,
        uint256 kycSusdfrAcquired,
        uint256 dexSusdfrAcquired,
        uint256 kycSharesMinted,
        uint256 dexSharesMinted
    );
    event IdleUsdfrSoldViaDex(uint256 usdfrSold, uint256 usdcReceived);
    event DepositDexBucketDeferred(uint256 indexed fromEpochId, uint256 indexed toEpochId, uint256 deferredUsdc);
    event RedeemBucketsFinalized(
        uint256 indexed epochId, uint256 kycShares, uint256 dexShares, uint256 kycUsdcPayout, uint256 dexUsdcPayout
    );

    // ── Errors emitted by linked libraries (absent from vault body) ──────
    error ECV_InvalidConfig();
    error ECV_UpgraderSelfRevokeForbidden();
    error ECV_CollateralRemains(uint256 collateralShares);
    error ECV_DustBuyoutExceedsCap(uint256 usdcDue, uint256 maxAllowed);
    error ECV_DepositsPaused();
    error ECV_DepositBelowMinimum(uint256 amount, uint256 minimum);
    error ECV_TvlCapExceeded(uint256 projected, uint256 cap);
    error ECV_NothingPending();
    error ECV_EpochNotSettled(uint256 epochId);
    error ECV_AlreadyClaimed(uint256 epochId, address account);
    error ECV_RedeemEpochUnwinding();
    error ECV_RedeemNoticeCutoffPassed(uint64 cutoffAt, uint256 nowTs);
    error ECV_RedeemNoticeCutoffNotReached(uint64 cutoffAt, uint256 nowTs);
    error ECV_RedeemEpochNotUnwinding();
    error ECV_RedeemEpochNotClaimable(uint256 epochId);
    error ECV_InsolventNav();
    error ECV_NoPendingOracle();
    error ECV_OracleRotationTooEarly(uint64 eta, uint256 nowTs);
    error ECV_CreditExitUnhealthy();
    error ECV_MaxOpenLtvExceeded(uint256 ltvBps, uint16 maxAllowedBps);
    error ECV_BorrowRateTooHigh(uint256 borrowRateBps, uint16 maxAllowedBps);
    error ECV_RebalanceNotNeeded(uint256 ltvBps, uint256 borrowRateBps);
    error ECV_InsufficientIdleUsdc(uint256 needed, uint256 available);
    error ECV_CollateralWithdrawExceedsSafeCap(uint256 requested, uint256 maxAllowed);
    error ECV_QueueRequestUnknown(uint256 requestId);
    error ECV_QueueNotReady(uint256 requestId);
    error ECV_InsufficientTargetBalance(uint256 requested, uint256 available);
    error ECV_InsufficientSUSDfrBalance(uint256 requested, uint256 available);
    error ECV_InsufficientUsdfrBalance(uint256 requested, uint256 available);
    error ECV_OpenQueuePositionsRemain(uint256 remainingShares);
    error ECV_MaxQueuePositionsReached();
    error ECV_UnredeemedUsdfrRemains(uint256 idleUsdfr);
    error ECV_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error ECV_UnsupportedSweepToken(address token);
    error ECV_NothingToSweep();
    error ECV_CowOrderActive();
    error ECV_NoCowOrderActive();
    error ECV_CowEscrowNotConfigured();
    error ECV_InvalidCowDuration(uint32 duration);
    error ECV_InvalidCowParts(uint16 numParts);
    error ECV_InvalidCowEscrowBinding();
    error ECV_CowMinOutTooHigh(uint256 minUsdcOut, uint256 maxAllowed);
    error ECV_CowCancelNotAllowed();
    error ECV_CowEmergencyCleanupPending();
    error ECV_ReservedTargetSurplusRemains(uint256 reservedSurplus);
    error ECV_SecondaryUsdfrRouteNotConfigured();
    error ECV_InvalidSecondaryUsdfrRoute();
    error ECV_SecondaryRouteUnavailable();
    error ECV_PendingDexBucketActive();
    error ECV_PrimaryRedeemExceedsKycBucket(uint256 requestedUsdfr, uint256 remainingKycCapUsdfr);
    error ECV_ReclassifyNotApplicable();
    error ECV_NoExecutableUsdfrRoute();
    error ECV_EpochParticipantCapReached();
    error ECV_UnwindCapExceeded(uint256 requestedUsdfr, uint256 remainingCapUsdfr);
}
