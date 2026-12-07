// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

import {SUSDfrExitValueOracle} from "../../src/SUSDfrExitValueOracle.sol";

/// @dev A vault whose exit and entry values can differ, as sUSDfr's do after a declared default.
contract MockExitVault {
    error ImpairmentSourceUnreadable();

    address public asset;
    uint8 public decimals = 24;
    uint256 public exitValuePerShare = 1e18;
    uint256 public entryValuePerShare = 1e18;
    address public impairmentSource = address(0x1A);
    address public accrualReserve;
    bool public broken;

    constructor(address asset_) {
        asset = asset_;
    }

    function setAccrualReserve(address r) external {
        accrualReserve = r;
    }

    function set(uint256 exit_, uint256 entry_) external {
        exitValuePerShare = exit_;
        entryValuePerShare = entry_;
    }

    function setDecimals(uint8 d) external {
        decimals = d;
    }

    function setAsset(address a) external {
        asset = a;
    }

    function setImpairmentSource(address s) external {
        impairmentSource = s;
    }

    function breakIt() external {
        broken = true;
    }

    function previewRedeem(uint256 shares) external view returns (uint256) {
        if (broken) revert ImpairmentSourceUnreadable();
        return shares * exitValuePerShare / 1e24;
    }

    function convertToAssets(uint256 shares) external view returns (uint256) {
        return shares * entryValuePerShare / 1e24;
    }
}

/// @dev The ReserveManager's USDC, custody-incident and binding views.
contract MockReserve {
    address public usdc;
    uint256 public idleCustodyShortfall;
    address public lossController;
    address internal boundVault;
    uint256 internal armId;
    uint256 internal armIncidentId;
    uint256 internal openIncidentId;

    constructor(address usdc_) {
        usdc = usdc_;
    }

    function bind(address vault_, address controller_) external {
        boundVault = vault_;
        lossController = controller_;
    }

    function accrualModules() external view returns (address, address, address, address, address, address, address) {
        return (address(0x70), lossController, boundVault, address(0x71), address(0x72), address(0x73), address(0x74));
    }

    function setShortfall(uint256 shortfall) external {
        idleCustodyShortfall = shortfall;
    }

    function setArm(uint256 armId_, uint256 armIncidentId_, uint256 openIncidentId_) external {
        armId = armId_;
        armIncidentId = armIncidentId_;
        openIncidentId = openIncidentId_;
    }

    function reserveLossArm() external view returns (uint256, uint256, bytes32, bool) {
        return (armId, armIncidentId, bytes32(uint256(0xE1)), true);
    }

    function activeReserveLossIncident() external view returns (uint256, bytes32) {
        return (openIncidentId, bytes32(uint256(0xE2)));
    }
}

/// @dev The controller's supply, backing, gated-composite and module views.
contract MockBackingSource {
    error AccrualUnavailable();
    error Controller_ViewUnavailableMidTransition();

    address public usdfr;
    address public reserves;
    uint256 internal supply;
    uint256 internal backing;
    bool public modulesBroken;
    bool public backingBroken;
    bool public midTransition;

    constructor(address usdfr_, address reserves_) {
        usdfr = usdfr_;
        reserves = reserves_;
    }

    function set(uint256 supply_, uint256 backing_) external {
        supply = supply_;
        backing = backing_;
    }

    function setReserves(address r) external {
        reserves = r;
    }

    function breakModules() external {
        modulesBroken = true;
    }

    function breakBacking() external {
        backingBroken = true;
    }

    function enterTransition() external {
        midTransition = true;
    }

    function modules() external view returns (address, address, address) {
        if (modulesBroken) revert AccrualUnavailable();
        return (usdfr, address(0xC0), reserves);
    }

    /// @dev Ungated, as on the controller: true whenever read.
    function totalUSDfr() external view returns (uint256) {
        return supply;
    }

    /// @dev Ungated, as on the controller.
    function recognizedBackingValue() external view returns (uint256) {
        if (backingBroken) revert AccrualUnavailable();
        return backing;
    }

    /// @dev Gated, as on the controller: reverts while its reentrancy guard is entered.
    function backingInvariantHolds() external view returns (bool) {
        if (midTransition) revert Controller_ViewUnavailableMidTransition();
        return supply <= backing;
    }
}

