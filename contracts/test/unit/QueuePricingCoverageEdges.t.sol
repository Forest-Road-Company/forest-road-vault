// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {QueueQuoteAsset, QueueQuoteReserve} from "./QueueWithholdingBound.t.sol";
import {RedemptionQueue} from "../../src/RedemptionQueue.sol";
import {IRedemptionQueue} from "../../src/interfaces/IRedemptionQueue.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @dev Deliberately inconsistent integration counterparty. The real queue must refuse a receipt
///      or price that breaks its boundary contract; this does not model the real vault's arithmetic.
contract QueueFaultQuoteVault is ERC20 {
    QueueQuoteAsset private immutable asset;
    uint8 public mode;

    constructor(QueueQuoteAsset token) ERC20("Boundary shares", "BSH") {
        asset = token;
    }

    function setMode(uint8 value) external {
        mode = value;
    }

    function mint(address receiver, uint256 shares) external {
        _mint(receiver, shares);
    }

    function accrueFees() external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function prepareRedemptionPricing(uint256) external pure returns (uint256) {
        return 0;
    }

    function impairmentSource() external pure returns (address) {
        return address(0);
    }

    function unresolvedPastDueExposure() external pure returns (uint256) {
        return 0;
    }

    function unvestedYield() external pure returns (uint256) {
        return 0;
    }

    function lastFeeAccrual() external view returns (uint256) {
        return block.timestamp;
    }

    function redemptionTotalAssets() external view returns (uint256) {
        return asset.balanceOf(address(this));
    }

    function convertToSharesAtRedemption(uint256 value) external pure returns (uint256) {
        return value;
    }

    function convertToAssets(uint256 shares) external view returns (uint256) {
        return previewRedeem(shares);
    }

    function previewWithdraw(uint256 value) external pure returns (uint256) {
        return value;
    }

    function previewRedeem(uint256 shares) public view returns (uint256) {
        if (mode == 1) return shares * 2;
        if (mode == 3) return shares == 0 ? 0 : 1;
        return shares;
    }

    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 amount) {
        require(msg.sender == owner, "queue owns shares");
        amount = previewRedeem(shares) + (mode == 2 ? 1 : 0);
        _burn(owner, shares);
        require(asset.transfer(receiver, amount), "receipt transfer");
    }
}

contract QueuePricingBoundaryTest is Test {
    QueueQuoteAsset private asset;
    QueueFaultQuoteVault private vault;
    RedemptionQueue private queue;

    function setUp() public {
        asset = new QueueQuoteAsset();
        vault = new QueueFaultQuoteVault(asset);
        QueueQuoteReserve reserve = new QueueQuoteReserve();
        queue = RedemptionQueue(
            address(
                new ERC1967Proxy(
                    address(new RedemptionQueue()),
                    abi.encodeCall(
                        RedemptionQueue.initialize,
                        (address(this), address(this), address(this), address(vault), address(asset), address(reserve))
                    )
                )
            )
        );
        queue.grantRole(Roles.SETTLEMENT_KEEPER_ROLE, address(this));
        queue.setEpochLiquidityBps(10_000);
        queue.setMinRedemptionValue(0);
        vault.approve(address(queue), type(uint256).max);
        asset.mint(address(vault), 10e12);
    }

    function _request(uint256 shares) private {
        vault.mint(address(this), shares);
        queue.requestRedeem(shares);
    }

    function _ready() private {
        vm.warp(queue.eligibleToSettleAt(0) + 1);
    }

    function _assertRollback(uint256 shares) private view {
        assertEq(queue.totalQueuedShares(), shares);
        assertEq(vault.balanceOf(address(queue)), shares);
        assertEq(asset.balanceOf(address(queue)), 0);
        assertEq(asset.balanceOf(address(vault)), 10e12);
        assertEq(queue.settlementBudgetRemaining(), 0);
        (, uint256 remaining, uint256 claimable,,) = queue.request(0);
        assertGt(remaining, 0);
        assertEq(claimable, 0);
    }

    function test_inconsistentShareConversionCannotExceedTheAssetBudget() public {
        _request(2e12);
        vault.setMode(1);
        _ready();
        vm.expectRevert(abi.encodeWithSelector(IRedemptionQueue.Queue_PricingBudgetExceeded.selector, 2e12, 1e12));
        queue.closeEpoch(1);
        _assertRollback(2e12);
    }

    function test_receiptDifferentFromThePreparedQuoteRollsBackTheBurnAndTransfer() public {
        _request(100);
        vault.setMode(2);
        _ready();
        vm.expectRevert(abi.encodeWithSelector(IRedemptionQueue.Queue_PricingQuoteChanged.selector, 100, 101));
        queue.closeEpoch(1);
        _assertRollback(100);
    }

    function test_nonadditiveQuotesCannotAllocateAZeroReceiptToTheLastRequest() public {
        _request(1);
        _request(1);
        vault.setMode(3);
        _ready();
        vm.expectRevert(abi.encodeWithSelector(IRedemptionQueue.Queue_PricingAllocationMismatch.selector, 1, 1));
        queue.closeEpoch(2);
        _assertRollback(2);
        (, uint256 remaining, uint256 claimable,,) = queue.request(1);
        assertEq(remaining, 1);
        assertEq(claimable, 0);
    }

    function test_coolingSecondRequestCannotBeBurnedAlongsideAnEligibleHead() public {
        _request(100);
        _ready();
        _request(200);
        queue.closeEpoch(2);
        (, uint256 firstRemaining, uint256 firstClaimable,,) = queue.request(0);
        (, uint256 secondRemaining, uint256 secondClaimable,,) = queue.request(1);
        assertEq(firstRemaining, 0);
        assertEq(firstClaimable, 100);
        assertEq(secondRemaining, 200);
        assertEq(secondClaimable, 0);
        assertEq(queue.totalQueuedShares(), 200);
        assertEq(vault.balanceOf(address(queue)), 200);
        assertEq(queue.claim(0), 100);
        assertEq(asset.balanceOf(address(this)), 100);
    }
}
