// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IImpairmentSource} from "./interfaces/IImpairmentSource.sol";

interface IAssessedBaseSource is IImpairmentSource {
    /// @notice Conservative credit book to which this assessment currently refers.
    function baseSource() external view returns (address);
}

/// @notice Prices every sUSDfr exit at the zero-recovery senior mark while retaining
///         an independently assessed performance-fee mark where it is safe to do so.
/// @dev An immutable adapter for sUSDfr.setImpairmentSource. It does not change the
///      existing assessment proxy or grant a new role. If governance repoints the
///      assessment to another base, fee accounting falls back to this base; exits
///      continue to read this base directly. No funds or approvals are held here.
contract ConservativeExitImpairmentSource is IImpairmentSource {
    /// @notice Permanent conservative credit book used for every exit mark.
    IImpairmentSource public immutable base;
    /// @notice Assessment source used only for this book's performance-fee mark.
    IAssessedBaseSource public immutable assessed;

    /// @notice Both configured sources must be deployed contracts.
    error ConservativeExit_ZeroOrCodelessSource();
    /// @notice The assessment is bound to a different conservative credit book.
    /// @param expected The configured conservative source.
    /// @param actual The assessment's reported base source.
    error ConservativeExit_AssessmentBaseMismatch(address expected, address actual);

    /// @notice Binds immutable conservative and assessed source contracts for this vault.
    /// @param base_ The manager supplying the conservative senior and gross fee marks.
    /// @param assessed_ The existing assessment source, initially bound to base_.
    constructor(address base_, address assessed_) {
        if (base_ == address(0) || assessed_ == address(0) || base_.code.length == 0 || assessed_.code.length == 0) {
            revert ConservativeExit_ZeroOrCodelessSource();
        }
        address actual = IAssessedBaseSource(assessed_).baseSource();
        if (actual != base_) revert ConservativeExit_AssessmentBaseMismatch(base_, actual);
        base = IImpairmentSource(base_);
        assessed = IAssessedBaseSource(assessed_);
    }

    /// @inheritdoc IImpairmentSource
    function unresolvedPastDueExposure() external view returns (uint256) {
        return base.unresolvedPastDueExposure();
    }

    /// @inheritdoc IImpairmentSource
    function pendingSeniorImpairment() external view returns (uint256) {
        return base.pendingSeniorImpairment();
    }

    /// @inheritdoc IImpairmentSource
    function performanceFeeImpairment() external view returns (uint256) {
        uint256 conservative = base.pendingSeniorImpairment();
        uint256 fee = base.performanceFeeImpairment();
        // A deliberately repointed assessment no longer belongs to this vault's credit
        // book. An unreadable assessment fails loudly, as does the original fee source.
        if (assessed.baseSource() == address(base)) fee = assessed.performanceFeeImpairment();
        return fee < conservative ? conservative : fee;
    }
}
