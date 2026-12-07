// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IContinuousAccrual} from "../src/interfaces/IContinuousAccrual.sol";
import {YieldNetworkVault} from "../src/partners/YieldNetworkVault.sol";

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
        return (address(susdfr), address(usdfr), reservesOverride != address(0) ? reservesOverride : susdfr.accrualReserve());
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
        returns (address owner, uint256 sharesRemaining, uint256 assetsClaimable, uint256 epochRequested, uint256 requestedAt)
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
    address internal treasury = makeAddr("treasury");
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
            treasury,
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
            address(0), guardian, complianceAdmin, sylva, treasury, address(usdc), address(usdfr), address(susdfr),
            address(controller), address(queue), address(compliance), 1e6
        );
        vm.expectRevert(YieldNetworkVault.YN_ZeroAddress.selector);
        new YieldNetworkVault(
            admin, address(0), complianceAdmin, sylva, treasury, address(usdc), address(usdfr), address(susdfr),
            address(controller), address(queue), address(compliance), 1e6
        );
        vm.expectRevert(YieldNetworkVault.YN_ZeroAddress.selector);
        new YieldNetworkVault(
            admin, guardian, complianceAdmin, sylva, address(0), address(usdc), address(usdfr), address(susdfr),
            address(controller), address(queue), address(compliance), 1e6
        );

        // EOA instead of contract
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_NotAContract.selector, alice));
        new YieldNetworkVault(
            admin, guardian, complianceAdmin, sylva, treasury, alice, address(usdfr), address(susdfr),
            address(controller), address(queue), address(compliance), 1e6
        );

        // Wrong decimals (18-dec token passed as USDC)
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_InvalidDecimals.selector, address(usdfr), 6, 18));
        new YieldNetworkVault(
            admin, guardian, complianceAdmin, sylva, treasury, address(usdfr), address(usdfr), address(susdfr),
            address(controller), address(queue), address(compliance), 1e6
        );

        // Mismatched queue binding
        MockRedemptionQueue otherQueue = new MockRedemptionQueue(susdfr, usdfr);
        vm.expectRevert(YieldNetworkVault.YN_InvalidProtocolBinding.selector);
        new YieldNetworkVault(
            admin, guardian, complianceAdmin, sylva, treasury, address(usdc), address(usdfr), address(susdfr),
            address(controller), address(otherQueue), address(compliance), 1e6
        );

        // DEFAULT_ADMIN_ROLE uses 2-step 48h transfer delay and CANNOT hijack SYLVA_ROLE
        assertEq(yn.defaultAdmin(), admin);
        assertEq(yn.defaultAdminDelay(), 2 days);
        assertEq(yn.getRoleAdmin(yn.SYLVA_ROLE()), yn.SYLVA_ROLE());
        assertTrue(yn.hasRole(yn.TREASURY_ROLE(), treasury));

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
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_ShortfallLockedUntilProgramEndOrExit.selector, endsAt));
        yn.claimShortfall();

        // Days 31-60 earn exact 13%, Days 61-90 earn exact 12%
        vm.warp(block.timestamp + 30 days);
        uint256 rateDay60 = rateDay30 + Math.mulDiv(INITIAL_RATE, 1_300 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay60);

        vm.warp(block.timestamp + 30 days);
        uint256 rateDay90 = rateDay60 + Math.mulDiv(INITIAL_RATE, 1_200 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateDay90);

        (uint256 tot, , uint256 claimable, , bool unlocked) = yn.previewUserShortfall(alice);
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
        (uint256 accDay30, , uint256 claimableDay30, , bool unlockedDay30) = yn.previewUserShortfall(alice);
        assertApproxEqAbs(accDay30, 11_506_849_315, 2);
        assertFalse(unlockedDay30);
        assertEq(claimableDay30, 0);

        // Calling claimShortfall early MUST revert while still active before Day 90
        uint64 endsAt = yn.programEndsAt();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_ShortfallLockedUntilProgramEndOrExit.selector, endsAt));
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
        for (uint256 i = 0; i < 10; ++i) batch[i + 1] = depositors[i];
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
        susdfr.setExchangeRate(INITIAL_RATE + 0.30e18);
        yn.checkpoint();
        vm.warp(yn.programEndsAt() + 1 days); // Day 91

        // Settle & preview must NOT underflow AND must capture exact Days 16-90 surplus without leaking Day 0-15 claim!
        (uint256 tot, uint256 claimed, uint256 claimableNow, uint256 pendingTopUp, bool unlocked) =
            yn.previewUserShortfall(alice);
        assertTrue(unlocked);
        assertEq(claimed, paid1);
        assertEq(tot, paid1);
        assertEq(claimableNow, 0);
        assertEq(pendingTopUp, 0);

        (, uint256 pendingSurplusShares, , uint256 pendingSurplusUsdfr, , , ) = yn.previewUserFixedTerm(alice);
        assertGt(pendingSurplusShares, 0);
        assertGt(pendingSurplusUsdfr, 25_000e18); // +$28.5k actual vs ~$2.6k fixed over Days 16-90 -> >$25k surplus

        vm.prank(alice);
        assertEq(yn.claimShortfall(), 0);
        // claimShortfall settled Alice at Day 90 and transferred the excess shares into claimableSurplusShares!
        assertEq(yn.claimableSurplusShares(), pendingSurplusShares);
        assertEq(yn.totalSurplusSharesRetained(), pendingSurplusShares);
    }

    // ── 10c. Audit v3 Regressions: HIGH-01, HIGH-02, MEDIUM-01, MEDIUM-02, MEDIUM-03, LOW-02 ─

    function test_HIGH01_requestWithdrawAllSucceedsAcrossPerBlockSurplusAccrual() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 100_000e6);

        // Day 65 (Tier 3 = 12% fixed) with sUSDfr earning 15% -> positive surplus growing every 12s block
        vm.warp(block.timestamp + 65 days);
        uint256 rateAtQuote = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_500 * 65 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rateAtQuote);

        (, , uint256 quotedNetShares, , , , ) = yn.previewUserFixedTerm(alice);
        assertLt(quotedNetShares, sharesIn);

        // 12 seconds pass before tx inclusion -> rate ticks up -> exact requestWithdraw(quotedNetShares) would revert,
        // whereas atomic requestWithdrawAll(minSharesOut) succeeds cleanly!
        vm.warp(block.timestamp + 12);
        susdfr.setExchangeRate(rateAtQuote + 5e12);

        vm.prank(alice);
        vm.expectRevert();
        yn.requestWithdraw(quotedNetShares);

        uint256 minOut = Math.mulDiv(quotedNetShares, 9_950, 10_000);
        vm.prank(alice);
        (, uint256 queuedShares) = yn.requestWithdrawAll(minOut);
        assertGe(queuedShares, minOut);
        assertLt(queuedShares, quotedNetShares);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), yn.claimableSurplusShares());
        assertEq(queuedShares + yn.claimableSurplusShares(), sharesIn);
    }

    function test_HIGH02_creditLossAfterSurplusPreservesProRataAndPreventsPrincipalConfiscation() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-60: sUSDfr earns 24% p.a. -> large positive surplus (~$17,260)
        vm.warp(block.timestamp + 60 days);
        uint256 peakRate = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_400 * 60 days, 10_000 * 365 days);
        susdfr.setExchangeRate(peakRate);
        yn.checkpoint();

        (, uint256 surplusSharesPreLoss, uint256 netSharesPreLoss, , , , ) = yn.previewUserFixedTerm(alice);
        assertGt(surplusSharesPreLoss, 0);

        // Day 61: -50% credit loss hits sUSDfr -> Treasury's surplus share count MUST NOT double!
        vm.warp(block.timestamp + 1 days);
        susdfr.setExchangeRate(peakRate / 2);
        yn.checkpoint();

        (, uint256 surplusSharesPost50, uint256 netSharesPost50, , , , ) = yn.previewUserFixedTerm(alice);
        assertLe(surplusSharesPost50, surplusSharesPreLoss);
        assertGe(netSharesPost50, netSharesPreLoss);

        // Catastrophic -98.5% write-down (rate -> 0.015): Treasury NEVER confiscates 100% of Alice's salvage!
        susdfr.setExchangeRate(0.015e18);
        yn.checkpoint();

        (, uint256 surplusSharesCat, uint256 netSharesCat, , , , ) = yn.previewUserFixedTerm(alice);
        assertLe(surplusSharesCat, surplusSharesPreLoss);
        assertGt(netSharesCat, (sharesIn * 95) / 100); // Alice keeps >95% of surviving shares, never locked!

        // Atomic full exit still succeeds cleanly without Panic(0x12) or lock!
        vm.prank(alice);
        (, uint256 queued) = yn.requestWithdrawAll(1);
        assertEq(queued, netSharesCat);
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

    function test_MEDIUM03_and_LOW02_surplusClaimLockedUntilDay90AndEarlyExiterSettledAfterDay90() public {
        _fundSubsidy(100_000e6);
        _deposit(alice, 1_000_000e6);

        // Day 30: +20% yield -> Alice exits fully; surplus crystallizes into claimableSurplusShares
        vm.warp(block.timestamp + 30 days);
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_000 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        vm.prank(alice);
        yn.requestWithdrawAll(1);
        uint256 surplus = yn.claimableSurplusShares();
        assertGt(surplus, 0);

        // Treasury CANNOT claim surplus shares before Day 90 (symmetric with withdrawExcessSubsidy!)
        uint64 endsAt = yn.programEndsAt();
        vm.prank(treasury);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_ProgramStillActive.selector, endsAt));
        yn.claimSurplusShares(treasury, surplus);

        // Warp past Day 90 -> LOW-02: previewUserFixedTerm shows isProgramSettled == true for early exiter,
        // and Treasury can now claim 100% of crystallized surplus shares cleanly!
        vm.warp(endsAt + 1);
        yn.checkpoint();
        (, , , , , , bool settledFlag) = yn.previewUserFixedTerm(alice);
        assertTrue(settledFlag);

        vm.prank(treasury);
        yn.claimSurplusShares(treasury, surplus);
        assertEq(susdfr.balanceOf(treasury), surplus);
        assertEq(yn.claimableSurplusShares(), 0);
    }

    function test_aboveFixedYieldRetainedByTreasuryAtDay90AndPostDay90VariablePassedThrough() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-90: sUSDfr earns 18.00% p.a. (well above 14% / 13% / 12% = 13.00% blended fixed rate)
        uint256 rate90 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 1_800 * 90 days, 10_000 * 365 days);
        vm.warp(block.timestamp + 90 days);
        susdfr.setExchangeRate(rate90);
        yn.checkpoint();

        // Warp further to Day 120 with +12% variable yield after Day 90 BEFORE settling Alice:
        // surplus shares MUST still be priced at frozen finalRateAtProgramEnd (rate90), and Alice MUST
        // retain 100% of Day 91-120 variable sUSDfr appreciation on her net shares!
        uint256 rate120 = rate90 + Math.mulDiv(rate90, 1_200 * 30 days, 10_000 * 365 days);
        vm.warp(block.timestamp + 30 days);
        susdfr.setExchangeRate(rate120);

        uint256 expectedFixed18 = Math.mulDiv(1_000_000e18, yn.MAX_FLOOR_FACTOR(), 1e18); // $32,054.79
        uint256 expectedSurplus18 = Math.mulDiv(sharesIn, rate90 - INITIAL_RATE, 1e24) - expectedFixed18;
        uint256 expectedSurplusShares = Math.mulDiv(expectedSurplus18, 1e24, rate90);

        {
            (
                uint256 grossBefore,
                uint256 previewSurplusShares,
                uint256 previewNetShares,
                uint256 previewSurplusUsdfr,
                ,
                uint256 unpaidShortfall,
                bool settledBefore
            ) = yn.previewUserFixedTerm(alice);
            assertEq(grossBefore, sharesIn);
            assertEq(previewSurplusShares, expectedSurplusShares);
            assertEq(previewNetShares, sharesIn - expectedSurplusShares);
            assertEq(previewSurplusUsdfr, expectedSurplus18);
            assertEq(unpaidShortfall, 0);
            assertFalse(settledBefore);
        }

        // Permissionless settleUsers crystallizes exact surplus shares at rate90
        address[] memory batch = new address[](1);
        batch[0] = alice;
        yn.settleUsers(batch);

        assertEq(yn.claimableSurplusShares(), expectedSurplusShares);
        assertEq(yn.totalActiveShares(), sharesIn - expectedSurplusShares);
        assertEq(yn.unsettledUserCount(), 0);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);

        // At Day 90 rate, Alice's net shares equal EXACT $1,000,000 + exact fixed return ($32,054.79)!
        uint256 aliceDay90Value = Math.mulDiv(yn.totalActiveShares(), rate90, 1e24);
        assertApproxEqAbs(aliceDay90Value, 1_000_000e18 + expectedFixed18, 2);

        // At Day 120 rate, Alice's net shares grew by the FULL Day 91-120 variable sUSDfr rate!
        uint256 aliceDay120Value = susdfr.convertToAssets(yn.totalActiveShares());
        assertApproxEqAbs(aliceDay120Value, Math.mulDiv(aliceDay90Value, rate120, rate90), 2);

        // Unauthorized callers CANNOT claim surplus shares; admin CANNOT rescue claimableSurplusShares!
        vm.prank(alice);
        vm.expectRevert();
        yn.claimSurplusShares(alice, 1);

        vm.prank(sylva);
        vm.expectRevert();
        yn.claimSurplusShares(sylva, 1);

        vm.prank(admin);
        vm.expectRevert();
        yn.rescueExcessToken(address(susdfr), admin, 1);

        // Sanctioned destination reverts
        compliance.setBlocked(carol, true);
        vm.prank(treasury);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_SanctionedAddress.selector, carol));
        yn.claimSurplusShares(carol, 1);

        // Treasury claims 100% of retained surplus canonical sUSDfr shares cleanly
        vm.prank(treasury);
        yn.claimSurplusShares(treasury, expectedSurplusShares);
        assertEq(susdfr.balanceOf(treasury), expectedSurplusShares);
        assertEq(yn.claimableSurplusShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), yn.totalActiveShares());

        // Alice queues her full Day-120 net shares (including 100% of Day 91-120 variable yield) with 0 further skim
        uint256 aliceNetShares = yn.totalActiveShares();
        vm.prank(alice);
        yn.requestWithdraw(aliceNetShares);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(yn.claimableSurplusShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), 0);
    }

    function test_partialEarlyExitDuringSurplusSkimsProRataAndPreservesRemainingNetCushion() public {
        _fundSubsidy(100_000e6);
        uint256 sharesIn = _deposit(alice, 1_000_000e6);

        // Days 1-30: sUSDfr earns 20% p.a. (vs 14% fixed -> +6% p.a. surplus = ~$4,931.51)
        vm.warp(block.timestamp + 30 days);
        uint256 rate30 = INITIAL_RATE + Math.mulDiv(INITIAL_RATE, 2_000 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate30);

        (, uint256 pendingSurplus, uint256 netAvail, , , , ) = yn.previewUserFixedTerm(alice);
        assertGt(pendingSurplus, 0);
        assertEq(netAvail, sharesIn - pendingSurplus);

        // Attempting to withdraw > netAvail (e.g. gross sharesIn) MUST revert
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_InsufficientActiveShares.selector, sharesIn, netAvail)
        );
        yn.requestWithdraw(sharesIn);

        // Withdraw 50% of netAvail -> 50% of pendingSurplus skimmed immediately; 50% cushion remains!
        uint256 halfNet = netAvail / 2;
        vm.prank(alice);
        yn.requestWithdraw(halfNet);

        assertApproxEqAbs(yn.claimableSurplusShares(), pendingSurplus / 2, 2);
        // Remaining 50% still carries ~50% surplus cushion (within <= 1 wei of 18-dec USDfr = 1e6 share wei from LOW-01 Floor rounding)
        (, uint256 remPendingSurplus, uint256 remNetAvail, , , , ) = yn.previewUserFixedTerm(alice);
        assertApproxEqAbs(remPendingSurplus, pendingSurplus - yn.claimableSurplusShares(), 1e6);
        assertApproxEqAbs(remNetAvail, netAvail - halfNet, 1e6);

        // Days 31-60: sUSDfr earns 7% p.a. (below 13% fixed by -6% p.a., matching the remaining 50%'s +6% cushion!)
        vm.warp(block.timestamp + 30 days);
        uint256 rate60 = rate30 + Math.mulDiv(INITIAL_RATE, 700 * 30 days, 10_000 * 365 days);
        susdfr.setExchangeRate(rate60);

        // Full exit on remaining 50%: surplus cushion offset the Days 31-60 shortfall -> ~$0 shortfall & ~$0 extra skim!
        (, uint256 remSurplusAt60, uint256 remNetAt60, , , uint256 shortfallAt60, ) = yn.previewUserFixedTerm(alice);
        assertLe(shortfallAt60, 2);
        assertLe(remSurplusAt60, 1e20); // negligible sub-$0.0001 rounding

        vm.prank(alice);
        yn.requestWithdraw(remNetAt60);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), yn.claimableSurplusShares());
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
        uint256 expectedReq18 = Math.mulDiv(
            depositUsdc * 1e12,
            (d1 * 1_400 + d2 * 1_300 + d3 * 1_200) * 1 days,
            10_000 * 365 days
        );

        // Full exit of net withdrawable shares settles either shortfall OR surplus cleanly!
        (, uint256 pendingSurplus, uint256 netAvail, , , , ) = yn.previewUserFixedTerm(alice);
        vm.prank(alice);
        yn.requestWithdraw(netAvail);

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();

        assertLe(paid, Math.ceilDiv(expectedReq18, 1e12) + 1);
        if (actualYieldBps >= 1_400 && elapsedDays <= 90) {
            assertLe(paid, 1);
            if (actualYieldBps > 1_450) {
                assertGt(yn.claimableSurplusShares(), 0);
            }
        }
        // CRV-YN-03 Direction A (Rule Alpha): when elapsedDays > 90 with zero pre-expiry checkpoints,
        // ZERO post-Day-90 yield is pulled backward into Days 1-90 (zero Treasury confiscation).
        if (elapsedDays > 90 && checkpoints == 0) {
            assertEq(yn.claimableSurplusShares(), 0);
        }
        if (actualYieldBps < 1_200) {
            assertEq(pendingSurplus, 0);
            assertEq(yn.claimableSurplusShares(), 0);
        }
        // Exact share conservation: vault holds ONLY claimableSurplusShares after Alice's full exit!
        assertEq(yn.totalActiveShares(), 0);
        assertEq(susdfr.balanceOf(address(yn)), yn.claimableSurplusShares());
        assertEq(netAvail + yn.claimableSurplusShares(), shares);
        assertEq(yn.totalActivePrincipal18(), 0);
        assertEq(yn.totalPrincipalFloorProduct36(), 0);
        assertEq(yn.unsettledUserCount(), 0);
        assertEq(yn.reservedSubsidyObligationUsdc(), 0);
    }
}

