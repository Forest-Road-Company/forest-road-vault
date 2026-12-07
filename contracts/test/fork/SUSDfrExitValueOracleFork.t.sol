// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {SUSDfrExitValueOracle} from "../../src/SUSDfrExitValueOracle.sol";
import {IMintRedeemController} from "../../src/interfaces/IMintRedeemController.sol";
import {IImpairmentSource} from "../../src/interfaces/IImpairmentSource.sol";
import {IMorphoBlue, MorphoMarketParams} from "./helpers/MorphoBlue.sol";

interface IForkVault {
    function previewRedeem(uint256 shares) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function totalAssets() external view returns (uint256);
}

interface IForkPausable {
    function pause() external;
    function paused() external view returns (bool);
}

interface IForkReserve {
    function deployedTo(uint256 facilityId) external view returns (uint256);
    function recognizePrincipalImpairment(uint256 facilityId, uint256 amount, bytes32 evidenceHash) external;
    function idleCustodyShortfall() external view returns (uint256);
    function reserveLossExitsLocked() external view returns (bool);
    function reserveLossArm() external view returns (uint256, uint256, bytes32, bool);
}

interface IForkDefaultManager {
    function declareDefault(uint256 tokenId, bytes32 evidenceHash) external;
    function realizeLoss(uint256 tokenId, uint256 loss, bytes32 evidenceHash) external;
}

interface IForkAttestationOracle {
    function latestPayload(uint256 facilityId, uint8 kind) external view returns (bytes32, uint64, bool);
    function consume(uint256 facilityId, uint8 kind) external;
}

interface IForkVaultAdmin {
    function setImpairmentSource(address source) external;
}

