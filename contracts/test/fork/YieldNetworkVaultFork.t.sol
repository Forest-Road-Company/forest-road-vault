// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";
import {YieldNetworkVault} from "../../src/partners/YieldNetworkVault.sol";

interface IUUPSUpgradeable {
    function upgradeToAndCall(address newImplementation, bytes memory data) external payable;
}

interface IComplianceAdmin {
    function setAllowed(address account, bool allowed) external;
    function isAllowed(address account) external view returns (bool);
    function setProtocolExempt(address module, bool exempt) external;
    function isProtocolExempt(address module) external view returns (bool);
}

interface IReserveAccrualMaint {
    function checkpointAccrual(uint256 maxFacilities) external returns (uint256 processed, bool fresh);
    function accrualSnapshot() external view returns (IContinuousAccrual.Snapshot memory);
}

interface IQueueSettlement {
    function SETTLEMENT_KEEPER_ROLE() external view returns (bytes32);
    function epochEndsAt() external view returns (uint64);
    function eligibleToSettleAt(uint256 requestId) external view returns (uint256);
    function request(uint256 requestId)
        external
        view
        returns (address owner, uint256 sharesRemaining, uint256 assetsClaimable, uint256 epochRequested, uint256 requestedAt);
    function closeEpoch(uint256 maxRequests) external;
}

interface IAccessRoleReader {
    function getRoleMember(bytes32 role, uint256 index) external view returns (address);
    function grantRole(bytes32 role, address account) external;
    function hasRole(bytes32 role, address account) external view returns (bool);
}

interface IPointsModuleAdmin {
    function reconcile(address wallet) external;
    function retireProtocolCustodyPoints(address wallet) external;
    function trackedBalances(address wallet) external view returns (uint256 shares, uint256 usdfr);
    function pointsOfWallet(address wallet) external view returns (uint256);
}

