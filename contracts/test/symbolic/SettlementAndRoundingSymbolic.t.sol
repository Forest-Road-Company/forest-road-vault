// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {SettlementLiquidityLib} from "../../src/libraries/SettlementLiquidityLib.sol";
import {ReserveRoundingLib} from "../../src/libraries/ReserveRoundingLib.sol";
import {ReserveAccrualStorageLib} from "../../src/libraries/ReserveAccrualStorageLib.sol";
import {DefaultReliefLib} from "../../src/libraries/DefaultReliefLib.sol";
import {PastDueReliefIndex} from "../../src/libraries/PastDueReliefIndex.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {ICuratorModule} from "../../src/interfaces/ICuratorModule.sol";
import {ICascadeBackstop} from "../../src/interfaces/ICascadeBackstop.sol";
import {Config} from "../../src/libraries/Config.sol";

/// @dev Minimal registry returning symbolic past-due weight bps for DefaultReliefLib.pending.
contract SymbolicReliefRegistry {
    uint256 public weightBps;

    function setWeightBps(uint256 w) external {
        weightBps = w;
    }

    function pastDueWeightBps() external view returns (uint256) {
        return weightBps;
    }
}

/// @dev Minimal curator returning symbolic per-class pool balance.
contract SymbolicReliefCurator {
    uint256 public pool1;

    function setPool1(uint256 p) external {
        pool1 = p;
    }

    function poolBalance(uint256 classId) external view returns (uint256) {
        return classId == 1 ? pool1 : 0;
    }
}

/// @dev Minimal backstop returning symbolic coverage reserve.
contract SymbolicReliefBackstop {
    uint256 public coverage;

    function setCoverage(uint256 c) external {
        coverage = c;
    }

    function coverageReserve() external view returns (uint256) {
        return coverage;
    }
}

/// @dev Minimal vault returning symbolic totalAssets.
contract SymbolicReliefVault {
    uint256 public assets;

    function setAssets(uint256 a) external {
        assets = a;
    }

    function totalAssets() external view returns (uint256) {
        return assets;
    }
}

/// @dev Minimal controller proxy calling ReserveRoundingLib.consumeBurn as `msg.sender`.
contract SymbolicRoundingController {
    function callConsumeBurn(address harness, address caller, address from, uint256 amount) external returns (bool) {
        return SettlementAndRoundingSymbolic(harness).invokeConsumeBurn(caller, from, amount);
    }
}

