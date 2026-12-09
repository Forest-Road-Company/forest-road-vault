/**
 * Minimal typed ABIs for the write paths (brief §8.5 / CLAUDE.md §3.3). Hand-pruned
 * from the forge artifacts to exactly the functions the app calls, plus EVERY custom
 * error the protocol can raise on those paths (merged across modules), so viem can
 * decode any revert into a named error regardless of which module in the call chain
 * raised it. No address lives here; addresses come from config/contracts.ts only.
 */

/** Union of protocol + OZ custom errors reachable from the app's write paths.
 *  Spread into each contract ABI so simulation reverts always decode. */
export const PROTOCOL_ERRORS = [
  // MintRedeemController
  {type: "error", name: "Controller_NotKYCAllowed", inputs: [{name: "account", type: "address"}]},
  {type: "error", name: "Controller_ZeroAmount", inputs: []},
  {type: "error", name: "Controller_AmountTooSmall", inputs: [{name: "usdfrAmount", type: "uint256"}]},
  {type: "error", name: "Controller_BackingInvariantViolated", inputs: [{name: "supply", type: "uint256"}, {name: "backing", type: "uint256"}]},
  {type: "error", name: "Controller_MintClosedWhileUnderBacked", inputs: [{name: "supply", type: "uint256"}, {name: "backing", type: "uint256"}]},
  {type: "error", name: "Controller_ReserveCustodyShortfall", inputs: [{name: "shortfallValue", type: "uint256"}, {name: "recognizedBacking", type: "uint256"}]},
  {type: "error", name: "Controller_ReserveLossArmFreeze", inputs: [{name: "armId", type: "uint256"}, {name: "usdcOut", type: "uint256"}, {name: "usdfrIn", type: "uint256"}]},
  {type: "error", name: "Controller_SlippageExceeded", inputs: [{name: "usdcOut", type: "uint256"}, {name: "minUsdcOut", type: "uint256"}]},
  {type: "error", name: "Controller_DeadlinePassed", inputs: [{name: "deadline", type: "uint256"}, {name: "nowTimestamp", type: "uint256"}]},
  {type: "error", name: "Controller_NoRedeemableBacking", inputs: [{name: "supply", type: "uint256"}]},
  {type: "error", name: "Controller_DeficitWorsened", inputs: [{name: "deficitBefore", type: "uint256"}, {name: "deficitAfter", type: "uint256"}]},
  {type: "error", name: "Controller_RedeemExceedsSupply", inputs: [{name: "usdfrIn", type: "uint256"}, {name: "bound", type: "uint256"}]},
  {type: "error", name: "Controller_DepositNotCustodied", inputs: [{name: "requested", type: "uint256"}, {name: "delivered", type: "uint256"}, {name: "credited", type: "uint256"}]},
  {type: "error", name: "Controller_RedemptionNotSettled", inputs: [{name: "expected", type: "uint256"}, {name: "settled", type: "uint256"}, {name: "usdfrBurned", type: "uint256"}]},
  {type: "error", name: "Controller_CashStrandedOnController", inputs: [{name: "balanceBefore", type: "uint256"}, {name: "balanceAfter", type: "uint256"}]},
  {type: "error", name: "Controller_RecognizedDeficitWorsened", inputs: [{name: "deficitBefore", type: "uint256"}, {name: "deficitAfter", type: "uint256"}]},
  {type: "error", name: "Controller_DepositNotRecognized", inputs: [{name: "credited", type: "uint256"}, {name: "recognized", type: "uint256"}]},
  {type: "error", name: "Controller_ViewUnavailableMidTransition", inputs: []},
  {type: "error", name: "Controller_ZeroAddress", inputs: []},
  // Continuous accrual guards
  {type: "error", name: "AccrualBook_BoundaryPending", inputs: [{name: "boundary", type: "uint64"}, {name: "requested", type: "uint64"}]},
  {type: "error", name: "ReserveAccrual_OperationInProgress", inputs: []},
  {type: "error", name: "VaultAccrual_OperationInProgress", inputs: []},
  // PointsHookGas
  {type: "error", name: "PointsHook_InsufficientGas", inputs: [{name: "available", type: "uint256"}, {name: "required", type: "uint256"}]},
  // sUSDfr
  {type: "error", name: "SUSDfr_QueueOnly", inputs: []},
  {type: "error", name: "SUSDfr_TransferBlocked", inputs: [{name: "from", type: "address"}, {name: "to", type: "address"}]},
  {type: "error", name: "SUSDfr_UnresolvedPastDue", inputs: [{name: "exposure", type: "uint256"}]},
  {type: "error", name: "SUSDfr_DegenerateSharePrice", inputs: [{name: "shares", type: "uint256"}, {name: "assets", type: "uint256"}]},
  {type: "error", name: "SUSDfr_VestingPeriodTooLong", inputs: [{name: "period", type: "uint64"}]},
  {type: "error", name: "SUSDfr_ManagementFeeTooHigh", inputs: [{name: "requestedBps", type: "uint16"}]},
  {type: "error", name: "SUSDfr_PerformanceFeeTooHigh", inputs: [{name: "requestedBps", type: "uint16"}]},
  {type: "error", name: "SUSDfr_FeeAccrualReentrant", inputs: []},
  {type: "error", name: "SUSDfr_FeeRecipientNotExempt", inputs: [{name: "recipient", type: "address"}]},
  // USDfr
  {type: "error", name: "USDfr_TransferNotAllowed", inputs: [{name: "from", type: "address"}, {name: "to", type: "address"}]},
  // RedemptionQueue
  {type: "error", name: "Queue_ZeroAmount", inputs: []},
  {type: "error", name: "Queue_BelowMinRedemption", inputs: [{name: "value", type: "uint256"}, {name: "minimum", type: "uint256"}]},
  {type: "error", name: "Queue_HeadNotRedeemable", inputs: [{name: "requestId", type: "uint256"}, {name: "sharesRemaining", type: "uint256"}]},
  {type: "error", name: "Queue_UnknownRequest", inputs: [{name: "requestId", type: "uint256"}]},
  {type: "error", name: "Queue_NotRequestOwner", inputs: [{name: "requestId", type: "uint256"}, {name: "caller", type: "address"}]},
  {type: "error", name: "Queue_NothingClaimable", inputs: [{name: "requestId", type: "uint256"}]},
  {type: "error", name: "Queue_EpochNotOver", inputs: [{name: "endsAt", type: "uint64"}]},
  {type: "error", name: "Queue_NotSettling", inputs: []},
  {type: "error", name: "Queue_AllInCooldown", inputs: [{name: "eligibleAt", type: "uint256"}]},
  {type: "error", name: "Queue_BadParams", inputs: []},
  {type: "error", name: "Queue_NoLiquidity", inputs: []},
  {type: "error", name: "Queue_ReserveLossSettlementFrozen", inputs: []},
  // ReserveManager errors surface through MintRedeemController.redeem
  {type: "error", name: "ReserveManager_InsufficientIdleValue", inputs: [{name: "requestedValue", type: "uint256"}, {name: "idleValue", type: "uint256"}]},
  // CuratorModule (first-loss posting from /curators)
  {type: "error", name: "Curator_NotApprovedCurator", inputs: [{name: "classId", type: "uint256"}, {name: "curator", type: "address"}]},
  {type: "error", name: "Curator_ZeroAmount", inputs: []},
  {type: "error", name: "Curator_UnknownClass", inputs: [{name: "classId", type: "uint256"}]},
  {type: "error", name: "Curator_InsufficientStake", inputs: [{name: "classId", type: "uint256"}, {name: "curator", type: "address"}, {name: "requested", type: "uint256"}, {name: "posted", type: "uint256"}]},
  {type: "error", name: "Curator_HeadroomExceeded", inputs: [{name: "classId", type: "uint256"}, {name: "requested", type: "uint256"}, {name: "headroom", type: "uint256"}]},
  {type: "error", name: "Curator_ClassDefaultFrozen", inputs: [{name: "classId", type: "uint256"}]},
  {type: "error", name: "Curator_CustodyLossFrozen", inputs: []},
  {type: "error", name: "Curator_ReserveNotWired", inputs: []},
  {type: "error", name: "Curator_ReserveLossWithdrawalsFrozen", inputs: []},
  {type: "error", name: "Curator_UnsettledClosedRound", inputs: [{name: "classId", type: "uint256"}, {name: "stakeRound", type: "uint256"}, {name: "liveRound", type: "uint256"}]},
  {type: "error", name: "Curator_ShareCapacityExceeded", inputs: [{name: "amount", type: "uint256"}, {name: "availableShares", type: "uint256"}]},
  // OZ shared
  {type: "error", name: "EnforcedPause", inputs: []},
  {type: "error", name: "ReentrancyGuardReentrantCall", inputs: []},
  {type: "error", name: "SafeERC20FailedOperation", inputs: [{name: "token", type: "address"}]},
  {type: "error", name: "ERC20InsufficientBalance", inputs: [{name: "sender", type: "address"}, {name: "balance", type: "uint256"}, {name: "needed", type: "uint256"}]},
  {type: "error", name: "ERC20InsufficientAllowance", inputs: [{name: "spender", type: "address"}, {name: "allowance", type: "uint256"}, {name: "needed", type: "uint256"}]},
  {type: "error", name: "ERC4626ExceededMaxDeposit", inputs: [{name: "receiver", type: "address"}, {name: "assets", type: "uint256"}, {name: "max", type: "uint256"}]},
  {type: "error", name: "ERC4626ExceededMaxRedeem", inputs: [{name: "owner", type: "address"}, {name: "shares", type: "uint256"}, {name: "max", type: "uint256"}]},
  {type: "error", name: "AccessControlUnauthorizedAccount", inputs: [{name: "account", type: "address"}, {name: "neededRole", type: "bytes32"}]},
] as const;

