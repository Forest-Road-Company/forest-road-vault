// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IContinuousAccrual, IAccrualToken} from "../interfaces/IContinuousAccrual.sol";
import {IAccrualExposure} from "../interfaces/IAccrualExposure.sol";
import {IMintRedeemController} from "../interfaces/IMintRedeemController.sol";
import {IReserveManager} from "../interfaces/IReserveManager.sol";
import {ClaimBridge} from "../ClaimBridge.sol";
import {BridgeMixedInterestLib} from "./BridgeMixedInterestLib.sol";
import {CivilDate30360} from "./CivilDate30360.sol";

interface IMixedInterestVersion {
    function mixedInterestVersion() external pure returns (bytes32);
    function thirty360Version() external pure returns (bytes32);
}

interface IMixedInterestReserve {
    function enableMixedInterest() external;
}

/// @title BridgeAccrualLib
/// @notice Fixed-ABI validation of the bridge's permanent continuous-accounting source.
/// @dev Linked calls execute in the bridge's context. The host authenticates governance and
///      writes its append-only reserve slot only after every read-only identity check succeeds.
library BridgeAccrualLib {
    bytes32 private constant _MIXED_INTEREST_VERSION = keccak256("forestroad.mixed-interest.v1");
    bytes32 private constant _THIRTY_360_VERSION = keccak256("forestroad.thirty360.v1");
    /// @notice A proposed source does not identify the bridge's existing native module routes.

    error BridgeAccrual_InvalidReserve(address reserve);

    /// @notice Validates the token-first binding and both controller and native waterfall routes.
    /// @param reserve The candidate accounting reserve proxy.
    /// @param registry The bridge's already configured collateral registry.
    /// @param oracle The bridge's already configured attestation oracle.
    function validate(address reserve, address registry, address oracle) public view {
        if (reserve.code.length == 0) revert BridgeAccrual_InvalidReserve(reserve);
        bytes memory data = _reply(reserve, abi.encodeCall(IContinuousAccrual.accrualModules, ()), 224, reserve);
        uint256[7] memory words = abi.decode(data, (uint256[7]));
        for (uint256 i; i < 7; ++i) {
            if (words[i] > type(uint160).max || address(uint160(words[i])).code.length == 0) {
                revert BridgeAccrual_InvalidReserve(reserve);
            }
        }
        IContinuousAccrual.Modules memory m = abi.decode(data, (IContinuousAccrual.Modules));
        if (m.bridge != address(this) || m.registry != registry) revert BridgeAccrual_InvalidReserve(reserve);
        data = _reply(m.token, abi.encodeCall(IAccrualToken.accrualReserve, ()), 32, reserve);
        if (abi.decode(data, (uint256)) != uint256(uint160(reserve))) revert BridgeAccrual_InvalidReserve(reserve);
        data = _reply(m.controller, abi.encodeCall(IMintRedeemController.modules, ()), 96, reserve);
        uint256[3] memory controller = abi.decode(data, (uint256[3]));
        if (
            controller[0] != uint256(uint160(m.token)) || controller[1] > type(uint160).max
                || controller[2] != uint256(uint160(reserve))
        ) revert BridgeAccrual_InvalidReserve(reserve);
        data = _reply(m.waterfall, abi.encodeWithSignature("modules()"), 192, reserve);
        uint256[6] memory waterfall = abi.decode(data, (uint256[6]));
        if (
            waterfall[0] != uint256(uint160(address(this))) || waterfall[1] != uint256(uint160(registry))
                || waterfall[2] != uint256(uint160(reserve)) || waterfall[3] != uint256(uint160(m.controller))
                || waterfall[4] != uint256(uint160(m.vault)) || waterfall[5] != uint256(uint160(oracle))
        ) revert BridgeAccrual_InvalidReserve(reserve);
        data = _reply(reserve, abi.encodeCall(IReserveManager.lossController, ()), 32, reserve);
        if (abi.decode(data, (uint256)) != uint256(uint160(m.controller))) revert BridgeAccrual_InvalidReserve(reserve);
    }

    /// @notice Requires the reserve, waterfall and default manager to implement both mixed and 30/360 ABIs.
    function activateMixed(address reserve) public {
        if (reserve == address(0) || !IContinuousAccrual(reserve).accrualSnapshot().enabled) {
            revert ClaimBridge.Bridge_MixedInterestUnavailable();
        }
        IContinuousAccrual(reserve).requireAccrualFresh();
        IAccrualExposure(reserve).requireAccrualIdle();
        _requireMixedVersion(reserve, reserve);
        _requireThirty360Version(reserve, reserve);
        bytes memory data = _reply(reserve, abi.encodeCall(IContinuousAccrual.accrualModules, ()), 224, reserve);
        IContinuousAccrual.Modules memory m = abi.decode(data, (IContinuousAccrual.Modules));
        if (m.bridge != address(this)) revert BridgeAccrual_InvalidReserve(reserve);
        _requireMixedVersion(m.waterfall, reserve);
        _requireThirty360Version(m.waterfall, reserve);
        _requireMixedVersion(m.defaultManager, reserve);
        _requireThirty360Version(m.defaultManager, reserve);
        IMixedInterestReserve(reserve).enableMixedInterest();
    }

    /// @notice Prevents a bridge downgrade to an implementation missing active mixed or 30/360 capabilities.
    function validateUpgrade(address implementation, bool mixedEnabled, bool usedThirty360) public view {
        if (mixedEnabled) _requireMixedVersion(implementation, implementation);
        if (mixedEnabled || usedThirty360) _requireThirty360Version(implementation, implementation);
    }

    /// @notice Enforces PIK day-count/rate rules and US 30/360 fixed-rate, continuous-accrual, opening-window, and
    ///         cross-module readiness.
    function validateOriginationTerms(
        address reserve,
        bool pik,
        ClaimBridge.RateType rateType,
        ClaimBridge.DayCountConvention dayCount,
        uint64 nextPaymentDue
    ) public view {
        if (dayCount == ClaimBridge.DayCountConvention.Thirty360) {
            if (rateType != ClaimBridge.RateType.Fixed) revert ClaimBridge.Bridge_BadFacility();
            requireThirty360Ready(reserve, nextPaymentDue, false);
        } else if (
            pik && (rateType != ClaimBridge.RateType.Fixed || dayCount != ClaimBridge.DayCountConvention.Actual360)
        ) {
            revert ClaimBridge.Bridge_BadFacility();
        }
    }

    /// @notice Verifies continuous accrual is active, cross-module 30/360 readiness holds, and when
    ///         `nextPaymentDue != 0`, rejects zero-nominal opening stubs.
    function requireThirty360Ready(address reserve, uint64 nextPaymentDue, bool mixedStage) public view {
        if (nextPaymentDue != 0 && CivilDate30360.isZeroNominalWindow(uint64(block.timestamp), nextPaymentDue)) {
            if (mixedStage) revert BridgeMixedInterestLib.MixedInterest_InvalidTerms();
            revert ClaimBridge.Bridge_BadFacility();
        }
        if (reserve == address(0)) revert BridgeAccrual_InvalidReserve(address(0));
        _requireThirty360Version(reserve, reserve);
        bytes memory snap = _reply(reserve, abi.encodeCall(IContinuousAccrual.accrualSnapshot, ()), 288, reserve);
        if (!abi.decode(snap, (IContinuousAccrual.Snapshot)).enabled) revert BridgeAccrual_InvalidReserve(reserve);
        bytes memory data = _reply(reserve, abi.encodeCall(IContinuousAccrual.accrualModules, ()), 224, reserve);
        IContinuousAccrual.Modules memory m = abi.decode(data, (IContinuousAccrual.Modules));
        if (m.bridge != address(this)) revert BridgeAccrual_InvalidReserve(reserve);
        _requireThirty360Version(m.waterfall, reserve);
        _requireThirty360Version(m.defaultManager, reserve);
    }

    function _requireThirty360Version(address target, address reported) private view {
        bytes memory data = _reply(target, abi.encodeCall(IMixedInterestVersion.thirty360Version, ()), 32, reported);
        if (abi.decode(data, (bytes32)) != _THIRTY_360_VERSION) {
            revert BridgeAccrual_InvalidReserve(reported);
        }
    }

    function _requireMixedVersion(address target, address reported) private view {
        bytes memory data = _reply(target, abi.encodeCall(IMixedInterestVersion.mixedInterestVersion, ()), 32, reported);
        if (abi.decode(data, (bytes32)) != _MIXED_INTEREST_VERSION) {
            revert BridgeAccrual_InvalidReserve(reported);
        }
    }

    /// @dev Reject failed or malformed probes before decoding; no unchecked external result remains.
    function _reply(address target, bytes memory request, uint256 length, address reserve)
        private
        view
        returns (bytes memory data)
    {
        bool ok;
        (ok, data) = target.staticcall(request);
        if (!ok || data.length != length) revert BridgeAccrual_InvalidReserve(reserve);
    }
}
