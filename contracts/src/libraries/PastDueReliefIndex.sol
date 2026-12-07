// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Config} from "./Config.sol";

/// @notice Exact timestamp moments for outstanding recorded past-due payment episodes.
/// @dev Epochs are longer than the relief window. A read visits at most two epochs and
///      42 Fenwick nodes, regardless of the number of historical or current loans.
///      Packed amounts admit over five quadrillion USDfr per class/epoch. Exceeding
///      that representational limit conservatively disables relief for that epoch;
///      it never prevents a protective mark or drops exposure from the gross book.
library PastDueReliefIndex {
    uint256 internal constant WIDTH = 1 << 21;
    uint256 internal constant MAX_FACE = type(uint112).max;

    struct Totals {
        uint112 face;
        uint144 moment;
    }

    struct Episode {
        uint112 face;
        uint64 startedAt;
        uint8 classId;
        bool known;
        bool enrolled;
    }

    /// @dev LAYOUT-FROZEN: embedded in the relief namespace before later live fields.
    struct Book {
        mapping(uint256 classId => mapping(uint256 epoch => mapping(uint256 index => Totals))) trees;
        mapping(uint256 classId => mapping(uint256 epoch => bool)) fullWeight;
        mapping(uint256 facilityId => Episode) episodes;
    }

    /// @notice A representational bound was reached; the affected epoch receives full weight.
    /// @param classId The collateral class whose recorded index reached capacity.
    /// @param epoch The affected timestamp epoch.
    event ReliefEpochFullWeight(uint256 indexed classId, uint256 indexed epoch);

    /// @notice Enrolls only a newly marked episode, retaining the manager's persistent clock.
    function open(Book storage self, uint256 id, uint256 classId, uint64 startedAt, uint256 face) internal {
        self.episodes[id] = Episode(0, startedAt, uint8(classId), true, true);
        replace(self, id, face);
    }

    /// @notice Reconciles recorded face; an old, unindexed proxy mark stays fully weighted.
    function replace(Book storage self, uint256 id, uint256 face) internal {
        Episode storage e = self.episodes[id];
        if (!e.known || !e.enrolled) return;
        uint256 epoch = uint256(e.startedAt) / WIDTH;
        if (e.startedAt == 0 || block.timestamp - uint256(e.startedAt) >= Config.DEFAULT_REDEEM_COOLDOWN) {
            e.enrolled = false;
            return;
        }
        if (self.fullWeight[e.classId][epoch]) {
            e.enrolled = false;
            return;
        }
        uint256 offset = uint256(e.startedAt) % WIDTH;
        _change(self, e.classId, epoch, offset, e.face, false);
        uint256 standing = self.trees[e.classId][epoch][WIDTH].face;
        if (face > MAX_FACE - standing) {
            self.fullWeight[e.classId][epoch] = true;
            e.enrolled = false;
            emit ReliefEpochFullWeight(e.classId, epoch);
            return;
        }
        _change(self, e.classId, epoch, offset, face, true);
        e.face = uint112(face);
    }

    /// @notice Releases one episode. Historical expired tree rows need no sweep or deletion.
    function close(Book storage self, uint256 id) internal {
        replace(self, id, 0);
        delete self.episodes[id];
    }

    /// @notice Facility's remaining relief seconds, or zero for an unindexed/full-weight episode.
    function remaining(Book storage self, uint256 id) internal view returns (uint256 secondsLeft) {
        Episode memory e = self.episodes[id];
        if (!e.known || !e.enrolled || e.startedAt == 0 || self.fullWeight[e.classId][uint256(e.startedAt) / WIDTH]) {
            return 0;
        }
        uint256 age = block.timestamp - uint256(e.startedAt);
        if (age < Config.DEFAULT_REDEEM_COOLDOWN) secondsLeft = Config.DEFAULT_REDEEM_COOLDOWN - age;
    }

    /// @notice Sum of recorded face times each episode's own remaining relief seconds.
    function reliefSeconds(Book storage self, uint256 classId) internal view returns (uint256 result) {
        uint256 now_ = block.timestamp;
        uint256 ramp = Config.DEFAULT_REDEEM_COOLDOWN;
        uint256 first = (now_ > ramp ? now_ - ramp : 0) / WIDTH;
        uint256 last = now_ / WIDTH;
        for (uint256 epoch = first; epoch <= last; ++epoch) {
            if (self.fullWeight[classId][epoch]) continue;
            uint256 base = epoch * WIDTH;
            uint256 low = now_ > base + ramp ? now_ - base - ramp : 0;
            uint256 high = now_ - base;
            if (high >= WIDTH) high = WIDTH - 1;
            (uint256 face, uint256 moment) = _prefix(self, classId, epoch, high + 1);
            if (low != 0) {
                (uint256 beforeFace, uint256 beforeMoment) = _prefix(self, classId, epoch, low);
                face -= beforeFace;
                moment -= beforeMoment;
            }
            uint256 elapsedFromBase = now_ - base;
            result += elapsedFromBase <= ramp
                ? face * (ramp - elapsedFromBase) + moment
                : moment - face * (elapsedFromBase - ramp);
        }
    }

    function _change(Book storage self, uint256 classId, uint256 epoch, uint256 offset, uint256 face, bool add)
        private
    {
        if (face == 0) return;
        uint256 moment = face * offset;
        for (uint256 index = offset + 1; index <= WIDTH; index += index & (~index + 1)) {
            Totals memory t = self.trees[classId][epoch][index];
            self.trees[classId][epoch][index] = add
                ? Totals(uint112(uint256(t.face) + face), uint144(uint256(t.moment) + moment))
                : Totals(uint112(uint256(t.face) - face), uint144(uint256(t.moment) - moment));
        }
    }

    function _prefix(Book storage self, uint256 classId, uint256 epoch, uint256 count)
        private
        view
        returns (uint256 face, uint256 moment)
    {
        while (count != 0) {
            Totals memory t = self.trees[classId][epoch][count];
            face += t.face;
            moment += t.moment;
            count &= count - 1;
        }
    }
}
