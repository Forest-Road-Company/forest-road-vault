// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {EquityCarryOracle} from "../../src/structured/EquityCarryOracle.sol";
import {IEquityCarryOracle} from "../../src/structured/interfaces/IEquityCarryOracle.sol";
import {MorphoMarketParams, MorphoMarketState, MorphoPosition} from "../../src/structured/interfaces/IMorphoBlue.sol";
import {
    MockAggregatorV3,
    MockERC20Dec,
    MockExitOracle,
    MockImpairment,
    MockIrm,
    MockMorphoLite,
    MockSentoraERC4626,
    MockSusdfrToken
} from "./BestExecutionRouter.t.sol";

contract EquityCarryOracleTest is Test {
    MockERC20Dec internal usdc;
    MockERC20Dec internal usdfr;
    MockImpairment internal imp;
    MockSusdfrToken internal susdfr;
    MockERC20Dec internal spyx;
    MockExitOracle internal exitOracle;
    MockAggregatorV3 internal primaryFeed;
    MockAggregatorV3 internal secondaryFeed;
    MockIrm internal irm;
    MockMorphoLite internal morpho;
    bytes32 internal marketId = keccak256("FRV_MORPHO_SPYX_TEST");

    EquityCarryOracle internal oracle;
    address internal vaultAddr = makeAddr("vault");

    function setUp() public {
        vm.warp(1_797_000_000);
        usdc = new MockERC20Dec("USD Coin", "USDC", 6);
        usdfr = new MockERC20Dec("USDfr", "USDfr", 18);
        imp = new MockImpairment();
        susdfr = new MockSusdfrToken(address(imp));
        spyx = new MockERC20Dec("SP500 xStock", "SPYx", 18);

        exitOracle = new MockExitOracle(1.051152e18); // Live 10 Dec 2026 sUSDfr rate!
        primaryFeed = new MockAggregatorV3(8, 721_60000000); // $721.60 SPYx
        secondaryFeed = new MockAggregatorV3(8, 722_00000000); // $722.00 (+5.5 bps)
        irm = new MockIrm(1_902_587_519); // ~6.00% APR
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
                totalSupplyAssets: 10_000_000e6,
                totalSupplyShares: 10_000_000e6,
                totalBorrowAssets: 1_000_000e6,
                totalBorrowShares: 1_000_000e12,
                lastUpdate: uint128(block.timestamp),
                fee: 0
            })
        );

        oracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: address(this),
                usdc: address(usdc),
                usdfr: address(usdfr),
                susdfr: address(susdfr),
                susdfrExitOracle: address(exitOracle),
                morpho: address(morpho),
                morphoMarketId: marketId,
                targetAsset: address(spyx),
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: address(primaryFeed),
                primaryMaxStale: 1 hours,
                secondaryFeed: address(secondaryFeed),
                secondaryMaxStale: 1 hours,
                maxFeedDivergenceBps: 100, // 1.00% max divergence
                fallbackToSecondary: false
            })
        );
    }

    function test_pricingConversionsAndCollar() public view {
        // 1e24 sUSDfr at $1.051152 = 1_051_152 USDC base units.
        assertEq(oracle.susdfrToUsdc(1e24), 1_051_152);
        // 100 SPYx at $721.60 = $72,160.00 USDC.
        assertEq(oracle.targetToUsdc(100e18), 72_160_000_000);
        // Collar ±50 bps around $72,160: $72,000 passes, $73,000 fails.
        assertTrue(oracle.isWithinTargetPriceCollar(72_000e6, 100e18, 50));
        assertFalse(oracle.isWithinTargetPriceCollar(73_000e6, 100e18, 50));
        assertFalse(oracle.isWithinTargetPriceCollar(0, 100e18, 50));
    }

    function test_feedFailClosedGuards() public {
        // 1. Secondary feed diverges > 100 bps ($740 vs $721.60 -> +255 bps) -> reverts.
        secondaryFeed.setRound(2, 740e8, block.timestamp, 2);
        vm.expectRevert(abi.encodeWithSelector(EquityCarryOracle.Oracle_FeedDivergence.selector, 721.6e18, 740e18));
        oracle.targetPriceWad();

        // 2. Stale primary feed (> 1 hour old) -> reverts.
        secondaryFeed.setRound(3, 722e8, block.timestamp, 3);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.expectRevert(
            abi.encodeWithSelector(
                EquityCarryOracle.Oracle_StaleFeed.selector,
                address(primaryFeed),
                block.timestamp - 3601,
                block.timestamp
            )
        );
        oracle.targetPriceWad();

        // 3. Incomplete round -> reverts.
        primaryFeed.setRound(5, 721_60000000, block.timestamp, 4);
        vm.expectRevert(abi.encodeWithSelector(EquityCarryOracle.Oracle_IncompleteRound.selector, address(primaryFeed)));
        oracle.targetPriceWad();

        // 4. Non-positive answer -> reverts.
        primaryFeed.setRound(5, 0, block.timestamp, 5);
        vm.expectRevert(EquityCarryOracle.Oracle_ZeroPrice.selector);
        oracle.targetPriceWad();
    }

    function test_morphoPositionHealth_compoundsLiveInterestConservativeUp() public {
        // Vault holds 100,000 sUSDfr (~$105,115.20) and borrowed $70,000 USDC (70k / 1M shares).
        morpho.setPosition(
            marketId, vaultAddr, MorphoPosition({supplyShares: 0, borrowShares: 70_000e12, collateral: 100_000e24})
        );

        (uint256 c0, uint256 d0, uint256 ltv0, uint256 rateBps) = oracle.morphoPositionHealth(vaultAddr);
        assertEq(c0, 105_115_200_000);
        assertApproxEqAbs(d0, 70_000e6, 2);
        assertApproxEqAbs(ltv0, 6660, 2); // ~66.60% LTV
        assertApproxEqAbs(rateBps, 600, 2); // ~6.00% APR

        // Warp 90 days (1 quarter) without Morpho accrueInterest -> live debt must reflect ~1.5% quarterly interest!
        vm.warp(block.timestamp + 90 days);
        (, uint256 d90, uint256 ltv90,) = oracle.morphoPositionHealth(vaultAddr);
        assertGt(d90, 71_000e6, "90d compounded interest must be accrued in live debt");
        assertGt(ltv90, ltv0);
    }

    function test_creditExitHealth_reflectsStage2PastDueAndPause() public {
        assertTrue(oracle.isCreditExitHealthy());

        // Stage 2 unresolved past-due exposure triggers unhealthy exit!
        imp.setPastDue(1e18);
        assertFalse(oracle.isCreditExitHealthy());
        imp.setPastDue(0);
        assertTrue(oracle.isCreditExitHealthy());

        // USDfr pause triggers unhealthy exit!
        usdfr.setPaused(true);
        assertFalse(oracle.isCreditExitHealthy());
        usdfr.setPaused(false);

        // Missing impairment source fails closed!
        susdfr.setImpairmentSource(address(0));
        assertFalse(oracle.isCreditExitHealthy());
    }

    function test_erc4626ShareMode_pricesSentoraVaultCorrectly() public {
        MockSentoraERC4626 sentora = new MockSentoraERC4626(usdc);
        usdc.mint(address(this), 1_000_000e6);
        usdc.approve(address(sentora), 1_000_000e6);
        sentora.deposit(1_000_000e6, address(this));
        // Add +8% yield -> 1 share = $1.08 USDC.
        usdc.mint(address(sentora), 80_000e6);

        EquityCarryOracle senOracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: address(this),
                usdc: address(usdc),
                usdfr: address(usdfr),
                susdfr: address(susdfr),
                susdfrExitOracle: address(exitOracle),
                morpho: address(morpho),
                morphoMarketId: marketId,
                targetAsset: address(sentora),
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.ERC4626Share,
                primaryFeed: address(0),
                primaryMaxStale: 0,
                secondaryFeed: address(0),
                secondaryMaxStale: 0,
                maxFeedDivergenceBps: 0,
                fallbackToSecondary: false
            })
        );

        assertApproxEqAbs(senOracle.targetPriceWad(), 1.08e18, 1e13);
        assertApproxEqAbs(senOracle.targetToUsdc(100_000e6), 108_000e6, 2);
    }
}
