// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ReserveAccrualStorageLib} from "../../src/libraries/ReserveAccrualStorageLib.sol";
import {ReleaseHistoryMonitorLib} from "../../src/libraries/ReleaseHistoryMonitorLib.sol";

import {AssessedImpairmentSource} from "../../src/AssessedImpairmentSource.sol";
import {AttestationOracle} from "../../src/AttestationOracle.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {CollateralRegistry} from "../../src/CollateralRegistry.sol";
import {CommitmentLedger} from "../../src/CommitmentLedger.sol";
import {ComplianceRegistry} from "../../src/ComplianceRegistry.sol";
import {CuratorModule} from "../../src/CuratorModule.sol";
import {DefaultReliefLib} from "../../src/libraries/DefaultReliefLib.sol";
import {SettlementLiquidityLib} from "../../src/libraries/SettlementLiquidityLib.sol";
import {LossProtectionLib} from "../../src/libraries/LossProtectionLib.sol";
import {BridgeFundingLib} from "../../src/libraries/BridgeFundingLib.sol";
import {PastDueReliefIndex} from "../../src/libraries/PastDueReliefIndex.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {MintRedeemController} from "../../src/MintRedeemController.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {RecoveryTopUpDistributor} from "../../src/RecoveryTopUpDistributor.sol";
import {RedemptionQueue} from "../../src/RedemptionQueue.sol";
import {ReserveManager} from "../../src/ReserveManager.sol";
import {SGrove} from "../../src/SGrove.sol";
import {USDfr} from "../../src/USDfr.sol";
import {WaterfallEngine} from "../../src/WaterfallEngine.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";

import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {AccrualBook} from "../../src/libraries/AccrualBook.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {AccrualSchedule} from "../../src/libraries/AccrualSchedule.sol";
import {AccrualSegments} from "../../src/libraries/AccrualSegments.sol";
import {BridgeMixedInterestLib} from "../../src/libraries/BridgeMixedInterestLib.sol";
import {BorrowerPayoutLib} from "../../src/libraries/BorrowerPayoutLib.sol";
import {VaultAccrualLib} from "../../src/libraries/VaultAccrualLib.sol";
import {YieldNetworkVaultMath} from "../../src/partners/YieldNetworkVaultMath.sol";
import {BestExecutionRouter} from "../../src/structured/BestExecutionRouter.sol";
import {CowOrderEscrow} from "../../src/structured/CowOrderEscrow.sol";
import {EquityCarryOracle} from "../../src/structured/EquityCarryOracle.sol";
import {EquityCarryVaultMath} from "../../src/structured/EquityCarryVaultMath.sol";
import {AtomicDvPRoute} from "../../src/structured/routes/AtomicDvPRoute.sol";
import {CurveStableSwapNgAdapter} from "../../src/structured/adapters/CurveStableSwapNgAdapter.sol";
import {UniswapV3DexSwapAdapter} from "../../src/structured/adapters/UniswapV3DexSwapAdapter.sol";
import {UniswapV4DexSwapAdapter, V4PoolKey} from "../../src/structured/adapters/UniswapV4DexSwapAdapter.sol";

