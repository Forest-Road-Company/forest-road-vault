// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IContinuousAccrual} from "../src/interfaces/IContinuousAccrual.sol";
import {IsUSDfr} from "../src/interfaces/IsUSDfr.sol";
import {YieldNetworkVault} from "../src/partners/YieldNetworkVault.sol";
import {YieldNetworkVaultMath} from "../src/partners/YieldNetworkVaultMath.sol";

// ── Realistic Protocol Mocks for Unit, Fuzz & Invariant Testing ──────────

contract MockUSDC6 is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockOtherERC20 is ERC20 {
    constructor() ERC20("Other", "OTH") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockUSDfr18 is ERC20 {
    bool public paused;

    constructor() ERC20("USDfr", "USDfr") {}

    function setPaused(bool p) external {
        paused = p;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function burn(address from, uint256 amount) external {
        _burn(from, amount);
    }
}

contract MockComplianceRegistry {
    mapping(address => bool) public blocked;
    mapping(address => bool) public allowed;
    mapping(address => bool) public protocolExempt;

    function setBlocked(address acct, bool isBlocked) external {
        blocked[acct] = isBlocked;
    }

    function setAllowed(address acct, bool isAllowed_) external {
        allowed[acct] = isAllowed_;
    }

    function setProtocolExempt(address acct, bool exempt) external {
        protocolExempt[acct] = exempt;
    }

    function isJurisdictionBlocked(address acct) external view returns (bool) {
        return blocked[acct];
    }

    function isAllowed(address acct) external view returns (bool) {
        return allowed[acct];
    }

    function isProtocolExempt(address acct) external view returns (bool) {
        return protocolExempt[acct];
    }
}

contract MockReserveManager {
    address public immutable usdc;
    bool public accrualEnabled;
    bool public accrualFresh = true;
    uint256 public pendingBoundaries;

    constructor(address usdc_) {
        usdc = usdc_;
    }

    function setAccrualState(bool enabled_, bool fresh_, uint256 pendingBoundaries_) external {
        accrualEnabled = enabled_;
        accrualFresh = fresh_;
        pendingBoundaries = pendingBoundaries_;
    }

    function accrualSnapshot() external view returns (IContinuousAccrual.Snapshot memory snap) {
        snap.enabled = accrualEnabled;
        snap.fresh = accrualFresh;
        snap.accruedThrough = uint64(block.timestamp);
    }

    function checkpointAccrual(uint256 maximum) external returns (uint256 processed, bool fresh) {
        if (!accrualEnabled || accrualFresh) return (0, true);
        processed = pendingBoundaries > maximum ? maximum : pendingBoundaries;
        pendingBoundaries -= processed;
        if (pendingBoundaries == 0) {
            accrualFresh = true;
        }
        fresh = accrualFresh;
    }
}

contract MockSusdfr24 is ERC20 {
    MockUSDfr18 public immutable assetToken;
    address public redemptionQueue;
    address public accrualReserve;
    address public impairmentSource;
    uint256 public exchangeRate = 1.05e18; // 18-dec USDfr per 1e24 share
    uint256 public highWaterMark = 1.05e18;
    uint256 public feeRateOverride;
    uint64 public yieldVestingPeriod;
    uint256 public unvestedYield;
    uint16 public managementFeeBps;
    uint16 public performanceFeeBps;
    uint256 public feeDilutionIndexRay = 1e27;
    uint256 public exitForfeitureIndexRay = 1e27;

    constructor(MockUSDfr18 asset_) ERC20("Staked USDfr", "sUSDfr") {
        assetToken = asset_;
    }

    function accountingIndices() external view returns (uint256, uint256) {
        return (feeDilutionIndexRay, exitForfeitureIndexRay);
    }

    function setManagementFeeBps(uint16 bps) external {
        managementFeeBps = bps;
    }

    function setPerformanceFeeBps(uint16 bps) external {
        performanceFeeBps = bps;
    }

    function setHighWaterMark(uint256 hwm) external {
        highWaterMark = hwm;
    }

    function setFeeExchangeRate(uint256 r) external {
        feeRateOverride = r;
    }

    function setVesting(uint64 period, uint256 unvested) external {
        yieldVestingPeriod = period;
        unvestedYield = unvested;
    }

    function setAccrualReserve(address r) external {
        accrualReserve = r;
    }

    function accrueFees() external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function decimals() public pure override returns (uint8) {
        return 24;
    }

    function asset() external view returns (address) {
        return address(assetToken);
    }

    function setRedemptionQueue(address q) external {
        redemptionQueue = q;
    }

    function setExchangeRate(uint256 newRate) external {
        exchangeRate = newRate;
        if (newRate > highWaterMark) highWaterMark = newRate;
    }

    /// @notice Simulates canonical `sUSDfr._accrueFees()` share dilution: `totalAssets()` stays
    ///         constant while fee shares are minted to `address(0xFEE)`, lowering `exchangeRate`.
    function simulateFeeDrop(uint256 newRate) external {
        require(newRate > 0 && newRate <= exchangeRate, "bad fee drop");
        uint256 sup = totalSupply();
        if (sup > 0 && newRate < exchangeRate) {
            uint256 feeShares = Math.mulDiv(sup, exchangeRate - newRate, newRate, Math.Rounding.Ceil);
            if (feeShares > 0) _mint(address(0xFEE), feeShares);
        }
        if (newRate < exchangeRate) {
            feeDilutionIndexRay = Math.mulDiv(feeDilutionIndexRay, newRate, exchangeRate, Math.Rounding.Floor);
            if (feeDilutionIndexRay == 0) feeDilutionIndexRay = 1;
        }
        exchangeRate = newRate;
    }

    function totalAssets() public view returns (uint256) {
        return Math.mulDiv(totalSupply(), exchangeRate, 1e24);
    }

    function currentExchangeRate() external view returns (uint256) {
        return exchangeRate;
    }

    function feeExchangeRate() external view returns (uint256) {
        return feeRateOverride > 0 ? feeRateOverride : exchangeRate;
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, exchangeRate, 1e24);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, exchangeRate, 1e24);
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return Math.mulDiv(assets, 1e24, exchangeRate);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        assetToken.transferFrom(msg.sender, address(this), assets);
        shares = convertToShares(assets);
        _mint(receiver, shares);
    }

    function redeemFromQueue(uint256 shares, address receiver) external returns (uint256 assets) {
        require(msg.sender == redemptionQueue, "queue only");
        assets = convertToAssets(shares);
        _burn(msg.sender, shares);
        assetToken.mint(receiver, assets);
    }
}

contract MockController {
    MockUSDC6 public immutable usdc;
    MockUSDfr18 public immutable usdfr;
    MockComplianceRegistry public immutable compliance;
    MockReserveManager public immutable reserves;
    bool public redeemPaused;
    uint256 public subParBps = 10_000; // 10_000 = par

    error Controller_NotKYCAllowed(address account);
    error Controller_DeadlinePassed(uint256 deadline, uint256 nowTs);
    error Controller_SlippageExceeded(uint256 minOut, uint256 actualOut);
    error Controller_AmountTooSmall(uint256 usdfrAmount);

    constructor(MockUSDC6 u, MockUSDfr18 f, MockComplianceRegistry c, MockReserveManager r) {
        usdc = u;
        usdfr = f;
        compliance = c;
        reserves = r;
    }

    function modules() external view returns (address, address, address) {
        return (address(usdfr), address(compliance), address(reserves));
    }

    function setRedeemPaused(bool p) external {
        redeemPaused = p;
    }

    function setSubParBps(uint256 bps) external {
        subParBps = bps;
    }

    function mint(uint256 usdcAmount) external returns (uint256 usdfrOut) {
        if (!compliance.isAllowed(msg.sender)) revert Controller_NotKYCAllowed(msg.sender);
        usdc.transferFrom(msg.sender, address(this), usdcAmount);
        usdfrOut = usdcAmount * 1e12;
        usdfr.mint(msg.sender, usdfrOut);
    }

    /// @dev Mirrors real MintRedeemController: snaps burn down to whole 1e12 grid (leaving dust unburned)
    ///      and enforces deadline + minUsdcOut + KYC allowlist.
    function redeem(uint256 usdfrAmount, uint256 minUsdcOut, uint256 deadline) external returns (uint256 usdcOut) {
        require(!redeemPaused, "redeem paused");
        IContinuousAccrual.Snapshot memory snap = reserves.accrualSnapshot();
        require(!snap.enabled || snap.fresh, "accrual stale");
        if (!compliance.isAllowed(msg.sender)) revert Controller_NotKYCAllowed(msg.sender);
        if (block.timestamp > deadline) revert Controller_DeadlinePassed(deadline, block.timestamp);
        uint256 wholeUsdc = usdfrAmount / 1e12;
        if (wholeUsdc == 0) revert Controller_AmountTooSmall(usdfrAmount);
        uint256 usdfrBurn = wholeUsdc * 1e12;
        usdcOut = Math.mulDiv(wholeUsdc, subParBps, 10_000);
        if (usdcOut < minUsdcOut) revert Controller_SlippageExceeded(minUsdcOut, usdcOut);
        usdfr.transferFrom(msg.sender, address(this), usdfrBurn);
        usdfr.burn(address(this), usdfrBurn);
        usdc.mint(msg.sender, usdcOut);
    }
}

contract MockRedemptionQueue {
    MockSusdfr24 public immutable susdfr;
    MockUSDfr18 public immutable usdfr;
    address public reservesOverride;
    uint64 public redeemCooldown = 21 days;
    uint256 public minRedemptionValue = 1e18; // $1 default
    uint256 public nextId = 1;
    uint256 public pricingSessionCount;

    error Queue_BelowMinRedemption(uint256 value, uint256 minimum);

    struct Req {
        address owner;
        uint256 sharesRemaining;
        uint256 assetsClaimable;
        uint256 epochRequested;
        uint256 requestedAt;
    }

    mapping(uint256 => Req) public reqs;

    constructor(MockSusdfr24 s, MockUSDfr18 f) {
        susdfr = s;
        usdfr = f;
    }

    function setMinRedemptionValue(uint256 v) external {
        minRedemptionValue = v;
    }

    function setReservesOverride(address r) external {
        reservesOverride = r;
    }

    function modules() external view returns (address, address, address) {
        return (
            address(susdfr), address(usdfr), reservesOverride != address(0) ? reservesOverride : susdfr.accrualReserve()
        );
    }

    function requestRedeem(uint256 shares) external returns (uint256 requestId) {
        uint256 val = susdfr.convertToAssets(shares);
        if (val < minRedemptionValue) revert Queue_BelowMinRedemption(val, minRedemptionValue);
        susdfr.transferFrom(msg.sender, address(this), shares);
        requestId = nextId++;
        reqs[requestId] = Req({
            owner: msg.sender,
            sharesRemaining: shares,
            assetsClaimable: 0,
            epochRequested: 1,
            requestedAt: block.timestamp
        });
    }

    function settleRequest(uint256 requestId, uint256 fillShares) external {
        Req storage r = reqs[requestId];
        require(block.timestamp >= r.requestedAt + redeemCooldown, "cooldown");
        require(fillShares > 0 && fillShares <= r.sharesRemaining, "bad fill");
        r.sharesRemaining -= fillShares;
        uint256 assets = susdfr.redeemFromQueue(fillShares, address(this));
        ++pricingSessionCount;
        r.assetsClaimable += assets;
    }

    function claim(uint256 requestId) external returns (uint256 assets) {
        Req storage r = reqs[requestId];
        require(r.owner == msg.sender, "not owner");
        assets = r.assetsClaimable;
        if (assets == 0) return 0;
        r.assetsClaimable = 0;
        usdfr.transfer(msg.sender, assets);
    }

    function request(uint256 requestId)
        external
        view
        returns (
            address owner,
            uint256 sharesRemaining,
            uint256 assetsClaimable,
            uint256 epochRequested,
            uint256 requestedAt
        )
    {
        Req storage r = reqs[requestId];
        return (r.owner, r.sharesRemaining, r.assetsClaimable, r.epochRequested, r.requestedAt);
    }

    function eligibleToSettleAt(uint256 requestId) external view returns (uint256) {
        return reqs[requestId].requestedAt + redeemCooldown;
    }
}

