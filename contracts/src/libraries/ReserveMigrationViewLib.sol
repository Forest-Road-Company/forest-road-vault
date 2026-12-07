// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {IAccrualMigration} from "../interfaces/IAccrualMigration.sol";
import {ReserveAccrualStorageLib} from "./ReserveAccrualStorageLib.sol";

/// @title ReserveMigrationViewLib
/// @notice Read-only encoding of the bounded continuous-accrual import session.
library ReserveMigrationViewLib {
    /// @notice Compiler-encoded preparation status, forwarded by the host's view-only return helper.
    function progressData() public view returns (bytes memory) {
        ReserveAccrualStorageLib.Migration storage m = ReserveAccrualStorageLib.state().migration;
        return abi.encode(
            IAccrualMigration.Progress({
                nonce: m.nonce,
                sessionKey: m.sessionKey,
                cutoff: m.cutoff,
                expected: m.expected,
                imported: m.imported,
                originalFace: m.originalFace,
                importedOriginalFace: m.importedOriginalFace,
                nextFacilityId: m.imported < m.expected ? m.facilityIds[m.imported] : 0,
                active: m.active
            })
        );
    }
}
