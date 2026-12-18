// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {ReserveManager} from "../../src/ReserveManager.sol";
import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {IAccrualLifecycle} from "../../src/interfaces/IAccrualLifecycle.sol";
import {AccrualBook} from "../../src/libraries/AccrualBook.sol";
import {AccrualLoans} from "../../src/libraries/AccrualLoans.sol";
import {ReserveAccrualLib} from "../../src/libraries/ReserveAccrualLib.sol";
import {ReserveAccrualCreditLib} from "../../src/libraries/ReserveAccrualCreditLib.sol";
import {ReserveAccrualStorageLib} from "../../src/libraries/ReserveAccrualStorageLib.sol";
import {ReserveAccrualViewsLib} from "../../src/libraries/ReserveAccrualViewsLib.sol";
import {ReserveStorageLib} from "../../src/libraries/ReserveStorageLib.sol";
import {BridgeMixedInterestLib} from "../../src/libraries/BridgeMixedInterestLib.sol";
import {Roles} from "../../src/libraries/Roles.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../helpers/MockERC20.sol";

/// @dev Test-owner-only seeders install native funding and module identities. Production register,
///      checkpoint, posting, amendment and stop wrappers and their linked libraries remain real.
contract ReserveCreditHostHarness is ReserveManager {
    using AccrualLoans for AccrualLoans.State;

    address private immutable OWNER = msg.sender;

    function seed(IContinuousAccrual.Modules calldata m, address asset) external {
        require(msg.sender == OWNER, "fixture owner");
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        s.modules = m;
        s.enabled = true;
        s.loans.initialize(uint64(block.timestamp), 1000);
        s.feeRecipient = address(0xfee);
        ReserveManager.ReserveStorage storage n = _fixtureNative();
        n.usdcToken = IERC20(asset);
        _grantRole(DEFAULT_ADMIN_ROLE, OWNER);
        _grantRole(Roles.GUARDIAN_ROLE, m.registry);
        _grantRole(Roles.CREDIT_ROLE, OWNER);
        _grantRole(Roles.CREDIT_ROLE, m.defaultManager);
    }

    function seedFunded(uint256 id, uint256 principal) external {
        require(msg.sender == OWNER, "fixture owner");
        ReserveManager.ReserveStorage storage n = _fixtureNative();
        n.deployed[id] = principal;
        n.totalDeployedPrincipal += principal;
    }

    function seedMixedEnabled() external {
        require(msg.sender == OWNER, "fixture owner");
        ReserveAccrualStorageLib.state().mixedInterestEnabled = true;
    }

    function mixedDebt(uint256 id)
        external
        view
        returns (
            uint256 unpaidCash,
            uint256 cashBasis,
            uint256 frozenPikBasis,
            uint16 cashRate,
            uint16 pikRate,
            bool mixed
        )
    {
        AccrualLoans.State storage loans = ReserveAccrualStorageLib.state().loans;
        AccrualLoans.Loan storage loan = loans.loans[id];
        (unpaidCash,,) = loans.loanInterestLegs(id, uint64(block.timestamp));
        // The public debt view supplies the current total. These fields prove which curve owns it.
        return (
            unpaidCash, loan.mixedCashBasis, loan.frozenPikBasis, loan.mixedCashRateBps, loan.terms.rateBps, loan.mixed
        );
    }

    function rawFace(uint256 id) external view returns (uint256) {
        return _fixtureNative().deployed[id];
    }

    /// @dev Test-only seeding pointer to the independently pinned native proxy slot. Production
    ///      libraries receive the original host pointer; they have no native storage getter.
    function _fixtureNative() private pure returns (ReserveManager.ReserveStorage storage n) {
        bytes32 slot = 0xc49ad79e2b58679c441432bede06c67f7802343349e70ccf00d8d1ce92bb1b00;
        assembly ("memory-safe") {
            n.slot := slot
        }
    }
}

contract ReserveCreditBridgeFixture {
    address private immutable OWNER = msg.sender;
    ReserveManager public reserve;
    mapping(uint256 => ClaimBridge.Facility) private loans;
    mapping(uint256 => BridgeMixedInterestLib.InterestLegTerms) private mixedTerms;

    function configure(ReserveManager source) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve = source;
    }

    function setLoan(uint256 id, ClaimBridge.Facility calldata f) external {
        require(msg.sender == OWNER, "fixture owner");
        loans[id] = f;
    }

    function setMixedLoan(
        uint256 id,
        ClaimBridge.Facility calldata f,
        BridgeMixedInterestLib.InterestLegTerms calldata legs
    ) external {
        require(msg.sender == OWNER, "fixture owner");
        loans[id] = f;
        mixedTerms[id] = legs;
    }

    function facility(uint256 id) external view returns (ClaimBridge.Facility memory) {
        return loans[id];
    }

    function isMixedInterest(uint256 id) external view returns (bool) {
        return mixedTerms[id].cashRateBps != 0;
    }

    function mixedInterestTerms(uint256 id) external view returns (BridgeMixedInterestLib.InterestLegTerms memory) {
        require(mixedTerms[id].cashRateBps != 0, "not mixed");
        return mixedTerms[id];
    }

    function advanceCash(uint256 id, uint64 due) external {
        require(msg.sender == OWNER, "fixture owner");
        BridgeMixedInterestLib.InterestLegTerms storage legs = mixedTerms[id];
        require(legs.cashRateBps != 0 && due > legs.nextCashPaymentDue && due <= loans[id].maturity, "signed due");
        legs.nextCashPaymentDue = due;
        loans[id].nextPaymentDue = _aggregate(legs.nextCashPaymentDue, legs.nextPikCapitalization, loans[id].maturity);
    }

    function setAccruedPaymentDue(uint256 id, uint64 due) external {
        require(msg.sender == address(reserve), "fixture source");
        BridgeMixedInterestLib.InterestLegTerms storage legs = mixedTerms[id];
        if (legs.cashRateBps != 0) {
            require(due == 0 || (due > legs.nextPikCapitalization && due <= loans[id].maturity), "signed mixed due");
            legs.nextPikCapitalization = due;
            loans[id].nextPaymentDue = _aggregate(legs.nextCashPaymentDue, due, loans[id].maturity);
            return;
        }
        require(loans[id].pik && due > loans[id].nextPaymentDue && due <= loans[id].maturity, "signed due");
        loans[id].nextPaymentDue = due;
    }

    function _aggregate(uint64 cashDue, uint64 pikDue, uint64 maturity) private pure returns (uint64) {
        if (cashDue == 0) return pikDue == 0 ? maturity : pikDue;
        if (pikDue == 0) return cashDue;
        return cashDue < pikDue ? cashDue : pikDue;
    }

    function amend(uint256 id, IAccrualLifecycle.Terms calldata terms) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.amendAccruingLoan(id, terms);
    }

    function amendMixed(uint256 id, IAccrualLifecycle.MixedTerms calldata terms) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.amendMixedAccruingLoan(id, terms);
    }
}

