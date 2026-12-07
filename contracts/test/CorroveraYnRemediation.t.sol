// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IImpairmentSource} from "../src/interfaces/IImpairmentSource.sol";
import {YieldNetworkVault} from "../src/partners/YieldNetworkVault.sol";
import {
    MockUSDC6,
    MockUSDfr18,
    MockComplianceRegistry,
    MockReserveManager,
    MockSusdfr24,
    MockController,
    MockRedemptionQueue
} from "./YieldNetworkVault.t.sol";

/// @notice Realistic canonical-parity sUSDfr mock matching Corrovera's adversarial PoC harness:
///         supports ADR-0022 Option Y conservative-NAV (`pendingSeniorImpairment`) and legacy
///         `yieldVestingPeriod` / `unvestedYield` entry pricing.
contract RealisticSusdfr24 is ERC20 {
    MockUSDfr18 public immutable assetToken;
    address public redemptionQueue;
    address public accrualReserve;
    address public impairmentSource;
    uint256 public totalAssetsVal;
    uint256 public pendingSeniorImpairmentVal;
    uint256 public unvestedYieldVal;
    uint64 public yieldVestingPeriod;
    uint16 public managementFeeBps;
    uint16 public performanceFeeBps;
    uint256 public highWaterMark = 1e18;
    uint256 public feeDilutionIndexRay = 1e27;
    uint256 public exitForfeitureIndexRay = 1e27;

    constructor(MockUSDfr18 asset_) ERC20("Staked USDfr", "sUSDfr") {
        assetToken = asset_;
    }

    function accountingIndices() external view returns (uint256, uint256) {
        return (feeDilutionIndexRay, exitForfeitureIndexRay);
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

    function setAccrualReserve(address r) external {
        accrualReserve = r;
    }

    function accrueFees() external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function setManagementFeeBps(uint16 bps) external {
        managementFeeBps = bps;
    }

    function setPerformanceFeeBps(uint16 bps) external {
        performanceFeeBps = bps;
    }

    function setYieldVestingPeriod(uint64 p) external {
        yieldVestingPeriod = p;
    }

    function unvestedYield() external view returns (uint256) {
        return unvestedYieldVal;
    }

    function setState(uint256 totalAssets_, uint256 pendingImpairment_, uint256 unvested_) external {
        totalAssetsVal = totalAssets_;
        pendingSeniorImpairmentVal = pendingImpairment_;
        unvestedYieldVal = unvested_;
        uint256 r = currentExchangeRate();
        if (r > highWaterMark && pendingImpairment_ == 0) highWaterMark = r;
    }

    function seedInitial(address holder, uint256 assets, uint256 shares) external {
        totalAssetsVal += assets;
        _mint(holder, shares);
    }

    function totalAssets() public view returns (uint256) {
        return totalAssetsVal;
    }

    function currentExchangeRate() public view returns (uint256) {
        uint256 sup = totalSupply();
        if (sup == 0) return 1e18;
        return Math.mulDiv(totalAssetsVal, 1e24, sup);
    }

    function feeExchangeRate() public view returns (uint256) {
        return previewRedeem(1e24);
    }

    function redemptionTotalAssets() public view returns (uint256) {
        return totalAssetsVal > pendingSeniorImpairmentVal ? totalAssetsVal - pendingSeniorImpairmentVal : 0;
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        uint256 sup = totalSupply();
        if (sup == 0) return 0;
        return Math.mulDiv(shares, redemptionTotalAssets(), sup);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return Math.mulDiv(shares, currentExchangeRate(), 1e24);
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        assetToken.transferFrom(msg.sender, address(this), assets);
        uint256 sup = totalSupply();
        uint256 entryAssets = totalAssetsVal + unvestedYieldVal;
        shares = (sup == 0 || entryAssets == 0) ? assets * 1e6 : Math.mulDiv(assets, sup, entryAssets);
        uint256 hurdleBefore = Math.mulDiv(sup, highWaterMark, 1e24);
        totalAssetsVal += assets;
        _mint(receiver, shares);
        uint256 supAfter = totalSupply();
        if (supAfter > 0) {
            highWaterMark = Math.mulDiv(hurdleBefore + assets, 1e24, supAfter);
        }
    }

    function _recordExitForfeiture(uint256 assetsBefore, uint256 supBefore, uint256 assetsAfter, uint256 supAfter)
        internal
    {
        if (supAfter == 0 || assetsBefore == 0 || assetsAfter > assetsBefore || supBefore < supAfter) return;
        uint256 assetRatioRay = Math.mulDiv(1e27, assetsAfter, assetsBefore, Math.Rounding.Ceil);
        uint256 rateRatioRay = Math.mulDiv(assetRatioRay, supBefore, supAfter, Math.Rounding.Ceil);
        if (rateRatioRay > 1e27) {
            exitForfeitureIndexRay = Math.mulDiv(exitForfeitureIndexRay, rateRatioRay, 1e27, Math.Rounding.Ceil);
        }
    }

    function settleQueueSharesAtConservativeNav(address holder, uint256 shares) external returns (uint256 assetsOut) {
        uint256 supBefore = totalSupply();
        uint256 assetsBefore = totalAssetsVal;
        uint256 hurdleBefore = Math.mulDiv(supBefore, highWaterMark, 1e24);
        assetsOut = previewRedeem(shares);
        _burn(holder, shares);
        totalAssetsVal -= assetsOut;
        if (redemptionQueue != address(0)) RealisticRedemptionQueue(redemptionQueue).recordPricingSession();
        uint256 supAfter = totalSupply();
        _recordExitForfeiture(assetsBefore, supBefore, totalAssetsVal, supAfter);
        if (supAfter > 0) {
            uint256 assetCarry = hurdleBefore > assetsOut ? hurdleBefore - assetsOut : 0;
            uint256 proRataCarry = Math.mulDiv(hurdleBefore, supAfter, supBefore);
            uint256 hurdleAfter = assetCarry > proRataCarry ? assetCarry : proRataCarry;
            highWaterMark = Math.mulDiv(hurdleAfter, 1e24, supAfter);
        }
        assetToken.mint(holder, assetsOut);
    }

    function redeemFromQueue(uint256 shares, address receiver) external returns (uint256 assets) {
        require(msg.sender == redemptionQueue, "queue only");
        uint256 supBefore = totalSupply();
        uint256 assetsBefore = totalAssetsVal;
        uint256 hurdleBefore = Math.mulDiv(supBefore, highWaterMark, 1e24);
        assets = previewRedeem(shares);
        _burn(msg.sender, shares);
        totalAssetsVal -= assets;
        RealisticRedemptionQueue(redemptionQueue).recordPricingSession();
        uint256 supAfter = totalSupply();
        _recordExitForfeiture(assetsBefore, supBefore, totalAssetsVal, supAfter);
        if (supAfter > 0) {
            uint256 assetCarry = hurdleBefore > assets ? hurdleBefore - assets : 0;
            uint256 proRataCarry = Math.mulDiv(hurdleBefore, supAfter, supBefore);
            uint256 hurdleAfter = assetCarry > proRataCarry ? assetCarry : proRataCarry;
            highWaterMark = Math.mulDiv(hurdleAfter, 1e24, supAfter);
        }
        assetToken.mint(receiver, assets);
    }
}

contract RealisticRedemptionQueue {
    RealisticSusdfr24 public immutable susdfr;
    MockUSDfr18 public immutable usdfr;
    uint256 public minRedemptionValue = 10e18;
    uint256 public nextId = 1;
    uint256 public pricingSessionCount;

    function recordPricingSession() external {
        ++pricingSessionCount;
    }

    error Queue_BelowMinRedemption(uint256 value, uint256 minimum);

    struct Req {
        address owner;
        uint256 sharesRemaining;
        uint256 assetsClaimable;
        uint256 epochRequested;
        uint256 requestedAt;
    }

    mapping(uint256 => Req) public reqs;

    constructor(RealisticSusdfr24 s, MockUSDfr18 f) {
        susdfr = s;
        usdfr = f;
    }

    function setMinRedemptionValue(uint256 v) external {
        minRedemptionValue = v;
    }

    function modules() external view returns (address, address, address) {
        return (address(susdfr), address(usdfr), susdfr.accrualReserve());
    }

    function requestRedeem(uint256 shares) external returns (uint256 id) {
        // Matches canonical RedemptionQueue.sol:260 (`convertToAssets` realized NAV admission check)
        uint256 val = susdfr.convertToAssets(shares);
        if (val < minRedemptionValue) revert Queue_BelowMinRedemption(val, minRedemptionValue);
        susdfr.transferFrom(msg.sender, address(this), shares);
        id = nextId++;
        reqs[id] = Req(msg.sender, shares, 0, 1, block.timestamp);
    }

    function claim(uint256 id) external returns (uint256 claimed) {
        Req storage r = reqs[id];
        claimed = r.assetsClaimable;
        r.assetsClaimable = 0;
        usdfr.transfer(msg.sender, claimed);
    }
}

/// @title Corrovera Fix-Check #1 Inverted PoC Regression Suite — YieldNetworkVault v4.0 (Local)
/// @notice Inverts every local Foundry adversarial PoC from Corrovera's sealed v3.2 audit
///         (`CRV-YN-01..12`), proving every single exploit is closed cleanly.
contract CorroveraYnRemediationTest is Test {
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
    address internal compOfficer = makeAddr("compOfficer");
    address internal sylva = makeAddr("sylva");
    address internal treasury = makeAddr("treasury");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC6();
        usdfr = new MockUSDfr18();
        compliance = new MockComplianceRegistry();
        reserves = new MockReserveManager(address(usdc));
        susdfr = new MockSusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        susdfr.setExchangeRate(1e18);
        susdfr.setHighWaterMark(1e18);
        controller = new MockController(usdc, usdfr, compliance, reserves);
        queue = new MockRedemptionQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));

        yn = new YieldNetworkVault(
            admin,
            guardian,
            compOfficer,
            sylva,
            treasury,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);
    }

    function _fundSubsidy(uint256 amountUsdc) internal {
        usdc.mint(sylva, amountUsdc);
        vm.startPrank(sylva);
        usdc.approve(address(yn), amountUsdc);
        yn.fundSubsidy(amountUsdc);
        vm.stopPrank();
    }

    function _deposit(address user, uint256 amountUsdc) internal returns (uint256 shares) {
        usdc.mint(user, amountUsdc);
        vm.startPrank(user);
        usdc.approve(address(yn), amountUsdc);
        shares = yn.deposit(amountUsdc, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    /// @notice Inverts CRV-YN-01 [HIGH]: Conservative-NAV queue exits during active senior impairment
    ///         inject ZERO phantom yield, produce exact lossScaleWad = 0.80 upon realizeLoss, seize
    ///         $0 Treasury surplus, and pay Alice full legitimate Sylva shortfall!
    function testFix_CRV_YN_01_conservativeNavQueueExitsInjectZeroPhantomYieldAndExactLossScale() public {
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));

        address nonYnHolder = makeAddr("nonYnHolder");
        realSusdfr.seedInitial(nonYnHolder, 9_000_000e18, 9_000_000e24);

        YieldNetworkVault ynReal = new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(ynReal), true);
        compliance.setProtocolExempt(address(ynReal), true);

        usdc.mint(sylva, 200_000e6);
        vm.startPrank(sylva);
        usdc.approve(address(ynReal), 200_000e6);
        ynReal.fundSubsidy(200_000e6);
        vm.stopPrank();

        usdc.mint(alice, 1_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(ynReal), 1_000_000e6);
        uint256 aliceShares = ynReal.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Day 10: $2M declared senior impairment -> conservative NAV = 0.80, realized = 1.00
        vm.warp(block.timestamp + 10 days);
        realSusdfr.setState(10_000_000e18, 2_000_000e18, 0);

        // Day 35: Non-YN holders exit 50% at 0.80 -> realized jumps 1.00 -> 1.20 while conservative stays 0.80
        vm.warp(block.timestamp + 25 days);
        realSusdfr.settleQueueSharesAtConservativeNav(nonYnHolder, 5_000_000e24);
        assertEq(realSusdfr.previewRedeem(1e24), 0.8e18);
        assertEq(realSusdfr.currentExchangeRate(), 1.2e18);

        ynReal.checkpoint();
        assertEq(ynReal.accNetYieldPerShare(), 0, "ZERO phantom yield injected on conservative-NAV queue exits");
        assertEq(ynReal.lastRate(), 1e18, "uninflated loss anchor lastRate NOT artificially inflated to 1.20");
        assertEq(ynReal.lossScaleWad(), 1e18, "reversible declared impairment did not prematurely slash lossScaleWad");

        // Day 40: Realize $2M senior loss (totalAssets 6M -> 4M, impairment 2M -> 0) -> exact 0.80 (NEW-01)!
        vm.warp(block.timestamp + 5 days);
        realSusdfr.setState(4_000_000e18, 0, 0);
        ynReal.checkpoint();
        assertEq(ynReal.lossScaleWad(), 0.8e18, "EXACT lossScaleWad = 0.80 (not over-slashed to 0.6667!)");

        // Day 90 (0% true yield over 90 days): ZERO Treasury confiscation; Alice receives exact shortfall!
        vm.warp(ynReal.programEndsAt());
        address[] memory accts = new address[](1);
        accts[0] = alice;
        ynReal.settleUsers(accts);

        assertEq(ynReal.claimableSurplusShares(), 0, "ZERO Treasury confiscation of surviving principal");
        (uint256 remShares, , , , , , , , , , , ) = ynReal.users(alice);
        assertEq(remShares, aliceShares, "Alice keeps 100% of her 1,000,000 surviving shares");

        vm.prank(alice);
        uint256 shortfallPaid = ynReal.claimShortfall();
        // Days 0-40 on $1M (30d@14% + 10d@13% = $15,068.49) + Days 40-90 on $800k (20d@13% + 30d@12% = $13,589.04) = ~$28,657.53
        assertApproxEqAbs(shortfallPaid, 28_657_534_246, 5_000, "Alice receives exact surviving-principal shortfall");
    }

    /// @notice Inverts CRV-YN-02b [HIGH]: Four repeated -50% / +100% loss+recovery cycles ending at
    ///         initial rate 1.00 ($0 net gain) confiscate ZERO shares of Alice's principal!
    function testFix_CRV_YN_02b_repeatedLossAndRecoveryConfiscatesZeroPrincipal() public {
        _fundSubsidy(100_000e6);
        uint256 aliceShares = _deposit(alice, 1_000_000e6);

        for (uint256 i = 0; i < 4; ++i) {
            vm.warp(block.timestamp + 5 days);
            susdfr.setExchangeRate(0.5e18);
            yn.checkpoint();

            vm.warp(block.timestamp + 5 days);
            susdfr.setExchangeRate(1.0e18);
            yn.checkpoint();
        }

        vm.warp(yn.programEndsAt());
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);

        (uint256 remainingShares, , , , , , , , , , , ) = yn.users(alice);
        assertEq(remainingShares, aliceShares, "Alice keeps 100% of her principal (ZERO confiscation!)");
        assertEq(yn.claimableSurplusShares(), 0, "Treasury receives 0 surplus shares on $0 net gain");
    }

    /// @notice Inverts CRV-YN-03 [HIGH] & NEW-04:
    ///         (A) Post-Day-90 lump-sum coupon at t3 + 1h confiscates ZERO shares into Treasury surplus
    ///             AND wipes out ZERO legitimate pre-Day-90 depositor shortfall;
    ///         (C) Uncheckpointed Layer-3 loss across Day 90 updates lossScaleWad & LossEvent without
    ///             retroactively stealing pre-Day-90 guaranteed shortfall;
    ///         (D) Post-Day-90 200 bps management fees NEVER trigger a false Layer-3 loss slash.
    function testFix_CRV_YN_03_day90CrossingZeroPostExpiryConfiscationAndCapturesPreExpiryLoss() public {
        uint256 snap = vm.snapshotState();

        // Direction A: +2.0% post-Day-90 coupon at t3 + 1h -> ZERO confiscation AND ZERO shortfall wipeout!
        {
            _fundSubsidy(500_000e6);
            _deposit(alice, 10_000_000e6);
            vm.warp(yn.launchAt() + 80 days);
            susdfr.setExchangeRate(1.028767123287671232e18); // exact required through Day 80
            yn.checkpoint();

            vm.warp(yn.programEndsAt() + 1 hours);
            susdfr.setExchangeRate(1.048767123287671232e18); // +2.0% post-Day-90 coupon!
            address[] memory accts = new address[](1);
            accts[0] = alice;
            yn.settleUsers(accts);

            assertEq(yn.claimableSurplusShares(), 0, "EXACT 0 wei of post-Day-90 coupon confiscated by Treasury");
            vm.prank(alice);
            uint256 shortfallPaid = yn.claimShortfall();
            // Days 80-90 (10 days @ 12% on $10M) = $32,876.71 preserved 100% intact!
            assertApproxEqAbs(shortfallPaid, 32_876_712_328, 10_000, "Alice keeps 100% of Days 80-90 shortfall");
        }

        // Direction C: Layer-3 50% credit loss crossed at t3 + 1s -> updates lossScaleWad & pushes LossEvent,
        // while keeping pre-Day-90 fDelta symmetric with nowTs <= endsAt (post-Day-90 loss cannot steal pre-Day-90 shortfall!)
        vm.revertToState(snap);
        {
            _fundSubsidy(500_000e6);
            _deposit(alice, 10_000_000e6);
            vm.warp(yn.launchAt() + 80 days);
            yn.checkpoint();

            susdfr.setExchangeRate(0.50e18);
            vm.warp(yn.programEndsAt() + 1);
            yn.checkpoint();

            assertEq(yn.lossScaleWad(), 0.5e18, "lossScaleWad cleanly updated to 0.50 across Day-90 boundary");
            assertEq(yn.lossEventCount(), 1, "Layer-3 loss event recorded");
            address[] memory accts = new address[](1);
            accts[0] = alice;
            yn.settleUsers(accts);

            vm.prank(alice);
            uint256 paid = yn.claimShortfall();
            // Pre-Day-90 accrued obligation ($320,547.94) is NOT retroactively slashed by a post-Day-90 loss!
            assertApproxEqAbs(paid, 320_547_945_205, 50_000, "pre-Day-90 guaranteed shortfall preserved");
        }

        // Direction D (NEW-04): Post-Day-90 200 bps mgmt fee over [Day 80, Day 100] NEVER triggers false Layer-3 loss!
        vm.revertToState(snap);
        {
            _fundSubsidy(500_000e6);
            susdfr.setManagementFeeBps(200);
            _deposit(alice, 10_000_000e6);
            vm.warp(yn.launchAt() + 80 days);
            yn.checkpoint();

            // 20 days (Day 80 -> Day 100) of 200 bps mgmt fee drift (~0.1096% drop)
            vm.warp(yn.programEndsAt() + 10 days);
            uint256 feeDrop = Math.mulDiv(1e18, 200 * 20 days, 10_000 * 365 days);
            susdfr.simulateFeeDrop(1e18 - feeDrop);
            yn.checkpoint();

            assertEq(yn.lossScaleWad(), 1e18, "post-Day-90 200 bps mgmt fee does NOT falsely slash lossScaleWad");
            assertEq(yn.lossEventCount(), 0, "no false Layer-3 loss event");
        }
    }

    /// @notice Inverts CRV-YN-04 [HIGH]:
    ///         (A) Signed accNetYieldPerShare closes entrant deadband arbitrage 100% ($0 Sylva drain + exact surplus);
    ///         (B) Refreshed rateRefAt on flat checkpoints catches instant -0.30% credit loss cleanly!
    function testFix_CRV_YN_04_signedNetYieldClosesArbitrageAndCatchesInstantLoss() public {
        _fundSubsidy(500_000e6);
        susdfr.setManagementFeeBps(200);

        _deposit(alice, 10_000e6);
        vm.warp(block.timestamp + 60 days);
        susdfr.simulateFeeDrop(0.996685e18);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18, "fee drift did not trigger lossScaleWad");
        assertEq(yn.accNetYieldPerShare(), -int256(0.003315e18), "signed net yield tracked fee drift");

        // Day 60: Bob deposits $10M at depressed spotRate = 0.996685
        uint256 bobShares = _deposit(bob, 10_000_000e6);

        // Days 60-70: sUSDfr earns 12.14% net APY -> spotRate returns to 1.000000
        vm.warp(block.timestamp + 10 days);
        susdfr.setExchangeRate(1e18);

        vm.startPrank(bob);
        (, uint256 queuedShares) = yn.requestWithdrawAll(1);
        uint256 bobShortfall = yn.claimShortfall();
        vm.stopPrank();

        assertEq(bobShortfall, 0, "ZERO Sylva shortfall drained (entrant arbitrage 100% closed!)");
        assertLt(queuedShares, bobShares, "Treasury retained exact excess above 12% collar");
        assertGt(yn.claimableSurplusShares(), 380e24, "Treasury captured ~$383.55 surplus above 12% collar");

        // Part B: 5 days after Day 70 checkpoint, instant -0.30% credit loss is CAUGHT (not masked by stale dtRef!)
        vm.warp(yn.launchAt() + 75 days);
        susdfr.setExchangeRate(0.9970e18);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 0.9970e18, "instant -0.30% credit loss caught cleanly via fresh rateRefAt");
    }

    /// @notice Inverts CRV-YN-05 [HIGH]: Post-Layer-3-loss shortfall offset against pre-loss surplus
    ///         scales share-backed pre-loss surplus by lossScaleWad, paying Alice exact $369.86 USDC
    ///         shortfall and seizing $0 Treasury shares (0% underpayment)!
    function testFix_CRV_YN_05_postLossShortfallOffsetUnitConsistentExactPayout() public {
        _fundSubsidy(100_000e6);
        uint256 aliceShares = _deposit(alice, 100_000e6);

        // Days 0-30: 30% APY -> +$2,465.75 actual vs $1,150.68 required -> $1,315.07 pre-loss surplus
        vm.warp(yn.launchAt() + 30 days);
        uint256 day30Rate = 1e18 + Math.mulDiv(1e18, 30 days * 3_000, 10_000 * 365 days);
        susdfr.setExchangeRate(day30Rate);
        yn.checkpoint();

        // Day 30: 50% Layer-3 credit loss -> pre-loss surplus halves to $657.53 post-loss USDfr
        susdfr.setExchangeRate(day30Rate / 2);
        yn.checkpoint();
        assertApproxEqRel(yn.lossScaleWad(), 0.5e18, 1e10);

        // Days 30-90: 0% APY -> $1,027.40 post-loss required - $657.53 post-loss surplus = $369.86 USDC shortfall!
        vm.warp(yn.programEndsAt());
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);

        vm.prank(alice);
        uint256 shortfallPaid = yn.claimShortfall();
        assertEq(yn.claimableSurplusShares(), 0, "Treasury seizes ZERO shares");
        (uint256 remShares, , , , , , , , , , , ) = yn.users(alice);
        assertEq(remShares, aliceShares, "Alice retains 100% of her shares");
        assertApproxEqAbs(shortfallPaid, 369_863_013, 5_000, "Alice receives exact $369.86 USDC shortfall");
    }

    /// @notice Inverts CRV-YN-06 [MEDIUM]:
    ///         (A) Partial exit requires $1 buffer above queue.minRedemptionValue(), AND withdrawDustAsSUSDfr()
    ///             frees any sub-minimum residual + immediately unlocks early claimShortfall();
    ///         (B) minDepositUsdc() scales conservatively under active senior impairment so block-0 exit succeeds!
    function testFix_CRV_YN_06_dustEscapeHatchUnlocksShortfallAndConservativeMinDepositPreventsTrap() public {
        _fundSubsidy(50_000e6);
        queue.setMinRedemptionValue(10e18);

        _deposit(alice, 10_000e6);
        vm.warp(block.timestamp + 20 days);

        // Partial exit leaving exact $10.00 (without $1 buffer) MUST now revert!
        vm.prank(alice);
        vm.expectRevert();
        yn.requestWithdraw(9_990e24);

        // Partial exit leaving $12.00 succeeds; then governance raises minRedemptionValue to $100 and pauses deposits
        vm.prank(alice);
        yn.requestWithdraw(9_988e24);
        queue.setMinRedemptionValue(100e18);
        vm.prank(guardian);
        yn.setDepositsPaused(true);

        // withdrawDustAsSUSDfr() frees the $12 trapped sUSDfr directly AND unlocks early claimShortfall()!
        uint256 aliceSusdfrBefore = susdfr.balanceOf(alice);
        vm.prank(alice);
        uint256 dustOut = yn.withdrawDustAsSUSDfr();
        assertEq(dustOut, 12e24, "trapped dust sUSDfr returned directly to Alice");
        assertEq(susdfr.balanceOf(alice) - aliceSusdfrBefore, 12e24);

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertGt(paid, 70e6, "early claimShortfall unlocked immediately upon dust exit");

        // Part B: Under 20% senior impairment with $100 queue min, minDepositUsdc() scales conservatively
        // AND deposit() now strictly blocks entry under active senior impairment (CRV-YN4-01)!
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));
        realQueue.setMinRedemptionValue(100e18);
        realSusdfr.seedInitial(makeAddr("seed"), 10_000_000e18, 10_000_000e24);

        YieldNetworkVault ynImp = new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(ynImp), true);
        compliance.setProtocolExempt(address(ynImp), true);

        // Launch cleanly while unimpaired
        usdc.mint(bob, 1_000e6);
        vm.startPrank(bob);
        usdc.approve(address(ynImp), 1_000e6);
        ynImp.deposit(1_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Declare 20% senior impairment -> minDepositUsdc scales conservatively AND new YN deposit reverts!
        realSusdfr.setState(10_001_000e18, 2_000_000e18, 0);
        uint256 minDep = ynImp.minDepositUsdc();
        assertGe(minDep, 126e6, "minDepositUsdc scaled conservatively for ~20% impairment");

        address carol = makeAddr("carol");
        usdc.mint(carol, minDep);
        vm.startPrank(carol);
        usdc.approve(address(ynImp), minDep);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        ynImp.deposit(minDep, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Once impairment clears, minDepositUsdc deposit succeeds and is immediately withdrawable on block 0!
        realSusdfr.setState(10_001_000e18, 0, 0);
        uint256 cleanMinDep = ynImp.minDepositUsdc();
        usdc.mint(carol, cleanMinDep);
        vm.startPrank(carol);
        usdc.approve(address(ynImp), cleanMinDep);
        ynImp.deposit(cleanMinDep, 1, block.timestamp + 1 hours);
        (, uint256 queued) = ynImp.requestWithdrawAll(1);
        vm.stopPrank();
        assertGt(queued, 0, "block-0 withdrawal succeeded with ZERO share trap");
    }

    /// @notice Inverts CRV-YN-07 [MEDIUM] (local): USDfr.paused() reverts deposit, claimWithdrawal,
    ///         and claimWithdrawalAsUSDfr explicitly with YN_UsdfrPaused().
    function testFix_CRV_YN_07_usdfrPausedBlocksDepositAndClaimsExplicitly() public {
        uint256 shares = _deposit(alice, 10_000e6);
        vm.prank(alice);
        uint256 reqId = yn.requestWithdraw(shares);
        vm.warp(block.timestamp + 21 days);
        queue.settleRequest(reqId, shares);

        usdfr.setPaused(true);

        usdc.mint(bob, 1_000e6);
        vm.startPrank(bob);
        usdc.approve(address(yn), 1_000e6);
        vm.expectRevert(YieldNetworkVault.YN_UsdfrPaused.selector);
        yn.deposit(1_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(alice);
        vm.expectRevert(YieldNetworkVault.YN_UsdfrPaused.selector);
        yn.claimWithdrawal(reqId, 1, block.timestamp + 1 hours);

        vm.prank(alice);
        vm.expectRevert(YieldNetworkVault.YN_UsdfrPaused.selector);
        yn.claimWithdrawalAsUSDfr(reqId);
    }

    /// @notice Inverts CRV-YN-08 [MEDIUM]: Legacy yield vesting rejected both in constructor and deposit().
    function testFix_CRV_YN_08_legacyVestingRejectedInConstructorAndDeposit() public {
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));
        realSusdfr.seedInitial(makeAddr("seed"), 10_000_000e18, 10_000_000e24);
        realSusdfr.setState(10_000_000e18, 0, 1_000_000e18); // active unvested yield

        vm.expectRevert(YieldNetworkVault.YN_LegacyVestingActive.selector);
        new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );

        // Even if enabled after construction, deposit() reverts fail-closed!
        susdfr.setVesting(7 days, 0);
        usdc.mint(alice, 10_000e6);
        vm.startPrank(alice);
        usdc.approve(address(yn), 10_000e6);
        vm.expectRevert(YieldNetworkVault.YN_LegacyVestingActive.selector);
        yn.deposit(10_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    /// @notice Inverts CRV-YN-10 [MEDIUM]: claimWithdrawal() auto-catches up stale ReserveManager accrual!
    function testFix_CRV_YN_10_claimWithdrawalAutoCatchesUpStaleAccrual() public {
        uint256 shares = _deposit(alice, 10_000e6);
        vm.prank(alice);
        uint256 reqId = yn.requestWithdraw(shares);
        vm.warp(block.timestamp + 21 days);
        queue.settleRequest(reqId, shares);

        // Simulate stale continuous accrual (40 due boundaries <= 128 auto-catchup cap)
        reserves.setAccrualState(true, false, 40);
        assertFalse(yn.isAccrualFresh());

        vm.prank(alice);
        uint256 usdcOut = yn.claimWithdrawal(reqId, 1, block.timestamp + 1 hours);
        assertTrue(yn.isAccrualFresh(), "claimWithdrawal auto-caught up stale accrual");
        assertGt(usdcOut, 9_999e6);
    }

    /// @notice Inverts CRV-YN-12 [LOW]:
    ///         (A) Post-wipeout lossScaleWad == 0 no longer bricks post-Day-90 deposit();
    ///         (B) Pre-launch withdrawExcessSubsidy enforces 7-day cooldown (no launch front-run);
    ///         (C) Sanctioned address blocked from calling fundSubsidy().
    function testFix_CRV_YN_12_postWipeoutDepositUnbrickedPreLaunchCooldownAndSanctionedFundBlocked() public {
        // (C) Sanctioned address CANNOT call fundSubsidy()
        address sanctioned = makeAddr("sanctioned");
        compliance.setBlocked(sanctioned, true);
        usdc.mint(sanctioned, 1_000e6);
        vm.startPrank(sanctioned);
        usdc.approve(address(yn), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_SanctionedAddress.selector, sanctioned));
        yn.fundSubsidy(1_000e6);
        vm.stopPrank();

        // (B) Pre-launch fundSubsidy sets 7-day unlock -> immediate front-run withdraw reverts!
        _fundSubsidy(500_000e6);
        uint64 unlockAt = yn.preLaunchSubsidyUnlockAt();
        assertEq(unlockAt, uint64(block.timestamp) + 7 days);
        assertEq(yn.excessSubsidyUsdc(), 0);
        vm.prank(sylva);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_PreLaunchSubsidyLocked.selector, unlockAt));
        yn.withdrawExcessSubsidy(sylva, 500_000e6);

        // After 7 days with no launch, Sylva CAN still cleanly recover funds
        vm.warp(unlockAt);
        assertEq(yn.excessSubsidyUsdc(), 500_000e6);
        vm.prank(sylva);
        yn.withdrawExcessSubsidy(sylva, 500_000e6);
        assertEq(yn.subsidyBalanceUsdc(), 0);

        // (A) Post-wipeout lossScaleWad == 0 does NOT brick post-Day-90 deposits!
        _deposit(alice, 10_000e6);
        vm.warp(block.timestamp + 10 days);
        susdfr.setExchangeRate(0);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 0);

        vm.warp(yn.programEndsAt() + 1 days);
        susdfr.setExchangeRate(1e18);
        yn.checkpoint();
        assertTrue(yn.programFinalized());

        uint256 bobShares = _deposit(bob, 10_000e6);
        assertGt(bobShares, 0, "post-Day-90 deposit succeeds cleanly after wipeout");
    }

    /// @notice Regression NEW-01 [HIGH]: reservedSubsidyObligationUsdc() stays 100% solvent under negative
    ///         accNetYieldPerShare (deferred perf-fee cure / mgmt fee drift) AND releases exact excess after settleUsers().
    function testFix_NEW01_reservedSubsidySolventUnderNegativeAccNetYieldAndExactPostSettlement() public {
        _fundSubsidy(100_000e6);
        susdfr.setPerformanceFeeBps(1_000); // 10% performance fee
        _deposit(alice, 10_000_000e6);

        // Day 89: gross rate +3.2% with deferred performance fee (real sUSDfr keeps HWM & feeExchangeRate <= 1.00 during past-due)
        vm.warp(yn.launchAt() + 89 days);
        susdfr.setExchangeRate(1.032e18);
        susdfr.setHighWaterMark(1e18);
        susdfr.setFeeExchangeRate(1e18);
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);
        assertEq(yn.totalOwedShortfallUsdc(), 0);

        // Day 90: deferred 10% performance fee crystallizes in 1 block (-0.0032/share = -$32,000 on Alice!)
        vm.warp(yn.programEndsAt());
        susdfr.simulateFeeDrop(1.0288e18);
        susdfr.setHighWaterMark(1.0288e18);
        susdfr.setFeeExchangeRate(1.0288e18);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18, "fee cure does not falsely slash lossScaleWad");

        // BEFORE settleUsers(alice), reservedSubsidyObligationUsdc MUST cover full ~$32,548 owed!
        uint256 reservedBefore = yn.reservedSubsidyObligationUsdc();
        assertGe(reservedBefore, 35_000e6, "reserved obligation covers negative accNetYieldPerShare jump");

        // Sylva withdraws ALL excess; escrow MUST still pay Alice 100% of her true owed shortfall!
        uint256 excess = yn.excessSubsidyUsdc();
        if (excess > 0) {
            vm.prank(sylva);
            yn.withdrawExcessSubsidy(sylva, excess);
        }

        yn.settleUsers(accts);
        uint256 aliceOwed = yn.totalOwedShortfallUsdc();
        assertGe(yn.subsidyBalanceUsdc(), aliceOwed, "escrow remains 100% solvent for Alice");

        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertEq(paid, aliceOwed, "Alice receives 100% of owed shortfall without insolvency");
        assertEq(yn.unsettledUserCount(), 0);
        // Once settled and claimed, reserved drops to exact 0 so Sylva recovers remaining buffer!
        assertEq(yn.reservedSubsidyObligationUsdc(), 0, "exact 0 reserved after all users settled & claimed");
    }

    /// @notice Regression NEW-02 [HIGH]:
    ///         (A) Partial withdrawal during temporary senior impairment does NOT create phantom Sylva shortfall;
    ///         (B) Full withdrawal / Day-90 finalization during temporary senior impairment CANNOT evade Treasury surplus!
    function testFix_NEW02_noUnskimmedSurplusShortfallDrainAndNoImpairmentSurplusEvasion() public {
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));
        realSusdfr.seedInitial(makeAddr("seed"), 9_000_000e18, 9_000_000e24);

        YieldNetworkVault ynReal = new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(ynReal), true);
        compliance.setProtocolExempt(address(ynReal), true);

        usdc.mint(sylva, 100_000e6);
        vm.startPrank(sylva);
        usdc.approve(address(ynReal), 100_000e6);
        ynReal.fundSubsidy(100_000e6);
        vm.stopPrank();

        // Day 0: Alice deposits $1M at 1.00 (total pool = $10M)
        usdc.mint(alice, 1_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(ynReal), 1_000_000e6);
        ynReal.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Days 0-30: 30% realized APY (+$24,657.53 on Alice vs $11,506.85 fixed -> $13,150.68 surplus)
        vm.warp(ynReal.launchAt() + 30 days);
        uint256 day30Assets = 10_000_000e18 + Math.mulDiv(10_000_000e18, 30 days * 3_000, 10_000 * 365 days);
        realSusdfr.setState(day30Assets, 0, 0);
        ynReal.checkpoint();

        // Day 31: Temporary 10% senior impairment mark pushes conservativeRate < 1.00 while realizedRate = 1.024657!
        vm.warp(ynReal.launchAt() + 31 days);
        realSusdfr.setState(day30Assets, 1_000_000e18, 0);

        // Alice calls partial requestWithdraw(500_000e24) during temporary impairment -> Treasury STILL skims pro-rata surplus!
        vm.prank(alice);
        ynReal.requestWithdraw(500_000e24);
        uint256 skimmedShares = ynReal.claimableSurplusShares();
        assertGt(skimmedShares, 6_000e24, "Treasury skims genuine pro-rata surplus even during temporary impairment");
        uint256 skimmedUsdfr18 = Math.mulDiv(skimmedShares, day30Assets / 10_000_000, 1e24);

        // Impairment cures on Day 32; Days 31-90 earn 0%
        vm.warp(ynReal.launchAt() + 32 days);
        realSusdfr.setState(day30Assets, 0, 0);
        vm.warp(ynReal.programEndsAt());
        ynReal.checkpoint();

        address[] memory accts = new address[](1);
        accts[0] = alice;
        ynReal.settleUsers(accts);

        // Exact conservation: Alice's net retained sUSDfr yield ($24,657.53 - skimmed $6,660.84) + Sylva shortfall ($3,651.86)
        // MUST equal Alice's exact cumulative fixed target ($21,648.55), with ZERO phantom unskimmed shortfall!
        vm.prank(alice);
        uint256 shortfallPaid = ynReal.claimShortfall();
        (, , , , , uint256 cumReq18, int256 cumActSigned18, , uint256 settledSurplus18, , , ) = ynReal.users(alice);
        assertApproxEqAbs(settledSurplus18, skimmedUsdfr18, 1e14, "settledSurplus18 matches exact skimmed shares value");
        uint256 aliceNetReturn18 = uint256(cumActSigned18) - settledSurplus18 + shortfallPaid * 1e12;
        assertApproxEqAbs(aliceNetReturn18, cumReq18, 2e12, "exact fixed-rate conservation (ZERO phantom drain)");
    }

    /// @notice Regression NEW-03 / CRV-YN4-01 [HIGH]: Launching YN vault during active senior impairment
    ///         reverts fail-closed (`YN_SeniorImpairmentActive`), and curing a post-launch impairment
    ///         (even after external sUSDfr deposits) injects ZERO phantom yield.
    function testFix_NEW03_launchUnderSeniorImpairmentBlockedAndCureInjectsZeroPhantomYield() public {
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));
        realSusdfr.seedInitial(makeAddr("seed"), 10_000_000e18, 10_000_000e24);
        // Active 20% senior impairment BEFORE YN launch (realized = 1.00, conservative = 0.80)
        realSusdfr.setState(10_000_000e18, 2_000_000e18, 0);

        YieldNetworkVault ynImp = new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(ynImp), true);
        compliance.setProtocolExempt(address(ynImp), true);

        usdc.mint(sylva, 100_000e6);
        vm.startPrank(sylva);
        usdc.approve(address(ynImp), 100_000e6);
        ynImp.fundSubsidy(100_000e6);
        vm.stopPrank();

        // First deposit while impaired MUST revert fail-closed!
        usdc.mint(alice, 1_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(ynImp), 1_000_000e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        ynImp.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Once unimpaired, launch succeeds; then declare + cure impairment -> 0 phantom yield!
        realSusdfr.setState(10_000_000e18, 0, 0);
        vm.prank(alice);
        ynImp.deposit(1_000_000e6, 1, block.timestamp + 1 hours);

        vm.warp(ynImp.launchAt() + 1 days);
        realSusdfr.setState(11_000_000e18, 2_000_000e18, 0);
        ynImp.checkpoint();
        realSusdfr.setState(11_000_000e18, 0, 0);
        ynImp.checkpoint();
        assertEq(ynImp.accNetYieldPerShare(), 0, "curing senior impairment injects EXACT 0 phantom yield");

        // Through Day 90 with 0% real yield -> Alice receives full $32,054.79 shortfall & Treasury takes 0!
        vm.warp(ynImp.programEndsAt());
        ynImp.checkpoint();
        address[] memory accts = new address[](1);
        accts[0] = alice;
        ynImp.settleUsers(accts);

        assertEq(ynImp.claimableSurplusShares(), 0, "Treasury takes 0 shares");
        vm.prank(alice);
        uint256 paid = ynImp.claimShortfall();
        assertApproxEqAbs(paid, 32_054_794_520, 10_000, "Alice receives full 90-day shortfall");
    }

    /// @notice Regression NEW-05 (CRV-YN-06) [MEDIUM]: Under 100% senior impairment (previewRedeem == 0),
    ///         a $1M depositor CANNOT call withdrawDustAsSUSDfr() to bypass the 21-day RedemptionQueue!
    function testFix_NEW05_withdrawDustCannotBypassQueueUnder100PctSeniorImpairment() public {
        RealisticSusdfr24 realSusdfr = new RealisticSusdfr24(usdfr);
        realSusdfr.setAccrualReserve(address(reserves));
        RealisticRedemptionQueue realQueue = new RealisticRedemptionQueue(realSusdfr, usdfr);
        realSusdfr.setRedemptionQueue(address(realQueue));
        realQueue.setMinRedemptionValue(100e18);
        realSusdfr.seedInitial(makeAddr("seed"), 9_000_000e18, 9_000_000e24);

        YieldNetworkVault ynImp = new YieldNetworkVault(
            admin, guardian, compOfficer, sylva, treasury,
            address(usdc), address(usdfr), address(realSusdfr),
            address(controller), address(realQueue), address(compliance),
            50_000_000 * 1e6
        );
        compliance.setAllowed(address(ynImp), true);
        compliance.setProtocolExempt(address(ynImp), true);

        usdc.mint(alice, 1_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(ynImp), 1_000_000e6);
        ynImp.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // 100% senior impairment -> previewRedeem(1_000_000e24) == 0, while convertToAssets == $1,000,000!
        realSusdfr.setState(10_000_000e18, 10_000_000e18, 0);
        assertEq(realSusdfr.previewRedeem(1_000_000e24), 0);

        // withdrawDustAsSUSDfr() MUST REVERT because canonical RedemptionQueue accepts on convertToAssets!
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(YieldNetworkVault.YN_PositionAboveQueueMinimum.selector, 1_000_000e18, 100e18)
        );
        ynImp.withdrawDustAsSUSDfr();
    }

    /// @notice Regression NEW-06 (CRV-YN-12) [MEDIUM]: External 1-wei permissionless fundSubsidy() CANNOT
    ///         reset preLaunchSubsidyUnlockAt or permanently lock Sylva's pre-launch escrow!
    function testFix_NEW06_permissionless1WeiFundSubsidyCannotLockPreLaunchEscrow() public {
        _fundSubsidy(250_000e6);
        uint64 originalUnlock = yn.preLaunchSubsidyUnlockAt();
        assertEq(originalUnlock, uint64(block.timestamp) + 7 days);

        // Day 6: External griefer calling pre-launch fundSubsidy(1 wei) REVERTS strictly (SYLVA_ROLE only!)
        vm.warp(block.timestamp + 6 days);
        address griefer = makeAddr("griefer");
        usdc.mint(griefer, 1);
        vm.startPrank(griefer);
        usdc.approve(address(yn), 1);
        vm.expectRevert();
        yn.fundSubsidy(1);
        vm.stopPrank();
        assertEq(yn.preLaunchSubsidyUnlockAt(), originalUnlock, "external donor cannot extend Sylva's unlock");

        // Day 7: Sylva cleanly withdraws 100% of pre-launch escrow!
        vm.warp(originalUnlock);
        vm.prank(sylva);
        yn.withdrawExcessSubsidy(sylva, 250_000e6);
        assertEq(yn.subsidyBalanceUsdc(), 0);
    }

    /// @notice Regression CRV-YN-09 [MEDIUM]: Timelock governance batch executing yn.checkpoint() atomically
    ///         before sUSDfr.setManagementFee(0) latches 200 bps into maxFeeBpsSinceRef -> ZERO false
    ///         lossScaleWad slash AND ZERO phantom yield double-counting upon rate recovery!
    function testFix_CRV_YN_09_timelockBatchedCheckpointBeforeMgmtFeeCutZeroFalseLossAndZeroDoubleCount() public {
        _fundSubsidy(500_000e6);
        _deposit(alice, 10_000_000e6);

        // Atomic Timelock Batch 1: raise managementFeeBps 0 -> 200 AND call yn.checkpoint() atomically to latch 200 bps!
        susdfr.setManagementFeeBps(200);
        yn.checkpoint();

        // 30 days accrue at 200 bps; Timelock Batch 2 cuts managementFeeBps 200 -> 0 (crystallizing 30d fee) + yn.checkpoint()
        vm.warp(yn.launchAt() + 30 days);
        uint256 feeDrop = Math.mulDiv(1e18, 200 * 30 days, 10_000 * 365 days);
        susdfr.setManagementFeeBps(0);
        susdfr.simulateFeeDrop(1e18 - feeDrop);

        // Checkpoint sees effMgmtFee = max(0, 200) = 200 over dtRef = 30d -> classified as fee drift (NOT Layer-3 loss!)
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18, "ZERO false Layer-3 loss slash");
        assertEq(yn.accNetYieldPerShare(), -int256(feeDrop), "signed index decremented by exact feeDrop");

        // Rate subsequently recovers back to 1.00 -> net accNetYieldPerShare == 0 (ZERO double-counting!)
        susdfr.setExchangeRate(1e18);
        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield double-counting on recovery");
    }
}

