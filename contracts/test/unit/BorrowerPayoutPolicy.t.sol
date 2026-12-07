// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {ComplianceRegistry} from "../../src/ComplianceRegistry.sol";
import {BorrowerPayoutLib} from "../../src/libraries/BorrowerPayoutLib.sol";
import {BridgeMixedInterestLib} from "../../src/libraries/BridgeMixedInterestLib.sol";

/// @dev Hosts the linked payout-policy entry points the way the proxies do: by delegatecall, in
///      this contract's own ERC-7201 namespaces. Each copy of the check has its own entry here.
contract PayoutPolicyHost {
    function bindReserveCopy(address registry) external returns (address) {
        return BorrowerPayoutLib.bind(registry);
    }

    function bindBridgeCopy(address registry) external returns (address) {
        return BridgeMixedInterestLib.bindBorrowerPayoutRegistry(registry);
    }

    /// @dev The bridge copy's getter. No ClaimBridge function exposes it, so this is its only caller.
    function bridgeRegistry() external view returns (address) {
        return BridgeMixedInterestLib.borrowerPayoutRegistry();
    }

    /// @dev The public linked entry. Nothing in the protocol calls it today.
    function linkedCheck(address recipient) external view returns (bool) {
        return BorrowerPayoutLib.requireAllowed(recipient);
    }

    /// @dev The copy inlined into `ReserveCreditLib`, checked when principal is deployed.
    function inlinedCheck(address recipient) external view returns (bool) {
        BorrowerPayoutLib.requireAllowedInternal(recipient);
        return true;
    }

    /// @dev The bridge's own copy, checked at origination.
    function bridgeCheck(address recipient) external view returns (bool) {
        return BridgeMixedInterestLib.requireFundingRecipientAllowed(recipient);
    }
}

/// @notice The borrower-payout policy exists as three copies of one check: the public linked entry,
///         the copy inlined into the reserve's credit gate, and the bridge's own copy at origination.
///         A destination that passed one gate and failed another would strand principal between
///         origination and deployment, so these tests pin one verdict across all three copies in
///         every policy state, including the unbound and jurisdiction-blocked ones.
contract BorrowerPayoutPolicyTest is Test {
    ComplianceRegistry internal registry;
    PayoutPolicyHost internal host;
    address internal approved = makeAddr("approvedDestination");
    address internal stranger = makeAddr("unapprovedDestination");

    function setUp() public {
        registry = ComplianceRegistry(
            address(
                new ERC1967Proxy(
                    address(new ComplianceRegistry()),
                    abi.encodeCall(
                        ComplianceRegistry.initialize,
                        (address(this), address(this), address(this), makeAddr("protocolExempt"))
                    )
                )
            )
        );
        host = new PayoutPolicyHost();
    }

    function test_everyCopyRefusesEveryDestinationUntilBound() public {
        registry.setFundingRecipientAllowed(approved, true);
        assertEq(host.bridgeRegistry(), address(0), "an unbound bridge copy reported a policy");
        _expectAllRefuse(approved);
    }

    function test_everyCopyGivesTheSameVerdictInEveryPolicyState() public {
        host.bindReserveCopy(address(registry));
        host.bindBridgeCopy(address(registry));
        assertEq(host.bridgeRegistry(), address(registry), "the bridge copy did not report its binding");

        _expectAllRefuse(stranger);
        _expectAllRefuse(approved);

        registry.setFundingRecipientAllowed(approved, true);
        _expectAllAllow(approved);
        _expectAllRefuse(stranger);

        // An approved destination that is later jurisdiction-blocked is refused: the block wins.
        registry.setJurisdictionBlocked(approved, true);
        _expectAllRefuse(approved);
        registry.setJurisdictionBlocked(approved, false);
        _expectAllAllow(approved);

        registry.setFundingRecipientAllowed(approved, false);
        _expectAllRefuse(approved);
    }

    function test_theBridgeCopyBindsOnceAndARefusedRebindingMovesNothing() public {
        host.bindBridgeCopy(address(registry));
        vm.expectRevert(
            abi.encodeWithSelector(BridgeMixedInterestLib.BorrowerPayout_RegistryAlreadySet.selector, address(registry))
        );
        host.bindBridgeCopy(makeAddr("secondRegistry"));
        assertEq(host.bridgeRegistry(), address(registry), "a refused rebinding moved the policy");
    }

    function _expectAllRefuse(address recipient) private {
        bytes memory refusal =
            abi.encodeWithSelector(BorrowerPayoutLib.BorrowerPayout_RecipientNotAllowed.selector, recipient);
        vm.expectRevert(refusal);
        host.linkedCheck(recipient);
        vm.expectRevert(refusal);
        host.inlinedCheck(recipient);
        vm.expectRevert(
            abi.encodeWithSelector(BridgeMixedInterestLib.BorrowerPayout_RecipientNotAllowed.selector, recipient)
        );
        host.bridgeCheck(recipient);
    }

    function _expectAllAllow(address recipient) private view {
        assertTrue(host.linkedCheck(recipient), "the linked copy refused an allowed destination");
        assertTrue(host.inlinedCheck(recipient), "the inlined copy refused an allowed destination");
        assertTrue(host.bridgeCheck(recipient), "the bridge copy refused an allowed destination");
    }
}
