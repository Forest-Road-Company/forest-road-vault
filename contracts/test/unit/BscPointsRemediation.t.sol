// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PointsModule} from "../../src/PointsModule.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";
import {MutableCuratorBalance} from "./PointsModule.t.sol";

/// @notice Governance-bound historical BSC points, exact cumulative-delta credit and explicit custody retirement.
contract BscPointsRemediationTest is TokenLayerFixture {
    PointsModule internal points;
    address internal governance;
    address internal remoteToken;
    bytes32 internal constant DOMAIN = keccak256("forestroad.bsc-share-points.v1");

    function setUp() public override {
        super.setUp();
        governance = makeAddr("points-governance");
        remoteToken = makeAddr("bsc-share-token");
        points = PointsModule(
            address(
                new ERC1967Proxy(
                    address(new PointsModule()),
                    abi.encodeCall(
                        PointsModule.initialize,
                        (admin, governance, address(compliance), address(vault), address(usdfr))
                    )
                )
            )
        );
        vm.startPrank(admin);
        vault.setPointsModule(address(points));
        usdfr.setPointsModule(address(points));
        vm.stopPrank();
        vm.warp(1_790_000_000);
    }

    function _checkpoint(uint256 total) internal view returns (PointsModule.BscPointsCheckpoint memory c) {
        c = PointsModule.BscPointsCheckpoint({
            token: remoteToken,
            blockNumber: 100,
            timestamp: uint64(block.timestamp - 10),
            blockHash: keccak256("finalized BSC block 100"),
            root: keccak256("replaced by test root"),
            evidenceHash: keccak256("complete transfer, rate and reconciliation evidence"),
            cumulativeTotal: total
        });
    }

    function _leaf(PointsModule.BscPointsCheckpoint memory c, address wallet, uint256 cumulative)
        internal
        view
        returns (bytes32)
    {
        return _domainLeaf(c, wallet, cumulative, block.chainid, address(points), 56);
    }

    function _domainLeaf(
        PointsModule.BscPointsCheckpoint memory c,
        address wallet,
        uint256 cumulative,
        uint256 destination,
        address proxy,
        uint256 source
    ) internal pure returns (bytes32) {
        bytes memory prefix = abi.encode(DOMAIN, destination, proxy, source);
        bytes memory suffix = abi.encode(c.token, c.blockNumber, c.blockHash, c.timestamp, wallet, cumulative);
        return keccak256(bytes.concat(keccak256(bytes.concat(prefix, suffix))));
    }

    function _approve(PointsModule.BscPointsCheckpoint memory c) internal {
        vm.prank(governance);
        points.approveBscPointsCheckpoint(c);
    }

    function _single(address wallet, uint256 cumulative) internal returns (PointsModule.BscPointsCheckpoint memory c) {
        c = _checkpoint(cumulative);
        c.root = _leaf(c, wallet, cumulative);
        _approve(c);
    }

    function _pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function _stake(address wallet, uint256 usdcAmount) internal returns (uint256) {
        uint256 assets = _mintUSDfr(wallet, usdcAmount);
        vm.startPrank(wallet);
        usdfr.approve(address(vault), assets);
        uint256 shares = vault.deposit(assets, wallet);
        vm.stopPrank();
        return shares;
    }

    function test_onlyExistingGovernanceCanApproveOrRetire() public {
        PointsModule.BscPointsCheckpoint memory c = _checkpoint(10e18);
        vm.startPrank(admin); // rate admin is not implicitly an additional remote-points attester
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, Roles.UPGRADER_ROLE)
        );
        points.approveBscPointsCheckpoint(c);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, admin, Roles.UPGRADER_ROLE)
        );
        points.retireProtocolCustodyPoints(alice);
        vm.stopPrank();
    }

    function test_publicationDoesNotCreditAnyoneAndViewsExposeEvidence() public {
        PointsModule.BscPointsCheckpoint memory c = _single(alice, 10e18);
        PointsModule.BscPointsCheckpoint memory stored = points.bscPointsCheckpoint();
        assertEq(stored.token, c.token);
        assertEq(stored.blockNumber, c.blockNumber);
        assertEq(stored.timestamp, c.timestamp);
        assertEq(stored.blockHash, c.blockHash);
        assertEq(stored.root, c.root);
        assertEq(stored.evidenceHash, c.evidenceHash);
        assertEq(points.pointsOfWallet(alice), 0, "approval itself allocates no wallet points");
        assertEq(points.bscPointsCredited(alice), 0);
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(approved, 10e18);
        assertEq(credited, 0);
        assertEq(points.BSC_CHAIN_ID(), 56);
    }

    function test_legacyShareTransferAndOldCapitalTopUpKeepExactCappedMaturityAccounting() public {
        assertEq(points.curatorModule(), address(0));
        uint256 first = _stake(alice, 100e6);
        vm.warp(block.timestamp + 730 days);
        uint256 second = _stake(alice, 100e6);
        assertEq(first, second, "equal capital receives equal shares in the unchanged vault");
        uint256 atTopUp = points.pointsOfWallet(alice);
        vm.warp(block.timestamp + 1 days);
        // Equal old/new capital blends the retained 365-day age to 182.5 days, hence 1.5x plus the next day's ramp.
        uint256 age = 365 days / 2;
        uint256 dF = 1 days * 1e18 + (2 * age * 1 days + 1 days * 1 days) * 1e18 / (2 * 365 days);
        uint256 expected = (first + second) * dF / 1e18 * 1e18 / (1 days * 1e24);
        assertEq(
            points.pointsOfWallet(alice) - atTopUp,
            expected,
            "capped weighted maturity follows the independent integral"
        );
        uint256 transferAmount = (first + second) / 4;
        vm.prank(alice);
        vault.transfer(bob, transferAmount);
        (uint256 aliceTracked,) = points.trackedBalances(alice);
        (uint256 bobTracked,) = points.trackedBalances(bob);
        assertEq(aliceTracked, vault.balanceOf(alice));
        assertEq(bobTracked, vault.balanceOf(bob));
        assertEq(bobTracked, transferAmount);
        assertEq(points.pointsOfWallet(bob), 0, "recipient starts a new maturity ramp");
    }

    function test_anyCallerCanCreditOnlyTheNamedWalletAndCannotReplay() public {
        _single(alice, 10e18);
        vm.prank(bob);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        assertEq(points.pointsOfWallet(alice), 10e18);
        assertEq(points.pointsOfWallet(bob), 0);
        assertEq(points.bscPointsCredited(alice), 10e18);
        (uint256 shares, uint256 dollars, uint256 curator) = points.pointsBreakdown(alice);
        assertEq(shares, 10e18);
        assertEq(dollars, 0);
        assertEq(curator, 0);
        vm.expectRevert(PointsModule.Points_NoNewBscPoints.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
    }

    function test_replacingRootCreditsOnlyIncrementAndPreservesEthereumPoints() public {
        _stake(alice, 100e6);
        vm.warp(block.timestamp + 7 days);
        uint256 ethereumPoints = points.pointsOfWallet(alice);
        PointsModule.BscPointsCheckpoint memory c = _single(alice, 10e18);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        assertEq(points.pointsOfWallet(alice), ethereumPoints + 10e18);
        c.blockNumber++;
        c.timestamp++;
        c.blockHash = keccak256("next finalized BSC block");
        c.cumulativeTotal = 15e18;
        c.root = _leaf(c, alice, 15e18);
        _approve(c);
        points.creditBscPoints(alice, 15e18, new bytes32[](0));
        assertEq(points.pointsOfWallet(alice), ethereumPoints + 15e18);
        (, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(credited, 15e18, "not 25");
    }

    function test_merklePairCreditsBothWalletsWithoutCrossWalletReuse() public {
        PointsModule.BscPointsCheckpoint memory c = _checkpoint(100e18);
        bytes32 a = _leaf(c, alice, 70e18);
        bytes32 b = _leaf(c, bob, 30e18);
        c.root = _pair(a, b);
        _approve(c);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = b;
        points.creditBscPoints(alice, 70e18, proof);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(bob, 70e18, proof);
        proof[0] = a;
        points.creditBscPoints(bob, 30e18, proof);
        assertEq(points.pointsOfWallet(alice), 70e18);
        assertEq(points.pointsOfWallet(bob), 30e18);
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(credited, approved);
    }

    function test_aggregateCapRejectsAnInconsistentApprovedTree() public {
        PointsModule.BscPointsCheckpoint memory c = _checkpoint(100e18);
        bytes32 a = _leaf(c, alice, 70e18);
        bytes32 b = _leaf(c, bob, 70e18);
        c.root = _pair(a, b);
        _approve(c);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = b;
        points.creditBscPoints(alice, 70e18, proof);
        proof[0] = a;
        vm.expectRevert(PointsModule.Points_BscTotalExceeded.selector);
        points.creditBscPoints(bob, 70e18, proof);
        assertEq(points.bscPointsCredited(bob), 0);
    }

    function test_missingRootWrongWalletWrongAmountAndZeroWalletRefused() public {
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        _single(alice, 10e18);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(bob, 10e18, new bytes32[](0));
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 11e18, new bytes32[](0));
        vm.expectRevert(PointsModule.Points_ZeroAddress.selector);
        points.creditBscPoints(address(0), 10e18, new bytes32[](0));
    }

    function test_leafCannotBeReusedAcrossProxyOrDestinationChainOrSourceToken() public {
        PointsModule.BscPointsCheckpoint memory c = _checkpoint(10e18);
        c.root = _domainLeaf(c, alice, 10e18, block.chainid, address(0xBAD), 56);
        _approve(c);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        c.blockNumber++;
        c.timestamp++;
        c.root = _domainLeaf(c, alice, 10e18, block.chainid + 1, address(points), 56);
        _approve(c);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        c.blockNumber++;
        c.timestamp++;
        c.root = _domainLeaf(c, alice, 10e18, block.chainid, address(points), 97);
        _approve(c);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
    }

    function test_checkpointRejectsMissingFieldsAndFutureTime() public {
        for (uint256 i; i < 7; ++i) {
            PointsModule.BscPointsCheckpoint memory c = _checkpoint(10e18);
            if (i == 0) c.token = address(0);
            else if (i == 1) c.blockNumber = 0;
            else if (i == 2) c.timestamp = 0;
            else if (i == 3) c.timestamp = uint64(block.timestamp + 1);
            else if (i == 4) c.blockHash = bytes32(0);
            else if (i == 5) c.root = bytes32(0);
            else c.evidenceHash = bytes32(0);
            vm.prank(governance);
            vm.expectRevert(PointsModule.Points_BadBscCheckpoint.selector);
            points.approveBscPointsCheckpoint(c);
        }
    }

    function test_checkpointCannotGoBackwardsChangeTokenOrReduceTotal() public {
        PointsModule.BscPointsCheckpoint memory old = _single(alice, 10e18);
        PointsModule.BscPointsCheckpoint memory c = points.bscPointsCheckpoint(); // independent memory, not a struct alias
        vm.prank(governance);
        vm.expectRevert(PointsModule.Points_BscCheckpointNotNewer.selector);
        points.approveBscPointsCheckpoint(c);
        c.blockNumber++;
        c.timestamp--;
        vm.prank(governance);
        vm.expectRevert(PointsModule.Points_BscCheckpointNotNewer.selector);
        points.approveBscPointsCheckpoint(c);
        c.timestamp = old.timestamp;
        c.token = makeAddr("other-remote-token");
        vm.prank(governance);
        vm.expectRevert(PointsModule.Points_BscTokenChanged.selector);
        points.approveBscPointsCheckpoint(c);
        c.token = old.token;
        c.cumulativeTotal--;
        vm.prank(governance);
        vm.expectRevert(PointsModule.Points_BscTotalExceeded.selector);
        points.approveBscPointsCheckpoint(c);
    }

    function test_staleRootAndLowerCumulativeProofCannotReplay() public {
        PointsModule.BscPointsCheckpoint memory c = _single(alice, 10e18);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        c.blockNumber++;
        c.timestamp++;
        c.root = _leaf(c, alice, 5e18);
        _approve(c);
        vm.expectRevert(PointsModule.Points_BadBscProof.selector);
        points.creditBscPoints(alice, 10e18, new bytes32[](0));
        vm.expectRevert(PointsModule.Points_NoNewBscPoints.selector);
        points.creditBscPoints(alice, 5e18, new bytes32[](0));
        assertEq(points.bscPointsCredited(alice), 10e18);
    }

    function test_retireExemptCustodyClearsHistoryAndCachedBalancesWithoutMovingTokens() public {
        uint256 shares = _stake(alice, 100e6);
        _mintUSDfr(alice, 25e6);
        _stake(bob, 50e6);
        vm.warp(block.timestamp + 10 days);
        points.checkpoint(alice);
        assertGt(points.pointsOfWallet(alice), 0);
        uint256 bobPoints = points.pointsOfWallet(bob);
        uint256 dollarBalance = usdfr.balanceOf(alice);
        (uint256 totalShares, uint256 totalDollars,) = points.totals();
        vm.prank(admin);
        compliance.setProtocolExempt(alice, true);
        vm.prank(governance);
        points.retireProtocolCustodyPoints(alice);
        assertEq(points.pointsOfWallet(alice), 0);
        (uint256 trackedS, uint256 trackedU) = points.trackedBalances(alice);
        assertEq(trackedS, 0);
        assertEq(trackedU, 0);
        (uint256 nextShares, uint256 nextDollars,) = points.totals();
        assertEq(nextShares, totalShares - shares);
        assertEq(nextDollars, totalDollars - dollarBalance);
        assertEq(vault.balanceOf(alice), shares);
        assertEq(usdfr.balanceOf(alice), dollarBalance);
        assertEq(points.pointsOfWallet(bob), bobPoints, "other participants unchanged");
        vm.warp(block.timestamp + 5 days);
        points.checkpoint(alice);
        assertEq(points.pointsOfWallet(alice), 0);
        vm.prank(admin);
        compliance.setProtocolExempt(alice, false);
        points.reconcile(alice);
        assertEq(points.pointsOfWallet(alice), 0, "old custody accrual cannot return on un-exemption");
        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(PointsModule.Points_CustodyNotExempt.selector, alice));
        points.retireProtocolCustodyPoints(alice);
    }

    function test_retirementDoesNotTouchCuratorPositionsAndIsIdempotent() public {
        MutableCuratorBalance source = new MutableCuratorBalance();
        vm.prank(admin);
        points.setCuratorModule(address(source));
        source.setPosted(1, alice, 100e18);
        source.notify(points, alice, 1, 100e18);
        _stake(alice, 100e6);
        vm.warp(block.timestamp + 5 days);
        (,, uint256 curatorPoints) = points.pointsBreakdown(alice);
        vm.prank(admin);
        compliance.setProtocolExempt(alice, true);
        vm.prank(governance);
        points.retireProtocolCustodyPoints(alice);
        assertEq(points.curatorTracked(alice, 1), 100e18);
        assertEq(points.pointsOfWallet(alice), curatorPoints);
        vm.prank(governance);
        points.retireProtocolCustodyPoints(alice);
        assertEq(points.pointsOfWallet(alice), curatorPoints);
        vm.prank(governance);
        vm.expectRevert(PointsModule.Points_ZeroAddress.selector);
        points.retireProtocolCustodyPoints(address(0));
    }

    function testFuzz_cumulativeProofsConservePointsAndNeverDoubleCredit(uint96 rawFirst, uint96 rawIncrease) public {
        uint256 first = bound(rawFirst, 1, 1e30);
        uint256 increase = bound(rawIncrease, 1, 1e30);
        PointsModule.BscPointsCheckpoint memory c = _single(alice, first);
        points.creditBscPoints(alice, first, new bytes32[](0));
        c.blockNumber++;
        c.timestamp++;
        c.cumulativeTotal = first + increase;
        c.root = _leaf(c, alice, c.cumulativeTotal);
        _approve(c);
        points.creditBscPoints(alice, first + increase, new bytes32[](0));
        assertEq(points.pointsOfWallet(alice), first + increase);
        (uint256 approved, uint256 credited) = points.bscPointsCreditTotals();
        assertEq(credited, approved);
        vm.expectRevert(PointsModule.Points_NoNewBscPoints.selector);
        points.creditBscPoints(alice, first + increase, new bytes32[](0));
    }
}