/// @notice Canonical fee-parity sUSDfr mock matching Corrovera Fix-Check #1 adversarial harness:
///         reproduces gross `feeExchangeRate()`, fee-adjusted `currentExchangeRate()`, `accrueFees()`,
///         `setPerformanceFee()`, deposit downward HWM blending, and conservative-NAV `assetCarry`.
contract CanonicalFeeParitySusdfr24 is ERC20 {
    MockUSDfr18 public immutable assetToken;
    address public redemptionQueue;
    address public accrualReserve;
    address public impairmentSource;
    uint256 public totalAssetsVal;
    uint256 public pendingSeniorImp;
    uint256 public perfFeeImp;
    uint64 public yieldVestingPeriod;
    uint16 public managementFeeBps;
    uint16 public performanceFeeBps;
    uint256 public highWaterMark = 1e18;
    uint256 public feeDilutionIndexRay = 1e27;
    uint256 public exitForfeitureIndexRay = 1e27;
    address public feeRecipientAddr = address(0xFEE);
    uint256 public constant WAD = 1e18;
    uint256 public constant RAY = 1e27;
    uint256 public constant SHARE_UNIT = 1e24;
    uint256 public constant BPS = 10_000;

    constructor(MockUSDfr18 asset_) ERC20("Staked USDfr", "sUSDfr") {
        assetToken = asset_;
    }

    function decimals() public pure override returns (uint8) { return 24; }
    function asset() external view returns (address) { return address(assetToken); }
    function feeRecipient() external view returns (address) { return feeRecipientAddr; }
    function setFeeRecipient(address r) external { feeRecipientAddr = r; }
    function unvestedYield() external pure returns (uint256) { return 0; }
    function setImpairmentSource(address src) external { impairmentSource = src; }
    function setRedemptionQueue(address q) external { redemptionQueue = q; }
    function setAccrualReserve(address r) external { accrualReserve = r; }
    function setFees(uint16 mgmt, uint16 perf) external { managementFeeBps = mgmt; performanceFeeBps = perf; }
    function setManagementFee(uint16 newMgmtBps) external {
        accrueFees();
        managementFeeBps = newMgmtBps;
    }
    function setImpairments(uint256 seniorImp, uint256 perfImp) external {
        pendingSeniorImp = seniorImp;
        perfFeeImp = perfImp;
    }
    function seed(address to, uint256 assets, uint256 shares) external {
        totalAssetsVal += assets;
        _mint(to, shares);
    }
    function setTotalAssets(uint256 a) external { totalAssetsVal = a; }

    function accountingIndices() external view returns (uint256 feeIdx, uint256 exitIdx) {
        feeIdx = feeDilutionIndexRay;
        exitIdx = exitForfeitureIndexRay;
        uint256 pending = _pendingPerfShares();
        uint256 sup = totalSupply();
        if (pending > 0 && sup > 0) {
            uint256 projected = Math.mulDiv(feeIdx, sup, sup + pending, Math.Rounding.Floor);
            feeIdx = projected == 0 ? 1 : projected;
        }
    }

    function accrueFeesWithMgmt(uint256 dt) external returns (uint256 mgmtShares, uint256 perfShares) {
        uint256 sup = totalSupply();
        if (sup == 0) return (0, 0);
        uint256 redAssets = _redemptionTotalAssets();
        uint256 mgmtAssets = Math.mulDiv(redAssets, uint256(managementFeeBps) * dt, BPS * 365 days);
        uint256 perfAssetsBase = _perfFeeTotalAssets();
        uint256 hwmAssets = Math.mulDiv(sup, highWaterMark, SHARE_UNIT);
        uint256 profit = perfAssetsBase > hwmAssets ? perfAssetsBase - hwmAssets : 0;
        uint256 perfAssets = Math.mulDiv(profit, performanceFeeBps, BPS);
        uint256 totalFeeAssets = mgmtAssets + perfAssets;
        if (totalFeeAssets > 0 && redAssets > totalFeeAssets) {
            uint256 totalFeeShares = Math.mulDiv(totalFeeAssets, sup, redAssets - totalFeeAssets);
            mgmtShares = Math.mulDiv(totalFeeShares, mgmtAssets, totalFeeAssets);
            perfShares = totalFeeShares - mgmtShares;
            if (totalFeeShares > 0) {
                uint256 nextIdx = Math.mulDiv(feeDilutionIndexRay, sup, sup + totalFeeShares, Math.Rounding.Floor);
                feeDilutionIndexRay = nextIdx == 0 ? 1 : nextIdx;
                _mint(feeRecipientAddr, totalFeeShares);
            }
            if (profit > 0) {
                uint256 postHwm = Math.mulDiv(perfAssetsBase, SHARE_UNIT, totalSupply());
                if (postHwm > highWaterMark) highWaterMark = postHwm;
            }
        } else if (profit > 0) {
            uint256 postHwm = Math.mulDiv(perfAssetsBase, SHARE_UNIT, totalSupply());
            if (postHwm > highWaterMark) highWaterMark = postHwm;
        }
    }

    function _perfFeeTotalAssets() internal view returns (uint256) {
        uint256 imp = pendingSeniorImp > perfFeeImp ? pendingSeniorImp : perfFeeImp;
        return totalAssetsVal > imp ? totalAssetsVal - imp : 0;
    }

    function _redemptionTotalAssets() internal view returns (uint256) {
        return totalAssetsVal > pendingSeniorImp ? totalAssetsVal - pendingSeniorImp : 0;
    }

    function feeExchangeRate() public view returns (uint256) {
        uint256 sup = totalSupply();
        if (sup == 0) return WAD;
        return Math.mulDiv(_perfFeeTotalAssets(), SHARE_UNIT, sup);
    }

    function _pendingPerfShares() internal view returns (uint256) {
        uint256 sup = totalSupply();
        if (sup == 0 || performanceFeeBps == 0) return 0;
        uint256 perfAssetsBase = _perfFeeTotalAssets();
        uint256 hwmAssets = Math.mulDiv(sup, highWaterMark, SHARE_UNIT);
        if (perfAssetsBase <= hwmAssets) return 0;
        uint256 profit = perfAssetsBase - hwmAssets;
        uint256 feeAssets = Math.mulDiv(profit, performanceFeeBps, BPS);
        uint256 redAssets = _redemptionTotalAssets();
        if (redAssets <= feeAssets) return 0;
        return Math.mulDiv(feeAssets, sup, redAssets - feeAssets);
    }

    function _feeAdjustedSupply() internal view returns (uint256) {
        return totalSupply() + _pendingPerfShares();
    }

    function totalAssets() public view returns (uint256) {
        return totalAssetsVal;
    }

    function currentExchangeRate() public view returns (uint256) {
        uint256 adj = _feeAdjustedSupply();
        if (adj == 0) return WAD;
        return Math.mulDiv(totalAssetsVal, SHARE_UNIT, adj);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        uint256 adj = _feeAdjustedSupply();
        if (adj == 0) return shares / 1e6;
        return Math.mulDiv(shares, totalAssetsVal, adj);
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        uint256 adj = _feeAdjustedSupply();
        if (adj == 0) return 0;
        return Math.mulDiv(shares, _redemptionTotalAssets(), adj);
    }

    function accrueFees() public returns (uint256, uint256) {
        uint256 sup = totalSupply();
        if (sup == 0) return (0, 0);
        uint256 perfAssetsBase = _perfFeeTotalAssets();
        uint256 hwmAssets = Math.mulDiv(sup, highWaterMark, SHARE_UNIT);
        uint256 profit = perfAssetsBase > hwmAssets ? perfAssetsBase - hwmAssets : 0;
        uint256 feeShares = _pendingPerfShares();
        if (feeShares > 0) {
            uint256 nextIdx = Math.mulDiv(feeDilutionIndexRay, sup, sup + feeShares, Math.Rounding.Floor);
            feeDilutionIndexRay = nextIdx == 0 ? 1 : nextIdx;
            _mint(feeRecipientAddr, feeShares);
        }
        if (profit > 0) {
            // Canonical sUSDfr.sol:1033 ratchets HWM on profit even when performanceFeeBps == 0
            uint256 postHwm = Math.mulDiv(perfAssetsBase, SHARE_UNIT, totalSupply());
            if (postHwm > highWaterMark) highWaterMark = postHwm;
        }
        return (0, feeShares);
    }

    function setPerformanceFee(uint16 newFeeBps) external {
        accrueFees();
        performanceFeeBps = newFeeBps;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        accrueFees();
        assetToken.transferFrom(msg.sender, address(this), assets);
        uint256 sup = totalSupply();
        shares = sup == 0 ? assets * 1e6 : Math.mulDiv(assets, sup, totalAssetsVal);
        uint256 newHwmAssets = Math.mulDiv(sup, highWaterMark, SHARE_UNIT) + assets;
        totalAssetsVal += assets;
        _mint(receiver, shares);
        highWaterMark = Math.mulDiv(newHwmAssets, SHARE_UNIT, totalSupply());
    }

    function queueRedeemExit(address holder, uint256 shares) external {
        accrueFees();
        uint256 supBefore = totalSupply();
        uint256 assetsBefore = totalAssetsVal;
        uint256 assetsOut = Math.mulDiv(shares, _redemptionTotalAssets(), supBefore);
        uint256 hwmBefore = Math.mulDiv(supBefore, highWaterMark, SHARE_UNIT);
        _burn(holder, shares);
        totalAssetsVal -= assetsOut;
        if (redemptionQueue != address(0)) CanonicalFeeParityQueue(redemptionQueue).recordPricingSession();
        uint256 supAfter = totalSupply();
        if (supAfter > 0 && assetsBefore > 0 && totalAssetsVal <= assetsBefore) {
            uint256 assetRatioRay = Math.mulDiv(RAY, totalAssetsVal, assetsBefore, Math.Rounding.Ceil);
            uint256 rateRatioRay = Math.mulDiv(assetRatioRay, supBefore, supAfter, Math.Rounding.Ceil);
            if (rateRatioRay > RAY) {
                exitForfeitureIndexRay = Math.mulDiv(exitForfeitureIndexRay, rateRatioRay, RAY, Math.Rounding.Ceil);
            }
        }
        if (supAfter > 0) {
            uint256 carry = hwmBefore > assetsOut ? hwmBefore - assetsOut : 0;
            highWaterMark = Math.mulDiv(carry, SHARE_UNIT, supAfter);
        }
    }
}

