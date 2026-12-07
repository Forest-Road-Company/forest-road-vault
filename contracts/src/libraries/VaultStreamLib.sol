// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SUSDfr} from "../sUSDfr.sol";
import {Config} from "./Config.sol";
/// @notice Original bounded realized-yield stream math and mutations, linked for runtime headroom.
/// @dev The vault retains every role, reentrancy, operation-lock and fee checkpoint guard.

library VaultStreamLib {
    /// @notice Linear remainder on the unchanged absolute stream deadline.
    function unvested(SUSDfr.SUSDfrStorage storage $) public view returns (uint256) {
        uint256 amount = $.vestingAmount;
        if ($.yieldVestingPeriod == 0 || amount == 0) return 0;
        uint256 end = streamEnd($);
        uint256 start = $.lastYieldAt;
        if (block.timestamp >= end || end <= start) return 0;
        uint256 period = end - start;
        uint256 remaining = end - block.timestamp;
        // rounds DOWN, so vesting errs slightly FAST - never withholds more than it should
        return Math.mulDiv(amount, remaining, period, Math.Rounding.Floor);
    }
    /// @notice Upgrade-safe legacy fallback for pre-deadline proxies.

    function streamEnd(SUSDfr.SUSDfrStorage storage $) public view returns (uint64) {
        uint64 end = $.vestingEndsAt;
        if (end != 0) return end;
        if ($.vestingAmount == 0 || $.yieldVestingPeriod == 0) return 0;
        return uint64(uint256($.lastYieldAt) + uint256($.yieldVestingPeriod));
    }
    /// @notice Existing physical-balance cap; only already-delivered yield is released.

    function cap(SUSDfr.SUSDfrStorage storage $, address token, uint256 supply, uint256 pendingOutflow)
        public
        returns (uint256 instantlyRecognized)
    {
        uint256 pending = unvested($);
        if (pending == 0) return 0;
        uint64 deadline = streamEnd($);

        uint256 retained;
        if ($.yieldVestingPeriod != 0 && supply != 0) {
            uint256 held = IERC20(token).balanceOf(address(this));
            held = held > pendingOutflow ? held - pendingOutflow : 0;
            uint256 k = Config.SUSDFR_MAX_STRANDED_YIELD_RATIO;
            retained = held / (k + 1);
            if (pending <= retained) return 0; // already inside the boundary - nothing to do
        }

        $.vestingAmount = retained;
        $.lastYieldAt = uint64(block.timestamp);
        $.vestingEndsAt = retained == 0 ? 0 : deadline;
        instantlyRecognized = pending - retained;
        emit SUSDfr.YieldInstantlyRecognized(instantlyRecognized);
    }
    /// @notice Original post-delivery rollover under the host's existing yield lock.

    function notify(SUSDfr.SUSDfrStorage storage $, address token, uint256 supply, uint256 amount) public {
        if (amount != 0 && $.yieldVestingPeriod != 0) {
            uint256 pending = unvested($); // MUST be read before the fields are overwritten
            uint64 oldEnd = streamEnd($);
            uint64 proposedEnd = uint64(block.timestamp + $.yieldVestingPeriod);
            uint64 deadline = pending != 0 && oldEnd > block.timestamp && oldEnd < proposedEnd ? oldEnd : proposedEnd;
            $.vestingAmount = pending + amount;
            $.lastYieldAt = uint64(block.timestamp);
            $.vestingEndsAt = deadline;
            // One shared boundary rule for inflow and outflow (see `_capStreamToBase`): it caps
            // the stream against the post-delivery balance and recognizes any excess at once,
            // emitting `YieldInstantlyRecognized`. `YieldStreamStarted` therefore reports the
            // stream actually retained.
            cap($, token, supply, 0);
            emit SUSDfr.YieldStreamStarted(amount, $.vestingAmount, $.yieldVestingPeriod);
            emit SUSDfr.YieldStreamDeadlineSet($.vestingEndsAt);
        }
    }
    /// @notice Crystallizes the old remainder without ever extending its deadline.

    function setPeriod(SUSDfr.SUSDfrStorage storage $, uint64 period) public {
        // MUST be read against the OLD period, before the write below
        uint256 pending = unvested($);
        uint64 oldEnd = streamEnd($);
        $.lastYieldAt = uint64(block.timestamp);
        $.yieldVestingPeriod = period;
        if (period == 0 || pending == 0) {
            $.vestingAmount = 0;
            $.vestingEndsAt = 0;
        } else {
            uint64 proposedEnd = uint64(block.timestamp + period);
            $.vestingAmount = pending;
            $.vestingEndsAt = oldEnd > block.timestamp && oldEnd < proposedEnd ? oldEnd : proposedEnd;
        }
        // the crystallized stream is a state transition in its own right (CLAUDE.md section 3.1):
        // nothing newly delivered, `pending` re-based to start now under the new window
        emit SUSDfr.YieldStreamStarted(0, pending, period);
        emit SUSDfr.YieldVestingPeriodSet(period);
        emit SUSDfr.YieldStreamDeadlineSet($.vestingEndsAt);
    }
}
