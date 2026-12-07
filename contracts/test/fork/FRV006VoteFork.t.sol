// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

interface IFRV006Safe {
    function nonce() external view returns (uint256);
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function getTransactionHash(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address refundReceiver,
        uint256 safeNonce
    ) external view returns (bytes32);
    function approveHash(bytes32 hashToApprove) external;
    function execTransaction(
        address to,
        uint256 value,
        bytes calldata data,
        uint8 operation,
        uint256 safeTxGas,
        uint256 baseGas,
        uint256 gasPrice,
        address gasToken,
        address payable refundReceiver,
        bytes calldata signatures
    ) external payable returns (bool success);
}

interface IFRV006Governor {
    function state(uint256 proposalId) external view returns (uint8);
    function hasVoted(uint256 proposalId, address account) external view returns (bool);
    function proposalSnapshot(uint256 proposalId) external view returns (uint256);
    function proposalDeadline(uint256 proposalId) external view returns (uint256);
    function getVotes(address account, uint256 timepoint) external view returns (uint256);
    function proposalVotes(uint256 proposalId)
        external
        view
        returns (uint256 againstVotes, uint256 forVotes, uint256 abstainVotes);
}

interface IFRV006MixedInterest {
    function mixedInterestEnabled() external view returns (bool);
}

interface IFRV006Token {
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
}

interface IFRV006Vault is IFRV006Token {
    function totalAssets() external view returns (uint256);
}

interface IFRV006Reserves is IFRV006MixedInterest {
    function totalBackingValue() external view returns (uint256);
}