contract CanonicalFeeParityQueue {
    CanonicalFeeParitySusdfr24 public immutable susdfr;
    MockUSDfr18 public immutable usdfr;
    uint256 public minRedemptionValue = 10e18;
    uint256 public nextId = 1;
    uint256 public pricingSessionCount;

    function recordPricingSession() external {
        ++pricingSessionCount;
    }

    constructor(CanonicalFeeParitySusdfr24 s, MockUSDfr18 f) {
        susdfr = s;
        usdfr = f;
    }

    function modules() external view returns (address, address, address) {
        return (address(susdfr), address(usdfr), susdfr.accrualReserve());
    }

    function requestRedeem(uint256 shares) external returns (uint256 id) {
        susdfr.transferFrom(msg.sender, address(this), shares);
        id = nextId++;
    }
}

/// @title Corrovera Fix-Check #2 Inverted PoC Regression Suite — YieldNetworkVault v4.1 (Local)
/// @notice Inverts every single local Foundry PoC from Corrovera Fix-Check #1
///         (`CRV-YN4-01`, `02`, `03`, `04`, `05`, `06`, `07`, and `09`).
contract CorroveraYnV41RemediationTest is Test {
    address internal admin = makeAddr("v41Admin");
    address internal guardian = makeAddr("v41Guardian");
    address internal compAdmin = makeAddr("v41CompAdmin");
    address internal sylva = makeAddr("v41Sylva");
    address internal treasury = makeAddr("v41Treasury");
    address internal alice = makeAddr("v41Alice");
    address internal bob = makeAddr("v41Bob");
    address internal whale = makeAddr("v41Whale");

    MockUSDC6 internal _usdc;
    MockUSDfr18 internal _usdfr;
    MockComplianceRegistry internal _compliance;
    MockReserveManager internal _reserves;
    MockController internal _controller;

    function _initBase() internal {
        vm.warp(1_800_000_000);
        _usdc = new MockUSDC6();
        _usdfr = new MockUSDfr18();
        _compliance = new MockComplianceRegistry();
        _reserves = new MockReserveManager(address(_usdc));
        _controller = new MockController(_usdc, _usdfr, _compliance, _reserves);
    }

    function _deployRealisticStack(uint256 tvlCap)
        internal
        returns (MockUSDC6 usdc, RealisticSusdfr24 susdfr, RealisticRedemptionQueue queue, YieldNetworkVault yn)
    {
        _initBase();
        usdc = _usdc;
        susdfr = new RealisticSusdfr24(_usdfr);
        susdfr.setAccrualReserve(address(_reserves));
        queue = new RealisticRedemptionQueue(susdfr, _usdfr);
        susdfr.setRedemptionQueue(address(queue));
        yn = new YieldNetworkVault(
            admin, guardian, compAdmin, sylva, treasury,
            address(_usdc), address(_usdfr), address(susdfr),
            address(_controller), address(queue), address(_compliance), tvlCap
        );
        _compliance.setAllowed(address(yn), true);
        _compliance.setProtocolExempt(address(yn), true);
    }

    function _deployFeeParityStack(uint256 tvlCap)
        internal
        returns (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn)
    {
        _initBase();
        usdc = _usdc;
        susdfr = new CanonicalFeeParitySusdfr24(_usdfr);
        susdfr.setAccrualReserve(address(_reserves));
        CanonicalFeeParityQueue queue = new CanonicalFeeParityQueue(susdfr, _usdfr);
        susdfr.setRedemptionQueue(address(queue));
        yn = new YieldNetworkVault(
            admin, guardian, compAdmin, sylva, treasury,
            address(_usdc), address(_usdfr), address(susdfr),
            address(_controller), address(queue), address(_compliance), tvlCap
        );
        _compliance.setAllowed(address(yn), true);
        _compliance.setProtocolExempt(address(yn), true);
    }

    function _fundSylva(MockUSDC6 usdc, YieldNetworkVault yn, uint256 amt) internal {
        usdc.mint(sylva, amt);
        vm.startPrank(sylva);
        usdc.approve(address(yn), amt);
        yn.fundSubsidy(amt);
        vm.stopPrank();
    }

    function _deposit(MockUSDC6 usdc, YieldNetworkVault yn, address user, uint256 amt) internal returns (uint256) {
        usdc.mint(user, amt);
        vm.startPrank(user);
        usdc.approve(address(yn), amt);
        uint256 sh = yn.deposit(amt, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        return sh;
    }

    /// @notice Inverts CRV-YN4-01 [HIGH]:
    ///         (1) YN deposit() during active senior impairment strictly reverts YN_SeniorImpairmentActive();
    ///         (2) External sUSDfr deposit dilution during active senior impairment AND impairment cure inject
    ///             EXACT 0 wei phantom yield into accNetYieldPerShare, preserving 100% of Alice's shortfall!
    function testFix_CRV_YN4_01_seniorImpairmentBlocksYnDepositAndExternalDilutionInjectsZeroPhantomYield() public {
        (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
        _fundSylva(usdc, yn, 1_000_000e6);
        susdfr.seedInitial(whale, 9_000_000e18, 9_000_000e24);

        // Day 0: Alice deposits $1M unimpaired
        _deposit(usdc, yn, alice, 1_000_000e6);

        // Day 10: $2M declared senior impairment (R = 1.00, Rc = 0.80)
        vm.warp(block.timestamp + 10 days);
        susdfr.setState(10_000_000e18, 2_000_000e18, 0);
        yn.checkpoint();

        // (1) Bob attempting YN deposit() during active senior impairment MUST revert fail-closed!
        usdc.mint(bob, 10_000_000e6);
        vm.startPrank(bob);
        usdc.approve(address(yn), 10_000_000e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(10_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // (2) Even an EXTERNAL $10M deposit directly into sUSDfr (diluting I_s/S from 0.20 -> 0.10, raising Rc 0.80 -> 0.90)
        //     in the exact same block (dt == 0, $0 real yield) MUST inject EXACT 0 phantom yield!
        _usdfr.mint(whale, 10_000_000e18);
        vm.startPrank(whale);
        _usdfr.approve(address(susdfr), 10_000_000e18);
        susdfr.deposit(10_000_000e18, whale);
        vm.stopPrank();
        assertEq(susdfr.previewRedeem(1e24), 0.9e18, "external deposit raised conservativeRate 0.80 -> 0.90");

        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield from external same-block I_s/S dilution!");

        // Impairment cures -> STILL exact 0 phantom yield!
        susdfr.setState(20_000_000e18, 0, 0);
        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield on impairment cure!");

        // Day 90 (0% real yield): Alice receives 100% of her $32,054.79 shortfall & Treasury takes 0!
        vm.warp(yn.programEndsAt());
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);
        assertEq(yn.claimableSurplusShares(), 0, "ZERO Treasury confiscation");
        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertApproxEqAbs(paid, 32_054_794_520, 10_000, "Alice keeps 100% of legitimate shortfall");
    }

    /// @notice Inverts CRV-YN4-02 [HIGH]:
    ///         (A) Performing-book 18% APY yield during a $500k senior-impairment workout spanning Day 90 is
    ///             100% captured (NO 31% APY Sylva double-dip, full Treasury surplus at exact live rate);
    ///         (B) Real $300k Layer-3 credit write-down after workout IS detected (`lossEventCount == 1`, `lossScaleWad < 1e18`).
    function testFix_CRV_YN4_02_performingYieldDuringImpairmentCapturedAndLayer3LossDetected() public {
        // Vector A: Workout spans Day 90 with +$443,880 real performing yield (18% APY)
        {
            (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
            _fundSylva(usdc, yn, 1_000_000e6);
            susdfr.seedInitial(whale, 1_000e18, 1_000e24);
            _deposit(usdc, yn, alice, 10_000_000e6); // A = 10.001M, S = 10.001M

            // Day 1 -> Day 90 (with NO Day-1 checkpoint): +$443,880 real yield while $500k impairment remains active!
            vm.warp(yn.programEndsAt());
            susdfr.setState(10_444_880e18, 500_000e18, 0);
            address[] memory accts = new address[](1);
            accts[0] = alice;
            yn.settleUsers(accts);

            // Realized +4.438% yield 100% recognized -> $0 Sylva double-dip & exact ~$123.3k Treasury surplus at 1.04438!
            assertApproxEqAbs(uint256(yn.accNetYieldPerShare()), 0.04438356e18, 1e13, "100% performing yield captured");
            assertEq(yn.totalOwedShortfallUsdc(), 0, "ZERO Sylva double-dip payout!");
            assertEq(yn.finalRateAtProgramEnd(), susdfr.currentExchangeRate(), "surplus priced at live realizedRate (0 lag)");
            uint256 treasUsdfr = Math.mulDiv(yn.claimableSurplusShares(), susdfr.currentExchangeRate(), 1e24);
            assertApproxEqAbs(treasUsdfr, 123_287_671_232_876_712_328_767, 50e18, "exact ~$123.3k Treasury surplus");
        }

        // Vector B: Performing yield (+4%) during $500k impairment followed by $300k real Layer-3 credit write-down!
        {
            (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
            susdfr.seedInitial(whale, 1_000e18, 1_000e24);
            _deposit(usdc, yn, alice, 10_000_000e6);

            vm.warp(block.timestamp + 60 days);
            susdfr.setState(10_401_040e18, 500_000e18, 0); // R = 1.04, Rc = 0.99
            yn.checkpoint();
            assertApproxEqAbs(yn.lastRate(), 1.04e18, 1e12, "lastRate tracks live realizedRate = 1.04");

            vm.warp(block.timestamp + 5 days);
            susdfr.setState(10_101_010e18, 0, 0); // -$300k real Layer-3 credit loss -> R = 1.01
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "real $300k Layer-3 credit loss DETECTED!");
            assertApproxEqRel(yn.lossScaleWad(), Math.mulDiv(1e18, 1.01e18, 1.04e18), 1e12, "exact lossScaleWad = 1.01/1.04");
        }
    }

    /// @notice Inverts CRV-YN4-03 [HIGH]:
    ///         Unbounded highWaterMark assetCarry jump under 95% senior impairment CANNOT inflate maxPerfDrop
    ///         to mask a real $1.2M Layer-3 credit loss as fee drift!
    function testFix_CRV_YN4_03_feeEligibleHwmCapDetectsRealLayer3LossUnderHeavyImpairment() public {
        (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
        susdfr.setFees(0, 2_000); // 20% perf fee cap
        susdfr.seed(whale, 9_000_000e18, 9_000_000e24);
        _deposit(usdc, yn, alice, 1_000_000e6); // A = 10M, S = 10M, H = 1.00

        // Heavy $9.5M senior impairment + whale conservative exit raises highWaterMark via assetCarry -> ~1.11
        // while conservativeRate collapses to ~0.0167 (0 wei perf fee charged!)
        susdfr.setImpairments(9_500_000e18, 9_500_000e18);
        susdfr.queueRedeemExit(whale, 1_000_000e24); // S: 10M -> 9M, HWM jumps via assetCarry
        yn.checkpoint();

        // Real $1.2M Layer-3 credit loss hits totalAssets -> MUST be caught as Layer-3 loss (NOT fee drift)!
        susdfr.setTotalAssets(susdfr.totalAssetsVal() - 1_200_000e18);
        yn.checkpoint();

        assertEq(yn.lossEventCount(), 1, "REAL $1.2M Layer-3 credit loss caught cleanly!");
        // Net surviving NAV after whale's -$50k conservative exit (+$950k forfeited carry) and -$1.2M credit loss:
        // (9.95M - 1.2M) / 9M = 8.75M / 9M = 0.972222... vs uninflated 1.00 anchor!
        assertEq(
            yn.lossScaleWad(),
            Math.mulDiv(8_750_000e18, 1e18, 9_000_000e18),
            "exact lossScaleWad = 8.75M / 9M on real $1.2M credit loss"
        );
    }

    /// @notice Inverts CRV-YN4-04 [HIGH]:
    ///         (A) Exact mainnet defaults (0 bps mgmt, 1000 bps perf): checkpoint() calls accrueFees() first so
    ///             post-fee HWM is recorded accurately and subsequent partial cure NEVER slashes lossScaleWad;
    ///         (B) Timelock setPerformanceFee(0) + batched checkpoint() uses maxPerfFeeBpsSinceRef -> ZERO false slash;
    ///         (C) External sUSDfr.deposit() downward HWM blending is tracked cleanly -> ZERO false slash!
    function testFix_CRV_YN4_04_exactPostFeeHwmMaxPerfFeeLatchAndDepositBlendZeroFalseSlash() public {
        // Vector A: Exact mainnet defaults (0 bps mgmt, 1000 bps perf) + partial perfFeeImpairment cure
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(20_000_000e6);
            susdfr.setFees(0, 1_000);
            susdfr.seed(whale, 9_000_000e18, 9_000_000e24);
            _deposit(usdc, yn, alice, 1_000_000e6);

            susdfr.setImpairments(0, 500_000e18);
            susdfr.setTotalAssets(11_000_000e18);
            yn.checkpoint(); // crystallizes exact post-fee HWM!

            susdfr.accrueFees();
            susdfr.setImpairments(0, 450_000e18);
            susdfr.accrueFees();
            yn.checkpoint();

            assertEq(yn.lossScaleWad(), 1e18, "ZERO false Layer-3 slash on exact mainnet defaults!");
            assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent");
        }

        // Vector B: Timelock setPerformanceFee(0) + batched checkpoint()
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(20_000_000e6);
            susdfr.setFees(0, 1_000);
            susdfr.seed(whale, 9_000_000e18, 9_000_000e24);
            _deposit(usdc, yn, alice, 1_000_000e6);

            susdfr.setImpairments(0, 1_000_000e18);
            susdfr.setTotalAssets(10_300_000e18);
            yn.checkpoint();

            susdfr.setImpairments(0, 0);
            susdfr.setPerformanceFee(0);
            yn.checkpoint();

            assertEq(yn.lossScaleWad(), 1e18, "maxPerfFeeBpsSinceRef prevents false slash on setPerformanceFee(0)!");
            assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent on perf-fee cut");
        }

        // Vector C: External sUSDfr.deposit() blends highWaterMark() downward below prior HWM -> subsequent perf fee clean!
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(20_000_000e6);
            susdfr.setFees(0, 1_000);
            susdfr.seed(whale, 1_000_000e18, 1_000_000e24);
            _deposit(usdc, yn, alice, 1_000_000e6); // A=2M, S=2M, H=1.00

            // Earn +10% (R=1.10, H~1.09) -> then loss drops R to 1.00 (H stays 1.09)
            susdfr.setTotalAssets(2_200_000e18);
            yn.checkpoint();
            susdfr.setTotalAssets(2_000_000e18);
            yn.checkpoint(); // real loss -> lossEventCount == 1

            // External whale deposits $10M at R=1.00 -> blends HWM downward from 1.09 toward ~1.015!
            _usdfr.mint(whale, 10_000_000e18);
            vm.startPrank(whale);
            _usdfr.approve(address(susdfr), 10_000_000e18);
            susdfr.deposit(10_000_000e18, whale);
            vm.stopPrank();
            yn.checkpoint();

            // Pool rises slightly to 1.04 (above blended HWM 1.015, below old 1.09!) -> perf fee crystallizes!
            uint256 lossCountBefore = yn.lossEventCount();
            uint256 lossScaleBefore = yn.lossScaleWad();
            susdfr.setImpairments(0, 500_000e18);
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), 1.04e18, 1e24));
            yn.checkpoint();
            susdfr.setImpairments(0, 0);
            susdfr.accrueFees();
            yn.checkpoint();

            assertEq(yn.lossEventCount(), lossCountBefore, "downward deposit-blended HWM tracked cleanly (0 false slash!)");
            assertEq(yn.lossScaleWad(), lossScaleBefore, "lossScaleWad untouched by post-blend perf fee");
        }
    }

    /// @notice Inverts CRV-YN4-05 [HIGH]:
    ///         (A) Deferred 20% perf-fee crystallization at endsAt + 1s decrements BOTH accNetYieldPerShare AND
    ///             finalRateAtProgramEnd symmetrically -> Treasury skims exact ~$83.3k (ZERO >$96k over-skim!);
    ///         (B) Pre-expiry +$500k coupon at endsAt - 6s with next-block finalization at endsAt + 6s (within
    ///             2-slot PoS grace) is 100% captured -> $0 Sylva double-dip & full ~$179.5k Treasury surplus!
    function testFix_CRV_YN4_05_day90CrossingSyncsFeeDropAndCloses1BlockCliff() public {
        // Vector A: Deferred 20% perf fee crystallizing at endsAt + 1s
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(20_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(usdc, yn, 1_000_000e6);
            susdfr.seed(whale, 1_000e18, 1_000e24);
            _deposit(usdc, yn, alice, 10_000_000e6);

            susdfr.setImpairments(0, 1_000_000e18);
            vm.warp(block.timestamp + 89 days);
            susdfr.setTotalAssets(10_501_050e18); // R = 1.05 gross
            yn.checkpoint();

            vm.warp(uint256(yn.programEndsAt()) + 1);
            susdfr.setImpairments(0, 0);
            susdfr.accrueFees();
            uint256 netRateAfterCure = susdfr.currentExchangeRate();
            yn.checkpoint();

            address[] memory accts = new address[](1);
            accts[0] = alice;
            yn.settleUsers(accts);

            // Exact post-20%-perf-fee rate = 1.05 - 0.20*0.05 = 1.040000 -> Alice true net profit = $400,000.00!
            // 90-day floor = $320,547.945205 -> EXACT true Treasury surplus = $79,452.054794 (ZERO >$96k over-skim!)
            uint256 treasurySkimmedUsdfr = Math.mulDiv(yn.claimableSurplusShares(), netRateAfterCure, 1e24);
            assertApproxEqAbs(
                treasurySkimmedUsdfr,
                79_452_054_794_520_547_945_205,
                1e14,
                "EXACT $79,452.05 true surplus (ZERO >$96k over-skim!)"
            );
            assertEq(yn.accNetYieldPerShare(), int256(netRateAfterCure - 1e18), "accNetYieldPerShare synchronized with finalRateAtProgramEnd");
        }

        // Vector B: Bullet coupon (+$500k) at endsAt - 6s finalized 1 block later at endsAt + 6s
        {
            (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(20_000_000e6);
            _fundSylva(usdc, yn, 1_000_000e6);
            susdfr.seedInitial(whale, 1_000e18, 1_000e24);
            _deposit(usdc, yn, alice, 10_000_000e6);

            vm.warp(uint256(yn.programEndsAt()) - 6);
            susdfr.setState(susdfr.totalAssetsVal() + 500_000e18, 0, 0);
            vm.warp(uint256(yn.programEndsAt()) + 6);
            yn.checkpoint();

            address[] memory accts = new address[](1);
            accts[0] = alice;
            yn.settleUsers(accts);

            assertGt(yn.accNetYieldPerShare(), 0.0499e18, "pre-expiry +$500k coupon 100% attributed across 1-block boundary!");
            (, , uint256 claimableNow, , ) = yn.previewUserShortfall(alice);
            assertEq(claimableNow, 0, "ZERO Sylva double-dip on 1-block boundary");
            uint256 treasUsdfr = Math.mulDiv(yn.claimableSurplusShares(), susdfr.currentExchangeRate(), 1e24);
            assertApproxEqAbs(treasUsdfr, 179_400e18, 200e18, "Treasury captures exact ~$179.4k surplus");
        }
    }

    /// @notice Inverts CRV-YN4-06 [MEDIUM]:
    ///         Forgiven basis-capped surplus overhang is clamped at 100% full exit so a subsequent independent
    ///         re-deposit suffers ZERO confiscation and receives 100% of its legitimate below-floor shortfall!
    function testFix_CRV_YN4_06_fullExitClampsBasisCappedOverhangForCleanRedeposit() public {
        (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(20_000_000e6);
        _fundSylva(usdc, yn, 500_000e6);
        susdfr.seedInitial(whale, 1_000e18, 1_000e24);

        // Episode 1: $1M @ 1.00 -> -50% loss (0.50) -> recover to 0.90 (still below $1M basis) -> 100% exit
        _deposit(usdc, yn, alice, 1_000_000e6);
        vm.warp(block.timestamp + 10 days);
        susdfr.setState(500_500e18, 0, 0);
        yn.checkpoint();

        vm.warp(block.timestamp + 10 days);
        susdfr.setState(900_900e18, 0, 0);
        vm.prank(alice);
        yn.requestWithdrawAll(1);

        // Overhang MUST be clamped so cumActSigned18 == cumReq18 (0 unskimmed ghost overhang!)
        (uint256 activeSh, , , , , uint256 cumReq1, int256 cumAct1, , uint256 settled1, , , ) = yn.users(alice);
        assertEq(activeSh, 0);
        assertEq(settled1, 0);
        assertEq(uint256(cumAct1), cumReq1, "basis-capped overhang cleanly clamped at 100% exit!");

        // Episode 2: Day 21 re-deposit $1M @ 0.90; Days 21-90 earn only 10% APY (< blended ~12.6% floor!)
        vm.warp(block.timestamp + 1 days);
        uint256 ep2Shares = _deposit(usdc, yn, alice, 1_000_000e6);
        vm.warp(yn.programEndsAt());
        uint256 ep2EndRate = 0.9e18 + Math.mulDiv(0.9e18, 69 days * 1_000, 10_000 * 365 days);
        susdfr.setState(Math.mulDiv(susdfr.totalSupply(), ep2EndRate, 1e24), 0, 0);

        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);

        assertEq(yn.claimableSurplusShares(), 0, "ZERO confiscation of Alice's Episode-2 below-floor profit!");
        (uint256 ep2RemShares, , , , , , , , , , , ) = yn.users(alice);
        assertEq(ep2RemShares, ep2Shares, "Alice keeps 100% of her Episode-2 shares");
        vm.prank(alice);
        uint256 ep2Shortfall = yn.claimShortfall();
        assertGt(ep2Shortfall, 4_500e6, "Alice receives full legitimate Episode-2 shortfall (~$4.9k)!");
    }

    /// @notice Inverts CRV-YN4-07 [MEDIUM]:
    ///         Pre-launch fundSubsidy() strictly requires SYLVA_ROLE so an auxiliary EOA can NEVER bypass
    ///         the 7-day pre-launch cooldown!
    function testFix_CRV_YN4_07_preLaunchFundSubsidyRequiresSylvaRolePreventingCooldownBypass() public {
        (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(20_000_000e6);
        susdfr.seedInitial(whale, 1_000e18, 1_000e24);
        address helper = makeAddr("sylvaHelperEoa");
        usdc.mint(helper, 250_000e6);
        vm.startPrank(helper);
        usdc.approve(address(yn), 250_000e6);
        vm.expectRevert();
        yn.fundSubsidy(250_000e6);
        vm.stopPrank();
        assertEq(yn.subsidyBalanceUsdc(), 0);

        // Post-launch top-ups from auxiliary EOAs remain allowed (sanctions-screened)
        _fundSylva(usdc, yn, 250_000e6);
        assertEq(yn.preLaunchSubsidyUnlockAt(), uint64(block.timestamp) + 7 days);
        _deposit(usdc, yn, alice, 10_000e6);
        vm.prank(helper);
        yn.fundSubsidy(50_000e6);
        assertEq(yn.subsidyBalanceUsdc(), 300_000e6);
    }

    /// @notice Inverts CRV-YN4-09 [LOW]:
    ///         (1) Partial withdraw succeeds under 100% senior impairment using convertToAssets();
    ///         (2) minDepositUsdc() fails closed (type(uint256).max) under 100% impairment instead of snapping to $102;
    ///         (3) claimSurplusShares(address(yn), ...) and withdrawExcessSubsidy(address(yn), ...) revert YN_InvalidRecipient;
    ///         (4) Sanctioned SYLVA_ROLE / TREASURY_ROLE caller reverts YN_SanctionedAddress;
    ///         (5) Constructor validates queue.modules() == (susdfr, usdfr, reserves) and bound accrualReserve!
    function testFix_CRV_YN4_09_partialWithdrawImp100MinDepositFailClosedSelfPayoutAndQueueModules() public {
        (MockUSDC6 usdc, RealisticSusdfr24 susdfr, RealisticRedemptionQueue queue, YieldNetworkVault yn) =
            _deployRealisticStack(20_000_000e6);
        _fundSylva(usdc, yn, 200_000e6);
        susdfr.seedInitial(whale, 9_000_000e18, 9_000_000e24);
        _deposit(usdc, yn, alice, 1_000_000e6);

        // (1) & (2): 100% senior impairment -> minDepositUsdc() == type(uint256).max AND partial withdraw succeeds!
        susdfr.setState(10_000_000e18, 10_000_000e18, 0);
        assertEq(yn.minDepositUsdc(), type(uint256).max, "minDepositUsdc fails closed under 100% senior impairment");
        vm.prank(alice);
        uint256 reqId = yn.requestWithdraw(500_000e24);
        assertGt(reqId, 0, "partial withdrawal succeeds under 100% senior impairment via convertToAssets");

        // (3) & (4): Self-payout to address(yn) reverts YN_InvalidRecipient AND sanctioned caller reverts YN_SanctionedAddress
        susdfr.setState(10_000_000e18, 0, 0);
        vm.warp(yn.programEndsAt() + 1 days);
        vm.prank(alice);
        yn.requestWithdrawAll(1);
        yn.checkpoint();

        vm.prank(sylva);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_InvalidRecipient.selector, address(yn)));
        yn.withdrawExcessSubsidy(address(yn), 1_000e6);

        _compliance.setBlocked(sylva, true);
        vm.prank(sylva);
        vm.expectRevert(abi.encodeWithSelector(YieldNetworkVault.YN_SanctionedAddress.selector, sylva));
        yn.withdrawExcessSubsidy(bob, 1_000e6);
        _compliance.setBlocked(sylva, false);

        // (5): Constructor rejects unbound/mismatched accrualReserve (YN_LegacyVestingActive) and mismatched queue.modules()
        MockSusdfr24 badSusdfr = new MockSusdfr24(_usdfr);
        MockRedemptionQueue badQueue = new MockRedemptionQueue(badSusdfr, _usdfr);
        badSusdfr.setRedemptionQueue(address(badQueue));
        // Match queue.modules() reserves so constructor reaches _requireNoLegacyVesting(susdfr, ctrlReserves) directly!
        badQueue.setReservesOverride(address(_reserves));
        vm.expectRevert(YieldNetworkVault.YN_LegacyVestingActive.selector);
        new YieldNetworkVault(
            admin, guardian, compAdmin, sylva, treasury,
            address(_usdc), address(_usdfr), address(badSusdfr),
            address(_controller), address(badQueue), address(_compliance), 10_000_000e6
        );

        // Bind accrualReserve properly, then mismatch queue.modules() reserves -> reverts YN_InvalidProtocolBinding!
        badSusdfr.setAccrualReserve(address(_reserves));
        badQueue.setReservesOverride(address(queue));
        vm.expectRevert(YieldNetworkVault.YN_InvalidProtocolBinding.selector);
        new YieldNetworkVault(
            admin, guardian, compAdmin, sylva, treasury,
            address(_usdc), address(_usdfr), address(badSusdfr),
            address(_controller), address(badQueue), address(_compliance), 10_000_000e6
        );
    }

    /// @notice Inverts Adversarial HIGH-01a & HIGH-01b:
    ///         (a) Conservative-NAV queue exit + same-interval external `sUSDfr.deposit()` refilling `totalSupply`
    ///             injects EXACT 0 phantom yield (tracked via canonical `queue.pricingSessionCount()`);
    ///         (b) Conservative-NAV queue exit + same-interval 50% partial impairment cure injects EXACT 0 phantom yield!
    function testFix_Adversarial_HIGH01_queueExitPlusExternalDepositAndPartialCureZeroPhantomYield() public {
        // (a) Queue exit (500k) + external sUSDfr.deposit (600k @ 1.20 -> +500k shares, S back to 1M!) in SAME interval
        {
            (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
            _fundSylva(usdc, yn, 200_000e6);
            susdfr.seedInitial(whale, 500_000e18, 500_000e24);
            _deposit(usdc, yn, alice, 500_000e6); // A0 = 1M, S0 = 1M, R0 = 1.00

            susdfr.setState(1_000_000e18, 200_000e18, 0); // Is = 200k -> C0 = 0.80
            yn.checkpoint();

            // Whale exits 500k shares at C0 = 0.80 -> A1 = 600k, S1 = 500k, R1 = 1.20, pricingSessionCount++
            susdfr.settleQueueSharesAtConservativeNav(whale, 500_000e24);
            // Before YN checkpoints, Sylva/external deposits $600k @ R1 = 1.20 -> +500k shares -> S2 = 1M == S0!
            _usdfr.mint(bob, 600_000e18);
            vm.startPrank(bob);
            _usdfr.approve(address(susdfr), 600_000e18);
            susdfr.deposit(600_000e18, bob);
            vm.stopPrank();
            assertEq(susdfr.totalSupply(), 1_000_000e24);

            yn.checkpoint();
            assertEq(yn.accNetYieldPerShare(), 0, "EXACT 0 phantom yield despite S refilled by external deposit!");
            assertEq(yn.lastRate(), 1e18, "uninflated loss anchor lastRate stays anchored at 1.00");

            // When the $200k impairment realizes (A -> 1.0M, R -> 1.00) with no post-cure YN entrant: 0 false loss slash!
            susdfr.setState(1_000_000e18, 0, 0);
            yn.checkpoint();
            assertEq(yn.lossScaleWad(), 1e18, "no false lossScaleWad slash when phantom exit jump reverses (NEW-01)");
            assertEq(yn.accNetYieldPerShare(), 0);
        }

        // (b) Queue exit (500k @ C0=0.80 -> R1=1.20) + 50% partial cure (Is: 200k -> 100k, C2=1.00, impNow=0.20)
        {
            (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
            _fundSylva(usdc, yn, 200_000e6);
            susdfr.seedInitial(whale, 500_000e18, 500_000e24);
            _deposit(usdc, yn, alice, 500_000e6);

            susdfr.setState(1_000_000e18, 200_000e18, 0);
            yn.checkpoint();

            susdfr.settleQueueSharesAtConservativeNav(whale, 500_000e24);
            susdfr.setState(600_000e18, 100_000e18, 0); // 50% partial cure -> C2 = 1.00, R2 = 1.20, impNow = 0.20
            yn.checkpoint();
            assertEq(yn.accNetYieldPerShare(), 0, "EXACT 0 phantom yield under queue exit + partial cure!");
            assertEq(yn.lastRate(), 1e18, "uninflated loss anchor lastRate stays at 1.00");
        }
    }

    /// @notice Inverts Adversarial HIGH-02a & HIGH-02b:
    ///         (a) Fee-free upward HWM blending via `YN.deposit()` OR external `sUSDfr.deposit()` under `I_p > 0, I_s == 0`
    ///             CANNOT mask a real -2.08% Layer-3 credit loss (`lossScaleWad` slashes cleanly);
    ///         (b) `setPerformanceFee(0)` + cure (HWM ratchets fee-free with 0 fee shares minted) CANNOT mask a Layer-3 loss!
    function testFix_Adversarial_HIGH02_feeFreeDepositHwmBlendAndSetPerfFeeZeroCannotMaskLayer3Loss() public {
        // (a1) External sUSDfr.deposit($1.2M) blending HWM 1.00 -> 1.10 fee-free + real -$50k Layer-3 burnLoss
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(usdc, yn, 500_000e6);
            susdfr.seed(whale, 900_000e18, 900_000e24);
            _deposit(usdc, yn, alice, 100_000e6); // S0=1M, A0=1M, H0=1.00

            // I_p = 200k, I_s = 0, A -> 1.2M (R = C = 1.20, feeRate = 1.00, HWM = 1.00)
            susdfr.setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            // External deposit $1.2M @ R=1.20 blends HWM fee-free 1.00 -> 1.10, then -$50k burnLoss -> R=1.175
            _usdfr.mint(bob, 1_200_000e18);
            vm.startPrank(bob);
            _usdfr.approve(address(susdfr), 1_200_000e18);
            susdfr.deposit(1_200_000e18, bob);
            vm.stopPrank();
            susdfr.setTotalAssets(2_350_000e18); // -$50k Layer-3 credit loss (R = 1.175, drop = 0.025)

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "real -$50k Layer-3 loss CAUGHT despite external deposit HWM blend!");
            assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 1.175e18, 1.20e18), 5);
        }

        // (a2) YN.deposit($1.2M) under I_p > 0, I_s == 0 refreshes lastSusdfrHwm/lastTotalAssets + -$50k Layer-3 loss
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(usdc, yn, 500_000e6);
            susdfr.seed(whale, 900_000e18, 900_000e24);
            _deposit(usdc, yn, alice, 100_000e6);

            susdfr.setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            _deposit(usdc, yn, bob, 1_200_000e6); // blends HWM -> 1.10 and refreshes $.lastSusdfrHwm
            susdfr.setTotalAssets(2_350_000e18); // -$50k Layer-3 loss
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "real -$50k Layer-3 loss CAUGHT after YN.deposit HWM blend!");
        }

        // (b) setPerformanceFee(0) + I_p cure (HWM ratchets 1.00 -> 1.20 with 0 fee shares) + -$38.4k burnLoss
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(usdc, yn, 500_000e6);
            susdfr.seed(whale, 900_000e18, 900_000e24);
            _deposit(usdc, yn, alice, 100_000e6);

            susdfr.setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            susdfr.setPerformanceFee(0);
            susdfr.setImpairments(0, 0);
            susdfr.accrueFees(); // HWM ratchets to 1.20 with 0 fee shares minted!
            susdfr.setTotalAssets(1_161_600e18); // -$38.4k Layer-3 loss (drop = 0.0384)
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "real Layer-3 loss CAUGHT despite fee-free HWM ratchet at perfFee=0!");
            assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 1.1616e18, 1.20e18), 5);
        }
    }

    /// @notice Inverts Adversarial MEDIUM-01 & Simultaneous 200 bps Mgmt + 2000 bps Perf Fee:
    ///         (1) View calls (`previewUserShortfall`, `reservedSubsidyObligationUsdc`) while 10% perf fee is
    ///             UNACCRUED match post-`checkpoint()` state with ZERO false Layer-3 loss;
    ///         (2) Simultaneous 30-day 200 bps management fee + 2000 bps performance fee produces ZERO false loss!
    function testFix_Adversarial_MEDIUM01_viewObserveSpotExactPostFeeHwmAndSimultaneousMgmtPerfFees() public {
        // (1) Unaccrued 10% performance fee in view calls BEFORE susdfr.accrueFees() runs!
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
            susdfr.setFees(0, 1_000); // production default 10% perf fee
            _fundSylva(usdc, yn, 500_000e6);
            susdfr.seed(whale, 1_000e18, 1_000e24);
            _deposit(usdc, yn, alice, 1_000_000e6);

            susdfr.setImpairments(0, 100_000e18);
            vm.warp(yn.launchAt() + 89 days);
            susdfr.setTotalAssets(1_051_050e18); // R = 1.05 gross, HWM = 1.00
            yn.checkpoint();

            // I_p cures -> 10% perf fee is now UNACCRUED (R_view = 1.045, HWM_stored = 1.00, feeRate = 1.05)
            susdfr.setImpairments(0, 0);
            (, , , uint256 viewSurplusBefore, , uint256 viewShortfallBefore, ) = yn.previewUserFixedTerm(alice);
            uint256 viewReservedBefore = yn.reservedSubsidyObligationUsdc();

            // Now execute state-changing checkpoint() (calls accrueFees() first)
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "state checkpoint: 0 false loss");
            (, , , uint256 viewSurplusAfter, , uint256 viewShortfallAfter, ) = yn.previewUserFixedTerm(alice);

            // View BEFORE accrueFees MUST match post-accrueFees view (ZERO false loss in view!)
            assertApproxEqAbs(viewSurplusBefore, viewSurplusAfter, 1e14, "view surplus matches post-checkpoint exactly");
            assertEq(viewShortfallBefore, viewShortfallAfter, "view shortfall matches post-checkpoint exactly");
            assertGe(viewReservedBefore, yn.reservedSubsidyObligationUsdc() > 5 ? yn.reservedSubsidyObligationUsdc() - 5 : 0);
        }

        // (2) Simultaneous 30d 200 bps management fee + 2000 bps performance fee -> ZERO false Layer-3 loss!
        {
            (MockUSDC6 usdc, CanonicalFeeParitySusdfr24 susdfr, YieldNetworkVault yn) = _deployFeeParityStack(50_000_000e6);
            susdfr.setFees(200, 2_000);
            _fundSylva(usdc, yn, 500_000e6);
            susdfr.seed(whale, 900_000e18, 900_000e24);
            _deposit(usdc, yn, alice, 100_000e6);

            susdfr.setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            vm.warp(block.timestamp + 30 days);
            susdfr.setImpairments(0, 0);
            susdfr.accrueFeesWithMgmt(30 days);
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "simultaneous 200 bps mgmt + 2000 bps perf fee triggers ZERO false loss!");
            assertEq(yn.lossScaleWad(), 1e18);
        }
    }

    /// @notice Inverts Adversarial MEDIUM-02 (CRV-YN4-06 partial-exit continuity):
    ///         Exiting 99% while basis-capped overhang exists retires 99% of that forgiven overhang so
    ///         a fresh subsequent $1M deposit is NOT confiscated on below-floor returns!
    function testFix_Adversarial_MEDIUM02_partialExitRetiresProRataForgivenOverhang() public {
        (MockUSDC6 usdc, RealisticSusdfr24 susdfr, , YieldNetworkVault yn) = _deployRealisticStack(50_000_000e6);
        _fundSylva(usdc, yn, 500_000e6);
        susdfr.seedInitial(whale, 1_000e18, 1_000e24);

        // Day 0: $100k @ 1.00 -> Day 10: +20% (R = 1.20) -> Day 11: -20% Layer-3 loss (R = 0.96, basis-capped overhang ~$15.7k)
        uint256 aliceSh = _deposit(usdc, yn, alice, 100_000e6);
        vm.warp(block.timestamp + 10 days);
        susdfr.setState(Math.mulDiv(susdfr.totalSupply(), 1.20e18, 1e24), 0, 0);
        yn.checkpoint();

        vm.warp(block.timestamp + 1 days);
        susdfr.setState(Math.mulDiv(susdfr.totalSupply(), 0.96e18, 1e24), 0, 0);
        yn.checkpoint();

        // Alice exits 98% partially (leaving ~$2k > queue min + $1 buffer)
        uint256 exitSh = (aliceSh * 98) / 100;
        vm.prank(alice);
        yn.requestWithdraw(exitSh);

        // Alice deposits fresh $1,000,000 @ R = 0.96; through Day 90 vault earns only +2.5% (< 90d floor!)
        _deposit(usdc, yn, alice, 1_000_000e6);
        vm.warp(yn.programEndsAt());
        uint256 endRate = Math.mulDiv(0.96e18, 10_250, 10_000); // +2.5%
        susdfr.setState(Math.mulDiv(susdfr.totalSupply(), endRate, 1e24), 0, 0);

        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);

        // With 98% of forgiven overhang retired at partial exit, Treasury MUST skim 0 shares AND Alice gets her shortfall!
        assertEq(yn.claimableSurplusShares(), 0, "ZERO confiscation of Alice's new $1M deposit after 98% partial exit!");
        vm.prank(alice);
        uint256 paid = yn.claimShortfall();
        assertGt(paid, 2_000e6, "Alice receives her legitimate below-floor shortfall (~$2.8k)!");
    }
}

