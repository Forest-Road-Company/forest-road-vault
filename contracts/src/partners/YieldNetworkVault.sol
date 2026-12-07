// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlDefaultAdminRules} from
    "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";
import {IContinuousAccrual} from "../interfaces/IContinuousAccrual.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IRedemptionQueue} from "../interfaces/IRedemptionQueue.sol";
import {IReserveManager} from "../interfaces/IReserveManager.sol";
import {IsUSDfr} from "../interfaces/IsUSDfr.sol";
import {YieldNetworkVaultMath} from "./YieldNetworkVaultMath.sol";

/// @dev Minimal interface for permissionless `ReserveManager.checkpointAccrual` maintenance.
interface IReserveAccrualCheckpointer is IContinuousAccrual {
    function checkpointAccrual(uint256 maximum) external returns (uint256 processed, bool fresh);
}

/// @dev Minimal read-only extension for canonical `sUSDfr` vesting/accrual binding checks (`CRV-YN-08` / `CRV-YN4-09`).
interface ISusdfrBindingExt {
    function yieldVestingPeriod() external view returns (uint64);
    function accrualReserve() external view returns (address);
}

/// @dev Minimal read-only extension for canonical `RedemptionQueue.modules()` binding check (`CRV-YN4-09`).
interface IQueueModulesExt {
    function modules() external view returns (address vault, address usdfr, address reserves);
}

/// @dev Minimal pause status interface for canonical `USDfr` (`CRV-YN-07`).
interface IUSDfrPause {
    function paused() external view returns (bool);
}

/// @dev Minimal permissionless reconciliation interface for canonical `PointsModule` (`CRV-YN41-07`).
interface IPointsReconcile {
    function reconcile(address wallet) external;
}

