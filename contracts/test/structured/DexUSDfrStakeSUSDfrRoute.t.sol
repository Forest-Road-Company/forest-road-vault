// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {BestExecutionRouter} from "../../src/structured/BestExecutionRouter.sol";
import {IDexSwapAdapter, ISUSDfrRoute, SUSDfrRouteKind} from "../../src/structured/interfaces/IBestExecutionRoute.sol";
import {DexUSDfrStakeSUSDfrRoute} from "../../src/structured/routes/DexUSDfrStakeSUSDfrRoute.sol";

contract MockTokenDec is ERC20 {
    uint8 internal immutable _dec;
    bool public paused;

    constructor(string memory name_, string memory symbol_, uint8 dec_) ERC20(name_, symbol_) {
        _dec = dec_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }

    function setPaused(bool p) external {
        paused = p;
    }
}

contract MockStakeSUSDfr is ERC20 {
    address public immutable asset;
    bool public paused;
    uint256 public sharePriceWad = 1.05e18; // 1 sUSDfr = 1.05 USDfr
    uint256 public maxDepositCap = type(uint256).max;
    uint256 public leaveResidualUsdfr;
    bool public revertPreview;

    constructor(address asset_) ERC20("Staked USDfr", "sUSDfr") {
        asset = asset_;
    }

    function decimals() public pure override returns (uint8) {
        return 24;
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function setMaxDepositCap(uint256 cap) external {
        maxDepositCap = cap;
    }

    function setLeaveResidualUsdfr(uint256 rem) external {
        leaveResidualUsdfr = rem;
    }

    function setRevertPreview(bool r) external {
        revertPreview = r;
    }

    function maxDeposit(address) external view returns (uint256) {
        return paused ? 0 : maxDepositCap;
    }

    function previewDeposit(uint256 assets) public view returns (uint256) {
        if (revertPreview) revert("preview_revert");
        // 18-dec USDfr -> 24-dec sUSDfr: assets * 1e6 * 1e18 / sharePriceWad
        return (assets * 1e24) / sharePriceWad;
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * sharePriceWad) / 1e24;
    }

    function deposit(uint256 assets, address receiver) external returns (uint256 shares) {
        require(!paused, "paused");
        uint256 pull = assets > leaveResidualUsdfr ? assets - leaveResidualUsdfr : 0;
        IERC20(asset).transferFrom(msg.sender, address(this), pull);
        shares = previewDeposit(pull);
        _mint(receiver, shares);
    }
}