/// @notice End-to-end Ethereum mainnet-fork verification of YieldNetworkVault v5.0 against live
///         Forest Road Vault V2 contracts: atomic `requestWithdrawAll` (100% upside pass-through),
///         full 21-day RedemptionQueue settlement, 3-arg deadline-bound `claimWithdrawal` with zero stranded
///         USDfr dust, Sylva shortfall payout, Option A pre-exemption -> `retireProtocolCustodyPoints`
///         against post-upgrade mainnet block `26,619,800`, CRV-YN5-03 re-deposit isolation, and exact
///         zero-dust `withdrawExcessSubsidy`.
contract YieldNetworkVaultForkTest is Test {
    uint256 internal constant PINNED_MAINNET_BLOCK = 26_576_475;
    /// @notice Post-governance Ethereum mainnet block after 13 Dec 2026 execution of FRV-30360-01 and FRV-YN-STEP0-01
    ///         (live `sUSDfr.accountingIndices()` and upgraded `ReserveManager` already active on mainnet).
    uint256 internal constant POST_UPGRADE_MAINNET_BLOCK = 26_619_800;

    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant USDFR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address internal constant SUSDFR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address internal constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address internal constant QUEUE = 0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8;
    address internal constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address internal constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address internal constant POINTS = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;
    address internal constant OPS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address internal constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;
    address internal constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;

    address internal sylva = makeAddr("forkSylva");
    address internal depositor = makeAddr("forkDepositor");

    function _catchUpAccrual() internal {
        for (uint256 i = 0; i < 16; ++i) {
            IContinuousAccrual.Snapshot memory snap = IReserveAccrualMaint(RESERVES).accrualSnapshot();
            if (!snap.enabled || snap.fresh) return;
            (, bool freshNow) = IReserveAccrualMaint(RESERVES).checkpointAccrual(32);
            if (freshNow) return;
        }
    }

    function _upgradeSusdfrOnFork() internal {
        SUSDfr newImpl = new SUSDfr();
        vm.prank(TIMELOCK);
        IUUPSUpgradeable(SUSDFR).upgradeToAndCall(address(newImpl), "");
    }

    function testFork_fullLifecycleDepositQueueClaimShortfallOrSurplusAndZeroDustSweep() public {
        string memory rpcUrl = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) vm.skip(true);

        vm.createSelectFork(rpcUrl, PINNED_MAINNET_BLOCK);
        _upgradeSusdfrOnFork();

        YieldNetworkVault yn = new YieldNetworkVault(
            TIMELOCK,
            OPS_SAFE,
            OPS_SAFE,
            sylva,
            USDC,
            USDFR,
            SUSDFR,
            CONTROLLER,
            QUEUE,
            COMPLIANCE,
            10_000_000 * 1e6
        );
        assertEq(address(yn.reserves()), RESERVES);

        // Allowlist AND mark the wrapper protocol-exempt on live ComplianceRegistry (CRV-YN4-08)
        vm.prank(OPS_SAFE);
        IComplianceAdmin(COMPLIANCE).setAllowed(address(yn), true);
        assertTrue(IComplianceAdmin(COMPLIANCE).isAllowed(address(yn)));
        vm.prank(TIMELOCK);
        IComplianceAdmin(COMPLIANCE).setProtocolExempt(address(yn), true);
        assertTrue(IComplianceAdmin(COMPLIANCE).isProtocolExempt(address(yn)));

        // Fund Sylva escrow with $50,000 USDC
        deal(USDC, sylva, 50_000 * 1e6);
        vm.startPrank(sylva);
        IERC20(USDC).approve(address(yn), 50_000 * 1e6);
        yn.fundSubsidy(50_000 * 1e6);
        vm.stopPrank();
        assertEq(yn.subsidyBalanceUsdc(), 50_000 * 1e6);

        // Depositor deposits $100,000 USDC with slippage + deadline bounds (launches 90-day clock)
        _catchUpAccrual();
        deal(USDC, depositor, 100_000 * 1e6);
        vm.startPrank(depositor);
        IERC20(USDC).approve(address(yn), 100_000 * 1e6);
        uint256 shares = yn.deposit(100_000 * 1e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        assertGt(shares, 0);
        assertEq(yn.launchAt(), uint64(block.timestamp));
        assertEq(yn.programState(), 1);

        // Warp +35 days (into Tier 2: 13% floor) and queue full withdrawal (100% of shares, zero skim)
        vm.warp(block.timestamp + 35 days);
        _catchUpAccrual();
        {
            (uint8 tier, uint16 bps, ) = yn.currentFloorTier();
            assertEq(tier, 2);
            assertEq(bps, 1_300);
        }

        (uint256 previewShares, , , ) = yn.previewUserFloor(depositor);
        assertEq(previewShares, shares);

        // Advance +12s to verify atomic requestWithdrawAll queues 100% of shares with zero skimming!
        vm.warp(block.timestamp + 12);
        _catchUpAccrual();
        vm.prank(depositor);
        (uint256 reqId, uint256 queuedShares) = yn.requestWithdrawAll(shares);
        assertEq(queuedShares, shares);
        assertEq(yn.totalActiveShares(), 0);
        assertEq(yn.unsettledUserCount(), 0);

        // Full exit unlocks Sylva shortfall claim immediately if live sUSDfr underperformed
        {
            (, , , , , , , , uint256 expectedUsdc, , ) = yn.users(depositor);
            vm.prank(depositor);
            uint256 shortfallPaid = yn.claimShortfall();
            assertEq(shortfallPaid, expectedUsdc);
        }

        // Warp past 21-day cooldown + epoch end, settle canonical queue (multiple epochs if needed for FIFO)
        {
            uint256 eligAt = IQueueSettlement(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = IQueueSettlement(QUEUE).epochEndsAt();
            uint256 targetTs = eligAt > epEnd ? eligAt + 1 hours : uint256(epEnd) + 1 hours;
            vm.warp(targetTs);
            _catchUpAccrual();

            address forkKeeper = makeAddr("forkQueueKeeper");
            vm.prank(TIMELOCK);
            IAccessRoleReader(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);

            uint256 assetsClaimable;
            for (uint256 ep = 0; ep < 5; ++ep) {
                vm.prank(forkKeeper);
                IQueueSettlement(QUEUE).closeEpoch(32);
                (, , assetsClaimable, , ) = IQueueSettlement(QUEUE).request(reqId);
                if (assetsClaimable > 0) break;
                uint64 nextEnd = IQueueSettlement(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
            assertGt(assetsClaimable, 0);
        }

        // Claim withdrawal to canonical USDC with deadline; confirm ZERO stranded USDfr dust in vault!
        {
            uint256 depUsdcBefore = IERC20(USDC).balanceOf(depositor);
            vm.prank(depositor);
            uint256 usdcReceived = yn.claimWithdrawal(reqId, 1, block.timestamp + 1 hours);
            assertGt(usdcReceived, 0);
            assertEq(IERC20(USDC).balanceOf(depositor) - depUsdcBefore, usdcReceived);
            assertEq(IERC20(USDFR).balanceOf(address(yn)), 0);
        }

        // Warp past Day 90: confirm Sylva sweeps 100% unused escrow and zero sUSDfr remains retained
        {
            if (block.timestamp < yn.programEndsAt()) {
                vm.warp(yn.programEndsAt() + 1 hours);
            }
            _catchUpAccrual();
            assertEq(IERC20(SUSDFR).balanceOf(address(yn)), 0);
            uint256 remainingSubsidy = yn.subsidyBalanceUsdc();
            assertEq(yn.reservedSubsidyObligationUsdc(), 0);
            assertEq(yn.excessSubsidyUsdc(), remainingSubsidy);

            vm.prank(sylva);
            yn.withdrawExcessSubsidy(sylva, remainingSubsidy);
            assertEq(yn.subsidyBalanceUsdc(), 0);
            assertEq(IERC20(USDC).balanceOf(address(yn)), 0);
        }
    }

    /// @notice Verifies positive Sylva shortfall payout on live mainnet fork when a $6M deposit
    ///         dilutes live sUSDfr net APY below the 14% Tier 1 launch floor.
    function testFork_positiveShortfallPayoutWhenBelow14PctFloor() public {
        string memory rpcUrl = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) vm.skip(true);

        vm.createSelectFork(rpcUrl, PINNED_MAINNET_BLOCK);
        _upgradeSusdfrOnFork();

        YieldNetworkVault yn = new YieldNetworkVault(
            TIMELOCK,
            OPS_SAFE,
            OPS_SAFE,
            sylva,
            USDC,
            USDFR,
            SUSDFR,
            CONTROLLER,
            QUEUE,
            COMPLIANCE,
            10_000_000 * 1e6
        );
        vm.prank(OPS_SAFE);
        IComplianceAdmin(COMPLIANCE).setAllowed(address(yn), true);
        vm.prank(TIMELOCK);
        IComplianceAdmin(COMPLIANCE).setProtocolExempt(address(yn), true);

        deal(USDC, sylva, 250_000 * 1e6);
        vm.startPrank(sylva);
        IERC20(USDC).approve(address(yn), 250_000 * 1e6);
        yn.fundSubsidy(250_000 * 1e6);
        vm.stopPrank();

        _catchUpAccrual();
        deal(USDC, depositor, 6_000_000 * 1e6);
        vm.startPrank(depositor);
        IERC20(USDC).approve(address(yn), 6_000_000 * 1e6);
        uint256 shares = yn.deposit(6_000_000 * 1e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Warp +30 days: $6M idle USDC dilutes $11M loan book below 14% -> guaranteed positive shortfall!
        vm.warp(block.timestamp + 30 days);
        _catchUpAccrual();

        vm.prank(depositor);
        yn.requestWithdraw(shares);

        uint256 depUsdcBefore = IERC20(USDC).balanceOf(depositor);
        vm.prank(depositor);
        uint256 paid = yn.claimShortfall();
        assertGt(paid, 0);
        assertEq(IERC20(USDC).balanceOf(depositor) - depUsdcBefore, paid);
        assertEq(yn.subsidyBalanceUsdc(), 250_000 * 1e6 - paid);
    }

    /// @notice Live pinned post-upgrade Ethereum mainnet fork test (block 26,619,800, ZERO mocked upgrades):
    ///         Verifies Option A zero-wait pre-exemption launch against real upgraded mainnet sUSDfr/ReserveManager,
    ///         temporary PointsModule custody accrual, CRV-YN5-03 re-deposit shortfall isolation, and
    ///         FRV-YN-EXEMPT-02 (`setProtocolExempt` + `retireProtocolCustodyPoints`) clearing custody state to exact 0.
    function testFork_optionAPostUpgradeMainnetZeroWaitRetirePointsAndRedepositIsolation() public {
        string memory rpcUrl = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) vm.skip(true);

        vm.createSelectFork(rpcUrl, POST_UPGRADE_MAINNET_BLOCK);

        YieldNetworkVault yn = new YieldNetworkVault(
            TIMELOCK,
            OPS_SAFE,
            OPS_SAFE,
            sylva,
            USDC,
            USDFR,
            SUSDFR,
            CONTROLLER,
            QUEUE,
            COMPLIANCE,
            10_000_000 * 1e6
        );

        // Option A Day 0: ONLY OperationsSafe.setAllowed(yn, true) - isProtocolExempt remains FALSE!
        vm.prank(OPS_SAFE);
        IComplianceAdmin(COMPLIANCE).setAllowed(address(yn), true);
        assertTrue(IComplianceAdmin(COMPLIANCE).isAllowed(address(yn)));
        assertFalse(IComplianceAdmin(COMPLIANCE).isProtocolExempt(address(yn)));

        deal(USDC, sylva, 250_000 * 1e6);
        vm.startPrank(sylva);
        IERC20(USDC).approve(address(yn), 250_000 * 1e6);
        yn.fundSubsidy(250_000 * 1e6);
        vm.stopPrank();

        // Day-0 deposit succeeds immediately on live post-upgrade mainnet with ZERO protocol-exemption wait!
        _catchUpAccrual();
        deal(USDC, depositor, 8_000_000 * 1e6);
        vm.startPrank(depositor);
        IERC20(USDC).approve(address(yn), 8_000_000 * 1e6);
        uint256 c1Shares = yn.deposit(6_000_000 * 1e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        assertGt(c1Shares, 0);

        // Days 0-5 temporary custody points accrue on-chain while isProtocolExempt == false
        {
            vm.warp(block.timestamp + 5 days);
            _catchUpAccrual();
            IPointsModuleAdmin(POINTS).reconcile(address(yn));
            (uint256 preTrackedShares, ) = IPointsModuleAdmin(POINTS).trackedBalances(address(yn));
            uint256 prePoints = IPointsModuleAdmin(POINTS).pointsOfWallet(address(yn));
            assertGt(preTrackedShares, 0, "expected live pre-exemption custody tracked shares");
            assertGt(prePoints, 0, "expected live pre-exemption custody points");
        }

        // Day 5: FRV-YN-EXEMPT-02 executes via Timelock -> wipes 100% of temporary custody points & tracked balances
        {
            vm.startPrank(TIMELOCK);
            IComplianceAdmin(COMPLIANCE).setProtocolExempt(address(yn), true);
            IPointsModuleAdmin(POINTS).retireProtocolCustodyPoints(address(yn));
            vm.stopPrank();

            assertTrue(IComplianceAdmin(COMPLIANCE).isProtocolExempt(address(yn)));
            (uint256 postTrackedShares, uint256 postTrackedUsdfr) = IPointsModuleAdmin(POINTS).trackedBalances(address(yn));
            assertEq(postTrackedShares, 0, "tracked shares must clear to exact 0");
            assertEq(postTrackedUsdfr, 0, "tracked USDfr must clear to exact 0");
            assertEq(IPointsModuleAdmin(POINTS).pointsOfWallet(address(yn)), 0, "custody points must clear to exact 0");
        }

        // Warp +25 more days (Day 30 total) -> Cycle 1 earns positive shortfall, exits 100%, and IMMEDIATELY re-deposits Cycle 2
        {
            vm.warp(block.timestamp + 25 days);
            _catchUpAccrual();
            vm.prank(depositor);
            yn.requestWithdrawAll(c1Shares);

            (, , uint256 c1Shortfall, , bool c1Unlocked) = yn.previewUserShortfall(depositor);
            assertTrue(c1Unlocked);
            assertGt(c1Shortfall, 0, "diluted mainnet APY must generate positive Cycle-1 shortfall");

            // Re-deposit $1M into Cycle 2 WITHOUT claiming Cycle 1 first -> CRV-YN5-03 ensures Cycle-1 stays unlocked & claimable!
            vm.prank(depositor);
            yn.deposit(1_000_000 * 1e6, 1, block.timestamp + 1 hours);

            (, , uint256 claimableDuringC2, , bool unlockedDuringC2) = yn.previewUserShortfall(depositor);
            assertTrue(unlockedDuringC2, "CRV-YN5-03: Cycle-1 receivable must stay unlocked after Cycle-2 deposit");
            assertEq(claimableDuringC2, c1Shortfall);

            uint256 depUsdcBefore = IERC20(USDC).balanceOf(depositor);
            vm.prank(depositor);
            uint256 paid = yn.claimShortfall();
            assertEq(paid, c1Shortfall);
            assertEq(IERC20(USDC).balanceOf(depositor) - depUsdcBefore, c1Shortfall);
        }

        // Confirm PointsModule custody remains exact 0 even after post-exemption Cycle-2 deposit!
        {
            IPointsModuleAdmin(POINTS).reconcile(address(yn));
            (uint256 finalTrackedShares, uint256 finalTrackedUsdfr) = IPointsModuleAdmin(POINTS).trackedBalances(address(yn));
            assertEq(finalTrackedShares, 0);
            assertEq(finalTrackedUsdfr, 0);
            assertEq(IPointsModuleAdmin(POINTS).pointsOfWallet(address(yn)), 0);
        }
    }
}
