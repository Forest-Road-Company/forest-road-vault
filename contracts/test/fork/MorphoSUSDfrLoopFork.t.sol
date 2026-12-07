// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SUSDfrExitValueOracle} from "../../src/SUSDfrExitValueOracle.sol";
import {IImpairmentSource} from "../../src/interfaces/IImpairmentSource.sol";
import {IMorphoBlue, MorphoMarketParams} from "./helpers/MorphoBlue.sol";
import {UniswapV4Swap, V4PoolKey} from "./helpers/UniswapV4Swap.sol";

interface ILoopUpgradeable {
    function upgradeToAndCall(address implementation, bytes calldata data) external payable;
}

interface ILoopVault {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function previewRedeem(uint256 shares) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function totalAssets() external view returns (uint256);
}

interface ILoopController {
    function mint(uint256 usdcAmount) external returns (uint256 usdfrOut);
}

interface ILoopCompliance {
    function setAllowed(address account, bool allowed) external;
}

interface ILoopDefaultManager {
    function declareDefault(uint256 tokenId, bytes32 evidenceHash) external;
}

interface ILoopAttestationOracle {
    function latestPayload(uint256 facilityId, uint8 kind) external view returns (bytes32, uint64, bool);
}

interface ILoopMorphoViews {
    function market(bytes32 id)
        external
        view
        returns (
            uint128 totalSupplyAssets,
            uint128 totalSupplyShares,
            uint128 totalBorrowAssets,
            uint128 totalBorrowShares,
            uint128 lastUpdate,
            uint128 fee
        );
}

