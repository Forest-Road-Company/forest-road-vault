// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {BestExecutionRouter} from "../../src/structured/BestExecutionRouter.sol";
import {EquityCarryOracle} from "../../src/structured/EquityCarryOracle.sol";
import {EquityCarryVault} from "../../src/structured/EquityCarryVault.sol";
import {CurveStableSwapNgAdapter} from "../../src/structured/adapters/CurveStableSwapNgAdapter.sol";
import {PythAggregatorV3Adapter} from "../../src/structured/adapters/PythAggregatorV3Adapter.sol";
import {UniswapV3DexSwapAdapter} from "../../src/structured/adapters/UniswapV3DexSwapAdapter.sol";
import {UniswapV4DexSwapAdapter, V4PoolKey} from "../../src/structured/adapters/UniswapV4DexSwapAdapter.sol";
import {IAggregatorV3, SplitLeg} from "../../src/structured/interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "../../src/structured/interfaces/IEquityCarryOracle.sol";
import {IEquityCarryVaultEventsErrors} from "../../src/structured/interfaces/IEquityCarryVaultEventsErrors.sol";
import {IMorphoBlue, MorphoMarketParams} from "../../src/structured/interfaces/IMorphoBlue.sol";
import {DexSUSDfrSwapRoute, DexTargetSwapRoute} from "../../src/structured/routes/DexSpotSwapRoute.sol";
import {PrimarySUSDfrMintRoute} from "../../src/structured/routes/PrimarySUSDfrMintRoute.sol";

interface IForkCompliance {
    function setAllowed(address account, bool allowed) external;
    function setProtocolExempt(address module, bool exempt) external;
}

interface IForkMorphoSupply {
    function supply(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        bytes memory data
    ) external returns (uint256 assetsSupplied, uint256 sharesSupplied);
}

interface IV4PoolManagerSeed {
    struct ModifyLiquidityParams {
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    function initialize(V4PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(V4PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (int256 callerDelta, int256 feesAccrued);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function clear(address currency, uint256 amount) external;
}

/// @dev Fork-only helper to initialize & seed a Uniswap v4 hookless pool with real rebasing tokens (`QQQx`).
contract V4ForkLiquiditySeeder {
    IV4PoolManagerSeed public immutable pm;

    constructor(address pm_) {
        pm = IV4PoolManagerSeed(pm_);
    }

    function seed(V4PoolKey memory key, uint160 sqrtPriceX96, int24 tickLower, int24 tickUpper, int256 liquidityDelta)
        external
    {
        pm.initialize(key, sqrtPriceX96);
        pm.unlock(abi.encode(key, tickLower, tickUpper, liquidityDelta));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "ONLY_PM");
        (V4PoolKey memory key, int24 tickLower, int24 tickUpper, int256 liq) =
            abi.decode(data, (V4PoolKey, int24, int24, int256));

        (int256 delta,) = pm.modifyLiquidity(
            key,
            IV4PoolManagerSeed.ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickUpper,
                liquidityDelta: liq,
                salt: bytes32(0)
            }),
            ""
        );

        int128 a0 = int128(delta >> 128);
        int128 a1 = int128(delta);
        if (a0 < 0) _settleExact(key.currency0, uint256(uint128(-a0)));
        if (a1 < 0) _settleExact(key.currency1, uint256(uint128(-a1)));
        return "";
    }

    function _settleExact(address token, uint256 owed) internal {
        uint256 rem = owed;
        for (uint256 i = 0; i < 4 && rem > 0; ++i) {
            pm.sync(token);
            // Send `rem == 1 ? 2 : rem` so share-based rebasing tokens with M > 1 move at least 1 share.
            uint256 sendAmt = rem == 1 ? 2 : rem;
            require(IERC20(token).transfer(address(pm), sendAmt), "XFER_FAIL");
            uint256 paid = pm.settle();
            if (paid > rem) {
                pm.clear(token, paid - rem);
                return;
            }
            rem -= paid;
        }
        require(rem == 0, "UNSETTLED");
    }
}

contract ForkFreshFeed is IAggregatorV3 {
    int256 public answer;

    constructor(int256 a) {
        answer = a;
    }

    function decimals() external pure override returns (uint8) {
        return 8;
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, block.timestamp, block.timestamp, 1);
    }
}

