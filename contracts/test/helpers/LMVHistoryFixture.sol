// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Vm} from "forge-std/Vm.sol";
import {ILMVReleaseHistoryMonitor} from "../../src/interfaces/ILMVReleaseHistoryMonitor.sol";

/// @notice Synthetic committed records for local preparation tests; no canonical-chain claim.
library LMVHistoryFixture {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function record(uint256 revision, uint256 protection, uint256 qualified, uint256 selected, uint256 idle)
        internal
        returns (string memory)
    {
        ILMVReleaseHistoryMonitor.Observation memory monitor = ILMVReleaseHistoryMonitor.Observation({
            version: keccak256("frv-lmv-release-history-monitor-v1"),
            evidenceHash: keccak256("synthetic monitor"),
            initializedBlock: 1,
            initializedAt: 1,
            enabled: true,
            protectedRounding: 0,
            cashOutflows: 0
        });
        return record(revision, protection, qualified, selected, idle, monitor);
    }

    function record(
        uint256 revision,
        uint256 protection,
        uint256 qualified,
        uint256 selected,
        uint256 idle,
        ILMVReleaseHistoryMonitor.Observation memory monitor
    ) internal returns (string memory) {
        string memory key = "synthetic-lmv-history";
        VM.serializeString(key, "schema", "frv-lmv-history-v2");
        VM.serializeString(key, "historyPurpose", "synthetic-test");
        VM.serializeUint(key, "chainId", 1);
        VM.serializeAddress(key, "manager", 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263);
        VM.serializeAddress(key, "reserve", 0x8317736611B542DDb4A820fE344b621A904BdD48);
        VM.serializeUint(key, "blockNumber", block.number);
        VM.serializeUint(key, "blockTimestamp", block.timestamp);
        VM.serializeBytes32(key, "blockHash", keccak256("synthetic history pin"));
        VM.serializeUint(key, "impairmentRevision", revision);
        VM.serializeUint(key, "protectedCapital", protection);
        VM.serializeUint(key, "qualifiedHistoricalOpeningAssets", qualified);
        VM.serializeUint(key, "selectedOpeningAssets", selected);
        VM.serializeUint(key, "recordedIdleAssets", idle);
        VM.serializeUint(key, "openingBufferAssets", 50_000e18);
        VM.serializeBool(key, "openingReconciled", true);
        VM.serializeBool(key, "cashConservationReconciled", true);
        bytes memory outer = bytes(VM.serializeBool(key, "monitorReconciled", true));
        string memory mon = "synthetic-lmv-monitor";
        VM.serializeBytes32(mon, "version", monitor.version);
        VM.serializeBytes32(mon, "evidenceHash", monitor.evidenceHash);
        VM.serializeUint(mon, "initializedBlock", monitor.initializedBlock);
        VM.serializeUint(mon, "initializedAt", monitor.initializedAt);
        VM.serializeBool(mon, "enabled", monitor.enabled);
        VM.serializeUint(mon, "protectedRounding", monitor.protectedRounding);
        string memory observation = VM.serializeUint(mon, "cashOutflows", monitor.cashOutflows);
        // This pinned Vm exposes the two-argument whole-object serializer only.
        // Append the actual object rather than serializing it as an escaped string.
        require(outer.length > 1 && outer[outer.length - 1] == bytes1("}"), "history fixture object");
        assembly ("memory-safe") {
            mstore(outer, sub(mload(outer), 1))
        }
        return string.concat(string(outer), ',"releaseMonitor":', observation, _proofs(revision, idle), "}");
    }

    /// @dev JH-03: the conservation, origin and protection-counter proofs the reader requires,
    ///      synthetic but internally consistent with the record's idle and revision.
    function _proofs(uint256 revision, uint256 idle) private returns (string memory) {
        string memory origin = "synthetic-lmv-origin";
        VM.serializeUint(origin, "firstBlock", 26_006_832);
        VM.serializeBool(origin, "preDeployment", true);
        VM.serializeBool(origin, "reserveCodeAbsent", true);
        VM.serializeBool(origin, "managerCodeAbsent", true);
        string memory originJson = VM.serializeUint(origin, "physicalUSDCUnits", 0);
        string memory cash = "synthetic-lmv-cash";
        VM.serializeUint(cash, "logPhysicalAssets", idle);
        VM.serializeUint(cash, "physicalAssets", idle);
        VM.serializeUint(cash, "logRecordedIdleAssets", idle);
        VM.serializeUint(cash, "recordedIdleAssets", idle);
        string memory cashJson = VM.serializeUint(cash, "unrecordedSurplusAssets", 0);
        string memory checks = "synthetic-lmv-protection-checks";
        VM.serializeUint(checks, "impairmentRevision", revision);
        string memory checksJson = VM.serializeUint(checks, "revisionEvents", revision);
        return string.concat(
            ',"historyOrigin":', originJson, ',"cashConservation":', cashJson, ',"protectionCounterChecks":', checksJson
        );
    }
}
