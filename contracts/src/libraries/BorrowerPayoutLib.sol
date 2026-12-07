// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IComplianceRegistry} from "../interfaces/IComplianceRegistry.sol";

/// @title BorrowerPayoutLib
/// @notice One permanent borrower-payout policy shared by each enforcing proxy.
/// @dev Public functions are linked delegatecalls so ClaimBridge and ReserveManager retain
///      EIP-170 margin. `requireAllowedInternal` is used only inside ReserveCreditLib; keeping
///      that call internal avoids a library-to-library link placeholder.
library BorrowerPayoutLib {
    /// @custom:storage-location erc7201:forestroad.storage.BorrowerPayout
    struct PayoutStorage {
        IComplianceRegistry registry;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.BorrowerPayout")) - 1)) &
    // ~bytes32(uint256(0xff))
    bytes32 private constant PAYOUT_STORAGE_LOCATION =
        0xcc930b8edba69cb0a1dc2a36aaecdb484adbaed2a72b4ed757bcdf5993738500;

    error BorrowerPayout_RegistryAlreadySet(address registry);
    error BorrowerPayout_InvalidRegistry(address registry);
    error BorrowerPayout_RecipientNotAllowed(address recipient);

    event BorrowerPayoutRegistrySet(address indexed registry);

    /// @notice Permanently binds a compatible registry in the caller proxy's namespace.
    /// @return bound The registry address, returned so the delegatecall needs no codeless guard.
    function bind(address registry_) public returns (address bound) {
        PayoutStorage storage $ = _storage();
        address current = address($.registry);
        if (current != address(0)) revert BorrowerPayout_RegistryAlreadySet(current);
        if (!_isRegistry(registry_)) revert BorrowerPayout_InvalidRegistry(registry_);
        $.registry = IComplianceRegistry(registry_);
        emit BorrowerPayoutRegistrySet(registry_);
        return registry_;
    }

    /// @notice Returns the registry stored in the caller proxy's namespace.
    function registry() public view returns (address) {
        return address(_storage().registry);
    }

    /// @notice Refuses an unbound, revoked or jurisdiction-blocked recipient.
    /// @return allowed Always true on success, returned to keep the linked call compact.
    function requireAllowed(address recipient) public view returns (bool allowed) {
        _requireAllowed(recipient);
        return true;
    }

    /// @dev Inlined into ReserveCreditLib; do not make that library call a second public library.
    function requireAllowedInternal(address recipient) internal view {
        _requireAllowed(recipient);
    }

    function _requireAllowed(address recipient) private view {
        IComplianceRegistry policy = _storage().registry;
        if (address(policy) == address(0) || !policy.isFundingRecipientAllowed(recipient)) {
            revert BorrowerPayout_RecipientNotAllowed(recipient);
        }
    }

    function _isRegistry(address registry_) private view returns (bool valid) {
        if (registry_.code.length == 0) return false;
        (bool ok, bytes memory data) =
            registry_.staticcall(abi.encodeCall(IComplianceRegistry.isFundingRecipientAllowed, (address(0))));
        if (!ok || data.length != 32) return false;
        uint256 word;
        assembly ("memory-safe") {
            word := mload(add(data, 0x20))
        }
        return word <= 1;
    }

    function _storage() private pure returns (PayoutStorage storage $) {
        assembly {
            $.slot := PAYOUT_STORAGE_LOCATION
        }
    }
}