/// @dev The registry has an independent raw ledger and queries the real source's effective addition.
///      A callback verifies accounting neutrality and proves privileged mutation is refused.
contract ReserveCreditRegistryFixture {
    address private immutable OWNER = msg.sender;
    ReserveManager public reserve;
    uint256 public rawTotal;
    uint256 public expectedBacking;
    uint256 public observations;
    mapping(bytes32 => uint256) private raw;

    function configure(ReserveManager source) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve = source;
    }

    function seed(ClaimBridge.Facility calldata f) external {
        require(msg.sender == OWNER, "fixture owner");
        rawTotal += f.principal;
        raw[keccak256(abi.encode(uint8(1), f.classId))] += f.principal;
        raw[keccak256(abi.encode(uint8(2), f.borrowerId))] += f.principal;
        if (f.stateId != 0) raw[keccak256(abi.encode(uint8(3), f.stateId))] += f.principal;
    }

    function expectBacking(uint256 amount) external {
        require(msg.sender == OWNER, "fixture owner");
        expectedBacking = amount;
    }

    function decrease(ClaimBridge.Facility calldata f, uint256 amount) external {
        require(msg.sender == OWNER, "fixture owner");
        rawTotal -= amount;
        raw[keccak256(abi.encode(uint8(1), f.classId))] -= amount;
        raw[keccak256(abi.encode(uint8(2), f.borrowerId))] -= amount;
        if (f.stateId != 0) raw[keccak256(abi.encode(uint8(3), f.stateId))] -= amount;
    }

    function totalBookExposure() public view returns (uint256) {
        return rawTotal + reserve.accrualExposure(0, 0);
    }

    function exposure(uint8 kind, bytes32 key) external view returns (uint256) {
        return raw[keccak256(abi.encode(kind, key))] + reserve.accrualExposure(kind, key);
    }

    function recordAccruedExposure(uint256 classId, bytes32 borrower, bytes32 stateId, uint256 amount) external {
        require(msg.sender == address(reserve), "fixture source");
        rawTotal += amount;
        raw[keccak256(abi.encode(uint8(1), classId))] += amount;
        raw[keccak256(abi.encode(uint8(2), borrower))] += amount;
        if (stateId != 0) raw[keccak256(abi.encode(uint8(3), stateId))] += amount;
        require(totalBookExposure() == reserve.deployedPrincipal(), "posting exposure neutrality");
        if (expectedBacking != 0) require(reserve.totalBackingValue() == expectedBacking, "posting backing neutrality");
        (bool ok, bytes memory reason) = address(reserve).call(abi.encodeCall(ReserveManager.pause, ()));
        require(!ok && bytes4(reason) == ReserveAccrualLib.ReserveAccrual_OperationInProgress.selector, "busy mutation");
        ++observations;
    }
}

contract ReserveCreditRiskFixture {
    address private immutable OWNER = msg.sender;
    ReserveManager public reserve;
    mapping(uint256 => uint256) public posted;

    function configure(ReserveManager source) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve = source;
    }

    function mark(uint256 id, bool value) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.setAccrualPastDue(id, value);
    }

    function stop(uint256 id) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.stopAccruingLoan(id);
    }

    function onAccrualPosted(uint256 id, uint256 amount) external {
        require(msg.sender == address(reserve), "fixture source");
        posted[id] += amount;
    }

    function writeDown(uint256 id, uint256 amount) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.recordPrincipalWritedown(id, amount);
    }

    function retire(uint256 id) external {
        require(msg.sender == OWNER, "fixture owner");
        reserve.retireAccruedLoan(id);
    }
}

/// @dev Each probe call gets fresh EVM memory. A preceding call warms the identical account and
///      storage path, so the measured delta reflects facility-count growth rather than cold reads.
contract ReserveReadGasProbe {
    function snapshotGas(ReserveManager source) external view returns (uint256 used) {
        uint256 before_ = gasleft();
        IContinuousAccrual.Snapshot memory snapshot = source.accrualSnapshot();
        used = before_ - gasleft();
        require(snapshot.enabled, "disabled fixture");
    }

    function interestLegGas(ReserveManager source, uint256 facilityId) external view returns (uint256 used) {
        uint256 before_ = gasleft();
        IAccrualLifecycle.InterestLegs memory legs = source.accruedInterestLegs(facilityId);
        used = before_ - gasleft();
        require(legs.known, "unknown fixture");
    }
}