contract MockDecimalsToken {
    uint8 public decimals;

    constructor(uint8 d) {
        decimals = d;
    }
}

contract SUSDfrExitValueOracleTest is Test {
    /// @dev Mainnet fork, block 26,073,916, after declaring facilities 2 and 3 (one USD 1 million
    ///      tranche) and the runbook's zero-recovery reserve mark on both legs.
    uint256 internal constant FORK_EXIT_VALUE = 782_160_674_682_359_886;
    uint256 internal constant FORK_ENTRY_VALUE = 1_008_840_042_719_976_305;
    uint256 internal constant FORK_SUPPLY = 5_139_552_630_417_706_530_277_572;
    uint256 internal constant FORK_MARKED_BACKING = 4_136_561_630_417_706_530_277_572;

    MockDecimalsToken internal usdfr;
    MockDecimalsToken internal usdc;
    MockExitVault internal vault;
    MockReserve internal reserve;
    MockBackingSource internal controller;
    SUSDfrExitValueOracle internal oracle;

    function setUp() public {
        usdfr = new MockDecimalsToken(18);
        usdc = new MockDecimalsToken(6);
        vault = new MockExitVault(address(usdfr));
        reserve = new MockReserve(address(usdc));
        controller = new MockBackingSource(address(usdfr), address(reserve));
        controller.set(5_000_000e18, 5_000_000e18);
        vault.setAccrualReserve(address(reserve));
        reserve.bind(address(vault), address(controller));
        oracle = new SUSDfrExitValueOracle(address(vault), address(controller), address(usdc));
    }

    function _deploy() internal returns (SUSDfrExitValueOracle) {
        return new SUSDfrExitValueOracle(address(vault), address(controller), address(usdc));
    }

    // ── Construction ────────────────────────────────────────────────────

    function test_constructor_records_its_sources() public view {
        assertEq(address(oracle.vault()), address(vault));
        assertEq(address(oracle.controller()), address(controller));
        assertEq(address(oracle.reserves()), address(reserve));
        assertEq(oracle.loanToken(), address(usdc));
        assertEq(oracle.ONE_SHARE(), 1e24);
    }

    function test_constructor_rejects_a_zero_vault() public {
        vm.expectRevert(SUSDfrExitValueOracle.ExitValueOracle_ZeroAddress.selector);
        new SUSDfrExitValueOracle(address(0), address(controller), address(usdc));
    }

    function test_constructor_rejects_a_zero_controller() public {
        vm.expectRevert(SUSDfrExitValueOracle.ExitValueOracle_ZeroAddress.selector);
        new SUSDfrExitValueOracle(address(vault), address(0), address(usdc));
    }

    function test_constructor_rejects_a_zero_loan_token() public {
        vm.expectRevert(SUSDfrExitValueOracle.ExitValueOracle_ZeroAddress.selector);
        new SUSDfrExitValueOracle(address(vault), address(controller), address(0));
    }

    function test_constructor_rejects_a_vault_without_code() public {
        address empty = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_NoCode.selector, empty));
        new SUSDfrExitValueOracle(empty, address(controller), address(usdc));
    }

    function test_constructor_rejects_a_controller_without_code() public {
        address empty = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_NoCode.selector, empty));
        new SUSDfrExitValueOracle(address(vault), empty, address(usdc));
    }

    function test_constructor_rejects_a_loan_token_without_code() public {
        address empty = address(0xBEEF);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_NoCode.selector, empty));
        new SUSDfrExitValueOracle(address(vault), address(controller), empty);
    }

    function test_constructor_rejects_a_controller_whose_reserve_has_no_code() public {
        address empty = address(0xBEEF);
        controller.setReserves(empty);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_NoCode.selector, empty));
        _deploy();
    }

    function test_constructor_rejects_shares_that_are_not_24_decimals() public {
        vault.setDecimals(18);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_ShareDecimals.selector, 18));
        _deploy();
    }

    function test_constructor_rejects_a_loan_token_that_is_not_6_decimals() public {
        MockDecimalsToken dai = new MockDecimalsToken(18);
        vm.expectRevert(abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_LoanDecimals.selector, 18));
        new SUSDfrExitValueOracle(address(vault), address(controller), address(dai));
    }

    function test_constructor_rejects_a_vault_over_a_different_usdfr() public {
        address other = address(new MockDecimalsToken(18));
        vault.setAsset(other);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_AssetMismatch.selector, other, address(usdfr))
        );
        _deploy();
    }

    function test_constructor_rejects_a_6_decimal_loan_token_that_is_not_the_reserves_usdc() public {
        MockDecimalsToken usdt = new MockDecimalsToken(6);
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_LoanTokenMismatch.selector, address(usdt), address(usdc)
            )
        );
        new SUSDfrExitValueOracle(address(vault), address(controller), address(usdt));
    }

    function test_constructor_propagates_a_failing_controller() public {
        controller.breakModules();
        vm.expectRevert(MockBackingSource.AccrualUnavailable.selector);
        _deploy();
    }

    function test_constructor_refuses_to_deploy_while_it_cannot_price() public {
        reserve.setShortfall(7e18);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_CustodyIncidentOpen.selector, 7e18, 0)
        );
        _deploy();
    }

    // Corrovera MORPHO-08: self-consistent is not enough; the sources must be bound to each other.

    function test_constructor_rejects_a_vault_bound_to_another_reserve() public {
        address other = address(new MockReserve(address(usdc)));
        vault.setAccrualReserve(other);
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_VaultNotBound.selector, other, address(reserve)
            )
        );
        _deploy();
    }

    function test_constructor_rejects_an_unbound_vault() public {
        vault.setAccrualReserve(address(0));
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_VaultNotBound.selector, address(0), address(reserve)
            )
        );
        _deploy();
    }

    /// @dev A second 24-decimal vault over the same USDfr that claims the real reserve: the
    ///      reserve's own binding names the real vault.
    function test_constructor_rejects_another_vault_over_the_same_usdfr() public {
        MockExitVault second = new MockExitVault(address(usdfr));
        second.setAccrualReserve(address(reserve));
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_ReserveVaultMismatch.selector, address(vault), address(second)
            )
        );
        new SUSDfrExitValueOracle(address(second), address(controller), address(usdc));
    }

    /// @dev A stale or shadow controller that names the real reserve and USDfr.
    function test_constructor_rejects_a_controller_the_reserve_does_not_settle_for() public {
        MockBackingSource shadow = new MockBackingSource(address(usdfr), address(reserve));
        shadow.set(5_000_000e18, 5_000_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_LossControllerMismatch.selector,
                address(controller),
                address(shadow)
            )
        );
        new SUSDfrExitValueOracle(address(vault), address(shadow), address(usdc));
    }

    /// @dev The shadow pair the finding executed: a controller and reserve over the same USDfr,
    ///      bound to each other and even to the vault on the reserve side, but not the vault's own.
    function test_constructor_rejects_a_shadow_controller_and_reserve_pair() public {
        MockReserve shadowReserve = new MockReserve(address(usdc));
        MockBackingSource shadow = new MockBackingSource(address(usdfr), address(shadowReserve));
        shadow.set(5_000_000e18, 5_000_000e18);
        shadowReserve.bind(address(vault), address(shadow));
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_VaultNotBound.selector, address(reserve), address(shadowReserve)
            )
        );
        new SUSDfrExitValueOracle(address(vault), address(shadow), address(usdc));
    }

    function test_constructor_rejects_a_first_price_of_zero() public {
        controller.set(100e18, 0);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_UnhealthyAtDeployment.selector, 0, 1e18)
        );
        _deploy();
    }

    /// @dev With a zero entry value the band is zero wide, so only the explicit zero check refuses.
    function test_constructor_rejects_a_vault_worth_nothing() public {
        vault.set(0, 0);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_UnhealthyAtDeployment.selector, 0, 0)
        );
        _deploy();
    }

    function test_constructor_accepts_a_first_price_at_either_edge_of_the_band() public {
        vault.set(0.99e18, 1e18);
        assertEq(_deploy().price(), 0.99e18);
        vault.set(1.01e18, 1e18);
        assertEq(_deploy().price(), 1.01e18);
    }

    function test_constructor_rejects_a_first_price_just_outside_the_band() public {
        vault.set(0.99e18 - 1, 1e18);
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_UnhealthyAtDeployment.selector, 0.99e18 - 1, 1e18
            )
        );
        _deploy();
        vault.set(1.01e18 + 1, 1e18);
        vm.expectRevert(
            abi.encodeWithSelector(
                SUSDfrExitValueOracle.ExitValueOracle_UnhealthyAtDeployment.selector, 1.01e18 + 1, 1e18
            )
        );
        _deploy();
    }

    /// @dev A provisional mark the floor prices far below entry: open the market on a healthy book.
    function test_constructor_rejects_a_book_under_a_provisional_mark() public {
        controller.set(5_000_000e18, 4_000_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_UnhealthyAtDeployment.selector, 0.8e18, 1e18)
        );
        _deploy();
    }

    // ── Price ───────────────────────────────────────────────────────────

    function test_price_is_the_exit_value_while_fully_backed() public {
        vault.set(1.008840042719976304e18, 1.008840042719976304e18);
        assertEq(oracle.price(), 1.008840042719976304e18);
    }

    function test_price_follows_the_exit_value_not_the_entry_value() public {
        // A declared default: deposits still price at the realized NAV, exits at the marked one.
        vault.set(0.78e18, 1.0088e18);
        assertEq(oracle.price(), 0.78e18);
    }

    function test_morpho_values_collateral_in_usdc_base_units() public {
        vault.set(1.0088e18, 1.0088e18);
        // Morpho: collateral value in loan-token base units = collateral * price / 1e36.
        uint256 collateral = 1_000e24; // 1,000 sUSDfr
        assertEq(collateral * oracle.price() / 1e36, 1_008.8e6); // 1,008.8 USDC
    }

    /// @dev Audit H-1 regression, with the fork's own numbers: a declared tranche that also
    ///      carries the runbook's reserve mark is priced once, at the vault's exit value. The
    ///      multiplied design read 0.629520844583158152 here.
    function test_a_declared_and_reserve_marked_loss_is_counted_once() public {
        vault.set(FORK_EXIT_VALUE, FORK_ENTRY_VALUE);
        controller.set(FORK_SUPPLY, FORK_MARKED_BACKING);
        assertEq(oracle.price(), FORK_EXIT_VALUE);
        assertGt(oracle.price(), FORK_EXIT_VALUE * FORK_MARKED_BACKING / FORK_SUPPLY);
    }

    function test_an_undeclared_provisional_mark_prices_at_the_backing_floor() public {
        // No declared default, so exit equals entry; the reserve is marked 20% short.
        vault.set(1.0088e18, 1.0088e18);
        controller.set(100e18, 80e18);
        assertEq(oracle.price(), 1.0088e18 * 80 / 100);
    }

    function test_the_floor_binds_when_it_is_the_larger_haircut() public {
        vault.set(0.95e18, 1e18); // a 5% declared mark
        controller.set(100e18, 80e18); // a 20% reserve mark
        assertEq(oracle.price(), 0.8e18);
    }

    function test_the_exit_value_binds_when_it_is_the_larger_haircut() public {
        vault.set(0.7e18, 1e18); // a 30% declared mark
        controller.set(100e18, 80e18); // a 20% reserve mark
        assertEq(oracle.price(), 0.7e18);
    }

    function test_price_is_the_exit_value_when_over_backed() public {
        vault.set(0.9e18, 1e18);
        controller.set(100e18, 150e18);
        assertEq(oracle.price(), 0.9e18);
    }

    function test_price_is_the_exit_value_at_exactly_full_backing() public {
        vault.set(0.9e18, 1e18);
        controller.set(100e18, 100e18);
        assertEq(oracle.price(), 0.9e18);
    }

    function test_one_wei_short_reads_the_floor() public {
        vault.set(1e18, 1e18);
        controller.set(100e18, 100e18 - 1);
        assertEq(oracle.price(), 1e18 - 1);
    }

    function test_price_is_zero_when_nothing_backs_usdfr() public {
        controller.set(100e18, 0);
        assertEq(oracle.price(), 0);
    }

    function test_price_is_the_exit_value_before_any_supply() public {
        vault.set(0.9e18, 1e18);
        controller.set(0, 0);
        assertEq(oracle.price(), 0.9e18);
    }

    function test_price_fails_closed_on_a_custody_shortfall() public {
        reserve.setShortfall(1);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_CustodyIncidentOpen.selector, 1, 0)
        );
        oracle.price();
    }

    function test_price_fails_closed_while_a_custody_arm_awaits_ratification() public {
        reserve.setArm(3, 9, 0);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_CustodyIncidentOpen.selector, 0, 3)
        );
        oracle.price();
    }

    function test_price_resumes_once_governance_opens_the_armed_incident() public {
        reserve.setArm(3, 9, 9);
        vault.set(0.97e18, 1e18);
        assertEq(oracle.price(), 0.97e18);
    }

    function test_an_arm_for_one_incident_is_not_ratified_by_another() public {
        reserve.setArm(3, 9, 8);
        vm.expectRevert(
            abi.encodeWithSelector(SUSDfrExitValueOracle.ExitValueOracle_CustodyIncidentOpen.selector, 0, 3)
        );
        oracle.price();
    }

    function test_price_fails_closed_when_the_vault_has_no_impairment_source() public {
        vault.setImpairmentSource(address(0));
        vm.expectRevert(SUSDfrExitValueOracle.ExitValueOracle_NoImpairmentSource.selector);
        oracle.price();
    }

    function test_price_reverts_when_the_vault_cannot_price_an_exit() public {
        vault.breakIt();
        vm.expectRevert(MockExitVault.ImpairmentSourceUnreadable.selector);
        oracle.price();
    }

    function test_price_reverts_when_a_short_book_cannot_report_its_backing() public {
        controller.set(100e18, 95e18);
        controller.breakBacking();
        vm.expectRevert(MockBackingSource.AccrualUnavailable.selector);
        oracle.price();
    }

    function test_price_reverts_mid_transition_even_on_a_book_the_raw_reads_call_fully_backed() public {
        // Audit R18: inside a controller operation the raw reads can disagree with each other.
        // The gated composite is asked first, so no price is published from that window.
        controller.set(100e18, 100e18);
        controller.enterTransition();
        vm.expectRevert(MockBackingSource.Controller_ViewUnavailableMidTransition.selector);
        oracle.price();
    }

    function test_price_does_not_read_the_raw_views_while_fully_backed() public {
        controller.set(100e18, 100e18);
        controller.breakBacking();
        assertEq(oracle.price(), 1e18);
    }

    // ── Properties ──────────────────────────────────────────────────────

    function _shape(uint256 exit, uint256 entry, uint256 supply, uint256 backing)
        internal
        returns (uint256, uint256, uint256, uint256)
    {
        entry = bound(entry, 0, 1_000e18);
        exit = bound(exit, 0, entry); // the vault guarantees redemption NAV <= realized NAV
        supply = bound(supply, 0, 1e36);
        backing = bound(backing, 0, 1e36);
        vault.set(exit, entry);
        controller.set(supply, backing);
        return (exit, entry, supply, backing);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_price_is_exactly_the_smaller_view(uint256 exit, uint256 entry, uint256 supply, uint256 backing)
        public
    {
        (exit, entry, supply, backing) = _shape(exit, entry, supply, backing);
        uint256 p = oracle.price();
        if (supply <= backing) {
            assertEq(p, exit);
        } else {
            uint256 floor = entry * backing / supply;
            assertEq(p, floor < exit ? floor : exit);
        }
        assertLe(p, exit);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_price_never_double_counts(uint256 exit, uint256 entry, uint256 supply, uint256 backing) public {
        (exit, entry, supply, backing) = _shape(exit, entry, supply, backing);
        vm.assume(supply > backing);
        // The rejected design multiplied exit value by the backing ratio. The price is never below it.
        assertGe(oracle.price(), exit * backing / supply);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_price_rises_with_the_exit_value(uint256 a, uint256 b, uint256 backing) public {
        a = bound(a, 0, 1_000e18);
        b = bound(b, a, 1_000e18);
        controller.set(100e18, bound(backing, 0, 200e18));
        vault.set(a, 1_000e18);
        uint256 low = oracle.price();
        vault.set(b, 1_000e18);
        assertGe(oracle.price(), low);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_price_rises_with_backing(uint256 x, uint256 y) public {
        vault.set(1.0088e18, 1.0088e18);
        x = bound(x, 0, 200e18);
        y = bound(y, x, 200e18);
        controller.set(100e18, x);
        uint256 low = oracle.price();
        controller.set(100e18, y);
        assertGe(oracle.price(), low);
    }
}
