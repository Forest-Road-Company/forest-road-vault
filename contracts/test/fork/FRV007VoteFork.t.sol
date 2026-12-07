// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";

interface IFRV007Safe {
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

interface IFRV007Governor {
    function state(uint256 proposalId) external view returns (uint8);
    function hasVoted(uint256 proposalId, address account) external view returns (bool);
    function proposalVotes(uint256 proposalId)
        external
        view
        returns (uint256 againstVotes, uint256 forVotes, uint256 abstainVotes);
}

interface IFRV007Token {
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
}

interface IFRV007Vault is IFRV007Token {
    function totalAssets() external view returns (uint256);
}

interface IFRV007Reserves {
    function totalBackingValue() external view returns (uint256);
}

/// @notice Executes the exact nonce-10 FRV-007 FOR-vote package through the live Treasury Safe on a
///         disposable pinned fork. Foundry impersonates two owners; no owner key is loaded and no
///         mainnet transaction is broadcast.
contract FRV007VoteForkTest is Test {
    string private constant BUILDER_PATH = "../handoff/governance/FRV-007/FRV_007_VOTE_SAFE_IMPORT.json";

    uint256 private constant FORK_BLOCK = 26_061_444;
    bytes32 private constant FORK_PARENT_HASH = 0xa59bb3497bab2adb2f7179b5b24aaf04644a7d21a5e551e41fa98b8bbeabe6ea;
    bytes32 private constant BUILDER_SHA256 = 0x6ea5068dad15d4dcee9bcecc2acfd125e2152807cb4e6ac226de5fbde1038e87;
    bytes32 private constant EXPECTED_SAFE_TX_HASH = 0xe4815fc865a0392bf35f9ce3b638cd829b0ba90b9de047200a95ce24e503ad57;
    uint256 private constant PROPOSAL_ID = 0x114fdf3ff9bcb5c7403e07d8f7891e363eaca621544c201e068c5d32109a6d1b;
    uint256 private constant VOTING_WEIGHT = 1_000_000_000e18;
    uint256 private constant SAFE_NONCE = 10;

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
        assertEq(blockhash(FORK_BLOCK - 1), FORK_PARENT_HASH, "fork lineage drift");
        forkReady = true;
    }

    function test_exactSafePackageCastsOnlyTheFRV007ForVoteAndPreservesFinancialState() public onFork {
        (address target, bytes memory data) = _reviewedPackage();
        IFRV007Safe safe = IFRV007Safe(TREASURY_SAFE);
        IFRV007Governor governor = IFRV007Governor(GOVERNOR);
        _assertPreVoteState(safe, governor);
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
            "Safe package is not the reviewed FOR vote"
        );
    }

    function _assertPreVoteState(IFRV007Safe safe, IFRV007Governor governor) private view {
        assertEq(safe.nonce(), SAFE_NONCE, "Treasury Safe nonce drifted");
        assertEq(safe.getThreshold(), 2, "Treasury Safe threshold drifted");
        assertEq(governor.state(PROPOSAL_ID), 1, "FRV-007 is not Active");
        assertFalse(governor.hasVoted(PROPOSAL_ID, TREASURY_SAFE), "Treasury Safe already voted");
        (uint256 againstBefore, uint256 forBefore, uint256 abstainBefore) = governor.proposalVotes(PROPOSAL_ID);
        assertEq(againstBefore, 0, "unexpected Against votes before rehearsal");
        assertEq(forBefore, 0, "unexpected For votes before rehearsal");
        assertEq(abstainBefore, 0, "unexpected Abstain votes before rehearsal");
    }

    function _executeVote(IFRV007Safe safe, address target, bytes memory data) private {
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
            "Treasury Safe refused the reviewed vote"
        );
    }

    function _assertPostVoteState(IFRV007Safe safe, IFRV007Governor governor, bytes32 financialBefore) private view {
        assertEq(safe.nonce(), SAFE_NONCE + 1, "Safe nonce did not advance exactly once");
        assertTrue(governor.hasVoted(PROPOSAL_ID, TREASURY_SAFE), "Treasury Safe vote was not recorded");
        (uint256 againstAfter, uint256 forAfter, uint256 abstainAfter) = governor.proposalVotes(PROPOSAL_ID);
        assertEq(againstAfter, 0, "Against votes changed");
        assertEq(forAfter, VOTING_WEIGHT, "FOR vote weight mismatch");
        assertEq(abstainAfter, 0, "Abstain votes changed");
        assertEq(governor.state(PROPOSAL_ID), 1, "voting changed FRV-007 out of Active state");
        assertEq(_financialStateHash(), financialBefore, "FRV-007 vote changed protocol financial state");
    }

    function _financialStateHash() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                IFRV007Token(USD_FR).totalSupply(),
                IFRV007Vault(SUSD_FR).totalSupply(),
                IFRV007Vault(SUSD_FR).totalAssets(),
                IFRV007Reserves(RESERVES).totalBackingValue(),
                IFRV007Token(USD_FR).balanceOf(TREASURY_SAFE),
                vm.load(PAYOUT_REGISTRY, IMPLEMENTATION_SLOT),
                vm.load(RESERVES, IMPLEMENTATION_SLOT),
                vm.load(WATERFALL, IMPLEMENTATION_SLOT),
                vm.load(DEFAULT_MANAGER, IMPLEMENTATION_SLOT),
                vm.load(CLAIM_BRIDGE, IMPLEMENTATION_SLOT)
            )
        );
    }
}
