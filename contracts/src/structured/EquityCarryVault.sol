// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {BestExecutionRouter} from "./BestExecutionRouter.sol";
import {EquityCarryVaultLogic} from "./EquityCarryVaultLogic.sol";
import {EquityCarryVaultMath} from "./EquityCarryVaultMath.sol";
import {EquityCarryVaultRedeemLib} from "./EquityCarryVaultRedeemLib.sol";
import {SplitLeg} from "./interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "./interfaces/IEquityCarryOracle.sol";
import {IEquityCarryVaultEventsErrors} from "./interfaces/IEquityCarryVaultEventsErrors.sol";
import {IMorphoBlue, MorphoMarketParams} from "./interfaces/IMorphoBlue.sol";

/// @title EquityCarryVault
/// @notice Forest Road-owned Ethereum Mainnet quarterly-liquidity async-epoch equity-carry vault.
/// @dev Accepts canonical USDC via an ERC-7540-inspired asynchronous epoch queue, acquires `sUSDfr`
///      via `BestExecutionRouter` (automatically selecting the best option across Primary 1:1 Mint+Stake
///      vs. Secondary DEXs or a provably-better split), supplies `sUSDfr` collateral on Morpho Blue
///      (`sUSDfr/USDC`, 86% LLTV), borrows USDC within strict immutable LTV ceilings (`<= 75%`), and
///      allocates borrowed proceeds into the vault's target asset (`QQQx`, `SPYx`, or a Sentora ERC-4626
///      vault) via `BestExecutionRouter` (comparing Atomic OTC DvP, Secondary DEXs, and ERC-4626 routes).
///
///      REGULATORY NOTICE (`CLAUDE.md` Directive 6): Nothing in this contract represents USDfr,
///      sUSDfr, QQQx, SPYx, or shares of this vault as non-securities. Token characterization and
///      eligibility are matters for counsel and definitive legal agreements.
contract EquityCarryVault is ERC20, AccessControlDefaultAdminRules, ReentrancyGuard, IEquityCarryVaultEventsErrors {
    using SafeERC20 for IERC20;

    // ── Roles ────────────────────────────────────────────────────────────
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    bytes32 public constant COMPLIANCE_ROLE = keccak256("COMPLIANCE_ROLE");

    uint256 internal constant WAD = EquityCarryVaultMath.WAD;

    // ── Immutable Canonical Bindings (`oracle` is 2-day timelock rotatable in storage) ──
    IERC20 public immutable usdc;
    IERC20 public immutable usdfr;
    IsUSDfr public immutable susdfr;
    IMintRedeemController public immutable controller;
    IRedemptionQueue public immutable queue;
    IComplianceRegistry public immutable compliance;
    IMorphoBlue public immutable morpho;
    bytes32 public immutable morphoMarketId;
    IERC20 public immutable targetAsset;
    BestExecutionRouter public immutable router;

    // ── Events ───────────────────────────────────────────────────────────
    event DepositRequested(
        uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 assetsUsdc
    );
    event DepositRequestCancelled(uint256 indexed epochId, address indexed owner, uint256 assetsUsdc);
    event DepositEpochSettled(
        uint256 indexed epochId, uint256 totalAssetsUsdc, uint256 totalSharesMinted, uint256 preDepositNavUsdc
    );
    event DepositClaimed(uint256 indexed epochId, address indexed owner, address indexed receiver, uint256 shares);
    event RedeemRequested(uint256 indexed epochId, address indexed owner, uint256 shares);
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

    // ── Errors ───────────────────────────────────────────────────────────
    error ECV_ZeroAddress();
    error ECV_ZeroAmount();
    error ECV_NotAContract(address target);
    error ECV_InvalidDecimals(address token, uint8 expected, uint8 actual);
    error ECV_InvalidProtocolBinding();
    error ECV_VaultNotProtocolExempt();
    error ECV_VaultNotKycAllowed();
    error ECV_TransferToVaultForbidden();
    error ECV_SanctionedAddress(address account);
    error ECV_NotAllowlisted(address account);
    error ECV_BatchSizeMismatch(uint256 expected, uint256 actual);
    error ECV_DustRemainingBalance(uint256 remaining, uint256 minimum);
    error ECV_UnauthorizedPauseCaller(address caller);

    struct InitParams {
        string name;
        string symbol;
        address initialAdmin;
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

    function _s() private pure returns (EquityCarryVaultMath.Layout storage) {
        return EquityCarryVaultMath.vaultStorage();
    }

    constructor(InitParams memory p) ERC20(p.name, p.symbol) AccessControlDefaultAdminRules(2 days, p.initialAdmin) {
        if (
            p.operator == address(0) || p.guardian == address(0) || p.complianceAdmin == address(0)
                || p.usdc == address(0) || p.usdfr == address(0) || p.susdfr == address(0) || p.controller == address(0)
                || p.queue == address(0) || p.compliance == address(0) || p.morpho == address(0)
                || p.targetAsset == address(0) || p.oracle == address(0) || p.router == address(0)
                || p.protocolFeeRecipient == address(0)
        ) {
            revert ECV_ZeroAddress();
        }
        _requireContract(p.usdc);
        _requireContract(p.usdfr);
        _requireContract(p.susdfr);
        _requireContract(p.controller);
        _requireContract(p.queue);
        _requireContract(p.compliance);
        _requireContract(p.morpho);
        _requireContract(p.targetAsset);
        _requireContract(p.oracle);
        _requireContract(p.router);

        if (IERC20Metadata(p.usdc).decimals() != 6) {
            revert ECV_InvalidDecimals(p.usdc, 6, IERC20Metadata(p.usdc).decimals());
        }
        if (IERC20Metadata(p.usdfr).decimals() != 18) {
            revert ECV_InvalidDecimals(p.usdfr, 18, IERC20Metadata(p.usdfr).decimals());
        }
        if (IERC20Metadata(p.susdfr).decimals() != 24) {
            revert ECV_InvalidDecimals(p.susdfr, 24, IERC20Metadata(p.susdfr).decimals());
        }

        (address ctrlUsdfr, address ctrlCompliance,) = IMintRedeemController(p.controller).modules();
        if (
            ctrlUsdfr != p.usdfr || ctrlCompliance != p.compliance || IsUSDfr(p.susdfr).asset() != p.usdfr
                || IsUSDfr(p.susdfr).redemptionQueue() != p.queue
        ) {
            revert ECV_InvalidProtocolBinding();
        }
        MorphoMarketParams memory mp = IMorphoBlue(p.morpho).idToMarketParams(p.morphoMarketId);
        if (mp.loanToken != p.usdc || mp.collateralToken != p.susdfr || mp.lltv == 0) {
            revert ECV_InvalidProtocolBinding();
        }
        if (
            address(BestExecutionRouter(p.router).usdc()) != p.usdc
                || address(BestExecutionRouter(p.router).susdfr()) != p.susdfr
                || address(BestExecutionRouter(p.router).targetAsset()) != p.targetAsset
        ) {
            revert ECV_InvalidProtocolBinding();
        }
        if (IComplianceRegistry(p.compliance).isJurisdictionBlocked(p.protocolFeeRecipient)) {
            revert ECV_SanctionedAddress(p.protocolFeeRecipient);
        }
        if (
            p.distributorFeeRecipient != address(0)
                && IComplianceRegistry(p.compliance).isJurisdictionBlocked(p.distributorFeeRecipient)
        ) {
            revert ECV_SanctionedAddress(p.distributorFeeRecipient);
        }

        usdc = IERC20(p.usdc);
        usdfr = IERC20(p.usdfr);
        susdfr = IsUSDfr(p.susdfr);
        controller = IMintRedeemController(p.controller);
        queue = IRedemptionQueue(p.queue);
        compliance = IComplianceRegistry(p.compliance);
        morpho = IMorphoBlue(p.morpho);
        morphoMarketId = p.morphoMarketId;
        targetAsset = IERC20(p.targetAsset);
        router = BestExecutionRouter(p.router);

        _grantRole(OPERATOR_ROLE, p.operator);
        _grantRole(GUARDIAN_ROLE, p.guardian);
        _grantRole(COMPLIANCE_ROLE, p.complianceAdmin);

        EquityCarryVaultMath.initStorage(
            EquityCarryVaultMath.InitStorageParams({
                bindings: EquityCarryVaultMath.ModuleBindings({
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
                }),
                tvlCapUsdc: p.tvlCapUsdc,
                minDepositUsdc: p.minDepositUsdc,
                minFirstDepositUsdc: p.minFirstDepositUsdc,
                targetLtvBps: p.targetLtvBps,
                maxOpenLtvBps: p.maxOpenLtvBps,
                rebalanceTriggerLtvBps: p.rebalanceTriggerLtvBps,
                emergencyDeleverageLtvBps: p.emergencyDeleverageLtvBps,
                minBufferBps: p.minBufferBps,
                maxSlippageBps: p.maxSlippageBps,
                maxOpenBorrowRateBps: p.maxOpenBorrowRateBps,
                managementFeeBps: p.managementFeeBps,
                performanceFeeBps: p.performanceFeeBps,
                distributorFeeShareBps: p.distributorFeeShareBps,
                epochDuration: p.epochDuration,
                noticePeriod: p.noticePeriod,
                protocolFeeRecipient: p.protocolFeeRecipient,
                distributorFeeRecipient: p.distributorFeeRecipient
            })
        );
    }

    // ── View Surface ─────────────────────────────────────────────────────

    function oracle() public view returns (IEquityCarryOracle) {
        return IEquityCarryOracle(_s().bindings.oracle);
    }

    function pendingOracleRotation() external view returns (address pendingOracle, uint64 eta) {
        EquityCarryVaultMath.Layout storage s = _s();
        return (s.pendingOracle, s.pendingOracleEta);
    }

    function trackedPositions()
        external
        view
        returns (uint256 morphoCollateralShares, uint256 idleSusdfr, uint256 idleUsdfr, uint256 targetBalance)
    {
        EquityCarryVaultMath.Layout storage s = _s();
        return (s.trackedMorphoCollateralShares, s.trackedIdleSusdfr, s.trackedIdleUsdfr, s.trackedTargetBalance);
    }

    function activeIdleUsdc() public view returns (uint256) {
        return EquityCarryVaultLogic.activeIdleUsdc(usdc);
    }

    function activeNetAssetValueUsdc() public view returns (uint256) {
        return EquityCarryVaultLogic.activeNetAssetValueUsdc();
    }

    function activeGrossAndDebtUsdc() public view returns (uint256 grossUsdc, uint256 debtUsdc) {
        return EquityCarryVaultLogic.activeGrossAndDebtUsdc();
    }

    function navPerShareWad() external view returns (uint256) {
        return EquityCarryVaultMath.navPerShareWad(EquityCarryVaultLogic.activeNetAssetValueUsdc(), totalSupply());
    }

    function currentDepositEpoch() external view returns (uint256) {
        return _s().currentDepositEpoch;
    }

    function currentRedeemEpoch() external view returns (uint256) {
        return _s().currentRedeemEpoch;
    }

    function depositEpoch(uint256 epochId) external view returns (EquityCarryVaultMath.DepositEpoch memory) {
        return _s().depositEpochs[epochId];
    }

    function redeemEpoch(uint256 epochId) external view returns (EquityCarryVaultMath.RedeemEpoch memory) {
        return _s().redeemEpochs[epochId];
    }

    function pendingDepositRequest(uint256 epochId, address owner) external view returns (uint256) {
        EquityCarryVaultMath.Layout storage s = _s();
        return s.depositEpochs[epochId].status == EquityCarryVaultMath.DepositEpochStatus.Open
            ? s.pendingDepositByUser[epochId][owner]
            : 0;
    }

    function pendingRedeemRequest(uint256 epochId, address owner) external view returns (uint256) {
        EquityCarryVaultMath.Layout storage s = _s();
        return s.redeemEpochs[epochId].status == EquityCarryVaultMath.RedeemEpochStatus.Claimable
            ? 0
            : s.pendingRedeemByUser[epochId][owner];
    }

    function claimableDepositShares(uint256 epochId, address owner) public view returns (uint256) {
        return EquityCarryVaultMath.claimableDepositShares(epochId, owner);
    }

    function claimableRedeemUsdc(uint256 epochId, address owner) public view returns (uint256) {
        return EquityCarryVaultMath.claimableRedeemUsdc(epochId, owner);
    }

    function isDepositorAllowed(address account) external view returns (bool) {
        return _s().depositorAllowed[account];
    }

    function distributorOf(address account) external view returns (address) {
        return _s().distributorOf[account];
    }

    function highWaterMarkWad() external view returns (uint256) {
        return _s().highWaterMarkWad;
    }

    function tvlCapUsdc() external view returns (uint256) {
        return _s().tvlCapUsdc;
    }

    function depositsPaused() external view returns (bool) {
        return _s().depositsPaused;
    }

    function totalQueuedSusdfrShares() external view returns (uint256) {
        return _s().totalQueuedSusdfrShares;
    }

    function feeRecipients() external view returns (address protocolRecipient, address distributorRecipient) {
        EquityCarryVaultMath.Layout storage s = _s();
        return (s.protocolFeeRecipient, s.distributorFeeRecipient);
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
        if (assetsUsdc == 0) revert ECV_ZeroAmount();
        if (receiver == address(0) || receiver == address(this)) revert ECV_ZeroAddress();
        if (!compliance.isProtocolExempt(address(this))) revert ECV_VaultNotProtocolExempt();
        if (!compliance.isAllowed(address(this))) revert ECV_VaultNotKycAllowed();
        _requireEligible(msg.sender);
        if (receiver != msg.sender) _requireEligible(receiver);

        epochId = EquityCarryVaultMath.recordDepositRequest(
            assetsUsdc, receiver, totalSupply(), EquityCarryVaultLogic.activeNetAssetValueUsdc()
        );
        usdc.safeTransferFrom(msg.sender, address(this), assetsUsdc);
        emit DepositRequested(epochId, msg.sender, receiver, assetsUsdc);
    }

    function cancelDepositRequest() external nonReentrant returns (uint256 refundedUsdc) {
        if (compliance.isJurisdictionBlocked(msg.sender)) revert ECV_SanctionedAddress(msg.sender);
        uint256 epochId;
        (epochId, refundedUsdc) = EquityCarryVaultMath.recordCancelDeposit(msg.sender);
        usdc.safeTransfer(msg.sender, refundedUsdc);
        emit DepositRequestCancelled(epochId, msg.sender, refundedUsdc);
    }

    function settleDepositEpochAndDeploy(
        uint256 maxBorrowUsdc,
        uint256 minSusdfrOut,
        uint256 minTargetOut,
        bytes[] calldata susdfrRouteData,
        bytes[] calldata targetRouteData
    ) external onlyRole(OPERATOR_ROLE) nonReentrant returns (uint256 epochId, uint256 sharesMinted) {
        uint256 batchUsdc;
        (epochId, batchUsdc, sharesMinted) = _settleDepositEpochCore();
        EquityCarryVaultLogic.deployBestSingle(
            batchUsdc, maxBorrowUsdc, minSusdfrOut, minTargetOut, susdfrRouteData, targetRouteData
        );
    }

    function settleDepositEpochAndDeploySplit(EquityCarryVaultLogic.SplitDeployParams calldata p)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 epochId, uint256 sharesMinted)
    {
        uint256 batchUsdc;
        (epochId, batchUsdc, sharesMinted) = _settleDepositEpochCore();
        if (batchUsdc != p.expectedBatchUsdc) revert ECV_BatchSizeMismatch(p.expectedBatchUsdc, batchUsdc);
        EquityCarryVaultLogic.deploySplit(batchUsdc, p);
    }

    /// @notice Executes a staged / TWAP target-asset buy tranche (`OPERATOR_ROLE`, Open epoch only),
    ///         drawing just-in-time Morpho Blue USDC borrow headroom against tracked `sUSDfr` collateral
    ///         and routing through `BestExecutionRouter` (single-best or provably-optimal split).
    function deployTargetTranche(
        uint256 borrowUsdc,
        uint256 minTargetOut,
        SplitLeg[] calldata targetSplitLegs,
        bytes[] calldata targetRouteData
    ) external onlyRole(OPERATOR_ROLE) nonReentrant returns (uint256 targetAcquired) {
        return EquityCarryVaultLogic.deployTargetTranche(
            compliance, totalSupply(), borrowUsdc, minTargetOut, targetSplitLegs, targetRouteData
        );
    }

    function claimDeposit(uint256 epochId, address receiver) external nonReentrant returns (uint256 shares) {
        if (receiver == address(0) || receiver == address(this)) revert ECV_ZeroAddress();
        if (compliance.isJurisdictionBlocked(msg.sender)) revert ECV_SanctionedAddress(msg.sender);
        _requireEligible(receiver);

        shares = EquityCarryVaultMath.recordClaimDeposit(epochId, msg.sender);
        _transfer(address(this), receiver, shares);
        emit DepositClaimed(epochId, msg.sender, receiver, shares);
    }

    function requestRedeemUnclaimed(uint256 depositEpochId)
        external
        nonReentrant
        returns (uint256 redeemEpochId, uint256 shares)
    {
        if (compliance.isJurisdictionBlocked(msg.sender)) revert ECV_SanctionedAddress(msg.sender);
        (redeemEpochId, shares) = EquityCarryVaultMath.recordRequestRedeemUnclaimed(depositEpochId, msg.sender);
        emit DepositClaimed(depositEpochId, msg.sender, address(this), shares);
        emit RedeemRequested(redeemEpochId, msg.sender, shares);
    }

    // ── Continuous Health & Borrow-Rate Inversion Rebalance ──────────────

    function rebalanceLtv(
        uint256 targetToSell,
        uint256 idleUsdcToUse,
        uint256 minUsdcOut,
        bytes[] calldata targetRouteData
    ) external nonReentrant returns (uint256 usdcRepaid) {
        if (!hasRole(OPERATOR_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert ECV_UnauthorizedPauseCaller(msg.sender);
        }
        return EquityCarryVaultLogic.rebalanceLtv(msg.sender, targetToSell, idleUsdcToUse, minUsdcOut, targetRouteData);
    }

    // ── Quarterly Asynchronous Redemption State Machine ──────────────────

    function requestRedeem(uint256 shares) external nonReentrant returns (uint256 epochId) {
        if (compliance.isJurisdictionBlocked(msg.sender)) revert ECV_SanctionedAddress(msg.sender);
        epochId = EquityCarryVaultMath.recordRequestRedeem(msg.sender, shares, balanceOf(msg.sender));
        _transfer(msg.sender, address(this), shares);
        emit RedeemRequested(epochId, msg.sender, shares);
    }

    function startRedeemEpochUnwind() external onlyRole(OPERATOR_ROLE) nonReentrant returns (uint256 epochId) {
        _crystallizeFees();
        return EquityCarryVaultRedeemLib.startRedeemEpochUnwind(
            totalSupply(), EquityCarryVaultLogic.activeNetAssetValueUsdc()
        );
    }

    function unwindTargetForEpoch(
        uint256 targetToSell,
        uint256 minUsdcOut,
        bool repayAllProceeds,
        SplitLeg[] calldata splitLegs,
        bytes[] calldata routeDataList
    ) external onlyRole(OPERATOR_ROLE) nonReentrant returns (uint256 usdcReceived, uint256 morphoRepaid) {
        return EquityCarryVaultRedeemLib.unwindTargetForEpoch(
            targetToSell, minUsdcOut, repayAllProceeds, splitLegs, routeDataList
        );
    }

    function repayMorphoFromIdle(uint256 maxUsdcToRepay) external nonReentrant returns (uint256 usdcRepaid) {
        if (!hasRole(OPERATOR_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert ECV_UnauthorizedPauseCaller(msg.sender);
        }
        return EquityCarryVaultLogic.repayMorphoFromIdle(maxUsdcToRepay);
    }

    function withdrawMorphoCollateral(uint256 susdfrShares) external onlyRole(OPERATOR_ROLE) nonReentrant {
        EquityCarryVaultRedeemLib.withdrawMorphoCollateral(susdfrShares);
    }

    function exitSUSDfrViaBestDex(uint256 susdfrShares, uint256 minUsdcOut, bytes[] calldata susdfrRouteData)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 usdcReceived)
    {
        return EquityCarryVaultRedeemLib.exitSUSDfrViaBestDex(susdfrShares, minUsdcOut, susdfrRouteData);
    }

    function queueSUSDfrRedemption(uint256 susdfrShares)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 queueRequestId)
    {
        return EquityCarryVaultRedeemLib.queueSUSDfrRedemption(susdfrShares);
    }

    function claimQueuedSUSDfrRedemption(uint256 queueRequestId, bool redeemNow, uint256 minUsdcOut, uint256 deadline)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 usdfrClaimed, uint256 usdcReceived)
    {
        return EquityCarryVaultRedeemLib.claimQueuedSUSDfrRedemption(queueRequestId, redeemNow, minUsdcOut, deadline);
    }

    function redeemIdleUsdfr(uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline)
        external
        onlyRole(OPERATOR_ROLE)
        nonReentrant
        returns (uint256 usdfrBurned, uint256 usdcReceived)
    {
        return EquityCarryVaultRedeemLib.redeemIdleUsdfr(usdfrAmount, minUsdcOut, deadline);
    }

    function finalizeRedeemEpoch() external onlyRole(OPERATOR_ROLE) nonReentrant returns (uint256 epochId) {
        EquityCarryVaultRedeemLib.sweepSmallIdleUsdfrBeforeFinalize();
        _crystallizeFees();
        uint256 burnedShares;
        (epochId, burnedShares,) = EquityCarryVaultRedeemLib.prepareFinalizeRedeemEpoch(
            totalSupply(), EquityCarryVaultLogic.activeNetAssetValueUsdc()
        );
        _burn(address(this), burnedShares);
        if (totalSupply() == 0) {
            _s().highWaterMarkWad = WAD;
        }
    }

    function claimRedeem(uint256 epochId, address receiver) external nonReentrant returns (uint256 usdcPaid) {
        if (receiver == address(0) || receiver == address(this)) revert ECV_ZeroAddress();
        if (compliance.isJurisdictionBlocked(msg.sender)) revert ECV_SanctionedAddress(msg.sender);
        if (compliance.isJurisdictionBlocked(receiver)) revert ECV_SanctionedAddress(receiver);

        usdcPaid = EquityCarryVaultMath.recordClaimRedeem(epochId, msg.sender);
        usdc.safeTransfer(receiver, usdcPaid);
        emit RedeemClaimed(epochId, msg.sender, receiver, usdcPaid);
    }

    // ── Governance, Oracle Rotation & Asset Accounting Administration ────

    /// @notice Governance-only manual fee crystallization (`M-2`): eliminates permissionless spot-peak
    ///         performance-fee harvesting while automatic crystallization continues on epoch events.
    function crystallizeFees() external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        _crystallizeFees();
    }

    function syncTrackedBalances() external onlyRole(OPERATOR_ROLE) nonReentrant {
        EquityCarryVaultLogic.syncTrackedBalances(totalSupply());
    }

    function adoptTargetRebase(uint256 exactDelta) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        EquityCarryVaultLogic.adoptTargetRebase(totalSupply(), exactDelta);
    }

    function sweepUntrackedDonation(address token, address to)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
        returns (uint256 excess)
    {
        if (compliance.isJurisdictionBlocked(to)) revert ECV_SanctionedAddress(to);
        return EquityCarryVaultLogic.sweepUntrackedDonation(token, to);
    }

    function proposeOracle(address newOracle) external onlyRole(DEFAULT_ADMIN_ROLE) returns (uint64 eta) {
        return EquityCarryVaultMath.proposeOracle(newOracle);
    }

    function executeOracle() external onlyRole(DEFAULT_ADMIN_ROLE) {
        EquityCarryVaultMath.executeOracle();
    }

    function cancelOracleProposal() external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, msg.sender) && !hasRole(GUARDIAN_ROLE, msg.sender)) {
            revert ECV_UnauthorizedPauseCaller(msg.sender);
        }
        EquityCarryVaultMath.cancelOracleProposal();
    }

    function setTvlCap(uint256 newCapUsdc) external onlyRole(DEFAULT_ADMIN_ROLE) {
        EquityCarryVaultMath.setTvlCap(newCapUsdc);
    }

    function setRiskParams(
        uint16 targetLtvBps,
        uint16 maxOpenLtvBps,
        uint16 rebalanceTriggerLtvBps,
        uint16 emergencyDeleverageLtvBps,
        uint16 minBufferBps,
        uint16 maxSlippageBps,
        uint16 maxOpenBorrowRateBps
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        EquityCarryVaultMath.applyRiskParams(
            targetLtvBps,
            maxOpenLtvBps,
            rebalanceTriggerLtvBps,
            emergencyDeleverageLtvBps,
            minBufferBps,
            maxSlippageBps,
            maxOpenBorrowRateBps
        );
    }

    function setFeeParams(
        uint16 managementFeeBps,
        uint16 performanceFeeBps,
        uint16 distributorFeeShareBps,
        address protocolFeeRecipient,
        address distributorFeeRecipient
    ) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        _crystallizeFees();
        _requireUnsanctionedFeeRecipients(protocolFeeRecipient, distributorFeeRecipient);
        EquityCarryVaultMath.applyFeeParams(
            managementFeeBps,
            performanceFeeBps,
            distributorFeeShareBps,
            protocolFeeRecipient,
            distributorFeeRecipient,
            EquityCarryVaultLogic.activeNetAssetValueUsdc(),
            totalSupply()
        );
    }

    /// @notice Rotates fee recipients (`DEFAULT_ADMIN_ROLE`). Planned rotations pass `crystallizeBeforeRotation = true`
    ///         to settle accrued fees to outgoing recipients (`L-7`); emergency rotations for a compromised key or
    ///         during an oracle/custody outage pass `false` so governance is never locked out or forced to pay a
    ///         compromised recipient (`R4-M1`).
    function setFeeRecipients(
        address protocolFeeRecipient,
        address distributorFeeRecipient,
        bool crystallizeBeforeRotation
    ) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (crystallizeBeforeRotation) _crystallizeFees();
        _requireUnsanctionedFeeRecipients(protocolFeeRecipient, distributorFeeRecipient);
        EquityCarryVaultMath.applyFeeRecipients(protocolFeeRecipient, distributorFeeRecipient);
    }

    function setDepositsPaused(bool paused_) external {
        if (paused_) {
            if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
                revert ECV_UnauthorizedPauseCaller(msg.sender);
            }
        } else {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        }
        EquityCarryVaultMath.setDepositsPaused(paused_);
    }

    function setAllowlistEnabled(bool enabled) external onlyRole(COMPLIANCE_ROLE) {
        EquityCarryVaultMath.setAllowlistEnabled(enabled);
    }

    function setDepositorsAllowed(address[] calldata accounts, bool allowed, address distributor)
        external
        onlyRole(COMPLIANCE_ROLE)
    {
        EquityCarryVaultMath.setDepositorsAllowed(accounts, allowed, distributor);
    }

    // ── Compliance- & Dust-Gated ERC-20 Share Hook (`CRV-ECV-I1`) ────────

    function transfer(address to, uint256 value) public override returns (bool) {
        if (to == address(this)) revert ECV_TransferToVaultForbidden();
        return super.transfer(to, value);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (to == address(this)) revert ECV_TransferToVaultForbidden();
        return super.transferFrom(from, to, value);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && from != address(this)) {
            if (compliance.isJurisdictionBlocked(from)) revert ECV_SanctionedAddress(from);
        }
        if (to != address(0) && to != address(this)) {
            if (compliance.isJurisdictionBlocked(to)) revert ECV_SanctionedAddress(to);
            EquityCarryVaultMath.Layout storage s = _s();
            // Fee-recipient allowlist exemption applies strictly to protocol fee mints (`from == address(0)`),
            // never to arbitrary peer-to-peer share transfers (`L-7`).
            bool isFeeMint = from == address(0) && (to == s.protocolFeeRecipient || to == s.distributorFeeRecipient);
            if (s.allowlistEnabled && !s.depositorAllowed[to] && !isFeeMint) {
                revert ECV_NotAllowlisted(to);
            }
        }
        super._update(from, to, value);
        if (from != address(0) && from != address(this) && to != address(0) && to != address(this) && value > 0) {
            uint256 senderRem = balanceOf(from);
            if (senderRem > 0 && senderRem < WAD) revert ECV_DustRemainingBalance(senderRem, WAD);
            uint256 recvAfter = balanceOf(to);
            if (recvAfter < WAD) revert ECV_DustRemainingBalance(recvAfter, WAD);
        }
    }

    // ── Internal Core Helpers ────────────────────────────────────────────

    function _settleDepositEpochCore() internal returns (uint256 epochId, uint256 batchUsdc, uint256 sharesMinted) {
        EquityCarryVaultLogic.prepareSettleDepositEpoch(compliance, totalSupply());
        _crystallizeFees();

        uint256 preNav = EquityCarryVaultLogic.activeNetAssetValueUsdc();
        (epochId, batchUsdc, sharesMinted) = EquityCarryVaultMath.settleDepositEpochAccounting(preNav, totalSupply());
        _mint(address(this), sharesMinted);

        emit DepositEpochSettled(epochId, batchUsdc, sharesMinted, preNav);
    }

    function _crystallizeFees() internal {
        morpho.accrueInterest(morpho.idToMarketParams(morphoMarketId));
        (address protoRec, uint256 protoShares, address distRec, uint256 distShares) =
            EquityCarryVaultLogic.prepareCrystallizeFees(compliance, totalSupply());
        if (protoShares > 0) _mint(protoRec, protoShares);
        if (distShares > 0) _mint(distRec, distShares);
    }

    function _requireUnsanctionedFeeRecipients(address proto, address dist) internal view {
        if (compliance.isJurisdictionBlocked(proto)) revert ECV_SanctionedAddress(proto);
        if (dist != address(0) && compliance.isJurisdictionBlocked(dist)) revert ECV_SanctionedAddress(dist);
    }

    function _requireEligible(address account) internal view {
        if (compliance.isJurisdictionBlocked(account)) revert ECV_SanctionedAddress(account);
        EquityCarryVaultMath.Layout storage s = _s();
        if (s.allowlistEnabled && !s.depositorAllowed[account]) revert ECV_NotAllowlisted(account);
    }

    function _requireContract(address target) internal view {
        if (target.code.length == 0) revert ECV_NotAContract(target);
    }
}
