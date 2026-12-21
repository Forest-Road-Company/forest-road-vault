// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {BestExecutionRouter} from "../../src/structured/BestExecutionRouter.sol";
import {CowOrderEscrow} from "../../src/structured/CowOrderEscrow.sol";
import {EquityCarryOracle} from "../../src/structured/EquityCarryOracle.sol";
import {EquityCarryVault} from "../../src/structured/EquityCarryVault.sol";
import {IAggregatorV3} from "../../src/structured/interfaces/IBestExecutionRoute.sol";
import {IComposableCoW} from "../../src/structured/interfaces/IComposableCoW.sol";
import {IEquityCarryOracle} from "../../src/structured/interfaces/IEquityCarryOracle.sol";
import {IEquityCarryVaultEventsErrors} from "../../src/structured/interfaces/IEquityCarryVaultEventsErrors.sol";
import {IGPv2Settlement} from "../../src/structured/interfaces/IGPv2Settlement.sol";
import {IMorphoBlue, MorphoMarketParams} from "../../src/structured/interfaces/IMorphoBlue.sol";
import {PrimarySUSDfrMintRoute} from "../../src/structured/routes/PrimarySUSDfrMintRoute.sol";

interface IForkComplianceCow {
    function setAllowed(address account, bool allowed) external;
}

interface IForkMorphoSupplyCow {
    function supply(
        MorphoMarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalf,
        bytes memory data
    ) external returns (uint256 assetsSupplied, uint256 sharesSupplied);
}

interface IGPv2AllowListAuthentication {
    function manager() external view returns (address);
    function addSolver(address solver) external;
    function isSolver(address prospectiveSolver) external view returns (bool);
}

interface IGPv2SettlementSettle {
    struct Trade {
        uint256 sellTokenIndex;
        uint256 buyTokenIndex;
        address receiver;
        uint256 sellAmount;
        uint256 buyAmount;
        uint32 validTo;
        bytes32 appData;
        uint256 feeAmount;
        uint256 flags;
        uint256 executedAmount;
        bytes signature;
    }

    struct Interaction {
        address target;
        uint256 value;
        bytes callData;
    }

    function authenticator() external view returns (address);

    function settle(
        address[] calldata tokens,
        uint256[] calldata clearingPrices,
        Trade[] calldata trades,
        Interaction[][3] calldata interactions
    ) external;

    function freeFilledAmountStorage(bytes[] calldata orderUids) external;
}