contract MockUsdfrDexAdapter is IDexSwapAdapter {
    using SafeERC20 for IERC20;

    MockTokenDec public immutable usdc;
    MockTokenDec public immutable usdfr;
    address public authorizedCaller;
    uint256 public buyRateBps = 9_954; // 46 bps slip on USDC -> USDfr
    uint256 public sellRateBps = 10_037; // +37 bps premium on USDfr -> USDC
    bool public available = true;
    bool public revertQuote;
    uint256 public unspentInput;

    error MockAdapter_UnauthorizedCaller(address caller);

    constructor(MockTokenDec usdc_, MockTokenDec usdfr_) {
        usdc = usdc_;
        usdfr = usdfr_;
    }

    function bindCallerOnce(address caller) external {
        require(authorizedCaller == address(0), "already_bound");
        authorizedCaller = caller;
    }

    function setAuthorizedCallerForTest(address caller) external {
        authorizedCaller = caller;
    }

    function setRates(uint256 buyBps_, uint256 sellBps_) external {
        buyRateBps = buyBps_;
        sellRateBps = sellBps_;
    }

    function setAvailable(bool a) external {
        available = a;
    }

    function setRevertQuote(bool r) external {
        revertQuote = r;
    }

    function setUnspentInput(uint256 u) external {
        unspentInput = u;
    }

    function quoteExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata)
        external
        view
        override
        returns (uint256 expectedOut, bool avail)
    {
        if (revertQuote) revert("adapter_quote_revert");
        if (!available || amountIn == 0) return (0, false);
        if (tokenIn == address(usdc) && tokenOut == address(usdfr)) {
            expectedOut = (amountIn * 1e12 * buyRateBps) / 10_000;
            return (expectedOut, expectedOut > 0);
        }
        if (tokenIn == address(usdfr) && tokenOut == address(usdc)) {
            expectedOut = (amountIn * sellRateBps) / (10_000 * 1e12);
            return (expectedOut, expectedOut > 0);
        }
        return (0, false);
    }

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata
    ) external override returns (uint256 actualOut) {
        if (authorizedCaller == address(0) || msg.sender != authorizedCaller) {
            revert MockAdapter_UnauthorizedCaller(msg.sender);
        }
        uint256 pull = amountIn > unspentInput ? amountIn - unspentInput : 0;
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), pull);
        if (tokenIn == address(usdc) && tokenOut == address(usdfr)) {
            actualOut = (pull * 1e12 * buyRateBps) / 10_000;
            require(actualOut >= minAmountOut, "slip");
            usdfr.mint(recipient, actualOut);
        } else if (tokenIn == address(usdfr) && tokenOut == address(usdc)) {
            actualOut = (pull * sellRateBps) / (10_000 * 1e12);
            require(actualOut >= minAmountOut, "slip");
            usdc.mint(recipient, actualOut);
        } else {
            revert("bad_pair");
        }
    }
}

contract MockPrimaryRoute is ISUSDfrRoute {
    using SafeERC20 for IERC20;

    address public immutable override usdc;
    address public immutable override susdfr;
    address public immutable authorizedRouter;
    uint256 public mintCallCount;

    constructor(address usdc_, address susdfr_, address router_) {
        usdc = usdc_;
        susdfr = susdfr_;
        authorizedRouter = router_;
    }

    function routeKind() external pure override returns (SUSDfrRouteKind) {
        return SUSDfrRouteKind.PrimaryMint;
    }

    function quoteBuy(uint256 usdcIn, bytes calldata) external view override returns (uint256, bool) {
        if (usdcIn == 0) return (0, false);
        return (MockStakeSUSDfr(susdfr).previewDeposit(usdcIn * 1e12), true);
    }

    function executeBuy(uint256 usdcIn, uint256 minOut, address recipient, bytes calldata)
        external
        override
        returns (uint256 actualOut)
    {
        require(msg.sender == authorizedRouter, "auth");
        mintCallCount += 1;
        IERC20(usdc).safeTransferFrom(msg.sender, address(this), usdcIn);
        MockTokenDec usdfrToken = MockTokenDec(MockStakeSUSDfr(susdfr).asset());
        uint256 usdfrAmt = usdcIn * 1e12;
        usdfrToken.mint(address(this), usdfrAmt);
        usdfrToken.approve(susdfr, usdfrAmt);
        actualOut = MockStakeSUSDfr(susdfr).deposit(usdfrAmt, recipient);
        require(actualOut >= minOut, "slip");
    }

    function quoteSell(uint256, bytes calldata) external pure override returns (uint256, bool) {
        return (0, false);
    }

    function executeSell(uint256, uint256, address, bytes calldata) external pure override returns (uint256) {
        revert("async_only");
    }
}

contract DummyVault {}