/// @title YieldNetworkVault — Partner Deposit Vault for Yield Network (YN) with Two-Way 90-Day Fixed-Rate Collar (v4.2)
/// @notice Standalone wrapper over canonical Forest Road Vault (`MintRedeemController`, `sUSDfr`,
///         `ReserveManager`, and `RedemptionQueue`). Core `sUSDfr` remains strictly variable-yield
///         pass-through (ADR-0002) with zero fixed-rate obligation on Forest Road Vault's credit book.
///         Links `YieldNetworkVaultMath` via `DELEGATECALL` for generous EIP-170 deployment headroom.
contract YieldNetworkVault is AccessControlDefaultAdminRules, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ── Roles ────────────────────────────────────────────────────────────
    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    bytes32 public constant COMPLIANCE_ROLE = keccak256("COMPLIANCE_ROLE");
    bytes32 public constant SYLVA_ROLE = keccak256("SYLVA_ROLE");
    bytes32 public constant TREASURY_ROLE = keccak256("TREASURY_ROLE");

    // ── Program Schedule & Precision Constants ───────────────────────────
    uint48 private constant DEFAULT_ADMIN_TRANSFER_DELAY = 2 days;
    uint64 private constant TIER1_DURATION = 30 days;
    uint64 private constant TIER2_DURATION = 30 days;
    uint64 private constant PROGRAM_DURATION = 90 days;
    uint64 private constant PRE_LAUNCH_WITHDRAW_COOLDOWN = 7 days;

    uint16 private constant TIER1_FLOOR_BPS = 1_400;
    uint16 private constant TIER2_FLOOR_BPS = 1_300;
    uint16 private constant TIER3_FLOOR_BPS = 1_200;

    uint256 private constant WAD = 1e18;

    uint256 private constant MIN_DEPOSIT_USDC = 100 * 1e6;
    uint256 private constant MIN_FIRST_DEPOSIT_USDC = 1_000 * 1e6;

    uint256 private constant MAX_ACCRUAL_CHECKPOINT_LOOPS = 4;
    uint256 private constant ACCRUAL_CHECKPOINT_BATCH = 32;

    /// @notice Exact terminal 90-day fixed-rate factor in 18-dec WAD (`(14% + 13% + 12%) * 30 / 365`).
    uint256 public immutable MAX_FLOOR_FACTOR;

    // ── Immutable Canonical Protocol Bindings ────────────────────────────
    IERC20 public immutable usdc;
    IERC20 public immutable usdfr;
    IsUSDfr public immutable susdfr;
    IMintRedeemController public immutable controller;
    IRedemptionQueue public immutable queue;
    IComplianceRegistry public immutable compliance;
    IReserveManager public immutable reserves;

    // ── Core Two-Way Collar, Configuration, & Escrow Storage (ERC-7201 via YieldNetworkVaultMath) ─
    function _s() private pure returns (YieldNetworkVaultMath.Layout storage) {
        return YieldNetworkVaultMath.layout();
    }

    // ── Events ───────────────────────────────────────────────────────────
    event ProgramLaunched(uint64 indexed launchAt, uint64 indexed endsAt, uint256 initialRate);
    event Deposited(address indexed depositor, uint256 usdcIn, uint256 usdfrMinted, uint256 sharesOut);
    event WithdrawalRequested(address indexed owner, uint256 indexed queueRequestId, uint256 shares);
    event DustWithdrawnAsSUSDfr(address indexed owner, uint256 sharesOut, uint256 surplusSharesSkimmed);
    event WithdrawalClaimed(
        address indexed owner,
        uint256 indexed queueRequestId,
        uint256 usdfrClaimed,
        uint256 usdcPaid,
        uint256 usdfrDustReturned,
        bool paidAsUsdfr
    );
    event SubsidyFunded(address indexed funder, uint256 usdcAmount, uint256 newSubsidyBalance);
    event ShortfallSettled(address indexed account, uint256 cumReq18, int256 cumActSigned18, uint256 owedUsdc);
    event ShortfallClaimed(address indexed account, uint256 usdcPaid, uint256 unpaidRemainderUsdc);
    event SurplusSharesRetained(
        address indexed account, uint256 surplusUsdfr18, uint256 surplusShares, uint256 settlementRate
    );
    event SurplusSharesClaimed(address indexed to, uint256 shares, uint256 remainingClaimableShares);
    event ExcessSubsidyWithdrawn(address indexed to, uint256 usdcAmount, uint256 remainingSubsidyBalance);
    event ExcessTokenRescued(address indexed token, address indexed to, uint256 amount);
    event TvlCapUpdated(uint256 oldCapUsdc, uint256 newCapUsdc);
    event AllowlistToggled(bool enabled);
    event DepositorAllowedUpdated(address indexed account, bool allowed);
    event DepositsPausedUpdated(bool paused);

    // ── Errors ───────────────────────────────────────────────────────────
    error YN_ZeroAddress();
    error YN_ZeroAmount();
    error YN_NotAContract(address target);
    error YN_InvalidDecimals(address token, uint8 expected, uint8 actual);
    error YN_InvalidProtocolBinding();
    error YN_LegacyVestingActive();
    error YN_UsdfrPaused();
    error YN_SeniorImpairmentActive();
    error YN_VaultNotProtocolExempt();
    error YN_InvalidRecipient(address recipient);
    error YN_DeadlineExpired(uint256 deadline, uint256 currentTimestamp);
    error YN_SlippageExceeded(uint256 minExpected, uint256 actual);
    error YN_DepositsPaused();
    error YN_SanctionedAddress(address account);
    error YN_DepositorNotAllowlisted(address account);
    error YN_DepositBelowMinimum(uint256 amountUsdc, uint256 minUsdc);
    error YN_TvlCapExceeded(uint256 projectedTvlUsdc, uint256 tvlCapUsdc);
    error YN_InsufficientActiveShares(uint256 requested, uint256 available);
    error YN_InsufficientSurplusShares(uint256 requested, uint256 available);
    error YN_RemainingPositionBelowQueueMinimum(uint256 remainingValueUsdfr, uint256 minRedemptionValue);
    error YN_PositionAboveQueueMinimum(uint256 positionValueUsdfr, uint256 minRedemptionValue);
    error YN_NotWithdrawalOwner(uint256 requestId, address caller);
    error YN_NothingClaimable(uint256 requestId);
    error YN_ZeroSharesMinted();
    error YN_AccrualStale();
    error YN_ShortfallLockedUntilProgramEndOrExit(uint64 unlocksAt);
    error YN_ProgramStillActive(uint64 endsAt);
    error YN_PreLaunchSubsidyLocked(uint64 unlocksAt);
    error YN_ExceedsExcessSubsidy(uint256 requested, uint256 maxWithdrawable);
    error YN_ExceedsRescuableBalance(address token, uint256 requested, uint256 maxRescuable);
    error YN_UnexpectedAssetDelta(uint256 expectedMin, uint256 actual);

    constructor(
        address admin_,
        address guardian_,
        address complianceAdmin_,
        address sylva_,
        address treasury_,
        address usdc_,
        address usdfr_,
        address susdfr_,
        address controller_,
        address queue_,
        address compliance_,
        uint256 initialTvlCapUsdc_
    ) AccessControlDefaultAdminRules(DEFAULT_ADMIN_TRANSFER_DELAY, admin_) {
        if (
            admin_ == address(0) || guardian_ == address(0) || complianceAdmin_ == address(0)
                || sylva_ == address(0) || treasury_ == address(0) || usdc_ == address(0) || usdfr_ == address(0)
                || susdfr_ == address(0) || controller_ == address(0) || queue_ == address(0)
                || compliance_ == address(0)
        ) revert YN_ZeroAddress();

        address ctrlReserves = _validateBindings(usdc_, usdfr_, susdfr_, controller_, queue_, compliance_);

        usdc = IERC20(usdc_);
        usdfr = IERC20(usdfr_);
        susdfr = IsUSDfr(susdfr_);
        controller = IMintRedeemController(controller_);
        queue = IRedemptionQueue(queue_);
        compliance = IComplianceRegistry(compliance_);
        reserves = IReserveManager(ctrlReserves);
        YieldNetworkVaultMath.Layout storage $ = _s();
        $.tvlCapUsdc = initialTvlCapUsdc_;
        $.lossScaleWad = WAD;
        MAX_FLOOR_FACTOR = YieldNetworkVaultMath.computeMaxFloorFactor();

        _grantRole(GUARDIAN_ROLE, guardian_);
        _grantRole(COMPLIANCE_ROLE, complianceAdmin_);
        _grantRole(TREASURY_ROLE, treasury_);
        _setRoleAdmin(SYLVA_ROLE, SYLVA_ROLE);
        _grantRole(SYLVA_ROLE, sylva_);

        emit TvlCapUpdated(0, initialTvlCapUsdc_);
    }

    function _validateBindings(
        address usdc_,
        address usdfr_,
        address susdfr_,
        address controller_,
        address queue_,
        address compliance_
    ) internal view returns (address ctrlReserves) {
        _requireCode(usdc_);
        _requireCode(usdfr_);
        _requireCode(susdfr_);
        _requireCode(controller_);
        _requireCode(queue_);
        _requireCode(compliance_);

        uint8 dec = IERC20Metadata(usdc_).decimals();
        if (dec != 6) revert YN_InvalidDecimals(usdc_, 6, dec);
        dec = IERC20Metadata(usdfr_).decimals();
        if (dec != 18) revert YN_InvalidDecimals(usdfr_, 18, dec);
        dec = IERC20Metadata(susdfr_).decimals();
        if (dec != 24) revert YN_InvalidDecimals(susdfr_, 24, dec);

        if (IsUSDfr(susdfr_).asset() != usdfr_ || IsUSDfr(susdfr_).redemptionQueue() != queue_) {
            revert YN_InvalidProtocolBinding();
        }
        address ctrlUsdfr;
        address ctrlCompliance;
        (ctrlUsdfr, ctrlCompliance, ctrlReserves) = IMintRedeemController(controller_).modules();
        if (ctrlUsdfr != usdfr_ || ctrlCompliance != compliance_ || ctrlReserves == address(0)) {
            revert YN_InvalidProtocolBinding();
        }
        _requireCode(ctrlReserves);
        if (IReserveManager(ctrlReserves).usdc() != usdc_) {
            revert YN_InvalidProtocolBinding();
        }
        (address qVault, address qUsdfr, address qReserves) = IQueueModulesExt(queue_).modules();
        if (qVault != susdfr_ || qUsdfr != usdfr_ || qReserves != ctrlReserves) {
            revert YN_InvalidProtocolBinding();
        }
        (uint256 feeIdx, uint256 exitIdx) = IsUSDfr(susdfr_).accountingIndices();
        if (feeIdx == 0 || feeIdx > 1e27 || exitIdx < 1e27) revert YN_InvalidProtocolBinding();

        _requireNoLegacyVesting(susdfr_, ctrlReserves);
    }

    // ── Deposit Path ─────────────────────────────────────────────────────

    function deposit(uint256 usdcAmount, uint256 minSharesOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 sharesOut)
    {
        YieldNetworkVaultMath.Layout storage $ = _s();
        if (block.timestamp > deadline) revert YN_DeadlineExpired(deadline, block.timestamp);
        if ($.depositsPaused) revert YN_DepositsPaused();
        if (IUSDfrPause(address(usdfr)).paused()) revert YN_UsdfrPaused();
        _requireNonZero(usdcAmount);
        _requireNotSanctioned(msg.sender);
        if ($.allowlistEnabled && !$.depositorAllowed[msg.sender]) revert YN_DepositorNotAllowlisted(msg.sender);
        if (!compliance.isProtocolExempt(address(this))) revert YN_VaultNotProtocolExempt();
        if ($.launchAt == 0) _reconcilePointsIfWired();
        _requireNoLegacyVesting(address(susdfr), address(reserves));

        // CRV-YN4-09: Catch up continuous accrual BEFORE minDepositUsdc() and impairment checks.
        _ensureFreshAccrual();
        YieldNetworkVaultMath.prepareDeposit(
            $,
            YieldNetworkVaultMath.DepositPrep({
                susdfr: susdfr,
                queue: queue,
                depositor: msg.sender,
                usdcAmount: usdcAmount,
                tvlCapUsdc: $.tvlCapUsdc,
                maxFloorFactor: MAX_FLOOR_FACTOR,
                minFirstDepositUsdc: MIN_FIRST_DEPOSIT_USDC,
                minSubsequentDepositUsdc: MIN_DEPOSIT_USDC
            })
        );

        uint256 usdfrDelta;
        (usdfrDelta, sharesOut) = _pullMintAndStake(msg.sender, usdcAmount, minSharesOut);
        YieldNetworkVaultMath.recordDeposit($, susdfr, msg.sender, usdcAmount, usdfrDelta, sharesOut);
    }

    function _pullMintAndStake(address depositor, uint256 usdcAmount, uint256 minSharesOut)
        internal
        returns (uint256 usdfrDelta, uint256 sharesOut)
    {
        uint256 usdcBefore = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(depositor, address(this), usdcAmount);
        uint256 usdcReceived = usdc.balanceOf(address(this)) - usdcBefore;
        if (usdcReceived != usdcAmount) revert YN_UnexpectedAssetDelta(usdcAmount, usdcReceived);

        uint256 usdfrBefore = usdfr.balanceOf(address(this));
        usdc.forceApprove(address(controller), usdcAmount);
        uint256 usdfrOut = controller.mint(usdcAmount);
        usdc.forceApprove(address(controller), 0);
        usdfrDelta = usdfr.balanceOf(address(this)) - usdfrBefore;
        if (usdfrDelta < usdfrOut || usdfrOut == 0) revert YN_UnexpectedAssetDelta(usdfrOut, usdfrDelta);

        uint256 sharesBefore = susdfr.balanceOf(address(this));
        usdfr.forceApprove(address(susdfr), usdfrDelta);
        sharesOut = susdfr.deposit(usdfrDelta, address(this));
        usdfr.forceApprove(address(susdfr), 0);
        uint256 sharesDelta = susdfr.balanceOf(address(this)) - sharesBefore;
        if (sharesDelta < sharesOut || sharesOut == 0) revert YN_ZeroSharesMinted();
        if (sharesOut < minSharesOut) revert YN_SlippageExceeded(minSharesOut, sharesOut);
    }

    // ── Normal Withdrawal Path (Canonical 21-Day RedemptionQueue) ────────

    function requestWithdraw(uint256 shares) external nonReentrant returns (uint256 queueRequestId) {
        _requireNonZero(shares);
        _requireNotSanctioned(msg.sender);
        _ensureFreshAccrual();
        (uint256 currentFactor, uint256 effRate) = YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
        YieldNetworkVaultMath.settleUserAt(_s(), susdfr, msg.sender, currentFactor, effRate);
        (queueRequestId, ) = YieldNetworkVaultMath.executeWithdraw(
            _s(),
            YieldNetworkVaultMath.WithdrawCall({
                susdfr: susdfr,
                queue: queue,
                owner: msg.sender,
                shares: shares,
                minSharesOut: 0,
                effRate: effRate,
                withdrawAll: false
            })
        );
    }

    function requestWithdrawAll(uint256 minSharesOut)
        external
        nonReentrant
        returns (uint256 queueRequestId, uint256 sharesQueued)
    {
        _requireNotSanctioned(msg.sender);
        _ensureFreshAccrual();
        (uint256 currentFactor, uint256 effRate) = YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
        YieldNetworkVaultMath.settleUserAt(_s(), susdfr, msg.sender, currentFactor, effRate);
        return YieldNetworkVaultMath.executeWithdraw(
            _s(),
            YieldNetworkVaultMath.WithdrawCall({
                susdfr: susdfr,
                queue: queue,
                owner: msg.sender,
                shares: 0,
                minSharesOut: minSharesOut,
                effRate: effRate,
                withdrawAll: true
            })
        );
    }

    function withdrawDustAsSUSDfr() external nonReentrant returns (uint256 sharesOut) {
        _requireNotSanctioned(msg.sender);
        _ensureFreshAccrual();
        (uint256 currentFactor, uint256 effRate) = YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
        YieldNetworkVaultMath.settleUserAt(_s(), susdfr, msg.sender, currentFactor, effRate);
        return YieldNetworkVaultMath.withdrawDustAsSUSDfr(_s(), susdfr, queue, msg.sender, effRate);
    }

    function _claimQueueUsdfr(uint256 queueRequestId) internal returns (uint256 usdfrBefore, uint256 usdfrDelta) {
        _requireNotSanctioned(msg.sender);
        if (IUSDfrPause(address(usdfr)).paused()) revert YN_UsdfrPaused();
        YieldNetworkVaultMath.WithdrawalRecord storage rec = _s().withdrawals[queueRequestId];
        if (rec.owner != msg.sender) revert YN_NotWithdrawalOwner(queueRequestId, msg.sender);

        usdfrBefore = usdfr.balanceOf(address(this));
        uint256 claimed = queue.claim(queueRequestId);
        usdfrDelta = usdfr.balanceOf(address(this)) - usdfrBefore;
        if (usdfrDelta == 0 || claimed == 0) revert YN_NothingClaimable(queueRequestId);
        rec.claimedUsdfr += usdfrDelta;
    }

    function claimWithdrawal(uint256 queueRequestId, uint256 minUsdcOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 usdcOut)
    {
        _ensureFreshAccrual();
        (uint256 usdfrBefore, uint256 usdfrDelta) = _claimQueueUsdfr(queueRequestId);

        uint256 usdcBefore = usdc.balanceOf(address(this));
        usdfr.forceApprove(address(controller), usdfrDelta);
        usdcOut = controller.redeem(usdfrDelta, minUsdcOut, deadline);
        usdfr.forceApprove(address(controller), 0);
        uint256 usdcDelta = usdc.balanceOf(address(this)) - usdcBefore;
        if (usdcDelta < usdcOut || usdcDelta < minUsdcOut) revert YN_UnexpectedAssetDelta(minUsdcOut, usdcDelta);

        uint256 usdfrAfter = usdfr.balanceOf(address(this));
        uint256 usdfrDust = usdfrAfter > usdfrBefore ? usdfrAfter - usdfrBefore : 0;

        usdc.safeTransfer(msg.sender, usdcDelta);
        if (usdfrDust > 0) {
            usdfr.safeTransfer(msg.sender, usdfrDust);
        }
        usdcOut = usdcDelta;

        emit WithdrawalClaimed(msg.sender, queueRequestId, usdfrDelta, usdcDelta, usdfrDust, false);
    }

    function claimWithdrawalAsUSDfr(uint256 queueRequestId) external nonReentrant returns (uint256 usdfrOut) {
        (, usdfrOut) = _claimQueueUsdfr(queueRequestId);
        usdfr.safeTransfer(msg.sender, usdfrOut);
        emit WithdrawalClaimed(msg.sender, queueRequestId, usdfrOut, 0, 0, true);
    }

    // ── Sylva Shortfall Escrow & Treasury Surplus Share Claims ───────────

    function fundSubsidy(uint256 usdcAmount) external nonReentrant {
        _requireNonZero(usdcAmount);
        _requireNotSanctioned(msg.sender);
        // CRV-YN4-07: Pre-launch subsidy funding is strictly SYLVA_ROLE-only so every pre-launch
        // deposit arms the 7-day anti-front-run cooldown while eliminating external 1-wei griefing.
        if (_s().launchAt == 0) {
            _checkRole(SYLVA_ROLE, msg.sender);
        }
        uint256 before = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), usdcAmount);
        uint256 received = usdc.balanceOf(address(this)) - before;
        if (received != usdcAmount) revert YN_UnexpectedAssetDelta(usdcAmount, received);

        _s().subsidyBalanceUsdc += received;
        _s().totalSubsidyFundedUsdc += received;
        if (_s().launchAt == 0) {
            _s().preLaunchSubsidyUnlockAt = uint64(block.timestamp) + PRE_LAUNCH_WITHDRAW_COOLDOWN;
        }

        emit SubsidyFunded(msg.sender, received, _s().subsidyBalanceUsdc);
    }

    function claimShortfall() external nonReentrant returns (uint256 usdcPaid) {
        _requireNotSanctioned(msg.sender);
        _ensureFreshAccrual();
        return YieldNetworkVaultMath.executeClaimShortfall(_s(), usdc, susdfr, MAX_FLOOR_FACTOR, msg.sender);
    }

    function _requirePostProgramAndCheckpoint(address to, uint256 amount) internal {
        _requireNonZeroAddr(to);
        if (to == address(this)) revert YN_InvalidRecipient(to);
        _requireNonZero(amount);
        _requireNotSanctioned(msg.sender);
        _requireNotSanctioned(to);
        if (_s().launchAt != 0) {
            uint64 endsAt = _s().launchAt + PROGRAM_DURATION;
            if (block.timestamp < endsAt) revert YN_ProgramStillActive(endsAt);
            _ensureFreshAccrual();
            YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
        } else if (block.timestamp < _s().preLaunchSubsidyUnlockAt) {
            revert YN_PreLaunchSubsidyLocked(_s().preLaunchSubsidyUnlockAt);
        }
    }

    function claimSurplusShares(address to, uint256 shares) external onlyRole(TREASURY_ROLE) nonReentrant {
        _requirePostProgramAndCheckpoint(to, shares);
        if (shares > _s().claimableSurplusShares) {
            revert YN_InsufficientSurplusShares(shares, _s().claimableSurplusShares);
        }

        _s().claimableSurplusShares -= shares;
        IERC20(address(susdfr)).safeTransfer(to, shares);

        emit SurplusSharesClaimed(to, shares, _s().claimableSurplusShares);
    }

    function checkpoint() external nonReentrant {
        _ensureFreshAccrual();
        YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
    }

    function settleUsers(address[] calldata accounts) external nonReentrant {
        _ensureFreshAccrual();
        (uint256 currentFactor, uint256 effRate) = YieldNetworkVaultMath.checkpointGlobal(_s(), susdfr, MAX_FLOOR_FACTOR);
        uint256 len = accounts.length;
        for (uint256 i = 0; i < len; ++i) {
            address acct = accounts[i];
            if (acct == address(0)) continue;
            YieldNetworkVaultMath.UserAccount storage u = _s().users[acct];
            if (u.programSettled || (u.activeShares == 0 && !u.countedUnsettled)) continue;
            YieldNetworkVaultMath.settleUserAt(_s(), susdfr, acct, currentFactor, effRate);
        }
    }

    function withdrawExcessSubsidy(address to, uint256 amount) external onlyRole(SYLVA_ROLE) nonReentrant {
        _requirePostProgramAndCheckpoint(to, amount);

        uint256 maxWithdrawable = excessSubsidyUsdc();
        if (amount > maxWithdrawable) revert YN_ExceedsExcessSubsidy(amount, maxWithdrawable);

        _s().subsidyBalanceUsdc -= amount;
        usdc.safeTransfer(to, amount);

        emit ExcessSubsidyWithdrawn(to, amount, _s().subsidyBalanceUsdc);
    }

    // ── Admin / Guardian / Compliance Controls ───────────────────────────

    function setTvlCap(uint256 newCapUsdc) external onlyRole(DEFAULT_ADMIN_ROLE) {
        YieldNetworkVaultMath.Layout storage $ = _s();
        uint256 oldCap = $.tvlCapUsdc;
        if (oldCap == newCapUsdc) return;
        $.tvlCapUsdc = newCapUsdc;
        emit TvlCapUpdated(oldCap, newCapUsdc);
    }

    function setAllowlistEnabled(bool enabled) external onlyRole(COMPLIANCE_ROLE) {
        YieldNetworkVaultMath.Layout storage $ = _s();
        if ($.allowlistEnabled == enabled) return;
        $.allowlistEnabled = enabled;
        emit AllowlistToggled(enabled);
    }

    function setDepositorsAllowed(address[] calldata accounts, bool allowed) external onlyRole(COMPLIANCE_ROLE) {
        YieldNetworkVaultMath.Layout storage $ = _s();
        uint256 len = accounts.length;
        for (uint256 i = 0; i < len; ++i) {
            address acct = accounts[i];
            if (acct == address(0)) revert YN_ZeroAddress();
            if ($.depositorAllowed[acct] == allowed) continue;
            $.depositorAllowed[acct] = allowed;
            emit DepositorAllowedUpdated(acct, allowed);
        }
    }

    function setDepositsPaused(bool paused_) external {
        if (paused_) {
            if (!hasRole(GUARDIAN_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
                _checkRole(GUARDIAN_ROLE, msg.sender);
            }
        } else {
            _checkRole(DEFAULT_ADMIN_ROLE, msg.sender);
        }
        YieldNetworkVaultMath.Layout storage $ = _s();
        if ($.depositsPaused == paused_) return;
        $.depositsPaused = paused_;
        emit DepositsPausedUpdated(paused_);
    }

    function rescueExcessToken(address token, address to, uint256 amount)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        nonReentrant
    {
        _requireNonZeroAddr(token);
        _requireNonZeroAddr(to);
        if (to == address(this)) revert YN_InvalidRecipient(to);
        _requireNonZero(amount);
        _requireNotSanctioned(msg.sender);
        _requireNotSanctioned(to);

        uint256 bal = IERC20(token).balanceOf(address(this));
        uint256 protected = 0;
        if (token == address(usdc)) {
            protected = _s().subsidyBalanceUsdc;
        } else if (token == address(susdfr)) {
            protected = _s().totalActiveShares + _s().claimableSurplusShares;
        }
        uint256 maxRescuable = bal > protected ? bal - protected : 0;
        if (amount > maxRescuable) revert YN_ExceedsRescuableBalance(token, amount, maxRescuable);

        IERC20(token).safeTransfer(to, amount);
        emit ExcessTokenRescued(token, to, amount);
    }

    // ── Public State Getters & Views ─────────────────────────────────────

    function tvlCapUsdc() external view returns (uint256) { return _s().tvlCapUsdc; }
    function allowlistEnabled() external view returns (bool) { return _s().allowlistEnabled; }
    function depositsPaused() external view returns (bool) { return _s().depositsPaused; }
    function depositorAllowed(address account) external view returns (bool) { return _s().depositorAllowed[account]; }
    function launchAt() external view returns (uint64) { return _s().launchAt; }
    function lastAccrualAt() external view returns (uint64) { return _s().lastAccrualAt; }
    function preLaunchSubsidyUnlockAt() external view returns (uint64) { return _s().preLaunchSubsidyUnlockAt; }
    function lastRate() external view returns (uint256) { return _s().lastRate; }
    function lastConservativeRate() external view returns (uint256) { return _s().lastConservativeRate; }
    function lossScaleWad() external view returns (uint256) { return _s().lossScaleWad; }
    function accNetYieldPerShare() external view returns (int256) { return _s().accNetYieldPerShare; }
    function finalRateAtProgramEnd() external view returns (uint256) { return _s().finalRateAtProgramEnd; }
    function programFinalized() external view returns (bool) { return _s().programFinalized; }
    function totalActiveShares() external view returns (uint256) { return _s().totalActiveShares; }
    function totalActivePrincipal18() external view returns (uint256) { return _s().totalActivePrincipal18; }
    function totalPrincipalFloorProduct36() external view returns (uint256) { return _s().totalPrincipalFloorProduct36; }
    function unsettledUserCount() external view returns (uint256) { return _s().unsettledUserCount; }
    function totalDepositedUsdc() external view returns (uint256) { return _s().totalDepositedUsdc; }
    function claimableSurplusShares() external view returns (uint256) { return _s().claimableSurplusShares; }
    function totalSurplusSharesRetained() external view returns (uint256) { return _s().totalSurplusSharesRetained; }
    function subsidyBalanceUsdc() external view returns (uint256) { return _s().subsidyBalanceUsdc; }
    function totalSubsidyFundedUsdc() external view returns (uint256) { return _s().totalSubsidyFundedUsdc; }
    function totalOwedShortfallUsdc() external view returns (uint256) { return _s().totalOwedShortfallUsdc; }
    function totalClaimedShortfall18() external view returns (uint256) { return _s().totalClaimedShortfall18; }
    function lossEventCount() external view returns (uint256) { return _s().lossEvents.length; }

    function users(address account)
        external
        view
        returns (
            uint256 activeShares,
            uint256 activePrincipal18,
            uint256 depositedBasis18,
            uint256 floorFactorPaid,
            int256 yieldIndexPaid,
            uint256 cumReq18,
            int256 cumActSigned18,
            uint256 claimedShortfall18,
            uint256 settledSurplus18,
            uint256 owedUsdcSnapshot,
            bool countedUnsettled,
            bool programSettled
        )
    {
        YieldNetworkVaultMath.UserAccount storage u = _s().users[account];
        return (
            u.activeShares,
            u.activePrincipal18,
            u.depositedBasis18,
            u.floorFactorPaid,
            u.yieldIndexPaid,
            u.cumReq18,
            u.cumActSigned18,
            u.claimedShortfall18,
            u.settledSurplus18,
            u.owedUsdcSnapshot,
            u.countedUnsettled,
            u.programSettled
        );
    }

    function withdrawals(uint256 requestId)
        external
        view
        returns (address owner, uint256 shares, uint64 requestedAt, uint256 claimedUsdfr)
    {
        YieldNetworkVaultMath.WithdrawalRecord storage w = _s().withdrawals[requestId];
        return (w.owner, w.shares, w.requestedAt, w.claimedUsdfr);
    }

    function programEndsAt() public view returns (uint64) {
        return _s().launchAt == 0 ? 0 : _s().launchAt + PROGRAM_DURATION;
    }

    function programState() public view returns (uint8) {
        uint64 l = _s().launchAt;
        if (l == 0) return 0;
        if (block.timestamp >= l + PROGRAM_DURATION) return 4;
        uint64 elapsed = uint64(block.timestamp) - l;
        if (elapsed < TIER1_DURATION) return 1;
        if (elapsed < TIER1_DURATION + TIER2_DURATION) return 2;
        return 3;
    }

    function currentFloorTier() public view returns (uint8 tier, uint16 floorBps, uint64 secondsRemainingInProgram) {
        uint64 l = _s().launchAt;
        if (l == 0) return (0, TIER1_FLOOR_BPS, PROGRAM_DURATION);
        uint64 endsAt = l + PROGRAM_DURATION;
        if (block.timestamp >= endsAt) return (0, 0, 0);

        uint64 elapsed = uint64(block.timestamp) - l;
        secondsRemainingInProgram = endsAt - uint64(block.timestamp);
        if (elapsed < TIER1_DURATION) return (1, TIER1_FLOOR_BPS, secondsRemainingInProgram);
        if (elapsed < TIER1_DURATION + TIER2_DURATION) return (2, TIER2_FLOOR_BPS, secondsRemainingInProgram);
        return (3, TIER3_FLOOR_BPS, secondsRemainingInProgram);
    }

    function minDepositUsdc() public view returns (uint256) {
        return YieldNetworkVaultMath.minDepositUsdc(_s(), susdfr, queue, MIN_FIRST_DEPOSIT_USDC, MIN_DEPOSIT_USDC);
    }

    function isAccrualFresh() external view returns (bool) {
        IContinuousAccrual.Snapshot memory snap = IContinuousAccrual(address(reserves)).accrualSnapshot();
        return !snap.enabled || snap.fresh;
    }

    function floorFactorAt(uint64 ts) public view returns (uint256) {
        return YieldNetworkVaultMath.floorFactorAt(_s().launchAt, MAX_FLOOR_FACTOR, ts);
    }

    function totalActiveAssetsUsdfr() public view returns (uint256) {
        return _s().totalActiveShares == 0 ? 0 : susdfr.convertToAssets(_s().totalActiveShares);
    }

    function reservedSubsidyObligationUsdc() public view returns (uint256) {
        return YieldNetworkVaultMath.reservedSubsidyObligationUsdc(_s(), susdfr, MAX_FLOOR_FACTOR);
    }

    function excessSubsidyUsdc() public view returns (uint256) {
        if (_s().launchAt != 0 && block.timestamp < _s().launchAt + PROGRAM_DURATION) return 0;
        if (_s().launchAt == 0 && block.timestamp < _s().preLaunchSubsidyUnlockAt) return 0;
        uint256 reserved = reservedSubsidyObligationUsdc();
        return _s().subsidyBalanceUsdc > reserved ? _s().subsidyBalanceUsdc - reserved : 0;
    }

    function previewUserShortfall(address account)
        external
        view
        returns (
            uint256 totalAccruedUsdc,
            uint256 claimedUsdc,
            uint256 claimableNowUsdc,
            uint256 pendingSylvaTopUpUsdc,
            bool claimUnlocked
        )
    {
        return YieldNetworkVaultMath.previewUserShortfall(_s(), susdfr, MAX_FLOOR_FACTOR, account);
    }

    function previewUserFixedTerm(address account)
        external
        view
        returns (
            uint256 grossActiveShares,
            uint256 pendingSurplusShares,
            uint256 netWithdrawableShares,
            uint256 pendingSurplusUsdfr,
            uint256 settledSurplusUsdfr,
            uint256 unpaidShortfallUsdc,
            bool isProgramSettled
        )
    {
        return YieldNetworkVaultMath.previewUserFixedTerm(_s(), susdfr, MAX_FLOOR_FACTOR, account);
    }

    function getUserRequestIds(address account) external view returns (uint256[] memory) {
        return _s().userRequestIds[account];
    }

    function getUserRequestCount(address account) external view returns (uint256) {
        return _s().userRequestIds[account].length;
    }

    function getUserRequestIdsSlice(address account, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory slice)
    {
        uint256[] storage ids = _s().userRequestIds[account];
        uint256 total = ids.length;
        if (offset >= total || limit == 0) return new uint256[](0);
        uint256 count = Math.min(total - offset, limit);
        uint256 end = offset + count;
        slice = new uint256[](count);
        for (uint256 i = offset; i < end; ++i) {
            slice[i - offset] = ids[i];
        }
    }

    // ── Internal Guard Helpers ───────────────────────────────────────────

    function _requireCode(address target) internal view {
        if (target.code.length == 0) revert YN_NotAContract(target);
    }

    function _requireNonZero(uint256 val) internal pure {
        if (val == 0) revert YN_ZeroAmount();
    }

    function _requireNonZeroAddr(address a) internal pure {
        if (a == address(0)) revert YN_ZeroAddress();
    }

    function _requireNotSanctioned(address acct) internal view {
        if (compliance.isJurisdictionBlocked(acct)) revert YN_SanctionedAddress(acct);
    }

    function _requireNoLegacyVesting(address susdfr_, address expectedReserves) internal view {
        if (
            ISusdfrBindingExt(susdfr_).yieldVestingPeriod() != 0
                || IsUSDfr(susdfr_).unvestedYield() != 0
                || ISusdfrBindingExt(susdfr_).accrualReserve() != expectedReserves
        ) {
            revert YN_LegacyVestingActive();
        }
    }

    /// @dev CRV-YN41-07: Self-heal any stale pre-exemption `PointsModule.trackedBalances(address(this))`
    ///      across both `sUSDfr.pointsModule()` and `USDfr.pointsModule()` on launch deposit.
    function _reconcilePointsIfWired() internal {
        address susdfrPm = _readPointsModule(address(susdfr));
        if (susdfrPm != address(0)) {
            try IPointsReconcile(susdfrPm).reconcile(address(this)) {} catch {}
        }
        address usdfrPm = _readPointsModule(address(usdfr));
        if (usdfrPm != address(0) && usdfrPm != susdfrPm) {
            try IPointsReconcile(usdfrPm).reconcile(address(this)) {} catch {}
        }
    }

    function _readPointsModule(address token) internal view returns (address) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("pointsModule()"));
        if (!ok || data.length != 32) return address(0);
        uint256 word = abi.decode(data, (uint256));
        if (word == 0 || word > type(uint160).max) return address(0);
        address pm = address(uint160(word));
        return pm.code.length == 0 ? address(0) : pm;
    }

    function _ensureFreshAccrual() internal {
        IContinuousAccrual.Snapshot memory snap = IContinuousAccrual(address(reserves)).accrualSnapshot();
        if (!snap.enabled || snap.fresh) return;
        for (uint256 i = 0; i < MAX_ACCRUAL_CHECKPOINT_LOOPS; ++i) {
            (, bool freshNow) = IReserveAccrualCheckpointer(address(reserves)).checkpointAccrual(
                ACCRUAL_CHECKPOINT_BATCH
            );
            if (freshNow) return;
        }
        if (!IContinuousAccrual(address(reserves)).accrualSnapshot().fresh) {
            revert YN_AccrualStale();
        }
    }
}
