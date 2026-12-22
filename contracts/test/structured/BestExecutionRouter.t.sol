// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {BestExecutionRouter} from "../../src/structured/BestExecutionRouter.sol";
import {EquityCarryOracle} from "../../src/structured/EquityCarryOracle.sol";
import {
    IAggregatorV3,
    IDexSwapAdapter,
    ISUSDfrRoute,
    ITargetAssetRoute,
    SplitLeg,
    SUSDfrRouteKind,
    TargetRouteKind
} from "../../src/structured/interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "../../src/structured/interfaces/IEquityCarryOracle.sol";
import {
    IMorphoBlue,
    IMorphoIrm,
    IMorphoOracle,
    MorphoMarketParams,
    MorphoMarketState,
    MorphoPosition
} from "../../src/structured/interfaces/IMorphoBlue.sol";
import {AtomicDvPRoute} from "../../src/structured/routes/AtomicDvPRoute.sol";
import {DexSUSDfrSwapRoute, DexTargetSwapRoute} from "../../src/structured/routes/DexSpotSwapRoute.sol";
import {ERC4626TargetRoute} from "../../src/structured/routes/ERC4626TargetRoute.sol";

// ── Shared Structured Test Mocks ─────────────────────────────────────────────

contract MockERC20Dec is ERC20 {
    uint8 private immutable _dec;
    bool public paused;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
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

contract MockAggregatorV3 is IAggregatorV3 {
    uint8 public immutable override decimals;
    uint80 public roundId = 1;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public answeredInRound = 1;

    constructor(uint8 dec_, int256 answer_) {
        decimals = dec_;
        answer = answer_;
        updatedAt = block.timestamp;
    }

    function setRound(uint80 rId, int256 ans, uint256 upd, uint80 ansIn) external {
        roundId = rId;
        answer = ans;
        updatedAt = upd;
        answeredInRound = ansIn;
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}

contract MockExitOracle is IMorphoOracle {
    uint256 public override price;

    constructor(uint256 price_) {
        price = price_;
    }

    function setPrice(uint256 p) external {
        price = p;
    }
}

contract MockImpairment {
    uint256 public unresolvedPastDueExposure;

    function setPastDue(uint256 amt) external {
        unresolvedPastDueExposure = amt;
    }
}

contract MockSusdfrToken is MockERC20Dec {
    address public impairmentSource;
    address public redemptionQueue;

    constructor(address imp) MockERC20Dec("Staked USDfr", "sUSDfr", 24) {
        impairmentSource = imp;
    }

    function setImpairmentSource(address imp) external {
        impairmentSource = imp;
    }

    function maxDeposit(address) external view returns (uint256) {
        return paused ? 0 : type(uint256).max;
    }
}

contract MockIrm is IMorphoIrm {
    uint256 public ratePerSec;

    constructor(uint256 r) {
        ratePerSec = r;
    }

    function setRatePerSec(uint256 r) external {
        ratePerSec = r;
    }

    function borrowRateView(MorphoMarketParams memory, MorphoMarketState memory)
        external
        view
        override
        returns (uint256)
    {
        return ratePerSec;
    }
}

contract MockMorphoLite is IMorphoBlue {
    mapping(bytes32 => MorphoMarketParams) internal _params;
    mapping(bytes32 => MorphoMarketState) internal _markets;
    mapping(bytes32 => mapping(address => MorphoPosition)) internal _pos;

    function setupMarket(bytes32 id, MorphoMarketParams memory mp, MorphoMarketState memory ms) external {
        _params[id] = mp;
        _markets[id] = ms;
    }

    function setPosition(bytes32 id, address user, MorphoPosition memory pos) external {
        _pos[id][user] = pos;
    }

    function idToMarketParams(bytes32 id) external view override returns (MorphoMarketParams memory) {
        return _params[id];
    }

    function market(bytes32 id) external view override returns (MorphoMarketState memory) {
        return _markets[id];
    }

    function position(bytes32 id, address user) external view override returns (MorphoPosition memory) {
        return _pos[id][user];
    }

    function accrueInterest(MorphoMarketParams memory) external override {}
    function supplyCollateral(MorphoMarketParams memory, uint256, address, bytes memory) external override {}
    function withdrawCollateral(MorphoMarketParams memory, uint256, address, address) external override {}

    function borrow(MorphoMarketParams memory, uint256, uint256, address, address)
        external
        pure
        override
        returns (uint256, uint256)
    {
        return (0, 0);
    }

    function repay(MorphoMarketParams memory, uint256, uint256, address, bytes memory)
        external
        pure
        override
        returns (uint256, uint256)
    {
        return (0, 0);
    }
}

/// @notice Configurable mock DEX adapter supporting exact rate, liquidity caps, revert simulation, and lying-quote tests.
contract MockDexAdapter is IDexSwapAdapter {
    using SafeERC20 for IERC20;

    /// @notice Output per 1e18 input scaled by `outDecimals / inDecimals` via simple multiplier/divisor.
    uint256 public buyNum = 1;
    uint256 public buyDen = 1;
    uint256 public sellNum = 1;
    uint256 public sellDen = 1;
    uint256 public maxBuyIn = type(uint256).max;
    uint256 public maxSellIn = type(uint256).max;
    uint256 public quoteInflateBps; // simulates a lying quote
    bool public revertOnQuote;
    bool public unavailable;
    bool public requireNonEmptyData; // simulates parameterized DEX requiring poolKey in routeData
    uint256 public leaveUnspentIn; // simulates faulty route not consuming full input

    address public immutable tokenA; // usdc
    address public immutable tokenB; // susdfr or target
    address public authorizedCaller;

    constructor(address a, address b) {
        tokenA = a;
        tokenB = b;
    }

    function setAuthorizedCaller(address caller) external {
        authorizedCaller = caller;
    }

    function setRates(uint256 bNum, uint256 bDen, uint256 sNum, uint256 sDen) external {
        buyNum = bNum;
        buyDen = bDen;
        sellNum = sNum;
        sellDen = sDen;
    }

    function setCaps(uint256 maxB, uint256 maxS) external {
        maxBuyIn = maxB;
        maxSellIn = maxS;
    }

    function setFaults(bool revQuote, bool unavail, uint256 inflateBps, uint256 unspent) external {
        revertOnQuote = revQuote;
        unavailable = unavail;
        quoteInflateBps = inflateBps;
        leaveUnspentIn = unspent;
    }

    function setRequireNonEmptyData(bool req) external {
        requireNonEmptyData = req;
    }

    function quoteExactIn(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata swapData)
        public
        view
        override
        returns (uint256 expectedOut, bool available)
    {
        if (revertOnQuote) revert("DEX_QUOTE_BOOM");
        if (unavailable || amountIn == 0) return (0, false);
        if (requireNonEmptyData && swapData.length == 0) return (0, false);
        if (tokenIn == tokenA && tokenOut == tokenB) {
            if (amountIn > maxBuyIn) return (0, false);
            expectedOut = Math.mulDiv(amountIn, buyNum, buyDen);
        } else if (tokenIn == tokenB && tokenOut == tokenA) {
            if (amountIn > maxSellIn) return (0, false);
            expectedOut = Math.mulDiv(amountIn, sellNum, sellDen);
        } else {
            return (0, false);
        }
        if (quoteInflateBps > 0) {
            expectedOut = Math.mulDiv(expectedOut, 10_000 + quoteInflateBps, 10_000);
        }
        available = expectedOut > 0 && IERC20(tokenOut).balanceOf(address(this)) >= expectedOut;
    }

    function swapExactIn(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata
    ) external override returns (uint256 actualOut) {
        uint256 pullAmt = amountIn > leaveUnspentIn ? amountIn - leaveUnspentIn : 0;
        if (pullAmt > 0) IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), pullAmt);

        if (tokenIn == tokenA && tokenOut == tokenB) {
            actualOut = Math.mulDiv(amountIn, buyNum, buyDen);
        } else {
            actualOut = Math.mulDiv(amountIn, sellNum, sellDen);
        }
        require(actualOut >= minAmountOut, "MOCK_DEX_SLIP");
        IERC20(tokenOut).safeTransfer(recipient, actualOut);
    }
}

