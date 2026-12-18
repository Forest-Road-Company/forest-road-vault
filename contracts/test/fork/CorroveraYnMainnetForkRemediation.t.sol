// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {IImpairmentSource} from "../../src/interfaces/IImpairmentSource.sol";
import {SUSDfr} from "../../src/sUSDfr.sol";
import {YieldNetworkVault} from "../../src/partners/YieldNetworkVault.sol";

interface IUUPSUpgradeable {
    function upgradeToAndCall(address newImplementation, bytes memory data) external payable;
}

interface ILiveCompliance {
    function setAllowed(address account, bool allowed) external;
    function setProtocolExempt(address module, bool exempt) external;
    function isProtocolExempt(address module) external view returns (bool);
}

interface ILiveReserves {
    function checkpointAccrual(uint256 maxFacilities) external returns (uint256 processed, bool fresh);
    function accrualSnapshot() external view returns (IContinuousAccrual.Snapshot memory);
}

interface ILiveSusdfr {
    function currentExchangeRate() external view returns (uint256);
    function accountingIndices() external view returns (uint256 feeDilutionIndexRay, uint256 exitForfeitureIndexRay);
    function accrualPricingState() external view returns (IContinuousAccrual.PricingState memory);
    function previewRedeem(uint256 shares) external view returns (uint256);
    function highWaterMark() external view returns (uint256);
    function feeRecipient() external view returns (address);
    function managementFeeBps() external view returns (uint16);
    function performanceFeeBps() external view returns (uint16);
    function impairmentSource() external view returns (address);
    function setImpairmentSource(address source) external;
    function setPerformanceFee(uint16 feeBps) external;
    function setFeeRecipient(address recipient) external;
    function accrueFees() external returns (uint256, uint256);
    function deposit(uint256 assets, address receiver) external returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function totalSupply() external view returns (uint256);
}

interface ILivePoints {
    function trackedBalances(address account) external view returns (uint256 sUSDfrBal, uint256 usdfrBal);
    function pointsOfWallet(address account) external view returns (uint256);
    function reconcile(address account) external;
    function retireProtocolCustodyPoints(address custody) external;
}

interface ILiveController {
    function mint(uint256 usdcAmount) external returns (uint256);
}

interface ILiveUsdfr {
    function pause() external;
    function paused() external view returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function burn(address from, uint256 amount) external;
    function balanceOf(address account) external view returns (uint256);
}

interface ILiveQueue {
    function requestRedeem(uint256 shares) external returns (uint256);
    function closeEpoch(uint256 maxRequests) external;
    function epochEndsAt() external view returns (uint64);
    function eligibleToSettleAt(uint256 requestId) external view returns (uint256);
    function request(uint256 requestId)
        external
        view
        returns (
            address owner,
            uint256 sharesRemaining,
            uint256 assetsClaimable,
            uint256 epochRequested,
            uint256 requestedAt
        );
    function grantRole(bytes32 role, address account) external;
    function pricingSessionCount() external view returns (uint256);
}

interface ILiveAssessed {
    function baseSource() external view returns (address);
    function setAssessment(uint256 assessedSeniorImpairment, uint64 validUntil, bytes32 evidenceHash) external;
}

interface ILiveStage2 {
    function base() external view returns (address);
    function assessed() external view returns (address);
}