// ── Comprehensive Unit & Fuzz Suite ──────────────────────────────────────

contract YieldNetworkVaultTest is Test {
    MockUSDC6 internal usdc;
    MockUSDfr18 internal usdfr;
    MockComplianceRegistry internal compliance;
    MockReserveManager internal reserves;
    MockSusdfr24 internal susdfr;
    MockController internal controller;
    MockRedemptionQueue internal queue;
    YieldNetworkVault internal yn;

    address internal admin = makeAddr("admin");
    address internal guardian = makeAddr("guardian");
    address internal complianceAdmin = makeAddr("complianceAdmin");
    address internal sylva = makeAddr("sylva");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    uint256 internal constant INITIAL_RATE = 1.05e18;

    function setUp() public {
        vm.warp(1_800_000_000);

        usdc = new MockUSDC6();
        usdfr = new MockUSDfr18();
        compliance = new MockComplianceRegistry();
        reserves = new MockReserveManager(address(usdc));
        susdfr = new MockSusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        controller = new MockController(usdc, usdfr, compliance, reserves);
        queue = new MockRedemptionQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));
        susdfr.setExchangeRate(INITIAL_RATE);

        yn = new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            10_000_000 * 1e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);

        usdc.mint(sylva, 2_000_000 * 1e6);
        usdc.mint(alice, 15_000_000 * 1e6);
        usdc.mint(bob, 10_000_000 * 1e6);
        usdc.mint(carol, 5_000_000 * 1e6);

        vm.prank(sylva);
        usdc.approve(address(yn), type(uint256).max);
        vm.prank(alice);
        usdc.approve(address(yn), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(yn), type(uint256).max);
        vm.prank(carol);
        usdc.approve(address(yn), type(uint256).max);
    }

    function _deposit(address user, uint256 amount) internal returns (uint256 shares) {
        vm.prank(user);
        shares = yn.deposit(amount, 0, block.timestamp + 1 hours);
    }

    function _fundSubsidy(uint256 amount) internal {
        vm.prank(sylva);
        yn.fundSubsidy(amount);
    }

    // ── 1. Constructor, Roles & Governance Hardening (MEDIUM-03 & MEDIUM-04) ─

    function test_constructorValidationsAndIsolatedSylvaRole() public {
        // Zero address checks
        vm.expectRevert();
        new YieldNetworkVault(
            address(0),
            guardian,
            complianceAdmin,
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            1e6
        );
        vm.expectRevert(YieldNetworkVault.YN_ZeroAddress.selector);
        new YieldNetworkVault(
            admin,
            address(0),
            complianceAdmin,
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            1e6
        );
        vm.expectRevert(YieldNetworkVault.YN_ZeroAddress.selector);
        new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            address(0),
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            1e6
        );

        // EOA instead of contract
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_NotAContract.selector, alice));
        new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            sylva,
            alice,
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            1e6
        );

        // Wrong decimals (18-dec token passed as USDC)
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_InvalidDecimals.selector, address(usdfr), 6, 18));
        new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            sylva,
            address(usdfr),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            1e6
        );

        // Mismatched queue binding
        MockRedemptionQueue otherQueue = new MockRedemptionQueue(susdfr, usdfr);
        vm.expectRevert(YieldNetworkVault.YN_InvalidProtocolBinding.selector);
        new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(otherQueue),
            address(compliance),
            1e6
        );

        // DEFAULT_ADMIN_ROLE uses 2-step 48h transfer delay and CANNOT hijack SYLVA_ROLE
        assertEq(yn.defaultAdmin(), admin);
        assertEq(yn.defaultAdminDelay(), 2 days);
        assertEq(yn.getRoleAdmin(yn.SYLVA_ROLE()), yn.SYLVA_ROLE());

        bytes32 sylvaRole = yn.SYLVA_ROLE();
        vm.prank(admin);
        vm.expectRevert();
        yn.grantRole(sylvaRole, admin);

        vm.prank(admin);
        vm.expectRevert();
        yn.revokeRole(sylvaRole, sylva);

        // Sylva can rotate its own role cleanly
        vm.prank(sylva);
        yn.grantRole(sylvaRole, bob);
        assertTrue(yn.hasRole(sylvaRole, bob));
    }

    // ── 2. Minimum Deposits, Slippage, Deadline & Overflow-Safe TVL Cap ───

    function test_minimumDepositsDeadlineSlippageAndOverflowSafeTvlCap() public {
        // First deposit requires >= $1,000 USDC to prevent $0.000001 clock griefing (MEDIUM-01)
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_DepositBelowMinimum.selector, 1, 1_000e6));
        yn.deposit(1, 0, block.timestamp);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_DepositBelowMinimum.selector, 999e6, 1_000e6));
        yn.deposit(999e6, 0, block.timestamp);

        // Expired deadline reverts
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_DeadlineExpired.selector, block.timestamp - 1, block.timestamp)
        );
        yn.deposit(1_000e6, 0, block.timestamp - 1);

        // Slippage check reverts
        vm.prank(alice);
        vm.expectRevert();
        yn.deposit(1_000e6, type(uint256).max, block.timestamp);

        // Overflow-safe TVL cap check (LOW-02)
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_TvlCapExceeded.selector, type(uint256).max, 10_000_000e6)
        );
        yn.deposit(type(uint256).max, 0, block.timestamp);

        // First qualifying deposit ($1,000) launches clock; subsequent deposits require >= $100
        _deposit(alice, 1_000e6);
        assertEq(yn.launchAt(), uint64(block.timestamp));
        assertEq(yn.minDepositUsdc(), 100e6);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_DepositBelowMinimum.selector, 50e6, 100e6));
        yn.deposit(50e6, 0, block.timestamp);

        _deposit(bob, 100e6);
        assertGt(yn.totalActiveShares(), 0);
    }

    // ── 3. HIGH-01 Anti-Ratchet: High-then-Low & Low-then-High Yield ──────

    function test_antiRatchet_highThenLowAndLowThenHigh() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        // Case A: Days 1-15 earn 22% p.a. (above 14% floor), Days 16-30 earn 6% p.a. (below 14% floor).
        // Blended 30-day return = exact 14.00% -> shortfall MUST be $0 even if Alice settles/deposits at Day 15!
        vm.warp(block.timestamp + 15 days);
        uint256 rateDay15 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_200 * 15 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay15);

        // Alice settles mid-program via checkpoint + settleUsers (or tiny additional deposit)
        address[] memory list = new address[](1);
        list[0] = alice;
        yn.settleUsers(list);

        vm.warp(block.timestamp + 15 days);
        uint256 rateDay30 = rateDay15 + Math.mulDiv(INITIAL_RATE, 600 * 15 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay30);

        // Verify claimShortfall is locked while active before Day 90 (prevents Low-then-High ratchet too!)
        uint64 endsAt = yn.programEndsAt();
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_ShortfallLockedUntilProgramEndOrExit.selector, endsAt)
        );
        yn.claimShortfall();

        // Days 31-60 earn exact 13%, Days 61-90 earn exact 12%
        vm.warp(block.timestamp + 30 days);
        uint256 rateDay60 = rateDay30 + Math.mulDiv(INITIAL_RATE, 1_300 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay60);

        vm.warp(block.timestamp + 30 days);
        uint256 rateDay90 = rateDay60 + Math.mulDiv(INITIAL_RATE, 1_200 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay90);

        (uint256 tot,, uint256 claimable,, bool unlocked) = yn.previewUserShortfall(alice);
        assertTrue(unlocked);
        // Exact 0 (within <= 1 micro-USDC rounding) — surplus from Days 1-15 completely offset Days 16-30!
        assertLe(tot, 1);
        assertLe(claimable, 1);
    }

    function test_antiRatchet_lowThenHighCannotExtractEarly() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        // Days 1-30: 0% yield (temporary dip -> big previewed shortfall)
        vm.warp(block.timestamp + 30 days);
        (uint256 accDay30,, uint256 claimableDay30,, bool unlockedDay30) = yn.previewUserShortfall(alice);
        assertApproxEqAbs(accDay30, 11_506_849_315, 2);
        assertFalse(unlockedDay30);
        assertEq(claimableDay30, 0);

        // Calling claimShortfall early MUST revert while still active before Day 90
        uint64 endsAt = yn.programEndsAt();
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_ShortfallLockedUntilProgramEndOrExit.selector, endsAt)
        );
        yn.claimShortfall();

        // Days 31-90: huge catch-up yield (+3.5% > total 90-day floor 3.20548%)
        vm.warp(block.timestamp + 60 days);
        susdfr.setExchangeRate(INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 350, 10_000));

        // At Day 90, Alice earned > 90-day floor overall -> $0 paid from Sylva!
        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertEq(paid, 0);
    }

    // ── 4. HIGH-02 Stale ReserveManager Accrual Enforcement ───────────────

    function test_staleReserveAccrualAutoCatchupAndFailClosed() public {
        _fundSubsidy(100_000e6);
        _deposit(alice, 100_000e6);
        vm.warp(block.timestamp + 30 days);

        // Backlog of 64 boundaries -> auto-catches up in 2 calls to checkpointAccrual(32)
        reserves.setAccrualState(true, false, 64);
        assertFalse(yn.isAccrualFresh());
        yn.checkpoint();
        assertTrue(yn.isAccrualFresh());
        assertEq(reserves.pendingBoundaries(), 0);

        // Backlog of 200 boundaries (> 4 * 32 = 128) -> MUST fail closed with YN_AccrualStale()!
        vm.warp(block.timestamp + 60 days);
        reserves.setAccrualState(true, false, 200);
        assertFalse(yn.isAccrualFresh());

        vm.expectRevert(YieldNetworkVault.YN_AccrualStale.selector);
        yn.checkpoint();

        vm.prank(alice);
        vm.expectRevert(YieldNetworkVault.YN_AccrualStale.selector);
        yn.claimShortfall();

        vm.prank(bob);
        vm.expectRevert(YieldNetworkVault.YN_AccrualStale.selector);
        yn.deposit(1_000e6, 0, block.timestamp + 1 hours);

        vm.prank(sylva);
        vm.expectRevert(YieldNetworkVault.YN_AccrualStale.selector);
        yn.withdrawExcessSubsidy(sylva, 1e6);

        // Once keeper drains remaining boundaries, operations resume cleanly
        while (!yn.isAccrualFresh()) {
            reserves.checkpointAccrual(32);
        }
        assertTrue(yn.isAccrualFresh());
        vm.prank(alice);
        assertGt(yn.claimShortfall(), 0);
    }

    // ── 5. HIGH-03 Checkpoint-Frequency Invariance Under Linear Yield ─────

    function test_checkpointFrequencyInvariantAndNoPhantomShortfall() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        // sUSDfr earns exact linear 13.00% p.a. over 90 days (beats blended 13.00% floor? Exact match!)
        // Wait: test 13.05% linear APR WITH 90 daily checkpoints -> MUST owe exact $0 shortfall!
        uint256 startTs = block.timestamp;
        for (uint256 d = 1; d <= 90; ++d) {
            vm.warp(startTs + d * 1 days);
            uint256 linearRate = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_305 * d * 1 days, 10_000 * 365 days);
            susdfr.setExchangeRate(linearRate);
            yn.checkpoint();
        }

        // Exact terminal floor factor equals MAX_FLOOR_FACTOR regardless of 90 daily checkpoints
        assertEq(yn.floorFactorAt(uint64(block.timestamp)), yn.MAX_FLOOR_FACTOR());

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertEq(paid, 0);
    }

    // ── 6. HIGH-04 Post-Day-90 Rate Interpolation & Post-End Drop Clamp ───

    function test_postDay90InterpolationAndDropClamp() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        // Advance to Day 60 at 10% linear yield
        vm.warp(block.timestamp + 60 days);
        uint256 rate60 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_000 * 60 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate60);
        yn.checkpoint();

        // CRV-YN41-06: Late post-Day-90 finalization (> FINALIZATION_SLOT_GRACE past endsAt) MUST freeze
        // symmetrically for both upward gains AND post-expiry Layer-3 credit losses so a Day-120 loss
        // cannot retroactively overwrite Day-90 finalRateAtProgramEnd or slash Day-1..90 lossScaleWad!
        vm.warp(block.timestamp + 60 days); // Day 120 (> endsAt + 24s)
        int256 prevYieldIdx = yn.accNetYieldPerShare();
        susdfr.setExchangeRate(rate60 - 0.05e18);
        yn.checkpoint();

        assertEq(yn.finalRateAtProgramEnd(), rate60, "late Day-120 loss frozen at Day-60/90 rate");
        assertEq(yn.lossScaleWad(), 1e18, "late Day-120 post-expiry loss does not retroactively slash lossScaleWad");
        assertTrue(yn.programFinalized());
        assertEq(yn.accNetYieldPerShare(), prevYieldIdx);
        assertEq(yn.programState(), 4);
    }

    function test_preExpiryLossWithinFinalizationGraceSlashesLossScale() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        vm.warp(block.timestamp + 89 days);
        uint256 rate89 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_000 * 89 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate89);
        yn.checkpoint();

        // Pre-expiry Layer-3 loss finalized within the 2-slot 24s PoS grace window (endsAt + 12s)
        // DOES update finalRateAtProgramEnd and slash lossScaleWad cleanly.
        vm.warp(uint256(yn.programEndsAt()) + 12);
        int256 prevYieldIdx = yn.accNetYieldPerShare();
        susdfr.setExchangeRate(rate89 - 0.05e18);
        yn.checkpoint();

        assertEq(yn.finalRateAtProgramEnd(), rate89 - 0.05e18);
        assertLt(yn.lossScaleWad(), 1e18);
        assertTrue(yn.programFinalized());
        assertEq(yn.accNetYieldPerShare(), prevYieldIdx);
    }

    function test_zeroMinRedemptionValueCannotLeaveZeroPrincipalWithActiveShares() public {
        uint256 shares = _deposit(alice, 1_000e6);
        queue.setMinRedemptionValue(0);

        // Trying to leave 1 wei share (0 USDfr value) MUST revert even when queue.minRedemptionValue() == 0
        vm.prank(alice);
        vm.expectRevert();
        yn.requestWithdraw(shares - 1);

        // Full withdrawal still succeeds cleanly
        vm.prank(alice);
        yn.requestWithdraw(shares);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(yn.totalActivePrincipal18(), 0);
    }

    // ── 7. HIGH-05 Credit-Loss Write-Down Exclusion & No settleUsers Race ─

    function test_creditLossExcludedAndSettleUsersRaceEliminated() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);
        _deposit(bob, 1_000_000e6);

        // Day 10: -5% credit loss write-down (1.05 -> 0.9975), global checkpoint runs
        vm.warp(block.timestamp + 10 days);
        uint256 slashedRate = 0.9975e18;
        susdfr.setExchangeRate(slashedRate);
        yn.checkpoint();

        // Settle ONLY Alice at Day 10, NOT Bob -> both must end up with IDENTICAL Day 90 payout!
        address[] memory onlyAlice = new address[](1);
        onlyAlice[0] = alice;
        yn.settleUsers(onlyAlice);

        // Days 10-90: healthy remaining book earns 15% on slashed base (+0.03279e18)
        vm.warp(block.timestamp + 80 days);
        uint256 recoveredRate = slashedRate + Math.mulDiv(slashedRate, 1_500 * 80 days, 10_000 * 365 days);
        susdfr.setExchangeRate(recoveredRate);

        vm.prank(alice);
        uint256 alicePaid = yn.claimShortfall();
        vm.prank(bob);
        uint256 bobPaid = yn.claimShortfall();

        // ZERO race swing between Alice and Bob!
        assertEq(alicePaid, bobPaid);
        // And Sylva NEVER subsidized the $50,000 principal loss (payout is strictly < $3,000, only Day 0-10 shortfall)
        assertLt(alicePaid, 4_000e6);
    }

    // ── 8. HIGH-06 Exact Algebraic Escrow Solvency & Zero Locked Dust ─────

    function test_exactAlgebraicEscrowAndZeroLockedDustAcross10Depositors() public {
        _fundSubsidy(500_000e6);

        address[] memory depositors = new address[](10);
        for (uint256 i = 0; i < 10; ++i) {
            address u = makeAddr(string(abi.encodePacked("dep", vm.toString(i))));
            depositors[i] = u;
            uint256 amt = (10_001 + i * 1_337) * 1e6 + (i * 123); // non-round micro-USDC amounts
            usdc.mint(u, amt);
            vm.startPrank(u);
            usdc.approve(address(yn), type(uint256).max);
            yn.deposit(amt, 0, block.timestamp + 1 hours);
            vm.stopPrank();
            vm.warp(block.timestamp + 3 days);
            susdfr.setExchangeRate(susdfr.exchangeRate() + 0.0005e18);
        }

        // Jump to Day 91
        vm.warp(yn.programEndsAt() + 1 days);
        yn.checkpoint();

        // Before settleUsers: Sylva cannot over-sweep; reserved >= actual sum owed
        uint256 reservedBefore = yn.reservedSubsidyObligationUsdc();
        assertEq(yn.unsettledUserCount(), 10);

        // Settle all 10 users (including address(0) noise to test skip)
        address[] memory batch = new address[](11);
        batch[0] = address(0);
        for (uint256 i = 0; i < 10; ++i) {
            batch[i + 1] = depositors[i];
        }
        yn.settleUsers(batch);

        assertEq(yn.unsettledUserCount(), 0);
        uint256 exactOwed = yn.totalOwedShortfallUsdc();
        assertEq(yn.reservedSubsidyObligationUsdc(), exactOwed);
        assertGe(reservedBefore, exactOwed);

        // Every depositor claims their exact USDC
        uint256 sumClaimed;
        for (uint256 i = 0; i < 10; ++i) {
            vm.prank(depositors[i]);
            sumClaimed += yn.claimShortfall();
        }
        assertEq(sumClaimed, exactOwed);
        assertEq(yn.totalOwedShortfallUsdc(), 0);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);

        // Sylva sweeps 100.000000% of remaining excess down to EXACT 0 wei locked dust!
        uint256 remaining = yn.subsidyBalanceUsdc();
        assertEq(yn.excessSubsidyUsdc(), remaining);
        vm.prank(sylva);
        yn.withdrawExcessSubsidy(sylva, remaining);
        assertEq(yn.subsidyBalanceUsdc(), 0);
        assertEq(usdc.balanceOf(address(yn)), 0);
    }

    // ── 9. MEDIUM-01 & MEDIUM-02 Withdrawals, Dust Return & Full-Exit Unlock ─

    function test_withdrawalsReturnUsdfrDustGuardResidueAndUnlockClaimOnFullExit() public {
        _fundSubsidy(100_000e6);
        uint256 shares = _deposit(alice, 10_000e6);

        // Warp 20 days with 0% yield (accruing shortfall)
        vm.warp(block.timestamp + 20 days);

        // Partial withdrawal leaving < $1 ($0.50) MUST revert YN_RemainingPositionBelowQueueMinimum
        uint256 dustRemainingShares = susdfr.convertToShares(0.5e18);
        vm.prank(alice);
        vm.expectRevert();
        yn.requestWithdraw(shares - dustRemainingShares);

        // Partial withdrawal of 40% succeeds (leaves 60% >> $1), shortfall stays locked while active
        uint256 part1 = (shares * 40) / 100;
        vm.prank(alice);
        uint256 req1 = yn.requestWithdraw(part1);

        vm.prank(alice);
        vm.expectRevert();
        yn.claimShortfall();

        // Full withdrawal of remaining 60% zeroes activeShares -> unlocks shortfall claim immediately!
        vm.prank(alice);
        uint256 req2 = yn.requestWithdraw(shares - part1);
        assertEq(yn.totalActiveShares(), 0);

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertGt(paid, 70e6); // ~$76.71 for 20d at 14% on $10k

        // Verify pagination getters (LOW-05)
        assertEq(yn.getUserRequestCount(alice), 2);
        uint256[] memory slice = yn.getUserRequestIdsSlice(alice, 1, 5);
        assertEq(slice.length, 1);
        assertEq(slice[0], req2);

        // Warp 21 days, settle req1 with non-round rate creating sub-1e12 USDfr dust!
        vm.warp(block.timestamp + 21 days);
        susdfr.setExchangeRate(1.050000123456789123e18);
        queue.settleRequest(req1, part1);

        uint256 aliceUsdfrBefore = usdfr.balanceOf(alice);
        uint256 aliceUsdcBefore = usdc.balanceOf(alice);
        vm.prank(alice);
        uint256 usdcOut = yn.claimWithdrawal(req1, 1, block.timestamp + 1 hours);

        // Vault MUST hold 0 stranded USDfr dust; Alice received exact USDC + exact sub-1e12 USDfr dust!
        assertEq(usdfr.balanceOf(address(yn)), 0);
        assertEq(usdc.balanceOf(alice) - aliceUsdcBefore, usdcOut);
        assertGt(usdcOut, 3_999e6);
        assertLt(usdfr.balanceOf(alice) - aliceUsdfrBefore, 1e12);

        // Test escape hatch claimWithdrawalAsUSDfr when direct USDC redemption is paused
        controller.setRedeemPaused(true);
        queue.settleRequest(req2, shares - part1);
        vm.prank(alice);
        uint256 usdfrOut = yn.claimWithdrawalAsUSDfr(req2);
        assertGt(usdfrOut, 5_999e18);
        assertEq(usdfr.balanceOf(address(yn)), 0);
    }

    // ── 10. Full Exit + Re-Deposit Episode Never Underflows ───────────────

    function test_fullExitClaimThenRedepositSurplusNeverUnderflows() public {
        _fundSubsidy(100_000e6);
        uint256 s1 = _deposit(alice, 100_000e6);

        // Days 0-15: 0% yield -> Alice exits 100% and claims ~$575.34
        vm.warp(block.timestamp + 15 days);
        vm.prank(alice);
        yn.requestWithdraw(s1);
        vm.prank(alice);
        uint256 paid1 = yn.claimShortfall();
        assertApproxEqAbs(paid1, 575_342_465, 5);

        // Day 16: Alice re-deposits fresh $100k, earns +30% through Day 90 (checkpointed at endsAt), then warps to Day 91
        vm.warp(block.timestamp + 1 days);
        _deposit(alice, 100_000e6);
        vm.warp(yn.programEndsAt()); // Day 90 (endsAt)
        susdfr.setExchangeRate(INITIAL_RATE + 0.3e18);
        yn.checkpoint();
        vm.warp(yn.programEndsAt() + 1 days); // Day 91

        // Settle & preview must NOT underflow AND Alice keeps 100% of Days 16-90 upside with 0 extra shortfall!
        (uint256 tot, uint256 claimed, uint256 claimableNow, uint256 pendingTopUp, bool unlocked) =
            yn.previewUserShortfall(alice);
        assertTrue(unlocked);
        assertEq(claimed, paid1);
        assertEq(tot, paid1);
        assertEq(claimableNow, 0);
        assertEq(pendingTopUp, 0);

        (uint256 activeSh, uint256 aboveFloorUsdfr, uint256 unpaidShortfall,) = yn.previewUserFloor(alice);
        assertGt(activeSh, 0);
        assertGt(aboveFloorUsdfr, 25_000e18); // +$28.5k actual vs ~$2.6k floor over Days 16-90 -> >$25k upside kept
        assertEq(unpaidShortfall, 0);

        vm.prank(alice);
        assertEq(yn.claimShortfall(), 0);
        // claimShortfall settled Alice at Day 90 while leaving 100% of her shares untouched (zero skimming)!
        assertEq(yn.totalActiveShares(), activeSh);
        assertEq(susdfr.balanceOf(address(yn)), activeSh);
    }

    // ── 10c. Audit v3/v5 Regressions: Full Upside Pass-Through & Credit-Loss Safety ─

    function test_HIGH01_requestWithdrawAllQueues100PctSharesWithZeroSkimming() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 100_000e6);

        // Day 65 (Tier 3 = 12% floor) with sUSDfr earning 15% -> 100% of shares remain withdrawable
        vm.warp(block.timestamp + 65 days);
        uint256 rateAtQuote = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_500 * 65 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateAtQuote);

        (uint256 quotedShares, uint256 aboveFloor, uint256 unpaidShortfall,) = yn.previewUserFloor(alice);
        assertEq(quotedShares, sharesIn);
        assertGt(aboveFloor, 0);
        assertEq(unpaidShortfall, 0);

        // 12 seconds pass before tx inclusion -> rate ticks up -> atomic requestWithdrawAll still queues 100%!
        vm.warp(block.timestamp + 12);
        susdfr.setExchangeRate(rateAtQuote + 5e12);

        vm.prank(alice);
        (, uint256 queuedShares) = yn.requestWithdrawAll(sharesIn);
        assertEq(queuedShares, sharesIn);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
    }

    function test_HIGH02_creditLossAfterAboveFloorYieldPreserves100PctUserShares() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-60: sUSDfr earns 24% p.a. -> large positive above-floor yield (~$17,260)
        vm.warp(block.timestamp + 60 days);
        uint256 peakRate = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_400 * 60 days, 10_000 * 365 days);
        susdfr.setExchangeRate(peakRate);
        yn.checkpoint();

        (uint256 activePreLoss, uint256 abovePreLoss,,) = yn.previewUserFloor(alice);
        assertEq(activePreLoss, sharesIn);
        assertGt(abovePreLoss, 0);

        // Day 61: -50% credit loss hits sUSDfr -> Alice keeps 100% of shares and Sylva does NOT subsidize Layer-3 loss!
        vm.warp(block.timestamp + 1 days);
        susdfr.setExchangeRate(peakRate / 2);
        yn.checkpoint();

        (uint256 activePost50, uint256 abovePost50, uint256 shortfallPost50,) = yn.previewUserFloor(alice);
        assertEq(activePost50, sharesIn);
        assertLt(abovePost50, abovePreLoss);
        assertEq(shortfallPost50, 0);

        // Catastrophic -98.5% write-down (rate -> 0.015): Alice still retains 100% of shares, zero lock!
        susdfr.setExchangeRate(0.015e18);
        yn.checkpoint();

        (uint256 activeCat,, uint256 shortfallCat,) = yn.previewUserFloor(alice);
        assertEq(activeCat, sharesIn);
        assertEq(shortfallCat, 0);

        // Atomic full exit still succeeds cleanly without Panic(0x12) or lock!
        vm.prank(alice);
        (, uint256 queued) = yn.requestWithdrawAll(sharesIn);
        assertEq(queued, sharesIn);
        assertEq(yn.totalActiveShares(), 0);
    }

    function test_MEDIUM01_managementFeeDriftDoesNotCreatePhantomYieldAcrossDailyCheckpoints() public {
        // Test canonical sUSDfr's exact geometric management-fee retention `rate = rate0 * (1 - f)^t`
        // at the permanent 200 bps cap (2.00% p.a.) across 1s, 12s, and 15 daily checkpoints, PLUS a
        // mid-term governance fee cut (200 -> 0 bps) that consumes the final 200 bps drop and resets
        // maxFeeBpsSinceRef to 0 bps cleanly (`LOW-01` non-sticky reset)!
        _fundSubsidy(100_000e6);
        susdfr.setManagementFeeBps(0);
        _deposit(alice, 1_000_000e6);
        susdfr.setManagementFeeBps(200);
        yn.checkpoint();

        uint256 startTs = block.timestamp;
        // Exact geometric retention: for 200 bps, -ln(0.98) = 0.020202707317519448 -> drop = rate0 * (1 - exp(-t * 0.020202707...))
        uint256[3] memory shortDts = [uint256(1), uint256(12), uint256(1 days)];
        for (uint256 i = 0; i < shortDts.length; ++i) {
            vm.warp(startTs + shortDts[i]);
            uint256 geoDrop = Math.mulDiv(INITIAL_RATE, 20_203 * shortDts[i], 1_000_000 * 365 days, Math.Rounding.Ceil);
            susdfr.simulateFeeDrop(INITIAL_RATE - geoDrop);
            yn.checkpoint();
            assertEq(yn.lossScaleWad(), 1e18);
            assertEq(yn.accNetYieldPerShare(), -int256(geoDrop));
        }

        uint256 lastGeoDrop;
        for (uint256 d = 2; d <= 15; ++d) {
            vm.warp(startTs + d * 1 days);
            lastGeoDrop = Math.mulDiv(INITIAL_RATE, 20_203 * d * 1 days, 1_000_000 * 365 days, Math.Rounding.Ceil);
            susdfr.simulateFeeDrop(INITIAL_RATE - lastGeoDrop);
            yn.checkpoint();
        }
        assertEq(yn.lossScaleWad(), 1e18);
        assertEq(yn.accNetYieldPerShare(), -int256(lastGeoDrop));

        // Day 16: Governance cuts managementFeeBps 200 -> 0 (crystallizing Day 15->16 200 bps fee) -> consumed cleanly!
        vm.warp(startTs + 16 days);
        lastGeoDrop = Math.mulDiv(INITIAL_RATE, 20_203 * 16 days, 1_000_000 * 365 days, Math.Rounding.Ceil);
        susdfr.setManagementFeeBps(0);
        susdfr.simulateFeeDrop(INITIAL_RATE - lastGeoDrop);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18);
        assertEq(yn.accNetYieldPerShare(), -int256(lastGeoDrop));

        // Day 30: yield resumes and pushes rate to INITIAL_RATE + 0.01e18 -> ONLY true gain (+0.01e18) counts!
        vm.warp(startTs + 30 days);
        susdfr.setExchangeRate(INITIAL_RATE + 0.01e18);
        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), int256(0.01e18));
    }

    function test_MEDIUM02_creditLossScalesSurvivingPrincipalAndNormalizesPostLossDeposits() public {
        _fundSubsidy(200_000e6);
        _deposit(alice, 1_000_000e6);

        // Day 1: -50% credit loss (1.05 -> 0.525); Alice's surviving principal is now $500k
        vm.warp(block.timestamp + 1 days);
        uint256 postLossRate = INITIAL_RATE / 2;
        susdfr.setExchangeRate(postLossRate);
        yn.checkpoint();
        assertApproxEqAbs(yn.lossScaleWad(), 0.5e18, 2);

        // Day 1: Bob deposits fresh $500,000 AFTER the loss (his surviving principal is ALSO $500k!)
        _deposit(bob, 500_000e6);

        // Days 1-90: surviving book earns 14.00% p.a. (beating 13.00% blended fixed rate!)
        vm.warp(block.timestamp + 89 days);
        uint256 endRate = postLossRate + Math.mulDiv(postLossRate, 1_400 * 89 days, 10_000 * 365 days);
        susdfr.setExchangeRate(endRate);

        // Sylva owes Alice $0 for Days 1-90 (only <= ~$384 for Day 0-1 before the loss) and $0 to Bob!
        vm.prank(alice);
        uint256 alicePaid = yn.claimShortfall();
        vm.prank(bob);
        uint256 bobPaid = yn.claimShortfall();
        assertLt(alicePaid, 500e6); // Day 0-1 at 14% on $1M = $383.56; ZERO subsidy on written-off $500k!
        assertEq(bobPaid, 0);
    }

    function test_MEDIUM03_and_LOW02_earlyExiterKeeps100PctUpsideAndSettledAfterDay90() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Day 30: +20% yield -> Alice exits fully and keeps 100% of her sUSDfr shares (zero skim)!
        vm.warp(block.timestamp + 30 days);
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_000 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        vm.prank(alice);
        (, uint256 queued) = yn.requestWithdrawAll(sharesIn);
        assertEq(queued, sharesIn);
        assertEq(susdfr.balanceOf(address(yn)), 0);

        // Warp past Day 90 -> LOW-02: previewUserFloor shows isProgramSettled == true for early exiter,
        // and Sylva can sweep 100% of unused subsidy cleanly!
        uint64 endsAt = yn.programEndsAt();
        vm.warp(endsAt + 1);
        yn.checkpoint();
        (uint256 activeAfter,, uint256 unpaidAfter, bool settledFlag) = yn.previewUserFloor(alice);
        assertEq(activeAfter, 0);
        assertEq(unpaidAfter, 0);
        assertTrue(settledFlag);

        vm.prank(sylva);
        yn.withdrawExcessSubsidy(sylva, 100_000e6);
        assertEq(yn.subsidyBalanceUsdc(), 0);
    }

    function test_aboveFloorYieldPassedThrough100PctAtDay90AndPostDay90() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-90: sUSDfr earns 18.00% p.a. (well above 14% / 13% / 12% = 13.00% blended floor)
        uint256 rate90 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_800 * 90 days, 10_000 * 365 days);
        vm.warp(block.timestamp + 90 days);
        susdfr.setExchangeRate(rate90);
        yn.checkpoint();

        // Warp further to Day 120 with +12% variable yield after Day 90 BEFORE settling Alice:
        // Alice retains 100% of shares across BOTH Days 1-90 above-floor upside AND Days 91-120 variable yield!
        uint256 rate120 = rate90 + Math.mulDiv(rate90, 1_200 * 30 days, 10_000 * 365 days);
        vm.warp(block.timestamp + 30 days);
        susdfr.setExchangeRate(rate120);

        uint256 expectedFloor18 = Math.mulDiv(1_000_000e18, yn.MAX_FLOOR_FACTOR(), 1e18); // $32,054.79
        uint256 expectedAboveFloor18 = Math.mulDiv(sharesIn, rate90 - INITIAL_RATE, 1e24) - expectedFloor18;

        {
            (uint256 activeBefore, uint256 previewAboveFloorUsdfr, uint256 unpaidShortfall, bool settledBefore) =
                yn.previewUserFloor(alice);
            assertEq(activeBefore, sharesIn);
            assertEq(previewAboveFloorUsdfr, expectedAboveFloor18);
            assertEq(unpaidShortfall, 0);
            assertFalse(settledBefore);
        }

        // Permissionless settleUsers marks Alice settled without skimming a single wei of shares!
        address[] memory batch = new address[](1);
        batch[0] = alice;
        yn.settleUsers(batch);

        assertEq(yn.totalActiveShares(), sharesIn);
        assertEq(yn.unsettledUserCount(), 0);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);

        // At Day 90 rate, Alice's shares equal the FULL 18% return (floor + above-floor upside)!
        uint256 aliceDay90Value = Math.mulDiv(yn.totalActiveShares(), rate90, 1e24);
        assertApproxEqAbs(aliceDay90Value, 1_000_000e18 + expectedFloor18 + expectedAboveFloor18, 2);

        // At Day 120 rate, Alice's shares grew by the FULL Day 91-120 variable sUSDfr rate too!
        uint256 aliceDay120Value = susdfr.convertToAssets(yn.totalActiveShares());
        assertApproxEqAbs(aliceDay120Value, Math.mulDiv(aliceDay90Value, rate120, rate90), 2);

        // Admin CANNOT rescue user active shares!
        vm.prank(admin);
        vm.expectRevert();
        yn.rescueExcessToken(address(susdfr), admin, 1);

        // Alice queues 100% of her shares cleanly (0 skim)
        vm.prank(alice);
        yn.requestWithdraw(sharesIn);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
    }

    function test_partialEarlyExitDuringAboveFloorRetiresProRataOverhangAndPreservesRemainingCushion() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-30: sUSDfr earns 20% p.a. (vs 14% floor -> +6% p.a. above-floor cushion = ~$4,931.51)
        vm.warp(block.timestamp + 30 days);
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_000 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        (uint256 activeAt30, uint256 aboveFloorAt30, uint256 shortfallAt30,) = yn.previewUserFloor(alice);
        assertEq(activeAt30, sharesIn);
        assertGt(aboveFloorAt30, 0);
        assertEq(shortfallAt30, 0);

        // Attempting to withdraw > sharesIn MUST revert
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_InsufficientActiveShares.selector, sharesIn + 1, sharesIn)
        );
        yn.requestWithdraw(sharesIn + 1);

        // Withdraw 50% of sharesIn -> Alice keeps 100% of withdrawn shares (zero skim); 50% overhang retires,
        // leaving the exact 50% above-floor cushion for the remaining 50% active shares!
        uint256 halfShares = sharesIn / 2;
        vm.prank(alice);
        yn.requestWithdraw(halfShares);

        (uint256 remActive, uint256 remAboveFloor,,) = yn.previewUserFloor(alice);
        assertEq(remActive, sharesIn - halfShares);
        assertApproxEqAbs(remAboveFloor, aboveFloorAt30 / 2, 1e6);

        // Days 31-60: sUSDfr earns 7% p.a. (below 13% floor by -6% p.a., matching the remaining 50%'s +6% cushion!)
        vm.warp(block.timestamp + 30 days);
        uint256 rate60 = rate30 + Math.mulDiv(INITIAL_RATE, 700 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate60);

        // Full exit on remaining 50%: remaining Month-1 above-floor cushion offset Days 31-60 deficit -> ~$0 shortfall!
        (uint256 remActiveAt60,, uint256 shortfallAt60,) = yn.previewUserFloor(alice);
        assertLe(shortfallAt60, 2);
        assertEq(remActiveAt60, sharesIn - halfShares);

        vm.prank(alice);
        yn.requestWithdraw(remActiveAt60);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
    }

    function test_v5_floorOnlyExplicitGuaranteesAndLegacySelectorsRemoved() public {
        _fundSubsidy(100_000e6);

        // 1. Legacy v4.5 collar / treasury selectors are completely absent from v5.0 bytecode
        (bool okTreasuryRole,) = address(yn).staticcall(abi.encodeWithSignature("TREASURY_ROLE()"));
        assertFalse(okTreasuryRole, "TREASURY_ROLE() must not exist in v5.0");

        (bool okClaimSurplus,) =
            address(yn).call(abi.encodeWithSignature("claimSurplusShares(address,uint256)", admin, uint256(1)));
        assertFalse(okClaimSurplus, "claimSurplusShares must not exist in v5.0");

        (bool okClaimableSurplus,) = address(yn).staticcall(abi.encodeWithSignature("claimableSurplusShares()"));
        assertFalse(okClaimableSurplus, "claimableSurplusShares() must not exist in v5.0");

        (bool okTotalSurplus,) = address(yn).staticcall(abi.encodeWithSignature("totalSurplusSharesRetained()"));
        assertFalse(okTotalSurplus, "totalSurplusSharesRetained() must not exist in v5.0");

        (bool okOldPreview,) = address(yn).staticcall(abi.encodeWithSignature("previewUserFixedTerm(address)", alice));
        assertFalse(okOldPreview, "previewUserFixedTerm(address) must not exist in v5.0");

        // 2. Multi-cycle full exit + re-deposit: Month-1 above-floor overhang MUST NOT leak into a fresh cycle
        uint256 shares1 = _deposit(alice, 100_000e6);
        vm.warp(block.timestamp + 30 days);
        // 30% p.a. in Month 1 -> huge above-floor cushion (+16% p.a. over 14% floor)
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 3_000 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        (, uint256 aboveFloor1, uint256 sf1,) = yn.previewUserFloor(alice);
        assertGt(aboveFloor1, 1_000e18);
        assertEq(sf1, 0);

        // Alice exits 100% -> keeps 100% of shares (zero skim); full-exit overhang is retired
        uint256 aliceSharesBeforeExit = susdfr.balanceOf(alice);
        vm.prank(alice);
        uint256 reqId1 = yn.requestWithdraw(shares1);
        assertGt(reqId1, 0);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
        // Queue received the full `shares1` (100% upside retained by depositor)
        assertEq(susdfr.balanceOf(address(queue)), shares1);
        assertEq(susdfr.balanceOf(alice), aliceSharesBeforeExit);

        // Fresh Cycle 2: Alice re-deposits $100k during Month 2 and rate stays flat (0% p.a. vs 13% floor).
        // If Month-1 overhang had leaked across full exit, shortfall would be suppressed to 0.
        // Instead, Alice MUST earn the full fresh Month-2 floor shortfall (~$1,068.49 USDC).
        _deposit(alice, 100_000e6);
        vm.warp(block.timestamp + 30 days);
        (, uint256 aboveFloor2, uint256 sf2,) = yn.previewUserFloor(alice);
        assertEq(aboveFloor2, 0);
        uint256 expectedM2Shortfall = Math.mulDiv(100_000e6, 1_300 * 30 days, 10_000 * 365 days);
        assertApproxEqAbs(sf2, expectedM2Shortfall, 5);

        // 3. Dust exit under massive above-floor yield returns 100% of dust shares directly with 2-arg event
        uint256 bobShares = _deposit(bob, 10_000e6);
        // Set min queue size above bob's value so bob's exit takes the direct sUSDfr dust path
        vm.prank(bob);
        vm.warp(block.timestamp + 15 days);
        uint256 rate75 = rate30 + Math.mulDiv(rate30, 4_000 * 15 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate75);
        (, uint256 bobAboveFloor, uint256 bobSf,) = yn.previewUserFloor(bob);
        assertGt(bobAboveFloor, 0);
        assertEq(bobSf, 0);

        queue.setMinRedemptionValue(susdfr.convertToAssets(bobShares) + 1);
        yn.checkpoint(); // flush global accrual log first so expectEmit matches DustWithdrawnAsSUSDfr cleanly
        uint256 bobSusdfrBefore = susdfr.balanceOf(bob);
        vm.expectEmit(true, false, false, true, address(yn));
        emit YieldNetworkVault.DustWithdrawnAsSUSDfr(bob, bobShares);
        vm.prank(bob);
        uint256 dustSharesOut = yn.withdrawDustAsSUSDfr();
        assertEq(dustSharesOut, bobShares);
        assertEq(susdfr.balanceOf(bob) - bobSusdfrBefore, bobShares, "dust exit must return 100% of shares");
    }

    function test_v5_R1_HIGH01_fullAndPartialExitRetireMatchedActSoFeeDragCannotDrainSylva() public {
        _fundSubsidy(500_000e6);
        susdfr.setManagementFeeBps(200);

        address dave = makeAddr("dave_high01");
        compliance.setAllowed(dave, true);
        vm.prank(dave);
        usdc.approve(address(yn), type(uint256).max);
        usdc.mint(alice, 2_000_000e6);
        usdc.mint(bob, 2_000_000e6);
        usdc.mint(carol, 2_000_000e6);
        usdc.mint(dave, 2_000_000e6);

        // Cycle 1 (Days 0-30): Alice & Carol deposit $1M each and earn exact 14% p.a. floor
        uint256 aliceSh1 = _deposit(alice, 1_000_000e6);
        uint256 carolSh1 = _deposit(carol, 1_000_000e6);
        vm.warp(block.timestamp + 30 days);
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_400 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        // Day 30: Alice exits 100% (full exit); Carol exits 99% (partial exit, leaving $10k active)
        vm.prank(alice);
        yn.requestWithdraw(aliceSh1);
        uint256 carolExit99 = (carolSh1 * 99) / 100;
        vm.prank(carol);
        yn.requestWithdraw(carolExit99);

        // Full exit must retire cumActSigned18 to 0 and collapse cumReq18 to pure unpaid18 (< 1 wei USDC rounding dust)
        {
            (,,,,, uint256 aliceReqAfter, int256 aliceActAfter,, uint256 aliceOwedAfter,,) = yn.users(alice);
            assertLt(aliceReqAfter, 1e12);
            assertEq(aliceOwedAfter, 0);
            assertEq(aliceActAfter, 0);
        }

        // Cycle 2 (Days 30-60): Alice re-deposits $1M, Carol adds $990k (back to ~$1M), fresh Bob & Dave deposit $1M
        uint256 aliceSh2 = _deposit(alice, 1_000_000e6);
        uint256 bobSh2 = _deposit(bob, 1_000_000e6);
        _deposit(carol, 990_000e6);
        uint256 daveSh2 = _deposit(dave, 1_000_000e6);

        // Days 30-60: 0% gross yield + 200 bps management fee drag (negative accNetYieldPerShare)
        vm.warp(block.timestamp + 30 days);
        uint256 rate60 = rate30 - Math.mulDiv(rate30, 200 * 30 days, 10_000 * 365 days);
        susdfr.simulateFeeDrop(rate60);

        vm.prank(alice);
        yn.requestWithdraw(aliceSh2);
        vm.prank(bob);
        yn.requestWithdraw(bobSh2);
        vm.prank(carol);
        yn.requestWithdrawAll(1);
        vm.prank(dave);
        yn.requestWithdraw(daveSh2);

        vm.prank(alice);
        uint256 alicePaid = yn.claimShortfall();
        vm.prank(bob);
        uint256 bobPaid = yn.claimShortfall();
        vm.prank(carol);
        uint256 carolPaid = yn.claimShortfall();
        vm.prank(dave);
        uint256 davePaid = yn.claimShortfall();

        uint256 expectedM2Floor = Math.mulDiv(1_000_000e6, 1_300 * 30 days, 10_000 * 365 days);
        // Full-exit re-depositor Alice MUST match fresh wallet Bob identically (ZERO fee-drag overpayment!)
        assertEq(alicePaid, bobPaid, "re-depositor Alice must match fresh Bob exactly");
        assertApproxEqAbs(alicePaid, expectedM2Floor, 2);

        // 99% partial-exit Carol cannot resurrect the exited 99%'s $11,391 matchedAct; only her retained 1% (~$115)
        // remains active, keeping overpayment <= $120 instead of ~$1,644!
        assertLe(carolPaid, davePaid + 120e6, "partial exit must retire 99% of matchedAct");
    }

    function test_v5_R1_HIGH01_priorClaimedShortfallMultiCycleFeeDragAndPartialExitUpside() public {
        _fundSubsidy(500_000e6);
        susdfr.setManagementFeeBps(200);
        usdc.mint(alice, 3_000_000e6);

        // Cycle 1 (Days 0-15): $1M earns 7% p.a. (< 14% floor) -> full exit -> claim shortfall (`claimedShortfall18 > 0`)
        uint256 sh1 = _deposit(alice, 1_000_000e6);
        vm.warp(block.timestamp + 15 days);
        uint256 rate15 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 700 * 15 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate15);
        vm.prank(alice);
        yn.requestWithdraw(sh1);
        vm.prank(alice);
        uint256 sf1 = yn.claimShortfall();
        uint256 expectedSf1 = Math.mulDiv(1_000_000e6, 700 * 15 days, 10_000 * 365 days);
        assertApproxEqAbs(sf1, expectedSf1, 5);

        // Cycle 2 (Days 15-30): re-deposit $1M + 200 bps fee drag -> MUST pay ONLY Cycle-2's 14% floor (ZERO double-pay)
        uint256 sh2 = _deposit(alice, 1_000_000e6);
        vm.warp(block.timestamp + 15 days);
        uint256 rate30 = rate15 - Math.mulDiv(rate15, 200 * 15 days, 10_000 * 365 days);
        susdfr.simulateFeeDrop(rate30);
        vm.prank(alice);
        yn.requestWithdraw(sh2);
        vm.prank(alice);
        uint256 sf2 = yn.claimShortfall();
        uint256 expectedSf2 = Math.mulDiv(1_000_000e6, 1_400 * 15 days, 10_000 * 365 days);
        assertApproxEqAbs(sf2, expectedSf2, 5, "zero double-payment of Cycle-1 matched yield");

        // Cycle 3 (Days 30-60): re-deposit $1M with `claimedShortfall18 > 0`, earn 25% p.a., partial exit 50%
        uint256 sh3 = _deposit(alice, 1_000_000e6);
        vm.warp(block.timestamp + 30 days);
        uint256 rate60 = rate30 + Math.mulDiv(rate30, 2_500 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate60);

        (, uint256 aboveBefore, uint256 unpaidBefore,) = yn.previewUserFloor(alice);
        assertGt(aboveBefore, 5_000e18);
        assertEq(unpaidBefore, 0);

        vm.prank(alice);
        yn.requestWithdraw(sh3 / 2);

        (uint256 remSh, uint256 aboveAfter, uint256 unpaidAfter,) = yn.previewUserFloor(alice);
        assertEq(remSh, sh3 - sh3 / 2);
        assertEq(unpaidAfter, 0, "partial exit with claimedShortfall18 > 0 must not manufacture shortfall");
        assertApproxEqAbs(aboveAfter, aboveBefore / 2, 1e6, "remaining 50% retains exact 50% above-floor cushion");
    }

    function test_v5_R1_LOW01_negativeCumActSignedScalesAcrossLayer3CreditLoss() public {
        _fundSubsidy(500_000e6);
        susdfr.setManagementFeeBps(200);
        usdc.mint(alice, 1_000_000e6);

        // Day 0: $1M deposit
        _deposit(alice, 1_000_000e6);

        // Days 0-30: 0% gross yield + 200 bps mgmt fee drag -> cumActSigned18 = -$1,643.84e18 (< 0)
        vm.warp(block.timestamp + 30 days);
        uint256 rateAfterFee = INITIAL_RATE - Math.mulDiv(INITIAL_RATE, 200 * 30 days, 10_000 * 365 days);
        susdfr.simulateFeeDrop(rateAfterFee);
        yn.checkpoint();

        // Day 30: 80% Layer-3 credit loss (`lossScaleWad: 1e18 -> 0.2e18`, surviving principal = $200k)
        uint256 rateAfterLoss = rateAfterFee / 5;
        susdfr.setExchangeRate(rateAfterLoss);
        yn.checkpoint();
        assertApproxEqAbs(yn.lossScaleWad(), 0.2e18, 1e12);

        // Days 30-90: surviving $200k earns 15.0% p.a. (+$4,931.51 vs $4,109.59 Days 30-90 floor).
        // Scaled negative fee drag is -$328.77 (not unscaled -$1,643.84), so net Days 30-90 yield
        // ($4,931.51 - $328.77 = $4,602.74) exceeds Days 30-90 floor ($4,109.59) -> ZERO extra Days 30-90 shortfall!
        vm.warp(yn.programEndsAt());
        uint256 rate90 = rateAfterLoss + Math.mulDiv(rateAfterLoss, 1_500 * 60 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate90);
        yn.checkpoint();

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        uint256 days0To30FloorOnly = Math.mulDiv(1_000_000e6, 1_400 * 30 days, 10_000 * 365 days);
        // Net shortfall is <= Days 0-30 floor (Days 30-90 surplus actually slightly reduces it; NEVER exceeds it!)
        assertLe(paid, days0To30FloorOnly, "scaled negative fee drag must not inflate post-loss shortfall");
    }

    function test_v5_R1_LOW02_postFinalizationFullAndDustExitsPreserveAboveFloorYieldPreview() public {
        _fundSubsidy(100_000e6);
        _deposit(alice, 100_000e6);
        uint256 bobSh = _deposit(bob, 10_000e6);

        // Days 0-90: 20% p.a. (> 13% blended floor) -> both accrue substantial above-floor yield
        vm.warp(yn.programEndsAt());
        uint256 rate90 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_000 * 90 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate90);
        yn.checkpoint();

        (, uint256 aliceAboveAt90,,) = yn.previewUserFloor(alice);
        (, uint256 bobAboveAt90,,) = yn.previewUserFloor(bob);
        assertGt(aliceAboveAt90, 1_500e18);
        assertGt(bobAboveAt90, 150e18);

        // Day 95 (post-finalization): Alice full-exits via queue; Bob full-exits via withdrawDustAsSUSDfr
        vm.warp(block.timestamp + 5 days);
        vm.prank(alice);
        yn.requestWithdrawAll(1);

        queue.setMinRedemptionValue(susdfr.convertToAssets(bobSh) + 1);
        vm.prank(bob);
        yn.withdrawDustAsSUSDfr();

        (uint256 aSh, uint256 aliceAboveAfter, uint256 aSf, bool aSettled) = yn.previewUserFloor(alice);
        (uint256 bSh, uint256 bobAboveAfter, uint256 bSf, bool bSettled) = yn.previewUserFloor(bob);
        assertEq(aSh, 0);
        assertEq(bSh, 0);
        assertEq(aSf, 0);
        assertEq(bSf, 0);
        assertTrue(aSettled);
        assertTrue(bSettled);
        assertEq(aliceAboveAfter, aliceAboveAt90, "post-Day-90 full exit preserves finalized aboveFloorYieldUsdfr");
        assertEq(bobAboveAfter, bobAboveAt90, "post-Day-90 dust exit preserves finalized aboveFloorYieldUsdfr");
    }

    function test_v5_optionA_preExemptionDepositSucceedsWhenKycAllowlisted() public {
        _fundSubsidy(50_000e6);
        compliance.setProtocolExempt(address(yn), false);
        assertFalse(compliance.isProtocolExempt(address(yn)));
        assertTrue(compliance.isAllowed(address(yn)));

        uint256 shares = _deposit(alice, 10_000e6);
        assertGt(shares, 0, "pre-exemption deposit succeeds when ComplianceRegistry.isAllowed(yn) is true");
        assertEq(yn.totalActiveShares(), shares);

        // Full withdrawal and shortfall claim still operate normally pre-exemption
        vm.warp(block.timestamp + 15 days);
        vm.prank(alice);
        yn.requestWithdraw(shares);
        vm.prank(alice);
        assertGt(yn.claimShortfall(), 0);
    }

    // ── 11. Access Control, Pause, Sanctions & Rescue (LOW-01) ───────────

    function test_pauseSanctionsAllowlistAndRescueProtection() public {
        _fundSubsidy(50_000e6);
        uint256 shares = _deposit(alice, 50_000e6);

        // Guardian can pause deposits, CANNOT unpause
        vm.prank(guardian);
        yn.setDepositsPaused(true);
        assertTrue(yn.depositsPaused());

        vm.prank(guardian);
        vm.expectRevert();
        yn.setDepositsPaused(false);

        vm.prank(bob);
        vm.expectRevert(YieldNetworkVault.YN_DepositsPaused.selector);
        yn.deposit(1_000e6, 0, block.timestamp);

        // Withdrawals & shortfall claims remain open while deposits are paused
        vm.warp(block.timestamp + 10 days);
        vm.prank(alice);
        yn.requestWithdraw(shares);
        vm.prank(alice);
        assertGt(yn.claimShortfall(), 0);

        // Admin unpauses; complianceAdmin enables allowlist
        vm.prank(admin);
        yn.setDepositsPaused(false);
        vm.prank(complianceAdmin);
        yn.setAllowlistEnabled(true);

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_DepositorNotAllowlisted.selector, bob));
        yn.deposit(1_000e6, 0, block.timestamp);

        address[] memory allow = new address[](1);
        allow[0] = bob;
        vm.prank(complianceAdmin);
        yn.setDepositorsAllowed(allow, true);
        _deposit(bob, 1_000e6);

        // Sanctioned wallet blocked from deposit, withdraw, claim, sweep, and rescue destination
        compliance.setBlocked(carol, true);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_SanctionedAddress.selector, carol));
        yn.deposit(1_000e6, 0, block.timestamp);

        // Rescue accidental non-core ERC-20 & donated USDC, but NEVER protected subsidy or sUSDfr!
        MockOtherERC20 other = new MockOtherERC20();
        other.mint(address(yn), 123e18);
        vm.prank(admin);
        yn.rescueExcessToken(address(other), admin, 123e18);
        assertEq(other.balanceOf(admin), 123e18);

        // Direct USDC donation (100 USDC) can be rescued, protected subsidyBalanceUsdc CANNOT
        usdc.mint(address(yn), 100e6);
        vm.prank(admin);
        vm.expectRevert();
        yn.rescueExcessToken(address(usdc), admin, 101e6);

        vm.prank(admin);
        yn.rescueExcessToken(address(usdc), admin, 100e6);
        assertEq(usdc.balanceOf(address(yn)), yn.subsidyBalanceUsdc());

        // Active sUSDfr shares CANNOT be rescued
        vm.prank(admin);
        vm.expectRevert();
        yn.rescueExcessToken(address(susdfr), admin, 1);
    }

    // ── 12. Fuzz Test: Conservation, Solvency & Exact Floor Bounds ───────

    function testFuzz_shortfallConservationAndSolvency(
        uint256 depositUsdc,
        uint256 elapsedDays,
        uint256 actualYieldBps,
        uint8 checkpoints
    ) public {
        depositUsdc = bound(depositUsdc, 1_000e6, 5_000_000e6);
        elapsedDays = bound(elapsedDays, 1, 110);
        actualYieldBps = bound(actualYieldBps, 0, 2_500);
        checkpoints = uint8(bound(checkpoints, 0, 6));

        _fundSubsidy(500_000e6);
        uint256 shares = _deposit(alice, depositUsdc);

        uint256 startTs = block.timestamp;
        uint256 totalSec = elapsedDays * 1 days;
        uint256 steps = uint256(checkpoints) + 1;
        for (uint256 i = 1; i <= steps; ++i) {
            uint256 dt = (totalSec * i) / steps;
            vm.warp(startTs + dt);
            uint256 r = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, actualYieldBps * dt, 10_000 * 365 days);
            susdfr.setExchangeRate(r);
            yn.checkpoint();
        }

        // Exact expected floor over min(elapsedDays, 90)
        uint256 d1 = elapsedDays < 30 ? elapsedDays : 30;
        uint256 d2 = elapsedDays > 30 ? (elapsedDays < 60 ? elapsedDays - 30 : 30) : 0;
        uint256 d3 = elapsedDays > 60 ? (elapsedDays < 90 ? elapsedDays - 60 : 30) : 0;
        uint256 expectedReq18 =
            Math.mulDiv(depositUsdc * 1e12, (d1 * 1_400 + d2 * 1_300 + d3 * 1_200) * 1 days, 10_000 * 365 days);

        // Full exit always returns 100% of shares (zero skim) and settles any shortfall cleanly!
        (uint256 activeAvail, uint256 aboveFloor,,) = yn.previewUserFloor(alice);
        assertEq(activeAvail, shares);
        vm.prank(alice);
        yn.requestWithdraw(shares);

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();

        assertLe(paid, Math.ceilDiv(expectedReq18, 1e12) + 1);
        if (actualYieldBps >= 1_400 && elapsedDays <= 90) {
            assertLe(paid, 1);
            if (actualYieldBps > 1_450) {
                assertGt(aboveFloor, 0);
            }
        }
        // CRV-YN-03 Direction A (Rule Alpha): when elapsedDays > 90 with zero pre-expiry checkpoints,
        // ZERO post-Day-90 yield is pulled backward into Days 1-90.
        if (elapsedDays > 90 && checkpoints == 0) {
            assertEq(aboveFloor, 0);
        }
        if (actualYieldBps < 1_200) {
            assertEq(aboveFloor, 0);
        }
        // Exact share conservation: vault holds 0 sUSDfr after Alice's full exit!
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
        assertEq(yn.totalActivePrincipal18(), 0);
        assertEq(yn.totalPrincipalFloorProduct36(), 0);
        assertEq(yn.unsettledUserCount(), 0);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);
    }

    /// @notice Regression test for CRV-YN5-03 (Corrovera P7):
    ///         Full pre-Day-90 exit crystallizes earned Cycle-1 shortfall into an isolated
    ///         exitedShortfall18 receivable so re-depositing without claiming first neither relocks
    ///         Cycle-1 shortfall nor allows Cycle-2 above-floor yield to erase it.
    function testFix_CRV_YN5_03_redepositBeforeClaimPreservesCycle1ShortfallAndAllowsImmediateClaim() public {
        _fundSubsidy(100_000e6);
        // Cycle 1 (Days 0-30): Alice deposits $1M; 0% sUSDfr yield -> $11,506.849315 earned shortfall
        uint256 c1Shares = _deposit(alice, 1_000_000e6);
        vm.warp(block.timestamp + 30 days);
        vm.prank(alice);
        yn.requestWithdraw(c1Shares);

        uint256 expectedC1Shortfall = Math.mulDiv(1_000_000e18, 1_400 * 30 days, 10_000 * 365 days) / 1e12;
        assertEq(expectedC1Shortfall, 11_506_849315);
        {
            (uint256 tot, uint256 claimed, uint256 claimable,, bool unlocked) = yn.previewUserShortfall(alice);
            assertEq(tot, expectedC1Shortfall);
            assertEq(claimed, 0);
            assertEq(claimable, expectedC1Shortfall);
            assertTrue(unlocked);
        }

        // Alice re-deposits $1M into Cycle 2 WITHOUT claiming Cycle 1 first
        uint256 c2Shares = _deposit(alice, 1_000_000e6);

        // Immediately after Cycle-2 deposit, Cycle-1 shortfall must remain unlocked and claimable
        {
            (,, uint256 claimableNow,, bool unlockedNow) = yn.previewUserShortfall(alice);
            assertTrue(unlockedNow, "CRV-YN5-03: Cycle-1 receivable must not relock on Cycle-2 deposit");
            assertEq(claimableNow, expectedC1Shortfall);
        }

        // Cycle 2 (Days 30-90): 30% p.a. strong above-floor upside (far above 13%/12% floor)
        vm.warp(block.timestamp + 60 days);
        uint256 rate90 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 3_000 * 60 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate90);
        yn.checkpoint();

        // Both Cycle-2 above-floor upside AND Cycle-1 unpaid shortfall must be preserved simultaneously!
        {
            (uint256 activeSh, uint256 aboveFloor, uint256 unpaidShortfall,) = yn.previewUserFloor(alice);
            assertEq(activeSh, c2Shares);
            assertGt(aboveFloor, 20_000e18, "Cycle-2 upside must remain 100% intact");
            assertEq(
                unpaidShortfall, expectedC1Shortfall, "CRV-YN5-03: Cycle-2 upside must not erase Cycle-1 shortfall"
            );
        }

        // Settle Alice at Day 90 and verify Sylva CANNOT sweep Alice's Cycle-1 shortfall via withdrawExcessSubsidy
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);
        assertEq(yn.reservedSubsidyObligationUsdc(), expectedC1Shortfall);
        assertEq(yn.excessSubsidyUsdc(), yn.subsidyBalanceUsdc() - expectedC1Shortfall);

        // Alice claims exact Cycle-1 shortfall AND keeps 100% of her Cycle-2 sUSDfr shares
        uint256 aliceUsdcBefore = usdc.balanceOf(alice);
        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertEq(paid, expectedC1Shortfall);
        assertEq(usdc.balanceOf(alice) - aliceUsdcBefore, expectedC1Shortfall);

        vm.prank(alice);
        (, uint256 exitedC2) = yn.requestWithdrawAll(c2Shares);
        assertEq(exitedC2, c2Shares);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);
    }

    /// @notice Verifies Cycle-1 exitedShortfall18 can be claimed (including partial escrow top-up) while
    ///         Cycle-2 is active and stays 100% immune to Cycle-2 Layer-3 loss scaling, while Cycle-2's
    ///         own active shortfall stays strictly locked until Day 90 or Cycle-2 exit.
    function testFix_CRV_YN5_03_exitedShortfallClaimableMidCycle2AndImmuneToLossAndCycle2Lock() public {
        // Underfund Sylva escrow initially to $5,000 USDC to exercise partial-escrow re-deposit case
        YieldNetworkVault ynLow = new YieldNetworkVault(
            admin,
            guardian,
            complianceAdmin,
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            10_000_000 * 1e6
        );
        compliance.setAllowed(address(ynLow), true);
        compliance.setProtocolExempt(address(ynLow), true);
        vm.startPrank(sylva);
        usdc.approve(address(ynLow), type(uint256).max);
        ynLow.fundSubsidy(5_000e6);
        vm.stopPrank();

        vm.startPrank(alice);
        usdc.approve(address(ynLow), type(uint256).max);
        uint256 c1Shares = ynLow.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Day 30: 0% yield -> $11,506.849315 Cycle-1 shortfall; Alice exits 100% and immediately re-deposits Cycle 2
        vm.warp(block.timestamp + 30 days);
        vm.prank(alice);
        ynLow.requestWithdraw(c1Shares);
        uint256 expectedC1 = Math.mulDiv(1_000_000e18, 1_400 * 30 days, 10_000 * 365 days) / 1e12;

        vm.prank(alice);
        ynLow.deposit(500_000e6, 1, block.timestamp + 1 hours);

        // Day 45: 0% yield (Cycle 2 also accrues active shortfall) + 40% Layer-3 credit loss!
        vm.warp(block.timestamp + 15 days);
        susdfr.setExchangeRate((INITIAL_RATE * 60) / 100);
        ynLow.checkpoint();

        // While Cycle 2 is active and Sylva only has $5,000, Alice can claim $5,000 immediately (from Cycle 1)
        (uint256 totBefore,, uint256 claimableBefore, uint256 pendingBefore, bool unlockedBefore) =
            ynLow.previewUserShortfall(alice);
        assertGt(totBefore, expectedC1, "Cycle-2 active shortfall accrued on top of Cycle-1 receivable");
        assertTrue(unlockedBefore);
        assertEq(claimableBefore, 5_000e6);
        assertEq(pendingBefore, totBefore - 5_000e6);

        vm.prank(alice);
        uint256 paid1 = ynLow.claimShortfall();
        assertEq(paid1, 5_000e6);

        // Sylva tops up $20,000; Alice can claim ONLY the remaining Cycle-1 balance ($6,506.849315), NOT Cycle-2 active shortfall!
        vm.prank(sylva);
        ynLow.fundSubsidy(20_000e6);

        (,, uint256 claimableMid,, bool unlockedMid) = ynLow.previewUserShortfall(alice);
        assertTrue(unlockedMid);
        assertEq(claimableMid, expectedC1 - 5_000e6);

        vm.prank(alice);
        uint256 paid2 = ynLow.claimShortfall();
        assertEq(paid2, expectedC1 - 5_000e6);
        assertEq(paid1 + paid2, expectedC1);

        // Once Cycle-1 receivable is exhausted, Cycle-2's active shortfall stays strictly locked until Day 90 or exit
        (,, uint256 claimableAfter,, bool unlockedAfter) = ynLow.previewUserShortfall(alice);
        assertFalse(unlockedAfter);
        assertEq(claimableAfter, 0);

        uint64 endsAt = ynLow.programEndsAt();
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_ShortfallLockedUntilProgramEndOrExit.selector, endsAt)
        );
        ynLow.claimShortfall();
    }

    function test_coverageClosure_gettersSetTvlCapAndMathEntrypoints() public {
        _fundSubsidy(100_000e6);
        assertEq(yn.totalSubsidyFundedUsdc(), 100_000e6);
        assertFalse(yn.allowlistEnabled());
        assertFalse(yn.depositorAllowed(alice));

        vm.prank(admin);
        yn.setTvlCap(5_000_000e6);
        assertEq(yn.tvlCapUsdc(), 5_000_000e6);

        uint256 shares = _deposit(alice, 250_000e6);
        assertEq(yn.totalDepositedUsdc(), 250_000e6);
        assertEq(yn.lastAccrualAt(), block.timestamp);
        assertEq(yn.lastConservativeRate(), INITIAL_RATE);
        (uint8 tier, uint16 floorBps, uint64 remaining) = yn.currentFloorTier();
        assertEq(tier, 1);
        assertEq(floorBps, 1_400);
        assertGt(remaining, 0);

        vm.warp(block.timestamp + 30 days);
        vm.prank(alice);
        uint256 qReqId = yn.requestWithdraw(shares);

        uint256[] memory reqIds = yn.getUserRequestIds(alice);
        assertEq(reqIds.length, 1);
        assertEq(reqIds[0], qReqId);

        (address wUser, uint256 wShares, uint64 wRequestedAt, uint256 wClaimedUsdfr) = yn.withdrawals(qReqId);
        assertEq(wUser, alice);
        assertEq(wShares, shares);
        assertGt(wRequestedAt, 0);
        assertEq(wClaimedUsdfr, 0);

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertGt(paid, 0);
        assertGt(yn.totalClaimedShortfall18(), 0);

        YieldNetworkVaultMathCoverageHarness mathHarness = new YieldNetworkVaultMathCoverageHarness();
        YieldNetworkVaultMath.SpotObs memory obs =
            mathHarness.callObserveSpot(IsUSDfr(address(susdfr)), uint64(block.timestamp));
        assertEq(obs.realizedRate, INITIAL_RATE);
        YieldNetworkVaultMath.GlobalSim memory sim =
            mathHarness.callSimulateGlobalCheckpoint(IsUSDfr(address(susdfr)), yn.MAX_FLOOR_FACTOR());
        assertEq(sim.effectiveRate, INITIAL_RATE);

        assertEq(mathHarness.unsettledUserCount(), 0);
        mathHarness.setUserSyncState(alice, 100e18, false, false);
        mathHarness.callSyncUnsettledCount(alice);
        assertEq(mathHarness.unsettledUserCount(), 1);
        assertTrue(mathHarness.isCountedUnsettled(alice));

        // Idempotent while user still needs settlement.
        mathHarness.callSyncUnsettledCount(alice);
        assertEq(mathHarness.unsettledUserCount(), 1);

        // Decrements once program is finalized and user is settled.
        mathHarness.setUserSyncState(alice, 100e18, true, true);
        mathHarness.callSyncUnsettledCount(alice);
        assertEq(mathHarness.unsettledUserCount(), 0);
        assertFalse(mathHarness.isCountedUnsettled(alice));

        // Re-increment and decrement via principal going to zero before finalization.
        mathHarness.setUserSyncState(alice, 50e18, false, false);
        mathHarness.callSyncUnsettledCount(alice);
        assertEq(mathHarness.unsettledUserCount(), 1);
        mathHarness.setUserSyncState(alice, 0, false, false);
        mathHarness.callSyncUnsettledCount(alice);
        assertEq(mathHarness.unsettledUserCount(), 0);
        assertFalse(mathHarness.isCountedUnsettled(alice));
    }
}