/// @notice Non-zero mock `IImpairmentSource` exercising `prepareDeposit()`'s live `pendingSeniorImpairment() > 0`
///         check locally (including 1-wei senior impairment where `conservativeRate == realizedRate`, CRV-YN41-07(b)).
contract MockYnImpairmentSource is IImpairmentSource {
    uint256 public seniorImp;
    uint256 public perfImp;

    function set(uint256 seniorImp_, uint256 perfImp_) external {
        seniorImp = seniorImp_;
        perfImp = perfImp_;
    }

    function unresolvedPastDueExposure() external pure returns (uint256) {
        return 0;
    }

    function pendingSeniorImpairment() external view returns (uint256) {
        return seniorImp;
    }

    function performanceFeeImpairment() external view returns (uint256) {
        return perfImp;
    }
}

/// @notice Mirrors Stage-1 mainnet `AssessedImpairmentSource` wrapping `DefaultManager` (`baseSource()`).
contract MockAssessedImpairmentWrapper {
    MockYnImpairmentSource public immutable baseSource;
    bool public assessmentZero;

    constructor(MockYnImpairmentSource base_) {
        baseSource = base_;
    }

    function setAssessmentZero(bool enabled) external {
        assessmentZero = enabled;
    }

    function pendingSeniorImpairment() external view returns (uint256) {
        return assessmentZero ? 0 : baseSource.pendingSeniorImpairment();
    }

    function performanceFeeImpairment() external view returns (uint256) {
        return assessmentZero ? 0 : baseSource.performanceFeeImpairment();
    }
}

/// @notice Mirrors Stage-2 mainnet `ConservativeExitImpairmentSource` exposing `base()` and `assessed()`.
contract MockConservativeExitWrapper {
    MockYnImpairmentSource public immutable base;
    MockAssessedImpairmentWrapper public immutable assessed;

    constructor(MockYnImpairmentSource base_, MockAssessedImpairmentWrapper assessed_) {
        base = base_;
        assessed = assessed_;
    }

    function pendingSeniorImpairment() external view returns (uint256) {
        return base.pendingSeniorImpairment();
    }

    function performanceFeeImpairment() external view returns (uint256) {
        uint256 c = base.pendingSeniorImpairment();
        uint256 f = assessed.performanceFeeImpairment();
        return f < c ? c : f;
    }
}

/// @notice Minimal mock `PointsModule` recording `reconcile(wallet)` calls (`RT-09a` distinct USDfr points module).
contract MockPointsReconcileSpy {
    mapping(address => uint256) public reconcileCalls;

    function reconcile(address wallet) external {
        ++reconcileCalls[wallet];
    }
}

/// @notice `MockUSDfr18` extension exposing a distinct `pointsModule()` for `RT-09a` testing.
contract MockUSDfr18WithPoints is MockUSDfr18 {
    address public pointsModule;

    function setPointsModule(address pm) external {
        pointsModule = pm;
    }
}

