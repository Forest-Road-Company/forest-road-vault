// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

/// @title IEquityCarryVaultEventsErrors
/// @notice Zero-bytecode ABI surface exposing all events and custom errors emitted via `DELEGATECALL`
///         by `EquityCarryVaultMath`, `EquityCarryVaultLogic`, and `EquityCarryVaultRedeemLib` so
///         indexers, frontends, and off-chain tooling can decode every `EquityCarryVault` log and revert.
interface IEquityCarryVaultEventsErrors {
    // ── Events emitted by EquityCarryVaultMath ───────────────────────────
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
    event RedeemEpochUnwindStarted(uint256 indexed epochId, uint256 totalShares, uint256 estimatedTargetUsdc);
    event RedeemEpochFinalized(uint256 indexed epochId, uint256 sharesBurned, uint256 totalUsdcPayout);

    // ── Errors emitted by linked libraries (absent from vault body) ──────
    error ECV_InvalidConfig();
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
}
