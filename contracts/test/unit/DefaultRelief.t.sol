// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {DefaultManager} from "../../src/DefaultManager.sol";
import {DefaultReliefLib} from "../../src/libraries/DefaultReliefLib.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {ICuratorModule} from "../../src/interfaces/ICuratorModule.sol";
import {ICascadeBackstop} from "../../src/interfaces/ICascadeBackstop.sol";
import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";

contract DefaultReliefHarness {
    DefaultManager.DefaultStorage private state;
    mapping(uint256 => uint256) private faces;
    mapping(uint256 => uint256) private pools;
    mapping(uint256 => uint256) private unposted;
    mapping(uint256 => uint256) private extra;
    uint256 private assets = 10_000_000e18;
    uint256 private coverage;
    uint256 private weight = 5_000;

    constructor() {
        state.reserves = IReserveManager(address(this));
        state.registry = ICollateralRegistry(address(this));
        state.curator = ICuratorModule(address(this));
        state.backstop = ICascadeBackstop(address(this));
        state.accrualReserve = IContinuousAccrual(address(this));
        state.vault = address(this);
    }

    function add(uint256 id, uint256 classId, uint256 face, uint64 started, bool native) external {
        faces[id] = face;
        state.reliefEpisode[id] = DefaultManager.ReliefEpisode(1, started);
        DefaultReliefLib.mark(state, id, classId, 1, native);
    }

    function addFresh(uint256 id, uint256 face) external {
        faces[id] = face;
        DefaultReliefLib.mark(state, id, 1, 2, false);
    }

    function change(uint256 id, uint256 classId, uint256 face) external {
        state.pastDuePrincipal[classId] = state.pastDuePrincipal[classId] - state.pastDueContribution[id] + face;
        state.pastDueContribution[id] = face;
        DefaultReliefLib.sync(state, id);
    }

    function close(uint256 id, uint256 classId) external {
        state.pastDuePrincipal[classId] -= state.pastDueContribution[id];
        state.pastDueContribution[id] = 0;
        DefaultReliefLib.close(id);
    }

    function track(uint256 id) external {
        DefaultReliefLib.trackNative(id);
    }

    function virtualInterest(uint256 id, uint256 classId, uint256 amount) external {
        extra[classId] = extra[classId] - unposted[id] + amount;
        unposted[id] = amount;
    }

    function setPool(uint256 classId, uint256 amount) external {
        pools[classId] = amount;
    }

    function setDeclared(uint256 classId, uint256 amount) external {
        state.declaredDefaultedPrincipal[classId] = amount;
    }

    function setCoverage(uint256 amount) external {
        coverage = amount;
    }

    function setAssets(uint256 amount) external {
        assets = amount;
    }

    function setWeight(uint256 amount) external {
        weight = amount;
    }

    function noReserve() external {
        state.accrualReserve = IContinuousAccrual(address(0));
    }

    function noBackstop() external {
        state.backstop = ICascadeBackstop(address(0));
    }

    function prime() external {
        DefaultReliefLib.prepare(state);
    }

    function pending() external view returns (uint256) {
        return DefaultReliefLib.pending(state);
    }

    function deployedTo(uint256 id) external view returns (uint256) {
        return faces[id];
    }

    function poolBalance(uint256 classId) external view returns (uint256) {
        return pools[classId];
    }

    function accruedPastDue(uint256 classId) external view returns (uint256) {
        return extra[classId];
    }

    function unpostedAccruedLoan(uint256 id) external view returns (uint256) {
        return unposted[id];
    }

    function unpostedAccruedLoans(uint256[] calldata ids) external view returns (uint256[] memory amounts) {
        amounts = new uint256[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            amounts[i] = unposted[ids[i]];
        }
    }

    function pastDueWeightBps() external view returns (uint256) {
        return weight;
    }

    function coverageReserve() external view returns (uint256) {
        return coverage;
    }

    function totalAssets() external view returns (uint256) {
        return assets;
    }
}

