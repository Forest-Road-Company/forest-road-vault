// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IAggregatorV3} from "../../src/structured/interfaces/IBestExecutionRoute.sol";
import {IEquityCarryOracle} from "../../src/structured/interfaces/IEquityCarryOracle.sol";
import {V4PoolKey, V4SwapParams} from "../../src/structured/adapters/UniswapV4DexSwapAdapter.sol";
import {
    EquityCarryDiscountHook, IEquityCarryVaultMinimal
} from "../../src/structured/hooks/EquityCarryDiscountHook.sol";
import {EquityCarryDiscountRouter} from "../../src/structured/hooks/EquityCarryDiscountRouter.sol";
import {
    IEquityCarryDiscountHook,
    V4ModifyLiquidityParams
} from "../../src/structured/interfaces/IEquityCarryDiscountHook.sol";

contract MockToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }

    function burn(address from, uint256 amt) external {
        _burn(from, amt);
    }
}

contract MockAggregator is IAggregatorV3 {
    uint8 public override decimals = 8;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public roundId = 1;
    uint80 public answeredInRound = 1;

    constructor(int256 ans_, uint256 updatedAt_) {
        answer = ans_;
        updatedAt = updatedAt_;
    }

    function setRound(int256 ans_, uint256 updatedAt_) external {
        answer = ans_;
        updatedAt = updatedAt_;
        roundId += 1;
        answeredInRound = roundId;
    }

    function setRoundRaw(uint80 rId, int256 ans_, uint256 updatedAt_, uint80 ansInRound) external {
        roundId = rId;
        answer = ans_;
        updatedAt = updatedAt_;
        answeredInRound = ansInRound;
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}

contract MockCompliance {
    mapping(address => bool) public blocked;
    mapping(address => bool) public allowed;

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function setAllowed(address a, bool ok) external {
        allowed[a] = ok;
    }

    function isJurisdictionBlocked(address a) external view returns (bool) {
        return blocked[a];
    }

    function isAllowed(address a) external view returns (bool) {
        return allowed[a];
    }
}

contract MockCowEscrow {
    bool public active;
    bool public cleanup;

    function setState(bool a, bool c) external {
        active = a;
        cleanup = c;
    }

    function isOrderActive() external view returns (bool) {
        return active;
    }

    function hasPendingCleanup() external view returns (bool) {
        return cleanup;
    }
}

contract MockOracle {
    address public targetAsset;
    MockAggregator public primaryFeed;
    uint256 public primaryFeedScale = 1e10; // 8-dec -> 18-dec WAD
    uint256 public targetPriceWad;
    bool public healthy = true;
    uint256 public morphoCollUsdc;
    uint256 public morphoDebtUsdc;
    uint256 public morphoLtvBps;
    IEquityCarryOracle.TargetPriceMode public targetPriceMode = IEquityCarryOracle.TargetPriceMode.AggregatorFeed;

    constructor(address target_, address primaryFeed_, uint256 priceWad_) {
        targetAsset = target_;
        primaryFeed = MockAggregator(primaryFeed_);
        targetPriceWad = priceWad_;
    }

    function setPrice(uint256 priceWad_) external {
        targetPriceWad = priceWad_;
    }

    function setPrimaryFeed(address feed_) external {
        primaryFeed = MockAggregator(feed_);
    }

    function setTargetPriceMode(IEquityCarryOracle.TargetPriceMode mode_) external {
        targetPriceMode = mode_;
    }

    function setHealthy(bool h) external {
        healthy = h;
    }

    function setMorphoHealth(uint256 collUsdc, uint256 debtUsdc, uint256 ltvBps) external {
        morphoCollUsdc = collUsdc;
        morphoDebtUsdc = debtUsdc;
        morphoLtvBps = ltvBps;
    }

    function isCreditExitHealthy() external view returns (bool) {
        return healthy;
    }

    function targetToUsdc(uint256 targetAmount) external view returns (uint256) {
        return Math.mulDiv(targetAmount, targetPriceWad, 1e30, Math.Rounding.Floor);
    }

    function susdfrToUsdc(uint256 susdfrShares) external pure returns (uint256) {
        // 24-dec sUSDfr -> 6-dec USDC at 1:1 for mock simplicity
        return susdfrShares / 1e18;
    }

    function morphoPositionHealth(address) external view returns (uint256, uint256, uint256, uint256) {
        return (morphoCollUsdc, morphoDebtUsdc, morphoLtvBps, 500);
    }
}

contract MockVault is ERC20 {
    using SafeERC20 for IERC20;

    IERC20 public usdc;
    MockOracle public oracle;
    MockCompliance public compliance;
    address public cowOrderEscrow;
    bool public depositsPaused;
    bool public allowlistEnabled;
    mapping(address => bool) public depositorAllowed;

    error ECV_NotAllowlisted(address account);

    uint256 public nonTargetGrossUsdc;
    uint256 public debtUsdc;
    uint256 public trackedMorphoCollShares;
    uint256 public targetBalance;
    uint256 public highWaterMarkWad = 1e18;
    uint256 public reservedTargetSurplus;
    uint16 public emergencyDeleverageLtvBps = 8_000;

    uint256 public currentRedeemEpoch = 1;
    uint8 public currentRedeemStatus; // 0 = Open, 1 = Unwinding, 2 = Claimable
    mapping(uint256 => mapping(address => uint256)) public queuedShares;
    mapping(uint256 => mapping(address => uint256)) public claimableUsdc;

    constructor(address usdc_, address oracle_, address compliance_, address escrow_) ERC20("Mock frQQQ", "mfrQQQ") {
        usdc = IERC20(usdc_);
        oracle = MockOracle(oracle_);
        compliance = MockCompliance(compliance_);
        cowOrderEscrow = escrow_;
    }

    function mint(address to, uint256 amt) external {
        _mint(to, amt);
    }

    function setPositions(uint256 nonTargetGross_, uint256 targetBal_, uint256 debt_) external {
        nonTargetGrossUsdc = nonTargetGross_;
        targetBalance = targetBal_;
        debtUsdc = debt_;
        trackedMorphoCollShares = nonTargetGross_ * 1e18;
        uint256 ltv = (debt_ == 0 || nonTargetGross_ == 0) ? 0 : Math.mulDiv(debt_, 10_000, nonTargetGross_);
        oracle.setMorphoHealth(nonTargetGross_, debt_, ltv);
    }

    function setTrackedMorphoCollShares(uint256 shares) external {
        trackedMorphoCollShares = shares;
    }

    function setHighWaterMark(uint256 hwm) external {
        highWaterMarkWad = hwm;
    }

    function setReservedTargetSurplus(uint256 surplus) external {
        reservedTargetSurplus = surplus;
    }

    function setRedeemStatus(uint8 status) external {
        currentRedeemStatus = status;
    }

    function setDepositsPaused(bool p) external {
        depositsPaused = p;
    }

    function setAllowlistEnabled(bool enabled) external {
        allowlistEnabled = enabled;
    }

    function setDepositorAllowed(address account, bool allowed) external {
        depositorAllowed[account] = allowed;
    }

    function isDepositorAllowed(address account) external view returns (bool) {
        return depositorAllowed[account];
    }

    function activeGrossAndDebtUsdc() public view returns (uint256 grossUsdc, uint256 debt) {
        uint256 liveBal = IERC20(oracle.targetAsset()).balanceOf(address(this));
        uint256 effTarget = liveBal < targetBalance ? liveBal : targetBalance;
        grossUsdc = nonTargetGrossUsdc + oracle.targetToUsdc(effTarget);
        debt = debtUsdc;
    }

    function trackedPositions() external view returns (uint256, uint256, uint256, uint256) {
        return (trackedMorphoCollShares, 0, 0, targetBalance);
    }

    function riskConfig() external view returns (uint16, uint16, uint16, uint16, uint16, uint16, uint16) {
        return (7_000, 7_500, 7_800, emergencyDeleverageLtvBps, 200, 100, 1_000);
    }

    function redeemEpoch(uint256) external view returns (IEquityCarryVaultMinimal.RedeemEpochView memory r) {
        r.status = currentRedeemStatus;
    }

    /// @dev Matches live `EquityCarryVaultMath.navPerShareWad()` — returns non-zero virtual-offset dust even at nav == 0 (`M-5`).
    function navPerShareWad() external view returns (uint256) {
        (uint256 g, uint256 d) = activeGrossAndDebtUsdc();
        uint256 nav = g > d ? g - d : 0;
        uint256 sup = totalSupply();
        return Math.mulDiv((nav + 1) * 1e12, 1e18, sup + 1e12, Math.Rounding.Floor);
    }

    function requestRedeem(uint256 shares) external returns (uint256 epochId) {
        epochId = currentRedeemEpoch;
        _transfer(msg.sender, address(this), shares);
        queuedShares[epochId][msg.sender] += shares;
    }

    function mockFinalizeRedeem(uint256 epochId, address owner, uint256 usdcPayout) external {
        claimableUsdc[epochId][owner] = usdcPayout;
    }

    function claimRedeem(uint256 epochId, address receiver) external returns (uint256 usdcPaid) {
        usdcPaid = claimableUsdc[epochId][msg.sender];
        claimableUsdc[epochId][msg.sender] = 0;
        usdc.safeTransfer(receiver, usdcPaid);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && from != address(this)) {
            require(!compliance.isJurisdictionBlocked(from), "MockVault: blocked from");
        }
        if (to != address(0) && to != address(this)) {
            require(!compliance.isJurisdictionBlocked(to), "MockVault: blocked to");
            if (allowlistEnabled && !depositorAllowed[to]) {
                revert ECV_NotAllowlisted(to);
            }
        }
        super._update(from, to, value);
    }
}