contract CowForkFreshFeed is IAggregatorV3 {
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

/// @title EquityCarryCowMainnetForkTest
/// @notice Live Ethereum Mainnet fork verification proving 100% cryptographic & runtime compatibility
///         of `EquityCarryVault` + `CowOrderEscrow` against the REAL deployed Ethereum Mainnet:
///         - `GPv2Settlement` (`0x9008D19f58AAbD9eD0D60971565AA8510560ab41`)
///         - `GPv2VaultRelayer` (`0xC92E8bdf79f0507f65a392b0ab4667716BFE0110`)
///         - `ComposableCoW` (`0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74`)
///         - `TWAP` handler (`0x6cF1e9cA41f7611dEf408122793c358a3d11E5a5`)
///         - Real `USDC`, `QQQx`, `USDfr`, `sUSDfr`, and `Morpho Blue`.
contract EquityCarryCowMainnetForkTest is Test {
    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant USDFR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address internal constant SUSDFR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address internal constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address internal constant QUEUE = 0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8;
    address internal constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address internal constant OPS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address internal constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address internal constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    bytes32 internal constant MORPHO_MARKET_ID = 0xf25b12a81e96dfcc882038cd53ec32a6d74ac46186c867ade041d1cf34e2e897;
    address internal constant SUSDFR_EXIT_ORACLE = 0xa60a8c2824A2696D9D3ff05870cfa3c01BF9C4Eb;
    address internal constant QQQX = 0xa753A7395cAe905Cd615Da0B82A53E0560f250af;
    address internal constant CHAINLINK_QQQ = 0xA1D955b4E582C784583df7071B8a3Fb6d4bcaC42;
    address internal constant XSTOCKS_WHALE = 0x5F7A4c11bde4f218f0025Ef444c369d838ffa2aD;

    address internal constant COW_SETTLEMENT = 0x9008D19f58AAbD9eD0D60971565AA8510560ab41;
    address internal constant COW_RELAYER = 0xC92E8bdf79f0507f65a392b0ab4667716BFE0110;
    address internal constant COMPOSABLE_COW = 0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74;
    address internal constant COW_TWAP_HANDLER = 0x6cF1e9cA41f7611dEf408122793c358a3d11E5a5;

    uint256 internal constant FLAGS_PRESIGN = 0x60; // sell, fill-or-kill, erc20, erc20, presign (scheme=3 << 5)
    uint256 internal constant FLAGS_EIP1271 = 0x40; // sell, fill-or-kill, erc20, erc20, eip1271 (scheme=2 << 5)
    bytes32 internal constant APP_DATA = keccak256("{\"version\":\"1.3.0\",\"appCode\":\"ForestRoadVaultMainnetFork\"}");

    address internal admin = makeAddr("forkAdmin");
    address internal operator = makeAddr("forkOperator");
    address internal guardian = makeAddr("forkGuardian");
    address internal lp = makeAddr("forkLp");
    address internal solver = makeAddr("forkCowSolver");

    EquityCarryOracle internal oracle;
    BestExecutionRouter internal router;
    PrimarySUSDfrMintRoute internal primaryRoute;
    EquityCarryVault internal vault;
    CowOrderEscrow internal cowEscrow;
    uint256 internal spotQqqPrice8;

    struct ActiveOrderView {
        bool active;
        bool isBuy;
        bool isTwap;
        uint16 numParts;
        uint32 startTime;
        uint32 partDuration;
        uint32 validTo;
        bytes32 orderId;
        bytes32 appData;
        uint256 partSellAmount;
        uint256 minPartLimit;
        uint256 totalSellAmount;
    }

    function _word(bytes memory raw, uint256 index) internal pure returns (uint256 w) {
        assembly {
            w := mload(add(add(raw, 0x20), mul(index, 0x20)))
        }
    }

    function _escrowActiveOrder() internal view returns (ActiveOrderView memory ao) {
        (bool ok, bytes memory raw) = address(cowEscrow).staticcall(abi.encodeWithSignature("activeOrder()"));
        require(ok && raw.length == 384, "ACTIVE_ORDER_CALL_FAILED");
        ao.active = _word(raw, 0) != 0;
        ao.isBuy = _word(raw, 1) != 0;
        ao.isTwap = _word(raw, 2) != 0;
        ao.numParts = uint16(_word(raw, 3));
        ao.startTime = uint32(_word(raw, 4));
        ao.partDuration = uint32(_word(raw, 5));
        ao.validTo = uint32(_word(raw, 6));
        ao.orderId = bytes32(_word(raw, 7));
        ao.appData = bytes32(_word(raw, 8));
        ao.partSellAmount = _word(raw, 9);
        ao.minPartLimit = _word(raw, 10);
        ao.totalSellAmount = _word(raw, 11);
    }

    function _skipUnlessFork() internal view returns (bool) {
        if (block.chainid != 1 || COW_SETTLEMENT.code.length == 0) {
            return true;
        }
        return false;
    }

    function _buildForkInitParams() internal view returns (IEquityCarryVaultEventsErrors.InitParams memory p) {
        p.name = "Forest Road QQQ Equity-Carry Vault";
        p.symbol = "frQQQ";
        p.initialAdmin = admin;
        p.upgrader = TIMELOCK;
        p.operator = operator;
        p.guardian = guardian;
        p.complianceAdmin = OPS_SAFE;
        p.usdc = USDC;
        p.usdfr = USDFR;
        p.susdfr = SUSDFR;
        p.controller = CONTROLLER;
        p.queue = QUEUE;
        p.compliance = COMPLIANCE;
        p.morpho = MORPHO;
        p.morphoMarketId = MORPHO_MARKET_ID;
        p.targetAsset = QQQX;
        p.oracle = address(oracle);
        p.router = address(router);
        p.protocolFeeRecipient = admin;
        p.distributorFeeRecipient = address(0);
        p.tvlCapUsdc = 25_000_000e6;
        p.minDepositUsdc = 100e6;
        p.minFirstDepositUsdc = 1_000e6;
        p.targetLtvBps = 7_000;
        p.maxOpenLtvBps = 7_500;
        p.rebalanceTriggerLtvBps = 7_800;
        p.emergencyDeleverageLtvBps = 8_000;
        p.minBufferBps = 500;
        p.maxSlippageBps = 100;
        p.maxOpenBorrowRateBps = 1_200;
        p.managementFeeBps = 50;
        p.performanceFeeBps = 500;
        p.distributorFeeShareBps = 0;
        p.epochDuration = 90 days;
        p.noticePeriod = 30 days;
    }

    function _deployForkVault() internal {
        (, int256 livePrice,,,) = IAggregatorV3(CHAINLINK_QQQ).latestRoundData();
        require(livePrice > 0, "BAD_CHAINLINK_QQQ");
        spotQqqPrice8 = uint256(livePrice);
        CowForkFreshFeed freshFeed = new CowForkFreshFeed(livePrice);

        oracle = new EquityCarryOracle(
            EquityCarryOracle.ConstructorParams({
                initialAdmin: admin,
                usdc: USDC,
                usdfr: USDFR,
                susdfr: SUSDFR,
                susdfrExitOracle: SUSDFR_EXIT_ORACLE,
                morpho: MORPHO,
                morphoMarketId: MORPHO_MARKET_ID,
                targetAsset: QQQX,
                targetPriceMode: IEquityCarryOracle.TargetPriceMode.AggregatorFeed,
                primaryFeed: address(freshFeed),
                primaryMaxStale: 100 hours,
                secondaryFeed: address(0),
                secondaryMaxStale: 0,
                maxFeedDivergenceBps: 0,
                fallbackToSecondary: false
            })
        );
        router = new BestExecutionRouter(admin, USDC, SUSDFR, QQQX, 50);
        primaryRoute = new PrimarySUSDfrMintRoute(CONTROLLER, SUSDFR, address(router));
        EquityCarryVault impl = new EquityCarryVault();
        bytes memory initData = abi.encodeCall(EquityCarryVault.initialize, (_buildForkInitParams()));
        vault = EquityCarryVault(address(new ERC1967Proxy(address(impl), initData)));
        cowEscrow = new CowOrderEscrow(address(vault), USDC, QQQX, COW_SETTLEMENT, COMPOSABLE_COW, COW_TWAP_HANDLER);

        vm.startPrank(admin);
        router.bindVaultOnce(address(vault));
        router.addSUSDfrRoute(address(primaryRoute));
        vault.setCowOrderEscrow(address(cowEscrow));
        vm.stopPrank();

        vm.startPrank(OPS_SAFE);
        IForkComplianceCow(COMPLIANCE).setAllowed(address(vault), true);
        IForkComplianceCow(COMPLIANCE).setAllowed(address(primaryRoute), true);
        address[] memory depositors = new address[](1);
        depositors[0] = lp;
        vault.setDepositorsAllowed(depositors, true, address(0));
        vm.stopPrank();

        // Top up Morpho Blue USDC supply so fork vault can borrow $1M+ cleanly.
        address lender = makeAddr("forkMorphoLender");
        deal(USDC, lender, 5_000_000e6);
        MorphoMarketParams memory mp = IMorphoBlue(MORPHO).idToMarketParams(MORPHO_MARKET_ID);
        vm.startPrank(lender);
        IERC20(USDC).approve(MORPHO, 5_000_000e6);
        IForkMorphoSupplyCow(MORPHO).supply(mp, 5_000_000e6, 0, lender, "");
        vm.stopPrank();

        // Authorize `solver` on live mainnet GPv2AllowListAuthentication.
        IGPv2AllowListAuthentication auth =
            IGPv2AllowListAuthentication(IGPv2SettlementSettle(COW_SETTLEMENT).authenticator());
        vm.prank(auth.manager());
        auth.addSolver(solver);
        assertTrue(auth.isSolver(solver));

        // Deposit $1,000,000 USDC into vault as collateral-only (0% LTV).
        deal(USDC, lp, 1_000_000e6);
        vm.startPrank(lp);
        IERC20(USDC).approve(address(vault), 1_000_000e6);
        vault.requestDeposit(1_000_000e6, lp);
        vm.stopPrank();

        bytes[] memory susdfrData = new bytes[](1);
        bytes[] memory targetData = new bytes[](0);
        vm.prank(operator);
        vault.settleDepositEpochAndDeploy(0, 0, 0, susdfrData, targetData);
    }

    function testCowFork_01_liveMainnetGPv2SettlementPreSignBuyAndSell() public {
        if (_skipUnlessFork()) return;
        _deployForkVault();

        assertEq(cowEscrow.vaultRelayer(), COW_RELAYER);
        assertEq(cowEscrow.composableCow(), COMPOSABLE_COW);
        assertEq(cowEscrow.twapHandler(), COW_TWAP_HANDLER);

        uint256 navBefore = vault.activeNetAssetValueUsdc();

        // 1. Open live Pre-Sign CoW BUY ($100,000 USDC -> real QQQx) on canonical mainnet GPv2Settlement!
        vm.prank(operator);
        bytes32 digest = vault.openCowTargetBuy(100_000e6, 1, 1800, 1, APP_DATA);

        ActiveOrderView memory aoBuy = _escrowActiveOrder();
        uint32 validTo = aoBuy.validTo;
        uint256 sellAmt = aoBuy.partSellAmount;
        uint256 minBuyAmt = aoBuy.minPartLimit;
        bytes memory uid = abi.encodePacked(digest, address(cowEscrow), validTo);
        assertTrue(IGPv2Settlement(COW_SETTLEMENT).preSignature(uid) != 0);

        // 2. Real GPv2Settlement.settle(...) executed by allowlisted solver delivering real QQQx!
        uint256 deliverQqqx = minBuyAmt + 1e18; // slightly above minBuyAmt (positive solver surplus)
        // Seed real QQQx onto GPv2Settlement from live xStocks liquidity holder (rebasing token cannot use deal()).
        vm.prank(XSTOCKS_WHALE);
        require(IERC20(QQQX).transfer(COW_SETTLEMENT, deliverQqqx + 1e15), "QQQX_FUND_FAIL");

        address[] memory tokens = new address[](2);
        tokens[0] = USDC;
        tokens[1] = QQQX;
        uint256[] memory prices = new uint256[](2);
        prices[0] = deliverQqqx;
        prices[1] = sellAmt;

        IGPv2SettlementSettle.Trade[] memory trades = new IGPv2SettlementSettle.Trade[](1);
        trades[0] = IGPv2SettlementSettle.Trade({
            sellTokenIndex: 0,
            buyTokenIndex: 1,
            receiver: address(cowEscrow),
            sellAmount: sellAmt,
            buyAmount: minBuyAmt,
            validTo: validTo,
            appData: APP_DATA,
            feeAmount: 0,
            flags: FLAGS_PRESIGN,
            executedAmount: 0,
            signature: abi.encodePacked(address(cowEscrow))
        });
        IGPv2SettlementSettle.Interaction[][3] memory interactions;

        vm.prank(solver);
        IGPv2SettlementSettle(COW_SETTLEMENT).settle(tokens, prices, trades, interactions);

        assertEq(IGPv2Settlement(COW_SETTLEMENT).filledAmount(uid), sellAmt);
        assertGe(IERC20(QQQX).balanceOf(address(cowEscrow)), minBuyAmt);

        // Verify continuous live NAV BEFORE reconcile!
        uint256 navFilledPreReconcile = vault.activeNetAssetValueUsdc();
        assertApproxEqRel(navFilledPreReconcile, navBefore, 0.03e18);

        // 3. Reconcile BUY into vault!
        vm.prank(operator);
        (bool full,, uint256 targetCredited) = vault.reconcileCowOrder(false);
        assertTrue(full);
        assertGe(targetCredited, minBuyAmt);
        assertEq(IERC20(USDC).allowance(address(cowEscrow), COW_RELAYER), 0);
        console2.log("Live Mainnet GPv2Settlement PreSign BUY filled real QQQx:", targetCredited);

        // 4. CRV-ECV-COW-01 SELL-side proof: enter Unwinding, open single Pre-Sign SELL of real QQQx -> USDC,
        //    settle on live mainnet GPv2Settlement, then invoke real GPv2Settlement.freeFilledAmountStorage([sellUid])
        //    after validTo and verify reconcileCowOrder(false) still succeeds and auto-repays Morpho Blue debt!
        _assertLiveMainnetSellSurvivesFreeFilledStorage(targetCredited);
    }

    function _assertLiveMainnetSellSurvivesFreeFilledStorage(uint256 qqqxHeld) internal {
        // Queue redemption and warp past notice cutoff to enter Unwinding
        vm.prank(lp);
        vault.claimDeposit(1, lp);
        uint256 halfShares = vault.balanceOf(lp) / 2;
        vm.prank(lp);
        vault.requestRedeem(halfShares);
        vm.warp(block.timestamp + 65 days);
        vm.prank(operator);
        vault.startRedeemEpochUnwind();

        // CRV-ECV-COW-02 live mainnet proof: open & cancel a 24-part TWAP SELL on real rebasing QQQx and assert
        // zero `(numParts - 1)` wei dust is stranded untracked in the vault or escrow!
        {
            uint256 sell24 = (qqqxHeld / 4 / 24) * 24;
            vm.prank(operator);
            vault.openCowTargetSell(sell24, 1, 600, 24, true, APP_DATA);
            vm.prank(operator);
            vault.reconcileCowOrder(true);
            (,,, uint256 trackedPost24) = vault.trackedPositions();
            uint256 livePost24 = IERC20(QQQX).balanceOf(address(vault));
            assertLe(IERC20(QQQX).balanceOf(address(cowEscrow)), 2, "At most 1-2 wei shares-rounding dust in escrow");
            assertLe(livePost24 - trackedPost24, 2, "CRV-ECV-COW-02: zero multi-part rebasing remainder stranded");
            qqqxHeld = trackedPost24;
        }

        uint256 sellQqqx = qqqxHeld / 2;
        vm.prank(operator);
        bytes32 sellDigest = vault.openCowTargetSell(sellQqqx, 1, 1800, 1, true, APP_DATA);

        ActiveOrderView memory aoSell = _escrowActiveOrder();
        uint32 sellValidTo = aoSell.validTo;
        uint256 sAmt = aoSell.partSellAmount;
        uint256 sMinUsdc = aoSell.minPartLimit;
        bytes memory sellUid = abi.encodePacked(sellDigest, address(cowEscrow), sellValidTo);

        // Settle SELL on live mainnet GPv2Settlement delivering USDC to cowEscrow
        uint256 deliverUsdc = sMinUsdc + 100e6;
        deal(USDC, COW_SETTLEMENT, IERC20(USDC).balanceOf(COW_SETTLEMENT) + deliverUsdc);
        {
            address[] memory tokens = new address[](2);
            tokens[0] = QQQX;
            tokens[1] = USDC;
            uint256[] memory prices = new uint256[](2);
            prices[0] = deliverUsdc;
            prices[1] = sAmt;
            IGPv2SettlementSettle.Trade[] memory trades = new IGPv2SettlementSettle.Trade[](1);
            trades[0] = IGPv2SettlementSettle.Trade({
                sellTokenIndex: 0,
                buyTokenIndex: 1,
                receiver: address(cowEscrow),
                sellAmount: sAmt,
                buyAmount: sMinUsdc,
                validTo: sellValidTo,
                appData: APP_DATA,
                feeAmount: 0,
                flags: FLAGS_PRESIGN,
                executedAmount: 0,
                signature: abi.encodePacked(address(cowEscrow))
            });
            IGPv2SettlementSettle.Interaction[][3] memory interactions;
            vm.prank(solver);
            IGPv2SettlementSettle(COW_SETTLEMENT).settle(tokens, prices, trades, interactions);
        }

        // Warp past sellValidTo and execute REAL live mainnet GPv2Settlement.freeFilledAmountStorage([sellUid])!
        vm.warp(uint256(sellValidTo) + 1);
        {
            bytes[] memory freeUids = new bytes[](1);
            freeUids[0] = sellUid;
            IGPv2SettlementSettle.Interaction[][3] memory freeInteractions;
            freeInteractions[2] = new IGPv2SettlementSettle.Interaction[](1);
            freeInteractions[2][0] = IGPv2SettlementSettle.Interaction({
                target: COW_SETTLEMENT,
                value: 0,
                callData: abi.encodeCall(IGPv2SettlementSettle.freeFilledAmountStorage, (freeUids))
            });
            vm.prank(solver);
            IGPv2SettlementSettle(COW_SETTLEMENT).settle(
                new address[](0), new uint256[](0), new IGPv2SettlementSettle.Trade[](0), freeInteractions
            );
        }
        assertEq(IGPv2Settlement(COW_SETTLEMENT).filledAmount(sellUid), 0, "Mainnet SELL filledAmount zeroed");

        // Allowance-based activeFilledSellAmount() STILL reports 100% filled; reconcileCowOrder(false) succeeds & repays Morpho!
        (uint256 filledSell, uint256 totalSell) = cowEscrow.activeFilledSellAmount();
        assertEq(filledSell, totalSell);
        vm.prank(operator);
        (bool sellFull, uint256 usdcRepaid,) = vault.reconcileCowOrder(false);
        assertTrue(sellFull);
        assertGe(usdcRepaid, sMinUsdc);
        console2.log("Live Mainnet PreSign SELL auto-repaid Morpho USDC after freeFilledAmountStorage:", usdcRepaid);
    }

    function testCowFork_02_liveMainnetComposableCowTwapErc1271AndPartialCancel() public {
        if (_skipUnlessFork()) return;
        _deployForkVault();

        uint256 navBefore = vault.activeNetAssetValueUsdc();

        // 1. Open 3-part ComposableCoW TWAP BUY ($300,000 = 3 x $100,000 slices every 10 minutes) on LIVE Mainnet!
        vm.prank(operator);
        bytes32 condHash = vault.openCowTargetBuy(300_000e6, 1, 600, 3, APP_DATA);
        assertTrue(IComposableCoW(COMPOSABLE_COW).singleOrders(address(cowEscrow), condHash));

        ActiveOrderView memory aoTwap = _escrowActiveOrder();
        uint32 t0 = aoTwap.startTime;
        uint32 freq = aoTwap.partDuration;
        uint256 partSell = aoTwap.partSellAmount;
        uint256 minPart = aoTwap.minPartLimit;
        bytes32 salt = keccak256(abi.encode(address(cowEscrow), uint64(1), block.chainid));
        IComposableCoW.ConditionalOrderParams memory params = IComposableCoW.ConditionalOrderParams({
            handler: COW_TWAP_HANDLER,
            salt: salt,
            staticInput: abi.encode(
                IComposableCoW.TwapOrderData({
                    sellToken: USDC,
                    buyToken: QQQX,
                    receiver: address(cowEscrow),
                    partSellAmount: partSell,
                    minPartLimit: minPart,
                    t0: uint256(t0),
                    n: 3,
                    t: uint256(freq),
                    span: 0,
                    appData: APP_DATA
                })
            )
        });
        assertEq(IComposableCoW(COMPOSABLE_COW).hash(params), condHash);

        // 2. Call REAL Mainnet `ComposableCoW.getTradeableOrderWithSignature` (EXACT call CoW Watch Tower makes!)
        //    and settle Slices 0 & 1 through REAL Mainnet `GPv2Settlement.settle(...)` via ERC-1271!
        {
            bytes[] memory settledUids = new bytes[](2);
            for (uint256 k = 0; k < 2; ++k) {
                vm.warp(t0 + k * freq + 15);
                (IComposableCoW.GPv2OrderData memory sliceOrder, bytes memory eip1271Sig) = IComposableCoW(
                    COMPOSABLE_COW
                ).getTradeableOrderWithSignature(address(cowEscrow), params, "", new bytes32[](0));
                assertEq(sliceOrder.sellAmount, partSell);
                assertEq(sliceOrder.buyAmount, minPart);
                (, settledUids[k]) = cowEscrow.computeSingleOrderUid(
                    true, sliceOrder.sellAmount, sliceOrder.buyAmount, sliceOrder.validTo, sliceOrder.appData
                );

                uint256 deliverQqqx = minPart + 1e18;
                vm.prank(XSTOCKS_WHALE);
                require(IERC20(QQQX).transfer(COW_SETTLEMENT, deliverQqqx + 1e15), "QQQX_FUND_FAIL");

                address[] memory tokens = new address[](2);
                tokens[0] = USDC;
                tokens[1] = QQQX;
                uint256[] memory prices = new uint256[](2);
                prices[0] = deliverQqqx;
                prices[1] = partSell;

                IGPv2SettlementSettle.Trade[] memory trades = new IGPv2SettlementSettle.Trade[](1);
                trades[0] = IGPv2SettlementSettle.Trade({
                    sellTokenIndex: 0,
                    buyTokenIndex: 1,
                    receiver: sliceOrder.receiver,
                    sellAmount: sliceOrder.sellAmount,
                    buyAmount: sliceOrder.buyAmount,
                    validTo: sliceOrder.validTo,
                    appData: sliceOrder.appData,
                    feeAmount: sliceOrder.feeAmount,
                    flags: FLAGS_EIP1271,
                    executedAmount: 0,
                    signature: abi.encodePacked(address(cowEscrow), eip1271Sig)
                });
                IGPv2SettlementSettle.Interaction[][3] memory interactions;

                vm.prank(solver);
                IGPv2SettlementSettle(COW_SETTLEMENT).settle(tokens, prices, trades, interactions);
            }

            // COW-01 live-mainnet verification: warp past slices 0 & 1 expiry and have the REAL allowlisted solver
            // invoke REAL mainnet `GPv2Settlement.freeFilledAmountStorage(...)` via a settlement interaction (exact
            // canonical solver path), zeroing settlement storage on both filled slices!
            vm.warp(t0 + 2 * freq + 5);
            address[] memory emptyTokens = new address[](0);
            uint256[] memory emptyPrices = new uint256[](0);
            IGPv2SettlementSettle.Trade[] memory emptyTrades = new IGPv2SettlementSettle.Trade[](0);
            IGPv2SettlementSettle.Interaction[][3] memory freeInteractions;
            freeInteractions[2] = new IGPv2SettlementSettle.Interaction[](1);
            freeInteractions[2][0] = IGPv2SettlementSettle.Interaction({
                target: COW_SETTLEMENT,
                value: 0,
                callData: abi.encodeCall(IGPv2SettlementSettle.freeFilledAmountStorage, (settledUids))
            });
            vm.prank(solver);
            IGPv2SettlementSettle(COW_SETTLEMENT).settle(emptyTokens, emptyPrices, emptyTrades, freeInteractions);
            assertEq(IGPv2Settlement(COW_SETTLEMENT).filledAmount(settledUids[0]), 0);
            assertEq(IGPv2Settlement(COW_SETTLEMENT).filledAmount(settledUids[1]), 0);
        }

        // Verify on-chain progress via consumed relayer allowance: STILL 2/3 slices filled ($200k / $300k)!
        {
            (uint256 filledSell, uint256 totalSell) = cowEscrow.activeFilledSellAmount();
            assertEq(filledSell, 200_000e6);
            assertEq(totalSell, 300_000e6);
            assertApproxEqRel(vault.activeNetAssetValueUsdc(), navBefore, 0.03e18);
        }

        // 3. Cancel remaining 3rd slice via `reconcileCowOrder(true)`:
        //    - Credits real QQQx from slices 0 & 1 into `trackedTargetBalance`
        //    - Auto-repays remaining $100,000 USDC straight back to real Morpho Blue!
        //    - Removes conditional order from real Mainnet `ComposableCoW`!
        vm.prank(operator);
        (bool full, uint256 usdcRepaid, uint256 targetCredited) = vault.reconcileCowOrder(true);
        assertFalse(full);
        assertGe(targetCredited, 2 * minPart);
        assertApproxEqAbs(usdcRepaid, 100_000e6, 5);
        assertFalse(IComposableCoW(COMPOSABLE_COW).singleOrders(address(cowEscrow), condHash));
        assertEq(IERC20(USDC).allowance(address(cowEscrow), COW_RELAYER), 0);
        console2.log("Live Mainnet ComposableCoW TWAP (2/3 filled + 1/3 cancelled) real QQQx:", targetCredited);
        console2.log("Live Mainnet Morpho USDC auto-repaid from cancelled 3rd slice:", usdcRepaid);
    }
}