contract YieldNetworkVaultMathCoverageHarness {
    YieldNetworkVaultMath.Layout private _layout;

    function setUserSyncState(address account, uint256 principal18, bool finalized, bool settled) external {
        _layout.programFinalized = finalized;
        _layout.users[account].activePrincipal18 = principal18;
        _layout.users[account].programSettled = settled;
    }

    function unsettledUserCount() external view returns (uint256) {
        return _layout.unsettledUserCount;
    }

    function isCountedUnsettled(address account) external view returns (bool) {
        return _layout.users[account].countedUnsettled;
    }

    function callObserveSpot(IsUSDfr susdfr_, uint64 nowTs)
        external
        view
        returns (YieldNetworkVaultMath.SpotObs memory)
    {
        return YieldNetworkVaultMath.observeSpot(susdfr_, nowTs);
    }

    function callSimulateGlobalCheckpoint(IsUSDfr susdfr_, uint256 maxFloorFactor)
        external
        view
        returns (YieldNetworkVaultMath.GlobalSim memory)
    {
        return YieldNetworkVaultMath.simulateGlobalCheckpoint(_layout, susdfr_, maxFloorFactor);
    }

    function callSyncUnsettledCount(address account) external {
        YieldNetworkVaultMath.syncUnsettledCount(_layout, account);
    }
}