/** Plain ERC-20 surface (tUSDC, USDfr, and sUSDfr share-token ops). */
export const ERC20_ABI = [
  {type: "function", name: "balanceOf", stateMutability: "view", inputs: [{name: "account", type: "address"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "allowance", stateMutability: "view", inputs: [{name: "owner", type: "address"}, {name: "spender", type: "address"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{name: "spender", type: "address"}, {name: "value", type: "uint256"}], outputs: [{type: "bool"}]},
  {type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{type: "uint8"}]},
  {type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  ...PROTOCOL_ERRORS,
] as const;

/** TESTNET mock stablecoin: standard ERC-20 plus a public faucet `mint`. */
export const TEST_STABLE_ABI = [
  {type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{name: "to", type: "address"}, {name: "amount", type: "uint256"}], outputs: []},
  ...ERC20_ABI,
] as const;

export const CONTROLLER_ABI = [
  {type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{name: "usdcAmount", type: "uint256"}], outputs: [{name: "usdfrOut", type: "uint256"}]},
  {type: "function", name: "redeem", stateMutability: "nonpayable", inputs: [{name: "usdfrAmount", type: "uint256"}], outputs: [{name: "usdcOut", type: "uint256"}]},
  {type: "function", name: "redeem", stateMutability: "nonpayable", inputs: [{name: "usdfrAmount", type: "uint256"}, {name: "minUsdcOut", type: "uint256"}, {name: "deadline", type: "uint256"}], outputs: [{name: "usdcOut", type: "uint256"}]},
  {type: "function", name: "previewRedeem", stateMutability: "view", inputs: [{name: "usdfrAmount", type: "uint256"}], outputs: [{name: "usdcOut", type: "uint256"}, {name: "usdfrIn", type: "uint256"}]},
  {type: "function", name: "totalUSDfr", stateMutability: "view", inputs: [], outputs: [{name: "supply", type: "uint256"}]},
  {type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{type: "bool"}]},
  ...PROTOCOL_ERRORS,
] as const;