/// @title Corrovera Fix-Check #5 Inverted Live Mainnet Fork Suite (Post-Stage-2 Pinned Block 26,576,475)
/// @notice Inverts all live pinned-block Ethereum mainnet fork PoCs against post-Stage-2 live mainnet
///         (block 26,576,475, after 6 Dec FRV-STAGE2-01 activation of ConservativeExitImpairmentSource 0x4385...e8CC).
contract CorroveraYnMainnetForkRemediationTest is Test {
    uint256 internal constant PINNED_MAINNET_BLOCK = 26_576_475;
    uint256 internal constant PINNED_STAGE2_MAINNET_BLOCK = 26_576_475;
    address internal constant LIVE_STAGE2_SOURCE = 0x43854EE26D293D9f5E4B01045ED4C2013964e8CC;
    address internal constant LIVE_ASSESSED_SOURCE = 0x171e4Fc4CC6F39fc6f9813FF93992db573ec00EB;
    address internal constant LIVE_DEFAULT_MANAGER = 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263;

    address internal constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address internal constant USDFR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address internal constant SUSDFR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address internal constant CONTROLLER = 0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C;
    address internal constant QUEUE = 0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8;
    address internal constant COMPLIANCE = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address internal constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address internal constant OPS_SAFE = 0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04;
    address internal constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;
    address internal constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    address internal constant POINTS = 0xEf80F6b70Fd91f162C2f1BE533fc1d270Cdea9fA;

    address internal sylva = makeAddr("forkSylva");
    address internal alice = makeAddr("forkAlice");
    address internal whale = makeAddr("forkNonYnWhale");

    function _forkRawAt(uint256 blockNum) internal {
        string memory rpcUrl = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpcUrl).length == 0) vm.skip(true);
        vm.createSelectFork(rpcUrl, blockNum);
    }

    function _forkRaw() internal {
        _forkRawAt(PINNED_MAINNET_BLOCK);
    }

    function _upgradeSusdfrOnFork() internal {
        uint256 preRate = ILiveSusdfr(SUSDFR).currentExchangeRate();
        uint256 preSupply = ILiveSusdfr(SUSDFR).totalSupply();
        uint256 preHwm = ILiveSusdfr(SUSDFR).highWaterMark();
        address preImp = ILiveSusdfr(SUSDFR).impairmentSource();
        uint16 preMgmt = ILiveSusdfr(SUSDFR).managementFeeBps();
        uint16 prePerf = ILiveSusdfr(SUSDFR).performanceFeeBps();
        address preFeeRec = ILiveSusdfr(SUSDFR).feeRecipient();

        SUSDfr newImpl = new SUSDfr();
        vm.prank(TIMELOCK);
        IUUPSUpgradeable(SUSDFR).upgradeToAndCall(address(newImpl), "");

        assertEq(
            ILiveSusdfr(SUSDFR).currentExchangeRate(), preRate, "zero exchange-rate discontinuity on sUSDfr upgrade"
        );
        assertEq(ILiveSusdfr(SUSDFR).totalSupply(), preSupply, "zero totalSupply drift on sUSDfr upgrade");
        assertEq(ILiveSusdfr(SUSDFR).highWaterMark(), preHwm, "zero HWM drift on sUSDfr upgrade");
        assertEq(ILiveSusdfr(SUSDFR).impairmentSource(), preImp, "zero impairmentSource drift on sUSDfr upgrade");
        assertEq(ILiveSusdfr(SUSDFR).managementFeeBps(), preMgmt, "zero mgmtFee drift on sUSDfr upgrade");
        assertEq(ILiveSusdfr(SUSDFR).performanceFeeBps(), prePerf, "zero perfFee drift on sUSDfr upgrade");
        assertEq(ILiveSusdfr(SUSDFR).feeRecipient(), preFeeRec, "zero feeRecipient drift on sUSDfr upgrade");
        (uint256 feeIdx, uint256 exitIdx) = ILiveSusdfr(SUSDFR).accountingIndices();
        assertGt(feeIdx, 0, "feeDilutionIndexRay live immediately post-upgrade");
        assertEq(exitIdx, 1e27, "exitForfeitureIndexRay defaults to 1e27 RAY with zero migration tx");
    }

    function _fork() internal {
        _forkRaw();
        _upgradeSusdfrOnFork();
    }

    function _catchUpAccrual() internal {
        for (uint256 i = 0; i < 16; ++i) {
            IContinuousAccrual.Snapshot memory snap = ILiveReserves(RESERVES).accrualSnapshot();
            if (!snap.enabled || snap.fresh) return;
            (, bool freshNow) = ILiveReserves(RESERVES).checkpointAccrual(32);
            if (freshNow) return;
        }
    }

    function _deployAndAllowYn() internal returns (YieldNetworkVault yn) {
        yn = new YieldNetworkVault(
            TIMELOCK, OPS_SAFE, OPS_SAFE, sylva, USDC, USDFR, SUSDFR, CONTROLLER, QUEUE, COMPLIANCE, 25_000_000 * 1e6
        );
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(address(yn), true);
        vm.prank(TIMELOCK);
        ILiveCompliance(COMPLIANCE).setProtocolExempt(address(yn), true);
    }

    /// @notice Inverts CRV-YN-01 [HIGH] on live mainnet block 26,559,720:
    ///         Conservative-NAV queue exits under $3M declared senior impairment inflate realized
    ///         currentExchangeRate() > +1%, yet accNetYieldPerShare increases by 0 and Alice gets ZERO phantom surplus!
    function testForkFix_CRV_YN_01_liveMainnetConservativeNavQueueExitZeroPhantomSurplus() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 5_000_000e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 5_000_000e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(5_000_000e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
        uint256 whaleReqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
        vm.stopPrank();

        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(whaleReqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            uint256 settleTs = eligAt > epEnd ? eligAt + 1 hours : uint256(epEnd) + 1 hours;
            vm.warp(settleTs);
            _catchUpAccrual();
            yn.checkpoint();
        }

        int256 accYieldBeforeExit = yn.accNetYieldPerShare();
        uint256 realizedBeforeExit = ILiveSusdfr(SUSDFR).currentExchangeRate();

        {
            uint256 declaredSeniorImp = 3_000_000e18;
            vm.mockCall(
                impSource,
                abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
                abi.encode(declaredSeniorImp)
            );
            vm.mockCall(
                impSource,
                abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
                abi.encode(declaredSeniorImp)
            );
        }

        {
            address forkKeeper = makeAddr("forkKeeper");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);

            for (uint256 i = 0; i < 4; ++i) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (, uint256 rem,,,) = ILiveQueue(QUEUE).request(whaleReqId);
                if (rem == 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
        }

        uint256 realizedAfterExit = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertGt(realizedAfterExit, realizedBeforeExit + 0.009e18);
        assertLt(ILiveSusdfr(SUSDFR).previewRedeem(1e24), realizedBeforeExit);

        yn.checkpoint();
        // CRV-YN41-07(b): Assert BOTH lower AND upper bounds so genuine performing-book continuous accrual (~0.125%)
        // IS recognized while 100% of the ~0.87% conservative-NAV queue-exit jump stays quarantined in carry!
        uint256 accYieldDelta = uint256(yn.accNetYieldPerShare() - accYieldBeforeExit);
        assertGt(
            accYieldDelta,
            0.0005e18,
            "genuine performing-book continuous accrual over multi-epoch exit loop IS credited"
        );
        assertLt(
            accYieldDelta,
            0.0025e18,
            "ZERO phantom conservative-NAV queue-exit inflation booked into accNetYieldPerShare"
        );
        assertLt(
            yn.lastRate(),
            realizedAfterExit - 0.007e18,
            "uninflated loss anchor lastRate excludes conservative-NAV queue-exit inflation carry before cure/deposit"
        );
        assertEq(yn.lossScaleWad(), 1e18, "lossScaleWad unslashed during reversible impairment");

        (, uint256 aboveFloor18,,) = yn.previewUserFloor(alice);
        assertEq(aboveFloor18, 0, "ZERO phantom above-floor yield booked against Alice while impaired");
    }

    /// @notice Inverts CRV-YN-02a [HIGH] on live mainnet block 26,559,720:
    ///         Deferred 10% performance-fee crystallization on cure does NOT slash lossScaleWad and
    ///         decrements signed accNetYieldPerShare cleanly so ZERO phantom yield is double-counted!
    function testForkFix_CRV_YN_02a_liveMainnetDeferredPerfFeeCurePreservesLossScaleAndZeroDoubleCount() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        uint256 rateAtDeposit = ILiveSusdfr(SUSDFR).currentExchangeRate();

        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(5_000_000e18))
        );

        vm.warp(block.timestamp + 30 days);
        _catchUpAccrual();
        yn.checkpoint();
        uint256 grossRateBeforeCure = ILiveSusdfr(SUSDFR).currentExchangeRate();

        // Past-due cures in same block (dt == 0) -> deferred 10% performance fee crystallizes
        vm.clearMockedCalls();
        uint256 netRateAfterCure = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertLt(netRateAfterCure, grossRateBeforeCure);

        yn.checkpoint();
        assertEq(yn.lossScaleWad(), 1e18, "deferred perf-fee crystallization did NOT slash lossScaleWad!");
        assertEq(yn.lastRate(), netRateAfterCure);
        assertEq(
            yn.accNetYieldPerShare(),
            int256(netRateAfterCure - rateAtDeposit),
            "accNetYieldPerShare matches exact net gain"
        );

        // Warp +10 days: ZERO double-counting of crystallized fee drop!
        vm.warp(block.timestamp + 10 days);
        _catchUpAccrual();
        yn.checkpoint();

        uint256 rateFinal = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertEq(
            yn.accNetYieldPerShare(),
            int256(rateFinal - rateAtDeposit),
            "EXACT true net gain with 0 wei double-counted phantom yield"
        );
    }

    /// @notice Inverts CRV-YN-07 [MEDIUM] on live mainnet block 26,559,720:
    ///         Even if ComplianceRegistry.setProtocolExempt(address(yn), true) is enabled,
    ///         yn.claimWithdrawal() and yn.claimWithdrawalAsUSDfr() strictly revert YN_UsdfrPaused()
    ///         when USDfr.paused() == true!
    function testForkFix_CRV_YN_07_liveMainnetProtocolExemptCannotBypassUsdfrPause() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        deal(USDC, alice, 100_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 100_000e6);
        yn.deposit(100_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(alice);
        (uint256 reqId,) = yn.requestWithdrawAll(1);

        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            uint256 targetTs = eligAt > epEnd ? eligAt + 1 hours : uint256(epEnd) + 1 hours;
            vm.warp(targetTs);
            _catchUpAccrual();

            address forkKeeper = makeAddr("forkKeeper2");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            for (uint256 ep = 0; ep < 5; ++ep) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (,, uint256 claimable,,) = ILiveQueue(QUEUE).request(reqId);
                if (claimable > 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
        }

        // Enable protocol exemption AND pause USDfr on live mainnet fork
        vm.prank(TIMELOCK);
        ILiveCompliance(COMPLIANCE).setProtocolExempt(address(yn), true);
        vm.prank(OPS_SAFE);
        ILiveUsdfr(USDFR).pause();
        assertTrue(ILiveUsdfr(USDFR).paused());

        // Both claimWithdrawal AND claimWithdrawalAsUSDfr MUST strictly revert YN_UsdfrPaused()!
        uint256 dl = block.timestamp + 1 hours;
        vm.prank(alice);
        vm.expectRevert(YieldNetworkVault.YN_UsdfrPaused.selector);
        yn.claimWithdrawal(reqId, 1, dl);

        vm.prank(alice);
        vm.expectRevert(YieldNetworkVault.YN_UsdfrPaused.selector);
        yn.claimWithdrawalAsUSDfr(reqId);
    }

    /// @notice Inverts CRV-YN-10 [MEDIUM] on live mainnet block 26,559,720:
    ///         When live ReserveManager continuous accrual crosses a scheduled boundary (`fresh == false`),
    ///         yn.claimWithdrawal() auto-catches up accrual and succeeds on the first call!
    function testForkFix_CRV_YN_10_liveMainnetClaimWithdrawalAutoCatchesUpStaleAccrual() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        deal(USDC, alice, 50_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 50_000e6);
        yn.deposit(50_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(alice);
        (uint256 reqId,) = yn.requestWithdrawAll(1);

        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            uint256 targetTs = eligAt > epEnd ? eligAt + 1 hours : uint256(epEnd) + 1 hours;
            vm.warp(targetTs);
            _catchUpAccrual();

            address forkKeeper = makeAddr("forkKeeper3");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            for (uint256 ep = 0; ep < 5; ++ep) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (,, uint256 claimable,,) = ILiveQueue(QUEUE).request(reqId);
                if (claimable > 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
        }

        // Advance until live mainnet ReserveManager crosses a scheduled boundary (fresh == false)
        bool staleFound = false;
        for (uint256 step = 0; step < 30; ++step) {
            vm.warp(block.timestamp + 15 days);
            IContinuousAccrual.Snapshot memory snap = ILiveReserves(RESERVES).accrualSnapshot();
            if (snap.enabled && !snap.fresh) {
                staleFound = true;
                break;
            }
        }
        assertTrue(staleFound, "live mainnet accrual crossed a scheduled boundary");

        // yn.claimWithdrawal() auto-catches up stale accrual and succeeds directly without manual checkpoint()!
        uint256 aliceUsdcBefore = IERC20(USDC).balanceOf(alice);
        vm.prank(alice);
        uint256 usdcOut = yn.claimWithdrawal(reqId, 1, block.timestamp + 1 hours);
        assertGt(usdcOut, 0);
        assertEq(IERC20(USDC).balanceOf(alice) - aliceUsdcBefore, usdcOut);
        assertTrue(yn.isAccrualFresh());
    }

    /// @notice Inverts CRV-YN4-01 [HIGH] on live Ethereum mainnet block 26,559,720:
    ///         (1) YN deposit() during active live senior impairment reverts YN_SeniorImpairmentActive();
    ///         (2) External $10M deposit directly into live sUSDfr during active senior impairment injects
    ///             EXACT 0 wei phantom yield into accNetYieldPerShare!
    function testForkFix_CRV_YN4_01_liveMainnetSeniorImpairmentBlocksDepositAndZeroDilutionPhantomYield() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Mock $3M live senior impairment -> YN deposit() MUST revert fail-closed!
        uint256 declaredSeniorImp = 3_000_000e18;
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(declaredSeniorImp)
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(declaredSeniorImp)
        );
        yn.checkpoint();
        int256 accBefore = yn.accNetYieldPerShare();

        address bob = makeAddr("forkBob");
        deal(USDC, bob, 10_000_000e6);
        vm.startPrank(bob);
        IERC20(USDC).approve(address(yn), 10_000_000e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(10_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // External $10M deposit directly into live sUSDfr raises conservativeRate same-block ($0 real yield)
        uint256 consBefore = ILiveSusdfr(SUSDFR).previewRedeem(1e24);
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 10_000_000e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 10_000_000e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(10_000_000e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        vm.stopPrank();
        assertGt(ILiveSusdfr(SUSDFR).previewRedeem(1e24), consBefore + 0.05e18, "external deposit diluted live I_s/S");

        yn.checkpoint();
        assertEq(yn.accNetYieldPerShare(), accBefore, "EXACT 0 phantom yield on live mainnet I_s/S deposit dilution!");
    }

    /// @notice Inverts CRV-YN4-04a [HIGH] on live Ethereum mainnet block 26,559,720:
    ///         Exact live mainnet defaults (0 bps mgmt, 1000 bps perf) + partial perfFeeImpairment cure
    ///         NEVER falsely slash lossScaleWad or push a spurious LossEvent!
    function testForkFix_CRV_YN4_04a_liveMainnetAccrueFeesExactPostFeeHwmZeroFalseSlash() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(10_000e18))
        );
        vm.warp(block.timestamp + 45 days);
        _catchUpAccrual();

        // Checkpoint BEFORE external accrueFees(): v4.1 calls accrueFees() internally so exact post-fee HWM is stored!
        yn.checkpoint();

        // Same block partial cure ($10,000 -> $9,000) accrues real 10% performance fee
        ILiveSusdfr(SUSDFR).accrueFees();
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(9_000e18))
        );
        ILiveSusdfr(SUSDFR).accrueFees();
        yn.checkpoint();

        assertEq(yn.lossScaleWad(), 1e18, "ZERO false Layer-3 lossScaleWad slash on live mainnet!");
        assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent on live mainnet!");
    }

    /// @notice Inverts CRV-YN4-07 [MEDIUM] on live Ethereum mainnet block 26,559,720:
    ///         Non-SYLVA_ROLE EOA cannot call pre-launch fundSubsidy() to bypass the 7-day cooldown!
    function testForkFix_CRV_YN4_07_liveMainnetNonSylvaPreLaunchFundingReverts() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address helper = makeAddr("forkHelper");
        deal(USDC, helper, 250_000e6);
        vm.startPrank(helper);
        IERC20(USDC).approve(address(yn), 250_000e6);
        vm.expectRevert();
        yn.fundSubsidy(250_000e6);
        vm.stopPrank();
        assertEq(yn.subsidyBalanceUsdc(), 0);
    }

    /// @notice Verifies Option A zero-wait pre-exemption launch on live Ethereum mainnet block 26,559,720:
    ///         (1) deposit() succeeds immediately once OperationsSafe calls ComplianceRegistry.setAllowed(yn, true),
    ///             even before the 5-day Timelock governance vote for setProtocolExempt(yn, true);
    ///         (2) Once Timelock subsequently executes setProtocolExempt(yn, true) +
    ///             PointsModule.retireProtocolCustodyPoints(yn), trackedBalances(yn) and pointsOfWallet(yn)
    ///             reset cleanly to 0 and all subsequent deposits accrue 0 stranded points on address(yn)!
    function testForkFix_V5_OptionA_preExemptionDepositThenGovernanceExemptionAndCustodyPointsRetirement() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = new YieldNetworkVault(
            TIMELOCK, OPS_SAFE, OPS_SAFE, sylva, USDC, USDFR, SUSDFR, CONTROLLER, QUEUE, COMPLIANCE, 25_000_000e6
        );
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(address(yn), true);
        assertFalse(ILiveCompliance(COMPLIANCE).isProtocolExempt(address(yn)));

        // (1) Deposit succeeds immediately pre-exemption (0-day governance wait via OPS_SAFE KYC allowlist)
        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.warp(block.timestamp + 5 days);
        _catchUpAccrual();
        assertGt(ILivePoints(POINTS).pointsOfWallet(address(yn)), 0, "pre-exemption custody accrues temporary points");

        // (2) 5 days later: Timelock atomically exempts yn and retires 100% of temporary custody points!
        vm.startPrank(TIMELOCK);
        ILiveCompliance(COMPLIANCE).setProtocolExempt(address(yn), true);
        ILivePoints(POINTS).retireProtocolCustodyPoints(address(yn));
        vm.stopPrank();

        (uint256 trackedBalAfter,) = ILivePoints(POINTS).trackedBalances(address(yn));
        assertEq(trackedBalAfter, 0, "retireProtocolCustodyPoints zeros trackedBalances(yn)");
        assertEq(
            ILivePoints(POINTS).pointsOfWallet(address(yn)), 0, "retireProtocolCustodyPoints zeros pointsOfWallet(yn)"
        );

        // Subsequent deposit accrues ZERO points on protocol-exempt address(yn)
        vm.prank(alice);
        yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
        vm.warp(block.timestamp + 10 days);
        _catchUpAccrual();
        (uint256 trackedBalLater,) = ILivePoints(POINTS).trackedBalances(address(yn));
        assertEq(trackedBalLater, 0, "live PointsModule tracks 0 shares on protocol-exempt YN vault!");
        assertEq(
            ILivePoints(POINTS).pointsOfWallet(address(yn)), 0, "ZERO stranded PointsModule points on address(yn)!"
        );
    }

    /// @notice Inverts CRV-YN41-01 [HIGH] on live Ethereum mainnet block 26,559,720:
    ///         Against live mainnet sUSDfr (0 bps mgmt, 1,000 bps perf), a $100 external sUSDfr.deposit()
    ///         after a 30-day junior-covered past-due cure produces ZERO false Layer-3 slash and exact net yield!
    function testForkFix_CRV_YN41_01_liveMainnetExternalDepositAfterPastDueCureZeroFalseSlash() public {
        _fork();
        _catchUpAccrual();

        assertEq(ILiveSusdfr(SUSDFR).managementFeeBps(), 0);
        assertEq(ILiveSusdfr(SUSDFR).performanceFeeBps(), 1_000);

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        uint256 rateAtDeposit = ILiveSusdfr(SUSDFR).currentExchangeRate();

        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 100e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 100e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(100e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        vm.stopPrank();

        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(5_000_000e18))
        );
        vm.warp(block.timestamp + 30 days);
        _catchUpAccrual();
        yn.checkpoint();
        int256 grossAccBeforeCure = yn.accNetYieldPerShare();

        vm.clearMockedCalls();
        vm.prank(whale);
        ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        uint256 netRateAfterCure = ILiveSusdfr(SUSDFR).currentExchangeRate();

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 0, "ZERO spurious LossEvent on live mainnet $100 deposit after cure");
        assertEq(yn.lossScaleWad(), 1e18, "lossScaleWad preserved at 1e18 on exact live mainnet defaults");
        assertLt(yn.accNetYieldPerShare(), grossAccBeforeCure, "perf fee drop booked to accNetYieldPerShare");
        assertApproxEqAbs(
            yn.accNetYieldPerShare(),
            int256(netRateAfterCure - rateAtDeposit),
            1e12,
            "accNetYieldPerShare matches exact live post-fee net gain"
        );
    }

    /// @notice Inverts CRV-YN41-02 [HIGH] on live Ethereum mainnet block 26,559,720:
    ///         Settling a tiny $10 non-YN queue request during $3M active senior impairment after 30 days of
    ///         real continuous accrual credits ~100% of genuine performing-book yield in `accNetYieldPerShare`!
    function testForkFix_CRV_YN41_02_liveMainnetTinyQueueExitDuringImpairmentCreditsRealPerformingBookYield() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 10e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 10e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(10e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
        uint256 whaleReqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
        vm.stopPrank();

        yn.checkpoint();
        int256 accBefore = yn.accNetYieldPerShare();
        uint256 rateBefore = ILiveSusdfr(SUSDFR).currentExchangeRate();

        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(3_000_000e18))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(3_000_000e18))
        );

        uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(whaleReqId);
        uint256 targetTs = block.timestamp + 30 days;
        if (eligAt + 1 hours > targetTs) targetTs = eligAt + 1 hours;
        vm.warp(targetTs);
        _catchUpAccrual();

        uint256 rateBeforeTinyExit = ILiveSusdfr(SUSDFR).currentExchangeRate();
        uint256 expectedRealYield = rateBeforeTinyExit - rateBefore;
        assertGt(expectedRealYield, 0.003e18, "Real live mainnet performing-book accrual occurred");

        address forkKeeper = makeAddr("v42ForkKeeper2");
        vm.prank(TIMELOCK);
        ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
        uint256 sessionsBefore = ILiveQueue(QUEUE).pricingSessionCount();
        vm.prank(forkKeeper);
        ILiveQueue(QUEUE).closeEpoch(32);
        assertGt(ILiveQueue(QUEUE).pricingSessionCount(), sessionsBefore);

        yn.checkpoint();
        uint256 creditedYield = uint256(yn.accNetYieldPerShare() - accBefore);
        assertApproxEqAbs(
            creditedYield,
            expectedRealYield,
            1e14,
            "~100% of real 30-day performing-book yield credited despite $10 queue exit under $3M senior impairment"
        );
    }

    /// @notice Inverts CRV-YN41-03 [HIGH] on live Ethereum mainnet block 26,559,720:
    ///         Tiny $10 queue exit + `setPerformanceFee(0)` + 5 bps real Layer-3 `USDfr.burn(SUSDFR, ...)`
    ///         (0 fee shares minted) triggers LossEvent #1 and slashes `lossScaleWad` accurately!
    function testForkFix_CRV_YN41_03_liveMainnetTinyQueueExitAndZeroPerfFeeCatchesRealLayer3BurnLoss() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 10e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 10e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(10e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
        uint256 whaleReqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
        vm.stopPrank();

        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(5_000_000e18))
        );
        uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(whaleReqId);
        uint256 targetTs = block.timestamp + 30 days;
        if (eligAt + 1 hours > targetTs) targetTs = eligAt + 1 hours;
        vm.warp(targetTs);
        _catchUpAccrual();
        yn.checkpoint();

        address forkKeeper = makeAddr("v42ForkKeeper3");
        vm.prank(TIMELOCK);
        ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
        vm.prank(forkKeeper);
        ILiveQueue(QUEUE).closeEpoch(32);

        vm.prank(TIMELOCK);
        ILiveSusdfr(SUSDFR).setPerformanceFee(0);

        vm.clearMockedCalls();
        uint256 vaultBal = ILiveUsdfr(USDFR).balanceOf(SUSDFR);
        uint256 realLoss = vaultBal / 2_000; // 5 bps real Layer-3 burnLoss
        vm.prank(CONTROLLER);
        ILiveUsdfr(USDFR).burn(SUSDFR, realLoss);

        uint256 supplyBeforeCkpt = ILiveSusdfr(SUSDFR).totalSupply();
        yn.checkpoint();

        assertEq(ILiveSusdfr(SUSDFR).totalSupply(), supplyBeforeCkpt, "0 fee shares minted");
        assertEq(yn.lossEventCount(), 1, "5 bps real Layer-3 burnLoss CAUGHT on live mainnet!");
        assertLt(yn.lossScaleWad(), 0.9997e18, "lossScaleWad slashed accurately for 5 bps burnLoss");
    }

    /// @notice Inverts CRV-YN41-07 [LOW] on live Ethereum mainnet block 26,559,720:
    ///         Pre-exemption direct `sUSDfr` transfer writes stale `PointsModule.trackedBalances(yn)` during the
    ///         48h Timelock window, and v4.2's on-chain `_reconcilePointsIfWired()` automatically heals it to 0
    ///         on launch deposit (in addition to explicit `PointsModule.reconcile(yn)` in the Timelock batch)!
    function testForkFix_CRV_YN41_07_liveMainnetPreExemptionDirectTransferSelfHealedOnLaunchDeposit() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = new YieldNetworkVault(
            TIMELOCK, OPS_SAFE, OPS_SAFE, sylva, USDC, USDFR, SUSDFR, CONTROLLER, QUEUE, COMPLIANCE, 25_000_000e6
        );
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(address(yn), true);
        assertFalse(ILiveCompliance(COMPLIANCE).isProtocolExempt(address(yn)));

        // Direct permissionless transfer pre-exemption poisons PointsModule.trackedBalances(yn)
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 1_000e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 1_000e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(1_000e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        uint256 dustShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        ILiveSusdfr(SUSDFR).transfer(address(yn), dustShares);
        vm.stopPrank();

        // Timelock activates exemption and rescues dust WITHOUT calling reconcile manually
        vm.prank(TIMELOCK);
        ILiveCompliance(COMPLIANCE).setProtocolExempt(address(yn), true);
        vm.prank(TIMELOCK);
        yn.rescueExcessToken(SUSDFR, TREASURY_SAFE, dustShares);

        (uint256 staleTracked,) = ILivePoints(POINTS).trackedBalances(address(yn));
        assertEq(staleTracked, dustShares, "stale tracked balance exists prior to launch deposit");

        // Launch deposit automatically self-heals PointsModule.trackedBalances(yn) -> 0 on-chain!
        deal(USDC, alice, 100_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 100_000e6);
        yn.deposit(100_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        (uint256 healedTracked,) = ILivePoints(POINTS).trackedBalances(address(yn));
        assertEq(healedTracked, 0, "launch deposit self-healed stale PointsModule.trackedBalances(yn) to 0!");
        uint256 pointsAtLaunch = ILivePoints(POINTS).pointsOfWallet(address(yn));
        vm.warp(block.timestamp + 10 days);
        _catchUpAccrual();
        assertEq(
            ILivePoints(POINTS).pointsOfWallet(address(yn)),
            pointsAtLaunch,
            "ZERO ongoing phantom points accrual after launch self-heal"
        );
    }

    /// @notice Live mainnet Option-1 upgrade & red-team proof on block 26,559,720:
    ///         (1) Deploying YieldNetworkVault against UN-UPGRADED live sUSDfr reverts fail-closed;
    ///         (2) Timelock UUPS upgrade preserves 100% of live storage with 0 rate discontinuity;
    ///         (3) Live mainnet RT-01a (feeRecipient transfer/rotation), RT-02 (setPerformanceFee 1000->500),
    ///             RT-08 (pre-accrual view vs post-checkpoint parity), and RT-03a ($5M deposit + burnLoss) all hold!
    function testForkFix_Option1_liveMainnetPreUpgradeFailClosedAndPostUpgradeRedTeamProof() public {
        _forkRaw();
        _catchUpAccrual();

        // (1) Un-upgraded live sUSDfr lacks accountingIndices() -> constructor reverts fail-closed!
        vm.expectRevert();
        new YieldNetworkVault(
            TIMELOCK, OPS_SAFE, OPS_SAFE, sylva, USDC, USDFR, SUSDFR, CONTROLLER, QUEUE, COMPLIANCE, 25_000_000e6
        );

        // (2) Upgrade live mainnet sUSDfr via Timelock with zero migration/reinitializer call & assert exact parity
        _upgradeSusdfrOnFork();
        YieldNetworkVault yn = _deployAndAllowYn();
        address impSource = ILiveSusdfr(SUSDFR).impairmentSource();

        deal(USDC, alice, 1_000_000e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(yn), 1_000_000e6);
        yn.deposit(1_000_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Accrue 20 days behind perfFeeImpairment
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            impSource,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(5_000_000e18))
        );
        vm.warp(block.timestamp + 20 days);
        _catchUpAccrual();
        yn.checkpoint();

        // (3a) Cure -> RT-08 view BEFORE accrueFees() vs post-checkpoint parity, PLUS RT-01a feeRecipient transfer
        //      and RT-02 mid-interval setPerformanceFee(1000 -> 500) -> ZERO false Layer-3 slash!
        vm.clearMockedCalls();
        (uint256 preActive, uint256 preAboveFloor, uint256 preShortfall,) = yn.previewUserFloor(alice);

        uint256 treasBal = ILiveSusdfr(SUSDFR).balanceOf(TREASURY_SAFE);
        if (treasBal > 0) {
            vm.prank(TREASURY_SAFE);
            ILiveSusdfr(SUSDFR).transfer(whale, treasBal / 2);
        }
        vm.prank(TIMELOCK);
        ILiveSusdfr(SUSDFR).setPerformanceFee(500);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 0, "live mainnet RT-01a + RT-02: ZERO false Layer-3 slash!");
        assertEq(yn.lossScaleWad(), 1e18);
        (uint256 postActive, uint256 postAboveFloor, uint256 postShortfall,) = yn.previewUserFloor(alice);
        assertEq(preActive, postActive, "live mainnet RT-08: exact view vs state activeShares parity");
        assertEq(preAboveFloor, postAboveFloor, "live mainnet RT-08: exact view vs state aboveFloorYield parity");
        assertEq(preShortfall, postShortfall, "live mainnet RT-08: exact view vs state unpaidShortfall parity");

        // (3b) RT-03a on live mainnet: $5M external deposit + real 10 bps Layer-3 USDfr.burn(SUSDFR, ...) -> CAUGHT!
        vm.prank(OPS_SAFE);
        ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
        deal(USDC, whale, 5_000_000e6);
        vm.startPrank(whale);
        IERC20(USDC).approve(CONTROLLER, 5_000_000e6);
        uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(5_000_000e6);
        ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
        ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
        vm.stopPrank();

        uint256 burnAmt = ILiveUsdfr(USDFR).balanceOf(SUSDFR) / 1_000; // 10 bps real Layer-3 credit burnLoss
        vm.prank(CONTROLLER);
        ILiveUsdfr(USDFR).burn(SUSDFR, burnAmt);

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "live mainnet RT-03a: 10 bps Layer-3 burnLoss CAUGHT after $5M deposit!");
        assertLt(yn.lossScaleWad(), 0.9995e18);
    }

    /// @notice Live mainnet v4.3 Fix-Check #3 proof on pinned block 26,559,720:
    ///         After real Timelock-upgraded `sUSDfr` conservative-NAV queue exits uplift `exitForfeitureIndexRay`
    ///         and impairment cures, a post-cure depositor Bob entering at live NAV is NEVER under-slashed on a
    ///         subsequent real Layer-3 `USDfr.burn(SUSDFR, ...)` default (`CRV-YN42-02`) AND Alice's surplus share
    ///         conversion uses live NAV (`CRV-YN42-01`) with zero carry split-brain!
    function testForkFix_CRV_YN42_liveMainnetPostCarryBurnLossAndSurplusParity() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        uint256 reqId;
        {
            deal(USDC, alice, 500_000e6);
            vm.startPrank(alice);
            IERC20(USDC).approve(address(yn), 500_000e6);
            yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            vm.prank(OPS_SAFE);
            ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
            deal(USDC, whale, 2_000_000e6);
            vm.startPrank(whale);
            IERC20(USDC).approve(CONTROLLER, 2_000_000e6);
            uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(2_000_000e6);
            ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
            uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
            ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
            reqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
            vm.stopPrank();
        }

        // Mock reversible senior impairment & settle Whale's queue exit at conservative NAV -> exitIndex rises!
        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            vm.warp((eligAt > epEnd ? eligAt : uint256(epEnd)) + 1 hours);
            _catchUpAccrual();
            yn.checkpoint();

            address impSource = ILiveSusdfr(SUSDFR).impairmentSource();
            vm.mockCall(
                impSource,
                abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );
            vm.mockCall(
                impSource,
                abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );

            (, uint256 exitIdxBefore) = ILiveSusdfr(SUSDFR).accountingIndices();
            address forkKeeper = makeAddr("forkKeeperV43");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            for (uint256 i = 0; i < 4; ++i) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (, uint256 rem,,,) = ILiveQueue(QUEUE).request(reqId);
                if (rem == 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
            (, uint256 exitIdxAfter) = ILiveSusdfr(SUSDFR).accountingIndices();
            assertGt(
                exitIdxAfter, exitIdxBefore, "live mainnet conservative-NAV queue exit uplifted exitForfeitureIndexRay"
            );
        }

        yn.checkpoint();
        uint256 ratePostExit = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertLt(yn.lastRate(), ratePostExit, "loss anchor stays uninflated while impaired prior to post-cure deposit");

        // Cure impairment -> post-cure Bob deposits $500k legally at live NAV -> rebases loss anchor to live NAV!
        vm.clearMockedCalls();
        {
            address bob = makeAddr("forkBobV43");
            deal(USDC, bob, 500_000e6);
            vm.startPrank(bob);
            IERC20(USDC).approve(address(yn), 500_000e6);
            yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();
        }
        assertEq(
            yn.lastRate(),
            ILiveSusdfr(SUSDFR).currentExchangeRate(),
            "post-cure deposit rebased loss anchor to live NAV"
        );

        // Real 1% Layer-3 credit burnLoss (smaller than exit uplift!) MUST slash lossScaleWad accurately to ~0.99!
        uint256 rateBeforeBurn = ILiveSusdfr(SUSDFR).currentExchangeRate();
        uint256 burnAmt = ILiveUsdfr(USDFR).balanceOf(SUSDFR) / 100;
        vm.prank(CONTROLLER);
        ILiveUsdfr(USDFR).burn(SUSDFR, burnAmt);
        uint256 rateAfterBurn = ILiveSusdfr(SUSDFR).currentExchangeRate();

        yn.checkpoint();
        assertEq(yn.lossEventCount(), 1, "CRV-YN42-02 live fork: 1% burnLoss NOT suppressed by prior exit uplift!");
        assertApproxEqRel(
            yn.lossScaleWad(),
            (1e18 * rateAfterBurn) / rateBeforeBurn,
            1e14,
            "CRV-YN42-02 live fork: exact pool credit lossScaleWad = rateAfterBurn / rateBeforeBurn"
        );
    }

    /// @notice Live mainnet v4.5 Fix-Check #5 proof on pinned Stage-1 block 26,559,720:
    ///         Against live deployed mainnet `AssessedImpairmentSource` (`0x171e...00EB`) wrapping live
    ///         `DefaultManager` (`0xD08F...7263`), executes the REAL `AssessedImpairmentSource.setAssessment(0, ...)`
    ///         as `TIMELOCK` (zero mocks on `AssessedImpairmentSource`!) while `DefaultManager` holds a `$3M`
    ///         unresolved senior default: verifies real `AssessedImpairmentSource.pendingSeniorImpairment() == 0`,
    ///         `YieldNetworkVault.deposit()` REVERTS `YN_SeniorImpairmentActive()`, `checkpoint()` preserves the
    ///         un-inflated loss anchor, and genuine cure deterministically rebases `lastRate` (`CRV-YN43-01`).
    function testForkFix_CRV_YN43_01_liveMainnetAssessedZeroOverrideBlocksDepositAndPreservesLossScale() public {
        _fork();
        _catchUpAccrual();

        // Point sUSDfr directly to live deployed AssessedImpairmentSource (0x171e...00EB) to test the
        // Stage-1 direct-assessment topology with ZERO mocks on AssessedImpairmentSource.
        vm.prank(TIMELOCK);
        ILiveSusdfr(SUSDFR).setImpairmentSource(LIVE_ASSESSED_SOURCE);
        address liveAssessed = ILiveSusdfr(SUSDFR).impairmentSource();
        assertEq(liveAssessed, LIVE_ASSESSED_SOURCE, "sUSDfr pointed to live AssessedImpairmentSource");
        address liveDefaultManager = ILiveAssessed(liveAssessed).baseSource();
        assertEq(liveDefaultManager, LIVE_DEFAULT_MANAGER, "AssessedImpairmentSource wraps live DefaultManager");

        YieldNetworkVault yn = _deployAndAllowYn();
        uint256 reqId;
        {
            deal(USDC, alice, 500_000e6);
            vm.startPrank(alice);
            IERC20(USDC).approve(address(yn), 500_000e6);
            yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            vm.prank(OPS_SAFE);
            ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
            deal(USDC, whale, 2_000_000e6);
            vm.startPrank(whale);
            IERC20(USDC).approve(CONTROLLER, 2_000_000e6);
            uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(2_000_000e6);
            ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
            uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
            ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
            reqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
            vm.stopPrank();
        }

        // Settle Whale's queue exit during active underlying impairment in DefaultManager -> exitForfeitureIndexRay uplifts!
        // Note: ZERO vm.mockCall on liveAssessed; real AssessedImpairmentSource reads liveDefaultManager directly.
        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            vm.warp((eligAt > epEnd ? eligAt : uint256(epEnd)) + 1 hours);
            _catchUpAccrual();
            yn.checkpoint();

            vm.mockCall(
                liveDefaultManager,
                abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );
            vm.mockCall(
                liveDefaultManager,
                abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );
            assertEq(
                IImpairmentSource(liveAssessed).pendingSeniorImpairment(),
                3_000_000e18,
                "real AssessedImpairmentSource reflects DefaultManager $3M senior mark before assessment"
            );

            address forkKeeper = makeAddr("forkKeeperV44");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            for (uint256 i = 0; i < 4; ++i) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (, uint256 rem,,,) = ILiveQueue(QUEUE).request(reqId);
                if (rem == 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
        }

        yn.checkpoint();
        uint256 uninflatedAnchor = yn.lastRate();
        uint256 liveRatePostExit = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertLt(uninflatedAnchor, liveRatePostExit, "carry exists post conservative exit");

        // Execute REAL governance setAssessment(0) on deployed AssessedImpairmentSource!
        vm.prank(TIMELOCK);
        ILiveAssessed(liveAssessed).setAssessment(0, uint64(block.timestamp + 30 days), keccak256("real-recovery-memo"));
        assertEq(
            IImpairmentSource(liveAssessed).pendingSeniorImpairment(),
            0,
            "real AssessedImpairmentSource.pendingSeniorImpairment() is now 0"
        );
        assertEq(
            IImpairmentSource(liveAssessed).performanceFeeImpairment(),
            0,
            "real AssessedImpairmentSource.performanceFeeImpairment() is now 0"
        );
        assertEq(
            IImpairmentSource(liveDefaultManager).pendingSeniorImpairment(),
            3_000_000e18,
            "underlying DefaultManager still holds $3M default"
        );

        yn.checkpoint();
        assertLe(
            yn.lastRate(),
            uninflatedAnchor,
            "CRV-YN43-01 live fork: checkpoint refuses rebase under real setAssessment(0)!"
        );
        assertLt(
            yn.lastRate(),
            ILiveSusdfr(SUSDFR).currentExchangeRate() - 1e15,
            "CRV-YN43-01 live fork: uninflated anchor stays strictly below live NAV while DefaultManager holds default!"
        );

        // Sylva $100 deposit MUST revert YN_SeniorImpairmentActive!
        deal(USDC, sylva, 100e6);
        vm.startPrank(sylva);
        IERC20(USDC).approve(address(yn), 100e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Once underlying DefaultManager genuinely cures -> checkpoint deterministically rebases lastRate BEFORE any deposit!
        vm.clearMockedCalls();
        yn.checkpoint();
        assertEq(
            yn.lastRate(),
            ILiveSusdfr(SUSDFR).currentExchangeRate(),
            "CRV-YN43-01d live fork: genuine cure rebases lastRate deterministically without deposit toggle!"
        );
    }

    /// @notice Live mainnet v4.5 Fix-Check #5 proof on post-Stage-2 pinned block 26,576,475:
    ///         Against the REAL deployed Stage-2 `ConservativeExitImpairmentSource` (`0x4385...e8CC`) wrapping
    ///         live `DefaultManager` (`0xD08F...7263`) and live `AssessedImpairmentSource` (`0x171e...00EB`) with
    ///         ZERO mocks on either wrapper: verifies real `setAssessment(0)` AND Stage-2 junior backstop top-up
    ///         (where Stage-2 top-level getters report `(0, 0)` while `DefaultManager.performanceFeeImpairment() > 0`)
    ///         both keep carry un-rebased and block deposits until underlying `DefaultManager` genuinely clears!
    function testForkFix_V45_liveMainnetStage2ConservativeExitImpairmentSourceAndTopUp() public {
        _forkRawAt(PINNED_STAGE2_MAINNET_BLOCK);
        _upgradeSusdfrOnFork();
        _catchUpAccrual();

        address liveStage2 = ILiveSusdfr(SUSDFR).impairmentSource();
        assertEq(
            liveStage2, LIVE_STAGE2_SOURCE, "post-Stage-2 block 26,576,475 sUSDfr uses ConservativeExitImpairmentSource"
        );
        assertEq(ILiveStage2(liveStage2).base(), LIVE_DEFAULT_MANAGER, "Stage-2 base() is live DefaultManager");
        assertEq(
            ILiveStage2(liveStage2).assessed(),
            LIVE_ASSESSED_SOURCE,
            "Stage-2 assessed() is live AssessedImpairmentSource"
        );

        YieldNetworkVault yn = _deployAndAllowYn();
        uint256 reqId;
        {
            deal(USDC, alice, 500_000e6);
            vm.startPrank(alice);
            IERC20(USDC).approve(address(yn), 500_000e6);
            yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            vm.prank(OPS_SAFE);
            ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
            deal(USDC, whale, 2_000_000e6);
            vm.startPrank(whale);
            IERC20(USDC).approve(CONTROLLER, 2_000_000e6);
            uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(2_000_000e6);
            ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
            uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
            ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
            reqId = ILiveQueue(QUEUE).requestRedeem(whaleShares);
            vm.stopPrank();
        }

        // Phase 1: DefaultManager holds $3M senior & gross impairment -> conservative exit creates carry.
        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            vm.warp((eligAt > epEnd ? eligAt : uint256(epEnd)) + 1 hours);
            _catchUpAccrual();
            yn.checkpoint();

            vm.mockCall(
                LIVE_DEFAULT_MANAGER,
                abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );
            vm.mockCall(
                LIVE_DEFAULT_MANAGER,
                abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
                abi.encode(uint256(3_000_000e18))
            );
            assertEq(IImpairmentSource(liveStage2).pendingSeniorImpairment(), 3_000_000e18);

            address forkKeeper = makeAddr("forkKeeperStage2");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            for (uint256 i = 0; i < 4; ++i) {
                vm.prank(forkKeeper);
                ILiveQueue(QUEUE).closeEpoch(32);
                (, uint256 rem,,,) = ILiveQueue(QUEUE).request(reqId);
                if (rem == 0) break;
                uint64 nextEnd = ILiveQueue(QUEUE).epochEndsAt();
                vm.warp(uint256(nextEnd) + 1 hours);
                _catchUpAccrual();
            }
        }

        yn.checkpoint();
        uint256 uninflatedAnchor = yn.lastRate();
        assertLt(
            uninflatedAnchor,
            ILiveSusdfr(SUSDFR).currentExchangeRate() - 1e15,
            "Stage-2 conservative exit created carry"
        );

        // Phase 2: Execute REAL governance setAssessment(0) on AssessedImpairmentSource, then simulate a junior
        // backstop top-up on DefaultManager (senior = 0, gross perf-fee = $3M) so Stage-2 top-level reports (0, 0)!
        vm.prank(TIMELOCK);
        ILiveAssessed(LIVE_ASSESSED_SOURCE).setAssessment(
            0, uint64(block.timestamp + 30 days), keccak256("stage2-real-recovery-memo")
        );
        vm.mockCall(
            LIVE_DEFAULT_MANAGER,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            LIVE_DEFAULT_MANAGER,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(3_000_000e18))
        );
        assertEq(IImpairmentSource(liveStage2).pendingSeniorImpairment(), 0, "Stage-2 top-level senior is 0");
        assertEq(
            IImpairmentSource(liveStage2).performanceFeeImpairment(),
            0,
            "Stage-2 top-level perf-fee is 0 via real assessment"
        );
        assertEq(
            IImpairmentSource(LIVE_DEFAULT_MANAGER).performanceFeeImpairment(),
            3_000_000e18,
            "DefaultManager still holds $3M gross"
        );

        yn.checkpoint();
        assertLe(
            yn.lastRate(),
            uninflatedAnchor,
            "Stage-2 live fork: BFS walk catches DefaultManager perf-fee mark and refuses rebase"
        );

        deal(USDC, sylva, 100e6);
        vm.startPrank(sylva);
        IERC20(USDC).approve(address(yn), 100e6);
        vm.expectRevert(YieldNetworkVault.YN_SeniorImpairmentActive.selector);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();

        // Phase 3: Genuine cure on DefaultManager -> deterministic rebase & deposits reopen!
        vm.clearMockedCalls();
        yn.checkpoint();
        assertEq(yn.lastRate(), ILiveSusdfr(SUSDFR).currentExchangeRate(), "Stage-2 genuine cure rebases cleanly");
        vm.startPrank(sylva);
        yn.deposit(100e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    /// @notice Inverts ADV-V44-SOL-01 [MEDIUM]:
    ///         On live mainnet block 26,559,720, an ordinary unimpaired `$10` par `RedemptionQueue` settlement
    ///         under a junior-covered past-due loan (`pendingSeniorImpairment() == 0`, `performanceFeeImpairment() > 0`)
    ///         produces `+O(1..150)` RAY double-Ceil rounding dust in `exitForfeitureIndexRay` (`1 wei` gap).
    ///         `simulateGlobalCheckpoint()` heals dust `<= FEE_DRIFT_ROUNDING_BUFFER` whenever `hasUnderlyingSenior == false`,
    ///         so `YieldNetworkVault.deposit()` NEVER falsely reverts `YN_SeniorImpairmentActive()`!
    function testForkFix_ADV_V44_SOL01_parExitUnderJuniorCoveredPerfImpairmentDoesNotDosDeposit() public {
        _fork();
        _catchUpAccrual();

        YieldNetworkVault yn = _deployAndAllowYn();
        uint256 reqId;
        {
            deal(USDC, alice, 500_000e6);
            vm.startPrank(alice);
            IERC20(USDC).approve(address(yn), 500_000e6);
            yn.deposit(500_000e6, 1, block.timestamp + 1 hours);
            vm.stopPrank();

            vm.prank(OPS_SAFE);
            ILiveCompliance(COMPLIANCE).setAllowed(whale, true);
            deal(USDC, whale, 5_000e6);
            vm.startPrank(whale);
            IERC20(USDC).approve(CONTROLLER, 5_000e6);
            uint256 whaleUsdfr = ILiveController(CONTROLLER).mint(5_000e6);
            ILiveUsdfr(USDFR).approve(SUSDFR, whaleUsdfr);
            uint256 whaleShares = ILiveSusdfr(SUSDFR).deposit(whaleUsdfr, whale);
            ILiveSusdfr(SUSDFR).approve(QUEUE, whaleShares);
            reqId = ILiveQueue(QUEUE).requestRedeem(10e24); // ordinary ~$10.50 unimpaired par exit
            vm.stopPrank();
        }

        // Mock junior-covered workout on live DefaultManager: pendingSeniorImpairment == 0, performanceFeeImpairment == $5M!
        // Flows naturally through real live Stage-2 ConservativeExitImpairmentSource and real AssessedImpairmentSource.
        address liveStage2 = ILiveSusdfr(SUSDFR).impairmentSource();
        assertEq(liveStage2, LIVE_STAGE2_SOURCE, "live post-Stage-2 sUSDfr uses ConservativeExitImpairmentSource");
        assertEq(ILiveStage2(liveStage2).base(), LIVE_DEFAULT_MANAGER, "Stage-2 base() is live DefaultManager");

        vm.mockCall(
            LIVE_DEFAULT_MANAGER,
            abi.encodeWithSelector(IImpairmentSource.pendingSeniorImpairment.selector),
            abi.encode(uint256(0))
        );
        vm.mockCall(
            LIVE_DEFAULT_MANAGER,
            abi.encodeWithSelector(IImpairmentSource.performanceFeeImpairment.selector),
            abi.encode(uint256(5_000_000e18))
        );

        // Settle the unimpaired ~$10.50 par exit via live RedemptionQueue.closeEpoch()
        {
            uint256 eligAt = ILiveQueue(QUEUE).eligibleToSettleAt(reqId);
            uint64 epEnd = ILiveQueue(QUEUE).epochEndsAt();
            vm.warp((eligAt > epEnd ? eligAt : uint256(epEnd)) + 1 hours);
            _catchUpAccrual();
            yn.checkpoint();

            (, uint256 exitIdxBefore) = ILiveSusdfr(SUSDFR).accountingIndices();
            address forkKeeper = makeAddr("forkKeeperAdvV44");
            vm.prank(TIMELOCK);
            ILiveQueue(QUEUE).grantRole(keccak256("SETTLEMENT_KEEPER_ROLE"), forkKeeper);
            vm.prank(forkKeeper);
            ILiveQueue(QUEUE).closeEpoch(32);
            (, uint256 exitIdxAfter) = ILiveSusdfr(SUSDFR).accountingIndices();
            assertGt(
                exitIdxAfter,
                exitIdxBefore,
                "confirmed live VaultAccrualLib double-Ceil ticked exitIndex by O(1..150) RAY"
            );
        }

        // Bob MUST be able to deposit $1,000 cleanly without false YN_SeniorImpairmentActive DoS!
        address bob = makeAddr("forkBobAdvV44");
        deal(USDC, bob, 1_000e6);
        vm.startPrank(bob);
        IERC20(USDC).approve(address(yn), 1_000e6);
        uint256 bobShares = yn.deposit(1_000e6, 1, block.timestamp + 1 hours);
        vm.stopPrank();
        assertGt(
            bobShares,
            0,
            "ADV-V44-SOL-01: par exit rounding dust healed cleanly; deposit succeeds under junior-covered I_p > 0!"
        );
        assertEq(yn.lastRate(), ILiveSusdfr(SUSDFR).currentExchangeRate(), "anchor cleanly healed with zero dust gap");
    }

    /// @notice Proves internal adversarial catch (Stage-2 neutral delivery coherence):
    ///         When `ReserveManager` opens an active neutral accrual delivery (`!s.cached && d.active`)
    ///         while unaccrued `sUSDfr` fees are pending (`feeAdjustedShares > totalSupply()`),
    ///         `sUSDfr.accountingIndices()` preserves bit-for-bit `feeDilutionIndexRay` parity with
    ///         pre-delivery and `currentExchangeRate()` (zero mid-delivery upward index jump!).
    function testForkFix_V45_stage2NeutralDeliveryAccountingIndicesCoherence() public {
        _fork();
        _catchUpAccrual();

        // Warp +14 days so pending performance/management fee shares are strictly non-zero.
        vm.warp(block.timestamp + 14 days);
        _catchUpAccrual();

        IContinuousAccrual.PricingState memory snap = ILiveSusdfr(SUSDFR).accrualPricingState();
        uint256 rawSupply = ILiveSusdfr(SUSDFR).totalSupply();
        assertGt(snap.feeAdjustedShares, rawSupply, "pending fee shares exist before delivery");

        (uint256 feeIdxBefore, uint256 exitIdxBefore) = ILiveSusdfr(SUSDFR).accountingIndices();
        uint256 rateBefore = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertLt(feeIdxBefore, 1e27, "feeDilutionIndexRay projects pending fees before delivery");

        // Simulate active Stage-2 neutral delivery (`accrualDelivery().active == true`) on live ReserveManager.
        IContinuousAccrual.Delivery memory activeDelivery;
        activeDelivery.active = true;
        activeDelivery.pricing = snap;
        vm.mockCall(
            RESERVES, abi.encodeWithSelector(IContinuousAccrual.accrualDelivery.selector), abi.encode(activeDelivery)
        );

        (uint256 feeIdxDuring, uint256 exitIdxDuring) = ILiveSusdfr(SUSDFR).accountingIndices();
        uint256 rateDuring = ILiveSusdfr(SUSDFR).currentExchangeRate();
        assertEq(rateDuring, rateBefore, "currentExchangeRate stays coherent during neutral delivery");
        assertEq(feeIdxDuring, feeIdxBefore, "feeDilutionIndexRay stays bit-for-bit coherent during neutral delivery");
        assertEq(exitIdxDuring, exitIdxBefore, "exitForfeitureIndexRay stays unchanged during neutral delivery");
    }
}
