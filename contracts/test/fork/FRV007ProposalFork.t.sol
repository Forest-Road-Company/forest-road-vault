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
    function proposalProposer(uint256 proposalId) external view returns (address);
    function hashProposal(address[] memory targets, uint256[] memory values, bytes[] memory calldatas, bytes32 hash)
        external
        pure
        returns (uint256);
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

/// @notice Executes the exact nonce-9 FRV-007 proposal package through the live Treasury Safe on a
///         disposable pinned fork. Foundry impersonates two owners; no key is read and nothing is
///         broadcast to mainnet.
contract FRV007ProposalForkTest is Test {
    string private constant BUILDER_PATH = "../handoff/governance/FRV-007/FRV_007_PROPOSE_SAFE_IMPORT.json";
    string private constant PLAN_PATH = "deployments/1-points-hook-gas-upgrade-plan.json";

    uint256 private constant FORK_BLOCK = 26_053_558;
    bytes32 private constant FORK_PARENT_HASH = 0x277126bacee7cc252a2d41ebeffbb18e79d62b954a39c2b2cbc231bf71e6a385;
    bytes32 private constant BUILDER_SHA256 = 0xba1340b25fb1237523f5611af9e6f01043ec79b058ec01b0f0d6e979a8d1b766;
    bytes32 private constant EXPECTED_SAFE_TX_HASH = 0xef37310d0c8c500a8d9bb34e05d522e3de5120594c7078b387d908abec0db957;
    uint256 private constant PROPOSAL_ID = 0x114fdf3ff9bcb5c7403e07d8f7891e363eaca621544c201e068c5d32109a6d1b;
    bytes32 private constant DESCRIPTION_HASH = 0xcc6d684484ffa6d72195e5b8c51ca1d34ab5810794236a95bbf7815a738eeecd;
    uint256 private constant SAFE_NONCE = 9;

    address private constant TREASURY_SAFE = 0x0687a13c490B2573d4666fb3a7c21826a621215E;
    address private constant GOVERNOR = 0x6CBb4Ca6769dD4B57F51d1E62a000110B7fD2D1B;
    address private constant USD_FR = 0xcC07e7c4E5E35AFFD47b351E420A22C667D7f83d;
    address private constant SUSD_FR = 0xAF559d1D59B33ca4b950AB2091372Af8a773E234;
    address private constant RESERVES = 0x8317736611B542DDb4A820fE344b621A904BdD48;
    address private constant PRIOR_USD_FR_IMPLEMENTATION = 0x85bDd5c28BD90b1613037e94f7D3fa62Caaa7661;
    address private constant PRIOR_SUSD_FR_IMPLEMENTATION = 0xAfd49ba90428cE4B6E70F1cb1142E4A637A43ca3;
    address private constant NEXT_USD_FR_IMPLEMENTATION = 0x9EeF9b0b566C82E0802CED653Dc8c0A5dF1eDC26;
    address private constant NEXT_SUSD_FR_IMPLEMENTATION = 0x0b78342501d67EC03Af1D8E0A60C900bb227D38b;
    address private constant VAULT_ACCRUAL_LIB = 0x27C8B66C3cF8afC43315a9Dd47E1B7b17B883c98;
    address private constant VAULT_FEE_MATH = 0x41ba1271B6bF0F41081E0AD825f7f5259Ad901fb;
    bytes32 private constant VAULT_ACCRUAL_LIB_CODEHASH =
        0xe3dcd06ca70e5416bd37c3e16357691284aa6f7785cb70921372aeed59ce8b2a;
    bytes32 private constant VAULT_FEE_MATH_CODEHASH =
        0x4f629cb97821b65c01c475f7b6c51cdaf19129e21799434d9c550408c7790c4a;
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

    function test_exactSafePackageCreatesOnlyTheLibraryBoundFRV007Proposal() public onFork {
        assertEq(VAULT_ACCRUAL_LIB.codehash, VAULT_ACCRUAL_LIB_CODEHASH, "VaultAccrualLib runtime drift");
        assertEq(VAULT_FEE_MATH.codehash, VAULT_FEE_MATH_CODEHASH, "VaultFeeMath runtime drift");
        assertEq(_implementation(USD_FR), PRIOR_USD_FR_IMPLEMENTATION, "USDfr implementation premise");
        assertEq(_implementation(SUSD_FR), PRIOR_SUSD_FR_IMPLEMENTATION, "sUSDfr implementation premise");
        assertTrue(NEXT_USD_FR_IMPLEMENTATION.code.length != 0, "new USDfr implementation missing");
        assertTrue(NEXT_SUSD_FR_IMPLEMENTATION.code.length != 0, "new sUSDfr implementation missing");

        (address target, bytes memory data) = _reviewedPackage();
        IFRV007Safe safe = IFRV007Safe(TREASURY_SAFE);
        IFRV007Governor governor = IFRV007Governor(GOVERNOR);
        assertEq(safe.nonce(), SAFE_NONCE, "Treasury Safe nonce drifted");
        assertEq(safe.getThreshold(), 2, "Treasury Safe threshold drifted");
        vm.expectRevert(abi.encodeWithSignature("GovernorNonexistentProposal(uint256)", PROPOSAL_ID));
        governor.state(PROPOSAL_ID);

        bytes32 financialBefore = _financialStateHash();
        _executeProposal(safe, target, data);

        assertEq(safe.nonce(), SAFE_NONCE + 1, "Safe nonce did not advance exactly once");
        assertEq(governor.state(PROPOSAL_ID), 0, "FRV-007 is not Pending");
        assertEq(governor.proposalProposer(PROPOSAL_ID), TREASURY_SAFE, "FRV-007 proposer mismatch");
        assertEq(_financialStateHash(), financialBefore, "proposal creation changed financial state");
        assertEq(_implementation(USD_FR), PRIOR_USD_FR_IMPLEMENTATION, "proposal upgraded USDfr early");
        assertEq(_implementation(SUSD_FR), PRIOR_SUSD_FR_IMPLEMENTATION, "proposal upgraded sUSDfr early");
    }

    function _reviewedPackage() private view returns (address target, bytes memory data) {
        string memory builder = vm.readFile(BUILDER_PATH);
        assertEq(sha256(bytes(builder)), BUILDER_SHA256, "reviewed Safe builder bytes drifted");
        target = vm.parseJsonAddress(builder, ".transactions[0].to");
        data = vm.parseJsonBytes(builder, ".transactions[0].data");
        assertEq(target, GOVERNOR, "Safe package targets another contract");
        assertEq(vm.parseJsonString(builder, ".transactions[0].value"), "0", "Safe package moves native value");

        string memory plan = vm.readFile(PLAN_PATH);
        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](2);
        bytes[] memory calldatas = new bytes[](2);
        targets[0] = vm.parseJsonAddress(plan, ".frv007_targets[0]");
        targets[1] = vm.parseJsonAddress(plan, ".frv007_targets[1]");
        values[0] = vm.parseJsonUint(plan, ".frv007_values[0]");
        values[1] = vm.parseJsonUint(plan, ".frv007_values[1]");
        calldatas[0] = vm.parseJsonBytes(plan, ".frv007_calldatas[0]");
        calldatas[1] = vm.parseJsonBytes(plan, ".frv007_calldatas[1]");
        string memory description = vm.parseJsonString(plan, ".frv007_description");

        assertEq(targets[0], USD_FR, "first proposal target is not USDfr");
        assertEq(targets[1], SUSD_FR, "second proposal target is not sUSDfr");
        assertEq(values[0], 0, "USDfr upgrade moves value");
        assertEq(values[1], 0, "sUSDfr upgrade moves value");
        assertEq(
            calldatas[0],
            abi.encodeWithSignature("upgradeToAndCall(address,bytes)", NEXT_USD_FR_IMPLEMENTATION, bytes("")),
            "USDfr upgrade calldata drift"
        );
        assertEq(
            calldatas[1],
            abi.encodeWithSignature("upgradeToAndCall(address,bytes)", NEXT_SUSD_FR_IMPLEMENTATION, bytes("")),
            "sUSDfr upgrade calldata drift"
        );
        assertEq(keccak256(bytes(description)), DESCRIPTION_HASH, "library-bound description drift");
        assertEq(
            IFRV007Governor(GOVERNOR).hashProposal(targets, values, calldatas, DESCRIPTION_HASH),
            PROPOSAL_ID,
            "proposal id drift"
        );
        assertEq(
            data,
            abi.encodeWithSignature(
                "propose(address[],uint256[],bytes[],string)", targets, values, calldatas, description
            ),
            "Safe package is not the reviewed FRV-007 proposal"
        );
    }

    function _executeProposal(IFRV007Safe safe, address target, bytes memory data) private {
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
            "Treasury Safe refused FRV-007 proposal"
        );
    }

    function _financialStateHash() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                IFRV007Token(USD_FR).totalSupply(),
                IFRV007Vault(SUSD_FR).totalSupply(),
                IFRV007Vault(SUSD_FR).totalAssets(),
                IFRV007Reserves(RESERVES).totalBackingValue(),
                IFRV007Token(USD_FR).balanceOf(TREASURY_SAFE),
                IFRV007Token(SUSD_FR).balanceOf(TREASURY_SAFE),
                vm.load(USD_FR, IMPLEMENTATION_SLOT),
                vm.load(SUSD_FR, IMPLEMENTATION_SLOT)
            )
        );
    }

    function _implementation(address proxy) private view returns (address) {
        return address(uint160(uint256(vm.load(proxy, IMPLEMENTATION_SLOT))));
    }
}
