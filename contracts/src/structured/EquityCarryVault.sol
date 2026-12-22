// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRulesUpgradeable} from
    "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultBucketLib} from "./EquityCarryVaultBucketLib.sol";
import {EquityCarryVaultCowLib} from "./EquityCarryVaultCowLib.sol";
import {EquityCarryVaultLogic} from "./EquityCarryVaultLogic.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {EquityCarryVaultRedeemLib} from "./EquityCarryVaultRedeemLib.sol";
import {SplitLeg} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IEquityCarryVaultEventsErrors} from "./interfaces/IEquityCarryVaultEventsErrors.sol";
import {IMorphoBlue} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVault
/// @notice Forest Road-owned Ethereum Mainnet quarterly-liquidity async-epoch equity-carry vault
///         deployed behind a UUPS `ERC1967Proxy` whose `UPGRADER_ROLE` is isolated to the 5-day
///         `ForestRoadTimelock` (`_setRoleAdmin(UPGRADER_ROLE, UPGRADER_ROLE)`).
/// @dev Accepts canonical USDC via an ERC-7540-inspired asynchronous epoch queue, acquires `sUSDfr`
///      via `BestExecutionRouter` (automatically selecting the best option across Primary 1:1 Mint+Stake
///      vs. Secondary DEXs or a provably-better split), supplies `sUSDfr` collateral on Morpho Blue
///      (`sUSDfr/USDC`, 86% LLTV), borrows USDC within strict LTV ceilings (`<= 75%`), and
///      allocates borrowed proceeds into the vault's target asset (`QQQx`, `SPYx`, or a Sentora ERC-4626
///      vault) via `BestExecutionRouter` (comparing Atomic OTC DvP, Secondary DEXs, and ERC-4626 routes).
///      All module bindings and mutable state live exclusively in ERC-7201 namespaced storage so future
///      5-day timelocked UUPS upgrades can add multi-venue borrow markets (e.g. Morpho curators / Euler)
///      or additional tokenized equity venues without migrating holders or breaking Pendle/DeFi integrations.
///
///      REGULATORY NOTICE (`CLAUDE.md` Directive 6): Nothing in this contract represents USDfr,
///      sUSDfr, QQQx, SPYx, or shares of this vault as non-securities. Token characterization and
///      eligibility are matters for counsel and definitive legal agreements.
contract EquityCarryVault is
    Initializable,
    ERC20Upgradeable,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable,
    UUPSUpgradeable,
    IEquityCarryVaultEventsErrors
{
    // ── Roles ────────────────────────────────────────────────────────────
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    bytes32 public constant COMPLIANCE_ROLE = keccak256("COMPLIANCE_ROLE");

    uint256 internal constant WAD = EquityCarryVaultMath.WAD;

    // ── Errors ───────────────────────────────────────────────────────────
    error ECV_ZeroAddress();
    error ECV_ZeroAmount();
    error ECV_NotAContract(address target);
    error ECV_InvalidDecimals(address token, uint8 expected, uint8 actual);
    error ECV_InvalidProtocolBinding();
    error ECV_VaultNotKycAllowed();
    error ECV_TransferToVaultForbidden();
    error ECV_SanctionedAddress(address account);
    error ECV_NotAllowlisted(address account);
    error ECV_BatchSizeMismatch(uint256 expected, uint256 actual);
    error ECV_UnauthorizedPauseCaller(address caller);

    modifier onlyAdmin() {
        _requireAdmin();
        _;
    }

    modifier onlyOperator() {
        _requireOperator();
        _;
    }

    modifier onlyCompliance() {
        _requireCompliance();
        _;
    }

    function _requireAdmin() internal view {
        _checkRole(DEFAULT_ADMIN_ROLE);
    }

    function _requireOperator() internal view {
        _checkRole(OPERATOR_ROLE);
    }

    function _requireCompliance() internal view {
        _checkRole(COMPLIANCE_ROLE);
    }

    function _requireOperatorOrGuardian() internal view {
        _requireEitherRole(OPERATOR_ROLE, GUARDIAN_ROLE);
    }

    function _s() private pure returns (EquityCarryVaultMath.Layout storage) {
        return EquityCarryVaultMath.vaultStorage();
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Initializes the UUPS proxy instance behind `ERC1967Proxy`.
    /// @dev Isolates `UPGRADER_ROLE` (`ForestRoadTimelock`) as its own role admin so `DEFAULT_ADMIN_ROLE`
    ///      (`TreasurySafe`) cannot grant itself upgrade authority or bypass the 5-day governance delay.
    function initialize(InitParams calldata p) external initializer {
        EquityCarryVaultMath.initStorage(p);

        __ERC20_init(p.name, p.symbol);
        __AccessControlDefaultAdminRules_init(2 days, p.initialAdmin);
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        _setRoleAdmin(UPGRADER_ROLE, UPGRADER_ROLE);
        _grantRole(UPGRADER_ROLE, p.upgrader);
        _grantRole(OPERATOR_ROLE, p.operator);
        _grantRole(GUARDIAN_ROLE, p.guardian);
        _grantRole(COMPLIANCE_ROLE, p.complianceAdmin);
    }

    // ── Canonical Module Views (ERC-7201 Storage Backed for UUPS) ────────

    function usdc() external view returns (IERC20) {
        return IERC20(_addr(0));
    }

    function usdfr() external view returns (IERC20) {
        return IERC20(_addr(1));
    }

    function susdfr() external view returns (IsUSDfr) {
        return IsUSDfr(_addr(2));
    }

    function controller() external view returns (IMintRedeemController) {
        return IMintRedeemController(_addr(3));
    }

    function queue() external view returns (IRedemptionQueue) {
        return IRedemptionQueue(_addr(4));
    }

    function compliance() external view returns (IComplianceRegistry) {
        return IComplianceRegistry(_addr(5));
    }

    function morpho() external view returns (IMorphoBlue) {
        return IMorphoBlue(_addr(6));
    }

    function morphoMarketId() external view returns (bytes32) {
        return bytes32(_metric(21));
    }

    function targetAsset() external view returns (IERC20) {
        return IERC20(_addr(7));
    }

    function router() external view returns (BestExecutionRouter) {
        return BestExecutionRouter(_addr(8));
    }

    function cowOrderEscrow() external view returns (address) {
        return _addr(9);
    }

    function secondaryUsdfrRoute() external view returns (address) {
        return _addr(10);
    }

    function bucketEpoch(bool isRedeem, uint256 epochId)
        external
        view
        returns (uint256 kycInput, uint256 dexInput, uint256 kycOutput, uint256 dexOutput, bool completed)
    {
        return _queryBucket(isRedeem ? 1 : 0, epochId);
    }

    function effectiveDepositBuckets(uint256 epochId)
        external
        view
        returns (uint256 effectiveKycUsdc, uint256 effectiveDexUsdc, bool isLegacyUnbucketed)
    {
        (effectiveKycUsdc, effectiveDexUsdc,,, isLegacyUnbucketed) = _queryBucket(2, epochId);
    }

    // ── View Surface ─────────────────────────────────────────────────────

    function oracle() external view returns (IEquityCarryOracle) {
        return IEquityCarryOracle(_addr(11));
    }

    function pendingOracleRotation() external view returns (address pendingOracle, uint64 eta) {
        return (address(uint160(_metric(24))), uint64(_metric(25)));
    }

    function trackedPositions()
        external
        view
        returns (uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance)
    {
        return (_metric(28), _metric(29), _metric(30), _metric(31));
    }

    function activeIdleUsdc() external view returns (uint256) {
        return _metric(0);
    }

    function activeNetAssetValueUsdc() external view returns (uint256) {
        return _metric(1);
    }

    function activeGrossAndDebtUsdc() external view returns (uint256 grossUsdc, uint256 debtUsdc) {
        return EquityCarryVaultLogic.activeGrossAndDebtUsdc();
    }

    function navPerShareWad() external view returns (uint256) {
        return _metric(2);
    }

    function currentDepositEpoch() external view returns (uint256) {
        return _u256(0);
    }

    function currentRedeemEpoch() external view returns (uint256) {
        return _u256(1);
    }

    function depositEpoch(uint256 epochId) external view returns (EquityCarryVaultMath.DepositEpoch memory) {
        return _s().depositEpochs[epochId];
    }

    function redeemEpoch(uint256 epochId) external view returns (EquityCarryVaultMath.RedeemEpoch memory) {
        return _s().redeemEpochs[epochId];
    }

    function pendingDepositRequest(uint256 epochId, address owner) external view returns (uint256) {
        return _userEpoch(0, epochId, owner);
    }

    function pendingRedeemRequest(uint256 epochId, address owner) external view returns (uint256) {
        return _userEpoch(1, epochId, owner);
    }

    function claimableDepositShares(uint256 epochId, address owner) external view returns (uint256) {
        return _userEpoch(2, epochId, owner);
    }

    function claimableRedeemUsdc(uint256 epochId, address owner) external view returns (uint256) {
        return _userEpoch(3, epochId, owner);
    }

    /// @notice Returns unclaimed redeemed shares in a finalized (`Claimable`) epoch, remaining
    ///         non-zero even when pro-rata USDC floors to 0 so dust claimants can discover and
    ///         settle zero-payout claims cleanly.
    function claimableRedeemShares(uint256 epochId, address account) external view returns (uint256) {
        return _userEpoch(4, epochId, account);
    }

    function isDepositorAllowed(address account) external view returns (bool) {
        return _userEpoch(5, 0, account) != 0;
    }

    function distributorOf(address account) external view returns (address) {
        return address(uint160(_userEpoch(6, 0, account)));
    }

    function highWaterMarkWad() external view returns (uint256) {
        return _u256(2);
    }

    function tvlCapUsdc() external view returns (uint256) {
        return _u256(3);
    }

    function depositsPaused() external view returns (bool) {
        return _metric(22) != 0;
    }

    function allowlistEnabled() external view returns (bool) {
        return _metric(23) != 0;
    }

    function totalQueuedSusdfrShares() external view returns (uint256) {
        return _u256(4);
    }

    function feeRecipients() external view returns (address protocolRecipient, address distributorRecipient) {
        return (address(uint160(_metric(26))), address(uint160(_metric(27))));
    }

    function riskConfig()
        external
        view
        returns (
            uint16 targetLtvBps,
            uint16 maxOpenLtvBps,
            uint16 rebalanceTriggerLtvBps,
            uint16 emergencyDeleverageLtvBps,
            uint16 minBufferBps,
            uint16 maxSlippageBps,
            uint16 maxOpenBorrowRateBps
        )
    {
        EquityCarryVaultMath.Layout storage s = _s();
        return (
            s.targetLtvBps,
            s.maxOpenLtvBps,
            s.rebalanceTriggerLtvBps,
            s.emergencyDeleverageLtvBps,
            s.minBufferBps,
            s.maxSlippageBps,
            s.maxOpenBorrowRateBps
        );
    }

    // ── Asynchronous Epoch Deposit Flow ──────────────────────────────────

    function requestDeposit(uint256 assetsUsdc, address receiver) external nonReentrant returns (uint256 epochId) {
        return EquityCarryVaultRedeemLib.executeRequestDeposit(assetsUsdc, receiver);
    }

    function cancelDepositRequest() external nonReentrant returns (uint256 refundedUsdc) {
        return EquityCarryVaultRedeemLib.executeCancelDeposit();
    }

    function settleDepositEpochAndDeploy(
        uint256 maxBorrowUsdc,
        uint256 minSusdfrOut,
        uint256 minTargetOut,
        bytes[] calldata susdfrRouteData,
        bytes[] calldata targetRouteData
    ) external onlyOperator nonReentrant returns (uint256 epochId, uint256 sharesMinted) {
        _prepareSettle();
        (epochId, sharesMinted) = EquityCarryVaultRedeemLib.settleSingleAndDeploy(
            maxBorrowUsdc, minSusdfrOut, minTargetOut, susdfrRouteData, targetRouteData
        );
        _mint(address(this), sharesMinted);
    }

    function settleDepositEpochAndDeploySplit(EquityCarryVaultLogic.SplitDeployParams calldata p)
        external
        onlyOperator
        nonReentrant
        returns (uint256 epochId, uint256 sharesMinted)
    {
        _prepareSettle();
        (epochId, sharesMinted) = EquityCarryVaultRedeemLib.settleSplitAndDeploy(p);
        _mint(address(this), sharesMinted);
    }

    function settleDepositEpochBuckets(
        uint256 expectedBatchUsdc,
        uint256 maxBorrowUsdc,
        uint256 minKycSusdfrOut,
        uint256 minDexSusdfrOut,
        uint256 minTargetOut,
        bool deferDexBucket
    ) external onlyOperator nonReentrant returns (uint256 epochId, uint256 sharesMinted) {
        _prepareSettle();
        (epochId, sharesMinted) = EquityCarryVaultRedeemLib.settleBucketsAndDeploy(
            expectedBatchUsdc, maxBorrowUsdc, minKycSusdfrOut, minDexSusdfrOut, minTargetOut, deferDexBucket
        );
        _mint(address(this), sharesMinted);
    }

    /// @notice Executes a staged / TWAP target-asset buy tranche (`OPERATOR_ROLE`, Open epoch only),
    ///         drawing just-in-time Morpho Blue USDC borrow headroom against tracked `sUSDfr` collateral
    ///         and routing through `BestExecutionRouter` (single-best or provably-optimal split).
    function deployTargetTranche(
        uint256 borrowUsdc,
        uint256 minTargetOut,
        SplitLeg[] calldata targetSplitLegs,
        bytes[] calldata targetRouteData
    ) external onlyOperator nonReentrant returns (uint256 targetAcquired) {
        return EquityCarryVaultLogic.deployTargetTranche(borrowUsdc, minTargetOut, targetSplitLegs, targetRouteData);
    }

    // ── Vault-Native CoW Protocol Asynchronous Intent & TWAP Execution ───

    /// @notice Opens a single fill-or-kill CoW BUY (`numParts == 1`) or `ComposableCoW` multi-part
    ///         TWAP BUY (`numParts in [2..24]`) funded by a JIT Morpho Blue borrow (`OPERATOR_ROLE`, `Open` epoch).
    function openCowTargetBuy(
        uint256 borrowUsdc,
        uint256 minTargetOut,
        uint32 partDuration,
        uint16 numParts,
        bytes32 appData
    ) external onlyOperator nonReentrant returns (bytes32 orderId) {
        return EquityCarryVaultCowLib.openCowTargetBuy(
            borrowUsdc, minTargetOut, uint256(partDuration) | (uint256(numParts) << 32), appData
        );
    }

    /// @notice Opens a single CoW SELL (`numParts == 1`) or `ComposableCoW` TWAP SELL (`numParts in [2..24]`)
    ///         during `Unwinding` (`OPERATOR_ROLE`) or `Open` LTV/rate deleveraging (`OPERATOR_ROLE | GUARDIAN_ROLE`).
    function openCowTargetSell(
        uint256 targetToSell,
        uint256 minUsdcOut,
        uint32 partDuration,
        uint16 numParts,
        bool repayMorphoOnSettle,
        bytes32 appData
    ) external nonReentrant returns (bytes32 orderId) {
        return EquityCarryVaultCowLib.openCowTargetSell(
            msg.sender,
            targetToSell,
            minUsdcOut,
            uint256(partDuration) | (uint256(numParts) << 32),
            repayMorphoOnSettle,
            appData
        );
    }

    /// @notice Settles a filled CoW order/TWAP or cancels an unfilled/partially-filled order
    ///         (`DEFAULT_ADMIN_ROLE | OPERATOR_ROLE | GUARDIAN_ROLE`).
    function reconcileCowOrder(bool cancelIfUnfilled)
        external
        nonReentrant
        returns (bool fullyFilled, uint256 usdcRepaid, uint256 targetCredited)
    {
        return EquityCarryVaultCowLib.reconcileCowOrder(msg.sender, cancelIfUnfilled);
    }

    /// @notice Binds, rotates, or clears (`address(0)`) the isolated `CowOrderEscrow` (`DEFAULT_ADMIN_ROLE`).
    function setCowOrderEscrow(address newEscrow) external onlyAdmin nonReentrant {
        EquityCarryVaultCowLib.setCowOrderEscrow(newEscrow);
    }

    function claimDeposit(uint256 epochId, address receiver) external nonReentrant returns (uint256 shares) {
        shares = EquityCarryVaultMath.recordClaimDeposit(epochId, msg.sender, receiver);
        _transfer(address(this), receiver, shares);
    }

    function requestRedeemUnclaimed(uint256 depositEpochId)
        external
        nonReentrant
        returns (uint256 redeemEpochId, uint256 shares)
    {
        return EquityCarryVaultMath.recordRequestRedeemUnclaimed(depositEpochId, msg.sender);
    }

    // ── Continuous Health & Borrow-Rate Inversion Rebalance ──────────────

    function rebalanceLtv(
        uint256 targetToSell,
        uint256 idleUsdcToUse,
        uint256 minUsdcOut,
        bytes[] calldata targetRouteData
    ) external nonReentrant returns (uint256 usdcRepaid) {
        _requireOperatorOrGuardian();
        return EquityCarryVaultLogic.rebalanceLtv(msg.sender, targetToSell, idleUsdcToUse, minUsdcOut, targetRouteData);
    }

    // ── Quarterly Asynchronous Redemption State Machine ──────────────────

    function requestRedeem(uint256 shares) external nonReentrant returns (uint256 epochId) {
        epochId = EquityCarryVaultMath.recordRequestRedeem(msg.sender, shares);
        _transfer(msg.sender, address(this), shares);
    }

    function startRedeemEpochUnwind() external onlyOperator nonReentrant returns (uint256 epochId) {
        _crystallizeFees();
        return EquityCarryVaultRedeemLib.startRedeemEpochUnwind();
    }

    function unwindTargetForEpoch(
        uint256 targetToSell,
        uint256 minUsdcOut,
        bool repayAllProceeds,
        SplitLeg[] calldata splitLegs,
        bytes[] calldata routeDataList
    ) external onlyOperator nonReentrant returns (uint256 usdcReceived, uint256 morphoRepaid) {
        return EquityCarryVaultRedeemLib.unwindTargetForEpoch(
            targetToSell, minUsdcOut, repayAllProceeds, splitLegs, routeDataList
        );
    }

    function repayMorphoFromIdle(uint256 maxUsdcToRepay) external nonReentrant returns (uint256 usdcRepaid) {
        _requireOperatorOrGuardian();
        return EquityCarryVaultLogic.repayMorphoFromIdle(maxUsdcToRepay);
    }

    function withdrawMorphoCollateral(uint256 susdfrShares) external onlyOperator nonReentrant {
        EquityCarryVaultRedeemLib.withdrawMorphoCollateral(susdfrShares);
    }

    function exitSUSDfrViaBestDex(uint256 susdfrShares, uint256 minUsdcOut, bytes[] calldata susdfrRouteData)
        external
        onlyOperator
        nonReentrant
        returns (uint256 usdcReceived)
    {
        return EquityCarryVaultRedeemLib.exitSUSDfrViaBestDex(susdfrShares, minUsdcOut, susdfrRouteData);
    }

    function queueSUSDfrRedemption(uint256 susdfrShares)
        external
        onlyOperator
        nonReentrant
        returns (uint256 queueRequestId)
    {
        return EquityCarryVaultRedeemLib.queueSUSDfrRedemption(susdfrShares);
    }

    function claimQueuedSUSDfrRedemption(uint256 queueRequestId, bool redeemNow, uint256 minUsdcOut, uint256 deadline)
        external
        onlyOperator
        nonReentrant
        returns (uint256 usdfrClaimed, uint256 usdcReceived)
    {
        return EquityCarryVaultRedeemLib.claimQueuedSUSDfrRedemption(queueRequestId, redeemNow, minUsdcOut, deadline);
    }

    function redeemIdleUsdfr(uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline)
        external
        onlyOperator
        nonReentrant
        returns (uint256 usdfrBurned, uint256 usdcReceived)
    {
        return _convertUsdfr(false, usdfrAmount, minUsdcOut, deadline);
    }

    function sellIdleUsdfrViaDex(uint256 usdfrAmount, uint256 minUsdcOut)
        external
        onlyOperator
        nonReentrant
        returns (uint256 usdfrSold, uint256 usdcReceived)
    {
        return _convertUsdfr(true, usdfrAmount, minUsdcOut, 0);
    }

    function setSecondaryUsdfrRoute(address newRoute) external onlyAdmin nonReentrant {
        EquityCarryVaultRedeemLib.setSecondaryUsdfrRoute(newRoute);
    }

    function reclassifyRevoked(bool isRedeem, uint256 epochId, address account) external returns (uint256 moved) {
        return EquityCarryVaultBucketLib.reclassifyRevoked(isRedeem, epochId, account);
    }

    /// @notice Zero-dilution buyout of sub-$100 unroutable/unqueueable tracked non-USDC dust during
    ///         `Unwinding` once Morpho debt, collateral, and queue positions are zero (`CRV-ECV-UUPS-02`).
    function buyoutUnwindDust(address recipient) external onlyOperator nonReentrant returns (uint256 usdcPaid) {
        return EquityCarryVaultRedeemLib.buyoutUnwindDust(recipient);
    }

    function finalizeRedeemEpoch() external onlyOperator nonReentrant returns (uint256 epochId) {
        (address protoRec, uint256 protoShares, address distRec, uint256 distShares) =
            EquityCarryVaultRedeemLib.sweepAndPrepareCrystallize();
        _mintFees(protoRec, protoShares, distRec, distShares);
        uint256 burnedShares;
        (epochId, burnedShares,) = EquityCarryVaultRedeemLib.prepareFinalizeRedeemEpoch();
        _burn(address(this), burnedShares);
    }

    function claimRedeem(uint256 epochId, address receiver) external nonReentrant returns (uint256 usdcPaid) {
        return EquityCarryVaultRedeemLib.executeClaimRedeem(epochId, receiver);
    }

    // ── Governance, Oracle Rotation & Asset Accounting Administration ────

    /// @notice Governance-only manual fee crystallization (`M-2`): eliminates permissionless spot-peak
    ///         performance-fee harvesting while automatic crystallization continues on epoch events.
    function crystallizeFees() external onlyAdmin nonReentrant {
        _crystallizeFees();
    }

    function syncTrackedBalances() external onlyOperator nonReentrant {
        EquityCarryVaultLogic.syncTrackedBalances();
    }

    function adoptTargetRebase(uint256 exactDelta) external onlyAdmin nonReentrant {
        EquityCarryVaultLogic.adoptTargetRebase(exactDelta);
    }

    function releaseReservedTargetSurplus(uint256 amount) external onlyAdmin nonReentrant {
        EquityCarryVaultCowLib.releaseReservedTargetSurplus(amount);
    }

    function reservedTargetSurplus() external view returns (uint256) {
        return _u256(5);
    }

    function sweepUntrackedDonation(address token, address to)
        external
        onlyAdmin
        nonReentrant
        returns (uint256 excess)
    {
        return EquityCarryVaultLogic.sweepUntrackedDonation(token, to);
    }

    function proposeOracle(address newOracle) external onlyAdmin returns (uint64 eta) {
        return EquityCarryVaultMath.proposeOracle(newOracle);
    }

    function executeOracle() external onlyAdmin {
        _adminMath(0, 0);
    }

    function cancelOracleProposal() external {
        _requireEitherRole(DEFAULT_ADMIN_ROLE, GUARDIAN_ROLE);
        _adminMath(1, 0);
    }

    function setTvlCap(uint256 newCapUsdc) external onlyAdmin {
        _adminMath(2, newCapUsdc);
    }

    function setRiskParams(
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps,
        uint16 rebalanceTriggerLtvBps,
        uint16 emergencyDeleverageLtvBps,
        uint16 minBufferBps,
        uint16 maxSlippageBps,
        uint16 maxOpenBorrowRateBps
    ) external onlyAdmin {
        uint256 packed = uint256(targetLtvBps) | (uint256(maxOpenLtvBps) << 16)
            | (uint256(rebalanceTriggerLtvBps) << 32) | (uint256(emergencyDeleverageLtvBps) << 48)
            | (uint256(minBufferBps) << 64) | (uint256(maxSlippageBps) << 80) | (uint256(maxOpenBorrowRateBps) << 96);
        EquityCarryVaultMath.applyRiskParamsPacked(packed);
    }

    function setFeeParams(
        uint16 managementFeeBps,
        uint16 performanceFeeBps,
        uint16 distributorFeeShareBps,
        address protocolFeeRecipient,
        address distributorFeeRecipient
    ) external onlyAdmin nonReentrant {
        _crystallizeFees();
        uint256 packedFees =
            uint256(managementFeeBps) | (uint256(performanceFeeBps) << 16) | (uint256(distributorFeeShareBps) << 32);
        EquityCarryVaultRedeemLib.applyFeeParamsWithNav(packedFees, protocolFeeRecipient, distributorFeeRecipient);
    }

    /// @notice Rotates fee recipients (`DEFAULT_ADMIN_ROLE`). Planned rotations pass `crystallizeBeforeRotation = true`
    ///         to settle accrued fees to outgoing recipients (`L-7`); emergency rotations for a compromised key or
    ///         during an oracle/custody outage pass `false` so governance is never locked out or forced to pay a
    ///         compromised recipient (`R4-M1`).
    function setFeeRecipients(
        address protocolFeeRecipient,
        address distributorFeeRecipient,
        bool crystallizeBeforeRotation
    ) external onlyAdmin nonReentrant {
        if (crystallizeBeforeRotation) _crystallizeFees();
        EquityCarryVaultMath.applyFeeRecipients(protocolFeeRecipient, distributorFeeRecipient);
    }

    function setDepositsPaused(bool paused_) external {
        if (paused_) {
            _requireEitherRole(GUARDIAN_ROLE, DEFAULT_ADMIN_ROLE);
        } else {
            _requireAdmin();
        }
        _adminMath(3, paused_ ? 1 : 0);
    }

    function setAllowlistEnabled(bool enabled) external onlyCompliance {
        _adminMath(4, enabled ? 1 : 0);
    }

    function setDepositorsAllowed(address[] calldata accounts, bool allowed, address distributor)
        external
        onlyCompliance
    {
        EquityCarryVaultMath.setDepositorsAllowed(accounts, allowed, distributor);
    }

    // ── Compliance-Gated ERC-20 Share Hook (Pendle / Collateral Composable) ──

    function transfer(address to, uint256 value) public override returns (bool) {
        if (to == address(this)) revert ECV_TransferToVaultForbidden();
        return super.transfer(to, value);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (to == address(this)) revert ECV_TransferToVaultForbidden();
        return super.transferFrom(from, to, value);
    }

    function _update(address from, address to, uint256 value) internal override {
        EquityCarryVaultMath.checkShareUpdate(from, to);
        super._update(from, to, value);
    }

    // ── UUPS Upgrade Authorization (5-Day Timelock Isolated) ─────────────

    /// @notice Prevents the sole `UPGRADER_ROLE` holder from permanently orphaning UUPS via `renounceRole`
    ///         (`CRV-ECV-UUPS-03`). Rotate via two-step `grantRole(UPGRADER_ROLE, newTimelock)` followed by
    ///         `newTimelock.revokeRole(UPGRADER_ROLE, oldTimelock)`.
    function renounceRole(bytes32 role, address callerConfirmation) public override {
        _forbidUpgraderSelfRevoke(role, msg.sender);
        super.renounceRole(role, callerConfirmation);
    }

    /// @notice Prevents self-revocation of `UPGRADER_ROLE` (`CRV-ECV-UUPS-03`); rotating timelocks must first
    ///         grant `UPGRADER_ROLE` to the successor and have the successor revoke the outgoing holder.
    function revokeRole(bytes32 role, address account) public override {
        _forbidUpgraderSelfRevoke(role, account);
        super.revokeRole(role, account);
    }

    function _forbidUpgraderSelfRevoke(bytes32 role, address account) internal view {
        if (role == UPGRADER_ROLE && account == msg.sender) revert ECV_UpgraderSelfRevokeForbidden();
    }

    function _authorizeUpgrade(address newImplementation) internal view override onlyRole(UPGRADER_ROLE) {
        if (newImplementation == address(0)) revert ECV_ZeroAddress();
        if (newImplementation.code.length == 0) revert ECV_NotAContract(newImplementation);
    }

    // ── Internal Core Helpers ────────────────────────────────────────────

    function _addr(uint8 idx) internal view returns (address) {
        return address(uint160(_metric(idx + 3)));
    }

    function _u256(uint8 idx) internal view returns (uint256) {
        return _metric(idx + 15);
    }

    function _metric(uint8 kind) internal view returns (uint256) {
        return EquityCarryVaultLogic.queryVaultMetric(kind);
    }

    function _userEpoch(uint8 kind, uint256 epochId, address account) internal view returns (uint256) {
        return EquityCarryVaultMath.queryUserEpoch(kind, epochId, account);
    }

    function _queryBucket(uint8 mode, uint256 epochId)
        internal
        view
        returns (uint256, uint256, uint256, uint256, bool)
    {
        return EquityCarryVaultBucketLib.queryBucket(mode, epochId);
    }

    function _adminMath(uint8 op, uint256 arg) internal {
        EquityCarryVaultMath.execAdminOp(op, arg);
    }

    function _convertUsdfr(bool dexOnly, uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline)
        internal
        returns (uint256, uint256)
    {
        return EquityCarryVaultRedeemLib.convertIdleUsdfr(dexOnly, usdfrAmount, minUsdcOut, deadline);
    }

    function _prepareSettle() internal {
        (address protoRec, uint256 protoShares, address distRec, uint256 distShares) =
            EquityCarryVaultLogic.prepareSettleAndCrystallize();
        _mintFees(protoRec, protoShares, distRec, distShares);
    }

    function _requireEitherRole(bytes32 roleA, bytes32 roleB) internal view {
        if (!hasRole(roleA, msg.sender) && !hasRole(roleB, msg.sender)) {
            revert ECV_UnauthorizedPauseCaller(msg.sender);
        }
    }

    function _crystallizeFees() internal {
        (address protoRec, uint256 protoShares, address distRec, uint256 distShares) =
            EquityCarryVaultLogic.prepareCrystallizeFees();
        _mintFees(protoRec, protoShares, distRec, distShares);
    }

    function _mintFees(address protoRec, uint256 protoShares, address distRec, uint256 distShares) internal {
        if (protoShares > 0) _mint(protoRec, protoShares);
        if (distShares > 0) _mint(distRec, distShares);
    }
}