/// @title EquityCarryDexMainnetForkTest
/// @notice Live Ethereum Mainnet fork verification proving:
///         1. `UniswapV3DexSwapAdapter` pure-view `quoteExactIn` matches real `SwapRouter02` execution
///            across multi-tick single-hop and 2-hop mainnet pools (`USDC -> WETH`, `USDC -> WETH -> WBTC`,
///            and live `SPYx/USDC 0.3%`).
///         2. `UniswapV4DexSwapAdapter` pure-view `quoteExactIn` matches real `PoolManager` execution on
///            the live `$252k` Ethereum mainnet `sUSDfr/USDC` V4 pool (`0x1d86...d5a`) in both directions.
///         3. `PythAggregatorV3Adapter` reads live Ethereum mainnet Pyth `QQQ/USD` and `SPY/USD`.
///         4. Complete Day-1 DEX-only `EquityCarryVault` (`frQQQ`) lifecycle on live Ethereum mainnet V2
///            (`USDC`, `USDfr`, `sUSDfr`, `MintRedeemController`, `RedemptionQueue`, `MorphoBlue`, `QQQx`)
///            with ZERO OTC maker / primary mint account required.
contract EquityCarryDexMainnetForkTest is Test {
    // Live Ethereum Mainnet Core & DeFi Contracts
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address internal constant WBTC = 0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599;
    address internal constant USDFR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address internal constant SUSDFR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address internal constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address internal constant QUEUE = 0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8;
    address internal constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address internal constant EXIT_ORACLE = 0xa60a8c2824A2696D9D3ff05870cfa3c01BF9C4Eb;
    address internal constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    bytes32 internal constant MORPHO_MARKET_ID = 0xf25b12a81e96dfcc882038cd53ec32a6d74ac46186c867ade041d1cf34e2e897;
    address internal constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address internal constant OPERATIONS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address internal constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;

    address internal constant QQQX = 0xa753A7395cAe905Cd615Da0B82A53E0560f250af;
    address internal constant SPYX = 0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48;

    address internal constant UNIV3_FACTORY = 0x1F98431c8aD98523631AE4a59f267346ea31F984;
    address internal constant UNIV3_ROUTER02 = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;
    address internal constant UNIV4_POOL_MANAGER = 0x000000000004444c5dc75cB358380D2e3dE08A90;
    address internal constant UNIV4_STATE_VIEW = 0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227;
    address internal constant PYTH = 0x4305FB66699C3B2702D4d05CF36551390A4c69C6;
    bytes32 internal constant PYTH_QQQ_USD = 0x9695e2b96ea7b3859da9ed25b7a46a920a776e2fdae19a7bcfdf2b219230452d;
    bytes32 internal constant PYTH_SPY_USD = 0x19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5;
    bytes32 internal constant PYTH_QQQX_USD = 0x178a6f73a5aede9d0d682e86b0047c9f333ed0efe5c6537ca937565219c4054d;
    bytes32 internal constant PYTH_SPYX_USD = 0x2817b78438c769357182c04346fddaad1178c82f4048828fe0997c3c64624e14;
    // Verified live Chainlink 24/5 U.S. Equities AggregatorV3 push feeds on Ethereum mainnet:
    address internal constant CHAINLINK_QQQ_USD_24_5 = 0xA1D955b4E582C784583df7071B8a3Fb6d4bcaC42;
    address internal constant CHAINLINK_SPY_USD_24_5 = 0x25efbA0d9b115D233cfA849F16BA743E8FFba2a1;
    address internal constant XSTOCKS_WHALE = 0x5F7A4c11bde4f218f0025Ef444c369d838ffa2aD;

    bool internal forkReady;
    address internal admin = makeAddr("ecv-fork-admin");
    address internal guardian = makeAddr("ecv-fork-guardian");
    address internal operator = makeAddr("ecv-fork-operator");
    address internal lp = makeAddr("ecv-fork-lp");
    address internal feeRec = makeAddr("ecv-fork-fee");

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function _deployForkVault(address oracleAddr, address routerAddr) internal returns (EquityCarryVault) {
        EquityCarryVault vaultImpl = new EquityCarryVault();
        return EquityCarryVault(
            address(
                new ERC1967Proxy(
                    address(vaultImpl),
                    abi.encodeCall(
                        EquityCarryVault.initialize,
                        (
                            IEquityCarryVaultEventsErrors.InitParams({
                                name: "Forest Road QQQ Equity-Carry Vault",
                                symbol: "frQQQ",
                                initialAdmin: admin,
                                upgrader: TIMELOCK,
                                operator: operator,
                                guardian: guardian,
                                complianceAdmin: admin,
                                usdc: USDC,
                                usdfr: USDFR,
                                susdfr: SUSDFR,
                                controller: CONTROLLER,
                                queue: QUEUE,
                                compliance: COMPLIANCE,
                                morpho: MORPHO,
                                morphoMarketId: MORPHO_MARKET_ID,
                                targetAsset: QQQX,
                                oracle: oracleAddr,
                                router: routerAddr,
                                protocolFeeRecipient: feeRec,
                                distributorFeeRecipient: address(0),
                                tvlCapUsdc: 25_000_000e6,
                                minDepositUsdc: 100e6,
                                minFirstDepositUsdc: 1_000e6,
                                targetLtvBps: 7_000,
                                maxOpenLtvBps: 7_500,
                                rebalanceTriggerLtvBps: 7_800,
                                emergencyDeleverageLtvBps: 8_000,
                                minBufferBps: 500,
                                maxSlippageBps: 200,
                                maxOpenBorrowRateBps: 1_200,
                                managementFeeBps: 50,
                                performanceFeeBps: 1_000,
                                distributorFeeShareBps: 0,
                                epochDuration: 90 days,
                                noticePeriod: 30 days
                            })
                        )
                    )
                )
            )
        );
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 pinBlock = vm.envOr("ECV_FORK_BLOCK", uint256(0));
        if (pinBlock > 0) {
            vm.createSelectFork(rpc, pinBlock);
        } else {
            vm.createSelectFork(rpc);
        }
        forkReady = true;
    }

    function test_mainnetFork_uniV3PureViewQuoterMatchesLiveSwapRouter02() public onFork {
        // 1. Single-hop multi-tick swap: $500,000 USDC -> WETH (0.05% pool)
        UniswapV3DexSwapAdapter v3Weth =
            new UniswapV3DexSwapAdapter(admin, guardian, UNIV3_ROUTER02, UNIV3_FACTORY, USDC, WETH, true);
        DexTargetSwapRoute routeWeth = new DexTargetSwapRoute(USDC, WETH, address(v3Weth), address(this));

        address[] memory t1 = new address[](2);
        t1[0] = USDC;
        t1[1] = WETH;
        uint24[] memory f1 = new uint24[](1);
        f1[0] = 500;

        vm.startPrank(admin);
        v3Weth.bindCallerOnce(address(routeWeth));
        v3Weth.addBidirectionalPath(t1, f1);
        vm.stopPrank();

        uint256 usdcIn = 500_000e6;
        (uint256 quotedWeth, bool okWeth) = routeWeth.quoteBuy(usdcIn, "");
        assertTrue(okWeth && quotedWeth > 0, "USDC->WETH quote failed");

        deal(USDC, address(this), usdcIn);
        IERC20(USDC).approve(address(routeWeth), usdcIn);
        uint256 actualWeth = routeWeth.executeBuy(usdcIn, quotedWeth - 2, lp, "");
        console2.log("UniV3 1-hop USDC->WETH quoted:", quotedWeth, "actual:", actualWeth);
        assertApproxEqAbs(actualWeth, quotedWeth, 2, "1-hop V3 quote vs live execution mismatch");

        // 2. 2-hop multi-tick swap: $100,000 USDC -> WETH (0.05%) -> WBTC (0.3%)
        UniswapV3DexSwapAdapter v3Wbtc =
            new UniswapV3DexSwapAdapter(admin, guardian, UNIV3_ROUTER02, UNIV3_FACTORY, USDC, WBTC, true);
        DexTargetSwapRoute routeWbtc = new DexTargetSwapRoute(USDC, WBTC, address(v3Wbtc), address(this));

        address[] memory t2 = new address[](3);
        t2[0] = USDC;
        t2[1] = WETH;
        t2[2] = WBTC;
        uint24[] memory f2 = new uint24[](2);
        f2[0] = 500;
        f2[1] = 3000;

        vm.startPrank(admin);
        v3Wbtc.bindCallerOnce(address(routeWbtc));
        v3Wbtc.addBidirectionalPath(t2, f2);
        vm.stopPrank();

        uint256 usdcIn2 = 100_000e6;
        (uint256 quotedWbtc, bool okWbtc) = routeWbtc.quoteBuy(usdcIn2, "");
        assertTrue(okWbtc && quotedWbtc > 0, "USDC->WETH->WBTC quote failed");

        deal(USDC, address(this), usdcIn2);
        IERC20(USDC).approve(address(routeWbtc), usdcIn2);
        uint256 actualWbtc = routeWbtc.executeBuy(usdcIn2, quotedWbtc - 2, lp, "");
        console2.log("UniV3 2-hop USDC->WETH->WBTC quoted:", quotedWbtc, "actual:", actualWbtc);
        assertApproxEqAbs(actualWbtc, quotedWbtc, 2, "2-hop V3 quote vs live execution mismatch");

        // 3. Live Ethereum SPYx/USDC 0.3% pool ($2 small trade matching live depth; buy-only allowBtoA = false!)
        UniswapV3DexSwapAdapter v3Spyx =
            new UniswapV3DexSwapAdapter(admin, guardian, UNIV3_ROUTER02, UNIV3_FACTORY, USDC, SPYX, false);
        DexTargetSwapRoute routeSpyx = new DexTargetSwapRoute(USDC, SPYX, address(v3Spyx), address(this));

        address[] memory tSpy = new address[](2);
        tSpy[0] = USDC;
        tSpy[1] = SPYX;
        uint24[] memory fSpy = new uint24[](1);
        fSpy[0] = 3000;

        vm.startPrank(admin);
        v3Spyx.bindCallerOnce(address(routeSpyx));
        v3Spyx.addPath(tSpy, fSpy);
        vm.stopPrank();

        // Verify buy-only V3 adapter reports unavailable for SPYx -> USDC sell (never blocks V4 sell route!)
        (, bool sellAvail) = routeSpyx.quoteSell(1e18, "");
        assertFalse(sellAvail, "Buy-only UniV3 adapter must not quote rebasing SPYx sells");

        (uint256 quotedSpyx, bool okSpyx) = routeSpyx.quoteBuy(2e6, "");
        assertTrue(okSpyx && quotedSpyx > 0, "Live SPYx/USDC V3 quote failed");
        deal(USDC, address(this), 2e6);
        IERC20(USDC).approve(address(routeSpyx), 2e6);
        uint256 actualSpyx = routeSpyx.executeBuy(2e6, quotedSpyx - 2, lp, "");
        console2.log("Live SPYx/USDC V3 quoted:", quotedSpyx, "actual:", actualSpyx);
        assertApproxEqAbs(actualSpyx, quotedSpyx, 2, "Live SPYx/USDC V3 quote mismatch");
    }

    function test_mainnetFork_uniV4PureViewQuoterMatchesLivePoolManagerOnSUSDfr() public onFork {
        UniswapV4DexSwapAdapter v4Susdfr =
            new UniswapV4DexSwapAdapter(admin, guardian, UNIV4_POOL_MANAGER, UNIV4_STATE_VIEW, USDC, SUSDFR);
        DexSUSDfrSwapRoute route = new DexSUSDfrSwapRoute(USDC, SUSDFR, address(v4Susdfr), address(this));

        V4PoolKey[] memory keys = new V4PoolKey[](1);
        keys[0] = V4PoolKey({currency0: USDC, currency1: SUSDFR, fee: 375, tickSpacing: 4, hooks: address(0)});
        bool[] memory zfo = new bool[](1);
        zfo[0] = true; // USDC (0xA0b8) < sUSDfr (0xAF55)

        vm.startPrank(admin);
        v4Susdfr.bindCallerOnce(address(route));
        v4Susdfr.addBidirectionalPath(keys, zfo);
        vm.stopPrank();

        // Live Ethereum sUSDfr/USDC V4 pool (0x1d86...d5a) holds ~$252k USDC liquidity above tick 414192.
        // 1. Sell 50,000 sUSDfr -> USDC (oneForZero, walking up into active liquidity range)
        uint256 susdfrIn = 50_000e24;
        (uint256 quotedUsdc, bool okSell) = route.quoteSell(susdfrIn, "");
        assertTrue(okSell && quotedUsdc > 0, "Live V4 sUSDfr quoteSell failed");

        deal(SUSDFR, address(this), susdfrIn);
        IERC20(SUSDFR).approve(address(route), susdfrIn);
        uint256 actualUsdc = route.executeSell(susdfrIn, quotedUsdc - 2, address(this), "");
        console2.log("Live UniV4 sUSDfr->USDC sell quoted:", quotedUsdc, "actual:", actualUsdc);
        assertApproxEqAbs(actualUsdc, quotedUsdc, 2, "Live V4 sUSDfr sell quote vs execution mismatch");

        // 2. Now buy sUSDfr back with $25,000 USDC (zeroForOne inside active range)
        uint256 usdcIn = 25_000e6;
        (uint256 quotedSusdfr, bool okBuy) = route.quoteBuy(usdcIn, "");
        assertTrue(okBuy && quotedSusdfr > 0, "Live V4 sUSDfr quoteBuy failed");

        IERC20(USDC).approve(address(route), usdcIn);
        uint256 actualSusdfr = route.executeBuy(usdcIn, quotedSusdfr - 1e12, lp, "");
        console2.log("Live UniV4 USDC->sUSDfr buy quoted:", quotedSusdfr, "actual:", actualSusdfr);
        assertApproxEqAbs(actualSusdfr, quotedSusdfr, 2, "Live V4 sUSDfr buy quote vs execution mismatch");
        assertEq(IERC20(USDC).balanceOf(address(v4Susdfr)), 0);
        assertEq(IERC20(SUSDFR).balanceOf(address(v4Susdfr)), 0);
    }

    function test_mainnetFork_pythAdapterReadsLiveEthQQQAndSPY() public onFork {
        PythAggregatorV3Adapter qqqFeed = new PythAggregatorV3Adapter(admin, operator, PYTH, PYTH_QQQ_USD, 200, 8);
        PythAggregatorV3Adapter spyFeed = new PythAggregatorV3Adapter(admin, operator, PYTH, PYTH_SPY_USD, 200, 8);

        (, int256 qqqAns,, uint256 qqqUpd,) = qqqFeed.latestRoundData();
        (, int256 spyAns,, uint256 spyUpd,) = spyFeed.latestRoundData();
        console2.log("Live Pyth QQQ/USD (1e8):", uint256(qqqAns), "updatedAt:", qqqUpd);
        console2.log("Live Pyth SPY/USD (1e8):", uint256(spyAns), "updatedAt:", spyUpd);

        assertGt(qqqAns, 200e8);
        assertLt(qqqAns, 2_000e8);
        assertGt(spyAns, 200e8);
        assertLt(spyAns, 2_000e8);
        assertGt(qqqUpd, 1_700_000_000);
        assertGt(spyUpd, 1_700_000_000);
    }

    function test_mainnetFork_fullDexOnlyEquityCarryVaultLifecycleOnLiveContracts() public onFork {
        // 1. Seed Morpho Blue sUSDfr/USDC borrow liquidity on fork (modeling Treasury/Sentora supply)
        MorphoMarketParams memory mp = IMorphoBlue(MORPHO).idToMarketParams(MORPHO_MARKET_ID);
        deal(USDC, TREASURY_SAFE, 5_000_000e6);
        vm.startPrank(TREASURY_SAFE);
        IERC20(USDC).approve(MORPHO, 5_000_000e6);
        IForkMorphoSupply(MORPHO).supply(mp, 5_000_000e6, 0, TREASURY_SAFE, "");
        vm.stopPrank();

        // 2. Seed a deep Uniswap v4 hookless USDC/QQQx 0.05% pool at $650/QQQx on the fork.
        //    Live QQQx (0xa753...50af) uses BackedAutoFeeTokenImplementation (share-based rebasing with 1-wei
        //    transfer floor rounding), which reverts Uniswap v3 Pool.mint/swap (`M1`/`IIA`) when sold as input,
        //    whereas Uniswap v4 settle-first flash accounting (`UniswapV4DexSwapAdapter`) handles it natively!
        //    USDC (0xA0b8, 6 dec) < QQQx (0xa753, 18 dec).
        //    1 QQQx (1e18) = 650 USDC (650e6) => price = token1/token0 = 1e18 / 650e6 = 1.538461538e9
        //    sqrtPriceX96 = sqrt(1e12 / 650) * 2^96 = 39223.22702763681 * 79228162514264337593543950336
        uint160 sqrtPriceQqq = 3_107_584_118_596_519_000_000_000_000_000_000;
        V4PoolKey memory qqqPoolKey =
            V4PoolKey({currency0: USDC, currency1: QQQX, fee: 500, tickSpacing: 10, hooks: address(0)});
        V4ForkLiquiditySeeder seeder = new V4ForkLiquiditySeeder(UNIV4_POOL_MANAGER);
        deal(USDC, address(seeder), 2_000_000e6);
        // Transfer live rebasing QQQx from top mainnet holder on fork.
        address qqqWhale = 0x5F7A4c11bde4f218f0025Ef444c369d838ffa2aD;
        vm.prank(qqqWhale);
        IERC20(QQQX).transfer(address(seeder), 3_100e18);
        seeder.seed(qqqPoolKey, sqrtPriceQqq, 205_000, 218_000, int256(250_000_000_000_000_000));

        // 3. Deploy unmodified audited EquityCarryVault + Oracle + BestExecutionRouter + DEX Routes ONLY (no OTC maker!)
        ForkFreshFeed feed1 = new ForkFreshFeed(650e8);
        ForkFreshFeed feed2 = new ForkFreshFeed(650e8);

        EquityCarryOracle oracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: admin,
                usdc: USDC,
                usdfr: USDFR,
                susdfr: SUSDFR,
                susdfrExitOracle: EXIT_ORACLE,
                morpho: MORPHO,
                morphoMarketId: MORPHO_MARKET_ID,
                targetAsset: QQQX,
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: address(feed1),
                primaryMaxStale: 100 hours,
                secondaryFeed: address(feed2),
                secondaryMaxStale: 100 hours,
                maxFeedDivergenceBps: 200,
                fallbackToSecondary: true
            })
        );

        BestExecutionRouter router = new BestExecutionRouter(admin, USDC, SUSDFR, QQQX, 100);
        PrimarySUSDfrMintRoute primarySusdfr = new PrimarySUSDfrMintRoute(CONTROLLER, SUSDFR, address(router));
        UniswapV4DexSwapAdapter susdfrV4Adp =
            new UniswapV4DexSwapAdapter(admin, guardian, UNIV4_POOL_MANAGER, UNIV4_STATE_VIEW, USDC, SUSDFR);
        DexSUSDfrSwapRoute susdfrV4Route = new DexSUSDfrSwapRoute(USDC, SUSDFR, address(susdfrV4Adp), address(router));

        UniswapV4DexSwapAdapter qqqV4Adp =
            new UniswapV4DexSwapAdapter(admin, guardian, UNIV4_POOL_MANAGER, UNIV4_STATE_VIEW, USDC, QQQX);
        DexTargetSwapRoute qqqV4Route = new DexTargetSwapRoute(USDC, QQQX, address(qqqV4Adp), address(router));

        EquityCarryVault vault = _deployForkVault(address(oracle), address(router));

        // Wire routes, adapters, compliance, and protocol exemption
        V4PoolKey[] memory sKeys = new V4PoolKey[](1);
        sKeys[0] = V4PoolKey({currency0: USDC, currency1: SUSDFR, fee: 375, tickSpacing: 4, hooks: address(0)});
        bool[] memory sZfo = new bool[](1);
        sZfo[0] = true;

        V4PoolKey[] memory qKeys = new V4PoolKey[](1);
        qKeys[0] = qqqPoolKey;
        bool[] memory qZfo = new bool[](1);
        qZfo[0] = true;

        vm.startPrank(admin);
        router.bindVaultOnce(address(vault));
        router.addSUSDfrRoute(address(primarySusdfr));
        router.addSUSDfrRoute(address(susdfrV4Route));
        router.addTargetRoute(address(qqqV4Route)); // DEX-ONLY: zero OTC maker registered!
        susdfrV4Adp.bindCallerOnce(address(susdfrV4Route));
        susdfrV4Adp.addBidirectionalPath(sKeys, sZfo);
        qqqV4Adp.bindCallerOnce(address(qqqV4Route));
        qqqV4Adp.addBidirectionalPath(qKeys, qZfo);
        address[] memory allowList = new address[](1);
        allowList[0] = lp;
        vault.setDepositorsAllowed(allowList, true, address(0));
        vm.stopPrank();

        vm.startPrank(OPERATIONS_SAFE);
        IForkCompliance(COMPLIANCE).setAllowed(address(vault), true);
        IForkCompliance(COMPLIANCE).setAllowed(address(primarySusdfr), true);
        IForkCompliance(COMPLIANCE).setAllowed(lp, true);
        vm.stopPrank();

        vm.prank(TIMELOCK);
        IForkCompliance(COMPLIANCE).setProtocolExempt(address(vault), true);

        // 4. Epoch #1: Deposit $50,000 USDC -> Settle purely via DEX (V4 sUSDfr + V4 QQQx!) -> Claim frQQQ
        _runFullDexOnlyQuarter(vault, susdfrV4Adp);
    }

    function _runFullDexOnlyQuarter(EquityCarryVault vault, UniswapV4DexSwapAdapter susdfrV4Adp) internal {
        uint256 depAmt = 50_000e6;
        deal(USDC, lp, depAmt);
        vm.startPrank(lp);
        IERC20(USDC).approve(address(vault), depAmt);
        vault.requestDeposit(depAmt, lp);
        vm.stopPrank();

        bytes[] memory susdfrData = new bytes[](2);
        bytes[] memory targetData = new bytes[](1);
        vm.prank(operator);
        vault.settleDepositEpochAndDeploy(0, 0, 0, susdfrData, targetData); // Stage collateral-only 0% LTV first!

        vm.prank(lp);
        uint256 shares = vault.claimDeposit(1, lp);
        assertEq(shares, 50_000e18);

        // 5. Execute Path 2 JIT TWAP tranche ($30,000 USDC borrow -> Uniswap v4 QQQx buy!)
        SplitLeg[] memory emptySplit = new SplitLeg[](0);
        vm.prank(operator);
        uint256 qqqBought = vault.deployTargetTranche(30_000e6, 0, emptySplit, targetData);
        console2.log("Mainnet fork DEX-only JIT TWAP QQQx acquired:", qqqBought);
        assertGt(qqqBought, 45e18); // ~$30k / $650 = ~46.15 QQQx

        // 6. Full Quarterly Redeem Unwind purely via Uniswap V4 (QQQx -> USDC) + Uniswap V4 (sUSDfr -> USDC)!
        vm.prank(lp);
        vault.requestRedeem(shares);

        vm.warp(block.timestamp + 91 days);
        vm.startPrank(operator);
        vault.startRedeemEpochUnwind();
        (,,, uint256 trackedQqq) = vault.trackedPositions();
        vault.unwindTargetForEpoch(trackedQqq, 0, true, emptySplit, targetData);
        (uint256 remDebt,,,) = _readMorphoDebt(address(vault));
        if (remDebt > 0) {
            vault.repayMorphoFromIdle(remDebt);
        }
        (uint256 trackedColl,,,) = vault.trackedPositions();
        vault.withdrawMorphoCollateral(trackedColl);

        // 6a. Safety verification: the live 0.0375% sUSDfr/USDC V4 pool currently trades ~10% below NAV ($0.94 vs $1.05).
        //     Verify EquityCarryVault's 2% oracle collar REJECTS selling into a 10%-discounted DEX pool!
        vm.expectPartialRevert(UniswapV4DexSwapAdapter.UniV4Adapter_SlippageExceeded.selector);
        vault.exitSUSDfrViaBestDex(trackedColl, 0, susdfrData);
        vm.stopPrank();

        // 6b. Add a NAV-aligned 0.01% sUSDfr/USDC V4 pool ($1.0511) as path 1 on `susdfrV4Adp` and verify
        //     auto-best selection picks the NAV pool over the discounted pool and settles 100% on DEX!
        _addNavAlignedSusdfrV4Pool(susdfrV4Adp);

        vm.startPrank(operator);
        vault.exitSUSDfrViaBestDex(trackedColl, 0, susdfrData);
        vault.finalizeRedeemEpoch();
        vm.stopPrank();

        uint256 lpUsdcBefore = IERC20(USDC).balanceOf(lp);
        vm.prank(lp);
        uint256 payout = vault.claimRedeem(1, lp);
        assertEq(IERC20(USDC).balanceOf(lp) - lpUsdcBefore, payout);
        console2.log("Mainnet fork DEX-only full quarter payout USDC (1e6):", payout);
        assertGt(payout, 48_000e6, "Expected clean DEX-only round-trip payout");
    }

    function _addNavAlignedSusdfrV4Pool(UniswapV4DexSwapAdapter susdfrV4Adp) internal {
        // 1 sUSDfr (1e24) = 1.0511 USDC (1.0511e6) => sqrtPriceX96 = sqrt(1e18 / 1.0511) * 2^96
        uint160 sqrtPriceSusdfrNav = 77_278_300_731_869_847_000_000_000_000_000_000_000;
        V4PoolKey memory navKey =
            V4PoolKey({currency0: USDC, currency1: SUSDFR, fee: 100, tickSpacing: 2, hooks: address(0)});
        V4ForkLiquiditySeeder seeder = new V4ForkLiquiditySeeder(UNIV4_POOL_MANAGER);
        deal(USDC, address(seeder), 250_000e6);
        deal(SUSDFR, address(seeder), 250_000e24);
        seeder.seed(navKey, sqrtPriceSusdfrNav, 413_800, 414_200, int256(1e22));

        V4PoolKey[] memory keys = new V4PoolKey[](1);
        keys[0] = navKey;
        bool[] memory zfo = new bool[](1);
        zfo[0] = true;
        vm.prank(admin);
        susdfrV4Adp.addBidirectionalPath(keys, zfo);
    }

    function _readMorphoDebt(address vaultAddr)
        internal
        view
        returns (uint256 debtUsdc, uint256 collUsdc, uint256 ltvBps, uint256 borrowRateBps)
    {
        IEquityCarryOracle o = IEquityCarryOracle(EquityCarryVault(vaultAddr).oracle());
        (collUsdc, debtUsdc, ltvBps, borrowRateBps) = o.morphoPositionHealth(vaultAddr);
    }

    /// @notice Live Ethereum mainnet verification of real `QQQx` + `SPYx` tokens, live Chainlink 24/5
    ///         (`0xA1D9...C42` & `0x25ef...2a1`) + live Pyth 24/7 `Crypto.SPYX/USD` (`0x2817...4e14`) dual-feed
    ///         agreement & failover inside unmodified `EquityCarryOracle`, live `MorphoBlue` `sUSDfr/USDC`
    ///         market parameters, and bidirectional Uniswap v4 swap of real rebasing `SPYx` (`token0 = SPYx < USDC`).
    function test_mainnetFork_liveChainlinkAndPythFeedsWithRealQQQxAndSPYxAndMorpho() public onFork {
        // 1. Verify live Chainlink QQQ-USD (24/5) wired directly into unmodified EquityCarryOracle for real QQQx
        EquityCarryOracle qqqOracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: admin,
                usdc: USDC,
                usdfr: USDFR,
                susdfr: SUSDFR,
                susdfrExitOracle: EXIT_ORACLE,
                morpho: MORPHO,
                morphoMarketId: MORPHO_MARKET_ID,
                targetAsset: QQQX,
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: CHAINLINK_QQQ_USD_24_5,
                primaryMaxStale: 100 hours,
                secondaryFeed: address(0),
                secondaryMaxStale: 0,
                maxFeedDivergenceBps: 0,
                fallbackToSecondary: false
            })
        );
        uint256 qqqPriceWad = qqqOracle.targetPriceWad();
        console2.log("Live Chainlink QQQ-USD (24/5) via EquityCarryOracle (1e18):", qqqPriceWad);
        assertGt(qqqPriceWad, 200e18);
        assertLt(qqqPriceWad, 2_000e18);

        // 2. Verify live Chainlink SPY-USD (24/5) + live Pyth 24/7 Crypto.SPYX/USD dual-feed agreement AND failover!
        PythAggregatorV3Adapter spyPyth247 = new PythAggregatorV3Adapter(admin, operator, PYTH, PYTH_SPYX_USD, 200, 8);
        EquityCarryOracle spyOracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: admin,
                usdc: USDC,
                usdfr: USDFR,
                susdfr: SUSDFR,
                susdfrExitOracle: EXIT_ORACLE,
                morpho: MORPHO,
                morphoMarketId: MORPHO_MARKET_ID,
                targetAsset: SPYX,
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: CHAINLINK_SPY_USD_24_5,
                primaryMaxStale: 100 hours,
                secondaryFeed: address(spyPyth247),
                secondaryMaxStale: 100 hours,
                maxFeedDivergenceBps: 200,
                fallbackToSecondary: true
            })
        );
        uint256 spyPriceWad = spyOracle.targetPriceWad();
        (, int256 clSpyAns,,,) = IAggregatorV3(CHAINLINK_SPY_USD_24_5).latestRoundData();
        (, int256 pythSpyAns,,,) = spyPyth247.latestRoundData();
        console2.log("Live Chainlink SPY-USD (24/5) (1e8):", uint256(clSpyAns));
        console2.log("Live Pyth Crypto.SPYX/USD (24/7) (1e8):", uint256(pythSpyAns));
        console2.log("Live dual-feed EquityCarryOracle SPYx price (1e18):", spyPriceWad);
        assertEq(spyPriceWad, uint256(clSpyAns) * 1e10, "Expected primary Chainlink price when both agree");
        assertGt(spyPriceWad, 200e18);
        assertLt(spyPriceWad, 2_000e18);

        // Verify live Morpho Blue sUSDfr/USDC market health & parameters
        MorphoMarketParams memory mp = IMorphoBlue(MORPHO).idToMarketParams(MORPHO_MARKET_ID);
        assertEq(mp.loanToken, USDC);
        assertEq(mp.collateralToken, SUSDFR);
        assertEq(mp.lltv, 0.86e18);
        (,,, uint256 liveBorrowBps) = spyOracle.morphoPositionHealth(address(this));
        console2.log("Live Ethereum Morpho Blue sUSDfr/USDC borrow APR (bps):", liveBorrowBps);
        assertLt(liveBorrowBps, 10_000);
        assertTrue(spyOracle.isCreditExitHealthy());

        // 3. Verify live SPYx (currency0 = SPYx < currency1 = USDC!) bidirectional buy & sell on Uniswap v4
        _verifyLiveSpyxV4RoundTrip();

        // 4. Prove weekend failover: advance clock +55 hours so 24/5 Chainlink SPY-USD expires (>100h),
        //    while 24/7 Pyth Crypto.SPYX/USD remains fresh (<100h)!
        vm.warp(block.timestamp + 55 hours);
        uint256 failoverPrice = spyOracle.targetPriceWad();
        console2.log("Live SPYx weekend failover to 24/7 Pyth Crypto.SPYX/USD (1e18):", failoverPrice);
        assertEq(
            failoverPrice, uint256(pythSpyAns) * 1e10, "Expected automatic failover to live 24/7 Pyth Crypto.SPYX/USD"
        );
    }

    function _verifyLiveSpyxV4RoundTrip() internal {
        //    1 SPYx (1e18) = 710 USDC (710e6) => price = token1/token0 = 710e6 / 1e18 = 7.1e-10
        //    sqrtPriceX96 = sqrt(7.1e-10) * 2^96 = 2.664582518894845e-5 * 79228162514264337593543950336
        uint160 sqrtPriceSpy = 2_111_099_763_634_935_400_000_000;
        V4PoolKey memory spyKey =
            V4PoolKey({currency0: SPYX, currency1: USDC, fee: 500, tickSpacing: 10, hooks: address(0)});
        V4ForkLiquiditySeeder spySeeder = new V4ForkLiquiditySeeder(UNIV4_POOL_MANAGER);
        deal(USDC, address(spySeeder), 2_000_000e6);
        vm.prank(XSTOCKS_WHALE);
        IERC20(SPYX).transfer(address(spySeeder), 2_800e18);
        // Tick for 7.1e-10 is approx -210665; seed [-217000, -204000]
        spySeeder.seed(spyKey, sqrtPriceSpy, -217_000, -204_000, int256(250_000_000_000_000_000));

        UniswapV4DexSwapAdapter spyV4Adp =
            new UniswapV4DexSwapAdapter(admin, guardian, UNIV4_POOL_MANAGER, UNIV4_STATE_VIEW, USDC, SPYX);
        DexTargetSwapRoute spyRoute = new DexTargetSwapRoute(USDC, SPYX, address(spyV4Adp), address(this));

        V4PoolKey[] memory keys = new V4PoolKey[](1);
        keys[0] = spyKey;
        bool[] memory zfo = new bool[](1);
        zfo[0] = false; // A = USDC (currency1) -> B = SPYx (currency0) => oneForZero

        vm.startPrank(admin);
        spyV4Adp.bindCallerOnce(address(spyRoute));
        spyV4Adp.addBidirectionalPath(keys, zfo);
        vm.stopPrank();

        // Buy SPYx with $25,000 USDC
        uint256 usdcIn = 25_000e6;
        (uint256 qSpy, bool okBuy) = spyRoute.quoteBuy(usdcIn, "");
        assertTrue(okBuy && qSpy > 30e18);
        deal(USDC, address(this), usdcIn);
        IERC20(USDC).approve(address(spyRoute), usdcIn);
        uint256 actualSpy = spyRoute.executeBuy(usdcIn, qSpy - 1e12, address(this), "");
        console2.log("Live SPYx V4 buy quoted:", qSpy, "actual:", actualSpy);
        assertApproxEqAbs(actualSpy, qSpy, 4, "Live SPYx V4 buy quote mismatch");

        // Sell real rebasing SPYx back to USDC (currency0 -> currency1, settle-first flash accounting!)
        (uint256 qUsdc, bool okSell) = spyRoute.quoteSell(actualSpy, "");
        assertTrue(okSell && qUsdc > 24_000e6);
        IERC20(SPYX).approve(address(spyRoute), actualSpy);
        uint256 actualUsdcOut = spyRoute.executeSell(actualSpy, qUsdc - 10, address(this), "");
        console2.log("Live SPYx V4 sell quoted:", qUsdc, "actual:", actualUsdcOut);
        assertApproxEqAbs(actualUsdcOut, qUsdc, 4, "Live SPYx V4 sell quote mismatch");
        assertEq(IERC20(SPYX).balanceOf(address(spyV4Adp)), 0);
        assertEq(IERC20(USDC).balanceOf(address(spyV4Adp)), 0);
    }

    function test_mainnetFork_curveAdapterReceiverProbeAgainstLiveCurveNgAndLegacy3Pool() public onFork {
        // 1. Live Ethereum mainnet Curve StableSwap-NG USDe/USDC pool (`0x0295...4d72`, Vyper 0.3.10)
        //    Must ACCEPT `supportsReceiver = true` and execute a live 5-arg swap with exact quote parity!
        address curveUsdeUsdcNg = 0x02950460E2b9529D0E00284A5fA2d7bDF3fA4d72;
        address usde = 0x4c9EDD5852cd905f086C759E8383e09bff1E68B3;
        CurveStableSwapNgAdapter ngAdapter = new CurveStableSwapNgAdapter(admin, guardian, USDC, usde);
        vm.startPrank(admin);
        ngAdapter.bindCallerOnce(address(this));
        ngAdapter.addPool(curveUsdeUsdcNg, 1, 0, true);
        vm.stopPrank();

        uint256 usdcIn = 1_000e6;
        (uint256 quotedUsde, bool okNg) = ngAdapter.quoteExactIn(USDC, usde, usdcIn, "");
        assertTrue(okNg && quotedUsde > 900e18, "Expected live Curve StableSwap-NG quote");
        deal(USDC, address(this), usdcIn);
        IERC20(USDC).approve(address(ngAdapter), usdcIn);
        uint256 actualUsde = ngAdapter.swapExactIn(USDC, usde, usdcIn, quotedUsde - 1e15, address(this), "");
        console2.log("Live Curve StableSwap-NG USDC->USDe quoted:", quotedUsde, "actual:", actualUsde);
        assertEq(actualUsde, quotedUsde, "Curve StableSwap-NG 5-arg receiver swap mismatch");

        // 2. Live Ethereum mainnet legacy 4-arg Curve 3pool (`0xbEbc...1C7`)
        //    Must REJECT `supportsReceiver = true` fail-closed and ACCEPT `supportsReceiver = false`!
        address curve3Pool = 0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7;
        address dai = 0x6B175474E89094C44Da98b954EedeAC495271d0F;
        CurveStableSwapNgAdapter legacyAdapter = new CurveStableSwapNgAdapter(admin, guardian, USDC, dai);
        vm.startPrank(admin);
        legacyAdapter.bindCallerOnce(address(this));
        vm.expectRevert(CurveStableSwapNgAdapter.CurveAdapter_InvalidPoolConfig.selector);
        legacyAdapter.addPool(curve3Pool, 1, 0, true);
        legacyAdapter.addPool(curve3Pool, 1, 0, false);
        vm.stopPrank();

        (uint256 quotedDai, bool okLegacy) = legacyAdapter.quoteExactIn(USDC, dai, usdcIn, "");
        assertTrue(okLegacy && quotedDai > 900e18, "Expected live Curve 3pool quote");
        deal(USDC, address(this), usdcIn);
        IERC20(USDC).approve(address(legacyAdapter), usdcIn);
        uint256 actualDai = legacyAdapter.swapExactIn(USDC, dai, usdcIn, quotedDai - 1e15, address(this), "");
        console2.log("Live Curve legacy 3pool USDC->DAI quoted:", quotedDai, "actual:", actualDai);
        assertEq(actualDai, quotedDai, "Curve legacy 4-arg swap mismatch");
    }
}