/// @title YieldNetworkVault v4.2 Corrovera Fix-Check #2 Full Inversion Suite (CRV-YN41-01..03, 06, 07)
/// @notice Permanently inverts ALL 10 local Foundry PoCs from `corrovera-yield-network-vault-v41-fixcheck2-d27ac098-2026-12-06`,
///         plus adversarial multi-vector regressions ($100M deposit, 10x deposit HWM blend with 0 fee shares, 1-wei live
///         impairmentSource gate).
contract CorroveraYnV42RemediationTest is Test {
    address internal admin = makeAddr("v42Admin");
    address internal guardian = makeAddr("v42Guardian");
    address internal compAdmin = makeAddr("v42CompAdmin");
    address internal sylva = makeAddr("v42Sylva");
    address internal treasury = makeAddr("v42Treasury");
    address internal alice = makeAddr("v42Alice");
    address internal whale = makeAddr("v42Whale");

    MockUSDC6 internal usdc;
    MockUSDfr18 internal usdfr;
    MockComplianceRegistry internal compliance;
    MockReserveManager internal reserves;
    MockController internal controller;
    CanonicalFeeParitySusdfr24 internal susdfr;
    CanonicalFeeParityQueue internal queue;
    MockYnImpairmentSource internal impSource;
    YieldNetworkVault internal yn;

    function _deployStack(uint256 tvlCap) internal {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC6();
        usdfr = new MockUSDfr18();
        compliance = new MockComplianceRegistry();
        reserves = new MockReserveManager(address(usdc));
        controller = new MockController(usdc, usdfr, compliance, reserves);
        susdfr = new CanonicalFeeParitySusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        impSource = new MockYnImpairmentSource();
        susdfr.setImpairmentSource(address(impSource));
        queue = new CanonicalFeeParityQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));
        susdfr.seed(address(0xBEEF), 1e18, 1e24);
        yn = new YieldNetworkVault(
            admin,
            guardian,
            compAdmin,
            sylva,
            treasury,
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            tvlCap
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);
    }

    function _setImpairments(uint256 seniorImp, uint256 perfImp) internal {
        susdfr.setImpairments(seniorImp, perfImp);
        impSource.set(seniorImp, perfImp);
    }

    function _fundSylva(uint256 amountUsdc) internal {
        usdc.mint(sylva, amountUsdc);
        vm.startPrank(sylva);
        usdc.approve(address(yn), amountUsdc);
        yn.fundSubsidy(amountUsdc);
        vm.stopPrank();
    }

    function _depositYn(address user, uint256 amountUsdc) internal returns (uint256 shares) {
        usdc.mint(user, amountUsdc);
        vm.startPrank(user);
        usdc.approve(address(yn), amountUsdc);
        shares = yn.deposit(amountUsdc, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _externalSusdfrDeposit(address user, uint256 amountUsdfr) internal {
        usdfr.mint(user, amountUsdfr);
        vm.startPrank(user);
        usdfr.approve(address(susdfr), amountUsdfr);
        susdfr.deposit(amountUsdfr, user);
        vm.stopPrank();
    }

    /// @notice Inverts CRV-YN41-01 Vector A [HIGH]: $1 AND $100M external deposits after perf-fee cure on exact
    ///         mainnet defaults (0 bps mgmt, 1,000 bps perf) produce ZERO false Layer-3 slash and ZERO double-count!
    function testFix_CRV_YN41_01a_externalDepositAnySizeAfterPerfFeeCureZeroFalseSlashOnMainnetDefaults() public {
        uint256[2] memory depSizes = [uint256(1e18), uint256(100_000_000e18)];
        for (uint256 i = 0; i < depSizes.length; ++i) {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 1_000);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 10_000_000e6);

            _setImpairments(0, 500_000e18);
            susdfr.setTotalAssets(10_500_000e18);
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0);

            _setImpairments(0, 0);
            _externalSusdfrDeposit(whale, depSizes[i]);

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent on external deposit after cure");
            assertEq(yn.lossScaleWad(), 1e18, "lossScaleWad preserved at 1e18");
            assertApproxEqAbs(
                uint256(yn.accNetYieldPerShare()),
                0.045e18,
                5e12,
                "accNetYieldPerShare reflects exact net +0.045 after 10% perf fee"
            );

            // Subsequent recovery back to 1.050 gross produces ZERO double-counting!
            uint256 assetsFor105 = Math.mulDiv(1.05e18, susdfr.totalSupply(), 1e24);
            susdfr.setTotalAssets(assetsFor105);
            yn.checkpoint();
            int256 trueNetGain = int256(susdfr.currentExchangeRate() - 1e18);
            assertApproxEqAbs(yn.accNetYieldPerShare(), trueNetGain, 5e12, "ZERO phantom double-counting");
        }
    }

    /// @notice Inverts CRV-YN41-01 Vector B [HIGH]: Same-interval deferred perf-fee crystallization + new senior
    ///         impairment produces ZERO false Layer-3 slash!
    function testFix_CRV_YN41_01b_sameIntervalNewSeniorImpairmentAndDeferredPerfFeeZeroFalseSlash() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 1_000);
        _fundSylva(1_000_000e6);
        _depositYn(alice, 10_000_000e6);

        _setImpairments(0, 1_000_000e18);
        susdfr.setTotalAssets(11_000_000e18);
        yn.checkpoint();

        _setImpairments(0, 0);
        susdfr.accrueFees();

        // Loan B enters reversible $500k senior impairment before yn.checkpoint()
        _setImpairments(500_000e18, 500_000e18);
        yn.checkpoint();

        assertEq(yn.lossEventCount(), 0, "ZERO false LossEvent when new senior impairment accompanies perf fee");
        assertEq(yn.lossScaleWad(), 1e18, "lossScaleWad preserved at 1e18");
        assertApproxEqAbs(uint256(yn.accNetYieldPerShare()), 0.09e18, 5e12, "exact net +0.09 booked");
    }

    /// @notice Inverts CRV-YN41-01 Vector C [HIGH-subvector]: Mixed legitimate management-fee mint + 1% Layer-3
    ///         burnLoss cleanly separates fee dilution into `accNetYieldPerShare` and slashes `lossScaleWad` by pure ~0.99!
    function testFix_CRV_YN41_01c_mixedLegitimateFeeMintAndCreditLossSeparatesFeeFromPureLayer3Haircut() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(1_000, 0); // 10% mgmt fee -> 36.5d mints ~1% fee shares
        _fundSylva(1_000_000e6);
        _depositYn(alice, 10_000_000e6);

        vm.warp(block.timestamp + 36.5 days);
        susdfr.accrueFeesWithMgmt(36.5 days);
        susdfr.setTotalAssets(9_900_000e18); // pure 1% Layer-3 credit burnLoss
        yn.checkpoint();

        assertEq(yn.lossEventCount(), 1, "genuine 1% credit loss still records 1 LossEvent");
        assertApproxEqAbs(yn.lossScaleWad(), 0.99e18, 2e14, "lossScaleWad reflects pure ~0.99 credit loss");
        assertLt(yn.accNetYieldPerShare(), -0.009e18, "legitimate ~1% mgmt fee booked to signed accNetYieldPerShare");
    }

    /// @notice Inverts CRV-YN41-02 Vector A [HIGH]: Tiny $10 queue exit during senior impairment traps ONLY ~$2e-7
    ///         in carry, crediting ~100% of genuine performing-book yield (+$443,880) -> $0 Sylva double-dip and
    ///         full ~$123.3k Treasury surplus!
    function testFix_CRV_YN41_02a_tinyQueueExitCreditsPerformingBookYieldZeroSylvaDoubleDip() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(1_000_000e6);

        susdfr.seed(whale, 1_000e18, 1_000e24);
        _depositYn(alice, 10_000_000e6);

        vm.warp(block.timestamp + 1 days);
        _setImpairments(2_000_000e18, 2_000_000e18);
        yn.checkpoint();

        vm.warp(yn.programEndsAt());
        susdfr.setTotalAssets(10_444_880e18);
        susdfr.queueRedeemExit(whale, 10e24);

        yn.checkpoint();
        assertGt(yn.accNetYieldPerShare(), 0.044e18, "performing-book yield fully credited despite $10 queue exit");
        assertGt(yn.finalRateAtProgramEnd(), 1.044e18, "finalRateAtProgramEnd tracks genuine performing-book NAV");

        address[] memory batch = new address[](1);
        batch[0] = alice;
        yn.settleUsers(batch);

        (uint256 owedUsdc, , , , ) = yn.previewUserShortfall(alice);
        assertEq(owedUsdc, 0, "ZERO Sylva double-dip on 18% realized APY");
        uint256 treasUsdfr = Math.mulDiv(yn.claimableSurplusShares(), yn.finalRateAtProgramEnd(), 1e24);
        assertApproxEqAbs(treasUsdfr, 123_300e18, 500e18, "Treasury receives full ~$123.3k surplus");
    }

    /// @notice Inverts CRV-YN41-02 Vector B [HIGH]: Real -$300,000 Layer-3 credit burnLoss after tiny queue exit
    ///         triggers LossEvent #1 and slashes `lossScaleWad` accurately (~0.971)!
    function testFix_CRV_YN41_02b_realLayer3CreditLossAfterTinyQueueExitTriggersLossEvent() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(1_000_000e6);

        susdfr.seed(whale, 1_000e18, 1_000e24);
        _depositYn(alice, 10_000_000e6);

        _setImpairments(2_000_000e18, 2_000_000e18);
        yn.checkpoint();

        vm.warp(block.timestamp + 60 days);
        susdfr.setTotalAssets(10_401_000e18);
        susdfr.queueRedeemExit(whale, 10e24);
        yn.checkpoint();
        assertGt(yn.lastRate(), 1.0399e18);

        vm.warp(block.timestamp + 5 days);
        susdfr.setTotalAssets(10_101_000e18);
        _setImpairments(0, 0);
        yn.checkpoint();

        assertEq(yn.lossEventCount(), 1, "real -$300k Layer-3 burnLoss triggers LossEvent #1");
        assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 10_101_000, 10_401_000), 1e14, "exact ~0.9711 lossScale");
    }

    /// @notice Inverts CRV-YN41-02 Vector C [HIGH]: Temporary `AssessedImpairmentSource` zero assessment NEVER
    ///         unwinds conservative-NAV queue-exit carry into permanent phantom yield AND subsequent default
    ///         slashes `lossScaleWad` by exact true 0.80 (not over-slashed 0.6667)!
    function testFix_CRV_YN41_02c_assessedImpairmentZeroOverrideNeverUnwindsCarryIntoPhantomYield() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(1_000_000e6);

        susdfr.seed(whale, 5_000_000e18, 5_000_000e24);
        _depositYn(alice, 5_000_000e6);

        _setImpairments(2_000_000e18, 2_000_000e18);
        MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
        susdfr.setImpairmentSource(address(assessed));
        yn.checkpoint();
        susdfr.queueRedeemExit(whale, 5_000_000e24);
        yn.checkpoint();
        assertEq(yn.lastRate(), 1e18, "uninflated loss anchor stays at 1.00");
        assertEq(yn.accNetYieldPerShare(), 0);

        // Temporary optimistic AssessedImpairmentSource.setAssessment(0) while baseSource (DefaultManager) still holds $2M!
        assessed.setAssessmentZero(true);
        susdfr.setImpairments(0, 0);
        yn.checkpoint();
        assertEq(yn.lastRate(), 1e18, "loss anchor stays uninflated across temporary zero assessment");
        assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield unwound on temporary zero assessment");

        // Loan defaults: burnLoss $2M -> A = $4M, R = 0.80 -> exact true 20% lossScale (0.80, NOT over-slashed 0.6667!)
        susdfr.setTotalAssets(4_000_000e18);
        impSource.set(0, 0);
        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1);
        assertApproxEqAbs(yn.lossScaleWad(), 0.80e18, 1e12, "exact true 0.80 lossScaleWad (not over-slashed 0.6667)");
        assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield -> Alice's Day-90 shortfall intact");
    }

    /// @notice Inverts CRV-YN41-03 Vector A [HIGH]: Tiny $10 queue exit + `setPerformanceFee(0)` + `I_p` cure
    ///         (0 fee shares minted) CANNOT mask a real -$350k Layer-3 burnLoss!
    function testFix_CRV_YN41_03a_tinyQueueExitAndZeroPerfFeeCannotMaskLayer3BurnLoss() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 2_000);
        _fundSylva(2_000_000e6);

        susdfr.seed(whale, 1_000e18, 1_000e24);
        _depositYn(alice, 10_000_000e6);

        _setImpairments(0, 2_000_000e18);
        susdfr.setTotalAssets(12_001_200e18);
        yn.checkpoint();

        susdfr.queueRedeemExit(whale, 10e24);
        susdfr.setPerformanceFee(0);
        susdfr.setTotalAssets(11_651_188e18);
        _setImpairments(0, 0);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "-$350k real Layer-3 burnLoss CAUGHT despite $10 queue exit + perfFee=0");
        assertLt(yn.lossScaleWad(), 0.972e18, "lossScaleWad slashed accurately for -$350k burnLoss");
    }

    /// @notice Inverts CRV-YN41-03 Vector B [HIGH-subvector]: Even with `noQueueExit == true`, external deposit
    ///         under `I_s > 0` blending HWM upward fee-free CANNOT mask a real -$135k Layer-3 burnLoss!
    function testFix_CRV_YN41_03b_noQueueExitExternalDepositUnderSeniorImpairmentCannotMaskLayer3Loss() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 2_000);
        _fundSylva(2_000_000e6);

        _depositYn(alice, 1_000_000e6);
        susdfr.setTotalAssets(2_000_000e18);
        _setImpairments(1_000_000e18, 1_000_000e18);
        yn.checkpoint();

        _externalSusdfrDeposit(whale, 2_000_000e18);
        susdfr.setTotalAssets(3_865_000e18);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "-$135k Layer-3 burnLoss CAUGHT under I_s > 0 + external deposit");
        assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 3_865_000, 4_000_000), 1e13);
    }

    /// @notice Inverts CRV-YN41-03 Vector C [HIGH-subvector]: External deposit `D > loss` under `setPerformanceFee(0)`
    ///         + `I_p` cure (0 fee shares minted) CANNOT mask a real -$350k Layer-3 burnLoss!
    function testFix_CRV_YN41_03c_externalDepositLargerThanLossUnderZeroPerfFeeCannotMaskLayer3Loss() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 2_000);
        _fundSylva(2_000_000e6);

        _depositYn(alice, 10_000_000e6);
        _setImpairments(0, 2_000_000e18);
        susdfr.setTotalAssets(12_000_000e18);
        yn.checkpoint();

        susdfr.setPerformanceFee(0);
        susdfr.setTotalAssets(11_650_000e18);
        _setImpairments(0, 0);
        _externalSusdfrDeposit(whale, 500_000e18);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "-$350k Layer-3 burnLoss CAUGHT despite external deposit D > loss");
        assertLt(yn.lossScaleWad(), 0.972e18);
    }

    /// @notice Adversarial Vector X: Even with ACTIVE `perfFeeBps = 2000` (NOT set to 0) and a 10x external deposit
    ///         blending HWM upward while `I_p > 0` blocks perf fees (0 fee shares minted), a real -$100k Layer-3
    ///         burnLoss is STILL 100% caught by `feeRecipient` minted-share gating!
    function testFix_Adversarial_10xExternalDepositActivePerfFeeZeroFeeSharesCannotMaskLayer3Loss() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 2_000);
        _fundSylva(2_000_000e6);

        _depositYn(alice, 1_000_000e6);
        _setImpairments(0, 200_000e18);
        susdfr.setTotalAssets(1_200_000e18);
        yn.checkpoint();

        _externalSusdfrDeposit(whale, 10_800_000e18); // 10x supply jump blending HWM 1.00 -> 1.18 with 0 fee shares
        susdfr.setTotalAssets(11_900_000e18); // -$100k Layer-3 burnLoss

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "-$100k burnLoss CAUGHT despite 10x deposit + active 20% perfFeeBps");
        assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 11_900_000, 12_000_000), 1e13);
    }

    /// @notice Inverts CRV-YN41-06 [LOW]: Post-Day-90 Layer-3 credit loss 5 days AFTER `programEndsAt()` during
    ///         late finalization (> FINALIZATION_SLOT_GRACE) does NOT overwrite `finalRateAtProgramEnd` or slash `lossScaleWad`!
    function testFix_CRV_YN41_06_postExpiryCreditLossDuringLateFinalizationDoesNotRewriteDay90FinalRate() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(1_000_000e6);

        _depositYn(alice, 1_000_000e6);
        vm.warp(yn.programEndsAt() - 1 days);
        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18);

        vm.warp(yn.programEndsAt() + 5 days);
        susdfr.setTotalAssets(800_000e18);

        yn.checkpoint();
        assertTrue(yn.programFinalized());
        assertEq(yn.finalRateAtProgramEnd(), 1e18, "Day-95 loss does NOT overwrite Day-90 finalRateAtProgramEnd");
        assertEq(yn.lossScaleWad(), 1e18, "Day-95 post-program loss does NOT retroactively slash Day-1..90 lossScaleWad");
    }

    /// @notice Inverts CRV-YN41-07(b) [LOW]: Non-zero `IImpairmentSource.pendingSeniorImpairment()` blocks
    ///         `deposit()` locally with `YN_SeniorImpairmentActive` even at 1 wei where `conservativeRate == realizedRate`!
    function testFix_CRV_YN41_07b_nonZeroMockImpairmentSourceBlocksDepositEvenAtOneWeiSeniorImpairment() public {
        _deployStack(25_000_000e6);
        _depositYn(alice, 1_000_000e6);

        // 1 wei pending senior impairment: conservativeRate rounds equal to realizedRate, yet live
        // IImpairmentSource(impSrc).pendingSeniorImpairment() > 0 MUST still revert YN_SeniorImpairmentActive!
        impSource.set(1, 0);
        assertEq(susdfr.previewRedeem(1e24), susdfr.currentExchangeRate(), "1-wei impairment invisible to rate delta");

        usdc.mint(whale, 5_000e6);
        vm.startPrank(whale);
        usdc.approve(address(yn), 5_000e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(5_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Once senior impairment clears to 0 (even with junior-covered perfImp > 0), deposit succeeds!
        impSource.set(0, 50_000e18);
        _depositYn(whale, 5_000e6);
        assertGt(yn.totalActiveShares(), 1_000_000e24);
    }

    /// @notice Regression RT-01a/1b/1c [HIGH]: Fee-recipient share transfers/redemptions, tiny queue exits
    ///         during cure, and `setFeeRecipient` rotation NEVER cause false Layer-3 `LossEvent` slashes!
    function testFix_RT01_feeRecipientExitQueueAndRotationZeroFalseSlash() public {
        // RT-01a & RT-01c: Fee recipient transfers shares out + governance rotates feeRecipient mid-interval
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 1_000);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 10_000_000e6);

            // Seed fee recipient with existing sUSDfr balance before cure
            _externalSusdfrDeposit(susdfr.feeRecipient(), 500_000e18);
            _setImpairments(0, 500_000e18);
            susdfr.setTotalAssets(11_000_000e18);
            yn.checkpoint();

            // Fee recipient transfers away $400k shares, governance rotates feeRecipient, AND I_p cures -> perf fee mints!
            address oldFeeRec = susdfr.feeRecipient();
            vm.prank(oldFeeRec);
            susdfr.transfer(whale, 400_000e24);
            susdfr.setFeeRecipient(makeAddr("newTreasurySafe"));
            _setImpairments(0, 0);
            susdfr.accrueFees();

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "RT-01a/c: 0 false Layer-3 slash after feeRecipient exit/rotation!");
            assertEq(yn.lossScaleWad(), 1e18);
        }

        // RT-01b: 1% unimpaired queue exit + cure + 1% deposit in the same interval -> 0 false Layer-3 slash!
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 1_000);
            _fundSylva(1_000_000e6);
            susdfr.seed(whale, 1_000_000e18, 1_000_000e24);
            _depositYn(alice, 9_000_000e6);

            _setImpairments(0, 1_000_000e18);
            susdfr.setTotalAssets(11_000_000e18);
            yn.checkpoint();

            susdfr.queueRedeemExit(whale, 100_000e24);
            _setImpairments(0, 0);
            susdfr.accrueFees();
            _externalSusdfrDeposit(whale, 110_000e18);

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "RT-01b: 0 false Layer-3 slash on queueExit + cure + deposit!");
            assertEq(yn.lossScaleWad(), 1e18);
        }
    }

    /// @notice Regression RT-02 [HIGH]: Mid-interval Timelock `setPerformanceFee(1000 -> 500)` after perf-fee
    ///         crystallization produces ZERO false Layer-3 `LossEvent` slash!
    function testFix_RT02_midIntervalPerfFeeReductionZeroFalseSlash() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 1_000);
        _fundSylva(1_000_000e6);
        _depositYn(alice, 10_000_000e6);

        _setImpairments(0, 1_000_000e18);
        susdfr.setTotalAssets(11_000_000e18);
        yn.checkpoint();

        // Cure + Timelock reduces perf fee 1000 -> 500 (accrues at 1000 bps first!) in the same interval
        _setImpairments(0, 0);
        susdfr.setPerformanceFee(500);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 0, "RT-02: 0 false Layer-3 slash when perf fee reduced 1000 -> 500!");
        assertEq(yn.lossScaleWad(), 1e18);
        assertApproxEqAbs(uint256(yn.accNetYieldPerShare()), 0.09e18, 5e12);
    }

    /// @notice Regression RT-03a/3b & World A''' vs World B'' [HIGH]:
    ///         (a) Large external deposit BEFORE cure + tiny perf fee + real -$175k Layer-3 burnLoss is 100% caught
    ///             with exact fee/loss separation;
    ///         (b) Fee recipient staking its own $200k USDfr before -$100k Layer-3 burnLoss CANNOT mask the loss!
    function testFix_RT03_depositBeforeCureAndFeeRecipientStakeCannotMaskBurnLoss() public {
        // RT-03a: $10.8M external deposit BEFORE cure -> tiny $20k perf fee -> -$175k burnLoss
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 1_000);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 1_000_000e6);

            _setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            _externalSusdfrDeposit(whale, 10_800_000e18); // S: 1M -> 10M, A: 1.2M -> 12M
            _setImpairments(0, 0);
            susdfr.accrueFees(); // mints exact ~$20k perf fee (NOT $200k!)
            uint256 postFeeRate = susdfr.currentExchangeRate();
            susdfr.setTotalAssets(susdfr.totalAssetsVal() - 175_000e18); // -$175k real Layer-3 burnLoss!
            uint256 postLossRate = susdfr.currentExchangeRate();

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "RT-03a: -$175k Layer-3 burnLoss 100% caught despite $10.8M deposit!");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                Math.mulDiv(1e18, postLossRate, postFeeRate),
                1e12,
                "RT-03a: exact pure credit lossScaleWad (separate from $20k fee)"
            );
        }

        // RT-03b: TreasurySafe/feeRecipient stakes its own $200k into sUSDfr, then -$100k burnLoss occurs!
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 1_000_000e6);

            _setImpairments(0, 200_000e18);
            susdfr.setTotalAssets(1_200_000e18);
            yn.checkpoint();

            _externalSusdfrDeposit(susdfr.feeRecipient(), 200_000e18); // feeRecipient share balance jumps!
            susdfr.setTotalAssets(1_300_000e18); // -$100k real Layer-3 burnLoss!

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "RT-03b: feeRecipient self-stake CANNOT mask -$100k Layer-3 burnLoss!");
            assertApproxEqAbs(yn.lossScaleWad(), Math.mulDiv(1e18, 1_300_000, 1_400_000), 1e13);
        }
    }

    /// @notice Regression RT-04a/4b/4c [HIGH]: 50% conservative-NAV exit + massive external deposit ($7M) +
    ///         `setAssessment(0)` in the SAME interval injects EXACT 0 wei phantom yield!
    function testFix_RT04_conservativeExitPlusHugeDepositAndZeroAssessmentZeroPhantomYield() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(1_000_000e6);
        susdfr.seed(whale, 5_000_000e18, 5_000_000e24);
        _depositYn(alice, 5_000_000e6);

        _setImpairments(2_000_000e18, 2_000_000e18);
        MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
        susdfr.setImpairmentSource(address(assessed));
        yn.checkpoint();

        // 50% conservative exit at 0.80 -> R jumps 1.00 -> 1.20 (exitForfeitureIndexRay -> 1.20e27)
        susdfr.queueRedeemExit(whale, 5_000_000e24);
        // Huge $7M external deposit blends HWM & supply up well above S0, AND assessment temporarily overridden to 0 while baseSource holds $2M!
        _externalSusdfrDeposit(whale, 7_000_000e18);
        assessed.setAssessmentZero(true);
        susdfr.setImpairments(0, 0);

        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), 0, "RT-04a/b/c: EXACT 0 wei phantom yield despite $7M deposit + imp=0!");
        assertApproxEqAbs(yn.lastRate(), 1e18, 1e6, "uninflated loss anchor lastRate stays at 1.00");
    }

    /// @notice Regression RT-05a/5b [HIGH]:
    ///         (a) Post-cure unimpaired 50% queue exit + +4% performing yield credits 100% of real yield;
    ///         (b) Tiny $10 conservative exit + $50M external deposit + +4% real yield credits 100% of real yield!
    function testFix_RT05_postCureUnimpairedExitAndTinyExitPlusDepositCredit100PctRealYield() public {
        // RT-05a: Impairment cures to 0 FIRST, then whale exits 50% unimpaired at par while +4% real yield arrives!
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(1_000_000e6);
            susdfr.seed(whale, 5_000_000e18, 5_000_000e24);
            _depositYn(alice, 5_000_000e6);

            _setImpairments(2_000_000e18, 2_000_000e18);
            yn.checkpoint();

            // Cure BEFORE exit -> exit is at par (exitForfeitureIndexRay unchanged!) + +4% performing yield!
            _setImpairments(0, 0);
            susdfr.setTotalAssets(10_400_000e18);
            susdfr.queueRedeemExit(whale, 5_000_000e24);

            yn.checkpoint();
            assertApproxEqAbs(
                uint256(yn.accNetYieldPerShare()),
                0.04e18,
                1e12,
                "RT-05a: 100% of genuine +4% yield credited on post-cure unimpaired 50% exit!"
            );
        }

        // RT-05b: Tiny $10 exit during impairment + $50M external deposit + +4% performing yield
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(1_000_000e6);
            susdfr.seed(whale, 1_000e18, 1_000e24);
            _depositYn(alice, 10_000_000e6);

            _setImpairments(2_000_000e18, 2_000_000e18);
            yn.checkpoint();

            susdfr.setTotalAssets(10_401_040e18); // +4% genuine yield
            susdfr.queueRedeemExit(whale, 10e24); // tiny $10 conservative exit
            _externalSusdfrDeposit(whale, 50_000_000e18); // $50M external deposit

            yn.checkpoint();
            assertApproxEqAbs(
                uint256(yn.accNetYieldPerShare()),
                0.04e18,
                5e13,
                "RT-05b: ~100% of genuine +4% yield credited despite $10 exit + $50M deposit!"
            );
        }
    }

    /// @notice Regression RT-06 [MEDIUM] & R2-03: Mixed fee + Layer-3 credit loss captures POST-FEE `accNetYieldAtLoss`
    ///         before scaling surplus — proven BOTH via exact absolute post-loss surplus math (strictly beating the
    ///         buggy pre-fee formula by `~(1 - lossScale) * mgmtFee`) AND via exact pre/post checkpoint view parity!
    function testFix_RT06_mixedFeeAndLossCapturesPostFeeAccNetYieldAtLossWithViewParity() public {
        _deployStack(25_000_000e6);
        susdfr.setFees(1_000, 0); // 10% mgmt fee
        _fundSylva(1_000_000e6);
        uint256 aliceShares = _depositYn(alice, 1_000_000e6);

        // Day 10: Alice accumulates +20% surplus (+$200k vs ~$3.8k floor) so post-loss position stays above basis
        vm.warp(block.timestamp + 10 days);
        susdfr.setTotalAssets(1_200_000e18);
        yn.checkpoint();

        // Day 46.5: 36.5d 10% mgmt fee (~1% drop -> ~-$12k fee) + 1% Layer-3 burnLoss in the SAME interval!
        // With 1% loss vs ~1.75% cumulative floor, post-loss position profit ($176.2k) exceeds uncapped surplus ($168.7k),
        // exercising the exact uncapped `accNetYieldAtLoss` surplus scaling on BOTH `previewUserFixedTerm` AND `u.cumActSigned18`.
        vm.warp(block.timestamp + 36.5 days);
        susdfr.accrueFeesWithMgmt(36.5 days);
        uint256 rateAfterFee = susdfr.currentExchangeRate();
        uint256 mgmtFeePerShare = 1.20e18 - rateAfterFee;
        uint256 afterMgmtAssets = susdfr.totalAssetsVal();
        susdfr.setTotalAssets((afterMgmtAssets * 99) / 100);
        uint256 rateAfterLoss = susdfr.currentExchangeRate();

        // Snapshot preview BEFORE checkpoint()
        (, uint256 prePendSurplusSh, , uint256 prePendSurplusUsdfr, , uint256 preUnpaidShortfall, ) =
            yn.previewUserFixedTerm(alice);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1);
        uint256 lossScale = yn.lossScaleWad();
        assertApproxEqRel(lossScale, Math.mulDiv(1e18, rateAfterLoss, rateAfterFee), 1e12);

        // Snapshot preview AFTER checkpoint() -> MUST match pre-checkpoint view AND exact post-fee scaling math!
        (, uint256 postPendSurplusSh, , uint256 postPendSurplusUsdfr, , uint256 postUnpaidShortfall, ) =
            yn.previewUserFixedTerm(alice);
        assertEq(prePendSurplusSh, postPendSurplusSh, "RT-06: exact pre/post checkpoint pendingSurplusShares parity");
        assertEq(prePendSurplusUsdfr, postPendSurplusUsdfr, "RT-06: exact pre/post checkpoint pendingSurplusUsdfr parity");
        assertEq(preUnpaidShortfall, postUnpaidShortfall, "RT-06: exact pre/post checkpoint unpaidShortfall parity");

        // Non-tautological absolute check: exact post-fee surplus scaled by lossScale =
        //   ((aliceShares * (0.20 - mgmtFeePerShare) / 1e24) - cumReq) * lossScale / 1e18
        // whereas the buggy pre-fee formula was ((aliceShares * 0.20 / 1e24) - cumReq) * lossScale / 1e18 - feeUsdfr,
        // which is strictly LOWER by (1 - lossScale) * feeUsdfr (~$120)!
        uint256 cumReq = Math.mulDiv(1_000_000e18, yn.floorFactorAt(uint64(block.timestamp)), 1e18);
        uint256 grossGain = Math.mulDiv(aliceShares, 0.20e18, 1e24);
        uint256 feeUsdfr = Math.mulDiv(aliceShares, mgmtFeePerShare, 1e24);
        uint256 expectedExactPostFeeSurplus = Math.mulDiv(grossGain - feeUsdfr - cumReq, lossScale, 1e18);
        uint256 buggyPreFeeSurplus = Math.mulDiv(grossGain - cumReq, lossScale, 1e18) - feeUsdfr;
        assertGt(expectedExactPostFeeSurplus, buggyPreFeeSurplus + 100e18, "exact formula strictly exceeds buggy formula by ~$120");
        assertApproxEqAbs(postPendSurplusUsdfr, expectedExactPostFeeSurplus, 5e15, "RT-06: exact post-fee accNetYieldAtLoss applied!");

        // Also verify settled storage `u.cumActSigned18` directly matches `cumReq + expectedExactPostFeeSurplus`!
        address[] memory accts = new address[](1);
        accts[0] = alice;
        yn.settleUsers(accts);
        (, , , , , uint256 storedReq, int256 storedActSigned, , , , , ) = yn.users(alice);
        assertApproxEqAbs(
            uint256(storedActSigned) - storedReq,
            expectedExactPostFeeSurplus,
            5e15,
            "RT-06: stored u.cumActSigned18 matches exact post-fee scaled surplus"
        );
    }

    /// @notice Regression RT-07 [MEDIUM] & R2-01 [LOW]: Day-120 late finalization strips 30 days of post-expiry
    ///         management fee under constant 200 bps, post-expiry `0 -> 200` activation, AND `200 -> 0` cut!
    function testFix_RT07_day120LateFinalizationExcludes30DaysPostExpiryMgmtFee() public {
        // (1) Constant 200 bps management fee (RT-07)
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(200, 0); // 2% annual management fee
            _fundSylva(1_000_000e6);
            _depositYn(alice, 1_000_000e6);

            // Day 89 checkpoint at R = 1.04
            vm.warp(yn.programEndsAt() - 1 days);
            susdfr.setTotalAssets(1_040_000e18);
            yn.checkpoint();
            uint256 rateDay89 = yn.lastRate();
            int256 accDay89 = yn.accNetYieldPerShare();

            // Day 120 (30 days PAST Day 90): 31 total days of 2% mgmt fee accrue (1d pre + 30d post)
            vm.warp(yn.programEndsAt() + 30 days);
            susdfr.accrueFeesWithMgmt(31 days);
            yn.checkpoint();

            assertTrue(yn.programFinalized());
            assertEq(yn.lossEventCount(), 0);
            uint256 feeDeducted = uint256(accDay89 - yn.accNetYieldPerShare());
            assertLt(feeDeducted, 1.5e14, "RT-07: 30 days of post-expiry management fee excluded!");
            assertGt(feeDeducted, 3e13, "RT-07: 1 day of pre-expiry management fee retained!");
            assertEq(yn.finalRateAtProgramEnd(), rateDay89 - feeDeducted, "finalRateAtProgramEnd synchronized");
        }

        // (2) R2-01 Vector A: 0 bps during Days 1..90, then governance sets 200 bps at Day 95 + finalizes Day 125
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 1_000_000e6);

            vm.warp(yn.programEndsAt() - 1 days);
            susdfr.setTotalAssets(1_036_000e18);
            yn.checkpoint();
            uint256 rateDay89 = yn.lastRate();

            vm.warp(yn.programEndsAt() + 5 days);
            susdfr.setManagementFee(200);
            vm.warp(yn.programEndsAt() + 35 days);
            susdfr.accrueFeesWithMgmt(30 days);
            yn.checkpoint();

            assertEq(yn.finalRateAtProgramEnd(), rateDay89, "R2-01A: 0 post-Day-90 mgmt fee leaked after 0 -> 200 toggle!");
        }

        // (3) R2-01 Vector B: 200 bps on Day 89, then governance cuts 200 -> 0 on Day 119 + finalizes Day 120
        {
            _deployStack(25_000_000e6);
            susdfr.setFees(200, 0);
            _fundSylva(1_000_000e6);
            _depositYn(alice, 1_000_000e6);

            vm.warp(yn.programEndsAt() - 1 days);
            susdfr.setTotalAssets(1_031_400e18);
            yn.checkpoint();
            int256 accDay89 = yn.accNetYieldPerShare();

            vm.warp(yn.programEndsAt() + 29 days);
            susdfr.accrueFeesWithMgmt(30 days);
            susdfr.setManagementFee(0);
            vm.warp(yn.programEndsAt() + 30 days);
            yn.checkpoint();

            uint256 feeDeducted = uint256(accDay89 - yn.accNetYieldPerShare());
            assertLt(feeDeducted, 1.5e14, "R2-01B: 29 days of post-expiry mgmt fee excluded after 200 -> 0 cut!");
        }
    }

    /// @notice Regression RT-09, R2-03 & R2-04: Constructor rejects out-of-range `accountingIndices()`
    ///         (`(0,0)`, `feeIdx > 1e27`, `exitIdx < 1e27`), AND launch deposit reconciles a distinct
    ///         `USDfr.pointsModule()` in addition to `sUSDfr.pointsModule()`!
    function testFix_RT09_constructorRejectsInvalidIndicesAndReconcilesDistinctUsdfrPointsModule() public {
        _deployStack(25_000_000e6);

        // (1) Constructor rejects (0, 0), feeIdx > 1e27, and exitIdx < 1e27 fail-closed (R2-04)
        uint256[2][3] memory badPairs = [
            [uint256(0), uint256(0)],
            [uint256(1e27 + 1), uint256(1e27)],
            [uint256(1e27), uint256(1e27 - 1)]
        ];
        for (uint256 i = 0; i < badPairs.length; ++i) {
            vm.mockCall(
                address(susdfr),
                abi.encodeWithSignature("accountingIndices()"),
                abi.encode(badPairs[i][0], badPairs[i][1])
            );
            vm.expectRevert(YieldNetworkVault.YN_InvalidProtocolBinding.selector);
            new YieldNetworkVault(
                admin, guardian, compAdmin, sylva, treasury,
                address(usdc), address(usdfr), address(susdfr),
                address(controller), address(queue), address(compliance),
                25_000_000e6
            );
        }
        vm.clearMockedCalls();

        // (2) Distinct USDfr.pointsModule() is reconciled automatically on launch deposit (RT-09a & R2-03)
        MockUSDfr18WithPoints usdfrWithPm = new MockUSDfr18WithPoints();
        MockPointsReconcileSpy usdfrPmSpy = new MockPointsReconcileSpy();
        usdfrWithPm.setPointsModule(address(usdfrPmSpy));
        MockController ctrl2 = new MockController(usdc, usdfrWithPm, compliance, reserves);
        CanonicalFeeParitySusdfr24 susdfr2 = new CanonicalFeeParitySusdfr24(usdfrWithPm);
        susdfr2.setAccrualReserve(address(reserves));
        CanonicalFeeParityQueue queue2 = new CanonicalFeeParityQueue(susdfr2, usdfrWithPm);
        susdfr2.setRedemptionQueue(address(queue2));
        susdfr2.seed(address(0xBEEF), 1e18, 1e24);

        YieldNetworkVault yn2 = new YieldNetworkVault(
            admin, guardian, compAdmin, sylva, treasury,
            address(usdc), address(usdfrWithPm), address(susdfr2),
            address(ctrl2), address(queue2), address(compliance),
            25_000_000e6
        );
        compliance.setAllowed(address(yn2), true);
        compliance.setProtocolExempt(address(yn2), true);

        assertEq(usdfrPmSpy.reconcileCalls(address(yn2)), 0);
        usdc.mint(alice, 5_000e6);
        vm.startPrank(alice);
        usdc.approve(address(yn2), 5_000e6);
        yn2.deposit(5_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(usdfrPmSpy.reconcileCalls(address(yn2)), 1, "RT-09a: launch deposit reconciled distinct USDfr.pointsModule()");
    }
}