interface IUnlockCallbackMinimal {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

contract MockV4PoolManager {
    using SafeERC20 for IERC20;

    mapping(bytes32 => uint160) public poolSqrtPriceX96;
    mapping(address => mapping(uint256 => uint256)) public balanceOf;

    bool private _unlocked;
    mapping(address => int256) private _deltas;
    address[] private _touched;
    mapping(address => bool) private _isTouched;
    address private _syncedCurrency;
    uint256 private _syncedReserve;

    uint160 internal constant MIN_SQRT_PRICE = 4_295_128_739;
    uint160 internal constant MAX_SQRT_PRICE = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    function _touch(address c, int256 delta) internal {
        if (!_isTouched[c]) {
            _isTouched[c] = true;
            _touched.push(c);
        }
        _deltas[c] += delta;
    }

    function initialize(V4PoolKey memory key, uint160 sqrtPriceX96) external returns (int24) {
        bytes32 pid = keccak256(abi.encode(key));
        require(poolSqrtPriceX96[pid] == 0, "PoolAlreadyInitialized");
        bytes4 sel = EquityCarryDiscountHook(key.hooks).beforeInitialize(msg.sender, key, sqrtPriceX96);
        require(sel == EquityCarryDiscountHook.beforeInitialize.selector, "BadBeforeInitSel");
        poolSqrtPriceX96[pid] = sqrtPriceX96;
        return 0;
    }

    function modifyLiquidity(V4PoolKey memory key, V4ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        view
    {
        require(_unlocked, "ManagerLocked");
        if (params.liquidityDelta > 0) {
            EquityCarryDiscountHook(key.hooks).beforeAddLiquidity(msg.sender, key, params, hookData);
        }
    }

    function unlock(bytes calldata data) external returns (bytes memory result) {
        require(!_unlocked, "AlreadyUnlocked");
        _unlocked = true;
        result = IUnlockCallbackMinimal(msg.sender).unlockCallback(data);
        for (uint256 i = 0; i < _touched.length; i++) {
            address c = _touched[i];
            require(_deltas[c] == 0, "CurrencyNotSettled");
            _isTouched[c] = false;
        }
        delete _touched;
        _unlocked = false;
    }

    function swap(V4PoolKey memory key, V4SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta)
    {
        require(_unlocked, "ManagerLocked");
        bytes32 pid = keccak256(abi.encode(key));
        uint160 curSqrt = poolSqrtPriceX96[pid];
        require(curSqrt != 0, "PoolNotInitialized");

        if (params.zeroForOne) {
            require(
                params.sqrtPriceLimitX96 < curSqrt && params.sqrtPriceLimitX96 > MIN_SQRT_PRICE, "PriceLimitOutOfBounds"
            );
        } else {
            require(
                params.sqrtPriceLimitX96 > curSqrt && params.sqrtPriceLimitX96 < MAX_SQRT_PRICE, "PriceLimitOutOfBounds"
            );
        }

        (bytes4 sel, int256 hookBeforeDelta,) =
            EquityCarryDiscountHook(key.hooks).beforeSwap(msg.sender, key, params, hookData);
        require(sel == EquityCarryDiscountHook.beforeSwap.selector, "BadBeforeSwapSel");

        int128 deltaSpecified = int128(hookBeforeDelta >> 128);
        int128 deltaUnspecified = int128(hookBeforeDelta);
        require(params.amountSpecified + int256(deltaSpecified) == 0, "ExpectedNoOpCustomCurve");

        bool specifiedIs0 = (params.amountSpecified < 0) == params.zeroForOne;
        _touch(specifiedIs0 ? key.currency0 : key.currency1, int256(deltaSpecified));
        _touch(specifiedIs0 ? key.currency1 : key.currency0, int256(deltaUnspecified));

        int128 swapDelta0 = specifiedIs0 ? -deltaSpecified : -deltaUnspecified;
        int128 swapDelta1 = specifiedIs0 ? -deltaUnspecified : -deltaSpecified;
        _touch(key.currency0, int256(swapDelta0));
        _touch(key.currency1, int256(swapDelta1));

        assembly ("memory-safe") {
            swapDelta := or(shl(128, swapDelta0), and(sub(shl(128, 1), 1), swapDelta1))
        }
    }

    function sync(address currency) external {
        require(_unlocked, "ManagerLocked");
        _syncedCurrency = currency;
        _syncedReserve = IERC20(currency).balanceOf(address(this));
    }

    function settle() external payable returns (uint256 paid) {
        require(_unlocked, "ManagerLocked");
        address c = _syncedCurrency;
        uint256 cur = IERC20(c).balanceOf(address(this));
        paid = cur - _syncedReserve;
        _syncedCurrency = address(0);
        _touch(c, int256(paid));
    }

    function take(address currency, address to, uint256 amount) external {
        require(_unlocked, "ManagerLocked");
        _touch(currency, -int256(amount));
        IERC20(currency).safeTransfer(to, amount);
    }

    function mint(address to, uint256 id, uint256 amount) external {
        require(_unlocked, "ManagerLocked");
        address c = address(uint160(id));
        _touch(c, -int256(amount));
        balanceOf[to][id] += amount;
    }

    function burn(address from, uint256 id, uint256 amount) external {
        require(_unlocked, "ManagerLocked");
        require(from == msg.sender, "NotClaimOwner");
        balanceOf[from][id] -= amount;
        address c = address(uint160(id));
        _touch(c, int256(amount));
    }
}

contract ExternalV4Router is IUnlockCallbackMinimal {
    using SafeERC20 for IERC20;

    MockV4PoolManager public immutable pm;

    constructor(MockV4PoolManager pm_) {
        pm = pm_;
    }

    function swap(V4PoolKey memory key, V4SwapParams memory params, address payer, address receiver)
        external
        returns (int128 delta0, int128 delta1)
    {
        bytes memory res = pm.unlock(abi.encode(uint8(1), key, params, payer, receiver));
        return abi.decode(res, (int128, int128));
    }

    function tryAddLiquidity(V4PoolKey memory key) external {
        pm.unlock(abi.encode(uint8(2), key));
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        require(msg.sender == address(pm), "OnlyPM");
        uint8 op = abi.decode(data, (uint8));
        if (op == 2) {
            (, V4PoolKey memory addKey) = abi.decode(data, (uint8, V4PoolKey));
            pm.modifyLiquidity(
                addKey,
                V4ModifyLiquidityParams({tickLower: -60, tickUpper: 60, liquidityDelta: 1e18, salt: bytes32(0)}),
                ""
            );
            return "";
        }
        (, V4PoolKey memory key, V4SwapParams memory params, address payer, address receiver) =
            abi.decode(data, (uint8, V4PoolKey, V4SwapParams, address, address));
        int256 sd = pm.swap(key, params, "");
        int128 d0 = int128(sd >> 128);
        int128 d1 = int128(sd);
        if (d0 < 0) {
            pm.sync(key.currency0);
            IERC20(key.currency0).safeTransferFrom(payer, address(pm), uint256(uint128(-d0)));
            pm.settle();
        }
        if (d1 < 0) {
            pm.sync(key.currency1);
            IERC20(key.currency1).safeTransferFrom(payer, address(pm), uint256(uint128(-d1)));
            pm.settle();
        }
        if (d0 > 0) pm.take(key.currency0, receiver, uint256(uint128(d0)));
        if (d1 > 0) pm.take(key.currency1, receiver, uint256(uint128(d1)));
        return abi.encode(d0, d1);
    }
}

contract EquityCarryDiscountHookTest is Test {
    uint256 internal constant INITIAL_TS = 1_800_000_000;

    address internal treasury = makeAddr("treasury");
    address internal guardian = makeAddr("guardian");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal sanctioned = makeAddr("sanctioned");

    MockToken internal usdc;
    MockToken internal targetAsset;
    MockAggregator internal primaryFeed;
    MockCompliance internal compliance;
    MockCowEscrow internal escrow;
    MockOracle internal oracle;
    MockVault internal vault;
    MockV4PoolManager internal pm;
    ExternalV4Router internal router;
    EquityCarryDiscountRouter internal discountRouter;
    EquityCarryDiscountHook internal hook;

    function _deployHookAtValidFlags(IEquityCarryDiscountHook.ConstructorParams memory p, uint256 startSalt)
        internal
        returns (EquityCarryDiscountHook deployed)
    {
        bytes memory initCode = abi.encodePacked(type(EquityCarryDiscountHook).creationCode, abi.encode(p));
        bytes32 initHash = keccak256(initCode);
        bytes32 salt;
        address predicted;
        bool found;
        for (uint256 i = startSalt; i < startSalt + 200_000; i++) {
            salt = bytes32(i);
            predicted =
                address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
            if ((uint160(predicted) & 0x3FFF) == 0x2888 && predicted.code.length == 0) {
                found = true;
                break;
            }
        }
        require(found, "salt not found");
        address addr;
        assembly {
            addr := create2(0, add(initCode, 32), mload(initCode), salt)
        }
        require(addr == predicted, "create2 mismatch");
        deployed = EquityCarryDiscountHook(addr);
    }

    function _defaultParams(address vaultAddr)
        internal
        view
        returns (IEquityCarryDiscountHook.ConstructorParams memory)
    {
        return IEquityCarryDiscountHook.ConstructorParams({
            initialAdmin: treasury,
            guardian: guardian,
            poolManager: address(pm),
            vault: vaultAddr,
            poolTickSpacing: 60,
            sellDiscountBps: 500, // 0.950x NAV
            resaleSpreadBps: -150, // 0.985x NAV
            resaleEnabled: true,
            dailyUsdcOutflowCap: 50_000e6,
            maxSingleSwapUsdc: 50_000e6,
            maxPrimaryFeedAge: 25 hours,
            mgmtFeeHaircutBps: 15,
            vaultPerfFeeBps: 500
        });
    }

    function setUp() public {
        vm.warp(INITIAL_TS);

        usdc = new MockToken("USD Coin", "USDC", 6);
        targetAsset = new MockToken("QQQx", "QQQx", 18);
        primaryFeed = new MockAggregator(500e8, INITIAL_TS);
        compliance = new MockCompliance();
        escrow = new MockCowEscrow();
        oracle = new MockOracle(address(targetAsset), address(primaryFeed), 500e18);

        vault = new MockVault(address(usdc), address(oracle), address(compliance), address(escrow));
        // 100,000 shares; 100 QQQx ($50k) + $100k sUSDfr - $40k Morpho debt = $110k NAV => $1.10/share (HWM = $1.10 baseline)
        vault.mint(alice, 80_000e18);
        vault.mint(bob, 20_000e18);
        targetAsset.mint(address(vault), 100e18);
        vault.setPositions(100_000e6, 100e18, 40_000e6);
        vault.setHighWaterMark(1.1e18);

        pm = new MockV4PoolManager();
        router = new ExternalV4Router(pm);

        hook = _deployHookAtValidFlags(_defaultParams(address(vault)), 0);
        pm.initialize(hook.poolKey(), hook.expectedInitSqrtPriceX96());

        address[] memory hooks = new address[](1);
        hooks[0] = address(hook);
        discountRouter = new EquityCarryDiscountRouter(treasury, address(pm), hooks);

        usdc.mint(treasury, 100_000e6);
        vm.startPrank(treasury);
        usdc.approve(address(hook), 100_000e6);
        hook.depositToken(address(usdc), 100_000e6);
        vm.stopPrank();

        usdc.mint(bob, 100_000e6);
    }

    function test_LockedDefaultsAndZeroHotkeyCustody() public view {
        IEquityCarryDiscountHook.ConfigView memory c = hook.config();
        assertEq(c.sellDiscountBps, 500);
        assertEq(c.resaleSpreadBps, -150);
        assertTrue(c.resaleEnabled);
        assertFalse(c.paused);
        assertEq(c.dailyUsdcOutflowCap, 50_000e6);
        assertEq(c.maxSingleSwapUsdc, 50_000e6);
        assertEq(c.maxPrimaryFeedAge, 25 hours);
        assertEq(c.mgmtFeeHaircutBps, 15);
        assertEq(c.vaultPerfFeeBps, 500);

        (uint256 usdcAvail, uint256 sharesAvail) = hook.availableLiquidity();
        assertEq(usdcAvail, 100_000e6);
        assertEq(sharesAvail, 0);
        assertTrue(hook.hasRole(hook.DEFAULT_ADMIN_ROLE(), treasury));
        assertTrue(hook.hasRole(hook.GUARDIAN_ROLE(), guardian));
        assertTrue(discountRouter.isHookAuthorized(address(hook)));
    }

    function test_ConstructorRejectsInvalidHookFlagsAndBadPricing() public {
        IEquityCarryDiscountHook.ConstructorParams memory p = _defaultParams(address(vault));
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        uint160 actualFlags = uint160(predicted) & 0x3FFF;
        if (actualFlags != 0x2888) {
            vm.expectRevert(
                abi.encodeWithSelector(
                    IEquityCarryDiscountHook.DiscountHook_InvalidHookAddress.selector, actualFlags, uint160(0x2888)
                )
            );
            new EquityCarryDiscountHook(p);
        }

        vm.prank(treasury);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_InvalidPricing.selector, uint16(200), int16(-150)
            )
        );
        hook.setPricingParams(200, -150, true);

        vm.prank(treasury);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_InvalidConfig.selector);
        hook.setRiskLimits(50_000e6, 50_000e6, 0);