contract ReserveAccrualCreditTest is Test {
    ReserveCreditHostHarness private reserve;
    ReserveCreditBridgeFixture private bridge;
    ReserveCreditRegistryFixture private registry;
    ReserveCreditRiskFixture private risk;
    address private ASSET;
    uint256 private constant PRINCIPAL = 360_000e18;
    bytes32 private constant BORROWER = keccak256("credit borrower");
    bytes32 private constant STATE = keccak256("credit state");
    uint64 private start;

    function setUp() public {
        vm.warp(1_750_000_000);
        start = uint64(block.timestamp);
        ASSET = address(new MockERC20("USD Coin", "USDC", 6));
        reserve = new ReserveCreditHostHarness();
        bridge = new ReserveCreditBridgeFixture();
        registry = new ReserveCreditRegistryFixture();
        risk = new ReserveCreditRiskFixture();
        bridge.configure(reserve);
        registry.configure(reserve);
        risk.configure(reserve);
        reserve.seed(
            IContinuousAccrual.Modules({
                token: address(this),
                controller: address(this),
                vault: address(this),
                waterfall: address(this),
                bridge: address(bridge),
                registry: address(registry),
                defaultManager: address(risk)
            }),
            ASSET
        );
    }

    function _terms(bool pik) private view returns (ClaimBridge.Facility memory f) {
        f.classId = 1;
        f.borrowerId = BORROWER;
        f.stateId = STATE;
        f.principal = PRINCIPAL;
        f.interestRateBps = 1000;
        f.maturity = start + 360 days;
        f.paymentInterval = 90 days;
        f.nextPaymentDue = start + 90 days;
        f.rateType = ClaimBridge.RateType.Fixed;
        f.dayCountConvention = ClaimBridge.DayCountConvention.Actual360;
        f.state = ClaimBridge.LoanState.Active;
        f.pik = pik;
    }

    function _seed(uint256 id, ClaimBridge.Facility memory f) private {
        bridge.setLoan(id, f);
        registry.seed(f);
        reserve.seedFunded(id, f.principal);
    }

    function _fund(uint256 id, bool pik) private {
        _seed(id, _terms(pik));
        reserve.registerAccruingLoan(id);
    }

    function _assertUnpostedBatch(uint256[] memory ids) private view {
        uint256[] memory amounts = reserve.unpostedAccruedLoans(ids);
        assertEq(amounts.length, ids.length);
        for (uint256 i; i < ids.length; ++i) {
            assertEq(amounts[i], reserve.unpostedAccruedLoan(ids[i]));
        }
    }

    function test_unpostedBatchMatchesScalarAfterPostingAndTimeChanges() public {
        _fund(1, false);
        _fund(2, true);
        uint256[] memory ids = new uint256[](100);
        for (uint256 i; i < ids.length; ++i) {
            ids[i] = i % 4;
        } // unknown, real and duplicate IDs
        vm.warp(start + 5 days);
        _assertUnpostedBatch(ids);
        reserve.postAccruedLoan(1);
        _assertUnpostedBatch(ids);
        vm.warp(start + 10 days);
        _assertUnpostedBatch(ids);
        reserve.postAccruedLoan(2);
        _assertUnpostedBatch(ids);
    }

    function test_unpostedBatchEmptyDisabledAndMaximumBound() public {
        _assertUnpostedBatch(new uint256[](0));
        ReserveManager disabled = new ReserveManager();
        uint256[] memory ids = new uint256[](100);
        uint256[] memory amounts = disabled.unpostedAccruedLoans(ids);
        assertEq(amounts.length, 100);
        for (uint256 i; i < amounts.length; ++i) {
            assertEq(amounts[i], 0);
        }
        ids = new uint256[](101);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualViewsLib.ReserveAccrualViews_TooManyLoans.selector, 101));
        reserve.unpostedAccruedLoans(ids);
    }

    function testFuzz_unpostedBatchIsExactlyTheScalarFrontier(bytes32 seed, uint32 elapsed) public {
        _fund(1, false);
        _fund(2, true);
        elapsed = uint32(bound(elapsed, 1, 20 days));
        vm.warp(start + elapsed);
        uint256[] memory ids = new uint256[](16);
        for (uint256 i; i < ids.length; ++i) {
            ids[i] = uint256(keccak256(abi.encode(seed, i))) % 4;
        }
        _assertUnpostedBatch(ids);
        reserve.postAccruedLoan(1);
        _assertUnpostedBatch(ids);
    }

    function _mixedTerms()
        private
        view
        returns (ClaimBridge.Facility memory f, BridgeMixedInterestLib.InterestLegTerms memory legs)
    {
        f = _terms(true);
        f.interestRateBps = 1200;
        f.paymentInterval = 30 days;
        f.nextPaymentDue = start + 30 days;
        legs = BridgeMixedInterestLib.InterestLegTerms({
            cashRateBps: 400,
            pikRateBps: 800,
            cashPaymentInterval: 30 days,
            nextCashPaymentDue: start + 30 days,
            pikCapitalizationInterval: 90 days,
            nextPikCapitalization: start + 90 days
        });
    }

    function _fundMixed(uint256 id) private {
        (ClaimBridge.Facility memory f, BridgeMixedInterestLib.InterestLegTerms memory legs) = _mixedTerms();
        reserve.seedMixedEnabled();
        bridge.setMixedLoan(id, f, legs);
        registry.seed(f);
        reserve.seedFunded(id, f.principal);
        reserve.registerAccruingLoan(id);
    }

    function _mixedRaw(uint256 id)
        private
        view
        returns (uint256 cash, uint256 cashBasis, uint256 pikBasis, uint16 cashRate, uint16 pikRate)
    {
        bool mixed;
        (cash, cashBasis, pikBasis, cashRate, pikRate, mixed) = reserve.mixedDebt(id);
        assertTrue(mixed);
    }

    function test_mixedStreamsBothLegsAndCapitalizesOnlyPikAtTheSignedBoundary() public {
        _fundMixed(1);
        vm.warp(start + 30 days);
        IContinuousAccrual.Snapshot memory beforeReceipt = reserve.accrualSnapshot();
        assertApproxEqAbs(beforeReceipt.gross, 3600e18, 1e12 - 1);
        assertEq(beforeReceipt.feeUnissued, beforeReceipt.gross / 10);
        assertEq(reserve.accruedDebt(1).interest, 3600e18);
        IAccrualLifecycle.InterestLegs memory disclosed = reserve.accruedInterestLegs(1);
        assertTrue(disclosed.known);
        assertTrue(disclosed.mixed);
        assertEq(disclosed.cash, 1200e18);
        assertEq(disclosed.pik, 2400e18);
        assertEq(disclosed.cash + disclosed.pik, reserve.accruedDebt(1).interest);

        assertEq(_pay(1, 0, 1200e18), PRINCIPAL + 2400e18);
        bridge.advanceCash(1, start + 60 days);
        vm.warp(start + 90 days);
        (uint256 processed, bool fresh) = reserve.checkpointAccrual(32);
        assertGt(processed, 0);
        assertTrue(fresh);

        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.principal, PRINCIPAL + 7200e18, "cash was capitalized or PIK was omitted");
        assertEq(debt.interest, 2400e18, "unpaid cash did not remain separately payable");
        assertApproxEqAbs(reserve.accrualSnapshot().gross, 10_800e18, 1e12 - 1);
        BridgeMixedInterestLib.InterestLegTerms memory legs = bridge.mixedInterestTerms(1);
        assertEq(legs.nextPikCapitalization, start + 180 days);
        assertEq(bridge.facility(1).nextPaymentDue, start + 60 days, "PIK servicing hid earlier cash delinquency");
        (uint256 cash, uint256 cashBasis, uint256 pikBasis, uint16 cashRate, uint16 pikRate) = _mixedRaw(1);
        assertEq(cash, 2400e18);
        assertEq(cashBasis, debt.principal);
        assertEq(pikBasis, debt.principal);
        assertEq(cashRate, 400);
        assertEq(pikRate, 800);
    }

    function test_interestLegViewClassifiesLegacyCashLegacyPikMixedAndUnknownInConstantShapes() public {
        _fund(1, false);
        _fund(2, true);
        _fundMixed(3);
        vm.warp(start + 30 days);

        IAccrualLifecycle.InterestLegs memory cash = reserve.accruedInterestLegs(1);
        IAccrualLifecycle.InterestLegs memory pik = reserve.accruedInterestLegs(2);
        IAccrualLifecycle.InterestLegs memory mixed = reserve.accruedInterestLegs(3);
        IAccrualLifecycle.InterestLegs memory unknown = reserve.accruedInterestLegs(999);
        assertTrue(cash.known && !cash.mixed);
        assertEq(cash.cash, 3000e18);
        assertEq(cash.pik, 0);
        assertTrue(pik.known && !pik.mixed);
        assertEq(pik.cash, 0);
        assertEq(pik.pik, 3000e18);
        assertTrue(mixed.known && mixed.mixed);
        assertEq(mixed.cash, 1200e18);
        assertEq(mixed.pik, 2400e18);
        assertFalse(unknown.known);
        assertEq(unknown.cash + unknown.pik, 0);
        assertEq(cash.accruedThrough, pik.accruedThrough);
        assertEq(pik.accruedThrough, mixed.accruedThrough);
    }

    function test_snapshotAndInterestLegReadGasRemainConstantThroughOneHundredFacilities() public {
        ReserveReadGasProbe probe = new ReserveReadGasProbe();
        probe.snapshotGas(reserve);
        uint256 snapshot0 = probe.snapshotGas(reserve);

        for (uint256 id = 1; id <= 50; ++id) {
            _fundMixed(id);
        }
        probe.snapshotGas(reserve);
        probe.interestLegGas(reserve, 1);
        uint256 snapshot50 = probe.snapshotGas(reserve);
        uint256 legs50 = probe.interestLegGas(reserve, 1);

        for (uint256 id = 51; id <= 100; ++id) {
            _fundMixed(id);
        }
        probe.snapshotGas(reserve);
        probe.interestLegGas(reserve, 1);
        uint256 snapshot100 = probe.snapshotGas(reserve);
        uint256 legs100 = probe.interestLegGas(reserve, 1);

        emit log_named_uint("accrualSnapshot gas at 0 facilities", snapshot0);
        emit log_named_uint("accrualSnapshot gas at 50 facilities", snapshot50);
        emit log_named_uint("accrualSnapshot gas at 100 facilities", snapshot100);
        emit log_named_uint("interest-leg gas at 50 facilities", legs50);
        emit log_named_uint("interest-leg gas at 100 facilities", legs100);
        assertLe(_distance(snapshot0, snapshot50), 5000, "snapshot read grew with facility count");
        assertLe(_distance(snapshot50, snapshot100), 5000, "snapshot read grew from 50 to 100 facilities");
        assertLe(_distance(legs50, legs100), 5000, "interest-leg read grew with facility count");
    }

    function test_mixedPrincipalReceiptRebasesCashButKeepsCurrentPikBasisFrozen() public {
        _fundMixed(1);
        vm.warp(start + 30 days);
        assertEq(_pay(1, 60_000e18, 1200e18), 302_400e18);
        bridge.advanceCash(1, start + 60 days);
        vm.warp(start + 60 days);
        reserve.postAccruedLoan(1);

        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.principal, 300_000e18);
        assertEq(debt.interest, 5800e18, "cash and PIK bases were not separated prospectively");
        assertApproxEqAbs(reserve.accrualSnapshot().gross, 7000e18, 1e12 - 1);
        (uint256 cash, uint256 cashBasis, uint256 pikBasis,,) = _mixedRaw(1);
        assertEq(cash, 1000e18);
        assertEq(cashBasis, 300_000e18);
        assertEq(pikBasis, PRINCIPAL);
    }

    function test_mixedFullPayoffRequiresCashAndPikOnTheirDesignatedLegs() public {
        _fundMixed(1);
        vm.warp(start + 45 days);
        vm.expectRevert(AccrualLoans.AccrualLoans_PaymentAboveDebt.selector);
        reserve.repayAccruingLoan(1, address(this), 0, 5400e18);
        assertEq(reserve.accruedDebt(1).interest, 5400e18, "failed receipt changed debt");

        assertEq(_pay(1, PRINCIPAL + 3600e18, 1800e18), 0);
        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.principal, 0);
        assertEq(debt.interest, 0);
        assertFalse(debt.active);
        assertEq(registry.totalBookExposure(), 0);
        assertEq(reserve.accrualSnapshot().gross, 5400e18);
        assertEq(reserve.accrualSnapshot().feeUnissued, 540e18);
    }

    function test_mixedWriteDownConsumesUncapitalizedPikBeforeCash() public {
        _fundMixed(1);
        vm.warp(start + 45 days);
        risk.stop(1);
        risk.writeDown(1, PRINCIPAL + 4000e18);
        registry.decrease(bridge.facility(1), PRINCIPAL + 4000e18);

        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.principal, 0);
        assertEq(debt.interest, 1400e18);
        (uint256 cash,,,,) = _mixedRaw(1);
        assertEq(cash, 1400e18, "write-down left PIK disguised as cash");
        assertEq(reserve.rawFace(1), 1400e18);
    }

    function test_mixedAmendmentClosesBothOldCurvesAndAppliesBothNewRatesProspectively() public {
        _fundMixed(1);
        vm.warp(start + 30 days);
        bridge.amendMixed(
            1,
            IAccrualLifecycle.MixedTerms({
                cashRateBps: 600,
                pikRateBps: 1800,
                yearSeconds: uint32(360 days),
                nextPikCapitalization: start + 120 days,
                pikCapitalizationInterval: 90 days,
                maturity: start + 360 days
            })
        );
        assertEq(reserve.rawFace(1), PRINCIPAL + 3600e18);
        vm.warp(start + 60 days);
        assertApproxEqAbs(reserve.accrualSnapshot().gross, 10_800e18, 1e12 - 1);
        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.interest, 10_800e18);
        (, uint256 cashBasis, uint256 pikBasis, uint16 cashRate, uint16 pikRate) = _mixedRaw(1);
        assertEq(cashBasis, PRINCIPAL);
        assertEq(pikBasis, PRINCIPAL);
        assertEq(cashRate, 600);
        assertEq(pikRate, 1800);
    }

    function test_mixedAmendmentAfterPrincipalReductionReservesTheFrozenPikBasis() public {
        _fundMixed(1);
        vm.warp(start + 30 days);
        assertEq(_pay(1, 300_000e18, 0), 63_600e18);

        bridge.amendMixed(
            1,
            IAccrualLifecycle.MixedTerms({
                cashRateBps: 1000,
                pikRateBps: 9000,
                yearSeconds: uint32(360 days),
                nextPikCapitalization: start + 120 days,
                pikCapitalizationInterval: 90 days,
                maturity: start + 360 days
            })
        );

        // The current face is only 63,600, but the current PIK period remains contractually
        // frozen on 360,000. The replacement reservation must cover that larger basis.
        uint256 newCash = 60_000e18 * 1000 * 90 days / (10_000 * 360 days);
        uint256 newPik = PRINCIPAL * 9000 * 90 days / (10_000 * 360 days);
        uint256 expectedFace = 63_600e18 + newCash + newPik;
        assertGe(reserve.accruedDebt(1).balanceCeiling, expectedFace);

        vm.warp(start + 120 days);
        (, bool fresh) = reserve.checkpointAccrual(32);
        assertTrue(fresh);
        IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(1);
        assertEq(debt.principal, 60_000e18 + 2400e18 + newPik);
        assertEq(debt.interest, 1200e18 + newCash);
    }

    function test_cashStreamsIntoBackingExposureAndBothFeeClaimsBeforeReceipt() public {
        _fund(1, false);
        vm.warp(start + 45 days);
        IContinuousAccrual.Snapshot memory s = reserve.accrualSnapshot();
        assertEq(s.gross, _cashStream(1000, 360 days, 45 days));
        assertEq(s.feeUnissued, s.gross / 10);
        assertEq(s.seniorUnissued, s.gross - s.feeUnissued);
        assertEq(s.unposted, s.gross);
        assertEq(s.unissued, s.gross);
        assertEq(reserve.totalBackingValue(), PRINCIPAL + s.gross);
        assertEq(registry.totalBookExposure(), PRINCIPAL + s.gross);
        assertEq(registry.exposure(1, bytes32(uint256(1))), PRINCIPAL + s.gross);
        assertEq(registry.exposure(2, BORROWER), PRINCIPAL + s.gross);
        assertEq(registry.exposure(3, STATE), PRINCIPAL + s.gross);
        assertEq(reserve.accrualExposure(3, 0), 0);
    }

    function test_postingPreservesEconomicLevelsAndClosesPrivilegedCallback() public {
        _fund(1, false);
        vm.warp(start + 30 days);
        IContinuousAccrual.Snapshot memory before_ = reserve.accrualSnapshot();
        uint256 backing = reserve.totalBackingValue();
        registry.expectBacking(backing);
        assertEq(reserve.postAccruedLoan(1), before_.gross);
        assertEq(reserve.rawFace(1), backing);
        assertEq(reserve.totalBackingValue(), backing);
        assertEq(registry.totalBookExposure(), backing);
        assertEq(reserve.accrualSnapshot().unposted, 0);
        assertEq(reserve.accrualSnapshot().unissued, before_.unissued);
        assertEq(registry.observations(), 1);
        assertEq(reserve.postAccruedLoan(1), 0);
        assertEq(registry.observations(), 1);
    }

    function test_unpostedBackingRemainsWhenAllPostedPrincipalIsImpaired() public {
        _fund(1, false);
        reserve.recognizePrincipalImpairment(1, PRINCIPAL, keccak256("native full mark"));
        vm.warp(start + 30 days);
        uint256 gross = reserve.accrualSnapshot().gross;
        assertGt(gross, 1000e18);
        assertEq(reserve.totalBackingValue(), gross);
    }

    function test_pikQuarterCompoundsOnlyAtSignedBoundaryAndCashDoesNotAdvanceDue() public {
        _fund(1, true);
        _fund(2, false);
        vm.warp(start + 90 days);
        assertFalse(reserve.accrualSnapshot().fresh);
        vm.expectRevert(
            abi.encodeWithSelector(AccrualBook.AccrualBook_BoundaryPending.selector, start + 90 days, start + 90 days)
        );
        reserve.postAccruedLoan(1);
        (uint256 processed, bool fresh) = reserve.checkpointAccrual(32);
        assertGt(processed, 0);
        assertTrue(fresh);
        IAccrualLifecycle.Debt memory pik = reserve.accruedDebt(1);
        IAccrualLifecycle.Debt memory cash = reserve.accruedDebt(2);
        assertEq(pik.principal, PRINCIPAL + 9000e18);
        assertEq(pik.interest, 0);
        assertEq(cash.principal, PRINCIPAL);
        assertEq(cash.interest, 9000e18);
        assertEq(bridge.facility(1).nextPaymentDue, start + 180 days);
        assertEq(bridge.facility(2).nextPaymentDue, start + 90 days);
        assertEq(reserve.rawFace(1), PRINCIPAL);
        assertEq(reserve.accrualSnapshot().gross, 9000e18 + _cashStream(1000, 360 days, 90 days));
    }

    function test_defaultClosesCompleteFaceAndStopsFutureInterest() public {
        _fund(1, false);
        vm.warp(start + 45 days);
        risk.stop(1);
        IAccrualLifecycle.Debt memory d = reserve.accruedDebt(1);
        assertFalse(d.active);
        assertEq(d.principal, PRINCIPAL);
        assertEq(d.interest, 4500e18);
        assertEq(reserve.rawFace(1), PRINCIPAL + 4500e18);
        assertEq(reserve.accrualReservedExposure(), 0);
        vm.warp(start + 180 days);
        assertEq(reserve.accrualSnapshot().gross, 4500e18);
        assertEq(reserve.totalBackingValue(), PRINCIPAL + 4500e18);
    }

    function test_maturityReleasesUnusedFutureCapacityWithoutPostingOrIssuingIncome() public {
        _fund(1, true);
        uint256 fullFace = PRINCIPAL;
        for (uint256 i; i < 4; ++i) {
            fullFace += fullFace * 1000 * 90 days / (10_000 * 360 days);
        }
        assertEq(reserve.accrualReservedExposure(), fullFace - PRINCIPAL);
        vm.warp(start + 360 days);
        (uint256 processed, bool fresh) = reserve.checkpointAccrual(32);
        // Four signed coupons plus the scheduler's one-second endpoint split when
        // the conservative reservation equals this exactly representable final face.
        assertEq(processed, 5);
        assertTrue(fresh);
        IAccrualLifecycle.Debt memory d = reserve.accruedDebt(1);
        assertFalse(d.active);
        assertGt(d.principal, PRINCIPAL);
        assertEq(reserve.accrualReservedExposure(), 0, "matured debt cannot reserve unearnable growth");
        assertEq(reserve.rawFace(1), PRINCIPAL, "retiring capacity is not posting");
        assertEq(reserve.accrualSnapshot().unissued, reserve.accrualSnapshot().gross);
        assertEq(reserve.deployedTo(1), d.principal + d.interest);
    }

    function test_partialReceiptAfterMixedMaturityCannotRecreateUnearnableReservedExposure() public {
        _fundMixed(1);
        vm.warp(start + 360 days);
        bool fresh;
        uint256 batches;
        while (!fresh) {
            (, fresh) = reserve.checkpointAccrual(32);
            assertLt(++batches, 4, "mixed maturity did not converge");
        }
        assertFalse(reserve.accruedDebt(1).active);
        assertEq(reserve.accrualReservedExposure(), 0, "maturity retained future capacity");

        _pay(1, 1e18, 0);
        assertEq(
            reserve.accrualReservedExposure(),
            0,
            "a post-maturity receipt recreated capacity for interest that cannot be earned"
        );
    }

    function test_pastDueGrowthMovesIntoRiskCarrierOnceOnPosting() public {
        _fund(1, false);
        vm.warp(start + 5 days);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_UnpostedRisk.selector, 1));
        risk.mark(1, true);
        reserve.postAccruedLoan(1);
        risk.mark(1, true);
        assertEq(reserve.accruedPastDue(1), 0);
        vm.warp(start + 10 days);
        uint256 growing = reserve.unpostedAccruedLoan(1);
        assertGt(growing, 0);
        assertEq(reserve.accruedPastDue(1), growing);
        reserve.postAccruedLoan(1);
        assertEq(risk.posted(1), growing);
        assertEq(reserve.accruedPastDue(1), 0);
        risk.mark(1, false);
        vm.warp(start + 20 days);
        assertEq(reserve.accruedPastDue(1), 0);
    }

    /// @dev The adapter supports zero-income epochs even though the current production bridge
    ///      refuses a zero-rate amendment. This fixture isolates dormant-cursor accounting.
    function test_dormantCouponCapitalizesBeforeAmendedCapacityIsReserved() public {
        _fund(1, true);
        vm.warp(start + 45 days);
        bridge.amend(1, IAccrualLifecycle.Terms(0, uint32(360 days), start + 90 days, 90 days, start + 360 days));
        vm.warp(start + 91 days);
        bridge.amend(1, IAccrualLifecycle.Terms(6000, uint32(360 days), start + 180 days, 90 days, start + 360 days));
        uint256 scale = 1e12;
        uint256 expected = PRINCIPAL + PRINCIPAL * 1000 * 45 days / (10_000 * 360 days) / scale * scale;
        expected += expected * 6000 * 89 days / (10_000 * 360 days) / scale * scale;
        for (uint256 i; i < 2; ++i) {
            expected += expected * 6000 * 90 days / (10_000 * 360 days) / scale * scale;
        }
        assertGe(reserve.accruedDebt(1).balanceCeiling, expected);
        vm.warp(start + 360 days);
        (, bool fresh) = reserve.checkpointAccrual(32);
        assertTrue(fresh);
        reserve.postAccruedLoan(1);
        assertEq(reserve.rawFace(1), expected);
    }

    function test_signedAmendmentPreservesOldIncomeAndAppliesNewRateProspectively() public {
        _fund(1, false);
        vm.warp(start + 30 days);
        bridge.amend(1, IAccrualLifecycle.Terms(2000, uint32(360 days), start + 120 days, 90 days, start + 360 days));
        assertEq(reserve.accrualSnapshot().gross, 3000e18);
        assertEq(reserve.rawFace(1), PRINCIPAL + 3000e18);
        vm.warp(start + 60 days);
        assertEq(reserve.accrualSnapshot().gross, 3000e18 + _cashStream(2000, 330 days, 30 days));
        assertEq(reserve.accruedDebt(1).principal, PRINCIPAL);
    }

    function test_permissionlessCatchupCommitsBoundedProgressFor100Loans() public {
        for (uint256 id = 1; id <= 100; ++id) {
            _fund(id, true);
        }
        vm.warp(start + 90 days);
        (uint256 n, bool fresh) = reserve.checkpointAccrual(32);
        assertEq(n, 32);
        assertFalse(fresh);
        (n, fresh) = reserve.checkpointAccrual(32);
        assertEq(n, 32);
        assertFalse(fresh);
        (n, fresh) = reserve.checkpointAccrual(32);
        assertEq(n, 32);
        assertFalse(fresh);
        (n, fresh) = reserve.checkpointAccrual(32);
        assertEq(n, 4);
        assertTrue(fresh);
        assertEq(reserve.accrualSnapshot().gross, 900_000e18);
    }

    function test_permissionlessCatchupProcesses100MixedFacilitiesInFourBoundedBatches() public {
        for (uint256 id = 1; id <= 100; ++id) {
            _fundMixed(id);
        }
        vm.warp(start + 90 days);

        uint256 processed;
        uint256 batches;
        bool fresh;
        while (!fresh) {
            (uint256 count, bool complete) = reserve.checkpointAccrual(32);
            assertLe(count, 32, "mixed keeper batch exceeded its hard limit");
            processed += count;
            fresh = complete;
            ++batches;
        }
        assertEq(processed, 100, "mixed keeper skipped or repeated a facility boundary");
        assertEq(batches, 4, "100 mixed boundaries did not partition 32/32/32/4");
        for (uint256 id = 1; id <= 100; ++id) {
            IAccrualLifecycle.Debt memory debt = reserve.accruedDebt(id);
            assertEq(debt.principal, PRINCIPAL + 7200e18, "mixed batch capitalized the wrong PIK leg");
            assertEq(debt.interest, 3600e18, "mixed batch failed to retain the cash leg");
        }
        assertTrue(reserve.accrualSnapshot().fresh, "mixed keeper reported fresh before all 100 boundaries");
    }

    function test_unsupportedFundedTermsFailBeforeRegistration() public {
        ClaimBridge.Facility memory f = _terms(false);
        f.rateType = ClaimBridge.RateType.Variable;
        _seed(1, f);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_UnsupportedTerms.selector, 1));
        reserve.registerAccruingLoan(1);
        assertFalse(reserve.accruedDebt(1).known);
        // PIK with Actual/365 remains unsupported.
        f = _terms(true);
        f.dayCountConvention = ClaimBridge.DayCountConvention.Actual365;
        bridge.setLoan(1, f);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_UnsupportedTerms.selector, 1));
        reserve.registerAccruingLoan(1);
        assertFalse(reserve.accruedDebt(1).known);
    }

    function test_fundedRegistrationAndLifecycleAuthoritiesCannotBeSubstituted() public {
        _seed(1, _terms(false));
        address stranger = makeAddr("unbound event sender");
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_WrongCaller.selector, address(this), stranger)
        );
        reserve.registerAccruingLoan(1);
        reserve.registerAccruingLoan(1);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_AlreadyKnown.selector, 1));
        reserve.registerAccruingLoan(1);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReserveAccrualCreditLib.AccrualCredit_WrongCaller.selector, address(risk), address(this)
            )
        );
        reserve.stopAccruingLoan(1);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_Unknown.selector, 2));
        reserve.postAccruedLoan(2);
    }

    function test_cashSupportsActual365WithoutPikBalanceCap() public {
        ClaimBridge.Facility memory f = _terms(false);
        f.dayCountConvention = ClaimBridge.DayCountConvention.Actual365;
        f.interestRateBps = 10_000;
        f.maturity = start + 4 * 365 days;
        _seed(1, f);
        reserve.registerAccruingLoan(1);
        assertEq(reserve.accruedDebt(1).balanceCeiling, PRINCIPAL * 5);
        vm.warp(f.maturity);
        (, bool fresh) = reserve.checkpointAccrual(32);
        assertTrue(fresh);
        assertEq(reserve.accrualSnapshot().gross, PRINCIPAL * 4);
        assertEq(reserve.accruedDebt(1).principal, PRINCIPAL);
        assertFalse(reserve.accruedDebt(1).active);
        vm.warp(f.maturity + 365 days);
        assertEq(reserve.accrualSnapshot().gross, PRINCIPAL * 4);
    }

    function testFuzz_postingOrderDoesNotChangeBackingOrFees(uint32 elapsed) public {
        elapsed = uint32(bound(elapsed, 1, 89 days));
        _fund(1, true);
        _fund(2, false);
        vm.warp(start + elapsed);
        IContinuousAccrual.Snapshot memory before_ = reserve.accrualSnapshot();
        uint256 backing = reserve.totalBackingValue();
        reserve.postAccruedLoan(2);
        reserve.postAccruedLoan(1);
        IContinuousAccrual.Snapshot memory after_ = reserve.accrualSnapshot();
        assertEq(after_.gross, before_.gross);
        assertEq(after_.feeUnissued, before_.feeUnissued);
        assertEq(after_.seniorUnissued, before_.seniorUnissued);
        assertEq(after_.unposted, 0);
        assertEq(reserve.totalBackingValue(), backing);
        assertEq(registry.totalBookExposure(), backing);
        assertEq(reserve.deployedTo(1) + reserve.deployedTo(2), backing);
    }

    /// @dev Independent signed-terms model for these exactly grid-aligned cash ceilings. The
    ///      final grid increment belongs to the maturity second; the preceding segment therefore
    ///      ends at H-1. Between boundaries the published stream uses an integer per-second rate.
    ///      No production planner, accumulator, storage term or quoted output supplies this value.
    function _cashStream(uint256 rateBps, uint256 horizon, uint256 elapsed) private pure returns (uint256) {
        uint256 endpoint = horizon - 1;
        uint256 nativeCoupon = PRINCIPAL * rateBps * endpoint / (10_000 * 360 days * 1e12);
        return (nativeCoupon * 1e12 / endpoint) * elapsed;
    }

    function _pay(uint256 id, uint256 principal, uint256 interest) private returns (uint256 outstanding) {
        uint256 total = principal + interest;
        assertEq(total % 1e12, 0, "receipt must lie on USDC grid");
        MockERC20(ASSET).mint(address(this), total / 1e12);
        MockERC20(ASSET).approve(address(reserve), total / 1e12);
        outstanding = reserve.repayAccruingLoan(id, address(this), principal, interest);
        registry.decrease(bridge.facility(id), total);
    }

    function test_cashReceiptMovesClaimToMeasuredCashWithoutSecondRecognitionOrFee() public {
        _fund(1, false);
        vm.warp(start + 30 days);
        assertEq(_pay(1, 0, 3000e18), PRINCIPAL);
        IContinuousAccrual.Snapshot memory afterCoupon = reserve.accrualSnapshot();
        assertEq(afterCoupon.gross, 3000e18);
        assertEq(afterCoupon.feeUnissued, 300e18);
        assertEq(afterCoupon.seniorUnissued, 2700e18);
        assertEq(reserve.idleUSDC(), 3000e6);
        assertEq(MockERC20(ASSET).balanceOf(address(reserve)), 3000e6);
        assertEq(reserve.accruedDebt(1).principal, PRINCIPAL);
        assertEq(reserve.accruedDebt(1).interest, 0);
        assertEq(_pay(1, 50_000e18, 0), PRINCIPAL - 50_000e18);
        assertEq(reserve.accrualSnapshot().gross, afterCoupon.gross);
        assertEq(reserve.accrualSnapshot().feeUnissued, afterCoupon.feeUnissued);
        assertEq(reserve.totalBackingValue(), PRINCIPAL + 3000e18);
        assertEq(registry.totalBookExposure(), PRINCIPAL - 50_000e18);
    }

    function test_fullPikPayoffIncludesCurrentUncapitalizedInterestAndCanRetire() public {
        _fund(1, true);
        vm.warp(start + 45 days);
        uint256 face = PRINCIPAL + 4500e18;
        assertEq(_pay(1, face, 0), 0);
        assertEq(reserve.accruedDebt(1).principal, 0);
        assertEq(reserve.accruedDebt(1).interest, 0);
        assertFalse(reserve.accruedDebt(1).active);
        assertEq(reserve.totalBackingValue(), face);
        assertEq(reserve.accrualSnapshot().gross, 4500e18);
        assertEq(reserve.accrualSnapshot().feeUnissued, 450e18);
        assertEq(reserve.accrualReservedExposure(), 0);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_ReceiptMismatch.selector, 1));
        reserve.retireAccruedLoan(1);
        ClaimBridge.Facility memory f = bridge.facility(1);
        f.state = ClaimBridge.LoanState.Repaid;
        bridge.setLoan(1, f);
        reserve.retireAccruedLoan(1);
        assertTrue(reserve.accruedDebt(1).known);
        vm.warp(start + 180 days);
        assertEq(reserve.accrualSnapshot().gross, 4500e18);
    }

    function test_cashPrincipalPayoffCannotEraseOutstandingInterest() public {
        _fund(1, false);
        vm.warp(start + 30 days);
        assertEq(_pay(1, PRINCIPAL, 0), 3000e18);
        assertEq(reserve.accruedDebt(1).principal, 0);
        assertEq(reserve.accruedDebt(1).interest, 3000e18);
        assertEq(_pay(1, 0, 3000e18), 0);
        assertEq(reserve.accrualSnapshot().gross, 3000e18);
        assertEq(reserve.totalBackingValue(), PRINCIPAL + 3000e18);
    }

    function test_receiptWithoutApprovalRollsBackAlignmentPostingAndDebt() public {
        _fund(1, false);
        vm.warp(start + 30 days);
        uint256 gross = reserve.accrualSnapshot().gross;
        MockERC20(ASSET).mint(address(this), 3000e6);
        vm.expectRevert(
            abi.encodeWithSignature("ERC20InsufficientAllowance(address,uint256,uint256)", address(reserve), 0, 3000e6)
        );
        reserve.repayAccruingLoan(1, address(this), 0, 3000e18);
        assertEq(reserve.accrualSnapshot().gross, gross);
        assertEq(reserve.rawFace(1), PRINCIPAL);
        assertEq(registry.rawTotal(), PRINCIPAL);
        assertEq(reserve.accruedDebt(1).interest, 3000e18);
        assertEq(MockERC20(ASSET).balanceOf(address(reserve)), 0);
        reserve.requireAccrualFresh();
    }

    function test_onlyStoppedPostedDebtCanBeWrittenDownAndCashInterestRecoveryRemains() public {
        _fund(1, false);
        vm.expectRevert(abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_InvalidWriteDown.selector, 1));
        risk.writeDown(1, 1e18);
        vm.warp(start + 30 days);
        risk.stop(1);
        risk.writeDown(1, 100_000e18);
        registry.decrease(bridge.facility(1), 100_000e18);
        assertEq(reserve.accruedDebt(1).principal, PRINCIPAL - 100_000e18);
        assertEq(reserve.accruedDebt(1).interest, 3000e18);
        assertEq(_pay(1, 0, 3000e18), PRINCIPAL - 100_000e18);
        assertEq(reserve.accrualSnapshot().gross, 3000e18);
        assertEq(reserve.accrualReservedExposure(), 0);
    }

    function test_legacyCreditSettersCannotBypassKnownContinuousDebt() public {
        _fund(1, true);
        bytes memory reason =
            abi.encodeWithSelector(ReserveAccrualCreditLib.AccrualCredit_UseAccrualLifecycle.selector, 1);
        vm.expectRevert(reason);
        reserve.recordDeployment(1, address(0x1234), 1e6);
        vm.expectRevert(reason);
        reserve.recordFeeCapitalization(1, 1e18);
        vm.expectRevert(reason);
        reserve.recordPikCapitalization(1, 1e18);
        vm.expectRevert(reason);
        reserve.recordPayment(1, address(this), 1e6, 1e18);
    }

    function _distance(uint256 left, uint256 right) private pure returns (uint256) {
        return left > right ? left - right : right - left;
    }
}