/// @dev Compiler-visible probe for ReserveManager's ERC-7201 storage root. Production contracts
///      intentionally hold this struct at a namespaced assembly slot, which makes their ordinary
///      `forge inspect ... storage-layout` output empty. Declaring the exact production type as a
///      conventional state variable forces solc to emit its member slots and offsets.
contract StorageLayoutAggregateProbe {
    ReleaseHistoryMonitorLib.State internal releaseHistoryMonitorState;
    ReserveAccrualStorageLib.Identity internal accrualIdentity;
    ReserveAccrualStorageLib.Rounding internal accrualRounding;
    ReserveAccrualStorageLib.Migration internal accrualMigration;
    ReserveAccrualStorageLib.State internal accrualReserveState;

    AssessedImpairmentSource.AssessmentStorage internal assessmentStorage;
    AttestationOracle.OracleStorage internal oracleStorage;
    AttestationOracle.Record internal oracleRecord;
    ClaimBridge.BridgeStorage internal bridgeStorage;
    ClaimBridge.Facility internal facility;
    CollateralRegistry.RegistryStorage internal registryStorage;
    CommitmentLedger.CommitmentLedgerStorage internal commitmentLedgerStorage;
    CommitmentLedger.Entry internal commitmentEntry;
    ComplianceRegistry.ComplianceStorage internal complianceStorage;
    CuratorModule.ClassPool internal classPool;
    // AUDIT FIX (SWEEP-4 S4-R1). The closed-round residual-claim snapshot.
    CuratorModule.ClosedRound internal closedRound;
    CuratorModule.CuratorStake internal curatorStake;
    CuratorModule.CuratorStorage internal curatorStorage;
    DefaultReliefLib.State internal perLoanReliefState;
    SettlementLiquidityLib.State internal settlementLiquidityState;
    SettlementLiquidityLib.Checkpoint internal settlementLiquidityCheckpoint;
    LossProtectionLib.State internal lossProtectionState;
    BridgeFundingLib.State internal bridgeFundingState;
    PastDueReliefIndex.Book internal perLoanReliefBook;
    PastDueReliefIndex.Totals internal perLoanReliefTotals;
    PastDueReliefIndex.Episode internal perLoanReliefEpisode;
    PointsModule.BscPointsCheckpoint internal bscPointsCheckpoint;
    DefaultManager.DefaultStorage internal defaultStorage;
    // AUDIT FIX (SWEEP-3 S3-F3). The per-facility delinquent payment episode's relief clock.
    DefaultManager.ReliefEpisode internal reliefEpisode;
    MintRedeemController.ControllerStorage internal controllerStorage;
    PointsModule.PointsStorage internal pointsStorage;
    PointsModule.Position internal position;
    PointsModule.RateEpoch internal rateEpoch;
    RecoveryTopUpDistributor.DistributorStorage internal distributorStorage;
    RecoveryTopUpDistributor.Round internal round;
    RedemptionQueue.QueueStorage internal queueStorage;
    RedemptionQueue.Request internal request;
    ReserveManager.ReserveStorage internal reserveStorage;
    SGrove.SGroveStorage internal sGroveStorage;
    SGrove.Unbond internal unbond;
    USDfr.USDfrStorage internal usdfrStorage;
    WaterfallEngine.WaterfallStorage internal waterfallStorage;
    // ADDED 2026-09-09 with PIK. `pikCursor` is a mapping value inside the namespaced struct, so
    // solc never emits its members from `waterfallStorage` alone and the source-side check reported
    // it as newly reachable and unprobed. It occupies one slot: uint64 + uint16 + uint176 = 256.
    WaterfallEngine.PikCursor internal pikCursor;
    ICollateralRegistry.ClassParams internal classParams;
    SUSDfr.SUSDfrStorage internal sUsdfrStorage;

    // Continuous-accrual namespaces and every reachable storage struct.
    IContinuousAccrual.Delivery internal continuousDelivery;
    IContinuousAccrual.Modules internal continuousModules;
    IContinuousAccrual.PricingState internal continuousPricing;
    IContinuousAccrual.Snapshot internal continuousSnapshot;
    AccrualBook.Book internal accrualBook;
    AccrualBook.Clock internal accrualClock;
    AccrualBook.Entry internal accrualEntry;
    AccrualBook.Group internal accrualGroup;
    AccrualLoans.Loan internal accrualLoan;
    AccrualLoans.State internal accrualLoanState;
    AccrualSchedule.Event internal accrualEvent;
    AccrualSchedule.Heap internal accrualHeap;
    AccrualSegments.Terms internal accrualTerms;
    BridgeMixedInterestLib.InterestLegTerms internal mixedInterestTerms;
    BridgeMixedInterestLib.PendingAmendment internal mixedPendingAmendment;
    BridgeMixedInterestLib.State internal mixedInterestState;
    BorrowerPayoutLib.PayoutStorage internal borrowerPayoutStorage;
    VaultAccrualLib.State internal accrualVaultState;
    YieldNetworkVaultMath.Layout internal ynLayout;
    YieldNetworkVaultMath.LossEvent internal ynLossEvent;
    YieldNetworkVaultMath.UserAccount internal ynUserAccount;
    YieldNetworkVaultMath.WithdrawalRecord internal ynWithdrawalRecord;
    BestExecutionRouter.Layout internal ecvRouterLayout;
    BestExecutionRouter.RouteEntry internal ecvRouterRouteEntry;
    CowOrderEscrow.Layout internal ecvCowEscrowLayout;
    EquityCarryOracle.Layout internal ecvOracleLayout;
    EquityCarryVaultMath.CowOrder internal ecvCowOrder;
    EquityCarryVaultMath.DepositBucketEpoch internal ecvDepositBucketEpoch;
    EquityCarryVaultMath.DepositEpoch internal ecvDepositEpoch;
    EquityCarryVaultMath.Layout internal ecvLayout;
    EquityCarryVaultMath.ModuleBindings internal ecvModuleBindings;
    EquityCarryVaultMath.QueuePosition internal ecvQueuePosition;
    EquityCarryVaultMath.RedeemBucketEpoch internal ecvRedeemBucketEpoch;
    EquityCarryVaultMath.RedeemEpoch internal ecvRedeemEpoch;
    AtomicDvPRoute.Layout internal ecvAtomicDvPLayout;
    CurveStableSwapNgAdapter.Layout internal ecvCurveAdapterLayout;
    CurveStableSwapNgAdapter.CurvePoolEntry internal ecvCurvePoolEntry;
    UniswapV3DexSwapAdapter.Layout internal ecvUniV3AdapterLayout;
    UniswapV3DexSwapAdapter.RoutePath internal ecvUniV3RoutePath;
    UniswapV4DexSwapAdapter.Layout internal ecvUniV4AdapterLayout;
    UniswapV4DexSwapAdapter.V4RoutePath internal ecvUniV4RoutePath;
    V4PoolKey internal ecvUniV4PoolKey;
}