contract DexUSDfrStakeSUSDfrRouteTest is Test {
    MockTokenDec internal usdc;
    MockTokenDec internal usdfr;
    MockTokenDec internal target;
    MockStakeSUSDfr internal susdfr;
    MockUsdfrDexAdapter internal adapter;
    BestExecutionRouter internal router;
    MockPrimaryRoute internal primaryRoute;
    DexUSDfrStakeSUSDfrRoute internal dexRoute;
    DummyVault internal vault;

    address internal admin = makeAddr("admin");
    address internal rogue = makeAddr("rogue");

    function setUp() public {
        usdc = new MockTokenDec("USDC", "USDC", 6);
        usdfr = new MockTokenDec("USDfr", "USDfr", 18);
        target = new MockTokenDec("QQQx", "QQQx", 18);
        susdfr = new MockStakeSUSDfr(address(usdfr));
        adapter = new MockUsdfrDexAdapter(usdc, usdfr);
        vault = new DummyVault();

        router = new BestExecutionRouter(admin, address(usdc), address(susdfr), address(target), 50);
        primaryRoute = new MockPrimaryRoute(address(usdc), address(susdfr), address(router));
        dexRoute = new DexUSDfrStakeSUSDfrRoute(
            address(usdc), address(usdfr), address(susdfr), address(adapter), address(router), address(vault)
        );
        adapter.bindCallerOnce(address(dexRoute));

        vm.startPrank(admin);
        router.bindVaultOnce(address(vault));
        router.addSUSDfrRoute(address(primaryRoute)); // index 0
        router.addSUSDfrRoute(address(dexRoute)); // index 1
        vm.stopPrank();
    }

    function test_constructorRejectsZeroNonContractAndAssetMismatch() public {
        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_ZeroAddress.selector);
        new DexUSDfrStakeSUSDfrRoute(
            address(0), address(usdfr), address(susdfr), address(adapter), address(router), address(vault)
        );

        vm.expectRevert(abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_NotAContract.selector, rogue));
        new DexUSDfrStakeSUSDfrRoute(
            address(usdc), address(usdfr), address(susdfr), address(adapter), address(router), rogue
        );

        MockStakeSUSDfr badSusdfr = new MockStakeSUSDfr(address(target));
        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_BindingMismatch.selector);
        new DexUSDfrStakeSUSDfrRoute(
            address(usdc), address(usdfr), address(badSusdfr), address(adapter), address(router), address(vault)
        );
    }

    function test_routeKindAndSellRejected() public {
        assertEq(uint256(dexRoute.routeKind()), uint256(SUSDfrRouteKind.SecondaryDex));
        (uint256 qSell, bool avail) = dexRoute.quoteSell(100e24, "");
        assertEq(qSell, 0);
        assertFalse(avail);
        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_AsyncUnstakeOnly.selector);
        dexRoute.executeSell(100e24, 1, address(vault), "");
    }

    function test_quoteBuyFailsClosedOnPauseMaxDepositAndAdapterErrors() public {
        (uint256 q0, bool a0) = dexRoute.quoteBuy(0, "");
        assertEq(q0, 0);
        assertFalse(a0);

        (uint256 qOk, bool aOk) = dexRoute.quoteBuy(10_000e6, "");
        assertTrue(aOk);
        assertGt(qOk, 0);

        usdfr.setPaused(true);
        (, bool aUsdfrP) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aUsdfrP);
        usdfr.setPaused(false);

        susdfr.setPaused(true);
        (, bool aSusdfrP) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aSusdfrP);
        susdfr.setPaused(false);

        susdfr.setMaxDepositCap(100e18);
        (, bool aCap) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aCap);
        susdfr.setMaxDepositCap(type(uint256).max);

        adapter.setRevertQuote(true);
        (, bool aRev) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aRev);
        adapter.setRevertQuote(false);

        adapter.setAvailable(false);
        (, bool aUnavail) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aUnavail);
        adapter.setAvailable(true);

        susdfr.setRevertPreview(true);
        (, bool aPrevRev) = dexRoute.quoteBuy(10_000e6, "");
        assertFalse(aPrevRev);
        susdfr.setRevertPreview(false);
    }

    function test_quoteUsdfrToUsdc_andExecuteUsdfrToUsdc_edgeCasesAndZeroAllowance() public {
        // quoteUsdfrToUsdc fail-closed cases
        (uint256 q0, bool a0) = dexRoute.quoteUsdfrToUsdc(0, "");
        assertEq(q0, 0);
        assertFalse(a0);

        usdfr.setPaused(true);
        (, bool aPaused) = dexRoute.quoteUsdfrToUsdc(1_000e18, "");
        assertFalse(aPaused);
        usdfr.setPaused(false);

        adapter.setRevertQuote(true);
        (, bool aRev) = dexRoute.quoteUsdfrToUsdc(1_000e18, "");
        assertFalse(aRev);
        adapter.setRevertQuote(false);

        adapter.setAvailable(false);
        (, bool aUnavail) = dexRoute.quoteUsdfrToUsdc(1_000e18, "");
        assertFalse(aUnavail);
        adapter.setAvailable(true);

        // executeUsdfrToUsdc input/recipient/slippage/unspent guards
        vm.startPrank(address(vault));
        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_ZeroAmount.selector);
        dexRoute.executeUsdfrToUsdc(0, 0, address(vault), "");

        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_InvalidRecipient.selector);
        dexRoute.executeUsdfrToUsdc(1_000e18, 0, address(0), "");

        vm.expectRevert(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_InvalidRecipient.selector);
        dexRoute.executeUsdfrToUsdc(1_000e18, 0, address(dexRoute), "");

        usdfr.mint(address(vault), 2_000e18);
        usdfr.approve(address(dexRoute), 2_000e18);
        vm.expectRevert(); // adapter/route slippage check
        dexRoute.executeUsdfrToUsdc(1_000e18, 1_100e6, address(vault), "");

        adapter.setUnspentInput(1e18);
        vm.expectRevert(
            abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_InputNotFullyConsumed.selector, 1e18)
        );
        dexRoute.executeUsdfrToUsdc(1_000e18, 1, address(vault), "");
        adapter.setUnspentInput(0);

        // Pre-donated USDC/USDfr on route stays untouched and post-call allowances are strictly zero
        usdc.mint(address(dexRoute), 777e6);
        usdfr.mint(address(dexRoute), 777e18);
        (uint256 qSell, bool qAvail) = dexRoute.quoteUsdfrToUsdc(1_000e18, "");
        assertTrue(qAvail);
        uint256 actualUsdc = dexRoute.executeUsdfrToUsdc(1_000e18, qSell, address(vault), "");
        vm.stopPrank();

        assertEq(actualUsdc, qSell);
        assertEq(usdc.balanceOf(address(dexRoute)), 777e6, "Pre-donated USDC must not be swept");
        assertEq(usdfr.balanceOf(address(dexRoute)), 777e18, "Pre-donated USDfr must not be swept");
        assertEq(usdfr.allowance(address(dexRoute), address(adapter)), 0, "Post-call USDfr adapter allowance == 0");
        assertEq(usdc.allowance(address(dexRoute), address(adapter)), 0, "Post-call USDC adapter allowance == 0");
        assertEq(usdfr.allowance(address(dexRoute), address(susdfr)), 0, "Post-call USDfr sUSDfr allowance == 0");
    }

    function test_authorizationEnforcedOnBuyAndUsdfrSell() public {
        vm.prank(rogue);
        vm.expectRevert(
            abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_UnauthorizedCaller.selector, rogue)
        );
        dexRoute.executeBuy(1_000e6, 1, address(vault), "");

        // Router is NOT authorized to call executeUsdfrToUsdc — strictly vault only!
        vm.prank(address(router));
        vm.expectRevert(
            abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_UnauthorizedCaller.selector, address(router))
        );
        dexRoute.executeUsdfrToUsdc(1_000e18, 1, address(vault), "");

        // Vault IS authorized to call BOTH executeBuy (for Option 3 DEX-only bucket) and executeUsdfrToUsdc
        usdc.mint(address(vault), 1_000e6);
        vm.startPrank(address(vault));
        usdc.approve(address(dexRoute), 1_000e6);
        uint256 gotSusdfr = dexRoute.executeBuy(1_000e6, 1, address(vault), "");
        assertGt(gotSusdfr, 0);
        assertEq(usdc.balanceOf(address(dexRoute)), 0);
        assertEq(usdfr.balanceOf(address(dexRoute)), 0);

        usdfr.mint(address(vault), 1_000e18);
        usdfr.approve(address(dexRoute), 1_000e18);
        uint256 gotUsdc = dexRoute.executeUsdfrToUsdc(1_000e18, 1_000e6, address(vault), "");
        assertEq(gotUsdc, 1_003_700_000); // +37 bps premium
        vm.stopPrank();
    }

    function test_donationResistantAndRejectsUnspentInputOrResidualUsdfr() public {
        // Pre-donate USDC, USDfr, and sUSDfr onto route/vault — must not distort output or be swept
        usdc.mint(address(dexRoute), 500e6);
        usdfr.mint(address(dexRoute), 500e18);
        usdc.mint(address(vault), 1_000e6);

        (uint256 quoted,) = dexRoute.quoteBuy(1_000e6, "");
        vm.startPrank(address(vault));
        usdc.approve(address(dexRoute), 1_000e6);
        uint256 actual = dexRoute.executeBuy(1_000e6, quoted, address(vault), "");
        vm.stopPrank();
        assertEq(actual, quoted);
        assertEq(usdc.balanceOf(address(dexRoute)), 500e6);
        assertEq(usdfr.balanceOf(address(dexRoute)), 500e18);

        // Unspent USDC reverts loudly
        adapter.setUnspentInput(1e6);
        usdc.mint(address(vault), 1_000e6);
        vm.startPrank(address(vault));
        usdc.approve(address(dexRoute), 1_000e6);
        vm.expectRevert(
            abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_InputNotFullyConsumed.selector, 1e6)
        );
        dexRoute.executeBuy(1_000e6, 1, address(vault), "");
        vm.stopPrank();
        adapter.setUnspentInput(0);

        // Residual USDfr left after stake reverts loudly
        susdfr.setLeaveResidualUsdfr(1e18);
        vm.startPrank(address(vault));
        usdc.approve(address(dexRoute), 1_000e6);
        vm.expectRevert(abi.encodeWithSelector(DexUSDfrStakeSUSDfrRoute.DexUsdfrRoute_ResidualUsdfr.selector, 1e18));
        dexRoute.executeBuy(1_000e6, 1, address(vault), "");
        vm.stopPrank();
    }

    function test_bestExecutionRouterPicksDexWhenDiscountedOrWhenPrimaryDisabled() public {
        // 1. Primary active & DEX at 46 bps cost -> router picks Primary (index 0)
        (uint256 idx1, address rt1,,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx1, 0);
        assertEq(rt1, address(primaryRoute));

        // 2. DEX trades at a 50 bps discount (10,050 bps USDfr/USDC) -> router automatically picks DEX (index 1)!
        adapter.setRates(10_050, 9_950);
        (uint256 idx2, address rt2, uint256 q2,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx2, 1);
        assertEq(rt2, address(dexRoute));

        usdc.mint(address(vault), 10_000e6);
        vm.startPrank(address(vault));
        usdc.approve(address(router), 10_000e6);
        (uint256 out2, address win2) = router.executeBestSUSDfrBuy(10_000e6, q2, address(vault), new bytes[](0));
        vm.stopPrank();
        assertEq(win2, address(dexRoute));
        assertEq(out2, q2);
        assertEq(primaryRoute.mintCallCount(), 0, "Zero primary mint when DEX wins");

        // 3. Deactivate Primary (Option 2 TreasurySafe action) at normal 46 bps DEX spread -> DEX executes with ZERO mint!
        adapter.setRates(9_954, 10_037);
        vm.prank(admin);
        router.setSUSDfrRouteActive(0, false);

        (uint256 idx3, address rt3, uint256 q3,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx3, 1);
        assertEq(rt3, address(dexRoute));

        usdc.mint(address(vault), 10_000e6);
        vm.startPrank(address(vault));
        usdc.approve(address(router), 10_000e6);
        (uint256 out3, address win3) = router.executeBestSUSDfrBuy(10_000e6, q3, address(vault), new bytes[](0));
        vm.stopPrank();
        assertEq(win3, address(dexRoute));
        assertEq(out3, q3);
        assertEq(primaryRoute.mintCallCount(), 0, "Zero primary mint when Route 0 deactivated");
    }

    /// @notice Regression for `CRV-ECV-O2-01`: both unbound (`address(0)`) AND misbound nonzero
    ///         adapters MUST return `(0, false)` from BOTH `quoteBuy` and `quoteUsdfrToUsdc`, so
    ///         `BestExecutionRouter` cleanly falls back to healthy enabled Route 0 instead of selecting
    ///         an unexecutable route and reverting `UnauthorizedCaller`.
    function test_CRV_ECV_O2_01_unboundOrMisboundAdapterQuotesUnavailableAndRouterFallsBack() public {
        // Make DEX rate beat Primary so BestExecutionRouter WOULD pick DEX if it falsely advertised available=true
        adapter.setRates(10_050, 10_050);

        // State 1: Unbound (`authorizedCaller == address(0)`)
        adapter.setAuthorizedCallerForTest(address(0));
        (uint256 qb0, bool ab0) = dexRoute.quoteBuy(10_000e6, "");
        (uint256 qs0, bool as0) = dexRoute.quoteUsdfrToUsdc(10_000e18, "");
        assertEq(qb0, 0);
        assertFalse(ab0, "Unbound adapter must return quoteBuy available=false");
        assertEq(qs0, 0);
        assertFalse(as0, "Unbound adapter must return quoteUsdfrToUsdc available=false");

        // Router falls back cleanly to enabled healthy Route 0 (Primary) and executes without reverting!
        (uint256 idx1, address rt1, uint256 q1,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx1, 0);
        assertEq(rt1, address(primaryRoute));
        usdc.mint(address(vault), 10_000e6);
        vm.startPrank(address(vault));
        usdc.approve(address(router), 10_000e6);
        (uint256 out1, address win1) = router.executeBestSUSDfrBuy(10_000e6, q1, address(vault), new bytes[](0));
        vm.stopPrank();
        assertEq(win1, address(primaryRoute));
        assertEq(out1, q1);

        // State 2: Misbound nonzero contract (`authorizedCaller == address(router) != address(dexRoute)`)
        adapter.setAuthorizedCallerForTest(address(router));
        (uint256 qbW, bool abW) = dexRoute.quoteBuy(10_000e6, "");
        (uint256 qsW, bool asW) = dexRoute.quoteUsdfrToUsdc(10_000e18, "");
        assertEq(qbW, 0);
        assertFalse(abW, "Misbound nonzero adapter must return quoteBuy available=false");
        assertEq(qsW, 0);
        assertFalse(asW, "Misbound nonzero adapter must return quoteUsdfrToUsdc available=false");

        (uint256 idx2, address rt2,,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx2, 0);
        assertEq(rt2, address(primaryRoute));

        // State 3: Correctly bound (`authorizedCaller == address(dexRoute)`) -> beats Primary and executes cleanly!
        adapter.setAuthorizedCallerForTest(address(dexRoute));
        (uint256 qbOk, bool abOk) = dexRoute.quoteBuy(10_000e6, "");
        (uint256 qsOk, bool asOk) = dexRoute.quoteUsdfrToUsdc(10_000e18, "");
        assertTrue(abOk && qbOk > 0);
        assertTrue(asOk && qsOk > 0);
        (uint256 idx3, address rt3, uint256 q3,) = router.quoteBestSUSDfrBuy(10_000e6, new bytes[](0));
        assertEq(idx3, 1);
        assertEq(rt3, address(dexRoute));
        assertEq(q3, qbOk);
    }
}
