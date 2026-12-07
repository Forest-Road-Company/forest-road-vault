// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ILMVReleaseHistoryMonitor} from "../../src/interfaces/ILMVReleaseHistoryMonitor.sol";
import {LMVHistoryFixture} from "./LMVHistoryFixture.sol";

/// @notice Independent history model for the fully governed path (adopted from audit round 4, VD-01 bounds).
/// @dev Unlike LMVForkHistory it does NOT install the preliminary itself: it seeds the canonical prefix at
///      the fork pin, keeps modelling every cash and protection event while the preliminary passes the real
///      Governor and Timelock, and only then binds the monitor genesis. Monitor counters are compared to
///      post-genesis events only; protection and cash lots cover the whole history (prefix, pre-genesis and
///      post-genesis), exactly as tools/lmv/history.py does. Never a production history producer.
library LMVGovernedForkHistory {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant RESERVE = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address private constant MANAGER = 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263;
    address private constant USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    bytes32 private constant SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 private constant TRANSFER = keccak256("Transfer(address,address,uint256)");
    bytes32 private constant ROUNDING =
        keccak256("AccrualRoundingAllocated(uint256,uint64,uint256,uint256,uint256,uint256,uint256,uint256,uint256)");
    bytes32 private constant LOSS = keccak256("LossRealized(uint256,uint256,uint256,uint256,uint256,uint256)");
    bytes32 private constant RELEASE = keccak256("USDCReleased(address,uint256)");
    bytes32 private constant DEPLOYMENT = keccak256("PrincipalDeployed(uint256,uint256)");
    bytes32 private constant WRITEDOWN = keccak256("IdleUSDCWrittenDown(uint256,uint256)");
    uint256 private constant COOLDOWN = 21 days;

    struct Lot {
        uint256 at;
        uint256 assets;
    }

    struct State {
        bool seeded;
        bool active;
        bool frozen;
        address legacyImplementation;
        address monitorImplementation;
        bytes32 prefixEvidence;
        uint256 prefixProtection;
        uint256 preRounding;
        uint256 preLosses;
        uint256 preOutflows;
        uint256 protectedRounding;
        uint256 protectedLosses;
        uint256 outflows;
        uint256 physicalAtSeed;
        uint256 physicalIn;
        uint256 physicalOut;
        uint256 recordedPhysicalOut;
        uint256 eventCount;
        Lot[] lots;
    }

    struct Record {
        string canonical;
        bytes32 evidence;
        uint256 qualified;
        uint256 selected;
        uint256 protection;
    }

    function _read(address target, string memory signature) private view returns (uint256) {
        (bool ok, bytes memory data) = target.staticcall(abi.encodeWithSignature(signature));
        require(ok && data.length == 32, "governed history: malformed book read");
        return abi.decode(data, (uint256));
    }

    /// @notice Seed the canonical legacy prefix at the original fork pin; the reserve is still the deployed one.
    function seed(State storage s) internal {
        require(!s.seeded, "governed history already seeded");
        string memory prefix = VM.envString("LMV_HISTORY_RECORD");
        s.prefixEvidence = VM.envBytes32("LMV_HISTORY_EVIDENCE");
        require(keccak256(bytes(prefix)) == s.prefixEvidence, "governed history prefix commitment");
        require(
            VM.parseJsonUint(prefix, ".blockNumber") == block.number
                && VM.parseJsonUint(prefix, ".blockTimestamp") == block.timestamp
                && VM.parseJsonUint(prefix, ".recordedIdleAssets") == _read(RESERVE, "idleReserve()"),
            "governed history prefix pin"
        );
        int256[] memory amounts = abi.decode(VM.parseJson(prefix, ".cashMovements[*].assets"), (int256[]));
        uint256[] memory times = abi.decode(VM.parseJson(prefix, ".cashMovements[*].at"), (uint256[]));
        require(amounts.length == times.length, "governed history cash columns");
        for (uint256 i; i < amounts.length; ++i) {
            _cash(s, times[i], amounts[i]);
        }
        require(
            qualified(s) == VM.parseJsonUint(prefix, ".qualifiedHistoricalOpeningAssets"),
            "governed history prefix replay"
        );
        s.prefixProtection = VM.parseJsonUint(prefix, ".protectedCapital");
        s.legacyImplementation = address(uint160(uint256(VM.load(RESERVE, SLOT))));
        s.physicalAtSeed = IERC20(USDC).balanceOf(RESERVE);
        s.seeded = true;
        VM.recordLogs();
    }

    /// @notice Bind the monitor genesis only after the real governed preliminary executed.
    function activate(State storage s) internal {
        observe(s); // everything up to and including the genesis transaction is pre-genesis history
        address impl = address(uint160(uint256(VM.load(RESERVE, SLOT))));
        require(impl != s.legacyImplementation, "governed history: preliminary not executed");
        ILMVReleaseHistoryMonitor.Observation memory m = ILMVReleaseHistoryMonitor(RESERVE).releaseHistoryMonitor();
        require(m.enabled && m.cashOutflows == 0 && m.protectedRounding == 0, "governed history: genesis not fresh");
        s.monitorImplementation = impl;
        s.active = true;
    }

    function _cash(State storage s, uint256 at, int256 assets) private {
        if (assets >= 0) {
            if (assets != 0) s.lots.push(Lot(at, uint256(assets)));
            return;
        }
        uint256 remaining = uint256(-assets);
        for (uint256 i = s.lots.length; i > 0 && remaining != 0;) {
            Lot storage lot = s.lots[--i];
            if (lot.at + COOLDOWN <= at) break;
            uint256 taken = remaining < lot.assets ? remaining : lot.assets;
            lot.assets -= taken;
            remaining -= taken;
        }
    }

    /// @notice Flush recorded logs into the model (call before every time advance).
    function observe(State storage s) internal {
        if (!s.seeded || s.frozen) return;
        address impl = address(uint160(uint256(VM.load(RESERVE, SLOT))));
        if (s.active && impl != s.monitorImplementation) {
            s.frozen = true; // the final release replaced the monitored reserve; the legacy history is closed
            return;
        }
        Vm.Log[] memory logs = VM.getRecordedLogs();
        VM.recordLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory row = logs[i];
            if (row.topics.length == 0) continue;
            bytes32 event_ = row.topics[0];
            if (row.emitter == USDC && event_ == TRANSFER) {
                address from = address(uint160(uint256(row.topics[1])));
                address to = address(uint160(uint256(row.topics[2])));
                uint256 units = abi.decode(row.data, (uint256));
                if (to == RESERVE && from != RESERVE) {
                    s.physicalIn += units;
                    _cash(s, block.timestamp, int256(units * 1e12));
                }
                if (from == RESERVE && to != RESERVE) s.physicalOut += units;
            } else if (row.emitter == RESERVE && event_ == ROUNDING) {
                (uint256 total, uint256 prepaid, uint256 curator, uint256 backstop, uint256 senior, uint256 unabsorbed,)
                = abi.decode(row.data, (uint256, uint256, uint256, uint256, uint256, uint256, uint256));
                require(
                    prepaid + curator + backstop + senior + unabsorbed == total, "governed history rounding allocation"
                );
                if (s.active) s.protectedRounding += prepaid + curator + backstop;
                else s.preRounding += prepaid + curator + backstop;
                ++s.eventCount;
            } else if (row.emitter == MANAGER && event_ == LOSS) {
                (uint256 total,,, uint256 senior) = abi.decode(row.data, (uint256, uint256, uint256, uint256));
                if (s.active) s.protectedLosses += total - senior;
                else s.preLosses += total - senior;
                ++s.eventCount;
            } else if (row.emitter == RESERVE && (event_ == RELEASE || event_ == DEPLOYMENT || event_ == WRITEDOWN)) {
                uint256 assets;
                if (event_ == WRITEDOWN) {
                    (assets,) = abi.decode(row.data, (uint256, uint256));
                } else {
                    assets = abi.decode(row.data, (uint256));
                    if (event_ == RELEASE) assets *= 1e12;
                    s.recordedPhysicalOut += assets;
                }
                if (s.active) s.outflows += assets;
                else s.preOutflows += assets;
                _cash(s, block.timestamp, -int256(assets));
                ++s.eventCount;
            }
        }
        if (s.active) {
            ILMVReleaseHistoryMonitor.Observation memory monitor =
                ILMVReleaseHistoryMonitor(RESERVE).releaseHistoryMonitor();
            require(
                monitor.protectedRounding == s.protectedRounding && monitor.cashOutflows == s.outflows,
                "governed history: independent event/counter mismatch"
            );
        }
        require(
            s.physicalAtSeed + s.physicalIn - s.physicalOut == IERC20(USDC).balanceOf(RESERVE)
                && s.recordedPhysicalOut <= s.physicalOut * 1e12,
            "governed history: physical cash mismatch"
        );
    }

    /// @notice Independent linear-LIFO lot model: idle less unseasoned lots at the current time.
    function qualified(State storage s) internal view returns (uint256) {
        uint256 pending;
        for (uint256 i; i < s.lots.length; ++i) {
            if (s.lots[i].at + COOLDOWN > block.timestamp) pending += s.lots[i].assets;
        }
        uint256 idle = _read(RESERVE, "idleReserve()");
        return idle > pending ? idle - pending : 0;
    }

    /// @notice Total historical protection a fresh history.py run would compute at this block.
    function freshProtection(State storage s) internal view returns (uint256) {
        return s.prefixProtection + s.preRounding + s.preLosses + s.protectedRounding + s.protectedLosses;
    }

    function record(State storage s, uint256 requested) internal returns (Record memory r) {
        observe(s);
        require(s.active && !s.frozen, "governed history: monitor not active");
        r.qualified = qualified(s);
        uint256 idle = _read(RESERVE, "idleReserve()");
        uint256 buffered = idle > 50_000e18 ? idle - 50_000e18 : 0;
        r.selected = requested < r.qualified ? requested : r.qualified;
        if (r.selected > buffered) r.selected = buffered;
        r.protection = freshProtection(s);
        string memory json = LMVHistoryFixture.record(
            _read(MANAGER, "impairmentRevision()"),
            r.protection,
            r.qualified,
            r.selected,
            idle,
            ILMVReleaseHistoryMonitor(RESERVE).releaseHistoryMonitor()
        );
        VM.serializeJson("governed-modeled-history", json);
        VM.serializeString("governed-modeled-history", "historyPurpose", "owned-fork-governed-preliminary-model");
        VM.serializeBytes32("governed-modeled-history", "canonicalPrefixEvidence", s.prefixEvidence);
        r.canonical = VM.serializeUint("governed-modeled-history", "independentEvents", s.eventCount);
        r.evidence = keccak256(bytes(r.canonical));
    }
}