/// @notice Randomized handler exercising canonical fees, fee-rate changes, fee-recipient moves/rotations,
///         reversible senior/perf impairments, external deposits, conservative-NAV queue exits, and batched
///         multi-event uncheckpointed intervals for CRV-YN41-07(b) & RT-09 expanded invariant testing.
contract CanonicalFeeImpairmentHandler is Test {
    MockUSDC6 public usdc;
    MockUSDfr18 public usdfr;
    CanonicalFeeParitySusdfr24 public susdfr;
    MockYnImpairmentSource public impSource;
    YieldNetworkVault public yn;
    address public alice;
    address public whale;

    constructor(
        MockUSDC6 usdc_,
        MockUSDfr18 usdfr_,
        CanonicalFeeParitySusdfr24 susdfr_,
        MockYnImpairmentSource impSource_,
        YieldNetworkVault yn_,
        address alice_,
        address whale_
    ) {
        usdc = usdc_;
        usdfr = usdfr_;
        susdfr = susdfr_;
        impSource = impSource_;
        yn = yn_;
        alice = alice_;
        whale = whale_;
    }

    function warpAndAccrue(uint256 dtRaw, uint256 yieldBpsRaw, bool doCheckpoint) external {
        if (yn.programFinalized()) return;
        uint256 dt = bound(dtRaw, 1 hours, 7 days);
        vm.warp(block.timestamp + dt);
        uint256 yieldBps = bound(yieldBpsRaw, 0, 80); // 0..0.80%
        uint256 cur = susdfr.totalAssetsVal();
        susdfr.setTotalAssets(cur + Math.mulDiv(cur, yieldBps, 10_000));
        if (susdfr.managementFeeBps() > 0) {
            susdfr.accrueFeesWithMgmt(dt);
        } else {
            susdfr.accrueFees();
        }
        if (doCheckpoint) yn.checkpoint();
    }

    function toggleImpairment(uint256 seniorFracBps, uint256 perfFracBps, bool doCheckpoint) external {
        if (yn.programFinalized()) return;
        uint256 cur = susdfr.totalAssetsVal();
        uint256 sImp = seniorFracBps % 3 == 0 ? 0 : Math.mulDiv(cur, bound(seniorFracBps, 100, 1_500), 10_000);
        uint256 pImp = perfFracBps % 2 == 0 ? sImp : Math.mulDiv(cur, bound(perfFracBps, 100, 2_000), 10_000);
        if (pImp < sImp) pImp = sImp;
        susdfr.setImpairments(sImp, pImp);
        impSource.set(sImp, pImp);
        if (doCheckpoint) yn.checkpoint();
    }

    function externalDeposit(uint256 amountRaw, bool doCheckpoint) external {
        if (yn.programFinalized()) return;
        uint256 amt = bound(amountRaw, 100e18, 2_000_000e18);
        usdfr.mint(whale, amt);
        vm.startPrank(whale);
        usdfr.approve(address(susdfr), amt);
        susdfr.deposit(amt, whale);
        vm.stopPrank();
        if (doCheckpoint) yn.checkpoint();
    }

    function whaleQueueExit(uint256 fracBps, bool doCheckpoint) external {
        if (yn.programFinalized()) return;
        uint256 whaleBal = susdfr.balanceOf(whale);
        if (whaleBal < 100e24) return;
        uint256 exitSh = Math.mulDiv(whaleBal, bound(fracBps, 1, 2_500), 10_000);
        if (exitSh == 0 || susdfr.totalSupply() <= exitSh + 1_000e24) return;
        susdfr.queueRedeemExit(whale, exitSh);
        if (doCheckpoint) yn.checkpoint();
    }

    function mutateFeePolicyAndRecipient(uint256 perfRaw, uint256 mgmtRaw, bool rotateRecipient) external {
        if (yn.programFinalized()) return;
        uint16 newPerf = uint16(bound(perfRaw, 0, 2_000));
        uint16 newMgmt = uint16(bound(mgmtRaw, 0, 200));
        susdfr.setPerformanceFee(newPerf);
        susdfr.setManagementFee(newMgmt);
        address curRec = susdfr.feeRecipient();
        uint256 recBal = susdfr.balanceOf(curRec);
        if (recBal > 0) {
            vm.prank(curRec);
            susdfr.transfer(whale, recBal / 2);
        }
        if (rotateRecipient) {
            susdfr.setFeeRecipient(curRec == address(0xFEE) ? address(0xFEE2) : address(0xFEE));
        }
    }

    function explicitCheckpoint() external {
        if (yn.programFinalized()) return;
        yn.checkpoint();
    }
}

/// @notice Expanded invariant suite (CRV-YN41-07(b)) proving ZERO spurious Layer-3 `LossEvent` and `lossScaleWad == 1e18`
///         under arbitrary interleavings of management/performance fees, reversible impairments, external deposits,
///         and conservative-NAV queue exits whenever NO real Layer-3 credit `burnLoss` occurs!
contract YieldNetworkVaultCanonicalFeeImpairmentInvariantTest is StdInvariant, Test {
    YieldNetworkVault internal yn;
    CanonicalFeeParitySusdfr24 internal susdfr;
    CanonicalFeeImpairmentHandler internal handler;
    address internal alice = makeAddr("invAlice");
    address internal whale = makeAddr("invWhale");

    function setUp() public {
        vm.warp(1_800_000_000);
        MockUSDC6 usdc = new MockUSDC6();
        MockUSDfr18 usdfr = new MockUSDfr18();
        MockComplianceRegistry compliance = new MockComplianceRegistry();
        MockReserveManager reserves = new MockReserveManager(address(usdc));
        MockController controller = new MockController(usdc, usdfr, compliance, reserves);
        susdfr = new CanonicalFeeParitySusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        susdfr.setFees(0, 1_000); // mainnet default 0 bps mgmt, 1,000 bps perf
        MockYnImpairmentSource impSource = new MockYnImpairmentSource();
        susdfr.setImpairmentSource(address(impSource));
        CanonicalFeeParityQueue queue = new CanonicalFeeParityQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));
        susdfr.seed(whale, 5_000_000e18, 5_000_000e24);

        yn = new YieldNetworkVault(
            makeAddr("invAdmin"),
            makeAddr("invGuard"),
            makeAddr("invComp"),
            makeAddr("invSylva"),
            makeAddr("invTreas"),
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            50_000_000e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);

        usdc.mint(alice, 5_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(yn), 5_000_000e6);
        yn.deposit(5_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        handler = new CanonicalFeeImpairmentHandler(usdc, usdfr, susdfr, impSource, yn, alice, whale);
        targetContract(address(handler));
    }

    function invariant_noSpuriousLossEventWithoutCreditBurnLoss() public view {
        assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent under randomized fees/impairments/deposits/exits");
        assertEq(yn.lossScaleWad(), 1e18, "lossScaleWad remains 1e18 without real burnLoss");
    }

    function invariant_shareAccountingMatchesVaultBalance() public view {
        assertGe(susdfr.balanceOf(address(yn)), yn.totalActiveShares() + yn.claimableSurplusShares());
    }
}