/// @notice Executes the exact nonce-12 FRV-006 FOR-vote package through the live Treasury Safe on a
///         disposable pinned fork at the first active voting second. Foundry impersonates two Safe
///         owners; no owner key is loaded and no mainnet transaction is broadcast.
contract FRV006VoteForkTest is Test {
    string private constant BUILDER_PATH = "../handoff/governance/FRV-006/FRV_006_VOTE_SAFE_IMPORT.json";

    uint256 private constant FORK_BLOCK = 26_081_654;
    uint256 private constant FORK_TIMESTAMP = 1_790_667_215;
    bytes32 private constant FORK_PARENT_HASH = 0x3c4594adbc8881ccad16f24d38034bc4d622e7ec582312ff43e9611ce9c62f6b;
    bytes32 private constant BUILDER_SHA256 = 0xc9e8a8fbfe7a37cc1983df1c6688289fc89f1a59801d1daf42edca1107a1e2f2;
    bytes32 private constant EXPECTED_SAFE_TX_HASH = 0xa9e245806ad715b76032b8f5af0f79c14d1538a575e16ed42db1782d73fe7855;
    uint256 private constant PROPOSAL_ID = 0xca0c08a60f5fa11a851abf43e254cfa798f02f71958bca39ac66525f9fc6e79b;
    uint256 private constant VOTE_START = 1_790_752_247;
    uint256 private constant VOTE_DEADLINE = 1_790_925_047;
    uint256 private constant VOTING_WEIGHT = 1_000_000_000e18;
    uint256 private constant SAFE_NONCE = 12;

    address private constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;
    address private constant GOVERNOR = 0x6CBb4Ca6769dD4B57F51d1E62a000110B7fD2D1B;
    address private constant USD_FR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address private constant PAYOUT_REGISTRY = 0x1f9491817a039A0Cc9781994F7B9E507ebAee062;
    address private constant WATERFALL = 0xED7F98103Ef13D27D572Cb4b790e6cf54C27b063;
    address private constant DEFAULT_MANAGER = 0xD08Fa0Dc72232C9cf5C8c6A0C4ED9E0074037263;
    address private constant CLAIM_BRIDGE = 0x37B71Fec40B5dD04F29C5698B4112eF2Ad0c980e;
    bytes32 private constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    bool private forkReady;

    modifier onFork() {
        vm.skip(!forkReady);
        _;
    }

    function setUp() public {
        string memory rpc = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, FORK_BLOCK);
        assertEq(block.number, FORK_BLOCK, "fork block drift");
        assertEq(block.timestamp, FORK_TIMESTAMP, "fork timestamp drift");
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");
        forkReady = true;
    }

    function test_exactSafePackageCastsOnlyTheFRV006ForVoteWithoutActivatingMixedInterest() public onFork {
        (address target, bytes memory data) = _reviewedPackage();
        IFRV006Safe safe = IFRV006Safe(TREASURY_SAFE);
        IFRV006Governor governor = IFRV006Governor(GOVERNOR);
        _assertPinnedPendingState(safe, governor);

        vm.warp(VOTE_START + 1);
        assertEq(governor.state(PROPOSAL_ID), 1, "FRV-006 did not become Active at its first active second");
        assertEq(governor.getVotes(TREASURY_SAFE, VOTE_START), VOTING_WEIGHT, "snapshot voting weight drifted");

        bytes32 financialBefore = _financialStateHash();
        _executeVote(safe, target, data);
        _assertPostVoteState(safe, governor, financialBefore);
    }

    function _reviewedPackage() private view returns (address target, bytes memory data) {
        string memory json = vm.readFile(BUILDER_PATH);
        assertEq(sha256(bytes(json)), BUILDER_SHA256, "reviewed Safe builder bytes drifted");
        target = vm.parseJsonAddress(json, ".transactions[0].to");
        data = vm.parseJsonBytes(json, ".transactions[0].data");
        string memory value = vm.parseJsonString(json, ".transactions[0].value");
        assertEq(target, GOVERNOR, "Safe package targets another contract");
        assertEq(value, "0", "Safe package moves native value");
        assertEq(
            data,
            abi.encodeWithSignature("castVote(uint256,uint8)", PROPOSAL_ID, uint8(1)),
            "Safe package is not the reviewed FRV-006 FOR vote"
        );
    }

    function _assertPinnedPendingState(IFRV006Safe safe, IFRV006Governor governor) private view {
        assertEq(safe.nonce(), SAFE_NONCE, "Treasury Safe nonce drifted");
        assertEq(safe.getThreshold(), 2, "Treasury Safe threshold drifted");
        assertEq(governor.state(PROPOSAL_ID), 0, "FRV-006 is not Pending at the pinned block");
        assertEq(governor.proposalSnapshot(PROPOSAL_ID), VOTE_START, "FRV-006 snapshot drifted");
        assertEq(governor.proposalDeadline(PROPOSAL_ID), VOTE_DEADLINE, "FRV-006 deadline drifted");
        assertFalse(governor.hasVoted(PROPOSAL_ID, TREASURY_SAFE), "Treasury Safe already voted");
        assertFalse(IFRV006MixedInterest(CLAIM_BRIDGE).mixedInterestEnabled(), "ClaimBridge already enabled");
        assertFalse(IFRV006MixedInterest(RESERVES).mixedInterestEnabled(), "ReserveManager already enabled");
        (uint256 againstBefore, uint256 forBefore, uint256 abstainBefore) = governor.proposalVotes(PROPOSAL_ID);
        assertEq(againstBefore, 0, "unexpected Against votes before rehearsal");
        assertEq(forBefore, 0, "unexpected For votes before rehearsal");
        assertEq(abstainBefore, 0, "unexpected Abstain votes before rehearsal");
    }

    function _executeVote(IFRV006Safe safe, address target, bytes memory data) private {
        bytes32 safeTransactionHash =
            safe.getTransactionHash(target, 0, data, 0, 0, 0, 0, address(0), address(0), SAFE_NONCE);
        assertEq(safeTransactionHash, EXPECTED_SAFE_TX_HASH, "Safe transaction hash drifted");

        address[] memory owners = safe.getOwners();
        assertEq(owners.length, 4, "Treasury Safe owner count drifted");
        (address first, address second) = owners[0] < owners[1] ? (owners[0], owners[1]) : (owners[1], owners[0]);
        vm.prank(first);
        safe.approveHash(safeTransactionHash);
        vm.prank(second);
        safe.approveHash(safeTransactionHash);
        bytes memory signatures = abi.encodePacked(
            bytes32(uint256(uint160(first))),
            bytes32(0),
            uint8(1),
            bytes32(uint256(uint160(second))),
            bytes32(0),
            uint8(1)
        );

        assertTrue(
            safe.execTransaction(target, 0, data, 0, 0, 0, 0, address(0), payable(address(0)), signatures),
            "Treasury Safe refused the reviewed FRV-006 vote"
        );
    }

    function _assertPostVoteState(IFRV006Safe safe, IFRV006Governor governor, bytes32 financialBefore) private view {
        assertEq(safe.nonce(), SAFE_NONCE + 1, "Safe nonce did not advance exactly once");
        assertTrue(governor.hasVoted(PROPOSAL_ID, TREASURY_SAFE), "Treasury Safe vote was not recorded");
        (uint256 againstAfter, uint256 forAfter, uint256 abstainAfter) = governor.proposalVotes(PROPOSAL_ID);
        assertEq(againstAfter, 0, "Against votes changed");
        assertEq(forAfter, VOTING_WEIGHT, "FOR vote weight mismatch");
        assertEq(abstainAfter, 0, "Abstain votes changed");
        assertEq(governor.state(PROPOSAL_ID), 1, "voting changed FRV-006 out of Active state");
        assertFalse(IFRV006MixedInterest(CLAIM_BRIDGE).mixedInterestEnabled(), "vote activated ClaimBridge");
        assertFalse(IFRV006MixedInterest(RESERVES).mixedInterestEnabled(), "vote activated ReserveManager");
        assertEq(_financialStateHash(), financialBefore, "FRV-006 vote changed protocol financial state");
    }

    function _financialStateHash() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                IFRV006Token(USD_FR).totalSupply(),
                IFRV006Vault(SUSD_FR).totalSupply(),
                IFRV006Vault(SUSD_FR).totalAssets(),
                IFRV006Reserves(RESERVES).totalBackingValue(),
                IFRV006Token(USD_FR).balanceOf(TREASURY_SAFE),
                IFRV006MixedInterest(CLAIM_BRIDGE).mixedInterestEnabled(),
                IFRV006MixedInterest(RESERVES).mixedInterestEnabled(),
                vm.load(PAYOUT_REGISTRY, IMPLEMENTATION_SLOT),
                vm.load(RESERVES, IMPLEMENTATION_SLOT),
                vm.load(WATERFALL, IMPLEMENTATION_SLOT),
                vm.load(DEFAULT_MANAGER, IMPLEMENTATION_SLOT),
                vm.load(CLAIM_BRIDGE, IMPLEMENTATION_SLOT)
            )
        );
    }
}