contract MockSentoraERC4626 is ERC4626 {
    uint256 public depositCap = type(uint256).max;
    uint256 public redeemCap = type(uint256).max;

    constructor(IERC20 asset_) ERC20("Sentora USDC Vault", "senUSDC") ERC4626(asset_) {}

    function setCaps(uint256 depCap, uint256 redCap) external {
        depositCap = depCap;
        redeemCap = redCap;
    }

    function maxDeposit(address) public view override returns (uint256) {
        return depositCap;
    }

    function maxRedeem(address owner) public view override returns (uint256) {
        uint256 bal = balanceOf(owner);
        return redeemCap < bal ? redeemCap : bal;
    }
}

/// @notice EIP-1271 smart-wallet market maker (e.g., Kraken Institutional Safe multisig).
contract MockSmartWalletMaker is IERC1271 {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function approveToken(address token, address spender, uint256 amount) external {
        IERC20(token).approve(spender, amount);
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view override returns (bytes4) {
        address recovered = ECDSA.recover(hash, signature);
        return recovered == signer ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

contract BestExecutionRouterTest is Test {
    address internal admin = makeAddr("admin");
    address internal vault = makeAddr("vault");
    address internal outsider = makeAddr("outsider");

    uint256 internal makerPk = 0xA11CE;
    address internal maker;
    uint256 internal safeSignerPk = 0xB0B;
    address internal safeSigner;
    MockSmartWalletMaker internal smartMaker;

    MockERC20Dec internal usdc;
    MockERC20Dec internal usdfr;
    MockImpairment internal imp;
    MockSusdfrToken internal susdfr;
    MockERC20Dec internal qqqx;
    MockExitOracle internal exitOracle;
    MockAggregatorV3 internal qqqFeed;
    MockIrm internal irm;
    MockMorphoLite internal morpho;
    bytes32 internal marketId = keccak256("FRV_ETH_SUSDFR_USDC");

    EquityCarryOracle internal oracle;
    BestExecutionRouter internal router;
    MockDexAdapter internal susdfrDexA;
    MockDexAdapter internal susdfrDexB;
    DexSUSDfrSwapRoute internal susdfrRouteA;
    DexSUSDfrSwapRoute internal susdfrRouteB;

    AtomicDvPRoute internal dvpRoute;
    MockDexAdapter internal qqqDexAdapter;
    DexTargetSwapRoute internal qqqDexRoute;

    function setUp() public {
        vm.warp(1_797_000_000);
        maker = vm.addr(makerPk);
        safeSigner = vm.addr(safeSignerPk);
        smartMaker = new MockSmartWalletMaker(safeSigner);

        usdc = new MockERC20Dec("USD Coin", "USDC", 6);
        usdfr = new MockERC20Dec("USDfr", "USDfr", 18);
        imp = new MockImpairment();
        susdfr = new MockSusdfrToken(address(imp));
        qqqx = new MockERC20Dec("Nasdaq xStock", "QQQx", 18);

        exitOracle = new MockExitOracle(1.05e18); // $1.05 per 1e24 sUSDfr
        qqqFeed = new MockAggregatorV3(8, 650e8); // $650.00 per QQQx
        irm = new MockIrm(1_902_587_519); // ~6% APR
        morpho = new MockMorphoLite();
        morpho.setupMarket(
            marketId,
            MorphoMarketParams({
                loanToken: address(usdc),
                collateralToken: address(susdfr),
                oracle: address(exitOracle),
                irm: address(irm),
                lltv: 0.86e18
            }),
            MorphoMarketState({
                totalSupplyAssets: 50_000_000e6,
                totalSupplyShares: 50_000_000e6,
                totalBorrowAssets: 0,
                totalBorrowShares: 0,
                lastUpdate: uint128(block.timestamp),
                fee: 0
            })
        );

        oracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: admin,
                usdc: address(usdc),
                usdfr: address(usdfr),
                susdfr: address(susdfr),
                susdfrExitOracle: address(exitOracle),
                morpho: address(morpho),
                morphoMarketId: marketId,
                targetAsset: address(qqqx),
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: address(qqqFeed),
                primaryMaxStale: 1 hours,
                secondaryFeed: address(0),
                secondaryMaxStale: 0,
                maxFeedDivergenceBps: 0,
                fallbackToSecondary: false
            })
        );

        router = new BestExecutionRouter(admin, address(usdc), address(susdfr), address(qqqx), 50);
        // Put dummy bytecode at `vault` so bindVaultOnce's contract check succeeds.
        vm.etch(vault, hex"6000");

        susdfrDexA = new MockDexAdapter(address(usdc), address(susdfr));
        susdfrDexB = new MockDexAdapter(address(usdc), address(susdfr));
        // Par price $1.05 -> 1e6 USDC buys (1e24 / 1.05) = 0.952380952380952380e24 sUSDfr.
        susdfrDexA.setRates(1e36, 1.05e18, 1.05e18, 1e36);
        // Dex B offers 1% cheaper sUSDfr (1.0395$ effective) -> more sUSDfr out!
        susdfrDexB.setRates(1e36, 1.0395e18, 1.04e18, 1e36);

        susdfrRouteA = new DexSUSDfrSwapRoute(address(usdc), address(susdfr), address(susdfrDexA), address(router));
        susdfrRouteB = new DexSUSDfrSwapRoute(address(usdc), address(susdfr), address(susdfrDexB), address(router));

        dvpRoute = new AtomicDvPRoute(admin, address(usdc), address(qqqx), address(oracle), address(router), 50);
        qqqDexAdapter = new MockDexAdapter(address(usdc), address(qqqx));
        // $650 per QQQx: buyNum=1e30, buyDen=650e18 => 650e6 USDC -> 1e18 QQQx.
        qqqDexAdapter.setRates(1e30, 650e18, 650e18, 1e30);
        qqqDexRoute = new DexTargetSwapRoute(address(usdc), address(qqqx), address(qqqDexAdapter), address(router));

        vm.startPrank(admin);
        router.bindVaultOnce(vault);
        router.addSUSDfrRoute(address(susdfrRouteA));
        router.addSUSDfrRoute(address(susdfrRouteB));
        router.addTargetRoute(address(dvpRoute));
        router.addTargetRoute(address(qqqDexRoute));
        dvpRoute.setMakerWhitelisted(maker, true);
        dvpRoute.setMakerWhitelisted(address(smartMaker), true);
        vm.stopPrank();

        // Fund adapters, vault, and makers.
        usdc.mint(vault, 10_000_000e6);
        susdfr.mint(vault, 1_000_000e24);
        qqqx.mint(vault, 10_000e18);

        susdfr.mint(address(susdfrDexA), 10_000_000e24);
        usdc.mint(address(susdfrDexA), 10_000_000e6);
        susdfr.mint(address(susdfrDexB), 10_000_000e24);
        usdc.mint(address(susdfrDexB), 10_000_000e6);

        qqqx.mint(address(qqqDexAdapter), 10_000e18);
        usdc.mint(address(qqqDexAdapter), 10_000_000e6);

        qqqx.mint(maker, 10_000e18);
        usdc.mint(maker, 10_000_000e6);
        vm.startPrank(maker);
        qqqx.approve(address(dvpRoute), type(uint256).max);
        usdc.approve(address(dvpRoute), type(uint256).max);
        vm.stopPrank();

        qqqx.mint(address(smartMaker), 5_000e18);
        usdc.mint(address(smartMaker), 5_000_000e6);
        smartMaker.approveToken(address(qqqx), address(dvpRoute), type(uint256).max);
        smartMaker.approveToken(address(usdc), address(dvpRoute), type(uint256).max);

        vm.startPrank(vault);
        usdc.approve(address(router), type(uint256).max);
        susdfr.approve(address(router), type(uint256).max);
        qqqx.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _signDvP(AtomicDvPRoute.DvPQuote memory q, uint256 pk) internal view returns (bytes memory) {
        bytes32 digest = dvpRoute.hashQuote(q);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encode(q, abi.encodePacked(r, s, v));
    }

    // ── Best Single-Route Selection Tests ────────────────────────────────

    function test_bestSUSDfrBuy_picksHigherOutputRouteAutomatically() public {
        bytes[] memory emptyData = new bytes[](0);
        (uint256 idx, address bestRt, uint256 bestOut, uint256 evalCount) =
            router.quoteBestSUSDfrBuy(100_000e6, emptyData);

        assertEq(idx, 1, "Route B (cheaper sUSDfr) should win");
        assertEq(bestRt, address(susdfrRouteB));
        assertEq(evalCount, 2);

        vm.prank(vault);
        (uint256 actual, address winner) = router.executeBestSUSDfrBuy(100_000e6, bestOut, vault, emptyData);
        assertEq(winner, address(susdfrRouteB));
        assertEq(actual, bestOut);
        assertEq(usdc.balanceOf(address(router)), 0, "Router must retain zero USDC");
        assertEq(usdc.allowance(address(router), address(susdfrRouteB)), 0, "Allowance must reset to 0");
    }

    function test_bestSUSDfrBuy_skipsRevertingRouteAndUsesHealthyRoute() public {
        susdfrDexB.setFaults(true, false, 0, 0); // Route B reverts on quote
        bytes[] memory emptyData = new bytes[](0);

        vm.prank(vault);
        (uint256 actual, address winner) = router.executeBestSUSDfrBuy(50_000e6, 1, vault, emptyData);
        assertEq(winner, address(susdfrRouteA));
        assertGt(actual, 0);
    }

    function test_bestSUSDfrBuy_revertsOnLyingQuoteDrift() public {
        // Route B inflates its quote by +200 bps (> maxQuoteDriftBps = 50 bps) to steal routing!
        susdfrDexB.setFaults(false, false, 200, 0);
        bytes[] memory emptyData = new bytes[](0);

        vm.prank(vault);
        vm.expectRevert(bytes("MOCK_DEX_SLIP"));
        router.executeBestSUSDfrBuy(50_000e6, 1, vault, emptyData);
    }

    function test_bestSUSDfrBuy_revertsWhenInputNotFullyConsumed() public {
        susdfrDexB.setFaults(false, false, 0, 1e6); // leaves 1 USDC unspent
        bytes[] memory emptyData = new bytes[](0);

        vm.prank(vault);
        vm.expectRevert(abi.encodeWithSelector(DexSUSDfrSwapRoute.DexRoute_InputNotFullyConsumed.selector, 1e6));
        router.executeBestSUSDfrBuy(50_000e6, 1, vault, emptyData);
    }

    function test_bestTargetBuy_picksKrakenAtomicDvPOverWorseDex() public {
        // DEX quotes $651 per QQQx (worse), Kraken OTC DvP quotes $649 per QQQx (better, inside ±50 bps collar!).
        qqqDexAdapter.setRates(1e30, 651e18, 649e18, 1e30);
        uint256 usdcIn = 649_000e6;
        uint256 dvpOut = 1_000e18; // $649.00/QQQx (-15 bps vs $650 oracle)

        AtomicDvPRoute.DvPQuote memory q = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: usdcIn,
            maxAmountIn: usdcIn,
            maxAmountOut: dvpOut,
            nonce: 1,
            deadline: block.timestamp + 600,
            quoteId: keccak256("KRAKEN-OTC-001")
        });

        bytes[] memory rd = new bytes[](2);
        rd[0] = _signDvP(q, makerPk);
        rd[1] = "";

        (uint256 idx, address bestRt, uint256 bestOut, uint256 evalCount) = router.quoteBestTargetBuy(usdcIn, rd);
        assertEq(idx, 0, "AtomicDvPRoute should beat DEX");
        assertEq(bestRt, address(dvpRoute));
        assertEq(bestOut, dvpOut);
        assertEq(evalCount, 2);

        uint256 makerUsdcBefore = usdc.balanceOf(maker);
        vm.prank(vault);
        (uint256 actual, address winner) = router.executeBestTargetBuy(usdcIn, dvpOut, vault, rd);
        assertEq(winner, address(dvpRoute));
        assertEq(actual, dvpOut);
        assertEq(usdc.balanceOf(maker) - makerUsdcBefore, usdcIn);
        assertTrue(dvpRoute.usedNonces(maker, 1), "Nonce must be consumed");

        // Replaying the exact same DvP quote must fall back to DEX (since DvP quote now returns available=false)!
        (uint256 idx2, address bestRt2,,) = router.quoteBestTargetBuy(usdcIn, rd);
        assertEq(idx2, 1, "Consumed nonce makes DvP unavailable -> DEX automatically selected");
        assertEq(bestRt2, address(qqqDexRoute));
    }

    function test_bestTargetBuy_supportsEip1271SmartWalletMaker() public {
        qqqDexAdapter.setCaps(0, 0); // Force DvP only
        uint256 usdcIn = 650_000e6;
        uint256 dvpOut = 1_000e18;

        AtomicDvPRoute.DvPQuote memory q = AtomicDvPRoute.DvPQuote({
            maker: address(smartMaker),
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: usdcIn,
            maxAmountIn: usdcIn,
            maxAmountOut: dvpOut,
            nonce: 7,
            deadline: block.timestamp + 300,
            quoteId: keccak256("KRAKEN-SAFE-OTC-007")
        });

        bytes[] memory rd = new bytes[](2);
        rd[0] = _signDvP(q, safeSignerPk);
        rd[1] = "";

        vm.prank(vault);
        (uint256 actual, address winner) = router.executeBestTargetBuy(usdcIn, dvpOut, vault, rd);
        assertEq(winner, address(dvpRoute));
        assertEq(actual, dvpOut);
    }

    function test_atomicDvP_rejectsOutsideOracleCollar() public {
        // Maker quotes $660/QQQx (+154 bps > 50 bps collar) -> quoteBuy returns unavailable, direct execute reverts!
        uint256 usdcIn = 660_000e6;
        uint256 dvpOut = 1_000e18;
        AtomicDvPRoute.DvPQuote memory q = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: usdcIn,
            maxAmountIn: usdcIn,
            maxAmountOut: dvpOut,
            nonce: 9,
            deadline: block.timestamp + 300,
            quoteId: keccak256("BAD-COLLAR")
        });
        bytes memory encoded = _signDvP(q, makerPk);
        (uint256 quoted, bool avail) = dvpRoute.quoteBuy(usdcIn, encoded);
        assertEq(quoted, 0);
        assertFalse(avail);

        vm.prank(address(router));
        vm.expectRevert(abi.encodeWithSelector(AtomicDvPRoute.DvP_OutsideOracleCollar.selector, usdcIn, dvpOut));
        dvpRoute.executeBuy(usdcIn, 1, vault, encoded);
    }

    function test_atomicDvP_rejectsUnauthorizedCaller() public {
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(AtomicDvPRoute.DvP_UnauthorizedCaller.selector, outsider));
        dvpRoute.executeBuy(1_000e6, 1, vault, hex"01");
    }

    // ── Provably-Optimal Multi-Route Split Execution Tests ───────────────

    function test_splitTargetBuy_sweepsCheapDexPlusKrakenDvPAndBeatsBestSingle() public {
        // DEX has $300k of cheap QQQx at $648/QQQx (capped at $300k!); DvP fills remaining $700k at $650/QQQx.
        qqqDexAdapter.setRates(1e30, 648e18, 648e18, 1e30);
        qqqDexAdapter.setCaps(300_000e6, 500e18);

        // Benchmark single-route DvP for full $1,000,000 at $650/QQQx = 1538.461538... QQQx.
        uint256 fullDvPOut = Math.mulDiv(1_000_000e6, 1e30, 650e18);
        AtomicDvPRoute.DvPQuote memory qFull = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 1_000_000e6,
            maxAmountIn: 1_000_000e6,
            maxAmountOut: fullDvPOut,
            nonce: 100,
            deadline: block.timestamp + 600,
            quoteId: keccak256("FULL-BENCH")
        });
        bytes[] memory benchData = new bytes[](2);
        benchData[0] = _signDvP(qFull, makerPk);
        benchData[1] = "";

        // Split leg 0 (DvP $700k at $650) + Split leg 1 (DEX $300k at $648).
        uint256 leg0Out = Math.mulDiv(700_000e6, 1e30, 650e18);
        AtomicDvPRoute.DvPQuote memory qLeg = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 700_000e6,
            maxAmountIn: 700_000e6,
            maxAmountOut: leg0Out,
            nonce: 101,
            deadline: block.timestamp + 600,
            quoteId: keccak256("SPLIT-LEG")
        });

        SplitLeg[] memory legs = new SplitLeg[](2);
        legs[0] =
            SplitLeg({routeIndex: 0, amountIn: 700_000e6, minAmountOut: leg0Out, routeData: _signDvP(qLeg, makerPk)});
        legs[1] = SplitLeg({
            routeIndex: 1,
            amountIn: 300_000e6,
            minAmountOut: Math.mulDiv(300_000e6, 1e30, 648e18),
            routeData: ""
        });

        vm.prank(vault);
        uint256 totalOut = router.executeSplitTargetBuy(1_000_000e6, fullDvPOut, vault, legs, benchData);
        assertGt(totalOut, fullDvPOut, "Split sweeping cheap DEX + DvP must strictly beat single DvP!");
    }

    function test_splitTargetBuy_revertsIfWorseThanBestSingleRoute() public {
        // DEX is WORSE ($652/QQQx) than full DvP ($650/QQQx): split MUST revert!
        qqqDexAdapter.setRates(1e30, 652e18, 648e18, 1e30);
        uint256 fullDvPOut = Math.mulDiv(1_000_000e6, 1e30, 650e18);
        AtomicDvPRoute.DvPQuote memory qFull = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 1_000_000e6,
            maxAmountIn: 1_000_000e6,
            maxAmountOut: fullDvPOut,
            nonce: 200,
            deadline: block.timestamp + 600,
            quoteId: keccak256("BENCH-BETTER")
        });
        bytes[] memory benchData = new bytes[](2);
        benchData[0] = _signDvP(qFull, makerPk);
        benchData[1] = "";

        uint256 leg0Out = Math.mulDiv(700_000e6, 1e30, 650e18);
        AtomicDvPRoute.DvPQuote memory qLeg = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 700_000e6,
            maxAmountIn: 700_000e6,
            maxAmountOut: leg0Out,
            nonce: 201,
            deadline: block.timestamp + 600,
            quoteId: keccak256("WORSE-SPLIT")
        });

        SplitLeg[] memory legs = new SplitLeg[](2);
        legs[0] =
            SplitLeg({routeIndex: 0, amountIn: 700_000e6, minAmountOut: leg0Out, routeData: _signDvP(qLeg, makerPk)});
        legs[1] = SplitLeg({
            routeIndex: 1,
            amountIn: 300_000e6,
            minAmountOut: Math.mulDiv(300_000e6, 1e30, 652e18),
            routeData: ""
        });

        uint256 worseOut = leg0Out + Math.mulDiv(300_000e6, 1e30, 652e18);
        vm.prank(vault);
        vm.expectRevert(
            abi.encodeWithSelector(BestExecutionRouter.Router_SplitWorseThanBestSingle.selector, fullDvPOut, worseOut)
        );
        router.executeSplitTargetBuy(1_000_000e6, 1, vault, legs, benchData);
    }

    // ── R1 Security Regression Tests (H-1, H-3, L-2) + Coverage Expansion ─

    function test_r1_H1_splitRejectsZeroLegMinOutAndPerLegDriftAndBenchmarkSuppression() public {
        qqqDexAdapter.setRates(1e30, 648e18, 648e18, 1e30);
        uint256 leg0Out = Math.mulDiv(700_000e6, 1e30, 650e18);
        AtomicDvPRoute.DvPQuote memory qLeg = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 700_000e6,
            maxAmountIn: 700_000e6,
            maxAmountOut: leg0Out,
            nonce: 301,
            deadline: block.timestamp + 600,
            quoteId: keccak256("H1-LEG")
        });
        bytes[] memory benchData = new bytes[](0);

        // 1. Zero minAmountOut on a split leg MUST revert loudly!
        SplitLeg[] memory badZeroMin = new SplitLeg[](2);
        badZeroMin[0] =
            SplitLeg({routeIndex: 0, amountIn: 700_000e6, minAmountOut: leg0Out, routeData: _signDvP(qLeg, makerPk)});
        badZeroMin[1] = SplitLeg({routeIndex: 1, amountIn: 300_000e6, minAmountOut: 0, routeData: ""});
        vm.prank(vault);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionRouter.Router_ZeroLegMinOut.selector, 1));
        router.executeSplitTargetBuy(1_000_000e6, 1, vault, badZeroMin, benchData);

        // 2. Lying / sandwiched DEX leg (inflates quote by 200 bps > 50 bps drift) MUST revert per-leg even if combined total > minTotalOut!
        qqqDexAdapter.setFaults(false, false, 200, 0);
        SplitLeg[] memory validMin = new SplitLeg[](2);
        validMin[0] =
            SplitLeg({routeIndex: 0, amountIn: 700_000e6, minAmountOut: leg0Out, routeData: _signDvP(qLeg, makerPk)});
        validMin[1] = SplitLeg({routeIndex: 1, amountIn: 300_000e6, minAmountOut: 1, routeData: ""});
        vm.prank(vault);
        vm.expectPartialRevert(BestExecutionRouter.Router_SplitWorseThanBestSingle.selector);
        router.executeSplitTargetBuy(1_000_000e6, 1, vault, validMin, benchData);

        // 3. Split sUSDfr buy + Split target sell work cleanly with per-leg bounds!
        qqqDexAdapter.setFaults(false, false, 0, 0);
        susdfrDexB.setCaps(40_000e6, type(uint256).max);
        SplitLeg[] memory susdfrLegs = new SplitLeg[](2);
        susdfrLegs[0] = SplitLeg({routeIndex: 0, amountIn: 60_000e6, minAmountOut: 1, routeData: ""});
        susdfrLegs[1] = SplitLeg({routeIndex: 1, amountIn: 40_000e6, minAmountOut: 1, routeData: ""});
        vm.prank(vault);
        uint256 splitSusdfr = router.executeSplitSUSDfrBuy(100_000e6, 1, vault, susdfrLegs, new bytes[](0));
        assertGt(splitSusdfr, Math.mulDiv(100_000e6, 1e36, 1.05e18));

        // 4. Split target sell (sweep $652 DEX up to 200 QQQx + 300 QQQx via DvP at $650) beats single DvP!
        qqqDexAdapter.setRates(1e30, 648e18, 652e18, 1e30);
        qqqDexAdapter.setCaps(type(uint256).max, 200e18);
        AtomicDvPRoute.DvPQuote memory qSellLeg = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(qqqx),
            tokenOut: address(usdc),
            minAmountIn: 250e18,
            maxAmountIn: 350e18,
            maxAmountOut: 350 * 650e6,
            nonce: 302,
            deadline: block.timestamp + 600,
            quoteId: keccak256("H1-SELL-LEG")
        });
        SplitLeg[] memory sellLegs = new SplitLeg[](2);
        sellLegs[0] = SplitLeg({
            routeIndex: 0,
            amountIn: 300e18,
            minAmountOut: 300 * 650e6,
            routeData: _signDvP(qSellLeg, makerPk)
        });
        sellLegs[1] = SplitLeg({routeIndex: 1, amountIn: 200e18, minAmountOut: 200 * 652e6, routeData: ""});
        vm.prank(vault);
        uint256 splitUsdc = router.executeSplitTargetSell(500e18, 500 * 650e6, vault, sellLegs, new bytes[](2));
        assertEq(splitUsdc, 300 * 650e6 + 200 * 652e6);
    }

    function test_r1_H3_atomicDvP_proRataRangeFillAndBoundsReverts() public {
        // Maker signs pro-rata range [600k, 700k] USDC at $650/QQQx -> fills cleanly at 665,123.456789 USDC!
        uint256 maxIn = 700_000e6;
        uint256 maxOut = Math.mulDiv(maxIn, 1e30, 650e18);
        uint256 actualIn = 665_123_456789;
        uint256 expectedOut = Math.mulDiv(maxOut, actualIn, maxIn);

        AtomicDvPRoute.DvPQuote memory q = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 600_000e6,
            maxAmountIn: maxIn,
            maxAmountOut: maxOut,
            nonce: 401,
            deadline: block.timestamp + 600,
            quoteId: keccak256("RANGE-401")
        });
        bytes memory sigData = _signDvP(q, makerPk);

        (uint256 quoted, bool avail) = dvpRoute.quoteBuy(actualIn, sigData);
        assertTrue(avail);
        assertEq(quoted, expectedOut);

        // Out-of-range input returns unavailable on quote and reverts on execute!
        (uint256 qLow, bool aLow) = dvpRoute.quoteBuy(599_999e6, sigData);
        assertEq(qLow, 0);
        assertFalse(aLow);

        vm.prank(address(router));
        vm.expectRevert(
            abi.encodeWithSelector(AtomicDvPRoute.DvP_AmountOutOfRange.selector, 599_999e6, 600_000e6, maxIn)
        );
        dvpRoute.executeBuy(599_999e6, 1, vault, sigData);

        // In-range execution settles exact actualIn & pro-rata expectedOut!
        bytes[] memory rd = new bytes[](2);
        rd[0] = sigData;
        qqqDexAdapter.setCaps(0, 0);
        vm.prank(vault);
        (uint256 filledOut, address winner) = router.executeBestTargetBuy(actualIn, expectedOut, vault, rd);
        assertEq(winner, address(dvpRoute));
        assertEq(filledOut, expectedOut);
    }

    function test_r1_L2_erc4626TargetRoute_rejectsNonVaultRecipient() public {
        MockSentoraERC4626 sentoraVault = new MockSentoraERC4626(usdc);
        ERC4626TargetRoute ercRoute =
            new ERC4626TargetRoute(address(usdc), address(sentoraVault), vault, address(router));

        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(ERC4626TargetRoute.ERC4626Route_UnauthorizedCaller.selector, outsider));
        ercRoute.executeBuy(1_000e6, 1, vault, "");

        vm.prank(address(router));
        vm.expectRevert(ERC4626TargetRoute.ERC4626Route_InvalidRecipient.selector);
        ercRoute.executeBuy(1_000e6, 1, outsider, "");

        vm.prank(address(router));
        vm.expectRevert(ERC4626TargetRoute.ERC4626Route_InvalidRecipient.selector);
        ercRoute.executeSell(1_000e6, 1, outsider, "");
    }

    // ── Sentora ERC-4626 Route Test ──────────────────────────────────────

    function test_erc4626TargetRoute_quotesAndExecutesBuyAndSell() public {
        MockSentoraERC4626 sentoraVault = new MockSentoraERC4626(usdc);
        BestExecutionRouter senRouter =
            new BestExecutionRouter(admin, address(usdc), address(susdfr), address(sentoraVault), 50);
        ERC4626TargetRoute ercRoute =
            new ERC4626TargetRoute(address(usdc), address(sentoraVault), vault, address(senRouter));

        vm.startPrank(admin);
        senRouter.bindVaultOnce(vault);
        senRouter.addTargetRoute(address(ercRoute));
        vm.stopPrank();

        vm.startPrank(vault);
        usdc.approve(address(senRouter), type(uint256).max);
        sentoraVault.approve(address(ercRoute), type(uint256).max);

        bytes[] memory empty = new bytes[](0);
        (uint256 sharesOut, address buyWin) = senRouter.executeBestTargetBuy(250_000e6, 250_000e6, vault, empty);
        assertEq(buyWin, address(ercRoute));
        assertEq(sharesOut, 250_000e6);

        // Simulate Sentora vault earning +10% yield (25,000 USDC).
        usdc.mint(address(sentoraVault), 25_000e6);

        (uint256 usdcOut, address sellWin) = senRouter.executeBestTargetSell(sharesOut, 274_999e6, vault, empty);
        assertEq(sellWin, address(ercRoute));
        assertGe(usdcOut, 274_999e6);
        vm.stopPrank();

        // When Sentora vault is capped to 0, quoteBuy returns unavailable cleanly.
        sentoraVault.setCaps(0, 0);
        (uint256 qB, bool availB) = ercRoute.quoteBuy(100e6, "");
        assertEq(qB, 0);
        assertFalse(availB);
    }

    // ── Access Control & Negative Tests ──────────────────────────────────

    function test_router_accessControlAndReverts() public {
        bytes[] memory empty = new bytes[](0);
        vm.prank(outsider);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionRouter.Router_OnlyVault.selector, outsider));
        router.executeBestSUSDfrBuy(100e6, 1, vault, empty);

        vm.prank(admin);
        vm.expectRevert(BestExecutionRouter.Router_VaultAlreadyBound.selector);
        router.bindVaultOnce(vault);

        vm.prank(admin);
        vm.expectRevert(
            abi.encodeWithSelector(BestExecutionRouter.Router_RouteAlreadyRegistered.selector, address(susdfrRouteA))
        );
        router.addSUSDfrRoute(address(susdfrRouteA));

        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionRouter.Router_InvalidDriftBps.selector, 101));
        router.setMaxQuoteDriftBps(101);

        // Disable both routes -> Router_NoAvailableRoute
        vm.startPrank(admin);
        router.setSUSDfrRouteActive(0, false);
        router.setSUSDfrRouteActive(1, false);
        vm.stopPrank();

        vm.prank(vault);
        vm.expectRevert(BestExecutionRouter.Router_NoAvailableRoute.selector);
        router.executeBestSUSDfrBuy(100e6, 1, vault, empty);
    }

    function test_routerAndDvP_fullBranchCoverage() public {
        // 1. Router view getters, setMaxQuoteDriftBps success, setTargetRouteActive, and routeDataLength guard.
        assertEq(router.susdfrRouteCount(), 2);
        assertEq(router.targetRouteCount(), 2);
        (address sr0, bool sa0) = router.getSUSDfrRoute(0);
        assertEq(sr0, address(susdfrRouteA));
        assertTrue(sa0);
        (address tr0, bool ta0) = router.getTargetRoute(0);
        assertEq(tr0, address(dvpRoute));
        assertTrue(ta0);

        vm.startPrank(admin);
        router.setMaxQuoteDriftBps(30);
        assertEq(router.maxQuoteDriftBps(), 30);
        router.setTargetRouteActive(0, false);
        (, bool ta0Off) = router.getTargetRoute(0);
        assertFalse(ta0Off);
        router.setTargetRouteActive(0, true);
        dvpRoute.setMaxOracleDeviationBps(75);
        assertEq(dvpRoute.maxOracleDeviationBps(), 75);
        vm.expectRevert(abi.encodeWithSelector(AtomicDvPRoute.DvP_InvalidDeviationBps.selector, 201));
        dvpRoute.setMaxOracleDeviationBps(201);
        vm.stopPrank();

        bytes[] memory wrongLen = new bytes[](1);
        vm.expectRevert(abi.encodeWithSelector(BestExecutionRouter.Router_InvalidRouteDataLength.selector, 2, 1));
        router.quoteBestSUSDfrBuy(1_000e6, wrongLen);

        // 2. Split worse-than-best-single on BOTH executeSplitSUSDfrBuy AND executeSplitTargetSell!
        // Route B is cheaper ($1.0395) than Route A ($1.05), so splitting 50/50 loses to single Route B!
        SplitLeg[] memory worseSusdfr = new SplitLeg[](2);
        worseSusdfr[0] = SplitLeg({routeIndex: 0, amountIn: 50_000e6, minAmountOut: 1, routeData: ""});
        worseSusdfr[1] = SplitLeg({routeIndex: 1, amountIn: 50_000e6, minAmountOut: 1, routeData: ""});
        vm.prank(vault);
        vm.expectRevert(
            abi.encodeWithSelector(
                BestExecutionRouter.Router_SplitWorseThanBestSingle.selector,
                Math.mulDiv(100_000e6, 1e36, 1.0395e18),
                Math.mulDiv(50_000e6, 1e36, 1.05e18) + Math.mulDiv(50_000e6, 1e36, 1.0395e18)
            )
        );
        router.executeSplitSUSDfrBuy(100_000e6, 1, vault, worseSusdfr, new bytes[](0));

        // DEX sells QQQx at $652 (better than DvP at $650), so splitting 50/50 sell loses to single DEX!
        qqqDexAdapter.setRates(1e30, 648e18, 652e18, 1e30);
        AtomicDvPRoute.DvPQuote memory qWorseSell = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(qqqx),
            tokenOut: address(usdc),
            minAmountIn: 100e18,
            maxAmountIn: 100e18,
            maxAmountOut: 65_000e6,
            nonce: 700,
            deadline: block.timestamp + 600,
            quoteId: keccak256("WORSE-SELL")
        });
        SplitLeg[] memory worseSell = new SplitLeg[](2);
        worseSell[0] = SplitLeg({
            routeIndex: 0,
            amountIn: 100e18,
            minAmountOut: 65_000e6,
            routeData: _signDvP(qWorseSell, makerPk)
        });
        worseSell[1] = SplitLeg({routeIndex: 1, amountIn: 100e18, minAmountOut: 65_200e6, routeData: ""});
        vm.prank(vault);
        vm.expectRevert(
            abi.encodeWithSelector(
                BestExecutionRouter.Router_SplitWorseThanBestSingle.selector, 200 * 652e6, 100 * 650e6 + 100 * 652e6
            )
        );
        router.executeSplitTargetSell(200e18, 1, vault, worseSell, new bytes[](0));

        // 3. AtomicDvPRoute edge guards: maker insufficient allowance returns (0, false), invalid bounds reverts!
        vm.prank(maker);
        qqqx.approve(address(dvpRoute), 0);
        AtomicDvPRoute.DvPQuote memory qNoAllow = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 650e6,
            maxAmountIn: 650e6,
            maxAmountOut: 1e18,
            nonce: 701,
            deadline: block.timestamp + 600,
            quoteId: keccak256("NO-ALLOW")
        });
        (uint256 qOutNoA, bool availNoA) = dvpRoute.quoteBuy(650e6, _signDvP(qNoAllow, makerPk));
        assertEq(qOutNoA, 0);
        assertFalse(availNoA);

        AtomicDvPRoute.DvPQuote memory qBadBounds = AtomicDvPRoute.DvPQuote({
            maker: maker,
            tokenIn: address(usdc),
            tokenOut: address(qqqx),
            minAmountIn: 1_000e6,
            maxAmountIn: 500e6, // invalid: max < min!
            maxAmountOut: 1e18,
            nonce: 702,
            deadline: block.timestamp + 600,
            quoteId: keccak256("BAD-BOUNDS")
        });
        bytes memory badBoundsData = _signDvP(qBadBounds, makerPk);
        vm.prank(address(router));
        vm.expectRevert(AtomicDvPRoute.DvP_InvalidQuoteBounds.selector);
        dvpRoute.executeBuy(650e6, 1, vault, badBoundsData);
    }

    function test_r2_M2_splitBenchmarkUsesParameterizedLegRouteData() public {
        // Both sUSDfr DEX routes require non-empty poolKey data (returning unavailable on "").
        // Route B ($1.0395) strictly beats Route A ($1.05) for the FULL $100k batch.
        // Calling executeSplitSUSDfrBuy with benchmarkRouteDataList = [] MUST still discover Route B
        // via legs[1].routeData and revert Router_SplitWorseThanBestSingle!
        susdfrDexA.setRequireNonEmptyData(true);
        susdfrDexB.setRequireNonEmptyData(true);

        SplitLeg[] memory legs = new SplitLeg[](2);
        legs[0] = SplitLeg({routeIndex: 0, amountIn: 50_000e6, minAmountOut: 1, routeData: hex"aa01"});
        legs[1] = SplitLeg({routeIndex: 1, amountIn: 50_000e6, minAmountOut: 1, routeData: hex"bb02"});

        uint256 bestSingleB = Math.mulDiv(100_000e6, 1e36, 1.0395e18);
        uint256 splitOut = Math.mulDiv(50_000e6, 1e36, 1.05e18) + Math.mulDiv(50_000e6, 1e36, 1.0395e18);

        vm.prank(vault);
        vm.expectRevert(
            abi.encodeWithSelector(BestExecutionRouter.Router_SplitWorseThanBestSingle.selector, bestSingleB, splitOut)
        );
        router.executeSplitSUSDfrBuy(100_000e6, 1, vault, legs, new bytes[](0));
    }
}