/// @title YieldNetworkVault v4.3 Corrovera Fix-Check #3 Full Inversion Suite (CRV-YN42-01..03, 05)
/// @notice Permanently inverts every Fix-Check #3 Foundry PoC (`CRV-YN42-01a/01b`, `02a/02b/02c`, `03`, `05`)
///         proving elimination of carry split-brain with zero changes to the CLEAN ON-CHAIN Option-1 `sUSDfr` delta.
contract CorroveraYnV43RemediationTest is CorroveraYnV42RemediationTest {
    address internal bob = makeAddr("v43Bob");

    /// @notice Inverts CRV-YN42-01 Vector A & Vector B [HIGH]:
    ///         (A) Post-cure depositor Bob entering at live R=1.20 after cured impairment exit uplift pays 100%
    ///             exact Treasury surplus (ZERO surplus evasion!);
    ///         (B) Pre-carry depositor Alice pays exact USDfr surplus at live rate (`surplusShares * liveRate == cappedSurplus18`,
    ///             ZERO +19% excess unimpaired share confiscation!).
    function testFix_CRV_YN42_01_postCarrySurplusZeroEvasionAndPreCarryZeroOverConfiscation() public {
        _deployStack(50_000_000e6);
        susdfr.setFees(0, 0);
        _fundSylva(2_000_000e6);

        // Alice deposits $10M at R=1.00, Whale holds $10M at R=1.00
        susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
        _depositYn(alice, 10_000_000e6);

        // Senior impairment $4M -> conservative = 0.80 -> Whale exits 10M shares -> R jumps 1.00 -> 1.20 (exitIndex = 1.20)
        _setImpairments(4_000_000e18, 4_000_000e18);
        yn.checkpoint();
        susdfr.queueRedeemExit(whale, 10_000_000e24);
        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), 0, "exit forfeiture injects 0 phantom yield");
        uint256 liveRateAfterExit = susdfr.currentExchangeRate();
        assertApproxEqRel(liveRateAfterExit, 1.20e18, 1e12);
        assertEq(yn.lastRate(), 1e18, "uninflated loss anchor stays 1.00 while impaired before post-cure deposit");

        // Impairment cures -> deposit() is legally open -> Bob deposits $10M at live R=1.20 -> loss anchor rebases to 1.20!
        _setImpairments(0, 0);
        uint256 bobShares = _depositYn(bob, 10_000_000e6);
        assertEq(yn.lastRate(), liveRateAfterExit, "post-cure deposit rebased loss anchor to live R=1.20");
        assertApproxEqRel(bobShares, Math.mulDiv(10_000_000e24, 1e18, liveRateAfterExit), 1e12);

        // Over 90 days, sUSDfr earns +20% APR (~+4.9315% -> R grows from 1.20 to 1.259178)
        vm.warp(yn.programEndsAt());
        uint256 rateEnd = Math.mulDiv(liveRateAfterExit, 104_931_506_849_315_068, 1e17);
        susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), rateEnd, 1e24));
        yn.checkpoint();

        // Check pre-settlement views for BOTH Alice and Bob before settling
        (, uint256 bobPreSh, , uint256 bobPreUsdfr, , uint256 bobShortfall, ) = yn.previewUserFixedTerm(bob);
        (, uint256 alicePreSh, , uint256 alicePreUsdfr, , uint256 aliceShortfall, ) = yn.previewUserFixedTerm(alice);

        assertEq(bobShortfall, 0, "Bob has 0 shortfall on 20% APR");
        assertEq(aliceShortfall, 0, "Alice has 0 shortfall on 20% APR");

        // Bob's exact profit = $493,150.68; 90d floor on $10M = $320,547.95 -> exact Treasury surplus = ~$172,602.74!
        assertApproxEqAbs(bobPreUsdfr, 172_602_739_726_027_397_260_274, 50e18, "CRV-YN42-01A: Bob pays 100% exact surplus (0 evasion!)");
        assertApproxEqAbs(
            Math.mulDiv(bobPreSh, rateEnd, 1e24),
            bobPreUsdfr,
            1e14,
            "Bob surplus shares priced at exact live rate"
        );

        // Alice's surplus shares converted at live rate MUST equal her exact USDfr surplus (ZERO +19% over-confiscation!)
        uint256 aliceSkimmedLiveUsdfr = Math.mulDiv(alicePreSh, rateEnd, 1e24);
        assertLe(aliceSkimmedLiveUsdfr, alicePreUsdfr + 1e12, "CRV-YN42-01B: ZERO +19% excess share confiscation on Alice!");
        assertApproxEqAbs(aliceSkimmedLiveUsdfr, alicePreUsdfr, 1e14, "Alice surplus share value == exact cappedSurplus18");

        // Execute settleUsers and confirm 0-wei view-vs-state parity!
        address[] memory batch = new address[](2);
        batch[0] = alice;
        batch[1] = bob;
        yn.settleUsers(batch);
        assertEq(yn.claimableSurplusShares(), alicePreSh + bobPreSh, "exact 0-wei view-vs-state parity");
    }

    /// @notice Inverts CRV-YN42-02 Vector A, Vector B, & Vector C [HIGH]:
    ///         (A) Post-carry depositor Bob (entered at 1.20) hit by -15.83% burnLoss (1.20 -> 1.01):
    ///             slashes lossScaleWad to exact 1.01/1.20 (NOT suppressed to 1.00!), protecting Sylva escrow;
    ///         (B) Post-carry -25% burnLoss (1.20 -> 0.90) slashes to exact 0.75 (NOT under-slashed to 0.90!);
    ///         (C) Simultaneous same-interval -2% fee + -10% burnLoss + +5% exit forfeiture slashes exact 0.90!
    function testFix_CRV_YN42_02_postCarryBurnLossSlashesExactPoolRatioAcrossAllVectors() public {
        // Vector A: -15.83% Layer-3 burnLoss (1.20 -> 1.01) after cured exit uplift
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);

            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);
            _setImpairments(4_000_000e18, 4_000_000e18);
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24);
            yn.checkpoint();

            _setImpairments(0, 0);
            _depositYn(bob, 10_000_000e6);
            uint256 rBefore = susdfr.currentExchangeRate(); // 1.20

            // -15.8333% Layer-3 burnLoss -> R drops 1.20 -> 1.01
            uint256 rAfter = 1.01e18;
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), rAfter, 1e24));
            yn.checkpoint();

            assertEq(yn.lossEventCount(), 1, "CRV-YN42-02A: -15.83% burnLoss MUST NOT be suppressed!");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                Math.mulDiv(1e18, rAfter, rBefore),
                1e12,
                "CRV-YN42-02A: exact lossScaleWad = 1.01 / 1.20 = 0.8417"
            );

            // Over 90 days at 0% yield, Bob's Sylva shortfall accrues ONLY on surviving $8.417M (NOT $10M!)
            vm.warp(yn.programEndsAt());
            address[] memory batch = new address[](1);
            batch[0] = bob;
            yn.settleUsers(batch);
            (uint256 bobOwed, , , , ) = yn.previewUserShortfall(bob);
            uint256 expectedSurvivingFloor = Math.mulDiv(
                Math.mulDiv(10_000_000e6, rAfter, rBefore),
                yn.MAX_FLOOR_FACTOR(),
                1e18
            );
            assertApproxEqAbs(bobOwed, expectedSurvivingFloor, 100e6, "Sylva pays ONLY on surviving $8.417M!");
        }

        // Vector B: -25% Layer-3 burnLoss (1.20 -> 0.90) -> exact 0.75 (NOT 0.90!)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);
            _setImpairments(4_000_000e18, 4_000_000e18);
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24);
            yn.checkpoint();

            _setImpairments(0, 0);
            _depositYn(bob, 10_000_000e6);
            uint256 rBefore = susdfr.currentExchangeRate();
            uint256 rAfter = Math.mulDiv(rBefore, 75, 100); // exact -25%
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), rAfter, 1e24));
            yn.checkpoint();

            assertEq(yn.lossEventCount(), 1);
            assertApproxEqAbs(yn.lossScaleWad(), 0.75e18, 1e12, "CRV-YN42-02B: exact 0.75 lossScale (NOT 0.90!)");
        }

        // Vector C: Simultaneous same-interval -1% mgmt fee + -10% Layer-3 burnLoss + conservative queue exit
        // (and subsequent telescoping realization of the second impairment!)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(1_000, 0); // 10% mgmt fee -> 36.5d ~= 1%
            susdfr.seed(whale, 5_000_000e18, 5_000_000e24);
            _depositYn(alice, 5_000_000e6);

            vm.warp(block.timestamp + 36.5 days);
            susdfr.accrueFeesWithMgmt(36.5 days);
            uint256 ratePostFee = susdfr.currentExchangeRate();
            uint256 assetsPostFee = susdfr.totalAssetsVal();
            // Exact -10% Layer-3 burnLoss
            susdfr.setTotalAssets((assetsPostFee * 90) / 100);
            // Same-interval conservative queue exit lifting NAV under a second $2M impairment
            _setImpairments(2_000_000e18, 2_000_000e18);
            susdfr.queueRedeemExit(whale, 2_000_000e24);
            uint256 rateAfterExit = susdfr.currentExchangeRate();

            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "CRV-YN42-02C: burnLoss detected despite same-interval exit uplift");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                Math.mulDiv(1e18, rateAfterExit, ratePostFee),
                5e14,
                "CRV-YN42-02C: lossScale reflects surviving post-exit NAV"
            );

            // When the second $2M impairment realizes, lossScale telescopes cleanly to exact post-burn NAV / ratePostFee!
            susdfr.setTotalAssets(susdfr.totalAssetsVal() - 2_000_000e18);
            _setImpairments(0, 0);
            uint256 finalRate = susdfr.currentExchangeRate();
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 2);
            assertApproxEqAbs(
                yn.lossScaleWad(),
                Math.mulDiv(1e18, finalRate, ratePostFee),
                5e14,
                "CRV-YN42-02C: telescoping exact lossScaleWad = finalRate / ratePostFee (zero double-count!)"
            );
        }
    }

    /// @notice Inverts Adversarial NEW-01 [HIGH] across Traces A, B (both 1-checkpoint & 2-checkpoint), and C:
    ///         Canonical ADR-0022 default realization after conservative-NAV queue exits NEVER double-counts burned
    ///         leaver forfeiture (`lossScaleWad == 1 - d`, and partial workout recovery `R > 1.00` triggers 0 false slash)!
    function testFix_NEW01_adr0022DefaultAfterConservativeExitsExactLossScaleAcrossTracesABC() public {
        // Trace B (2-checkpoint AND 1-checkpoint): $10M pool, Alice $2M, Whales $8M, d=20% ($2M), q=80% exit at 0.80 -> R=1.80 -> burn $2M -> R=0.80
        for (uint256 mode = 0; mode < 2; ++mode) {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 8_000_000e18, 8_000_000e24);
            _depositYn(alice, 2_000_000e6);

            _setImpairments(2_000_000e18, 2_000_000e18);
            yn.checkpoint();

            susdfr.queueRedeemExit(whale, 8_000_000e24); // R: 1.00 -> 1.80, C stays 0.80
            if (mode == 0) yn.checkpoint(); // 2-checkpoint path; mode==1 is 1-checkpoint path!

            susdfr.setTotalAssets(susdfr.totalAssetsVal() - 2_000_000e18); // realizeLoss burns $2M -> R=0.80
            _setImpairments(0, 0);
            yn.checkpoint();

            assertEq(yn.lossEventCount(), 1, "NEW-01 Trace B: 1 LossEvent recorded");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                0.80e18,
                1e12,
                "NEW-01 Trace B: EXACT 0.80 lossScaleWad on both 1-ckpt and 2-ckpt paths (NOT crushed 0.4444!)"
            );
            assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield");
        }

        // Trace C (Partial workout recovery): $10M pool, d=20% marked, q=80% exit (R -> 1.80), workout burns ONLY $1M -> R=1.30 (+30% net profit!)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 8_000_000e18, 8_000_000e24);
            _depositYn(alice, 2_000_000e6);

            _setImpairments(2_000_000e18, 2_000_000e18);
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 8_000_000e24); // R -> 1.80
            yn.checkpoint();

            // Borrower repays 50% -> realizeLoss burns only $1M -> A=$2.6M, S=2M, R=1.30 (Alice +30% profitable!)
            susdfr.setTotalAssets(susdfr.totalAssetsVal() - 1_000_000e18);
            _setImpairments(0, 0);
            yn.checkpoint();

            assertEq(yn.lossEventCount(), 0, "NEW-01 Trace C: ZERO false LossEvent when Alice is net +30% profitable!");
            assertEq(yn.lossScaleWad(), 1e18, "NEW-01 Trace C: lossScaleWad stays 1e18 (NOT slashed to 0.7222!)");
            assertEq(yn.accNetYieldPerShare(), 0, "ZERO phantom yield");
        }
    }

    /// @notice Inverts CRV-YN42-03 [MEDIUM]:
    ///         Fee mints (10% mainnet default & 20% cap + management fee) while carry existed after an exit uplift
    ///         leak EXACT 0 wei phantom yield into `accNetYieldPerShare`, even with Alice alone and zero cure!
    function testFix_CRV_YN42_03_feeMintAfterExitForfeitureLeaksZeroPhantomYield() public {
        uint16[2] memory perfFees = [uint16(1_000), uint16(2_000)];
        for (uint256 i = 0; i < perfFees.length; ++i) {
            _deployStack(50_000_000e6);
            susdfr.setFees(200, perfFees[i]);
            _fundSylva(2_000_000e6);

            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6); // Alice = 10M shares @ 1.00

            // Impairment exit lifts R: 1.00 -> 1.20 (Alice alone left, zero cure)
            _setImpairments(4_000_000e18, 4_000_000e18);
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24);
            yn.checkpoint();
            assertEq(yn.accNetYieldPerShare(), 0);
            uint256 rBeforeFee = susdfr.currentExchangeRate(); // 1.20

            // Now 30d management fee + performance fee mints, PLUS exact offsetting performing yield keeping live R == rBeforeFee!
            // True net yield after fees = 0 -> accNetYieldPerShare MUST stay 0 (ZERO +$9.5k or +$36.4k phantom yield!)
            vm.warp(block.timestamp + 30 days);
            _setImpairments(4_000_000e18, 0); // perf fee unlocks while senior impairment still active (no cure!)
            susdfr.accrueFeesWithMgmt(30 days);
            uint256 rAfterFeeOnly = susdfr.currentExchangeRate();
            assertLt(rAfterFeeOnly, rBeforeFee, "fee shares minted and diluted R");

            // Restore live R exactly to rBeforeFee (offsetting fee drag with genuine yield -> true net yield == 0!)
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), rBeforeFee, 1e24));
            yn.checkpoint();

            assertApproxEqAbs(
                yn.accNetYieldPerShare(),
                0,
                1e6,
                "CRV-YN42-03: EXACT 0 phantom yield when fee drag + offsetting yield leave live R unchanged!"
            );

            // And a pure fee mint with zero offsetting yield deducts exact (rBeforeFee - rAfterPureFee)
            vm.warp(block.timestamp + 30 days);
            uint256 rPrePure = susdfr.currentExchangeRate();
            susdfr.accrueFeesWithMgmt(30 days);
            uint256 rPostPure = susdfr.currentExchangeRate();
            yn.checkpoint();
            assertApproxEqAbs(
                yn.accNetYieldPerShare(),
                -int256(rPrePure - rPostPure),
                1e6,
                "CRV-YN42-03: pure fee drag deducted against live r0 (zero carry under-deduction!)"
            );
        }
    }

    /// @notice Inverts CRV-YN42-05 Sub-vectors 1 (underwater basis confiscation) & 2 (carry bypassing R2-02 clamp) [LOW]:
    ///         (1) Day-88 R=1.15 -> Day-89 -40% burnLoss (R=0.69) -> late finalization at Day 90+30s:
    ///             ZERO underwater shares confiscated out of Alice's basis AND 0-wei preview-vs-settle parity!
    ///         (2) Prior exit uplift 1.00 -> 1.20 -> Day-120 late finalization with post-expiry perf fee:
    ///             R2-02 floor clamp applies unconditionally -> ZERO post-expiry perf fee leak!
    function testFix_CRV_YN42_05_lateFinalizationZeroUnderwaterBasisConfiscationAndUnconditionalFloorClamp() public {
        // Sub-vector 1: Day-88 R=1.15 (large surplus) -> Day-89 -40% burnLoss (R=0.69) -> late Day-90+30s finalize
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            uint256 aliceSh = _depositYn(alice, 10_000_000e6);

            vm.warp(yn.programEndsAt() - 2 days);
            susdfr.setTotalAssets(11_500_000e18); // R = 1.15 -> huge pending surplus
            yn.checkpoint();

            // Day 89: -40% burnLoss -> R = 0.69 (Alice underwater: $6.9M < $10M basis!)
            vm.warp(yn.programEndsAt() - 1 days);
            susdfr.setTotalAssets(6_900_000e18);

            // Late finalization at Day 90 + 30s (> FINALIZATION_SLOT_GRACE)
            vm.warp(yn.programEndsAt() + 30);
            (, uint256 prePendSh, , uint256 prePendUsdfr, , , ) = yn.previewUserFixedTerm(alice);
            assertEq(prePendSh, 0, "CRV-YN42-05(1): preview shows 0 surplus shares when live NAV is underwater!");
            assertEq(prePendUsdfr, 0);

            yn.checkpoint();
            address[] memory batch = new address[](1);
            batch[0] = alice;
            yn.settleUsers(batch);

            assertEq(yn.claimableSurplusShares(), 0, "CRV-YN42-05(1): ZERO impaired shares confiscated out of underwater basis!");
            (uint256 remSh, , , , , , , , , , , ) = yn.users(alice);
            assertEq(remSh, aliceSh, "Alice keeps 100% of her shares when underwater");
        }

        // Sub-vector 2: Prior exit uplift 1.00 -> 1.20 + deferred perf fee (R0 = 1.25) -> Day-120 late finalization
        // with real perf-fee mint (dropping R 1.25 -> ~1.20) + partial post-expiry yield lifting live R to 1.23!
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 2_000);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);

            _setImpairments(4_000_000e18, 4_000_000e18);
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24); // R: 1.00 -> 1.20
            yn.checkpoint();

            // Performing yield lifts R: 1.20 -> 1.25 while I_p still defers perf fee
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), 1.25e18, 1e24));
            yn.checkpoint();
            uint256 rDay89 = susdfr.currentExchangeRate(); // 1.25
            int256 accDay89 = yn.accNetYieldPerShare();

            // Late Day-120 finalization: cure unlocks real 20% perf fee (minting real fee shares!), then partial post-expiry yield lifts live R to 1.245
            vm.warp(yn.programEndsAt() + 30 days);
            _setImpairments(0, 0);
            susdfr.accrueFees();
            uint256 rAfterFeeOnly = susdfr.currentExchangeRate();
            assertLt(rAfterFeeOnly, rDay89 - 5e15, "real perf fee shares minted");
            uint256 rTarget = rAfterFeeOnly + (rDay89 - rAfterFeeOnly) / 2;
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), rTarget, 1e24));

            yn.checkpoint();
            uint256 liveRateAfterCheck = susdfr.currentExchangeRate();
            assertGt(liveRateAfterCheck, rAfterFeeOnly, "post-expiry yield kept live rate strictly above fee-only floor");
            assertEq(
                yn.finalRateAtProgramEnd(),
                liveRateAfterCheck,
                "CRV-YN42-05(2): R2-02 floor clamp applies unconditionally (zero post-expiry perf-fee undercut!)"
            );
            assertGe(
                yn.accNetYieldPerShare(),
                accDay89 - int256(rDay89 - liveRateAfterCheck) - 1e6,
                "accNetYieldPerShare never undercut below live obs.realizedRate"
            );
        }
    }

    /// @notice Inverts R2-NEW-01 [HIGH]:
    ///         Multiplicative scaling of the un-inflated loss anchor (`sim.lastRealizedRate`) by
    ///         `appliedFeeRetRay / RAY` (and `rDeflated / rAfterFees`) guarantees:
    ///         (1) Mainnet default 10% perf fee after cured high exit uplift never over-reduces `lastRate` or
    ///             suppresses a subsequent burnLoss;
    ///         (2) 20% perf fee cap after high exit uplift NEVER clamps `lastRate` to 0 (catches -99% burnLoss);
    ///         (3) 200 bps management fee + 95% conservative queue exit + d = 50% ADR-0022 default realization
    ///             yields EXACT `lossScaleWad == 0.500000` (0 bps error, zero +162 bps under-slash!).
    function testFix_R2_NEW01_multiplicativeLossAnchorUnderHighExitUpliftAndFees() public {
        // Trace 1: 10% mainnet default perf fee unlocked under AssessedImpairmentSource.setAssessment(0)
        // while underlying DefaultManager still holds the unresolved default (anchor stays un-rebased) ->
        // linear subtraction would have dropped lastRate from 2.00 -> 0.95 (suppressing burnLoss to 1.50!),
        // whereas multiplicative scaling keeps lastRate = 1.90 and catches the burnLoss cleanly!
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 1_000); // 10% perf fee
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 95_000_000e18, 95_000_000e24);
            _depositYn(alice, 5_000_000e6); // A = 100M, S = 100M, R = 1.00

            _setImpairments(50_000_000e18, 50_000_000e18); // C = 0.50
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            susdfr.setImpairmentSource(address(assessed));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 95_000_000e24); // A = 52.5M, S = 5M, R = 10.50, HWM = 10.50
            yn.checkpoint();
            assertEq(yn.lastRate(), 1e18, "anchor uninflated before yield/perf fee");

            // Performing yield lifts R: 10.50 -> 21.00 while perfFeeImpairment defers perf fee
            _setImpairments(0, 60_000_000e18);
            susdfr.setTotalAssets(105_000_000e18); // R ~= 21.00
            yn.checkpoint();
            uint256 anchorBefore = yn.lastRate();
            assertApproxEqAbs(anchorBefore, 2e18, 1e12, "Trace 1: anchor scaled multiplicatively with performing yield (1.00 -> ~2.00)");
            uint256 rBeforeFee = susdfr.currentExchangeRate(); // ~21.00

            // Temporary zero assessment unlocks 10% perf fee while underlying baseSource still holds impairment
            assessed.setAssessmentZero(true);
            susdfr.setImpairments(0, 0);
            susdfr.accrueFees();
            yn.checkpoint();
            uint256 rAfterFee = susdfr.currentExchangeRate(); // ~19.95
            assertGt(rBeforeFee - rAfterFee, 1.00e18, "Trace 1: real 10% perf fee minted (feeDrag ~1.05)");
            uint256 expectedAnchor = Math.mulDiv(anchorBefore, rAfterFee, rBeforeFee, Math.Rounding.Floor); // ~1.90
            assertApproxEqAbs(yn.lastRate(), expectedAnchor, 1e6, "Trace 1: multiplicative anchor = ~1.90 (NOT ~0.95)");

            // Subsequent burnLoss drops R to 1.50 (< 1.90, but > 0.95 where linear subtraction suppressed it!)
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), 1.50e18, 1e24));
            impSource.set(0, 0);
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "Trace 1: burnLoss to 1.50 caught (never suppressed!)");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                Math.mulDiv(1e18, 1.50e18, expectedAnchor),
                1e6,
                "Trace 1: exact multiplicative lossScale"
            );
        }

        // Trace 2: 20% perf fee cap + high uplift (feeDrag = 2.10 > lastRate = 2.00!) ->
        // linear subtraction clamped lastRate -> 0 (suppressing -99% burnLoss!), multiplicative keeps 1.80!
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 2_000); // 20% perf fee cap
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 95_000_000e18, 95_000_000e24);
            _depositYn(alice, 5_000_000e6);

            _setImpairments(50_000_000e18, 50_000_000e18);
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            susdfr.setImpairmentSource(address(assessed));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 95_000_000e24); // R = 10.50
            yn.checkpoint();

            _setImpairments(0, 60_000_000e18);
            susdfr.setTotalAssets(105_000_000e18); // R = 21.00, lastRate = 2.00
            yn.checkpoint();
            uint256 anchorBefore = yn.lastRate(); // 2.00
            uint256 rBeforeFee = susdfr.currentExchangeRate(); // 21.00

            assessed.setAssessmentZero(true);
            susdfr.setImpairments(0, 0);
            susdfr.accrueFees(); // feeDrag = 2.10 > anchorBefore = 2.00! Linear subtraction clamped lastRate -> 0!
            yn.checkpoint();
            uint256 rAfterFee = susdfr.currentExchangeRate(); // 18.90
            assertGt(rBeforeFee - rAfterFee, anchorBefore, "Trace 2: live r0-scaled feeDrag strictly exceeds pre-fee lastRate");
            assertApproxEqAbs(
                yn.lastRate(),
                Math.mulDiv(anchorBefore, rAfterFee, rBeforeFee, Math.Rounding.Floor),
                1e6,
                "Trace 2: multiplicative anchor = 1.80 (NEVER clamps to 0!)"
            );
            assertGt(yn.lastRate(), 1.75e18, "Trace 2: multiplicative anchor strictly positive");

            // -99% burnLoss (R -> 0.18) MUST be caught and slash lossScaleWad to 0.10!
            susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), 0.18e18, 1e24));
            impSource.set(0, 0);
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 1, "Trace 2: -99% burnLoss caught (zero suppression!)");
            assertApproxEqAbs(yn.lossScaleWad(), 0.10e18, 1e12, "Trace 2: exact 0.10 lossScale slash applied");
        }

        // Trace 3: 200 bps mgmt fee + 95% conservative queue exit + d = 50% ADR-0022 default -> EXACT 0.500000 (0 bps error!)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(200, 0); // 200 bps mgmt fee cap
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 95_000_000e18, 95_000_000e24);
            _depositYn(alice, 5_000_000e6); // A = 100M, S = 100M, R = 1.00

            _setImpairments(50_000_000e18, 50_000_000e18); // d = 50%, C = 0.50
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 95_000_000e24); // A = 52.5M, S = 5M, R = 10.50, C = 0.50
            yn.checkpoint();

            // 90 days of 200 bps management fee dilutes shares while impaired
            vm.warp(block.timestamp + 89 days);
            susdfr.accrueFeesWithMgmt(89 days);
            yn.checkpoint();

            // Full $50M ADR-0022 default realization (A: 52.5M -> 2.5M, I_s -> 0)
            susdfr.setTotalAssets(2_500_000e18);
            _setImpairments(0, 0);
            yn.checkpoint();

            assertEq(yn.lossEventCount(), 1, "Trace 3: ADR-0022 default realized cleanly");
            assertApproxEqAbs(
                yn.lossScaleWad(),
                0.50e18,
                1e12,
                "Trace 3: EXACT 1 - d = 0.500000 (0 bps error under 200 bps mgmt fee + 95% exit!)"
            );
        }
    }

    /// @notice Inverts ALL 4 Corrovera Fix-Check #4 CRV-YN43-01 PoCs [HIGH] + Stage-2 wrapper + backstop top-up:
    ///         (01a) q=50%, d=20%, AssessedImpairmentSource.setAssessment(0): $100 deposit REVERTS YN_SeniorImpairmentActive;
    ///               subsequent default slashes exact 0.8000 (NOT 0.6667);
    ///         (01b) q=80%, d=20%, AssessedImpairmentSource.setAssessment(0): $100 deposit REVERTS;
    ///               subsequent default slashes exact 0.8000 (NOT 0.4444);
    ///         (01c) q=80%, 50% recovery (R=1.30), AssessedImpairmentSource.setAssessment(0): $100 deposit REVERTS;
    ///               recovery fires ZERO false LossEvent (lossScaleWad == 1.0000) and then rebases deterministically to 1.30;
    ///         (01d) Post-genuine-cure deterministic rebase in checkpoint(): Sylva $100 deposit CANNOT toggle incumbent
    ///               lossScaleWad (0 bps delta with or without $100 deposit!);
    ///         (01e) Stage-2 ConservativeExitImpairmentSource (`base()`/`assessed()`) + junior backstop top-up (`I_s=0, I_p>0`
    ///               with prior carry) blocks deposit cleanly until full cure!
    function testFix_CRV_YN43_01_assessedZeroOverrideAndPostCureToggleClosed() public {
        // 01a: q=50%, d=20%, setAssessment(0) -> $100 deposit REVERTS, default slashes exact 0.8000 (not 0.6667)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);

            _setImpairments(4_000_000e18, 4_000_000e18); // d=20%
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            susdfr.setImpairmentSource(address(assessed));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24); // q=50%, R -> 1.20
            yn.checkpoint();

            // Routine governance setAssessment(0) override while DefaultManager (impSource) still holds $4M!
            assessed.setAssessmentZero(true);
            susdfr.setImpairments(0, 0);
            yn.checkpoint();
            assertEq(yn.lastRate(), 1e18, "01a: checkpoint refuses rebase while baseSource holds $4M default");

            // Sylva $100 deposit MUST revert YN_SeniorImpairmentActive!
            usdc.mint(sylva, 100e6);
            vm.startPrank(sylva);
            usdc.approve(address(yn), 100e6);
            vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
            yn.deposit(100e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            // Default realizes: A = 12M - 4M = 8M, S = 10M, R = 0.80
            susdfr.setTotalAssets(8_000_000e18);
            impSource.set(0, 0);
            yn.checkpoint();
            assertApproxEqAbs(yn.lossScaleWad(), 0.80e18, 1e12, "01a: EXACT 0.8000 lossScaleWad (NOT 0.6667!)");
        }

        // 01b: q=80%, d=20%, setAssessment(0) -> $100 deposit REVERTS, default slashes exact 0.8000 (not 0.4444)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 16_000_000e18, 16_000_000e24);
            _depositYn(alice, 4_000_000e6);

            _setImpairments(4_000_000e18, 4_000_000e18); // d=20%
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            susdfr.setImpairmentSource(address(assessed));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 16_000_000e24); // q=80%, R -> 1.80
            yn.checkpoint();

            assessed.setAssessmentZero(true);
            susdfr.setImpairments(0, 0);

            usdc.mint(bob, 100e6);
            vm.startPrank(bob);
            usdc.approve(address(yn), 100e6);
            vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
            yn.deposit(100e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            susdfr.setTotalAssets(3_200_000e18); // 7.2M - 4M = 3.2M, S = 4M -> R = 0.80
            impSource.set(0, 0);
            yn.checkpoint();
            assertApproxEqAbs(yn.lossScaleWad(), 0.80e18, 1e12, "01b: EXACT 0.8000 lossScaleWad (NOT 0.4444!)");
        }

        // 01c: q=80%, 50% recovery (R=1.30), setAssessment(0) -> $100 deposit REVERTS, ZERO false LossEvent + post-recovery rebase
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 16_000_000e18, 16_000_000e24);
            _depositYn(alice, 4_000_000e6);

            _setImpairments(4_000_000e18, 4_000_000e18);
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            susdfr.setImpairmentSource(address(assessed));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 16_000_000e24); // R -> 1.80
            yn.checkpoint();

            assessed.setAssessmentZero(true);
            susdfr.setImpairments(0, 0);

            usdc.mint(sylva, 100e6);
            vm.startPrank(sylva);
            usdc.approve(address(yn), 100e6);
            vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
            yn.deposit(100e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            // 50% workout recovery: -$2M burnLoss -> A = 5.2M, S = 4M, R = 1.30, underlying clears to 0
            susdfr.setTotalAssets(5_200_000e18);
            impSource.set(0, 0);
            yn.checkpoint();
            assertEq(yn.lossEventCount(), 0, "01c: ZERO false LossEvent on +30% partial recovery!");
            assertEq(yn.lossScaleWad(), 1e18, "01c: exact 1.0000 lossScaleWad preserved!");
            assertApproxEqAbs(yn.lastRate(), 1.30e18, 1e12, "01c: anchor deterministically rebased to 1.30 post-workout!");
        }

        // 01d: Post-genuine-cure deterministic rebase -> $100 deposit has ZERO toggle effect (0 bps delta!)
        {
            uint256 scaleWithoutDeposit;
            uint256 scaleWithDeposit;
            for (uint256 mode = 0; mode < 2; ++mode) {
                _deployStack(50_000_000e6);
                susdfr.setFees(0, 0);
                _fundSylva(2_000_000e6);
                susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
                _depositYn(alice, 10_000_000e6);

                _setImpairments(4_000_000e18, 4_000_000e18);
                yn.checkpoint();
                susdfr.queueRedeemExit(whale, 10_000_000e24); // R = 1.20
                yn.checkpoint();

                // Genuine cure (both senior and perf impairment clear completely)
                _setImpairments(0, 0);
                yn.checkpoint();
                assertApproxEqAbs(yn.lastRate(), 1.20e18, 1e12, "01d: deterministic rebase on genuine cure before any deposit");

                if (mode == 1) {
                    _depositYn(sylva, 100e6);
                }

                // Subsequent unrelated -15.83% default (R: 1.20 -> 1.01)
                susdfr.setTotalAssets(Math.mulDiv(susdfr.totalSupply(), 1.01e18, 1e24));
                yn.checkpoint();
                if (mode == 0) scaleWithoutDeposit = yn.lossScaleWad();
                else scaleWithDeposit = yn.lossScaleWad();
            }
            assertApproxEqAbs(
                scaleWithoutDeposit,
                scaleWithDeposit,
                1e6,
                "01d: ZERO Sylva $100 toggle - identical lossScaleWad with or without deposit!"
            );
            assertApproxEqAbs(scaleWithoutDeposit, Math.mulDiv(1e18, 1.01e18, 1.20e18), 1e12);
        }

        // 01e: Stage-2 ConservativeExitImpairmentSource (`base()`/`assessed()`) + junior backstop top-up (`I_s=0, I_p>0`)
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);

            _setImpairments(4_000_000e18, 4_000_000e18);
            MockAssessedImpairmentWrapper assessed = new MockAssessedImpairmentWrapper(impSource);
            MockConservativeExitWrapper stage2 = new MockConservativeExitWrapper(impSource, assessed);
            susdfr.setImpairmentSource(address(stage2));
            yn.checkpoint();
            susdfr.queueRedeemExit(whale, 10_000_000e24); // R = 1.20
            yn.checkpoint();

            // Junior backstop top-up drops base senior impairment to 0 while base perfFeeImpairment stays $4M!
            _setImpairments(0, 4_000_000e18);
            assessed.setAssessmentZero(true);
            yn.checkpoint();
            assertEq(yn.lastRate(), 1e18, "01e: Stage-2 wrapper refuses rebase while base perfFeeImpairment > 0");

            // Bob cannot enter while carry remains un-rebased under active perfFeeImpairment!
            usdc.mint(bob, 100e6);
            vm.startPrank(bob);
            usdc.approve(address(yn), 100e6);
            vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
            yn.deposit(100e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            // Once underlying workout fully cures (`I_s = 0, I_p = 0`), checkpoint rebases cleanly and Bob can deposit!
            _setImpairments(0, 0);
            yn.checkpoint();
            assertApproxEqAbs(yn.lastRate(), 1.20e18, 1e12, "01e: full cure rebases cleanly on Stage-2 wrapper");
            _depositYn(bob, 100e6);
        }

        // 01f (ADV-V44-SOL-01): Ordinary unimpaired par exit rounding dust (`<= 1e6` wei) under junior-covered
        // `I_s == 0, I_p > 0` heals cleanly on checkpoint and NEVER DoSes `deposit()`!
        {
            _deployStack(50_000_000e6);
            susdfr.setFees(0, 0);
            _fundSylva(2_000_000e6);
            susdfr.seed(whale, 10_000_000e18, 10_000_000e24);
            _depositYn(alice, 10_000_000e6);

            // Junior-covered loan: pendingSeniorImpairment == 0, performanceFeeImpairment == $5M
            _setImpairments(0, 5_000_000e18);
            yn.checkpoint();

            // Simulate VaultAccrualLib double-Ceil rounding dust (`+96` RAY on unimpaired par exit)
            susdfr.queueRedeemExit(whale, 10e24);
            yn.checkpoint();
            assertEq(yn.lastRate(), susdfr.currentExchangeRate(), "ADV-V44-SOL-01: <=1e6 rounding dust healed when hasUnderlyingSenior == false");
            uint256 bobSh = _depositYn(bob, 1_000e6);
            assertGt(bobSh, 0, "ADV-V44-SOL-01: deposit succeeds cleanly under junior-covered I_p > 0 after par exit!");
        }
    }
}