/// @notice Real-bytecode Halmos symbolic proofs for SettlementLiquidityLib, ReserveRoundingLib,
///         DefaultReliefLib, and PastDueReliefIndex.
contract SettlementAndRoundingSymbolic is Test {
    using PastDueReliefIndex for PastDueReliefIndex.Book;

    DefaultManager.DefaultStorage private defaultStorage;
    PastDueReliefIndex.Book private reliefBook;

    SymbolicReliefRegistry private mockRegistry;
    SymbolicReliefCurator private mockCurator;
    SymbolicReliefBackstop private mockBackstop;
    SymbolicReliefVault private mockVault;
    SymbolicRoundingController private mockController;

    function setUp() public {
        mockRegistry = new SymbolicReliefRegistry();
        mockCurator = new SymbolicReliefCurator();
        mockBackstop = new SymbolicReliefBackstop();
        mockVault = new SymbolicReliefVault();
        mockController = new SymbolicRoundingController();

        defaultStorage.registry = ICollateralRegistry(address(mockRegistry));
        defaultStorage.curator = ICuratorModule(address(mockCurator));
        defaultStorage.backstop = ICascadeBackstop(address(mockBackstop));
        defaultStorage.vault = address(mockVault);
    }

    function invokeConsumeBurn(address caller, address from, uint256 amount) external returns (bool) {
        return ReserveRoundingLib.consumeBurn(caller, from, amount);
    }

    // -------------------------------------------------------------------------
    // SettlementLiquidityLib
    // -------------------------------------------------------------------------

    /// @notice available(idle) never exceeds idle; primaryDeposit cannot raise immediate available cash;
    ///         outflow cancels newest unseasoned cash first and preserves seasoned opening cash.
    function check_settlementLiquidity_available_and_outflow_ordering(
        uint128 opening,
        uint128 unseasonedInit,
        uint128 dep1,
        uint128 receiptAmt,
        uint128 outflowAmt,
        uint64 dt1
    ) public {
        uint64 t0 = 1_750_000_000;
        vm.assume(dt1 > 0 && dt1 < Config.DEFAULT_REDEEM_COOLDOWN);
        vm.assume(dep1 > 0);
        uint256 idle0 = uint256(opening) + uint256(unseasonedInit);
        uint256 idle1 = idle0 + uint256(dep1);
        uint256 idle2 = idle1 + uint256(receiptAmt);
        vm.assume(outflowAmt <= idle2);

        vm.warp(t0);
        SettlementLiquidityLib.initialize(opening, idle0, keccak256("init"));
        assert(SettlementLiquidityLib.available(idle0) == opening);

        // Primary deposit at t0 + dt1 (< cooldown): cannot increase immediately qualified cash.
        vm.warp(t0 + dt1);
        uint256 availBeforeDep = SettlementLiquidityLib.available(idle0);
        SettlementLiquidityLib.primaryDeposit(dep1, idle1);
        uint256 availAfterDep = SettlementLiquidityLib.available(idle1);
        assert(availAfterDep == availBeforeDep);
        assert(availAfterDep <= idle1);

        // Protocol receipt immediately qualifies.
        SettlementLiquidityLib.receipt(receiptAmt, idle2);
        uint256 availAfterReceipt = SettlementLiquidityLib.available(idle2);
        assert(availAfterReceipt == availAfterDep + uint256(receiptAmt));
        assert(availAfterReceipt <= idle2);

        // Outflow cancels newest unseasoned primary inflows first: if outflow <= unseasoned pending,
        // qualified cash (`availAfterReceipt`) is completely preserved!
        uint256 idle3 = idle2 - uint256(outflowAmt);
        uint256 unseasonedTotal = uint256(unseasonedInit) + uint256(dep1);
        SettlementLiquidityLib.outflow(outflowAmt, idle3);
        uint256 availAfterOutflow = SettlementLiquidityLib.available(idle3);

        assert(availAfterOutflow <= idle3);
        if (outflowAmt <= unseasonedTotal) {
            assert(availAfterOutflow == availAfterReceipt);
        } else {
            uint256 qualifiedSpent = uint256(outflowAmt) - unseasonedTotal;
            assert(availAfterOutflow == (availAfterReceipt > qualifiedSpent ? availAfterReceipt - qualifiedSpent : 0));
        }

        // After full cooldown passes, ALL remaining idle cash becomes qualified.
        vm.warp(uint256(t0) + uint256(dt1) + Config.DEFAULT_REDEEM_COOLDOWN);
        assert(SettlementLiquidityLib.available(idle3) == idle3);
    }

    // -------------------------------------------------------------------------
    // ReserveRoundingLib
    // -------------------------------------------------------------------------

    /// @notice consumeBurn enforces single-use arming: succeeds once on exact match, then reverts on replay.
    function check_reserveRounding_consumeBurn_single_use(address from, uint128 amount) public {
        vm.assume(amount > 0);
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        s.modules.controller = address(mockController);
        s.busy = true;
        s.delivery.active = false;
        s.rounding.active = true;
        s.rounding.ready = true;
        s.rounding.from = from;
        s.rounding.amount = amount;

        // First call with exact controller, caller, from, and amount succeeds and clears `ready`.
        bool ok = mockController.callConsumeBurn(address(this), address(this), from, amount);
        assert(ok);
        assert(!s.rounding.ready);

        // Immediate replay with identical parameters MUST revert (`AccrualRounding_InvalidContinuation`).
        (bool replayOk,) = address(mockController).call(
            abi.encodeCall(SymbolicRoundingController.callConsumeBurn, (address(this), address(this), from, amount))
        );
        assert(!replayOk);
    }

    // -------------------------------------------------------------------------
    // PastDueReliefIndex & DefaultReliefLib
    // -------------------------------------------------------------------------

    /// @notice PastDueReliefIndex returns exact `face * remainingSeconds` for an enrolled loan,
    ///         zeroes at cooldown expiry, and zeroes immediately on close().
    function check_pastDueReliefIndex_single_episode_and_close(uint96 face) public {
        vm.assume(face > 0);
        // Pick power-of-two aligned epoch offsets so Fenwick bit-loops visit minimal concrete nodes
        // while keeping `face` fully symbolic across [1, 2^96 - 1].
        uint64 epochBase = uint64(835 * PastDueReliefIndex.WIDTH);
        uint64 startedAt = epochBase + uint64((1 << 19) - 1); // offset + 1 = 2^19 (3 Fenwick nodes)
        uint64 queryMid = epochBase + uint64((1 << 20) - 1); // high + 1 = 2^20 (1 Fenwick node, age = 524,288s ~ 6.07d)
        uint256 expectedRem = Config.DEFAULT_REDEEM_COOLDOWN - uint256(queryMid - startedAt);

        vm.warp(startedAt);
        reliefBook.open(1, 1, startedAt, face);

        vm.warp(queryMid);
        assert(reliefBook.remaining(1) == expectedRem);
        assert(reliefBook.reliefSeconds(1) == uint256(face) * expectedRem);

        // Exact cooldown expiry (21 days elapsed -> 0 remaining)
        vm.warp(startedAt + uint64(Config.DEFAULT_REDEEM_COOLDOWN));
        assert(reliefBook.remaining(1) == 0);
        assert(reliefBook.reliefSeconds(1) == 0);

        // Rewind inside ramp and verify close() immediately zeroes both views
        vm.warp(queryMid);
        reliefBook.close(1);
        assert(reliefBook.remaining(1) == 0);
        assert(reliefBook.reliefSeconds(1) == 0);
    }

    /// @notice PastDueReliefIndex sums two independent loans accurately across a Fenwick epoch boundary
    ///         and preserves loan 2 identically when loan 1 closes.
    function check_pastDueReliefIndex_cross_epoch_two_loans(uint96 face1, uint96 face2) public {
        vm.assume(face1 > 0 && face2 > 0);
        uint64 epochBoundary = uint64(835 * PastDueReliefIndex.WIDTH);
        // Started at final slot of epoch 834 (offset + 1 = WIDTH = 2^21 -> 1 Fenwick node);
        // queried in epoch 835 at high + 1 = 2^19 (1 Fenwick node, age = 524,288s ~ 6.07d across 2 epochs).
        uint64 startedAt = epochBoundary - 1;
        uint64 queryAt = epochBoundary + uint64((1 << 19) - 1);
        uint256 expectedRem = Config.DEFAULT_REDEEM_COOLDOWN - uint256(queryAt - startedAt);

        vm.warp(startedAt);
        reliefBook.open(1, 1, startedAt, face1);
        reliefBook.open(2, 1, startedAt, face2);

        vm.warp(queryAt);
        assert(reliefBook.remaining(1) == expectedRem);
        assert(reliefBook.reliefSeconds(1) == (uint256(face1) + uint256(face2)) * expectedRem);

        reliefBook.close(1);
        assert(reliefBook.remaining(1) == 0);
        assert(reliefBook.reliefSeconds(1) == uint256(face2) * expectedRem);
    }

    /// @notice DefaultReliefLib.pending() respects curator + backstop junior absorption, vault cap,
    ///         never under-marks declared senior loss, and matches prepare() cached discounts identically.
    function check_defaultRelief_pending_junior_absorption_and_cache(uint96 declared, uint96 vaultAssets) public {
        // Power-of-two tranche sizes (~302k USDfr loan, ~151k curator, ~75.5k backstop -> ~75.5k pastAfter)
        // avoid non-power-of-two 256-bit BV division while keeping declared default and vaultAssets fully symbolic.
        uint96 face = uint96(1) << 78;
        uint96 curatorPool = uint96(1) << 77;
        uint96 backstopCov = uint96(1) << 76;

        // Concrete weightBps keeps prepare()'s keccak256 cache key concrete while declared default and
        // vaultAssets remain fully symbolic across [0, 2^96 - 1].
        mockRegistry.setWeightBps(5_000);
        mockCurator.setPool1(curatorPool);
        mockBackstop.setCoverage(backstopCov);
        mockVault.setAssets(vaultAssets);

        // Low-popcount epoch timestamp so _discounts visits 1 Fenwick node per class.
        vm.warp(uint64(835 * PastDueReliefIndex.WIDTH + (1 << 20) - 1));
        defaultStorage.pastDuePrincipal[1] = face;
        defaultStorage.pastDueExposure = face;
        defaultStorage.declaredDefaultedPrincipal[1] = declared;
        defaultStorage.pastDueContribution[1] = face;

        uint256 uncached = DefaultReliefLib.pending(defaultStorage);
        DefaultReliefLib.prepare(defaultStorage);
        uint256 cached = DefaultReliefLib.pending(defaultStorage);

        // Cache equivalence: prepare() must NEVER alter the value returned by pending().
        assert(cached == uncached);

        // Exact junior absorption: face (2^78) consumes all 2^77 curator and 2^76 backstop -> 2^76 pastAfter.
        uint256 pastAfterBackstop = uint256(1) << 76;
        uint256 declAfterBackstop = declared;
        uint256 executableCap = vaultAssets > declAfterBackstop ? uint256(vaultAssets) - declAfterBackstop : 0;
        uint256 pastCap = pastAfterBackstop < executableCap ? pastAfterBackstop : executableCap;

        assert(uncached >= declAfterBackstop);
        assert(uncached <= declAfterBackstop + pastCap);
    }

    /// @notice When class curator pool covers past-due exposure, DefaultReliefLib.pending() applies remaining
    ///         curator + backstop strictly to declared defaults with zero spurious senior mark.
    function check_defaultRelief_pending_full_junior_coverage(
        uint96 face,
        uint96 declared,
        uint96 curatorPool,
        uint96 backstopCov
    ) public {
        vm.assume(face <= curatorPool);

        mockRegistry.setWeightBps(5_000);
        mockCurator.setPool1(curatorPool);
        mockBackstop.setCoverage(backstopCov);
        mockVault.setAssets(10_000_000e18);

        vm.warp(uint64(835 * PastDueReliefIndex.WIDTH + (1 << 20) - 1));
        defaultStorage.pastDuePrincipal[1] = face;
        defaultStorage.pastDueExposure = face;
        defaultStorage.declaredDefaultedPrincipal[1] = declared;
        defaultStorage.pastDueContribution[1] = face;

        uint256 pendingVal = DefaultReliefLib.pending(defaultStorage);
        uint256 availCurator = uint256(curatorPool) - uint256(face);
        uint256 declAfterCurator = declared > availCurator ? uint256(declared) - availCurator : 0;
        uint256 expectedDecl = declAfterCurator > backstopCov ? declAfterCurator - uint256(backstopCov) : 0;

        assert(pendingVal == expectedDecl);
    }

    // -------------------------------------------------------------------------
    // Non-vacuity witness tests (executed by ordinary `forge test`)
    // -------------------------------------------------------------------------

    function test_witness_settlementAndRoundingSymbolic_nonVacuous() public {
        check_settlementLiquidity_available_and_outflow_ordering(
            100_000e18, 50_000e18, 25_000e18, 10_000e18, 40_000e18, 5 days
        );
        check_reserveRounding_consumeBurn_single_use(address(0xBEEF), 1_000e12);
        check_pastDueReliefIndex_single_episode_and_close(500_000e18);
        check_pastDueReliefIndex_cross_epoch_two_loans(500_000e18, 250_000e18);
        check_defaultRelief_pending_junior_absorption_and_cache(100_000e18, 1_000_000e18);
        check_defaultRelief_pending_full_junior_coverage(200_000e18, 250_000e18, 300_000e18, 100_000e18);
    }
}