// ── Stateful Multi-Actor Invariant Campaign (LOW-06) ─────────────────────

contract YieldNetworkVaultHandler is Test {
    YieldNetworkVault public immutable yn;
    MockUSDC6 public immutable usdc;
    MockSusdfr24 public immutable susdfr;
    address public immutable sylva;
    address[] public actors;

    constructor(
        YieldNetworkVault yn_,
        MockUSDC6 usdc_,
        MockSusdfr24 susdfr_,
        address sylva_,
        address[] memory actors_
    ) {
        yn = yn_;
        usdc = usdc_;
        susdfr = susdfr_;
        sylva = sylva_;
        actors = actors_;
    }

    function actDeposit(uint256 actorSeed, uint256 amt) external {
        address u = actors[actorSeed % actors.length];
        uint256 minDep = yn.minDepositUsdc();
        amt = bound(amt, minDep, 500_000e6);
        uint256 cap = yn.tvlCapUsdc();
        uint256 tvl = Math.ceilDiv(yn.totalActiveAssetsUsdfr(), 1e12);
        if (tvl + amt > cap) return;

        vm.prank(u);
        try yn.deposit(amt, 0, block.timestamp + 1 hours) {} catch {}
    }

    function actWithdraw(uint256 actorSeed, uint256 pct) external {
        address u = actors[actorSeed % actors.length];
        (uint256 activeAvail,,,) = yn.previewUserFloor(u);
        if (activeAvail == 0) return;
        pct = bound(pct, 1, 100);
        vm.prank(u);
        if (pct == 100) {
            try yn.requestWithdrawAll(1) {} catch {}
        } else {
            uint256 toWithdraw = (activeAvail * pct) / 100;
            if (toWithdraw == 0) return;
            try yn.requestWithdraw(toWithdraw) {} catch {}
        }
    }

    function actWarpAndRate(uint256 secs, int256 bpsDelta) external {
        secs = bound(secs, 1 hours, 15 days);
        vm.warp(block.timestamp + secs);
        bpsDelta = bound(bpsDelta, -200, 600);
        uint256 cur = susdfr.exchangeRate();
        if (bpsDelta >= 0) {
            susdfr.setExchangeRate(cur + Math.mulDiv(cur, uint256(bpsDelta), 10_000));
        } else {
            uint256 drop = Math.mulDiv(cur, uint256(-bpsDelta), 10_000);
            if (cur > drop + 0.5e18) susdfr.setExchangeRate(cur - drop);
        }
    }

    function actCheckpoint() external {
        yn.checkpoint();
    }

    function actSettleAll() external {
        yn.settleUsers(actors);
    }

    function actClaim(uint256 actorSeed) external {
        address u = actors[actorSeed % actors.length];
        vm.prank(u);
        try yn.claimShortfall() {} catch {}
    }

    function actSweepExcess() external {
        uint256 ex = yn.excessSubsidyUsdc();
        if (ex == 0) return;
        vm.prank(sylva);
        try yn.withdrawExcessSubsidy(sylva, ex) {} catch {}
    }
}

