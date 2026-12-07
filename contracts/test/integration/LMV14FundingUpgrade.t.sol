// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";
import {Roles} from "../../src/libraries/Roles.sol";

/// @notice Historical creation bytecode, including its exact predecessor library bodies.
contract LMV14FundingUpgrade is CreditLayerFixture {
    function _create(bytes memory code) internal returns (address deployed) {
        assembly ("memory-safe") {
            deployed := create(0, add(code, 32), mload(code))
        }
        assertTrue(deployed != address(0), "bound predecessor creation failed");
    }

    function _load(string memory path, bytes32 expectedAsciiHash) internal view returns (bytes memory) {
        string memory raw = vm.readFile(path);
        assertEq(sha256(bytes(raw)), expectedAsciiHash, "predecessor fixture changed");
        return vm.parseBytes(raw);
    }

    function _link(bytes memory code, uint256 offset, address linked) internal pure {
        bytes20 value = bytes20(linked);
        for (uint256 i; i < 20; ++i) {
            code[offset + i] = value[i];
        }
    }

    function _predecessor() internal returns (ClaimBridge old) {
        address accrual = _create(
            _load(
                "test/fixtures/PreLMV14BridgeAccrualLib.creation.hex",
                0xd7ce5816158d58771fc6629318bdea87dfbc6e7b3e5bd3b877474d2bcc22fdf6
            )
        );
        address mixed = _create(
            _load(
                "test/fixtures/PreLMV14BridgeMixedInterestLib.creation.hex",
                0xfa8d700310113f8f0454e9f2bead2da1ad9b8ca9c07a8ee5cdd2e520d07cd828
            )
        );
        bytes memory code = _load(
            "test/fixtures/PreLMV14ClaimBridge.creation.hex",
            0x06679ba9727488159b8de6643d854a99bc72f2fefdfd5d893e3407d38b94331d
        );
        uint256[3] memory accrualOffsets = [uint256(8175), 10535, 13372];
        for (uint256 i; i < accrualOffsets.length; ++i) {
            _link(code, accrualOffsets[i], accrual);
        }
        uint256[18] memory mixedOffsets = [
            uint256(3340),
            4889,
            5201,
            6209,
            6529,
            6702,
            6944,
            7198,
            8493,
            8758,
            8971,
            9264,
            9411,
            9662,
            10623,
            13247,
            14852,
            15313
        ];
        for (uint256 i; i < mixedOffsets.length; ++i) {
            _link(code, mixedOffsets[i], mixed);
        }
        address implementation = _create(code);
        old = ClaimBridge(
            address(
                new ERC1967Proxy(
                    implementation,
                    abi.encodeCall(ClaimBridge.initialize, (admin, guardian, admin, address(registry), address(oracle)))
                )
            )
        );
        vm.startPrank(admin);
        old.grantRole(Roles.ORIGINATOR_ROLE, originator);
        old.setBorrowerPayoutRegistry(address(compliance));
        old.grantRole(Roles.CREDIT_ROLE, servicer);
        registry.grantRole(Roles.CREDIT_ROLE, address(old));
        old.setRequiredMintAttestations(1, BIT_ASSIGNMENT | BIT_UCC | BIT_CREDIT);
        vm.stopPrank();
    }

    function _oldOriginate(ClaimBridge old, uint256 amount, bytes32 borrowerId) internal returns (uint256) {
        uint256 id = old.totalOriginated() + 1;
        uint64 maturity = uint64(block.timestamp) + _fixtureFilmTenor();
        _attestFilmGate(id, borrowerId, STATE_GA, amount, FILM_LTV_BPS, FILM_RATE_BPS, maturity, FILM_REF);
        ClaimBridge.OriginationTerms memory t =
            _facilityTerms(1, borrowerId, STATE_GA, amount, FILM_LTV_BPS, FILM_RATE_BPS, maturity, FILM_REF);
        vm.prank(originator);
        return old.originate(custodian, t);
    }

    function test_historicalPendingPrefixAndConcurrentCancellationAreExact() public {
        ClaimBridge old = _predecessor();
        uint256 first = _oldOriginate(old, 100e18, keccak256("first"));
        uint256 second = _oldOriginate(old, 200e18, keccak256("second"));
        uint256 third = _oldOriginate(old, 300e18, keccak256("third"));
        bytes32 beforeRecord = keccak256(abi.encode(old.facility(second)));
        ClaimBridge next = new ClaimBridge();
        vm.prank(admin);
        old.upgradeToAndCall(address(next), "");
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_FundingBookUnavailable.selector, 0, 0));
        old.checkFundable(second);
        vm.prank(alice);
        old.bootstrapFundingBook(1);
        (bool ready, uint256 cursor, uint256 ceiling) = old.fundingBookStatus();
        assertFalse(ready);
        assertEq(cursor, 2);
        assertEq(ceiling, 4);
        vm.prank(originator);
        old.cancelPending(first); // already indexed: subtract once
        vm.prank(originator);
        old.cancelPending(third); // not indexed: skip when the cursor reaches it
        vm.prank(bob);
        old.bootstrapFundingBook(100);
        (ready, cursor, ceiling) = old.fundingBookStatus();
        assertTrue(ready);
        assertEq(cursor, ceiling);
        assertEq(keccak256(abi.encode(old.facility(second))), beforeRecord);
        assertTrue(old.hasRole(Roles.ORIGINATOR_ROLE, originator));
        assertTrue(old.hasRole(Roles.UPGRADER_ROLE, admin));
        assertEq(old.ownerOf(second), custodian);
        old.checkFundable(second);
        old.bootstrapFundingBook(100); // completed bootstrap is idempotent
        vm.prank(originator);
        old.cancelPending(second);
        uint256 afterUpgrade = _oldOriginate(old, 400e18, keccak256("new after bootstrap"));
        old.checkFundable(afterUpgrade);
    }

    function test_upgradeRejectsFundingUntilTheFinalPrefixBatch() public {
        ClaimBridge old = _predecessor();
        _oldOriginate(old, 100e18, keccak256("one"));
        uint256 second = _oldOriginate(old, 100e18, keccak256("two"));
        ClaimBridge next = new ClaimBridge();
        vm.prank(admin);
        old.upgradeToAndCall(address(next), "");
        old.bootstrapFundingBook(1);
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_FundingBookUnavailable.selector, 2, 3));
        old.checkFundable(second);
        old.bootstrapFundingBook(1);
        old.checkFundable(second);
    }

    function test_bootstrapRejectsBadBatchAndUninitializedImplementation() public {
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_BadFundingBatch.selector, 0));
        bridge.bootstrapFundingBook(0);
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_BadFundingBatch.selector, 101));
        bridge.bootstrapFundingBook(101);
        ClaimBridge implementation = new ClaimBridge();
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_FundingBookUnavailable.selector, 0, 0));
        implementation.bootstrapFundingBook(1);
    }
}