// ── Stateful Multi-Actor Invariant Campaign (LOW-06) ─────────────────────

contract YieldNetworkVaultHandler is Test {
    YieldNetworkVault public immutable yn;
    MockUSDC6 public immutable usdc;
    MockSusdfr24 public immutable susdfr;
    address public immutable sylva;
    address public immutable treasury;
    address[] public actors;

    constructor(
        YieldNetworkVault yn_,
        MockUSDC6 usdc_,
        MockSusdfr24 susdfr_,
        address sylva_,
        address treasury_,
        address[] memory actors_
    ) {
        yn = yn_;
        usdc = usdc_;
        susdfr = susdfr_;
        sylva = sylva_;
        treasury = treasury_;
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
        (, , uint256 netAvail, , , , ) = yn.previewUserFixedTerm(u);
        if (netAvail == 0) return;
        pct = bound(pct, 1, 100);
        vm.prank(u);
        if (pct == 100) {
            try yn.requestWithdrawAll(1) {} catch {}
        } else {
            uint256 toWithdraw = (netAvail * pct) / 100;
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

    function actClaimSurplus() external {
        uint256 avail = yn.claimableSurplusShares();
        if (avail == 0) return;
        vm.prank(treasury);
        try yn.claimSurplusShares(treasury, avail) {} catch {}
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
    address internal treasury = makeAddr("invTreasury");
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
            treasury,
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

        handler = new YieldNetworkVaultHandler(yn, usdc, susdfr, sylva, treasury, actors);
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
        assertEq(susdfr.balanceOf(address(yn)), sumShares + yn.claimableSurplusShares());
        assertGe(usdc.balanceOf(address(yn)), yn.subsidyBalanceUsdc());
        assertEq(usdfr.balanceOf(address(yn)), 0);

        // Solvency check: reservedSubsidyObligationUsdc() >= sum of live preview unpaid across all actors!
        uint256 sumPreviewUnpaid;
        for (uint256 i = 0; i < actors.length; ++i) {
            (uint256 tot, uint256 claimed, , , ) = yn.previewUserShortfall(actors[i]);
            sumPreviewUnpaid += (tot - claimed);
        }
        assertGe(yn.reservedSubsidyObligationUsdc(), sumPreviewUnpaid);
    }
}