contract YieldNetworkVaultInvariantTest is StdInvariant, Test {
    MockUSDC6 internal usdc;
    MockUSDfr18 internal usdfr;
    MockComplianceRegistry internal compliance;
    MockReserveManager internal reserves;
    MockSusdfr24 internal susdfr;
    MockController internal controller;
    MockRedemptionQueue internal queue;
    YieldNetworkVault internal yn;
    YieldNetworkVaultHandler internal handler;

    address internal sylva = makeAddr("invSylva");
    address[] internal actors;

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC6();
        usdfr = new MockUSDfr18();
        compliance = new MockComplianceRegistry();
        reserves = new MockReserveManager(address(usdc));
        susdfr = new MockSusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        controller = new MockController(usdc, usdfr, compliance, reserves);
        queue = new MockRedemptionQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));

        yn = new YieldNetworkVault(
            makeAddr("invAdmin"),
            makeAddr("invGuardian"),
            makeAddr("invCompliance"),
            sylva,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            10_000_000 * 1e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);

        usdc.mint(sylva, 2_000_000e6);
        vm.startPrank(sylva);
        usdc.approve(address(yn), type(uint256).max);
        yn.fundSubsidy(1_000_000e6);
        vm.stopPrank();

        for (uint256 i = 0; i < 4; ++i) {
            address a = makeAddr(string(abi.encodePacked("invActor", vm.toString(i))));
            actors.push(a);
            usdc.mint(a, 5_000_000e6);
            vm.prank(a);
            usdc.approve(address(yn), type(uint256).max);
        }

        handler = new YieldNetworkVaultHandler(yn, usdc, susdfr, sylva, actors);
        targetContract(address(handler));
    }

    function invariant_algebraicAccountingAndEscrowSolvency() public view {
        uint256 sumShares;
        uint256 sumPrincipal;
        uint256 sumProduct;
        uint256 sumOwed;
        uint256 sumUnsettledCount;

        for (uint256 i = 0; i < actors.length; ++i) {
            (
                uint256 activeShares,
                uint256 activePrincipal18,
                ,
                uint256 floorFactorPaid,
                ,
                ,
                ,
                ,
                uint256 owedUsdcSnapshot,
                bool countedUnsettled,
                bool programSettled
            ) = yn.users(actors[i]);

            sumShares += activeShares;
            sumPrincipal += activePrincipal18;
            sumProduct += activePrincipal18 * floorFactorPaid;
            sumOwed += owedUsdcSnapshot;
            if (countedUnsettled) sumUnsettledCount += 1;

            bool expectedCounted = activePrincipal18 > 0 && !(yn.programFinalized() && programSettled);
            assertEq(countedUnsettled, expectedCounted);
            assertEq(activeShares == 0, activePrincipal18 == 0);
        }

        assertEq(yn.totalActiveShares(), sumShares);
        assertEq(yn.totalActivePrincipal18(), sumPrincipal);
        assertEq(yn.totalPrincipalFloorProduct36(), sumProduct);
        assertEq(yn.totalOwedShortfallUsdc(), sumOwed);
        assertEq(yn.unsettledUserCount(), sumUnsettledCount);
        assertEq(susdfr.balanceOf(address(yn)), sumShares);
        assertGe(usdc.balanceOf(address(yn)), yn.subsidyBalanceUsdc());
        assertEq(usdfr.balanceOf(address(yn)), 0);

        // Solvency check: reservedSubsidyObligationUsdc() >= sum of live preview unpaid across all actors!
        uint256 sumPreviewUnpaid;
        for (uint256 i = 0; i < actors.length; ++i) {
            (uint256 tot, uint256 claimed,,,) = yn.previewUserShortfall(actors[i]);
            sumPreviewUnpaid += (tot - claimed);
        }
        assertGe(yn.reservedSubsidyObligationUsdc(), sumPreviewUnpaid);
    }
}