        vm.prank(treasury);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_InvalidConfig.selector);
        hook.setRiskLimits(50_000e6, 50_000e6, 26 hours + 1);

        vm.prank(treasury);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_InvalidConfig.selector);
        hook.setRiskLimits(50_000e6, 50_001e6, 25 hours);
    }

    function test_BeforeInitializeRejectsRoguePoolAndExtremeSqrtPrice() public {
        EquityCarryDiscountHook hook2 = _deployHookAtValidFlags(_defaultParams(address(vault)), 50_000);
        V4PoolKey memory validKey = hook2.poolKey();
        uint160 validSqrt = hook2.expectedInitSqrtPriceX96();

        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_InvalidConfig.selector);
        pm.initialize(validKey, 4_295_128_740);

        V4PoolKey memory rogueKey = hook2.poolKey();
        rogueKey.fee = 3000;
        bytes32 roguePid = keccak256(abi.encode(rogueKey));
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_UnauthorizedPool.selector, roguePid, hook2.authorizedPoolId()
            )
        );
        pm.initialize(rogueKey, validSqrt);

        pm.initialize(validKey, validSqrt);
    }

    function test_ExternalPassiveLiquidityAlwaysForbidden() public {
        V4PoolKey memory k = hook.poolKey();
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_ExternalLiquidityForbidden.selector);
        router.tryAddLiquidity(k);
    }

    function test_H1_L1_RouterRejectsUnauthorizedHookBlackholeReceiversAndExpiredDeadline() public {
        // Unauthorized hook rejected
        EquityCarryDiscountHook rogueHook = _deployHookAtValidFlags(_defaultParams(address(vault)), 90_000);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                EquityCarryDiscountRouter.DiscountRouter_UnauthorizedHook.selector, address(rogueHook)
            )
        );
        discountRouter.swapExactIn(rogueHook, true, 100e18, 0, alice, INITIAL_TS + 60);

        // Blackhole receivers rejected (`address(0)`, `router`, `poolManager`, `hook`, `vault`, `usdc`, `targetAsset`)
        address[7] memory badReceivers = [
            address(0),
            address(discountRouter),
            address(pm),
            address(hook),
            address(vault),
            address(usdc),
            address(targetAsset)
        ];
        for (uint256 i = 0; i < badReceivers.length; i++) {
            vm.prank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    EquityCarryDiscountRouter.DiscountRouter_InvalidReceiver.selector, badReceivers[i]
                )
            );
            discountRouter.swapExactIn(hook, true, 100e18, 0, badReceivers[i], INITIAL_TS + 60);
        }

        // Expired deadline (`L-1`) rejected
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                EquityCarryDiscountRouter.DiscountRouter_Expired.selector, INITIAL_TS - 1, INITIAL_TS
            )
        );
        discountRouter.swapExactIn(hook, true, 100e18, 0, alice, INITIAL_TS - 1);

        // Unauthorized unlockCallback rejected
        vm.prank(address(pm));
        vm.expectRevert(EquityCarryDiscountRouter.DiscountRouter_UnauthorizedUnlock.selector);
        discountRouter.unlockCallback("");
    }

    function test_H2_MorphoLtvProximityRevertsBothLiveAndTracked() public {
        // Live LTV = 80.00% (>= emergencyDeleverageLtvBps 8000) -> reverts!
        oracle.setMorphoHealth(50_000e6, 40_000e6, 8_000);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_MorphoLtvUnsafe.selector, 8_000, uint16(8_000))
        );
        hook.quoteSellShares(100e18);

        // Live LTV masked by collateral donation (70% live), but tracked collateral gives 80% -> reverts!
        oracle.setMorphoHealth(57_143e6, 40_000e6, 7_000);
        vault.setTrackedMorphoCollShares(50_000e24); // $50k tracked vs $40k debt => 80% worst LTV
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_MorphoLtvUnsafe.selector, 8_000, uint16(8_000))
        );
        hook.quoteSellShares(100e18);
    }

    function test_H3_UncrystallizedFeeHaircutProtectsExitsAboveHWM() public {
        // Set HWM = $1.00 while live NAV = $1.10, direct mgmt haircut = 200 bps / perf fee = 2000 bps (hard bounds)
        vault.setHighWaterMark(1e18);
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(200, 2_000);

        // Accrued perf fee on $0.10 gain at 20% = $0.02/share; direct 200 bps mgmt haircut on $1.10 = $0.022/share.
        // True fee-haircutted exit NAV <= $1.058 (NOT gross $1.10)!
        (uint256 usdcOut, uint256 exitNav) = hook.quoteSellShares(1_000e18);
        assertLt(exitNav, 1.059e18);
        assertLt(usdcOut, 1_006e6); // 0.95 * 1.058 * 1000 = $1,005.10 vs gross $1,045!

        // Fund Hook with shares so resale quote works, and verify resale is NOT haircutted downward!
        vm.prank(alice);
        vault.transfer(address(hook), 1_000e18);
        (, uint256 buyNav) = hook.quoteBuyShares(500e6);
        assertApproxEqAbs(buyNav, 1.1e18, 2e6);
    }

    function test_H4_ReservedSurplusPositiveSplitAndUnwindingBlockSwaps() public {
        // (a) reservedTargetSurplus > max($1, 10 bps of $110k = $110) => 1 QQQx ($500) reverts!
        vault.setReservedTargetSurplus(1e18);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_ReservedSurplusPending.selector, uint256(500e6), uint256(110e6)
            )
        );
        hook.quoteSellShares(100e18);
        vault.setReservedTargetSurplus(0);

        // (b) Unadopted 2-for-1 stock split (`liveTarget = 200 QQQx > tracked = 100 QQQx`) blocks resale!
        vm.prank(alice);
        vault.transfer(address(hook), 1_000e18);
        targetAsset.mint(address(vault), 100e18); // +$50k unadopted surplus vs 50 bps ($550) threshold
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_UnadoptedTargetSurplus.selector, uint256(50_000e6), uint256(550e6)
            )
        );
        hook.quoteBuyShares(100e6);
        targetAsset.burn(address(vault), 100e18);

        // (c) Any non-Open RedeemEpochStatus (Unwinding=1, Claimable=2, future=3) blocks both exits and resales (`R2-L2`)
        vault.setRedeemStatus(1);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_RedeemEpochUnwinding.selector);
        hook.quoteSellShares(100e18);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_RedeemEpochUnwinding.selector);
        hook.quoteBuyShares(100e6);

        vault.setRedeemStatus(2);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_RedeemEpochUnwinding.selector);
        hook.quoteSellShares(100e18);
    }

    function test_H5_ReverseSplitClampsEffTargetAndNeverFabricatesPhantomNav() public {
        // Simulate 1-for-5 reverse stock split: live balance drops 100 -> 20 QQQx before syncTrackedBalances()
        // Price multiplies 5x ($500 -> $2500), so true vault target value is STILL 20 * $2500 = $50,000 ($1.10/share)!
        // Before H-5 fix, raw trackedTargetBalance (100) * $2500 = $250,000 fabricated $3.10/share phantom NAV!
        targetAsset.burn(address(vault), 80e18); // live = 20 QQQx, tracked still = 100 QQQx
        oracle.setPrice(2_500e18);
        primaryFeed.setRound(2_500e8, INITIAL_TS);

        vm.prank(alice);
        vault.transfer(address(hook), 1_000e18);
        (, uint256 buyNav) = hook.quoteBuyShares(500e6);
        assertApproxEqAbs(buyNav, 1.1e18, 2e6, "reverse split must NOT fabricate phantom NAV");
    }

    function test_M1_WeekendStalePrimaryFeedAndWeekdayHeartbeat() public {
        // 1. Primary 24/5 Chainlink feed stale (> 25h, e.g. weekend) reverts cleanly!
        vm.warp(INITIAL_TS + 26 hours);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_PrimaryFeedStale.selector,
                INITIAL_TS,
                INITIAL_TS + 26 hours,
                uint64(25 hours)
            )
        );
        hook.quoteSellShares(100e18);

        // 2. Quiet weekday 24h heartbeat + 30m OCR lag (24.5h <= 25h) PASSES cleanly (`R2-M1`)!
        primaryFeed.setRound(500e8, INITIAL_TS + 90 minutes); // age = 24.5 hours
        (uint256 okOut,) = hook.quoteSellShares(100e18);
        assertGt(okOut, 0);

        // 3. Refresh primary feed & verify fresh Chainlink 24/5 pricing updates both exit and resale quotes
        primaryFeed.setRound(520e8, INITIAL_TS + 26 hours);
        oracle.setPrice(520e18);

        vm.prank(alice);
        vault.transfer(address(hook), 1_000e18);
        (, uint256 sellNav) = hook.quoteSellShares(100e18);
        (, uint256 buyNav) = hook.quoteBuyShares(100e6);
        // 100 QQQx * $520 + $100k - $40k = $112k NAV => $1.12/share; exit applies fee haircuts, buy prices full NAV
        assertLt(sellNav, 1.12e18);
        assertApproxEqAbs(buyNav, 1.12e18, 2e6);
    }

    function test_M2_ConstantRateLeakyBucketImmuneToDustStarvation() public {
        // Zero fee haircut for exact cap math check
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);

        vm.startPrank(alice);
        vault.approve(address(discountRouter), 80_000e18);
        // Drain ~$49,951 of the $50,000 daily cap at t = 0
        discountRouter.swapExactIn(hook, true, 47_800e18, 0, alice, INITIAL_TS + 60);

        // Attacker performs 24 hourly dust exits of 1 share (~$1.04 each) to try to lock the bucket exponentially
        uint256 t = INITIAL_TS;
        for (uint256 h = 1; h <= 24; h++) {
            t += 1 hours;
            vm.warp(t);
            primaryFeed.setRound(500e8, t);
            discountRouter.swapExactIn(hook, true, 1e18, 0, alice, t + 60);
        }
        vm.stopPrank();

        // Under constant-rate linear decay, only the last ~$25 of dust remains — >$49,950 is available (NOT $31,600)!
        assertGt(hook.config().remainingDailyOutflowUsdc, 49_950e6);
    }

    function test_M3_RequestVaultRedeemRequiresKycAndUnwrapsClaims() public {
        vm.startPrank(alice);
        vault.approve(address(discountRouter), 10_000e18);
        discountRouter.swapExactIn(hook, true, 10_000e18, 0, alice, INITIAL_TS + 60);
        vm.stopPrank();

        // Fails closed while Hook is NOT KYC-allowlisted (`M-3`)
        vm.prank(treasury);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_HookNotKycAllowed.selector);
        hook.requestVaultRedeem(6_000e18);

        // Once Hook is KYC-allowlisted, requestVaultRedeem unwraps claims and queues cleanly
        compliance.setAllowed(address(hook), true);
        vm.prank(treasury);
        uint256 epId = hook.requestVaultRedeem(6_000e18);
        assertEq(vault.queuedShares(epId, address(hook)), 6_000e18);

        usdc.mint(address(vault), 6_600e6);
        vault.mockFinalizeRedeem(epId, address(hook), 6_600e6);
        vm.prank(treasury);
        assertEq(hook.claimVaultRedeem(epId, address(hook)), 6_600e6);

        // Withdraw remaining 4,000 shares directly to TreasurySafe
        vm.prank(treasury);
        hook.withdrawToken(address(vault), treasury, 4_000e18);
        assertEq(vault.balanceOf(treasury), 4_000e18);
    }

    function test_M5_InsolventVaultBlocksBothExitAndResale() public {
        vm.prank(alice);
        vault.transfer(address(hook), 1_000e18);

        // Make vault insolvent (gross $50k <= debt $60k; live navPerShareWad returns non-zero virtual offset dust!)
        targetAsset.burn(address(vault), 100e18);
        vault.setPositions(50_000e6, 0, 60_000e6);
        vault.setTrackedMorphoCollShares(100_000e24);
        oracle.setMorphoHealth(100_000e6, 60_000e6, 6_000); // keep LTV below 80% so M-5 check is isolated

        assertGt(vault.navPerShareWad(), 0, "virtual offset nav must be non-zero for M-5 repro");
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_ZeroNav.selector);
        hook.quoteSellShares(100e18);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_ZeroNav.selector);
        hook.quoteBuyShares(100e6);
    }

    function test_L3_QuotesEnforceCapsAndAvailableLiquidity() public {
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);

        // Exceeding $50k single-swap cap reverts in quoteSellShares with exact error selector
        // 60,000 shares * $1.10 * 0.95 = $62,700 > $50,000 cap
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_ExceedsSingleSwapCap.selector,
                uint256(62_699_999_999),
                uint256(50_000e6)
            )
        );
        hook.quoteSellShares(60_000e18);

        // Buying with 0 share inventory reverts in quoteBuyShares with exact error selector
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_InsufficientShareInventory.selector,
                uint256(92_293_493_308_805_638_208),
                uint256(0)
            )
        );
        hook.quoteBuyShares(100e6);
    }

    function test_R2L4_SanctionsCowCreditDepositsPausedAndGuardianBoundaries() public {
        // 1. Sanctions checks (`M-4`): router rejects blocked sender & receiver; hook rejects blocked tx.origin, withdrawToken, claimVaultRedeem
        vault.mint(sanctioned, 100e18);
        compliance.setBlocked(sanctioned, true);

        vm.prank(sanctioned);
        vm.expectRevert(
            abi.encodeWithSelector(EquityCarryDiscountRouter.DiscountRouter_SanctionedAddress.selector, sanctioned)
        );
        discountRouter.swapExactIn(hook, true, 100e18, 0, alice, INITIAL_TS + 60);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(EquityCarryDiscountRouter.DiscountRouter_SanctionedAddress.selector, sanctioned)
        );
        discountRouter.swapExactIn(hook, true, 100e18, 0, sanctioned, INITIAL_TS + 60);

        // Direct external router call where `tx.origin == sanctioned` is caught by Hook (`M-4`)
        vm.prank(alice);
        vault.approve(address(router), 100e18);
        V4PoolKey memory poolK = hook.poolKey();
        bool sellZeroForOne = !hook.usdcIsCurrency0();
        vm.prank(alice, sanctioned);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_SanctionedAddress.selector, sanctioned)
        );
        router.swap(
            poolK,
            V4SwapParams({
                zeroForOne: sellZeroForOne,
                amountSpecified: -int256(100e18),
                sqrtPriceLimitX96: sellZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            alice,
            alice
        );

        vm.prank(treasury);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_SanctionedAddress.selector, sanctioned)
        );
        hook.withdrawToken(address(usdc), sanctioned, 100e6);

        vm.prank(treasury);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_SanctionedAddress.selector, sanctioned)
        );
        hook.claimVaultRedeem(1, sanctioned);

        // 2. CoW escrow active / pendingCleanup blocks swaps
        escrow.setState(true, false);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_CowOrderInFlight.selector);
        hook.quoteSellShares(100e18);
        escrow.setState(false, true);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_CowOrderInFlight.selector);
        hook.quoteSellShares(100e18);
        escrow.setState(false, false);

        // 3. Unhealthy credit exit blocks swaps
        oracle.setHealthy(false);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_CreditExitUnhealthy.selector);
        hook.quoteSellShares(100e18);
        oracle.setHealthy(true);

        // 4. `vault.depositsPaused()` blocks resale while allowing exits
        vm.prank(alice);
        vault.transfer(address(hook), 500e18);
        vault.setDepositsPaused(true);
        (uint256 exitOk,) = hook.quoteSellShares(100e18);
        assertGt(exitOk, 0);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_ResaleDisabled.selector);
        hook.quoteBuyShares(100e6);
        vault.setDepositsPaused(false);

        // 5. Guardian can ONLY pause() and setResaleEnabled(false) — cannot unpause, re-enable resale, withdraw, or redeem
        bytes memory adminMissing =
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, guardian, bytes32(0));
        vm.startPrank(guardian);
        hook.setResaleEnabled(false);
        assertFalse(hook.config().resaleEnabled);
        vm.expectRevert(adminMissing);
        hook.setResaleEnabled(true);
        hook.pause();
        assertTrue(hook.config().paused);
        vm.expectRevert(adminMissing);
        hook.unpause();
        vm.expectRevert(adminMissing);
        hook.withdrawToken(address(usdc), treasury, 1e6);
        vm.expectRevert(adminMissing);
        hook.requestVaultRedeem(1e18);
        vm.stopPrank();

        // Unauthorized caller rejected on guardian actions
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_UnauthorizedGuardianCaller.selector, alice)
        );
        hook.pause();
    }

    function test_R2L4_OracleEdgesExactOutExitBucketCheckpointAndRouterControls() public {
        // 1. PrimaryFeed parity with EquityCarryOracle (`R2-L1`): roundId == 0, non-positive answer, incomplete round, and future updatedAt all revert
        primaryFeed.setRoundRaw(0, 500e8, INITIAL_TS, 0);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_PrimaryFeedInvalid.selector);
        hook.quoteSellShares(100e18);

        primaryFeed.setRoundRaw(5, 0, INITIAL_TS, 5);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_PrimaryFeedInvalid.selector);
        hook.quoteSellShares(100e18);

        primaryFeed.setRoundRaw(5, 500e8, INITIAL_TS, 4);
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_PrimaryFeedInvalid.selector);
        hook.quoteSellShares(100e18);

        primaryFeed.setRoundRaw(5, 500e8, INITIAL_TS + 1, 5);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEquityCarryDiscountHook.DiscountHook_PrimaryFeedStale.selector,
                INITIAL_TS + 1,
                INITIAL_TS,
                uint64(25 hours)
            )
        );
        hook.quoteSellShares(100e18);
        primaryFeed.setRound(500e8, INITIAL_TS);

        // 2. Exact-out exit swap (`amountSpecified > 0`) via ExternalV4Router + `setRiskLimits` bucket checkpoint
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);
        uint256 aliceSharesBefore = vault.balanceOf(alice);
        bool sellZeroForOne = !hook.usdcIsCurrency0();
        vm.startPrank(alice);
        vault.approve(address(router), 20_000e18);
        router.swap(
            hook.poolKey(),
            V4SwapParams({
                zeroForOne: sellZeroForOne,
                amountSpecified: int256(10_450e6), // exact $10,450 USDC out
                sqrtPriceLimitX96: sellZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            alice,
            alice
        );
        vm.stopPrank();
        assertApproxEqAbs(aliceSharesBefore - vault.balanceOf(alice), 10_000e18, 2e12);

        // Advance 12h (50% of $50k = $25k decays -> bucket drops to 0) then update cap via setRiskLimits
        vm.warp(INITIAL_TS + 12 hours);
        primaryFeed.setRound(500e8, INITIAL_TS + 12 hours);
        vm.prank(treasury);
        hook.setRiskLimits(20_000e6, 20_000e6, 25 hours);
        assertEq(hook.config().currentWindowOutflowUsdc, 0);
        assertEq(hook.config().remainingDailyOutflowUsdc, 20_000e6);

        // 3. Router slippage revert and hook revocation
        vm.startPrank(alice);
        vault.approve(address(discountRouter), 1_000e18);
        vm.expectRevert(
            abi.encodeWithSelector(
                EquityCarryDiscountRouter.DiscountRouter_SlippageExceeded.selector,
                uint256(1_044_999_999),
                uint256(2_000e6)
            )
        );
        discountRouter.swapExactIn(hook, true, 1_000e18, 2_000e6, alice, INITIAL_TS + 12 hours + 60);
        vm.stopPrank();

        vm.prank(treasury);
        discountRouter.setHookAuthorized(address(hook), false);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(EquityCarryDiscountRouter.DiscountRouter_UnauthorizedHook.selector, address(hook))
        );
        discountRouter.swapExactIn(hook, true, 1_000e18, 0, alice, INITIAL_TS + 12 hours + 60);
    }

    function test_R2L4_OppositeTokenOrdering_UsdcIsCurrency0Flipped() public {
        // Explicitly deploy a vault via CREATE2 on the opposite side of `usdc` so BOTH `usdcIsCurrency0 == true`
        // and `usdcIsCurrency0 == false` are tested in offline unit tests!
        bytes memory vInit = abi.encodePacked(
            type(MockVault).creationCode,
            abi.encode(address(usdc), address(oracle), address(compliance), address(escrow))
        );
        bytes32 vHash = keccak256(vInit);
        address deployedV2;
        for (uint256 i = 1; i < 10_000; i++) {
            address pred =
                address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(i), vHash)))));
            if ((address(usdc) < pred) != hook.usdcIsCurrency0()) {
                bytes32 s = bytes32(i);
                assembly {
                    deployedV2 := create2(0, add(vInit, 32), mload(vInit), s)
                }
                break;
            }
        }
        MockVault v2 = MockVault(deployedV2);
        v2.mint(alice, 100_000e18);
        targetAsset.mint(address(v2), 100e18);
        v2.setPositions(100_000e6, 100e18, 40_000e6);
        v2.setHighWaterMark(1.1e18);

        EquityCarryDiscountHook h2 = _deployHookAtValidFlags(_defaultParams(address(v2)), 120_000);
        assertEq(h2.usdcIsCurrency0(), !hook.usdcIsCurrency0(), "must flip usdcIsCurrency0 ordering");
        pm.initialize(h2.poolKey(), h2.expectedInitSqrtPriceX96());

        vm.startPrank(treasury);
        discountRouter.setHookAuthorized(address(h2), true);
        usdc.mint(treasury, 50_000e6);
        usdc.approve(address(h2), 50_000e6);
        h2.depositToken(address(usdc), 50_000e6);
        vm.stopPrank();

        // Exit & two-way resale through DiscountRouter on flipped currency ordering
        vm.startPrank(alice);
        v2.approve(address(discountRouter), 1_000e18);
        uint256 gotUsdc = discountRouter.swapExactIn(h2, true, 1_000e18, 1_000e6, alice, INITIAL_TS + 60);
        assertGt(gotUsdc, 1_000e6);

        usdc.approve(address(discountRouter), gotUsdc);
        uint256 gotShares = discountRouter.swapExactIn(h2, false, gotUsdc, 900e18, alice, INITIAL_TS + 60);
        vm.stopPrank();
        assertLt(gotShares, 1_000e18);
        assertGt(gotShares, 900e18);
    }

    function test_SellExactInAndTwoWayResaleExactOut_EarnsSpread() public {
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);

        (uint256 quotedOut,) = hook.quoteSellShares(10_000e18);
        assertApproxEqAbs(quotedOut, 10_450e6, 1);

        vm.startPrank(alice);
        vault.approve(address(router), 10_000e18);
        bool sellZeroForOne = !hook.usdcIsCurrency0();
        router.swap(
            hook.poolKey(),
            V4SwapParams({
                zeroForOne: sellZeroForOne,
                amountSpecified: -int256(10_000e18),
                sqrtPriceLimitX96: sellZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            alice,
            alice
        );
        vm.stopPrank();

        uint256 bobUsdcBefore = usdc.balanceOf(bob);
        vm.startPrank(bob);
        usdc.approve(address(router), 20_000e6);
        bool buyZeroForOne = hook.usdcIsCurrency0();
        router.swap(
            hook.poolKey(),
            V4SwapParams({
                zeroForOne: buyZeroForOne,
                amountSpecified: int256(10_000e18),
                sqrtPriceLimitX96: buyZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            bob,
            bob
        );
        vm.stopPrank();

        uint256 bobPaid = bobUsdcBefore - usdc.balanceOf(bob);
        assertApproxEqAbs(bobPaid, 10_835e6, 2);
        (uint256 usdcFinal, uint256 sharesFinal) = hook.availableLiquidity();
        assertEq(sharesFinal, 0);
        assertGe(usdcFinal, 100_385e6);
    }

    function test_RouterIsNonPayableAndZeroCustody() public {
        uint256 t2 = INITIAL_TS + 120;
        vm.warp(t2);
        primaryFeed.setRound(500e8, t2);

        vm.startPrank(alice);
        vault.approve(address(discountRouter), 1_000e18);
        uint256 usdcOut = discountRouter.swapExactIn(hook, true, 1_000e18, 1_000e6, alice, t2 + 60);
        vm.stopPrank();

        assertGt(usdcOut, 1_000e6);
        assertEq(usdc.balanceOf(address(discountRouter)), 0);
        assertEq(vault.balanceOf(address(discountRouter)), 0);
        assertEq(address(discountRouter).balance, 0);
        assertEq(address(hook).balance, 0);

        // Non-payable swapExactIn rejects attached ETH cleanly
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool ok,) = address(discountRouter).call{value: 1 wei}(
            abi.encodeCall(EquityCarryDiscountRouter.swapExactIn, (hook, true, 1e18, 0, alice, t2 + 60))
        );
        assertFalse(ok, "non-payable router must reject ETH");
    }

    function testFuzz_NoRoundTripExtraction(
        uint256 sharesIn,
        uint16 sellDiscBps,
        int16 resaleSpreadBps,
        int256 priceDeltaBps
    ) public {
        sharesIn = bound(sharesIn, 10e18, 25_000e18);
        sellDiscBps = uint16(bound(sellDiscBps, 100, 2_000));
        int256 minResale = int256(100) - int256(uint256(sellDiscBps));
        if (minResale < -300) minResale = -300;
        resaleSpreadBps = int16(bound(int256(resaleSpreadBps), minResale, 500));
        priceDeltaBps = bound(priceDeltaBps, -3_000, 3_000);

        vm.prank(treasury);
        hook.setPricingParams(sellDiscBps, resaleSpreadBps, true);

        int256 feedPx = (int256(500e8) * (10_000 + priceDeltaBps)) / 10_000;
        primaryFeed.setRound(feedPx, INITIAL_TS);
        oracle.setPrice(uint256(feedPx) * 1e10);

        (uint256 usdcOut,) = hook.quoteSellShares(sharesIn);
        vm.startPrank(alice);
        vault.approve(address(discountRouter), sharesIn);
        uint256 gotUsdc = discountRouter.swapExactIn(hook, true, sharesIn, 0, alice, INITIAL_TS + 60);
        vm.stopPrank();
        assertEq(gotUsdc, usdcOut);

        vm.startPrank(alice);
        usdc.approve(address(discountRouter), gotUsdc);
        uint256 sharesBack = discountRouter.swapExactIn(hook, false, gotUsdc, 0, alice, INITIAL_TS + 60);
        vm.stopPrank();

        assertLt(sharesBack, sharesIn, "round-trip extracted shares");
        (uint256 finalUsdc, uint256 finalShares) = hook.availableLiquidity();
        assertEq(finalUsdc, 100_000e6);
        assertEq(finalShares, sharesIn - sharesBack);
        assertGt(finalShares, 0);
    }

    function test_PrimaryFeedPriceSyncUpdatesBothExitAndResaleQuotes() public {
        vm.prank(alice);
        vault.transfer(address(hook), 2_000e18);

        // Downward Chainlink 24/5 tick ($500 -> $460): both exit and resale reprice symmetrically without deadlocking
        primaryFeed.setRound(460e8, INITIAL_TS);
        oracle.setPrice(460e18);
        (uint256 downExit, uint256 downExitNav) = hook.quoteSellShares(100e18);
        (uint256 downBuy, uint256 downBuyNav) = hook.quoteBuyShares(100e6);
        assertGt(downExit, 0);
        assertGt(downBuy, 0);
        assertLe(downExitNav, downBuyNav);
        assertApproxEqAbs(downBuyNav, 1.06e18, 2e6);

        // Upward Chainlink 24/5 tick ($460 -> $540): resale tracks full $1.14 NAV while exit applies fee haircuts
        primaryFeed.setRound(540e8, INITIAL_TS);
        oracle.setPrice(540e18);
        (uint256 upExit, uint256 upExitNav) = hook.quoteSellShares(100e18);
        (uint256 upBuy, uint256 upBuyNav) = hook.quoteBuyShares(100e6);
        assertGt(upExit, downExit);
        assertLt(upBuy, downBuy);
        assertLt(upExitNav, upBuyNav);
        assertApproxEqAbs(upBuyNav, 1.14e18, 2e6);
    }

    function test_PrimaryFeedDecoupledFromOracle_ZeroFeed_And_BadTargetPriceMode() public {
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);
        vm.prank(alice);
        vault.transfer(address(hook), 2_000e18);

        // 1. Decoupled: primaryFeed = $480 (< oracle = $500) => exit picks lower primaryNav ($1.08), buy picks higher vaultNav ($1.10)
        primaryFeed.setRound(480e8, INITIAL_TS);
        oracle.setPrice(500e18);
        (, uint256 exitNavLow) = hook.quoteSellShares(100e18);
        (, uint256 buyNavHigh) = hook.quoteBuyShares(100e6);
        assertApproxEqAbs(exitNavLow, 1.08e18, 2e6);
        assertApproxEqAbs(buyNavHigh, 1.1e18, 2e6);

        // 2. Decoupled: primaryFeed = $520 (> oracle = $500) => exit picks lower vaultNav ($1.10), buy picks higher primaryNav ($1.12)
        primaryFeed.setRound(520e8, INITIAL_TS);
        (, uint256 exitNavMid) = hook.quoteSellShares(100e18);
        (, uint256 buyNavTop) = hook.quoteBuyShares(100e6);
        assertApproxEqAbs(exitNavMid, 1.1e18, 2e6);
        assertApproxEqAbs(buyNavTop, 1.12e18, 2e6);

        // 3. Zero primaryFeed reverts `DiscountHook_PrimaryFeedInvalid`
        oracle.setPrimaryFeed(address(0));
        vm.expectRevert(IEquityCarryDiscountHook.DiscountHook_PrimaryFeedInvalid.selector);
        hook.quoteSellShares(100e18);
        oracle.setPrimaryFeed(address(primaryFeed));

        // 4. Non-AggregatorFeed oracle mode rejected at construction (`DiscountHook_InvalidConfig`)
        MockOracle erc4626Oracle = new MockOracle(address(targetAsset), address(primaryFeed), 500e18);
        erc4626Oracle.setTargetPriceMode(IEquityCarryOracle.TargetPriceMode.ERC4626Share);
        MockVault erc4626Vault =
            new MockVault(address(usdc), address(erc4626Oracle), address(compliance), address(escrow));
        IEquityCarryDiscountHook.ConstructorParams memory badP = _defaultParams(address(erc4626Vault));
        bytes memory initCode = abi.encodePacked(type(EquityCarryDiscountHook).creationCode, abi.encode(badP));
        bytes32 initHash = keccak256(initCode);
        bytes32 salt;
        for (uint256 i = 0; i < 200_000; i++) {
            address pred = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(i), initHash))))
            );
            if ((uint160(pred) & 0x3FFF) == 0x2888) {
                salt = bytes32(i);
                break;
            }
        }
        address deployed;
        assembly {
            deployed := create2(0, add(initCode, 32), mload(initCode), salt)
        }
        assertEq(deployed, address(0), "constructor must revert for non-AggregatorFeed targetPriceMode");
    }

    function test_CRV05_LeakyBucketCapReductionContinuousNoCliff() public {
        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);

        // Exit exact $50,000 USDC using exactOut via ExternalV4Router
        bool sellZeroForOne = !hook.usdcIsCurrency0();
        vm.startPrank(alice);
        vault.approve(address(router), type(uint256).max);
        router.swap(
            hook.poolKey(),
            V4SwapParams({
                zeroForOne: sellZeroForOne,
                amountSpecified: int256(50_000e6),
                sqrtPriceLimitX96: sellZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            alice,
            alice
        );
        vm.stopPrank();
        assertEq(hook.config().currentWindowOutflowUsdc, 50_000e6);

        // Governance tightens daily cap from $50k to $10k (5-day smooth decay at $10k/day)
        vm.prank(treasury);
        hook.setRiskLimits(10_000e6, 10_000e6, 25 hours);

        // 1 second before 24h boundary: ~$40,000.12 preserved outflow remains
        vm.warp(INITIAL_TS + 1 days - 1);
        uint256 before24h = hook.config().currentWindowOutflowUsdc;
        assertGt(before24h, 40_000e6);
        assertEq(hook.config().remainingDailyOutflowUsdc, 0);

        // Exact 24h boundary: MUST decay smoothly to exact $40,000 (ZERO cliff!)
        vm.warp(INITIAL_TS + 1 days);
        assertEq(hook.config().currentWindowOutflowUsdc, 40_000e6, "no 24h debt-erasure cliff");
        assertEq(hook.config().remainingDailyOutflowUsdc, 0);

        // 4 days: exact $10,000 remains (still at cap, remaining == 0)
        vm.warp(INITIAL_TS + 4 days);
        assertEq(hook.config().currentWindowOutflowUsdc, 10_000e6);
        assertEq(hook.config().remainingDailyOutflowUsdc, 0);

        // 4.5 days: exact $5,000 remains ($5,000 available)
        vm.warp(INITIAL_TS + 4 days + 12 hours);
        assertEq(hook.config().currentWindowOutflowUsdc, 5_000e6);
        assertEq(hook.config().remainingDailyOutflowUsdc, 5_000e6);

        // 5 days & 100 years: exact 0 outflow (full $10k cap available, zero overflow)
        vm.warp(INITIAL_TS + 5 days);
        assertEq(hook.config().currentWindowOutflowUsdc, 0);
        assertEq(hook.config().remainingDailyOutflowUsdc, 10_000e6);

        vm.warp(INITIAL_TS + 36_500 days);
        assertEq(hook.config().currentWindowOutflowUsdc, 0);
        assertEq(hook.config().remainingDailyOutflowUsdc, 10_000e6);
    }

    function testFuzz_CRV05_LeakyBucketCapReductionMonotonic(uint256 reducedCap, uint64 dt1, uint64 dt2) public {
        reducedCap = bound(reducedCap, 1e6, 50_000e6);
        dt1 = uint64(bound(dt1, 0, 365 days));
        dt2 = uint64(bound(dt2, dt1, 36_500 days));

        vm.prank(treasury);
        hook.setVaultFeeHaircuts(0, 0);

        bool sellZeroForOne = !hook.usdcIsCurrency0();
        vm.startPrank(alice);
        vault.approve(address(router), type(uint256).max);
        router.swap(
            hook.poolKey(),
            V4SwapParams({
                zeroForOne: sellZeroForOne,
                amountSpecified: int256(50_000e6),
                sqrtPriceLimitX96: sellZeroForOne
                    ? 4_295_128_740
                    : 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341
            }),
            alice,
            alice
        );
        vm.stopPrank();

        vm.prank(treasury);
        hook.setRiskLimits(reducedCap, reducedCap, 25 hours);

        vm.warp(INITIAL_TS + dt1);
        uint256 out1 = hook.config().currentWindowOutflowUsdc;
        vm.warp(INITIAL_TS + dt2);
        uint256 out2 = hook.config().currentWindowOutflowUsdc;

        assertLe(out2, out1, "outflow must be monotonically non-increasing");
        uint256 maxDelta = Math.mulDiv(reducedCap, uint256(dt2 - dt1), 1 days, Math.Rounding.Ceil);
        assertLe(out1 - out2, maxDelta, "decay must never exceed continuous linear rate");
    }

    function test_CRV06_VaultAllowlistActivationFailClosedAndRecovery() public {
        // Seed both physical shares (200) and ERC-6909 share claims (500 via exit) before turning on allowlist
        vm.startPrank(alice);
        vault.transfer(address(hook), 200e18);
        vault.approve(address(discountRouter), 1_000e18);
        discountRouter.swapExactIn(hook, true, 500e18, 1, alice, INITIAL_TS + 60);
        vm.stopPrank();
        compliance.setAllowed(address(hook), true);

        // Enable vault-local allowlist with only alice admitted (PoolManager and Hook NOT yet admitted)
        vault.setAllowlistEnabled(true);
        vault.setDepositorAllowed(alice, true);

        // 1. Exit quote & swap fail closed with explicit `DiscountHook_VaultAllowlistNotReady(pm)`
        bytes memory pmErr =
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_VaultAllowlistNotReady.selector, address(pm));
        vm.expectRevert(pmErr);
        hook.quoteSellShares(100e18);
        vm.prank(alice);
        vm.expectRevert(pmErr);
        discountRouter.swapExactIn(hook, true, 100e18, 1, alice, INITIAL_TS + 60);

        // 2. Physical-share resale (> 500 ERC-6909 claims -> requires physical transfer into PoolManager) fails closed
        vm.expectRevert(pmErr);
        hook.quoteBuyShares(650e6);

        // 3. Claim-unwrapping `requestVaultRedeem` (> 200 physical shares) fails closed with `DiscountHook_VaultAllowlistNotReady(hook)`
        bytes memory hookErr =
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_VaultAllowlistNotReady.selector, address(hook));
        vm.prank(treasury);
        vm.expectRevert(hookErr);
        hook.requestVaultRedeem(300e18);

        // 4. Admit PoolManager + Hook to vault-local `depositorAllowed`: ALL flows recover cleanly!
        vault.setDepositorAllowed(address(pm), true);
        vault.setDepositorAllowed(address(hook), true);

        vm.prank(alice);
        uint256 exitUsdc = discountRouter.swapExactIn(hook, true, 100e18, 1, alice, INITIAL_TS + 60);
        assertGt(exitUsdc, 0);

        // Physical resale (needs > 600 claim balance -> draws from physical 200 shares too)
        vm.startPrank(alice);
        usdc.mint(alice, 800e6);
        usdc.approve(address(discountRouter), 800e6);
        uint256 boughtShares = discountRouter.swapExactIn(hook, false, 700e6, 1, alice, INITIAL_TS + 60);
        vm.stopPrank();
        assertGt(boughtShares, 600e18);

        // Re-exit 400 shares into ERC-6909 claims, then unwrap + queue via `requestVaultRedeem`
        vm.prank(alice);
        discountRouter.swapExactIn(hook, true, 400e18, 1, alice, INITIAL_TS + 60);
        vm.prank(treasury);
        uint256 epId = hook.requestVaultRedeem(350e18);
        assertEq(vault.queuedShares(epId, address(hook)), 350e18);
    }

    function test_CRV07_WithdrawAndClaimRejectBlackholeDestinations() public {
        address[6] memory badWithdrawDests =
            [address(0), address(hook), address(pm), address(vault), address(usdc), address(targetAsset)];
        for (uint256 i = 0; i < badWithdrawDests.length; i++) {
            vm.prank(treasury);
            vm.expectRevert(
                abi.encodeWithSelector(
                    IEquityCarryDiscountHook.DiscountHook_InvalidDestination.selector, badWithdrawDests[i]
                )
            );
            hook.withdrawToken(address(usdc), badWithdrawDests[i], 100e6);
        }

        // Stray ERC-20 rescue also rejects sending the token to its own contract address (`to == token`)
        MockToken stray = new MockToken("Stray", "STR", 18);
        stray.mint(address(hook), 10e18);
        vm.prank(treasury);
        vm.expectRevert(
            abi.encodeWithSelector(IEquityCarryDiscountHook.DiscountHook_InvalidDestination.selector, address(stray))
        );
        hook.withdrawToken(address(stray), address(stray), 10e18);

        // `claimVaultRedeem` rejects the 5 blackhole destinations while still permitting `address(hook)` recycling
        address[5] memory badClaimDests = [address(0), address(pm), address(vault), address(usdc), address(targetAsset)];
        for (uint256 i = 0; i < badClaimDests.length; i++) {
            vm.prank(treasury);
            vm.expectRevert(
                abi.encodeWithSelector(
                    IEquityCarryDiscountHook.DiscountHook_InvalidDestination.selector, badClaimDests[i]
                )
            );
            hook.claimVaultRedeem(1, badClaimDests[i]);
        }
    }
}
