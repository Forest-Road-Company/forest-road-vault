// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ReserveManager} from "../ReserveManager.sol";
import {ReserveStorageLib} from "./ReserveStorageLib.sol";
import {IAccrualLifecycle} from "../interfaces/IAccrualLifecycle.sol";
import {AccrualLoans} from "./AccrualLoans.sol";
import {AccrualBook} from "./AccrualBook.sol";
import {ReserveAccrualStorageLib} from "./ReserveAccrualStorageLib.sol";
/// @notice Typed debt views and bounded coherent batches for the reserve-owned accrual book.

library ReserveAccrualViewsLib {
    using AccrualLoans for AccrualLoans.State;

    /// @notice A batch exceeds the reserve's existing 100-facility native admission bound.
    error ReserveAccrualViews_TooManyLoans(uint256 count);

    function debt(uint256 id) public view returns (bytes memory) {
        IAccrualLifecycle.Debt memory d;
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        if (!s.enabled || !s.identities[id].known) return abi.encode(d);
        AccrualLoans.Loan storage loan = s.loans.loans[id];
        (d.principal, d.interest, d.accruedThrough) = s.loans.loanFace(id, ReserveAccrualStorageLib.now64());
        d.balanceCeiling = loan.balanceCeiling;
        d.nextCapitalization = loan.nextCapitalization;
        d.maturity = loan.legalMaturity;
        d.pik = loan.pik;
        d.active = loan.active;
        d.known = true;
        return abi.encode(d);
    }

    /// @notice Separates contractual cash and PIK balances without scanning facilities or history.
    function interestLegs(uint256 id) public view returns (bytes memory) {
        IAccrualLifecycle.InterestLegs memory result;
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        if (!s.enabled || !s.identities[id].known) return abi.encode(result);
        AccrualLoans.Loan storage loan = s.loans.loans[id];
        uint256 interest;
        if (loan.mixed) {
            (result.cash, result.pik, result.accruedThrough) =
                s.loans.loanInterestLegs(id, ReserveAccrualStorageLib.now64());
            result.mixed = true;
        } else {
            (, interest, result.accruedThrough) = s.loans.loanFace(id, ReserveAccrualStorageLib.now64());
            if (loan.pik) result.pik = interest;
            else result.cash = interest;
        }
        result.known = true;
        return abi.encode(result);
    }

    /// @notice Recorded plus earned unposted native face, without enumerating facilities.

    function deployed(ReserveManager.ReserveStorage storage native, uint256 id, bool total)
        public
        view
        returns (uint256)
    {
        return total
            ? native.totalDeployedPrincipal + ReserveAccrualStorageLib.unposted()
            : native.deployed[id] + ReserveAccrualStorageLib.facilityUnposted(id);
    }

    /// @notice Unposted earned face for one facility, through the coherent portfolio frontier.
    function unpostedLoan(uint256 id) public view returns (uint256) {
        return ReserveAccrualStorageLib.facilityUnposted(id);
    }

    /// @notice Memoize the common frontier for a bounded batch, retaining exact per-loan arithmetic.
    /// @dev No transient writes are attempted from a STATICCALL. Each query observes current
    ///      state, so repayment, capitalization, checkpointing and servicing cannot leave a stale cache.
    function unpostedLoans(uint256[] calldata ids) public view returns (bytes memory) {
        if (ids.length > 100) revert ReserveAccrualViews_TooManyLoans(ids.length);
        uint256[] memory amounts = new uint256[](ids.length);
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        if (!s.enabled || ids.length == 0) return abi.encode(amounts);
        uint64 at = ReserveAccrualStorageLib.frontier(s);
        for (uint256 i; i < ids.length; ++i) {
            AccrualBook.Entry storage entry = s.loans.book.entries[ids[i]];
            if (entry.known) amounts[i] = entry.clock.value + entry.clock.rate * (at - entry.clock.at) - entry.posted;
        }
        return abi.encode(amounts);
    }

    /// @notice Native backing with a coherent delivery snapshot. Only recognition observes custody.
    function backing(ReserveManager.ReserveStorage storage native, bool recognized)
        public
        view
        returns (uint256 value)
    {
        ReserveAccrualStorageLib.State storage s = ReserveAccrualStorageLib.state();
        if (s.delivery.active) return recognized ? s.delivery.recognizedBacking : s.delivery.backing;
        value = ReserveStorageLib.backingValue(native);
        if (recognized) {
            uint256 live = native.usdcToken.balanceOf(address(this));
            uint256 shortfall =
                native.idleUSDCUnits > live ? ReserveStorageLib.normalize(native.idleUSDCUnits - live) : 0;
            value = value > shortfall ? value - shortfall : 0;
        }
    }
}
