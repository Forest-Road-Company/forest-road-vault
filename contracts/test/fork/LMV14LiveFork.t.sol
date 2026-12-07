// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {CollateralRegistry} from "../../src/CollateralRegistry.sol";
import {ComplianceRegistry} from "../../src/ComplianceRegistry.sol";
import {AttestationOracle} from "../../src/AttestationOracle.sol";
import {ReserveManager} from "../../src/ReserveManager.sol";
import {MintRedeemController} from "../../src/MintRedeemController.sol";
import {IAttestationOracle} from "../../src/interfaces/IAttestationOracle.sol";
import {ICollateralRegistry} from "../../src/interfaces/ICollateralRegistry.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @notice Disposable current-state fork; synthetic governance and signatures never leave the EVM.
contract LMV14LiveFork is Test {
    address internal constant TIMELOCK = 0x28B36b6a48eD3f7409464c811A9eD538A824120E;
    ClaimBridge internal constant BRIDGE = ClaimBridge(0x37B71Fec40B5dD04F29C5698B4112eF2Ad0c980e);
    ReserveManager internal constant RESERVE = ReserveManager(0x8317736611B542DDb4A820fE344b621A904BdD48);
    uint256 internal constant TEST_KEY_A = 0xA14001;
    uint256 internal constant TEST_KEY_B = 0xA14002;
    bytes32 internal constant TARGET = keccak256("LMV14 fork target");
    CollateralRegistry internal registry;
    AttestationOracle internal oracle;
    address internal recipient;

    function setUp() public {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url, vm.envUint("LMV_ETH_BLOCK"));
        assertEq(block.chainid, 1);
        (address registryAddress, address oracleAddress) = BRIDGE.modules();
        registry = CollateralRegistry(registryAddress);
        oracle = AttestationOracle(oracleAddress);
        RESERVE.requireAccrualIdle();
    }

    function _upgrade() internal {
        CollateralRegistry registryImplementation = new CollateralRegistry();
        ClaimBridge bridgeImplementation = new ClaimBridge();
        vm.startPrank(TIMELOCK);
        registry.upgradeToAndCall(address(registryImplementation), "");
        BRIDGE.upgradeToAndCall(address(bridgeImplementation), "");
        vm.stopPrank();
        while (true) {
            (bool ready,,) = BRIDGE.fundingBookStatus();
            if (ready) break;
            BRIDGE.bootstrapFundingBook(100);
        }
    }

    function test_upgradePreservesEveryExistingFacilityAndExposure() public {
        bytes32 beforeBook = _book();
        uint256 count = BRIDGE.totalOriginated();
        _upgrade();
        assertEq(_book(), beforeBook, "funding repair changed existing loan or reserve accounting");
        (bool ready, uint256 cursor, uint256 ceiling) = BRIDGE.fundingBookStatus();
        assertTrue(ready);
        assertEq(cursor, count + 1);
        assertEq(ceiling, count + 1);
        console2.log("existing production loans preserved", count);
    }

    function _prepareSyntheticFactsAndPolicy(uint256 floor) internal {
        (,,, address controllerAddress,,,,) = _managerModules();
        (, address complianceAddress,) = MintRedeemController(controllerAddress).modules();
        ComplianceRegistry compliance = ComplianceRegistry(complianceAddress);
        recipient = makeAddr("LMV14 synthetic funding recipient");
        vm.startPrank(TIMELOCK);
        oracle.grantRole(Roles.ATTESTER_ROLE, vm.addr(TEST_KEY_A));
        oracle.grantRole(Roles.ATTESTER_ROLE, vm.addr(TEST_KEY_B));
        BRIDGE.grantRole(Roles.ORIGINATOR_ROLE, address(this));
        ICollateralRegistry.ClassParams memory p = registry.classParams(1);
        p.concentrationLimitBps = 10_000;
        registry.setClass(1, p);
        registry.setBorrowerLimit(3_000);
        registry.setStateLimit(10_000);
        registry.setConcentrationFloor(floor);
        compliance.setFundingRecipientAllowed(recipient, true);
        vm.stopPrank();
    }

    function _managerModules()
        internal
        view
        returns (address, address, address, address, address, address, address, address)
    {
        (bool ok, bytes memory data) =
            address(0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263).staticcall(abi.encodeWithSignature("modules()"));
        assertTrue(ok);
        return abi.decode(data, (address, address, address, address, address, address, address, address));
    }

    function _attest(uint256 id, IAttestationOracle.AttestationKind kind, bytes32 payload) internal {
        IAttestationOracle.AttestationInput memory a = IAttestationOracle.AttestationInput({
            facilityId: id,
            kind: kind,
            payload: payload,
            asOf: uint64(block.timestamp),
            expiry: uint64(block.timestamp + 1 days),
            nonce: id * 100 + uint256(kind)
        });
        bytes32 digest = oracle.attestationDigest(a);
        bytes[] memory signatures = new bytes[](2);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(TEST_KEY_A, digest);
        bytes memory first = abi.encodePacked(r, s, v);
        (v, r, s) = vm.sign(TEST_KEY_B, digest);
        bytes memory second = abi.encodePacked(r, s, v);
        bool ordered = vm.addr(TEST_KEY_A) < vm.addr(TEST_KEY_B);
        signatures[0] = ordered ? first : second;
        signatures[1] = ordered ? second : first;
        oracle.attest(a, signatures);
    }

    function _originate(uint256 principal, bytes32 borrower) internal returns (uint256 id) {
        id = BRIDGE.totalOriginated() + 1;
        ClaimBridge.OriginationTerms memory t = ClaimBridge.OriginationTerms({
            classId: 1,
            borrowerId: borrower,
            stateId: keccak256("US-GA"),
            principal: principal,
            ltvBps: 7_000,
            interestRateBps: 1_000,
            maturity: uint64(block.timestamp + 180 days),
            fundingRecipient: recipient,
            paymentInterval: 30 days,
            nextPaymentDue: uint64(block.timestamp + 30 days),
            rateType: ClaimBridge.RateType.Fixed,
            dayCountConvention: ClaimBridge.DayCountConvention.Actual360,
            renewable: false,
            paymentScheduleHash: keccak256(abi.encode("synthetic schedule", id)),
            rateIndexRef: bytes32(0),
            renewalTermsHash: bytes32(0),
            offchainRef: keccak256(abi.encode("fork-only fact", id)),
            pik: false
        });
        bytes32 terms = BRIDGE.creditTermsHash(t);
        _attest(id, IAttestationOracle.AttestationKind.AssignmentExecuted, terms);
        _attest(id, IAttestationOracle.AttestationKind.UCCFiled, terms);
        _attest(id, IAttestationOracle.AttestationKind.CreditIssued, terms);
        assertEq(BRIDGE.originate(makeAddr("LMV14 synthetic NFT custodian"), t), id);
    }

    function test_pendingCapitalBypassIsClosedAgainstProductionModules() public {
        for (uint256 i; i < 10; ++i) {
            (, bool fresh) = RESERVE.checkpointAccrual(32);
            if (fresh) break;
        }
        RESERVE.requireAccrualFresh();
        uint256 base = registry.totalBookExposure();
        assertGt(base, 0);
        _prepareSyntheticFactsAndPolicy(base);
        uint256[15] memory pads;
        for (uint256 i; i < pads.length; ++i) {
            pads[i] = _originate(base / 5, keccak256(abi.encode("fork padding", i)));
        }
        uint256 target = _originate(base, TARGET);
        BRIDGE.checkFundable(target); // actual predecessor accepts the synthetic Pending denominator
        _upgrade();
        bytes memory expected = abi.encodeWithSelector(
            ICollateralRegistry.Registry_BorrowerConcentrationExceeded.selector, TARGET, base, uint256(3_000)
        );
        vm.expectRevert(expected);
        BRIDGE.checkFundable(target);
        for (uint256 i; i < pads.length; ++i) {
            BRIDGE.cancelPending(pads[i]);
        }
        vm.expectRevert(expected);
        BRIDGE.checkFundable(target);
        assertEq(RESERVE.deployedTo(target), 0, "the fork regression must move no loan capital");
        console2.log("target Pending principal raw18", base);
        console2.log("both cancellation orders refused by repaired production fork", true);
    }

    function _book() internal view returns (bytes32 h) {
        h = keccak256(
            abi.encode(registry.totalBookExposure(), RESERVE.deployedPrincipal(), RESERVE.totalBackingValue())
        );
        for (uint256 id = 1; id <= BRIDGE.totalOriginated(); ++id) {
            h = keccak256(abi.encode(h, BRIDGE.facility(id), RESERVE.deployedTo(id)));
        }
    }
}
