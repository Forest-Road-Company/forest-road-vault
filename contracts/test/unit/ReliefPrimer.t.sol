// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IContinuousAccrual} from "../../src/interfaces/IContinuousAccrual.sol";
import {VaultAccrualLib} from "../../src/libraries/VaultAccrualLib.sol";

contract PrimerManager {
    uint256 public calls;
    bool private refused;

    error CacheRefused();

    function refuse() external {
        refused = true;
    }

    function prepareReliefPricing() external {
        if (refused) revert CacheRefused();
        ++calls;
    }
}

contract PrimerReserve {
    address private manager;
    bool private oldReader;
    bool private stale;

    error Stale();
    error LegacyReader();

    constructor(address manager_, bool oldReader_) {
        manager = manager_;
        oldReader = oldReader_;
    }

    function setStale() external {
        stale = true;
    }

    function requireAccrualFresh() external view {
        if (stale) revert Stale();
    }

    function accrualModules() external view returns (IContinuousAccrual.Modules memory modules) {
        if (oldReader) revert LegacyReader();
        modules.defaultManager = manager;
    }

    function accrualDelivery() external pure returns (IContinuousAccrual.Delivery memory empty) {}
}

contract PrimerHost {
    function vault(address reserve) external {
        // Test-only host binding lets the legacy-reader/failure controls reach the real helper.
        VaultAccrualLib.state().reserve = IContinuousAccrual(reserve);
        VaultAccrualLib.requireFresh();
    }
}

contract ReliefPrimerTest is Test {
    PrimerHost private host;
    // FG-01: the release upgrades ten proxies and never the controller (PrepareLMVRelease proxies).
    // Its source must therefore stay the deployed 493963b7 controller; a priming hook here would
    // be tested and baselined without ever shipping. A controller change needs its own release.
    bytes32 private constant DEPLOYED_CONTROLLER_SOURCE =
        0x26a10a521640631b3e6c289de43be864a3580cfabfb49a1f8a1107b8da0144b3;
    bytes32 private constant DEPLOYED_CONTROLLER_LIBRARY_SOURCE =
        0x62afa85a44f6ee892bc30e3637bbbf1c7703d1a3085e44f0050be8fcee8cfe60;

    function setUp() public {
        host = new PrimerHost();
    }

    function test_legacyModuleReaderDoesNotTurnAnOptionalCacheIntoARequiredInterface() public {
        PrimerReserve reserve = new PrimerReserve(address(0xBEEF), true);
        host.vault(address(reserve));
    }

    function test_codelessCacheManagerIsSkipped() public {
        PrimerReserve reserve = new PrimerReserve(address(0xBEEF), false);
        host.vault(address(reserve));
    }

    function test_vaultHostActuallyPreparesAWorkingCache() public {
        PrimerManager manager = new PrimerManager();
        PrimerReserve reserve = new PrimerReserve(address(manager), false);
        host.vault(address(reserve));
        assertEq(manager.calls(), 1, "the success control must reach the cache manager");
    }

    function test_cacheFailureIsOptionalButStaleAccrualAlwaysRefuses() public {
        PrimerManager manager = new PrimerManager();
        manager.refuse();
        PrimerReserve reserve = new PrimerReserve(address(manager), false);
        host.vault(address(reserve));
        reserve.setStale();
        vm.expectRevert(PrimerReserve.Stale.selector);
        host.vault(address(reserve));
    }

    /// @dev FG-01: the controller is not among the release's ten upgraded proxies.
    function test_FG01_controllerSourceIsTheDeployedController() public view {
        assertEq(sha256(bytes(vm.readFile("./src/MintRedeemController.sol"))), DEPLOYED_CONTROLLER_SOURCE);
        assertEq(
            sha256(bytes(vm.readFile("./src/libraries/ControllerAccrualLib.sol"))), DEPLOYED_CONTROLLER_LIBRARY_SOURCE
        );
    }
}
