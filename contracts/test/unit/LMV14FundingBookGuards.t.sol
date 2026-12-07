// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {CreditLayerFixture} from "../helpers/CreditLayerFixture.sol";
import {ClaimBridge} from "../../src/ClaimBridge.sol";

/// @notice A missing/duplicate historical row must never silently authorize funding
/// or corrupt registry exposure. Storage corruption is modeled explicitly; ordinary
/// origination, cancellation and migration never create these invalid states.
contract LMV14FundingBookGuardsTest is CreditLayerFixture {
    uint256 private constant BOOK = 0xd3b8b20c0d084aa1204c145c498883d4da6ccda05e357b8e6c98fa3818193000;

    function _counted(uint256 id) private pure returns (bytes32) {
        return keccak256(abi.encode(id, BOOK + 4));
    }

    function test_missingPendingRowRefusesFundingAndCancellationAtomically() public {
        uint256 id = _originateFilm(BORROWER_1, STATE_GA, 100e18);
        uint256 exposure = registry.totalBookExposure();
        address owner = bridge.ownerOf(id);
        vm.store(address(bridge), _counted(id), bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_PendingFundingMismatch.selector, id));
        bridge.checkFundable(id);
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_PendingFundingMismatch.selector, id));
        vm.prank(originator);
        bridge.cancelPending(id);
        assertEq(registry.totalBookExposure(), exposure);
        assertEq(bridge.ownerOf(id), owner);
        assertEq(uint256(bridge.facility(id).state), uint256(ClaimBridge.LoanState.Pending));
    }

    function test_duplicatePendingRowRefusesOriginationBeforeReceiverOrRegistryEffectsPersist() public {
        uint256 id = bridge.totalOriginated() + 1;
        uint64 maturity = uint64(block.timestamp) + _fixtureFilmTenor();
        _attestFilmGate(id, BORROWER_1, STATE_GA, 100e18, FILM_LTV_BPS, FILM_RATE_BPS, maturity, FILM_REF);
        ClaimBridge.OriginationTerms memory terms =
            _facilityTerms(1, BORROWER_1, STATE_GA, 100e18, FILM_LTV_BPS, FILM_RATE_BPS, maturity, FILM_REF);
        uint256 exposure = registry.totalBookExposure();
        vm.store(address(bridge), _counted(id), bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(ClaimBridge.Bridge_PendingFundingMismatch.selector, id));
        vm.prank(originator);
        bridge.originate(custodian, terms);
        assertEq(bridge.totalOriginated() + 1, id);
        assertEq(registry.totalBookExposure(), exposure);
    }
}