/** sUSDfr share decimals: 18 (USDfr) + 6 (ERC-4626 anti-inflation decimals offset).
 *  Confirmed against the live vault's decimals() = 24. */
export const SHARE_DECIMALS = 24;

export const VAULT_ABI = [
  {type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{name: "assets", type: "uint256"}, {name: "receiver", type: "address"}], outputs: [{name: "shares", type: "uint256"}]},
  {type: "function", name: "previewDeposit", stateMutability: "view", inputs: [{name: "assets", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "convertToAssets", stateMutability: "view", inputs: [{name: "shares", type: "uint256"}], outputs: [{type: "uint256"}]},
  // ADR-0022 Option Y: exits price on the CONSERVATIVE NAV (totalAssets minus
  // declared-but-unrealized impairment), not the deposit NAV. Any redemption preview MUST
  // use this, or the UI overstates what a user receives during exactly the window that
  // matters. `convertToAssets` above remains the DEPOSIT price and is not an exit quote.
  {type: "function", name: "previewRedeem", stateMutability: "view", inputs: [{name: "shares", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "currentExchangeRate", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "totalAssets", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "unvestedYield", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  // The vesting WINDOW, distinct from the stream balance above. `unvestedYield()` returns
  // zero for three different reasons (no window, no stream, stream complete), so it cannot
  // be used to state whether streaming is configured (audit R15-03).
  {type: "function", name: "yieldVestingPeriod", stateMutability: "view", inputs: [], outputs: [{type: "uint64"}]},
  {type: "function", name: "impairmentSource", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "performanceFeeBps", stateMutability: "view", inputs: [], outputs: [{type: "uint16"}]},
  {type: "function", name: "maxPerformanceFeeBps", stateMutability: "pure", inputs: [], outputs: [{type: "uint16"}]},
  {type: "function", name: "managementFeeBps", stateMutability: "view", inputs: [], outputs: [{type: "uint16"}]},
  {type: "function", name: "maxManagementFeeBps", stateMutability: "pure", inputs: [], outputs: [{type: "uint16"}]},
  {type: "function", name: "managementFeeYear", stateMutability: "pure", inputs: [], outputs: [{type: "uint64"}]},
  {type: "function", name: "highWaterMark", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "feeExchangeRate", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "lastFeeAccrual", stateMutability: "view", inputs: [], outputs: [{type: "uint64"}]},
  ...ERC20_ABI,
] as const;

/** Stage 2 (ee9b228a, executed live on Ethereum mainnet 6 Dec 2026) sUSDfr freeze view: non-zero
 *  freezes sUSDfr exits and RedemptionQueue settlement. Kept separate from VAULT_ABI so callers
 *  reading pre-Stage-2 deployments/tests with allowFailure: true degrade cleanly. */
export const VAULT_STAGE2_ABI = [
  {type: "function", name: "unresolvedPastDueExposure", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
] as const;

/** Narrow ADR-0022/0027 source used to decide whether the queued-exit warning is real.
 *  Reading the impairment itself avoids comparing deposit and exit previews fetched at
 *  different blocks while repayment or impairment state can move. */
export const IMPAIRMENT_SOURCE_ABI = [
  {type: "function", name: "pendingSeniorImpairment", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  // ADR-0031 gross mark. `pendingSeniorImpairment` is netted against junior capital and so
  // understates the performance-fee base; the deferred fee that crystallizes on a cure is
  // sized on THIS figure. Without it the interface cannot compute deferred exposure at all
  // (audit R14-03).
  {type: "function", name: "performanceFeeImpairment", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
] as const;

/** Vault events used for fee history, optional-stream observability, and wallet cost
 * basis. Historical senior income is derived from Waterfall `Distributed.toVault`,
 * which covers both the launch zero-period path and optional streaming without
 * double-counting rollovers. */
export const VAULT_HISTORY_ABI = [
  {
    type: "event",
    name: "YieldStreamStarted",
    anonymous: false,
    inputs: [
      {name: "added", type: "uint256", indexed: false},
      {name: "streamTotal", type: "uint256", indexed: false},
      {name: "period", type: "uint64", indexed: false},
    ],
  },
  {
    type: "event",
    name: "ManagementFeeAccrued",
    anonymous: false,
    inputs: [
      {name: "elapsed", type: "uint256", indexed: false},
      {name: "feeAssets", type: "uint256", indexed: false},
      {name: "feeShares", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "PerformanceFeeAccrued",
    anonymous: false,
    inputs: [
      {name: "oldHighWaterMark", type: "uint256", indexed: false},
      {name: "newHighWaterMark", type: "uint256", indexed: false},
      {name: "profitAssets", type: "uint256", indexed: false},
      {name: "feeAssets", type: "uint256", indexed: false},
      {name: "feeShares", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "HighWaterMarkAdjusted",
    anonymous: false,
    inputs: [
      {name: "oldHighWaterMark", type: "uint256", indexed: false},
      {name: "newHighWaterMark", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "ManagementFeeSet",
    anonymous: false,
    inputs: [
      {name: "oldFeeBps", type: "uint16", indexed: false},
      {name: "newFeeBps", type: "uint16", indexed: false},
    ],
  },
  {
    type: "event",
    name: "PerformanceFeeSet",
    anonymous: false,
    inputs: [
      {name: "oldFeeBps", type: "uint16", indexed: false},
      {name: "newFeeBps", type: "uint16", indexed: false},
    ],
  },
  {
    type: "event",
    name: "VaultFeeRecipientSet",
    anonymous: false,
    inputs: [
      {name: "oldRecipient", type: "address", indexed: true},
      {name: "newRecipient", type: "address", indexed: true},
    ],
  },
  {
    type: "event",
    name: "Deposit",
    anonymous: false,
    inputs: [
      {name: "sender", type: "address", indexed: true},
      {name: "owner", type: "address", indexed: true},
      {name: "assets", type: "uint256", indexed: false},
      {name: "shares", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      {name: "from", type: "address", indexed: true},
      {name: "to", type: "address", indexed: true},
      {name: "value", type: "uint256", indexed: false},
    ],
  },
] as const;

export const QUEUE_ABI = [
  {
    type: "event",
    name: "RedemptionRequested",
    anonymous: false,
    inputs: [
      {name: "requestId", type: "uint256", indexed: true},
      {name: "owner", type: "address", indexed: true},
      {name: "shares", type: "uint256", indexed: false},
      {name: "epoch", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "RequestFilled",
    anonymous: false,
    inputs: [
      {name: "requestId", type: "uint256", indexed: true},
      {name: "shares", type: "uint256", indexed: false},
      {name: "assets", type: "uint256", indexed: false},
      {name: "epoch", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "Claimed",
    anonymous: false,
    inputs: [
      {name: "requestId", type: "uint256", indexed: true},
      {name: "owner", type: "address", indexed: true},
      {name: "assets", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "EpochClosed",
    anonymous: false,
    inputs: [
      {name: "epoch", type: "uint256", indexed: true},
      {name: "budget", type: "uint256", indexed: false},
      {name: "distributed", type: "uint256", indexed: false},
      {name: "nextEpochEndsAt", type: "uint64", indexed: false},
    ],
  },
  {
    type: "event",
    name: "RedeemCooldownSet",
    anonymous: false,
    inputs: [{name: "cooldown", type: "uint64", indexed: false}],
  },
  {type: "function", name: "requestRedeem", stateMutability: "nonpayable", inputs: [{name: "shares", type: "uint256"}], outputs: [{name: "requestId", type: "uint256"}]},
  {type: "function", name: "claim", stateMutability: "nonpayable", inputs: [{name: "requestId", type: "uint256"}], outputs: [{name: "assets", type: "uint256"}]},
  {type: "function", name: "request", stateMutability: "view", inputs: [{name: "requestId", type: "uint256"}], outputs: [{name: "owner", type: "address"}, {name: "sharesRemaining", type: "uint256"}, {name: "assetsClaimable", type: "uint256"}, {name: "epochRequested", type: "uint256"}, {name: "requestedAt", type: "uint256"}]},
  {type: "function", name: "totalRequests", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "head", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "currentEpoch", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "epochEndsAt", stateMutability: "view", inputs: [], outputs: [{type: "uint64"}]},
  {type: "function", name: "isSettling", stateMutability: "view", inputs: [], outputs: [{type: "bool"}]},
  {type: "function", name: "settlementBudgetRemaining", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "redeemCooldown", stateMutability: "view", inputs: [], outputs: [{type: "uint64"}]},
  {type: "function", name: "eligibleToSettleAt", stateMutability: "view", inputs: [{name: "requestId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "availableLiquidity", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "totalQueuedShares", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  ...PROTOCOL_ERRORS,
] as const;

export const COMPLIANCE_ABI = [
  {type: "function", name: "isAllowed", stateMutability: "view", inputs: [{name: "account", type: "address"}], outputs: [{type: "bool"}]},
  // The exact predicate USDfr evaluates on every transfer (the first argument is the token). The
  // Buy tab asks it about the pool's payout to the buyer before asking for any signature.
  {type: "function", name: "canTransfer", stateMutability: "view", inputs: [{name: "token", type: "address"}, {name: "from", type: "address"}, {name: "to", type: "address"}], outputs: [{type: "bool"}]},
] as const;

export const RESERVES_ABI = [
  {type: "function", name: "idleReserve", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "idleCustodyShortfall", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {
    type: "function",
    name: "observeIdleUSDC",
    stateMutability: "view",
    inputs: [],
    outputs: [
      {name: "recorded", type: "uint256"},
      {name: "live", type: "uint256"},
      {name: "shortfall", type: "uint256"},
    ],
  },
  {type: "function", name: "deployedPrincipal", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "deployedTo", stateMutability: "view", inputs: [{name: "tokenId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "totalBackingValue", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "recognizedBackingValue", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "reserveLossExitsLocked", stateMutability: "view", inputs: [], outputs: [{type: "bool"}]},
  {
    type: "function",
    name: "accrualSnapshot",
    stateMutability: "view",
    inputs: [],
    outputs: [
      {
        type: "tuple",
        components: [
          {name: "gross", type: "uint256"},
          {name: "unposted", type: "uint256"},
          {name: "unissued", type: "uint256"},
          {name: "seniorUnissued", type: "uint256"},
          {name: "feeUnissued", type: "uint256"},
          {name: "feeRecipient", type: "address"},
          {name: "accruedThrough", type: "uint64"},
          {name: "enabled", type: "bool"},
          {name: "fresh", type: "bool"},
        ],
      },
    ],
  },
  {
    type: "function",
    name: "accruedDebt",
    stateMutability: "view",
    inputs: [{name: "facilityId", type: "uint256"}],
    outputs: [
      {
        type: "tuple",
        components: [
          {name: "principal", type: "uint256"},
          {name: "interest", type: "uint256"},
          {name: "balanceCeiling", type: "uint256"},
          {name: "accruedThrough", type: "uint64"},
          {name: "nextCapitalization", type: "uint64"},
          {name: "maturity", type: "uint64"},
          {name: "pik", type: "bool"},
          {name: "active", type: "bool"},
          {name: "known", type: "bool"},
        ],
      },
    ],
  },
] as const;

/** Continuous-accrual physical delivery events emitted by ReserveManager (`ReserveAccrualLib.materialize`). */
export const RESERVE_HISTORY_ABI = [
  {
    type: "event",
    name: "AccrualMaterialized",
    anonymous: false,
    inputs: [
      {name: "nonce", type: "uint256", indexed: true},
      {name: "at", type: "uint64", indexed: true},
      {name: "legs", type: "uint8", indexed: false},
      {name: "senior", type: "uint256", indexed: false},
      {name: "fee", type: "uint256", indexed: false},
    ],
  },
] as const;

export const BRIDGE_ABI = [
  {type: "function", name: "totalOriginated", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {
    type: "function",
    name: "facility",
    stateMutability: "view",
    inputs: [{name: "tokenId", type: "uint256"}],
    outputs: [
      {
        type: "tuple",
        components: [
          {name: "classId", type: "uint256"},
          {name: "borrowerId", type: "bytes32"},
          {name: "stateId", type: "bytes32"},
          {name: "principal", type: "uint256"},
          {name: "ltvBps", type: "uint16"},
          {name: "interestRateBps", type: "uint16"},
          {name: "maturity", type: "uint64"},
          {name: "fundingRecipient", type: "address"},
          {name: "paymentInterval", type: "uint64"},
          {name: "nextPaymentDue", type: "uint64"},
          {name: "rateType", type: "uint8"},
          {name: "dayCountConvention", type: "uint8"},
          {name: "renewable", type: "bool"},
          {name: "paymentScheduleHash", type: "bytes32"},
          {name: "rateIndexRef", type: "bytes32"},
          {name: "renewalTermsHash", type: "bytes32"},
          {name: "offchainRef", type: "bytes32"},
          {name: "state", type: "uint8"},
          {name: "pik", type: "bool"},
        ],
      },
    ],
  },
] as const;

/** Facility origination history used to attach each funded token id to its
 * collateral class. Origination alone is not used as the default-rate
 * denominator because a Pending facility may be cancelled before capital moves. */
export const BRIDGE_HISTORY_ABI = [
  {
    type: "event",
    name: "Originated",
    anonymous: false,
    inputs: [
      {name: "tokenId", type: "uint256", indexed: true},
      {name: "classId", type: "uint256", indexed: true},
      {name: "borrowerId", type: "bytes32", indexed: true},
      {name: "termsHash", type: "bytes32", indexed: false},
    ],
  },
] as const;

export const WATERFALL_ABI = [
  {type: "function", name: "protocolFeeBps", stateMutability: "view", inputs: [], outputs: [{type: "uint16"}]},
  {type: "function", name: "originationFeeBps", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint16"}]},
  {type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
] as const;

/** Actual protocol-revenue events. Summing event fields is preferable to reading
 * the fee recipient's current balance, which can be transferred and is therefore
 * not a revenue ledger. */
export const WATERFALL_HISTORY_ABI = [
  {
    type: "event",
    name: "Funded",
    anonymous: false,
    inputs: [
      {name: "tokenId", type: "uint256", indexed: true},
      {name: "recipient", type: "address", indexed: true},
      {name: "principal", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "OriginationFeeCharged",
    anonymous: false,
    inputs: [
      {name: "tokenId", type: "uint256", indexed: true},
      {name: "classId", type: "uint256", indexed: true},
      {name: "fee", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "Distributed",
    anonymous: false,
    inputs: [
      {name: "tokenId", type: "uint256", indexed: true},
      {name: "paymentId", type: "bytes32", indexed: true},
      {name: "payer", type: "address", indexed: true},
      {name: "interest", type: "uint256", indexed: false},
      {name: "principal", type: "uint256", indexed: false},
      {name: "fee", type: "uint256", indexed: false},
      {name: "toVault", type: "uint256", indexed: false},
    ],
  },
] as const;

/** Realized principal write-offs. The `loss` field is already net of principal
 * recovery processed before write-off; the remaining fields identify which
 * capital layer absorbed that loss and are not added again. */
export const DEFAULT_HISTORY_ABI = [
  {
    type: "event",
    name: "LossRealized",
    anonymous: false,
    inputs: [
      {name: "tokenId", type: "uint256", indexed: true},
      {name: "classId", type: "uint256", indexed: true},
      {name: "loss", type: "uint256", indexed: false},
      {name: "curatorAbsorbed", type: "uint256", indexed: false},
      {name: "backstopCovered", type: "uint256", indexed: false},
      {name: "depositorLoss", type: "uint256", indexed: false},
    ],
  },
] as const;

export const ATTESTATION_ORACLE_ABI = [
  {
    type: "function",
    name: "latestValuation",
    stateMutability: "view",
    inputs: [{name: "facilityId", type: "uint256"}],
    outputs: [
      {name: "value", type: "uint256"},
      {name: "asOf", type: "uint64"},
    ],
  },
] as const;

/** CuratorModule: the transparency read plus the curator's own surface on /curators
 *  (per-class approval, posting, headroom and freezes; post and withdraw). */
export const CURATOR_ABI = [
  {
    type: "function",
    name: "poolBalance",
    stateMutability: "view",
    inputs: [{name: "classId", type: "uint256"}],
    outputs: [{type: "uint256"}],
  },
  {type: "function", name: "isApprovedCurator", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}, {name: "curator", type: "address"}], outputs: [{type: "bool"}]},
  {type: "function", name: "postedOf", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}, {name: "curator", type: "address"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "firstLossTarget", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "requiredFirstLoss", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "headroom", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "unresolvedDefaults", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "poolRound", stateMutability: "view", inputs: [{name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "custodyFreezeActive", stateMutability: "view", inputs: [], outputs: [{type: "bool"}]},
  {type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{type: "bool"}]},
  {type: "function", name: "postFirstLoss", stateMutability: "nonpayable", inputs: [{name: "classId", type: "uint256"}, {name: "amount", type: "uint256"}], outputs: []},
  {type: "function", name: "withdrawFirstLoss", stateMutability: "nonpayable", inputs: [{name: "classId", type: "uint256"}, {name: "amount", type: "uint256"}], outputs: []},
  {type: "function", name: "claimClosedRound", stateMutability: "nonpayable", inputs: [{name: "classId", type: "uint256"}, {name: "curator", type: "address"}], outputs: []},
  {type: "event", name: "FirstLossPosted", inputs: [{name: "classId", type: "uint256", indexed: true}, {name: "curator", type: "address", indexed: true}, {name: "amount", type: "uint256", indexed: false}, {name: "shares", type: "uint256", indexed: false}, {name: "round", type: "uint256", indexed: false}]},
  {type: "event", name: "FirstLossWithdrawn", inputs: [{name: "classId", type: "uint256", indexed: true}, {name: "curator", type: "address", indexed: true}, {name: "amount", type: "uint256", indexed: false}, {name: "shares", type: "uint256", indexed: false}, {name: "round", type: "uint256", indexed: false}]},
  ...PROTOCOL_ERRORS,
] as const;

/** The sUSDfr token's points-hook failure event and hook wiring. */
export const VAULT_POINTS_ABI = [
  {
    type: "event",
    name: "PointsHookFailed",
    anonymous: false,
    inputs: [
      {name: "from", type: "address", indexed: true},
      {name: "to", type: "address", indexed: true},
      {name: "value", type: "uint256", indexed: false},
    ],
  },
  {type: "function", name: "pointsModule", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
] as const;

/** The exit-value oracle's wiring views, checked so only Forest Road's oracle qualifies a market. */
export const ORACLE_WIRING_ABI = [
  {type: "function", name: "vault", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "controller", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "loanToken", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "ONE_SHARE", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
] as const;

/** The ComplianceRegistry views that decide whether an owner may be credited at all. */
export const OWNER_STATUS_ABI = [
  {
    type: "function",
    name: "isProtocolExempt",
    stateMutability: "view",
    inputs: [{name: "module", type: "address"}],
    outputs: [{type: "bool"}],
  },
  {
    type: "function",
    name: "isJurisdictionBlocked",
    stateMutability: "view",
    inputs: [{name: "account", type: "address"}],
    outputs: [{type: "bool"}],
  },
] as const;

/** PointsModule rate-epoch history: rebuilds the forward-only epochs the share formula integrates. */
export const POINTS_HISTORY_ABI = [
  {
    type: "event",
    name: "RateEpochAppended",
    anonymous: false,
    inputs: [
      {name: "index", type: "uint256", indexed: true},
      {name: "ratePerUnitDay", type: "uint256", indexed: false},
      {name: "usdfrMultBps", type: "uint32", indexed: false},
      {name: "curatorMultBps", type: "uint32", indexed: false},
    ],
  },
] as const;

export const POINTS_ABI = [
  {type: "function", name: "pointsOfWallet", stateMutability: "view", inputs: [{name: "wallet", type: "address"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "pointsBreakdown", stateMutability: "view", inputs: [{name: "wallet", type: "address"}], outputs: [{name: "fromShares", type: "uint256"}, {name: "fromUSDfr", type: "uint256"}, {name: "fromCurator", type: "uint256"}]},
  {type: "function", name: "trackedBalances", stateMutability: "view", inputs: [{name: "wallet", type: "address"}], outputs: [{name: "shares", type: "uint256"}, {name: "usdfr", type: "uint256"}]},
  {type: "function", name: "curatorTracked", stateMutability: "view", inputs: [{name: "wallet", type: "address"}, {name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "curatorPointsInClass", stateMutability: "view", inputs: [{name: "wallet", type: "address"}, {name: "classId", type: "uint256"}], outputs: [{type: "uint256"}]},
  {type: "function", name: "curatorFreezeStatus", stateMutability: "view", inputs: [{name: "wallet", type: "address"}, {name: "classId", type: "uint256"}], outputs: [{name: "frozen", type: "bool"}, {name: "frozenAt", type: "uint64"}]},
  {type: "function", name: "ratePerUnitDay", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "usdfrMultiplierBps", stateMutability: "view", inputs: [], outputs: [{type: "uint32"}]},
  {type: "function", name: "curatorMultiplierBps", stateMutability: "view", inputs: [], outputs: [{type: "uint32"}]},
  {type: "function", name: "rateEpochCount", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "reconcile", stateMutability: "nonpayable", inputs: [{name: "wallet", type: "address"}], outputs: []},
  ...PROTOCOL_ERRORS,
] as const;

export const SGROVE_ABI = [
  {type: "function", name: "coverageCapacity", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {type: "function", name: "coverageReserve", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
] as const;

export const REGISTRY_ABI = [
  {type: "function", name: "totalBookExposure", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {
    type: "function",
    name: "classParams",
    stateMutability: "view",
    inputs: [{name: "classId", type: "uint256"}],
    outputs: [
      {
        type: "tuple",
        components: [
          {name: "name", type: "string"},
          {name: "model", type: "uint8"},
          {name: "active", type: "bool"},
          {name: "maxLtvBps", type: "uint16"},
          {name: "maxMaturity", type: "uint64"},
          {name: "concentrationLimitBps", type: "uint16"},
          {name: "marginCallLtvBps", type: "uint16"},
          {name: "liquidationLtvBps", type: "uint16"},
          {name: "maxMarkAge", type: "uint64"},
        ],
      },
    ],
  },
] as const;

/** YieldNetworkVault events and views used for lossless active-share points replay and verification. */
export const YN_POINTS_ABI = [
  {
    type: "event",
    name: "Deposited",
    anonymous: false,
    inputs: [
      {name: "depositor", type: "address", indexed: true},
      {name: "usdcIn", type: "uint256", indexed: false},
      {name: "usdfrMinted", type: "uint256", indexed: false},
      {name: "sharesOut", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "WithdrawalRequested",
    anonymous: false,
    inputs: [
      {name: "owner", type: "address", indexed: true},
      {name: "queueRequestId", type: "uint256", indexed: true},
      {name: "shares", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "DustWithdrawnAsSUSDfr",
    anonymous: false,
    inputs: [
      {name: "owner", type: "address", indexed: true},
      {name: "sharesOut", type: "uint256", indexed: false},
      {name: "surplusSharesSkimmed", type: "uint256", indexed: false},
    ],
  },
  {
    type: "event",
    name: "SurplusSharesRetained",
    anonymous: false,
    inputs: [
      {name: "account", type: "address", indexed: true},
      {name: "surplusUsdfr18", type: "uint256", indexed: false},
      {name: "surplusShares", type: "uint256", indexed: false},
      {name: "settlementRate", type: "uint256", indexed: false},
    ],
  },
  {type: "function", name: "usdc", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "usdfr", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "susdfr", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "controller", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "queue", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "compliance", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "reserves", stateMutability: "view", inputs: [], outputs: [{type: "address"}]},
  {type: "function", name: "totalActiveShares", stateMutability: "view", inputs: [], outputs: [{type: "uint256"}]},
  {
    type: "function",
    name: "users",
    stateMutability: "view",
    inputs: [{name: "account", type: "address"}],
    outputs: [
      {name: "activeShares", type: "uint256"},
      {name: "activePrincipal18", type: "uint256"},
      {name: "depositedBasis18", type: "uint256"},
      {name: "floorFactorPaid", type: "uint256"},
      {name: "yieldIndexPaid", type: "int256"},
      {name: "cumReq18", type: "uint256"},
      {name: "cumActSigned18", type: "int256"},
      {name: "claimedShortfall18", type: "uint256"},
      {name: "settledSurplus18", type: "uint256"},
      {name: "owedUsdcSnapshot", type: "uint256"},
      {name: "countedUnsettled", type: "bool"},
      {name: "programSettled", type: "bool"},
    ],
  },
] as const;
