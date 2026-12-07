// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IReserveManager} from "../interfaces/IReserveManager.sol";
import {Config} from "./Config.sol";

/// @notice Qualified treasury cash excludes primary mint inflows until the existing exit cooldown.
/// @dev Exact timestamps, logarithmic lookup and logarithmic tail cancellation avoid deposit-count
/// denial of service. Cash outflows cancel newest unseasoned cash first, preserving older cash's
/// age across a primary mint/redeem round trip. Every quote remains bounded by recorded idle cash.
library SettlementLiquidityLib {
    /// @dev LAYOUT-FROZEN: array elements have a fixed two-slot stride. Never append,
    /// reorder or retype fields here; a later version needs a separate history.
    struct Checkpoint {
        uint64 at;
        uint256 cumulative;
    }
    /// @custom:storage-location erc7201:forestroad.storage.SettlementLiquidity

    struct State {
        uint256 eligible; // Reviewed opening retained for migration evidence; later eligibility is derived.
        bool initialized;
        Checkpoint[] primary;
    }

    bytes32 private constant SETTLEMENT_LIQUIDITY_STORAGE_LOCATION =
        0xd516499f8a4962dbaae5e8b618f43de5cd13920aac17c23e539a65240121de00;

    error SettlementLiquidity_InvalidTime(uint256 timestamp);

    function _state() private pure returns (State storage $) {
        assembly {
            $.slot := SETTLEMENT_LIQUIDITY_STORAGE_LOCATION
        }
    }

    /// @notice Fresh zero history or one evidenced, conservative legacy opening allowance.
    /// @dev Any remaining opening cash seasons from initialization; no later resnapshot exists.
    function initialize(uint256 opening, uint256 idle, bytes32 evidence) public {
        State storage s = _state();
        if (s.initialized) revert IReserveManager.ReserveManager_SettlementLiquidityAlreadyInitialized();
        if (opening > idle) revert IReserveManager.ReserveManager_InvalidSettlementOpening(opening, idle);
        s.eligible = opening;
        s.initialized = true;
        _truncate(s.primary, 0);
        emit IReserveManager.SettlementLiquidityInitialized(s.eligible, evidence);
        _append(s.primary, idle - opening);
    }

    /// @notice Preserve the legacy selector only for books without the preliminary monitor.
    function initializeLegacy(uint256 opening, uint256 idle, bytes32 evidence) public {
        if (_state().initialized) revert IReserveManager.ReserveManager_SettlementLiquidityAlreadyInitialized();
        if (_monitor().enabled) revert IReserveManager.ReserveManager_MonitoredOpeningRequired();
        initialize(opening, idle, evidence);
    }

    /// @dev Read-only mirror of ReleaseHistoryMonitorLib.State (erc7201:forestroad.storage.ReleaseHistoryMonitor),
    ///      written only by the preliminary legacy reserve. Field order and packing must stay identical.
    struct MonitorMirror {
        bytes32 evidenceHash;
        uint64 initializedBlock;
        uint64 initializedAt;
        bool enabled;
        uint256 protectedRounding;
        uint256 cashOutflows;
    }

    bytes32 private constant MONITOR_STORAGE_LOCATION =
        0x6469194660fd363c0ee6c152feae78ade9d8b8e62a0f164628c9a3cae3830f00;

    function _monitor() private pure returns (MonitorMirror storage $) {
        assembly {
            $.slot := MONITOR_STORAGE_LOCATION
        }
    }

    /// @notice One-time legacy opening clamped from the frozen preliminary monitor in this proxy's storage.
    /// @dev Outflows after the pin reduce the opening instead of refusing the release. Fresh inflows never
    ///      raise it. Returns the post-pin protected rounding for the host to record exactly once.
    function initializeMonitored(IReserveManager.MonitoredOpening memory t, uint256 idle, bytes32 evidence)
        public
        returns (uint256 credit)
    {
        if (t.roundingCreditCap > 1e15) {
            revert IReserveManager.ReserveManager_InvalidRoundingCreditCap(t.roundingCreditCap);
        }
        if (t.buffer != 50_000e18) revert IReserveManager.ReserveManager_InvalidOpeningBuffer(t.buffer);
        if (t.selected > t.qualified) {
            revert IReserveManager.ReserveManager_InvalidMonitoredSelection(t.selected, t.qualified);
        }
        MonitorMirror storage m = _monitor();
        if (!m.enabled || m.evidenceHash != t.monitorEvidence || t.monitorEvidence == bytes32(0)) {
            revert IReserveManager.ReserveManager_MonitorMismatch();
        }
        if (m.cashOutflows < t.pinnedCashOutflows) {
            revert IReserveManager.ReserveManager_MonitorRegressed(t.pinnedCashOutflows, m.cashOutflows);
        }
        if (m.protectedRounding < t.pinnedProtectedRounding) {
            revert IReserveManager.ReserveManager_MonitorRegressed(t.pinnedProtectedRounding, m.protectedRounding);
        }
        credit = m.protectedRounding - t.pinnedProtectedRounding;
        if (credit > t.roundingCreditCap) {
            revert IReserveManager.ReserveManager_RoundingCreditExceeded(credit, t.roundingCreditCap);
        }
        uint256 spent = m.cashOutflows - t.pinnedCashOutflows;
        uint256 opening = t.qualified > spent ? t.qualified - spent : 0;
        uint256 buffered = idle > t.buffer ? idle - t.buffer : 0;
        if (buffered < opening) opening = buffered;
        if (t.selected < opening) opening = t.selected;
        emit IReserveManager.SettlementOpeningClamped(t.selected, t.qualified, spent, buffered, opening);
        if (credit != 0) {
            emit IReserveManager.PreReleaseRoundingCredited(t.pinnedProtectedRounding, m.protectedRounding, credit);
        }
        initialize(opening, idle, evidence);
    }

    /// @notice New primary claims cannot increase the current qualified balance.
    function primaryDeposit(uint256 assets, uint256 idleAfter) public {
        uint256 before_ = available(idleAfter - assets);
        _append(_state().primary, assets);
        emit IReserveManager.SettlementLiquidityAdjusted(before_, available(idleAfter));
    }

    /// @notice A measured protocol receipt is immediately qualified; it creates no pending primary lot.
    function receipt(uint256 assets, uint256 idleAfter) public {
        emit IReserveManager.SettlementLiquidityAdjusted(available(idleAfter - assets), available(idleAfter));
    }

    /// @notice Cash leaves newest unseasoned lots first, then qualified capital.
    /// @dev Truncate the logical tail in one storage write; never loop over individual deposits.
    function outflow(uint256 assets, uint256 idleAfter) public {
        State storage s = _state();
        uint256 before_ = available(idleAfter + assets);
        uint256 pending = _pending(s.primary);
        uint256 canceled = assets < pending ? assets : pending;
        if (canceled != 0) {
            uint256 target = s.primary[s.primary.length - 1].cumulative - canceled;
            if (target == 0) {
                _truncate(s.primary, 0);
            } else {
                uint256 low;
                uint256 high = s.primary.length;
                while (low < high) {
                    uint256 middle = low + (high - low) / 2;
                    if (s.primary[middle].cumulative < target) low = middle + 1;
                    else high = middle;
                }
                _truncate(s.primary, low + 1);
                s.primary[low].cumulative = target;
            }
            emit IReserveManager.SettlementPrimaryCanceled(canceled);
        }
        emit IReserveManager.SettlementLiquidityAdjusted(before_, available(idleAfter));
    }

    /// @notice Qualified cash including seasoned primary cash; uninitialized legacy books return zero.
    function available(uint256 idle) public view returns (uint256) {
        State storage s = _state();
        if (!s.initialized) return 0;
        uint256 pending = _pending(s.primary);
        return pending >= idle ? 0 : idle - pending;
    }
    /// @notice Current qualification and one-time initialization state.

    function status(uint256 idle) public view returns (bool initialized, uint256 eligible) {
        return (_state().initialized, available(idle));
    }

    function _pending(Checkpoint[] storage history) private view returns (uint256) {
        uint256 count = history.length;
        if (count == 0) return 0;
        uint256 total = history[count - 1].cumulative;
        if (block.timestamp < Config.DEFAULT_REDEEM_COOLDOWN) return total;
        uint256 cutoff = block.timestamp - Config.DEFAULT_REDEEM_COOLDOWN;
        uint256 low;
        uint256 high = count;
        while (low < high) {
            uint256 middle = low + (high - low) / 2;
            if (history[middle].at <= cutoff) low = middle + 1;
            else high = middle;
        }
        uint256 mature = low == 0 ? 0 : history[low - 1].cumulative;
        return total - mature;
    }

    function _append(Checkpoint[] storage history, uint256 assets) private {
        if (assets == 0) return;
        if (block.timestamp > type(uint64).max) revert SettlementLiquidity_InvalidTime(block.timestamp);
        uint256 count = history.length;
        uint256 total = count == 0 ? 0 : history[count - 1].cumulative;
        if (count != 0 && history[count - 1].at > block.timestamp) {
            revert SettlementLiquidity_InvalidTime(block.timestamp);
        }
        if (count != 0 && history[count - 1].at == block.timestamp) history[count - 1].cumulative = total + assets;
        else history.push(Checkpoint(uint64(block.timestamp), total + assets));
        emit IReserveManager.SettlementPrimaryRecorded(uint64(block.timestamp), assets);
    }

    function _truncate(Checkpoint[] storage history, uint256 length) private {
        // Only an already checked prefix length reaches this helper. Discarded slots remain
        // inaccessible and a future push explicitly overwrites every checkpoint field.
        assembly ("memory-safe") {
            sstore(history.slot, length)
        }
    }
}
