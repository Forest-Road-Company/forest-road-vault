// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ReserveManager} from "../../src/ReserveManager.sol";
import {IReserveManager} from "../../src/interfaces/IReserveManager.sol";
import {TokenLayerFixture} from "../helpers/TokenLayerFixture.sol";

/// @notice Governance cannot install a missing, unreadable or foreign custody counterparty.
contract ReserveWiringBoundaryTest is TokenLayerFixture {
    function _moduleHash() private view returns (bytes32) {
        (bool okay, bytes memory reply) = address(reserves).staticcall(abi.encodeWithSignature("reserveLossModules()"));
        assertTrue(okay);
        return keccak256(reply);
    }

    function _reject(address curator_, address backstop_, address vault_, address invalid) private {
        bytes32 before = _moduleHash();
        uint256 supply = usdfr.totalSupply();
        vm.expectRevert(abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidLossAbsorber.selector, invalid));
        vm.prank(admin);
        reserves.setReserveLossModules(
            curator_, backstop_, vault_, address(reserveLossGovernor), address(reserveLossTimelock)
        );
        assertEq(_moduleHash(), before, "failed counterparty binding changed custody routes");
        assertEq(usdfr.totalSupply(), supply, "configuration refusal moved supply");
    }

    function test_moduleBindingRequiresAnInstalledNativeController() public {
        ReserveManager bare = ReserveManager(
            address(
                new ERC1967Proxy(
                    address(new ReserveManager()),
                    abi.encodeCall(ReserveManager.initialize, (admin, admin, guardian, admin, address(usdc)))
                )
            )
        );
        vm.expectRevert(
            abi.encodeWithSelector(IReserveManager.ReserveManager_InvalidLossController.selector, address(0))
        );
        vm.prank(admin);
        bare.setReserveLossModules(
            address(reserveLossCurator),
            address(reserveLossBackstop),
            address(vault),
            address(reserveLossGovernor),
            address(reserveLossTimelock)
        );
        assertEq(bare.lossController(), address(0));
    }

    function test_zeroAndCodelessBackstopAndVaultAreRefusedIndividually() public {
        address noCode = address(0xBEEF);
        _reject(address(reserveLossCurator), address(0), address(vault), address(0));
        _reject(address(reserveLossCurator), noCode, address(vault), noCode);
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(0), address(0));
        _reject(address(reserveLossCurator), address(reserveLossBackstop), noCode, noCode);
    }

    function test_unreadableCuratorModulesCannotBeInstalled() public {
        vm.mockCallRevert(
            address(reserveLossCurator),
            abi.encodeWithSignature("modules()"),
            abi.encodeWithSignature("UnreadableModules()")
        );
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossCurator));
        vm.clearMockedCalls();
    }

    function test_foreignTokenVaultAndReserveBindingsAreRefusedSeparately() public {
        vm.mockCall(
            address(reserveLossCurator),
            abi.encodeWithSignature("modules()"),
            abi.encode(address(usdc), address(0), address(vault))
        );
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossCurator));
        vm.clearMockedCalls();
        vm.mockCall(
            address(reserveLossCurator),
            abi.encodeWithSignature("modules()"),
            abi.encode(address(usdfr), address(0), address(controller))
        );
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossCurator));
        vm.clearMockedCalls();
        vm.mockCall(
            address(reserveLossCurator), abi.encodeWithSignature("reserveManager()"), abi.encode(address(controller))
        );
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossCurator));
        vm.clearMockedCalls();
        vm.mockCall(address(vault), abi.encodeWithSignature("asset()"), abi.encode(address(usdc)));
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossCurator));
        vm.clearMockedCalls();
    }

    function test_backstopInterfaceRefusalAndRevertBothPreserveRoutes() public {
        bytes memory request = abi.encodeWithSignature("supportsInterface(bytes4)", bytes4(0));
        // Match the selector prefix so the exact ICascadeBackstop id remains chosen by production.
        bytes memory prefix = new bytes(4);
        for (uint256 i; i < 4; ++i) {
            prefix[i] = request[i];
        }
        vm.mockCall(address(reserveLossBackstop), prefix, abi.encode(false));
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossBackstop));
        vm.clearMockedCalls();
        vm.mockCallRevert(address(reserveLossBackstop), prefix, abi.encodeWithSignature("UnreadableInterface()"));
        _reject(address(reserveLossCurator), address(reserveLossBackstop), address(vault), address(reserveLossBackstop));
        vm.clearMockedCalls();
    }
}