/// @notice Multi-user (pre-carry Alice + post-cure Bob) randomized handler exercising exit-forfeiture uplifts,
///         impairment cures, post-cure Bob entry, management/performance fees, real Layer-3 burnLosses, and surplus
///         settlements to prove v4.3 closes CRV-YN42-01..03 across arbitrary randomized interleavings!
contract MultiUserCarryHandler is Test {
    MockUSDC6 public usdc;
    MockUSDfr18 public usdfr;
    CanonicalFeeParitySusdfr24 public susdfr;
    MockYnImpairmentSource public impSource;
    YieldNetworkVault public yn;
    address public alice;
    address public bob;
    address public whale;
    bool public bobDeposited;

    constructor(
        MockUSDC6 usdc_,
        MockUSDfr18 usdfr_,
        CanonicalFeeParitySusdfr24 susdfr_,
        MockYnImpairmentSource impSource_,
        YieldNetworkVault yn_,
        address alice_,
        address bob_,
        address whale_
    ) {
        usdc = usdc_;
        usdfr = usdfr_;
        susdfr = susdfr_;
        impSource = impSource_;
        yn = yn_;
        alice = alice_;
        bob = bob_;
        whale = whale_;
    }

    function actYieldAndFees(uint256 dtRaw, uint256 yieldBpsRaw, bool doCheckpoint) external {
        if (yn.programFinalized()) return;
        uint256 dt = bound(dtRaw, 1 hours, 5 days);
        vm.warp(block.timestamp + dt);
        uint256 yieldBps = bound(yieldBpsRaw, 0, 150);
        uint256 cur = susdfr.totalAssetsVal();
        susdfr.setTotalAssets(cur + Math.mulDiv(cur, yieldBps, 10_000));
        if (susdfr.managementFeeBps() > 0) {
            susdfr.accrueFeesWithMgmt(dt);
        } else {
            susdfr.accrueFees();
        }
        if (doCheckpoint) yn.checkpoint();
    }

    function actImpairExitAndCure(uint256 impBpsRaw, uint256 exitFracRaw, bool cureAfter) external {
        if (yn.programFinalized()) return;
        uint256 cur = susdfr.totalAssetsVal();
        uint256 imp = Math.mulDiv(cur, bound(impBpsRaw, 200, 2_000), 10_000);
        susdfr.setImpairments(imp, imp);
        impSource.set(imp, imp);
        yn.checkpoint();

        uint256 whaleBal = susdfr.balanceOf(whale);
        if (whaleBal > 100_000e24) {
            uint256 exitSh = Math.mulDiv(whaleBal, bound(exitFracRaw, 500, 2_500), 10_000);
            if (exitSh > 0 && susdfr.totalSupply() > exitSh + 1_000_000e24) {
                susdfr.queueRedeemExit(whale, exitSh);
                yn.checkpoint();
            }
        }
        if (cureAfter) {
            susdfr.setImpairments(0, 0);
            impSource.set(0, 0);
            yn.checkpoint();
        }
    }

    function actBobPostCureDeposit(uint256 amtRaw) external {
        if (yn.programFinalized() || bobDeposited) return;
        if (impSource.pendingSeniorImpairment() > 0) return;
        if (susdfr.previewRedeem(1e24) < susdfr.currentExchangeRate()) return;
        uint256 amt = bound(amtRaw, 100_000e6, 5_000_000e6);
        usdc.mint(bob, amt);
        vm.startPrank(bob);
        usdc.approve(address(yn), amt);
        yn.deposit(amt, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        bobDeposited = true;
    }

    function actBurnLoss(uint256 lossBpsRaw) external {
        if (yn.programFinalized()) return;
        uint256 cur = susdfr.totalAssetsVal();
        if (cur < 2_000_000e18) return;
        uint256 bps = bound(lossBpsRaw, 100, 2_500); // 1%..25% real Layer-3 credit default
        susdfr.setTotalAssets(cur - Math.mulDiv(cur, bps, 10_000));
        susdfr.setImpairments(0, 0);
        impSource.set(0, 0);
        yn.checkpoint();
    }

    function actMutateFees(uint256 perfRaw, uint256 mgmtRaw) external {
        if (yn.programFinalized()) return;
        susdfr.setPerformanceFee(uint16(bound(perfRaw, 0, 2_000)));
        susdfr.setManagementFee(uint16(bound(mgmtRaw, 0, 200)));
    }

    function actCheckpoint() external {
        if (yn.programFinalized()) return;
        yn.checkpoint();
    }
}

/// @notice Multi-user v4.3 randomized invariant proving zero carry split-brain, zero surplus over-confiscation,
///         zero underwater basis confiscation, and share solvency across both pre-carry Alice and post-cure Bob!
contract YieldNetworkVaultMultiUserCarryInvariantTest is StdInvariant, Test {
    YieldNetworkVault internal yn;
    CanonicalFeeParitySusdfr24 internal susdfr;
    MultiUserCarryHandler internal handler;
    address internal alice = makeAddr("muAlice");
    address internal bob = makeAddr("muBob");
    address internal whale = makeAddr("muWhale");

    function setUp() public {
        vm.warp(1_800_000_000);
        MockUSDC6 usdc = new MockUSDC6();
        MockUSDfr18 usdfr = new MockUSDfr18();
        MockComplianceRegistry compliance = new MockComplianceRegistry();
        MockReserveManager reserves = new MockReserveManager(address(usdc));
        MockController controller = new MockController(usdc, usdfr, compliance, reserves);
        susdfr = new CanonicalFeeParitySusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        susdfr.setFees(50, 1_000);
        MockYnImpairmentSource impSource = new MockYnImpairmentSource();
        susdfr.setImpairmentSource(address(impSource));
        CanonicalFeeParityQueue queue = new CanonicalFeeParityQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));
        susdfr.seed(whale, 10_000_000e18, 10_000_000e24);

        yn = new YieldNetworkVault(
            makeAddr("muAdmin"),
            makeAddr("muGuard"),
            makeAddr("muComp"),
            makeAddr("muSylva"),
            makeAddr("muTreas"),
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            50_000_000e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);

        usdc.mint(alice, 5_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(yn), 5_000_000e6);
        yn.deposit(5_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        handler = new MultiUserCarryHandler(usdc, usdfr, susdfr, impSource, yn, alice, bob, whale);
        targetContract(address(handler));
    }

    function invariant_zeroOverConfiscationAndZeroUnderwaterBasisSkimForAllUsers() public view {
        uint256 liveRate = susdfr.currentExchangeRate();
        address[2] memory usersArr = [alice, bob];
        for (uint256 i = 0; i < 2; ++i) {
            address acct = usersArr[i];
            (uint256 activeSh, , uint256 basis18, , , , , , , , , ) = yn.users(acct);
            if (activeSh == 0) continue;
            (, uint256 pendSh, , uint256 pendUsdfr, , , ) = yn.previewUserFixedTerm(acct);
            uint256 skimmedLiveVal = Math.mulDiv(pendSh, liveRate, 1e24);
            // CRV-YN42-01B: Skimmed shares at live NAV must NEVER exceed capped USDfr surplus (+1e12 dust)
            assertLe(skimmedLiveVal, pendUsdfr + 1e12, "ZERO excess share confiscation on any user!");
            // CRV-YN42-05(1): If user is underwater at live NAV, pending surplus shares MUST be 0!
            uint256 livePosVal = Math.mulDiv(activeSh, liveRate, 1e24);
            if (livePosVal <= basis18) {
                assertEq(pendSh, 0, "ZERO underwater basis confiscation!");
            } else {
                assertLe(skimmedLiveVal, (livePosVal - basis18) + 1e12, "surplus strictly bounded by live profit!");
            }
        }
    }

    function invariant_shareAccountingSolvencyMultiUser() public view {
        assertGe(susdfr.balanceOf(address(yn)), yn.totalActiveShares() + yn.claimableSurplusShares());
    }
}

/// @notice Configurable raw-dispatch impairment source double for testing v4.5 fail-closed BFS graph walking.
contract ConfigurableImpairmentNode {
    enum ReplyMode {
        Absent,
        Word,
        RevertWithReason,
        EmptySuccess,
        TwoWords
    }

    mapping(bytes4 => ReplyMode) internal _mode;
    mapping(bytes4 => uint256) internal _word;

    bytes4 internal constant SEL_SENIOR = bytes4(keccak256("pendingSeniorImpairment()"));
    bytes4 internal constant SEL_PERF = bytes4(keccak256("performanceFeeImpairment()"));

    constructor(uint256 seniorImp, uint256 perfImp) {
        _mode[SEL_SENIOR] = ReplyMode.Word;
        _word[SEL_SENIOR] = seniorImp;
        _mode[SEL_PERF] = ReplyMode.Word;
        _word[SEL_PERF] = perfImp;
    }

    function setReply(bytes4 sel, ReplyMode mode, uint256 word) external {
        _mode[sel] = mode;
        _word[sel] = word;
    }

    fallback() external {
        bytes4 sel;
        assembly {
            sel := calldataload(0)
        }
        ReplyMode m = _mode[sel];
        if (m == ReplyMode.Absent) {
            assembly {
                revert(0, 0)
            }
        }
        if (m == ReplyMode.RevertWithReason) {
            revert("node_getter_failed");
        }
        if (m == ReplyMode.EmptySuccess) {
            assembly {
                return(0, 0)
            }
        }
        uint256 w = _word[sel];
        if (m == ReplyMode.TwoWords) {
            assembly {
                mstore(0x00, w)
                mstore(0x20, 0)
                return(0x00, 0x40)
            }
        }
        assembly {
            mstore(0x00, w)
            return(0x00, 0x20)
        }
    }
}

/// @notice v4.5 fail-closed BFS wrapper-walk, unwired-source carry protection, and owner-confirmed design tests.
contract CorroveraYnV45FailClosedWalkTest is Test {
    bytes4 internal constant SEL_BASE_SOURCE = bytes4(keccak256("baseSource()"));
    bytes4 internal constant SEL_BASE = bytes4(keccak256("base()"));
    bytes4 internal constant SEL_ASSESSED = bytes4(keccak256("assessed()"));

    MockUSDC6 internal usdc;
    MockUSDfr18 internal usdfr;
    MockComplianceRegistry internal compliance;
    MockReserveManager internal reserves;
    MockController internal controller;
    CanonicalFeeParitySusdfr24 internal susdfr;
    CanonicalFeeParityQueue internal queue;
    MockYnImpairmentSource internal baseImp;
    YieldNetworkVault internal yn;

    address internal alice = makeAddr("v45Alice");
    address internal bob = makeAddr("v45Bob");
    address internal whale = makeAddr("v45Whale");
    address internal stranger = makeAddr("v45Stranger");

    function _setupCarryScenario() internal {
        vm.warp(1_800_000_000);
        usdc = new MockUSDC6();
        usdfr = new MockUSDfr18();
        compliance = new MockComplianceRegistry();
        reserves = new MockReserveManager(address(usdc));
        controller = new MockController(usdc, usdfr, compliance, reserves);
        susdfr = new CanonicalFeeParitySusdfr24(usdfr);
        susdfr.setAccrualReserve(address(reserves));
        susdfr.setFees(0, 0);
        baseImp = new MockYnImpairmentSource();
        susdfr.setImpairmentSource(address(baseImp));
        queue = new CanonicalFeeParityQueue(susdfr, usdfr);
        susdfr.setRedemptionQueue(address(queue));
        susdfr.seed(whale, 10_000_000e18, 10_000_000e24);

        yn = new YieldNetworkVault(
            makeAddr("v45Admin"),
            makeAddr("v45Guard"),
            makeAddr("v45Comp"),
            makeAddr("v45Sylva"),
            makeAddr("v45Treas"),
            address(usdc),
            address(usdfr),
            address(susdfr),
            address(controller),
            address(queue),
            address(compliance),
            50_000_000e6
        );
        compliance.setAllowed(address(yn), true);
        compliance.setProtocolExempt(address(yn), true);

        usdc.mint(alice, 10_000_000e6);
        vm.startPrank(alice);
        usdc.approve(address(yn), 10_000_000e6);
        yn.deposit(10_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Trigger conservative exit under senior impairment to create 1.00 -> 1.20 un-rebased carry.
        baseImp.set(4_000_000e18, 4_000_000e18);
        susdfr.setImpairments(4_000_000e18, 4_000_000e18);
        yn.checkpoint();
        susdfr.queueRedeemExit(whale, 10_000_000e24);
        yn.checkpoint();
        assertEq(yn.lastRate(), 1e18, "anchor stays un-inflated at 1.00");
        assertApproxEqRel(susdfr.currentExchangeRate(), 1.20e18, 1e12, "live rate lifted to 1.20");
    }

    function _assertFailsClosedOnWrapper(address wrapper) internal {
        susdfr.setImpairmentSource(wrapper);
        susdfr.setImpairments(0, 0);
        vm.prank(stranger);
        yn.checkpoint();
        assertEq(yn.lastRate(), 1e18, "fail-closed: checkpoint MUST NOT rebase un-inflated anchor");

        usdc.mint(bob, 100e6);
        vm.startPrank(bob);
        usdc.approve(address(yn), 100e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _link(ConfigurableImpairmentNode src, bytes4 sel, address dst) internal {
        src.setReply(sel, ConfigurableImpairmentNode.ReplyMode.Word, uint256(uint160(dst)));
    }

    function testFix_V45_wrapperWalkFailClosed_revertingAndMalformedLinks() public {
        // 1. baseSource() reverts with reason
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            w.setReply(SEL_BASE_SOURCE, ConfigurableImpairmentNode.ReplyMode.RevertWithReason, 0);
            _assertFailsClosedOnWrapper(address(w));
        }
        // 2. base() reverts with reason
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            w.setReply(SEL_BASE, ConfigurableImpairmentNode.ReplyMode.RevertWithReason, 0);
            _assertFailsClosedOnWrapper(address(w));
        }
        // 3. base() clean, assessed() reverts with reason
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode cleanBase = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            _link(w, SEL_BASE, address(cleanBase));
            w.setReply(SEL_ASSESSED, ConfigurableImpairmentNode.ReplyMode.RevertWithReason, 0);
            _assertFailsClosedOnWrapper(address(w));
        }
        // 4. 64-byte link reply
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            w.setReply(SEL_BASE_SOURCE, ConfigurableImpairmentNode.ReplyMode.TwoWords, uint256(uint160(address(hidden))));
            _assertFailsClosedOnWrapper(address(w));
        }
        // 5. Dirty upper 96 bits in address word
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            w.setReply(
                SEL_BASE_SOURCE,
                ConfigurableImpairmentNode.ReplyMode.Word,
                uint256(uint160(address(hidden))) | (uint256(1) << 200)
            );
            _assertFailsClosedOnWrapper(address(w));
        }
        // 6. Empty 0-byte success return on link getter
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            w.setReply(SEL_BASE_SOURCE, ConfigurableImpairmentNode.ReplyMode.EmptySuccess, 0);
            _assertFailsClosedOnWrapper(address(w));
        }
    }

    function testFix_V45_wrapperWalkFailClosed_deepChainsDualGettersCyclesAndOverflow() public {
        // 1. 4-source chain W1 -> W2 -> W3 -> hidden (previously truncated at depth 3)
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode w3 = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode w2 = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode w1 = new ConfigurableImpairmentNode(0, 0);
            _link(w3, SEL_BASE_SOURCE, address(hidden));
            _link(w2, SEL_BASE_SOURCE, address(w3));
            _link(w1, SEL_BASE_SOURCE, address(w2));
            _assertFailsClosedOnWrapper(address(w1));
        }
        // 2. 9-node chain exceeds MAX_IMPAIRMENT_NODES (8) -> MUST fail closed on overflow!
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode tail = new ConfigurableImpairmentNode(0, 0);
            address next = address(tail);
            for (uint256 i = 0; i < 8; ++i) {
                ConfigurableImpairmentNode n = new ConfigurableImpairmentNode(0, 0);
                _link(n, SEL_BASE_SOURCE, next);
                next = address(n);
            }
            _assertFailsClosedOnWrapper(next);
        }
        // 3. Dual getters: baseSource() -> clean, base() -> hidden
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode clean = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            _link(w, SEL_BASE_SOURCE, address(clean));
            _link(w, SEL_BASE, address(hidden));
            _assertFailsClosedOnWrapper(address(w));
        }
        // 4. Mutual cycle A <-> B with B.base() -> hidden
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode a = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode b = new ConfigurableImpairmentNode(0, 0);
            _link(a, SEL_BASE_SOURCE, address(b));
            _link(b, SEL_BASE_SOURCE, address(a));
            _link(b, SEL_BASE, address(hidden));
            _assertFailsClosedOnWrapper(address(a));
        }
        // 5. 2-hop assessed() chain W.assessed() -> A1 -> A2 -> hidden
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode hidden = new ConfigurableImpairmentNode(4_000_000e18, 4_000_000e18);
            ConfigurableImpairmentNode a2 = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode a1 = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode w = new ConfigurableImpairmentNode(0, 0);
            _link(a2, SEL_BASE_SOURCE, address(hidden));
            _link(a1, SEL_BASE_SOURCE, address(a2));
            _link(w, SEL_ASSESSED, address(a1));
            _assertFailsClosedOnWrapper(address(w));
        }
        // 6. Clean mutual cycle A <-> B terminates cleanly and permits genuine-cure rebase
        {
            _setupCarryScenario();
            ConfigurableImpairmentNode a = new ConfigurableImpairmentNode(0, 0);
            ConfigurableImpairmentNode b = new ConfigurableImpairmentNode(0, 0);
            _link(a, SEL_BASE_SOURCE, address(b));
            _link(b, SEL_BASE_SOURCE, address(a));
            susdfr.setImpairmentSource(address(a));
            susdfr.setImpairments(0, 0);
            yn.checkpoint();
            assertEq(yn.lastRate(), susdfr.currentExchangeRate(), "clean cycle terminates and rebases cleanly");
        }
    }

    function testFix_V45_unwiredImpairmentSourceCannotRebaseCarryOrAllowDeposit() public {
        _setupCarryScenario();
        // Emergency clearUnreadableImpairmentSource() sets sUSDfr.impairmentSource() = address(0) while carry exists.
        susdfr.setImpairmentSource(address(0));
        susdfr.setImpairments(0, 0);

        vm.prank(stranger);
        yn.checkpoint();
        assertEq(yn.lastRate(), 1e18, "A31 fixed: unwired source MUST NOT rebase existing carry on checkpoint");

        usdc.mint(bob, 100e6);
        vm.startPrank(bob);
        usdc.approve(address(yn), 100e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Once a live clean impairment source is re-wired, checkpoint rebases and deposits reopen.
        ConfigurableImpairmentNode clean = new ConfigurableImpairmentNode(0, 0);
        susdfr.setImpairmentSource(address(clean));
        yn.checkpoint();
        assertEq(yn.lastRate(), susdfr.currentExchangeRate(), "re-wired clean source rebases cleanly");

        vm.startPrank(bob);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function testFix_V45_ownerConfirmedDesignPoints_postCureRebaseAndWithdrawalsOpenDuringCarryPause() public {
        // Design Point 1: genuine cure + checkpoint locks post-cure 1.20 NAV; later unrelated Loan #2 loss scores from 1.20.
        {
            _setupCarryScenario();
            baseImp.set(0, 0);
            susdfr.setImpairments(0, 0);
            yn.checkpoint();
            assertApproxEqRel(yn.lastRate(), 1.20e18, 1e12, "Design A: genuine cure locks 1.20 post-cure NAV");

            // Later unrelated Loan #2 defaults from 1.20 -> 1.01 (-15.83% drop on post-cure NAV)
            susdfr.setTotalAssets(10_100_000e18);
            yn.checkpoint();
            assertApproxEqRel(yn.lossScaleWad(), Math.mulDiv(1.01e18, 1e18, 1.20e18), 1e12, "Design A: exact 1.01/1.20");
        }
        // Design Point 2: real carry + remaining perf-fee mark pauses NEW deposits, while existing withdrawals remain open.
        {
            _setupCarryScenario();
            baseImp.set(0, 1_000_000e18);
            susdfr.setImpairments(0, 1_000_000e18);
            yn.checkpoint();
            assertEq(yn.lastRate(), 1e18, "carry stays un-rebased while perf-fee impairment remains");

            usdc.mint(bob, 1_000e6);
            vm.startPrank(bob);
            usdc.approve(address(yn), 1_000e6);
            vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
            yn.deposit(1_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            // Incumbent Alice can still request withdrawal normally with zero pause!
            vm.prank(alice);
            (uint256 reqId, uint256 sharesOut) = yn.requestWithdrawAll(1);
            assertGt(reqId, 0);
            assertGt(sharesOut, 0);
        }
    }
}