contract DefaultReliefTest is Test {
    struct Reference {
        uint256[5] gross;
        uint256[5] relief;
        uint256[5] pools;
        uint256[5] declared;
        uint256 coverage;
        uint256 assets;
    }

    DefaultReliefHarness private book;

    function setUp() public {
        vm.warp(100 days);
        book = new DefaultReliefHarness();
    }

    function test_juniorFundingAndVaultClampPrecedeWeighting() public {
        book.add(1, 1, 400e18, uint64(block.timestamp - 21 days), false);
        book.add(2, 1, 400e18, uint64(block.timestamp), false);
        book.add(3, 2, 200e18, uint64(block.timestamp), false);
        book.setPool(1, 200e18);
        book.setPool(2, 100e18);
        book.setCoverage(100e18);
        assertEq(book.pending(), 428_571_428_571_428_571_429);
        book.setDeclared(1, 100e18);
        book.setAssets(300e18);
        assertEq(book.pending(), 242_857_142_857_142_857_143);
        book.setCoverage(2_000e18);
        assertEq(book.pending(), 0);
    }

    function test_batchReadsReplaceIndividualCallsAndObserveSameTransactionRedistribution() public {
        book.add(1, 1, 100e18, uint64(block.timestamp - 7 days), true);
        book.add(2, 1, 200e18, uint64(block.timestamp), true);
        book.virtualInterest(1, 1, 50e18);
        book.virtualInterest(2, 1, 60e18);
        bytes memory scalar = abi.encodeWithSelector(bytes4(keccak256("unpostedAccruedLoan(uint256)")));
        vm.mockCallRevert(address(book), scalar, hex"deadbeef");
        uint256 before = book.pending(); // succeeds without any scalar external read
        // Same timestamp and same aggregate accrued risk, different per-loan allocation.
        // A cache keyed only by those aggregates would return the stale previous price.
        book.virtualInterest(1, 1, 0);
        book.virtualInterest(2, 1, 110e18);
        assertLt(book.pending(), before, "batch must observe the changed per-loan relief weights");
    }

    function test_malformedBatchLengthFailsClosed() public {
        book.add(1, 1, 100, uint64(block.timestamp), true);
        book.add(2, 1, 200, uint64(block.timestamp), true);
        bytes memory selector = abi.encodeWithSelector(bytes4(keccak256("unpostedAccruedLoans(uint256[])")));
        vm.mockCall(address(book), selector, abi.encode(new uint256[](0)));
        vm.expectRevert(abi.encodeWithSelector(DefaultReliefLib.DefaultRelief_InvalidAccrualBatch.selector, 2, 0));
        book.pending();
    }

    function test_nativeRosterSwapRemovalDuplicateAndUnknownEntries() public {
        book.track(999);
        book.add(1, 1, 100, uint64(block.timestamp), true);
        book.add(2, 1, 200, uint64(block.timestamp), true);
        book.add(3, 1, 300, uint64(block.timestamp), true);
        book.track(1);
        book.virtualInterest(1, 1, 40);
        book.virtualInterest(2, 1, 60);
        book.close(2, 1);
        book.virtualInterest(2, 1, 0);
        assertEq(book.pending(), 220);
        book.close(3, 1);
        book.close(1, 1);
        book.virtualInterest(1, 1, 0);
        book.close(999, 1);
        assertEq(book.pending(), 0);
    }

    function test_nativeCapacityCannotSilentlyDropALoan() public {
        for (uint256 i; i < 100; ++i) {
            book.add(i + 1, 1, 1, uint64(block.timestamp), true);
        }
        vm.expectRevert(DefaultReliefLib.DefaultRelief_NativeCapacity.selector);
        book.add(101, 1, 1, uint64(block.timestamp), true);
    }

    function test_missingNativeReserveBackstopAndMaturedLoansRemainConservative() public {
        book.noReserve();
        book.noBackstop();
        book.addFresh(1, 100);
        assertEq(book.pending(), 50);
        book.setPool(1, 500);
        book.setDeclared(1, 100);
        assertEq(book.pending(), 0);
        book.setPool(1, 0);
        book.setWeight(10_000);
        assertEq(book.pending(), 200);
        vm.warp(block.timestamp + 21 days);
        assertEq(book.pending(), 200);
    }

    function test_inconsistentRecordedRiskFailsLoudly() public {
        book.add(1, 1, 100, uint64(block.timestamp), true);
        book.virtualInterest(1, 2, 1_000);
        vm.expectRevert(abi.encodeWithSelector(DefaultReliefLib.DefaultRelief_ExceedsGross.selector, 1, 550, 100));
        book.pending();
    }

    function test_oldUnindexedContributionAndInterestRemainFullyWeighted() public {
        book.change(999, 1, 100);
        book.virtualInterest(999, 1, 25);
        book.track(999);
        assertEq(book.pending(), 125);
        book.change(999, 1, 70);
        assertEq(book.pending(), 95);
    }

    function testFuzz_oneLoanIncludesFractionalSecondsAndVirtualInterest(uint96 amount, uint32 seconds_, uint64 income)
        public
    {
        uint256 face = bound(amount, 1, 1_000_000e18);
        uint256 age = bound(seconds_, 0, 21 days + 1);
        uint256 virtualFace = uint256(income) % 1_000e18;
        book.add(1, 1, face, uint64(block.timestamp - age), true);
        book.virtualInterest(1, 1, virtualFace);
        uint256 gross = face + virtualFace;
        uint256 discount = age >= 21 days ? 0 : gross * (21 days - age) * 5_000 / (21 days * 10_000);
        assertEq(book.pending(), gross - discount);
        book.prime();
        assertEq(book.pending(), gross - discount);
    }

    /// @dev Reconstruct the five-class price from independent per-loan amounts and timestamps;
    ///      the model never reads the timestamp index, its moments or manager risk getters.
    function testFuzz_fiveClassMarkMatchesIndependentLoanBook(bytes32 seed) public {
        Reference memory model;
        for (uint256 i; i < 20; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 face = 1 + r % 100_000e18;
            uint256 income = (r >> 96) % 1_000e18;
            uint256 age = (r >> 192) % (25 days);
            uint256 classId = 1 + i % 5;
            book.add(i + 1, classId, face, uint64(block.timestamp - age), true);
            book.virtualInterest(i + 1, classId, income);
            model.gross[classId - 1] += face + income;
            if (age < 21 days) model.relief[classId - 1] += (face + income) * (21 days - age);
        }
        for (uint256 i; i < 5; ++i) {
            uint256 r = uint256(keccak256(abi.encode("junior", seed, i)));
            model.pools[i] = r % 300_000e18;
            model.declared[i] = (r >> 128) % 300_000e18;
            book.setPool(i + 1, model.pools[i]);
            book.setDeclared(i + 1, model.declared[i]);
        }
        model.coverage = uint256(seed) % 500_000e18;
        model.assets = (uint256(seed) >> 128) % 1_000_000e18;
        book.setCoverage(model.coverage);
        book.setAssets(model.assets);
        assertEq(book.pending(), _independentMark(model));
        book.prime();
        assertEq(book.pending(), _independentMark(model));
    }

    function _independentMark(Reference memory r) private pure returns (uint256) {
        uint256 past;
        uint256 weighted;
        uint256 declared;
        for (uint256 i; i < 5; ++i) {
            uint256 curatorPast = r.pools[i] < r.gross[i] ? r.pools[i] : r.gross[i];
            uint256 pastResidual = r.gross[i] - curatorPast;
            uint256 discount = r.relief[i] * 5_000 / (21 days * 10_000);
            if (pastResidual != 0) weighted += _ceil((r.gross[i] - discount) * pastResidual, r.gross[i]);
            past += pastResidual;
            uint256 curatorDeclared = r.pools[i] - curatorPast;
            declared += r.declared[i] > curatorDeclared ? r.declared[i] - curatorDeclared : 0;
        }
        uint256 coveredPast = past < r.coverage ? past : r.coverage;
        uint256 coveredDeclared = r.coverage - coveredPast;
        declared = declared > coveredDeclared ? declared - coveredDeclared : 0;
        uint256 remainingPast = past - coveredPast;
        if (remainingPast == 0) return declared;
        weighted = _ceil(weighted * remainingPast, past);
        uint256 available = r.assets > declared ? r.assets - declared : 0;
        uint256 executable = remainingPast < available ? remainingPast : available;
        return declared + _ceil(weighted * executable, remainingPast);
    }

    function _ceil(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        return numerator / denominator + (numerator % denominator == 0 ? 0 : 1);
    }
}