/// @notice Phase 2 of docs/MORPHO_SUSDFR_LOOP_PLAN_2026-09-28.md: the whole USDC/sUSDfr Morpho
///         loop on a pinned mainnet fork, after FRV-007's two upgrades are executed by the
///         Timelock on the fork. Forest Road supplies 250,000 USDC; a wallet without KYC loops by
///         buying USDfr from the USDfr/USDC Uniswap v4 pool and staking it, and a KYC wallet loops
///         by minting; both reach about 80% LTV. Two stress cases follow: a near-value drift past
///         86%, and a zero-recovery default on one renewable tranche. The results are logged and
///         recorded in the plan. Nothing is broadcast: every account is fork-local or impersonated.
contract MorphoSUSDfrLoopForkTest is Test {
    uint256 private constant FORK_BLOCK = 26_073_916;
    bytes32 private constant FORK_PARENT_HASH = 0x0493c3af99e778cb761c53dbfb0d93842c427bafccb793d7c4ba6b9af54415cb;

    address private constant USD_FR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address private constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address private constant DEFAULT_MANAGER = 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263;
    address private constant ATTESTATION_ORACLE = 0xB53977a70D755a56d3Ce26926Acb4c33f7861c61;
    address private constant IMPAIRMENT_SOURCE = 0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB;
    address private constant OPERATIONS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address private constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;
    address private constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    bytes32 private constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    /// @dev FRV-007's two implementations (handoff/governance/FRV-007/FRV_007_PROPOSAL.json).
    address private constant FRV007_USD_FR_IMPLEMENTATION = 0x9EeF9b0b566C82E0802CED653Dc8c0A5dF1eDC26;
    address private constant FRV007_SUSD_FR_IMPLEMENTATION = 0x0b78342501d67EC03Af1D8E0A60C900bb227D38b;

    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address private constant ADAPTIVE_CURVE_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
    uint256 private constant LLTV = 0.86e18;
    uint256 private constant TREASURY_SUPPLY = 250_000e6;
    uint256 private constant START_USDC = 20_000e6;
    uint256 private constant TARGET_LTV_BPS = 8_000;

    IMorphoBlue private constant morpho = IMorphoBlue(MORPHO);
    SUSDfrExitValueOracle private oracle;
    UniswapV4Swap private swapper;
    MorphoMarketParams private params;
    bytes32 private id;
    V4PoolKey private usdfrPool;
    V4PoolKey private susdfrPool;
    address private poolLooper = makeAddr("loop-no-kyc");
    address private mintLooper = makeAddr("loop-kyc");
    address private liquidator = makeAddr("loop-liquidator");
    bool private forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");

        // FRV-007, executed by the Timelock exactly as its two proposal calls.
        vm.startPrank(TIMELOCK);
        ILoopUpgradeable(USD_FR).upgradeToAndCall(FRV007_USD_FR_IMPLEMENTATION, "");
        ILoopUpgradeable(SUSD_FR).upgradeToAndCall(FRV007_SUSD_FR_IMPLEMENTATION, "");
        vm.stopPrank();
        assertEq(address(uint160(uint256(vm.load(USD_FR, IMPLEMENTATION_SLOT)))), FRV007_USD_FR_IMPLEMENTATION);
        assertEq(address(uint160(uint256(vm.load(SUSD_FR, IMPLEMENTATION_SLOT)))), FRV007_SUSD_FR_IMPLEMENTATION);

        oracle = new SUSDfrExitValueOracle(SUSD_FR, CONTROLLER, USDC);
        params = MorphoMarketParams({
            loanToken: USDC,
            collateralToken: SUSD_FR,
            oracle: address(oracle),
            irm: ADAPTIVE_CURVE_IRM,
            lltv: LLTV
        });
        id = keccak256(abi.encode(params));
        morpho.createMarket(params);
        deal(USDC, TREASURY_SAFE, TREASURY_SUPPLY);
        vm.startPrank(TREASURY_SAFE);
        IERC20(USDC).approve(MORPHO, TREASURY_SUPPLY);
        morpho.supply(params, TREASURY_SUPPLY, 0, TREASURY_SAFE, "");
        vm.stopPrank();

        swapper = new UniswapV4Swap();
        usdfrPool = V4PoolKey({currency0: USDC, currency1: USD_FR, fee: 375, tickSpacing: 4, hooks: address(0)});
        susdfrPool = V4PoolKey({currency0: USDC, currency1: SUSD_FR, fee: 375, tickSpacing: 4, hooks: address(0)});
        assertEq(
            keccak256(abi.encode(susdfrPool)),
            0x1d8694445872d16931c729de06086ccbdc4089875ee73fb6119963a922c92d5a,
            "sUSDfr v4 pool id"
        );
        assertEq(
            keccak256(abi.encode(usdfrPool)),
            0x72ef9130b1c7bd2daa49405e618b7ad27eb90e03c893629ba1d28a4562fc7b55,
            "USDfr v4 pool id"
        );

        vm.prank(OPERATIONS_SAFE);
        ILoopCompliance(COMPLIANCE).setAllowed(mintLooper, true);
        forkReady = true;
    }

    // ── The loops ───────────────────────────────────────────────────────

    function test_rehearsal_both_loops_reach_80_percent_with_ordinary_gas() public onFork {
        _loop(poolLooper, false);
        _loop(mintLooper, true);
        uint256 ltvPool = _ltvBps(poolLooper);
        uint256 ltvMint = _ltvBps(mintLooper);
        console.log("LTV bps: pool looper", ltvPool, "mint looper", ltvMint);
        assertApproxEqAbs(ltvPool, TARGET_LTV_BPS, 50);
        assertApproxEqAbs(ltvMint, TARGET_LTV_BPS, 50);
        (,, uint128 collateral) = morpho.position(id, poolLooper);
        console.log("pool looper collateral sUSDfr", uint256(collateral) / 1e24);
        // After FRV-007 a wallet that pads measured consumption by 30% can move collateral.
        _assertPaddedGasWorks(
            poolLooper, abi.encodeCall(IMorphoBlue.withdrawCollateral, (params, 10e24, poolLooper, poolLooper))
        );
    }

    // ── Stress 1: a near-value drift past 86% ───────────────────────────

    function test_rehearsal_near_value_drift_is_liquidated_profitably() public onFork {
        _loop(poolLooper, false);
        uint256 priceBefore = oracle.price();
        // A small declared mark (8% of vault assets) stands in for a drift: the exit value falls
        // about 8% and an 80% loop crosses 86%, while sUSDfr still trades near its value.
        _mockSeniorMark(ILoopVault(SUSD_FR).totalAssets() * 8 / 100);
        uint256 priceAfter = oracle.price();
        console.log("drift: oracle price before / after", priceBefore, priceAfter);
        assertGt(_ltvBps(poolLooper), 8_600, "the drift did not cross the LLTV");

        (,, uint128 collateral) = morpho.position(id, poolLooper);
        uint256 seize = uint256(collateral) / 10;
        (uint256 repaid, uint256 proceeds) = _liquidateAndSell(poolLooper, seize);
        console.log("drift liquidation: repaid USDC", repaid, "sale proceeds USDC", proceeds);
        assertGt(proceeds, repaid, "near-value liquidation is not profitable through the bid band");
        vm.clearMockedCalls();
    }

    // ── Stress 2: a zero-recovery default on one renewable tranche ──────

    function test_rehearsal_zero_recovery_default_steps_the_price_and_leaves_bad_debt() public onFork {
        _loop(poolLooper, false);
        _loop(mintLooper, true);
        uint256 priceBefore = oracle.price();
        (uint128 supplyBefore,,,,,) = ILoopMorphoViews(MORPHO).market(id);

        // Facilities 2 and 3 are one USD 1 million Pathway tranche, split into two legs. Only the
        // attestation read is stood in for; the declaration itself is the live DefaultManager's.
        _declareDefault(2);
        _declareDefault(3);
        uint256 priceAfter = oracle.price();
        uint256 stepBps = (priceBefore - priceAfter) * 10_000 / priceBefore;
        uint256 mark = IImpairmentSource(IMPAIRMENT_SOURCE).pendingSeniorImpairment();
        uint256 vaultAssets = ILoopVault(SUSD_FR).totalAssets();
        console.log("default: oracle price before / after", priceBefore, priceAfter);
        console.log("default: step bps", stepBps, "senior mark USDfr", mark / 1e18);
        // The loops' deposits enlarge the vault, so the step is the senior mark's share of it.
        assertApproxEqRel(
            priceAfter, priceBefore * (vaultAssets - mark) / vaultAssets, 0.005e18, "step is not the mark"
        );
        assertGe(ILoopVault(SUSD_FR).convertToAssets(1e24), priceBefore, "entry value fell at declaration");

        uint256 totalRepaid;
        uint256 totalProceeds;
        address[2] memory loopers = [poolLooper, mintLooper];
        for (uint256 i = 0; i < 2; ++i) {
            (,, uint128 collateral) = morpho.position(id, loopers[i]);
            (uint256 repaid, uint256 proceeds) = _liquidateAndSell(loopers[i], collateral);
            totalRepaid += repaid;
            totalProceeds += proceeds;
            (, uint128 borrowShares, uint128 left) = morpho.position(id, loopers[i]);
            assertEq(left, 0, "collateral left after a full seizure");
            assertEq(borrowShares, 0, "Morpho did not realize the remaining debt as bad debt");
        }
        (uint128 supplyAfter,,,,,) = ILoopMorphoViews(MORPHO).market(id);
        uint256 lenderLoss = supplyBefore > supplyAfter ? supplyBefore - supplyAfter : 0;
        console.log("default: liquidator repaid USDC", totalRepaid, "sale proceeds USDC", totalProceeds);
        console.log("default: lenders' socialized bad debt USDC", lenderLoss);
        assertGt(lenderLoss, 0, "an 80% loop through a 22.5% step must leave bad debt");
    }

    // ── helpers ─────────────────────────────────────────────────────────

    /// @dev Stake START_USDC, then post, borrow and restake until the loop reaches TARGET_LTV_BPS.
    function _loop(address who, bool viaMint) private {
        deal(USDC, who, START_USDC);
        vm.startPrank(who);
        IERC20(USDC).approve(address(swapper), type(uint256).max);
        IERC20(USDC).approve(CONTROLLER, type(uint256).max);
        IERC20(USD_FR).approve(SUSD_FR, type(uint256).max);
        IERC20(SUSD_FR).approve(MORPHO, type(uint256).max);
        uint256 usdc = START_USDC;
        for (uint256 round = 0; round < 12 && usdc > 1e6; ++round) {
            uint256 usdfr =
                viaMint ? ILoopController(CONTROLLER).mint(usdc) : swapper.exactInput(usdfrPool, true, usdc, who);
            uint256 shares = ILoopVault(SUSD_FR).deposit(usdfr, who);
            morpho.supplyCollateral(params, shares, who, "");
            usdc = _borrowable(who);
            if (usdc == 0) break;
            morpho.borrow(params, usdc, 0, who, who);
        }
        vm.stopPrank();
    }

    /// @dev USDC the position may still borrow before reaching TARGET_LTV_BPS of its exit value.
    function _borrowable(address who) private view returns (uint256) {
        (, uint128 borrowShares, uint128 collateral) = morpho.position(id, who);
        uint256 target = uint256(collateral) * oracle.price() / 1e36 * TARGET_LTV_BPS / 10_000;
        uint256 debt = _debt(who, borrowShares);
        return target > debt ? target - debt : 0;
    }

    function _debt(address, uint128 borrowShares) private view returns (uint256) {
        (,, uint128 totalBorrowAssets, uint128 totalBorrowShares,,) = ILoopMorphoViews(MORPHO).market(id);
        if (totalBorrowShares == 0) return 0;
        return (uint256(borrowShares) * (uint256(totalBorrowAssets) + 1) + uint256(totalBorrowShares) + 1e6 - 1)
            / (uint256(totalBorrowShares) + 1e6);
    }

    function _ltvBps(address who) private view returns (uint256) {
        (, uint128 borrowShares, uint128 collateral) = morpho.position(id, who);
        uint256 value = uint256(collateral) * oracle.price() / 1e36;
        return value == 0 ? type(uint256).max : _debt(who, borrowShares) * 10_000 / value;
    }

    /// @dev Seizes `seize` sUSDfr and sells it into the sUSDfr/USDC v4 bid band.
    function _liquidateAndSell(address borrower, uint256 seize) private returns (uint256 repaid, uint256 proceeds) {
        deal(USDC, liquidator, 1_000_000e6);
        vm.startPrank(liquidator);
        IERC20(USDC).approve(MORPHO, type(uint256).max);
        IERC20(SUSD_FR).approve(address(swapper), type(uint256).max);
        uint256 usdcBefore = IERC20(USDC).balanceOf(liquidator);
        (, repaid) = morpho.liquidate(params, borrower, seize, 0, "");
        uint256 got = IERC20(SUSD_FR).balanceOf(liquidator);
        swapper.exactInput(susdfrPool, false, got, liquidator);
        vm.stopPrank();
        proceeds = IERC20(USDC).balanceOf(liquidator) + repaid - usdcBefore;
    }

    function _declareDefault(uint256 tokenId) private {
        bytes32 evidence = keccak256(abi.encode("phase-2 rehearsal", tokenId));
        vm.mockCall(
            ATTESTATION_ORACLE,
            abi.encodeWithSelector(ILoopAttestationOracle.latestPayload.selector, tokenId, uint8(4)),
            abi.encode(keccak256(abi.encode(tokenId, evidence)), uint64(block.timestamp), true)
        );
        vm.prank(OPERATIONS_SAFE);
        ILoopDefaultManager(DEFAULT_MANAGER).declareDefault(tokenId, evidence);
    }

    function _mockSeniorMark(uint256 mark) private {
        vm.mockCall(
            IMPAIRMENT_SOURCE,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(mark)
        );
        vm.mockCall(
            IMPAIRMENT_SOURCE,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(mark)
        );
    }

    /// @dev Measures `data`'s consumption, then proves it succeeds at consumption + 30%.
    function _assertPaddedGasWorks(address caller, bytes memory data) private {
        uint256 snap = vm.snapshotState();
        vm.prank(caller);
        uint256 before = gasleft();
        (bool ok,) = MORPHO.call{gas: 5_000_000}(data);
        uint256 used = before - gasleft();
        assertTrue(ok, "baseline call failed");
        vm.revertToState(snap);
        vm.prank(caller);
        (bool padded,) = MORPHO.call{gas: used * 13 / 10}(data);
        assertTrue(padded, "consumption + 30% is not enough after FRV-007");
    }
}