/// @notice Prices live sUSDfr through the exit-value oracle on a pinned mainnet fork, in the live
///         protocol states that move it: a declared default with and without the runbook's reserve
///         mark (audit H-1), a provisional mark on an undeclared facility, a custody shortfall, a
///         cleared impairment source and stale accrual. It then runs a disposable Morpho Blue
///         USDC/sUSDfr market: borrowing to exactly 86% of exit value, and a liquidation that an
///         exit-value fall triggers while the entry value has not moved. Only the attestation read
///         is stood in for; nothing is broadcast and every account is fork-local or impersonated.
contract SUSDfrExitValueOracleForkTest is Test {
    uint256 private constant FORK_BLOCK = 26_073_916;
    bytes32 private constant FORK_PARENT_HASH = 0x0493c3af99e778cb761c53dbfb0d93842c427bafccb793d7c4ba6b9af54415cb;

    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant USD_FR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address private constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address private constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address private constant IMPAIRMENT_SOURCE = 0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB;
    address private constant OPERATIONS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address private constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address private constant DEFAULT_MANAGER = 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263;
    address private constant ATTESTATION_ORACLE = 0xB53977a70D755a56d3Ce26926Acb4c33f7861c61;
    /// @dev The first-generation controller and its USDfr, retired with the V1 deployment.
    address private constant V1_CONTROLLER = 0x91A8820Db9154336572BCF31E45aA64d936d472F;
    address private constant V1_USD_FR = 0xadD3Bbd0dB0A746282584e4D533d78464bf29c45;

    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
    address private constant ADAPTIVE_CURVE_IRM = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
    uint256 private constant LLTV = 0.86e18;
    /// @dev Uniswap v2 USDC/sUSDfr pair, the fork-local source of test collateral.
    address private constant SUSD_FR_V2_PAIR = 0xA3A922Ecfa8cb41154AcA336462c822F16FEfab4;

    /// @dev Read at FORK_BLOCK: previewRedeem(1e24) and convertToAssets(1e24) agree (no mark).
    uint256 private constant EXIT_VALUE = 1_008_840_042_719_976_304;
    uint256 private constant SUPPLY_AND_BACKING = 5_139_552_630_417_706_530_277_572;
    bytes32 private constant REENTRANCY_GUARD_SLOT = 0x9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f00;

    /// @dev previewRedeem(1e24) once facilities 2 and 3 (one USD 1 million tranche) are declared.
    uint256 private constant DECLARED_EXIT_VALUE = 782_160_674_682_359_886;

    uint256 private constant COLLATERAL = 10_000e24; // 10,000 sUSDfr
    /// @dev floor(floor(1e28 * EXIT_VALUE / 1e36) * 0.86): Morpho's maximum borrow, in USDC units.
    uint256 private constant MAX_BORROW = 8_676_024_367;

    SUSDfrExitValueOracle private oracle;
    IMorphoBlue private constant morpho = IMorphoBlue(MORPHO);
    address private lender = makeAddr("lender");
    address private borrower = makeAddr("borrower");
    address private liquidator = makeAddr("liquidator");
    bool private forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(block.number, FORK_BLOCK, "fork block drift");
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");
        oracle = new SUSDfrExitValueOracle(SUSD_FR, CONTROLLER, USDC);
        forkReady = true;
    }

    // ── The price against live contracts ────────────────────────────────

    function test_fork_price_is_the_live_exit_value() public onFork {
        IForkVault vault = IForkVault(SUSD_FR);
        IMintRedeemController controller = IMintRedeemController(CONTROLLER);
        assertEq(controller.totalUSDfr(), SUPPLY_AND_BACKING, "supply drifted");
        assertEq(controller.recognizedBackingValue(), SUPPLY_AND_BACKING, "backing drifted");
        assertTrue(controller.backingInvariantHolds(), "book is not fully backed");
        assertEq(IForkReserve(RESERVES).idleCustodyShortfall(), 0);
        (uint256 armId,,,) = IForkReserve(RESERVES).reserveLossArm();
        assertEq(armId, 0);
        assertEq(vault.previewRedeem(1e24), EXIT_VALUE);
        assertEq(oracle.price(), EXIT_VALUE);
        assertLe(oracle.price(), vault.convertToAssets(1e24));
    }

    function test_fork_constructor_rejects_the_retired_v1_controller() public onFork {
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_AssetMismatch.selector, USD_FR, V1_USD_FR)
        );
        new SUSDfrExitValueOracle(SUSD_FR, V1_CONTROLLER, USDC);
    }

    function test_fork_constructor_rejects_usdfr_in_place_of_either_token() public onFork {
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_ShareDecimals.selector, 18));
        new SUSDfrExitValueOracle(USD_FR, CONTROLLER, USDC);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_LoanDecimals.selector, 18));
        new SUSDfrExitValueOracle(SUSD_FR, CONTROLLER, USD_FR);
    }

    /// @dev The controller's own redemption quote reads (0, 0) under a pause; the oracle must not.
    function test_fork_guardian_pauses_leave_the_price_unchanged() public onFork {
        vm.startPrank(OPERATIONS_SAFE);
        IForkPausable(CONTROLLER).pause();
        IForkPausable(SUSD_FR).pause();
        IForkPausable(RESERVES).pause();
        vm.stopPrank();
        assertTrue(IForkPausable(CONTROLLER).paused() && IForkPausable(SUSD_FR).paused());
        (uint256 usdcOut, uint256 usdfrIn) = IMintRedeemController(CONTROLLER).previewRedeem(1e18);
        assertEq(usdcOut, 0, "rejected source would have priced collateral at zero");
        assertEq(usdfrIn, 0);
        assertEq(oracle.price(), EXIT_VALUE);
    }

    /// @dev Audit R18: no price is published from inside a controller operation.
    function test_fork_price_reverts_while_the_controller_is_mid_operation() public onFork {
        assertEq(uint256(vm.load(CONTROLLER, REENTRANCY_GUARD_SLOT)), 1, "guard slot moved");
        vm.store(CONTROLLER, REENTRANCY_GUARD_SLOT, bytes32(uint256(2)));
        vm.expectRevert(IMintRedeemController.Controller_ViewUnavailableMidTransition.selector);
        oracle.price();
    }

    /// @dev Audit H-1: the runbook's reserve mark on a declared facility must not be counted twice.
    function test_fork_a_declared_and_reserve_marked_tranche_is_priced_once() public onFork {
        IForkVault vault = IForkVault(SUSD_FR);
        IMintRedeemController controller = IMintRedeemController(CONTROLLER);
        _declare(2);
        _declare(3);
        assertEq(vault.previewRedeem(1e24), DECLARED_EXIT_VALUE);
        assertEq(oracle.price(), DECLARED_EXIT_VALUE, "declaration");

        vm.startPrank(TIMELOCK);
        IForkReserve(RESERVES).recognizePrincipalImpairment(2, IForkReserve(RESERVES).deployedTo(2), keccak256("h1-2"));
        IForkReserve(RESERVES).recognizePrincipalImpairment(3, IForkReserve(RESERVES).deployedTo(3), keccak256("h1-3"));
        vm.stopPrank();
        assertFalse(controller.backingInvariantHolds(), "the reserve mark did not short the book");
        assertTrue(IForkReserve(RESERVES).reserveLossExitsLocked(), "a principal mark shorts recorded backing");
        uint256 doubleCounted = DECLARED_EXIT_VALUE * controller.recognizedBackingValue() / controller.totalUSDfr();
        assertEq(oracle.price(), DECLARED_EXIT_VALUE, "reserve mark counted twice");
        assertLt(doubleCounted, 0.63e18, "the multiplied design's reading moved");

        _realize(2);
        _realize(3);
        assertTrue(controller.backingInvariantHolds());
        assertEq(oracle.price(), DECLARED_EXIT_VALUE, "realization moved the price again");
        assertEq(vault.convertToAssets(1e24), DECLARED_EXIT_VALUE, "entry value did not converge");
    }

    /// @dev A provisional mark on a facility the vault cannot see prices at the backing floor.
    function test_fork_an_undeclared_provisional_mark_prices_at_the_backing_floor() public onFork {
        IForkVault vault = IForkVault(SUSD_FR);
        IMintRedeemController controller = IMintRedeemController(CONTROLLER);
        uint256 face = IForkReserve(RESERVES).deployedTo(4);
        vm.prank(TIMELOCK);
        IForkReserve(RESERVES).recognizePrincipalImpairment(4, face, keccak256("prov-4"));
        assertTrue(IForkReserve(RESERVES).reserveLossExitsLocked(), "a principal mark shorts recorded backing");
        assertEq(vault.previewRedeem(1e24), EXIT_VALUE, "the vault saw an undeclared mark");
        uint256 floor = vault.convertToAssets(1e24) * controller.recognizedBackingValue() / controller.totalUSDfr();
        assertLt(floor, EXIT_VALUE);
        assertEq(oracle.price(), floor);
    }

    function test_fork_a_custody_shortfall_fails_closed() public onFork {
        uint256 held = IERC20(USDC).balanceOf(RESERVES);
        deal(USDC, RESERVES, held - 1e6);
        uint256 shortfall = IForkReserve(RESERVES).idleCustodyShortfall();
        assertEq(shortfall, 1e18, "one USDC missing, in 18-decimal units");
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_CustodyIncidentOpen.selector, shortfall, 0)
        );
        oracle.price();
    }

    function test_fork_clearing_the_impairment_source_fails_closed() public onFork {
        vm.prank(TIMELOCK);
        IForkVaultAdmin(SUSD_FR).setImpairmentSource(address(0));
        vm.expectRevert(SUSDfrExitValueOracle.ExitValueOracle_NoImpairmentSource.selector);
        oracle.price();
    }

    /// @dev Keepers late: accrual stops at the next unprocessed boundary and the price holds there.
    function test_fork_stale_accrual_holds_the_price_rather_than_reverting() public onFork {
        vm.warp(block.timestamp + 7 days);
        uint256 week = oracle.price();
        assertGt(week, EXIT_VALUE, "no accrual reached the price");
        vm.warp(block.timestamp + 53 days);
        assertEq(oracle.price(), week, "accrual ran past the unprocessed boundary");
    }

    function _declare(uint256 tokenId) private {
        bytes32 evidence = keccak256(abi.encode("oracle fork", tokenId));
        vm.mockCall(
            ATTESTATION_ORACLE,
            abi.encodeWithSelector(IForkAttestationOracle.latestPayload.selector, tokenId, uint8(4)),
            abi.encode(keccak256(abi.encode(tokenId, evidence)), uint64(block.timestamp), true)
        );
        vm.prank(OPERATIONS_SAFE);
        IForkDefaultManager(DEFAULT_MANAGER).declareDefault(tokenId, evidence);
    }

    function _realize(uint256 tokenId) private {
        uint256 loss = IForkReserve(RESERVES).deployedTo(tokenId);
        bytes32 evidence = keccak256(abi.encode("oracle fork loss", tokenId));
        vm.mockCall(
            ATTESTATION_ORACLE,
            abi.encodeWithSelector(IForkAttestationOracle.latestPayload.selector, tokenId, uint8(6)),
            abi.encode(keccak256(abi.encode(tokenId, loss, evidence)), uint64(block.timestamp), true)
        );
        vm.mockCall(
            ATTESTATION_ORACLE, abi.encodeWithSelector(IForkAttestationOracle.consume.selector, tokenId, uint8(6)), ""
        );
        vm.prank(OPERATIONS_SAFE);
        IForkDefaultManager(DEFAULT_MANAGER).realizeLoss(tokenId, loss, evidence);
    }

    // ── A disposable Morpho Blue market on the fork ─────────────────────

    function test_fork_morpho_lends_exactly_86_percent_of_exit_value() public onFork {
        (MorphoMarketParams memory params, bytes32 id) = _market();
        assertEq(COLLATERAL * oracle.price() / 1e36 * LLTV / 1e18, MAX_BORROW);

        vm.prank(borrower);
        vm.expectRevert(bytes("insufficient collateral"));
        morpho.borrow(params, MAX_BORROW + 1, 0, borrower, borrower);

        vm.prank(borrower);
        morpho.borrow(params, MAX_BORROW, 0, borrower, borrower);
        assertEq(IERC20(USDC).balanceOf(borrower), MAX_BORROW);
        (, uint128 borrowShares, uint128 collateral) = morpho.position(id, borrower);
        assertGt(borrowShares, 0);
        assertEq(collateral, COLLATERAL);

        vm.prank(liquidator);
        vm.expectRevert(bytes("position is healthy"));
        morpho.liquidate(params, borrower, 1e24, 0, "");
    }

    function test_fork_morpho_liquidates_on_an_exit_value_fall_the_entry_value_misses() public onFork {
        (MorphoMarketParams memory params,) = _market();
        vm.prank(borrower);
        morpho.borrow(params, MAX_BORROW, 0, borrower, borrower);

        // A declared default: the impairment source marks 10% of the vault's assets. The vault's
        // exit value falls at once. Its entry (realized) value does not fall until realization; it
        // rises a hair here, because the mark takes the performance-fee NAV below the high-water
        // mark and the fee shares accrued above it stop being due.
        IForkVault vault = IForkVault(SUSD_FR);
        uint256 mark = vault.totalAssets() / 10;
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
        assertGe(vault.convertToAssets(1e24), EXIT_VALUE, "entry value fell");
        uint256 exitAfter = vault.previewRedeem(1e24);
        assertApproxEqRel(exitAfter, EXIT_VALUE * 9 / 10, 0.01e18);
        uint256 price = oracle.price();
        assertEq(price, exitAfter);

        // An entry-value oracle would still call this loop healthy; the exit value does not.
        assertGe(COLLATERAL * vault.convertToAssets(1e24) / 1e36 * LLTV / 1e18, MAX_BORROW);
        assertLt(COLLATERAL * price / 1e36 * LLTV / 1e18, MAX_BORROW);

        uint256 seize = COLLATERAL / 2;
        deal(USDC, liquidator, 10_000e6);
        vm.startPrank(liquidator);
        IERC20(USDC).approve(MORPHO, type(uint256).max);
        (uint256 seized, uint256 repaid) = morpho.liquidate(params, borrower, seize, 0, "");
        vm.stopPrank();

        assertEq(seized, seize);
        assertEq(IERC20(SUSD_FR).balanceOf(liquidator), seize);
        assertEq(IERC20(USDC).balanceOf(liquidator), 10_000e6 - repaid);
        // Morpho: repaid = seized value at the oracle price / LIF, LIF = 1 / (1 - 0.3 * (1 - LLTV)).
        uint256 lif = 1e36 / (1e18 - 0.3e18 * (1e18 - LLTV) / 1e18);
        uint256 quoted = (seize * price + 1e36 - 1) / 1e36;
        assertApproxEqAbs(repaid, (quoted * 1e18 + lif - 1) / lif, 1);
    }

    /// @dev Creates the market, supplies 100,000 USDC and posts COLLATERAL for the borrower.
    function _market() private returns (MorphoMarketParams memory params, bytes32 id) {
        params = MorphoMarketParams({
            loanToken: USDC,
            collateralToken: SUSD_FR,
            oracle: address(oracle),
            irm: ADAPTIVE_CURVE_IRM,
            lltv: LLTV
        });
        id = keccak256(abi.encode(params));
        morpho.createMarket(params);

        deal(USDC, lender, 100_000e6);
        vm.startPrank(lender);
        IERC20(USDC).approve(MORPHO, type(uint256).max);
        morpho.supply(params, 100_000e6, 0, lender, "");
        vm.stopPrank();

        vm.prank(SUSD_FR_V2_PAIR);
        assertTrue(IERC20(SUSD_FR).transfer(borrower, COLLATERAL));
        vm.startPrank(borrower);
        IERC20(SUSD_FR).approve(MORPHO, COLLATERAL);
        morpho.supplyCollateral(params, COLLATERAL, borrower, "");
        vm.stopPrank();
    }
}
