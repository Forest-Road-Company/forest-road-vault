// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.30;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {ICollateralRegistry} from "./interfaces/ICollateralRegistry.sol";
import {Config} from "./libraries/Config.sol";
import {IsUSDfr} from "./interfaces/IsUSDfr.sol";
import {Roles} from "./libraries/Roles.sol";
import {IContinuousAccrual, IAccrualToken} from "./interfaces/IContinuousAccrual.sol";
import {IAccrualExposure, IAccrualExposureRegistry} from "./interfaces/IAccrualExposure.sol";
import {IMintRedeemController} from "./interfaces/IMintRedeemController.sol";

/// @title CollateralRegistry
/// @notice Parameters for the configured collateral classes and their concentration accounting.
/// @dev Origination admission checks class, borrower and state exposure against each limit's
///      share of max(post-trade book, concentrationFloor). The bootstrap floor supplies an
///      assumed minimum book size; it does not disable admission checks.
///
///      Contractual cash interest and PIK capitalization may increase exposure beyond those
///      admission limits. Repayment, loss and cancellation may also increase the remaining
///      facilities' share of a shrinking book. None of these accounting transitions is a new
///      origination, and concentration limits must not prevent recording them.
///
///      Breach views disclose each dimension's share of the actual book, without the bootstrap
///      floor. Admission uses the floor and concentrationHeadroom reports the admissible amount.
///      Stored exposure transitions emit drift/healing events; continuously accruing unposted
///      interest is visible in the live views before the next posting event.
///
///      A permanent native-accrual binding includes unposted earned interest in both admission
///      and disclosure. Posting moves the same amount into stored exposure; repayments and losses
///      subtract stored exposure after the required posting. Class parameters remain subject to
///      the separate economic review recorded in the design documents.
contract CollateralRegistry is
    Initializable,
    AccessControlUpgradeable,
    UUPSUpgradeable,
    ICollateralRegistry,
    IAccrualExposureRegistry
{
    /// @custom:storage-location erc7201:forestroad.storage.CollateralRegistry
    struct RegistryStorage {
        mapping(uint256 classId => ClassParams) classes;
        mapping(uint256 classId => bool) known;
        mapping(uint256 classId => uint256) classExp;
        mapping(bytes32 borrowerId => uint256) borrowerExp;
        mapping(bytes32 stateId => uint256) stateExp;
        uint256 totalExp;
        uint16 borrowerLimitBps; // max share of total book per borrower
        uint16 stateLimitBps; // max share of total book per US state (tax-credit classes)
        // Bootstrap floor: the book size ASSUMED by the relative limits when the real book
        // is smaller, so a young book is not self-blocking while every dimension is still
        // capped at `limitBps * floor / BPS` in absolute terms. Governance-adjustable.
        uint256 concentrationFloor;
        // -- appended after the fields above (namespaced storage: appending is
        //    upgrade-safe). These are EVENT EDGE-DETECTION CACHES ONLY. Every breach view
        //    recomputes from the book, so a slot reading zero on a freshly upgraded proxy
        //    degrades to "announce the standing breach on the next sync", never to
        //    "silently report a clean book". `syncConcentrationBreaches` lets anyone
        //    perform that announcement immediately after an upgrade.
        uint256 overLimitBits; // bit classId-1 set while that class was last seen in breach
        mapping(bytes32 borrowerId => bool) borrowerOverLimit;
        mapping(bytes32 stateId => bool) stateOverLimit;
        // -- PER-BORROWER LIMIT OVERRIDE (append-only TAIL; must stay last) --------------
        // The global `borrowerLimitBps` assumes a vertical has many borrowers. That is false
        // for Digital Assets (ADR-0015), which is a SINGLE borrower by construction -- Forest
        // Road's own trading subsidiary. With one borrower the class and borrower dimensions
        // measure the SAME exposure, so the tighter one binds and the class's own limit
        // becomes unreachable configuration. `overridden` is a separate flag rather than
        // treating 0 as "unset", so an override of 0 bps (admit no new exposure -- a
        // wind-down borrower) stays expressible and cannot be confused with "use the global".
        mapping(bytes32 borrowerId => uint16) borrowerLimitOverrideBps;
        mapping(bytes32 borrowerId => bool) borrowerLimitOverridden;
        // -- OWNER DECISION 2026-08-07 (G2W): unattested past-due forward weight ---------
        // (append-only TAIL; must stay last.) The credit-risk policy weight that
        // `DefaultManager.pendingSeniorImpairment()` applies to the UNATTESTED, permissionless
        // past-due pool. It lives here, with the other governed credit-risk parameters (advance
        // rates, concentration limits), and NOT in DefaultManager, because DefaultManager has
        // very little EIP-170 headroom and is contended by three workstreams.
        //
        // ZERO MEANS UNSET, NOT "NO MARK" - see `pastDueWeightBps()`.
        uint256 pastDueWeightBps;
        // Continuous exposure source, appended after every historical field.
        address accrualReserve;
    }

    // keccak256(abi.encode(uint256(keccak256("forestroad.storage.CollateralRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant REGISTRY_STORAGE_LOCATION =
        0xd1052ad481f6f823017e987ee43475f3a84883a50e791c5b4260ba144e440700;

    /// @dev Largest exposure/floor for which `x * Config.BPS` cannot overflow. Every
    ///      admission keeps `totalExp` at or under this, so the concentration arithmetic
    ///      can never panic - least of all on the decrease path, which carries loss
    ///      realization and must never revert.
    uint256 private constant MAX_SAFE_EXPOSURE = type(uint256).max / Config.BPS;

    error Registry_ZeroAddress();
    /// @notice The continuous source cannot be replaced after its governed binding.
    error Registry_AccrualAlreadyBound();
    /// @notice The reserve must identify this registry and compatible, already bound modules.
    error Registry_InvalidAccrualReserve(address reserve);
    /// @notice Only the bound reserve may post already recognized virtual exposure.
    error Registry_AccrualReserveOnly(address caller);

    /// @notice Governance permanently bound the authoritative continuous exposure source.
    event AccrualReserveSet(address indexed reserve);
    /// @notice Already recognized interest was neutrally transferred into stored exposure.
    event AccruedExposureRecorded(
        uint256 indexed classId, bytes32 indexed borrowerId, bytes32 indexed stateId, uint256 amount
    );

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Initializes with launch-default limits; classes are seeded by the deploy
    ///         script via `setClass` so genesis parameters are explicit and evented.
    /// @param admin Governance timelock (sets classes and limits).
    /// @param upgrader Upgrade authority (timelock).
    function initialize(address admin, address upgrader) external initializer {
        if (admin == address(0) || upgrader == address(0)) revert Registry_ZeroAddress();
        __AccessControl_init();
        __UUPSUpgradeable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(Roles.UPGRADER_ROLE, upgrader);
        RegistryStorage storage $ = _storage();
        $.borrowerLimitBps = 1_500; // 15% of book per borrower (launch default)
        $.stateLimitBps = 2_500; // 25% of book per state (launch default)
        $.concentrationFloor = 25_000_000e18; // launch default; economic review pending
    }

    // -- governance -------------------------------------------------------

    /// @inheritdoc IAccrualExposureRegistry
    /// @dev Token binding and the controller's existing route establish the same reserve;
    ///      the bridge must identify this registry. All fixed-size address replies are validated
    ///      before storage is written. No legacy field or exposure is changed by binding.
    function setAccrualReserve(address reserve) external onlyRole(DEFAULT_ADMIN_ROLE) {
        RegistryStorage storage $ = _storage();
        if ($.accrualReserve != address(0)) revert Registry_AccrualAlreadyBound();
        if (reserve.code.length == 0) revert Registry_InvalidAccrualReserve(reserve);
        bytes memory data = _bindingReply(reserve, abi.encodeCall(IContinuousAccrual.accrualModules, ()), 224, reserve);
        uint256[7] memory words = abi.decode(data, (uint256[7]));
        for (uint256 i; i < 7; ++i) {
            if (words[i] > type(uint160).max || address(uint160(words[i])).code.length == 0) {
                revert Registry_InvalidAccrualReserve(reserve);
            }
        }
        IContinuousAccrual.Modules memory m = abi.decode(data, (IContinuousAccrual.Modules));
        if (m.registry != address(this)) revert Registry_InvalidAccrualReserve(reserve);
        data = _bindingReply(m.token, abi.encodeCall(IAccrualToken.accrualReserve, ()), 32, reserve);
        if (abi.decode(data, (uint256)) != uint256(uint160(reserve))) revert Registry_InvalidAccrualReserve(reserve);
        data = _bindingReply(m.controller, abi.encodeCall(IMintRedeemController.modules, ()), 96, reserve);
        uint256[3] memory route = abi.decode(data, (uint256[3]));
        if (
            route[0] != uint256(uint160(m.token)) || route[1] > type(uint160).max
                || route[2] != uint256(uint160(reserve))
        ) revert Registry_InvalidAccrualReserve(reserve);
        data = _bindingReply(m.bridge, abi.encodeWithSignature("modules()"), 64, reserve);
        uint256[2] memory bridgeRoute = abi.decode(data, (uint256[2]));
        if (bridgeRoute[0] != uint256(uint160(address(this))) || bridgeRoute[1] > type(uint160).max) {
            revert Registry_InvalidAccrualReserve(reserve);
        }
        data = _bindingReply(
            reserve, abi.encodeCall(IAccrualExposure.accrualExposure, (uint8(0), bytes32(0))), 32, reserve
        );
        uint256 unposted = abi.decode(data, (uint256));
        if ($.totalExp > MAX_SAFE_EXPOSURE || unposted > MAX_SAFE_EXPOSURE - $.totalExp) {
            revert Registry_InvalidAccrualReserve(reserve);
        }
        data = _bindingReply(reserve, abi.encodeCall(IAccrualExposure.accrualReservedExposure, ()), 32, reserve);
        if (abi.decode(data, (uint256)) > MAX_SAFE_EXPOSURE - $.totalExp - unposted) {
            revert Registry_InvalidAccrualReserve(reserve);
        }
        IAccrualExposure(reserve).requireAccrualIdle();
        $.accrualReserve = reserve;
        emit AccrualReserveSet(reserve);
    }

    /// @inheritdoc IAccrualExposureRegistry
    function accrualReserve() external view returns (address) {
        return _storage().accrualReserve;
    }

    /// @inheritdoc ICollateralRegistry
    function setClass(uint256 classId, ClassParams calldata p) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (classId == 0 || classId > Config.NUM_CLASSES) revert Registry_UnknownClass(classId);
        if (bytes(p.name).length == 0 || p.maxLtvBps == 0 || p.maxLtvBps > Config.BPS) revert Registry_BadParams();
        if (p.concentrationLimitBps == 0 || p.concentrationLimitBps > Config.BPS) revert Registry_BadParams();
        if (p.model == CollateralModel.MarkedToMarket) {
            // margin machinery must be coherent: draw < margin-call < liquidation,
            // and marks must have a freshness bound (ADR-0015)
            if (
                p.marginCallLtvBps <= p.maxLtvBps || p.liquidationLtvBps <= p.marginCallLtvBps
                    || p.liquidationLtvBps > Config.BPS || p.maxMarkAge == 0
            ) revert Registry_BadParams();
        } else {
            if (p.marginCallLtvBps != 0 || p.liquidationLtvBps != 0 || p.maxMarkAge != 0) {
                revert Registry_BadParams(); // receivable classes carry no margin params
            }
        }
        RegistryStorage storage $ = _storage();
        // The model selects different valuation, default and liquidation paths. Allowing
        // governance to flip it on a live class could make an existing facility appear in
        // both the receivable past-due pool and the marked-to-market default pool. Launch
        // classes therefore keep their genesis model for their entire lifetime.
        if ($.known[classId] && $.classes[classId].model != p.model) {
            revert Registry_ModelImmutable(classId);
        }
        $.classes[classId] = p;
        $.known[classId] = true;
        emit ClassSet(classId);
        // A tightened limit can put a standing book in breach with no exposure moving;
        // report it here rather than waiting for the next origination or repayment.
        _syncClassBreaches($);
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev OWNER DECISION (Forest Road, 2026-08-07). See
    ///      `Config.DEFAULT_PAST_DUE_WEIGHT_BPS` for the derivation of the launch value and
    ///      `DefaultManager.pendingSeniorImpairment` for how it is applied.
    ///
    ///      DO NOT DELETE THE ZERO SUBSTITUTION. This slot is appended to a namespaced storage
    ///      struct, so it reads ZERO on every proxy upgraded from a pre-G2W implementation. Zero
    ///      would mean "an unattested past-due mark carries no forward weight at all", which
    ///      re-opens H-5 (the permissionless senior protection disappears while a conflicted
    ///      servicer sits on the declaration - finding A-02 records that the attester IS the
    ///      servicer) and D5-03 (seniors priced at par while underwater). Reading zero as
    ///      "governance has not spoken, use the derived default" makes the SAFE value the one an
    ///      un-migrated proxy gets, and removes any need for a reinitializer.
    function pastDueWeightBps() public view returns (uint256 bps) {
        bps = _storage().pastDueWeightBps;
        if (bps == 0) bps = Config.DEFAULT_PAST_DUE_WEIGHT_BPS;
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev OWNER DECISION (Forest Road, 2026-08-07). Rounds UP: over-marking is the safe
    ///      direction (D5-03 records that UNDER-marking is the dangerous one), so the rounding
    ///      dust always lands against the exiting senior rather than in their favour.
    ///
    ///      CORRECTED (SWEEP-1 VAC-F1, 2026-08-08) - THIS HELPER IS NOT ON THE VALUE PATH, AND
    ///      THIS NOTE USED TO CLAIM IT WAS. It read: "DO NOT DELETE OR INLINE-SIMPLIFY THIS TO A
    ///      PASS-THROUGH. It is the single place the unattested past-due charge is discounted;
    ///      deleting the multiply restores the defect." MEASURED: neutralising the multiply here
    ///      (`amount * pastDueWeightBps() * 0`, compiling, both operands still referenced) left
    ///      `test_g2w_headlineScenarioNoLongerHaltsTheSeniorExit` and
    ///      `test_g2w_theUnattestedMarkStillStrictlyDepressesTheExit` GREEN, and reddened only the
    ///      two tests that call this helper AS THEIR OWN ORACLE. `pendingSeniorImpairment()` never
    ///      calls it: `conservativeSeniorMark` carries its own weighting, applied AFTER its clamp,
    ///      and `Fix_G2W-...t.sol` says so in its own body ("a DIFFERENT function from the one on
    ///      the value path"). The prior campaign's `M28_weighted_helper_is_passthrough` "DET_RED"
    ///      therefore proved an ORACLE moved, not that a live guard was killed.
    ///
    ///      WHAT IT IS FOR, STATED HONESTLY: it is the canonical, single-definition form of the
    ///      unattested discount - the reference every off-chain consumer, dashboard and test
    ///      oracle reads. AUDIT FIX (SWEEP-2 CSG-F5): this sentence used to end "...and the thing
    ///      `conservativeSeniorMark`'s inline weighting MUST AGREE WITH". IT CANNOT, AND MUST NOT BE
    ///      MADE TO. This helper has NO relief-ramp term, so it agrees with the value path only at
    ///      `elapsed == 0` and disagrees at every later point (MEASURED: helper 200,000e18 vs value
    ///      path 300,000e18 mid-ramp). Its seven in-tree oracle uses are all at `elapsed == 0`,
    ///      which is why nothing caught it. A dashboard reading it mid-ramp UNDER-reports the
    ///      discount by up to 100%; route such a consumer through `pastDueRampWeightBps(elapsed)`.
    ///      Keep it, keep it exact, and keep the round-UP direction (D5-03 records that
    ///      UNDER-marking is the dangerous one). But do NOT rely on a mutation here to certify the
    ///      value path, and do not add a "load-bearing" claim back without a named test on the
    ///      settlement path that falsifies it.
    function weightedPastDueImpairment(uint256 amount) public view returns (uint256) {
        return (amount * pastDueWeightBps() + Config.BPS - 1) / Config.BPS;
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev OWNER DECISION (Forest Road, 2026-08-07). THE RELIEF RAMP: the unattested weight is a
    ///      BENEFIT OF THE DOUBT WITH AN EXPIRY, not a permanent discount.
    ///
    ///      WHY IT EXPIRES. The doubt being extended is precisely "the servicer may not yet have had
    ///      time to attest". After one `Config.DEFAULT_REDEEM_COOLDOWN` - the same window a senior
    ///      must wait to exit - that doubt is spent: nobody has declared a default, nobody has
    ///      cleared the mark, and the facility is still overdue. So the relief winds off on its own,
    ///      with NO transaction from anyone, and the pre-G2W loud stop returns. This is what bounds
    ///      the D5-03 under-mark to a window instead of leaving it permanent.
    ///
    ///      LINEAR, AND MONOTONE NON-DECREASING IN `elapsed`. `w(0) = w0`, `w(ramp) = BPS`, and in
    ///      between `w0 + (BPS - w0)*elapsed/ramp`. Monotonicity matters: the reported mark must
    ///      never fall as time passes with nothing else changing, or a redeemer could profit purely
    ///      by waiting. Falsified by `testFuzz_g2w_ramp_theMarkNeverFallsAsTimePasses`.
    ///      (CITATION CORRECTED, SWEEP-1 VAC-F8: the name previously given here,
    ///      `test_g2w_ramp_theWeightIsMonotoneNonDecreasingInElapsed`, does not exist in the tree.
    ///      An unfollowable citation defeats the whole point of the "DO NOT DELETE, falsified by X"
    ///      convention - the next engineer greps, finds nothing, and concludes the guard is unpinned.)
    ///
    ///      THE `elapsed >= ramp` EARLY RETURN IS NOT AN OPTIMISATION - DO NOT DELETE IT. Without
    ///      it the linear term overshoots `BPS` for `elapsed > ramp`, i.e. an unattested mark past
    ///      the ramp would be charged MORE than an attested declared default of the same size, and
    ///      at large `elapsed` the multiply overflows. It is also the path an UNSET anchor takes
    ///      (`elapsed == block.timestamp`), which is the fail-safe. Falsified by
    ///      `test_g2w_ramp_theWeightShapeIsPinnedToLiterals` (CITATION CORRECTED, SWEEP-1 VAC-F8:
    ///      the name previously given, `test_g2w_ramp_pastTheRampTheWeightIsExactlyFullAndNeverMore`,
    ///      does not exist) and
    ///      `test_g2w_ramp_anUnsetAnchorFailsSafeToFullWeight`.
    ///      WHY THIS READS THE VAULT ITSELF INSTEAD OF BEING HANDED `totalAssets()`. Originally an
    ///      EIP-170 budget decision: generating the `IsUSDfr(...).totalAssets()` call inside
    ///      `DefaultManager.pendingSeniorImpairment` cost that contract a measured 115 bytes it did
    ///      not have. THAT REASON EXPIRED AT THE MERGE - the conservative-NAV arithmetic now lives
    ///      in `ConservativeImpairmentMath`, which is a fresh ~2 KB contract with room to spare, so
    ///      the call could be moved back. IT WAS DELIBERATELY NOT MOVED, for a reason that does not
    ///      expire: the vault read and the weight it feeds are ONE governed policy statement, and
    ///      keeping them in the same timelocked module means governance can never end up with a
    ///      weight it controls applied to a ceiling it does not. Moving it would also be a value-path
    ///      change with no test motivating it. The trade, unchanged: `CollateralRegistry` - which
    ///      has ~9.8 KB spare - carries a read edge to `sUSDfr`.
    ///
    ///      THE RECURSION TRAP MOVED HERE WITH IT. `totalAssets()` is
    ///      `USDfr.balanceOf(vault) - unvestedYield()`: two storage reads and a token balance, none
    ///      of which touches an impairment source. IT MUST NEVER BECOME `redemptionTotalAssets()`,
    ///      which calls back through `AssessedImpairmentSource` into
    ///      `DefaultManager.pendingSeniorImpairment` and therefore into THIS function - every
    ///      redemption would become an unbounded recursion.
    ///
    ///      `vault` IS CALLER-SUPPLIED AND THAT IS SAFE HERE. This function is `view`, writes
    ///      nothing, and its only production caller is `DefaultManager`, which passes its own
    ///      governance-configured vault. A third party calling it with a fabricated `vault` gets a
    ///      fabricated number back and moves no state; there is nothing to authenticate.
    /// @param pastDueSenior The past-due cohort's post-junior senior residual.
    /// @param residual The TOTAL post-junior senior residual (both cohorts), unweighted.
    /// @param vault The `sUSDfr` vault whose `totalAssets()` is layer 3's hard ceiling in
    ///        `realizeLoss`. Supplied by `DefaultManager` from its own configured storage.
    /// @param anchor `DefaultManager.pastDueReliefAnchor` - when the unattested cohort last went
    ///        empty -> non-empty. ZERO (unset) yields `elapsed == block.timestamp`, which is past
    ///        the ramp and therefore FULL weight: the fail-safe.
    /// @return mark The TOTAL conservative senior mark: the attested cohort at full weight plus the
    ///         unattested cohort clamped to executable capacity and then ramp-weighted.
    function conservativeSeniorMark(uint256 pastDueSenior, uint256 residual, address vault, uint256 anchor)
        external
        view
        returns (uint256 mark)
    {
        // `residual >= pastDueSenior` is a theorem of `DefaultManager.pendingSeniorImpairment`,
        // proved in that function's NatSpec. It is not re-checked here (house rule M6).
        uint256 declaredSenior = residual - pastDueSenior; // ATTESTED: full weight, never clamped
        uint256 vaultAssets = IsUSDfr(vault).totalAssets();
        uint256 elapsed = block.timestamp - anchor;
        // (1) THE EXECUTABLE BOUND, FIRST - and it never expires, because it is a structural fact
        //     about `realizeLoss`, not a benefit of the doubt. LOAD-BEARING: replacing
        //     `executable` with `vaultAssets` hands the unattested cohort the capacity the ATTESTED
        //     cohort can already spend this block, which double-counts layer 3. Falsified by
        //     `test_g2w_attestedCohortHasFirstClaimOnTheExecutableCapacity`.
        uint256 executable = vaultAssets > declaredSenior ? vaultAssets - declaredSenior : 0;
        uint256 amount = pastDueSenior < executable ? pastDueSenior : executable;
        // (2)+(3) THE RAMPED WEIGHT, SECOND. ORDER IS LOAD-BEARING - DO NOT SWAP. Weighting first
        //     and clamping second collapses to the clamp whenever the mark is large
        //     (`min(w*P, E) == E`), which is precisely the case the owner decision is about, and
        //     the fix then silently does nothing at any facility size above the clamp. Falsified by
        //     `test_g2w_clampBeforeWeightIsNotTheSameAsWeightBeforeClamp`.
        uint256 ramp = Config.DEFAULT_REDEEM_COOLDOWN;
        if (elapsed >= ramp) return declaredSenior + amount; // relief EXPIRED (or anchor unset)
        uint256 w0 = pastDueWeightBps();
        // Rounds UP, like `weightedPastDueImpairment`: over-marking is the safe direction, so the
        // rounding dust lands against the exiting senior rather than in their favour.
        mark = declaredSenior + (amount * (w0 + ((Config.BPS - w0) * elapsed) / ramp) + Config.BPS - 1) / Config.BPS;
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev OWNER DECISION (Forest Road, 2026-08-07). Exposed so operations, the audit register and
    ///      the frontend can answer "when does the loud stop return?" without re-deriving the ramp,
    ///      and so the reference model in `test/invariant/CreditInvariants.t.sol` can bound the
    ///      contract without duplicating the formula.
    ///
    ///      DELIBERATELY NOT USED BY `conservativeSeniorMark`. Inlining the ramp there is one
    ///      `SLOAD`-free branch; routing it through this function would make a mutation of THIS
    ///      body move both the contract and every test expectation derived from it in lockstep, and
    ///      the mutation would survive. The shape assertions in
    ///      `Fix_G2W-unattested-past-due-weight.t.sol` are pinned to LITERALS for the same reason.
    function pastDueRampWeightBps(uint256 elapsed) external view returns (uint256 bps) {
        if (elapsed >= Config.DEFAULT_REDEEM_COOLDOWN) return Config.BPS;
        bps = pastDueWeightBps();
        bps += ((Config.BPS - bps) * elapsed) / Config.DEFAULT_REDEEM_COOLDOWN;
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev OWNER DECISION (Forest Road, 2026-08-07). Timelocked governance only.
    ///
    ///      BOTH BOUNDS ARE LOAD-BEARING; DO NOT DELETE EITHER.
    ///        - `bps == 0` is rejected: a zero weight neuters `markPastDue` entirely and re-opens
    ///          H-5/D5-03. The decision was to weight the unattested mark DOWN, never off.
    ///        - `bps >= Config.BPS` is rejected: at or above parity the unattested mark carries the
    ///          same (or a greater) forward weight as an ATTESTED declared default - exactly the
    ///          defect the weight exists to close. Governance must not restore it by transaction.
    ///
    ///      OPERATIONAL NOTE - PAIR AN INCREASE WITH `AssessedImpairmentSource.clearAssessment()`.
    ///      This setter does NOT advance `DefaultManager.impairmentRevision`, so a professional
    ///      assessment standing under the old weight survives the change. The directions are not
    ///      symmetric: a DECREASE lowers `DefaultManager.pendingSeniorImpairment()` and the wrapper
    ///      caps the assessment at that live base, so it takes effect immediately; an INCREASE
    ///      raises the base while the (lower) assessment continues to price redemptions until it
    ///      expires - bounded by `MAX_ASSESSMENT_TTL` (30 days) and clearable in one transaction by
    ///      the same timelock that calls this function. Deliberately not wired through the revision
    ///      counter: it would need a storage write on a `view` path, which is impossible.
    function setPastDueWeight(uint256 bps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (bps == 0 || bps >= Config.BPS) revert Registry_InvalidPastDueWeight(bps);
        _storage().pastDueWeightBps = bps;
        emit PastDueWeightSet(bps);
    }

    /// @notice Sets the per-borrower concentration limit (bps of total book).
    function setBorrowerLimit(uint16 limitBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (limitBps == 0 || limitBps > Config.BPS) revert Registry_BadParams();
        _storage().borrowerLimitBps = limitBps;
        emit BorrowerLimitSet(limitBps);
    }

    /// @notice Sets a per-borrower concentration limit that overrides the global one.
    /// @dev Exists for the SINGLE-BORROWER VERTICAL case. `borrowerLimitBps` assumes a class
    ///      has many borrowers; Digital Assets (ADR-0015) has exactly one by construction, so
    ///      the class and borrower dimensions measure the same exposure and the tighter one
    ///      binds -- leaving that class's own `concentrationLimitBps` unreachable. Rather than
    ///      relax the global limit for every borrower in the book, governance names the
    ///      borrower and the number, on the record.
    ///
    ///      Deliberately NOT bounded by the class limit: borrower exposure is tracked GLOBALLY
    ///      across classes (`borrowerExp`), so there is no single class limit to bound it by.
    ///      The class dimension still applies independently, so the effective cap on a
    ///      single-borrower vertical is `min(classLimit, thisOverride)` and raising this
    ///      above the class limit simply makes the class limit binding again.
    ///
    ///      RELATED-PARTY DISCLOSURE: the intended first user of this is Forest Road's own
    ///      digital-assets subsidiary. Raising a related party's concentration allowance is a
    ///      governance act that must be visible, so it is timelocked, evented, and readable
    ///      via `effectiveBorrowerLimitBps`.
    /// @param borrowerId The borrower key.
    /// @param limitBps Max share of the book for this borrower (0 = admit no new exposure).
    function setBorrowerLimitOverride(bytes32 borrowerId, uint16 limitBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (limitBps > Config.BPS) revert Registry_BadParams();
        RegistryStorage storage $ = _storage();
        $.borrowerLimitOverrideBps[borrowerId] = limitBps;
        $.borrowerLimitOverridden[borrowerId] = true;
        emit BorrowerLimitOverrideSet(borrowerId, limitBps);
        _syncBorrowerBreach($, borrowerId); // the breach state may have just changed
    }

    /// @notice Removes a per-borrower override, returning that borrower to the global limit.
    /// @param borrowerId The borrower key.
    function clearBorrowerLimitOverride(bytes32 borrowerId) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        RegistryStorage storage $ = _storage();
        if (!$.borrowerLimitOverridden[borrowerId]) revert Registry_BadParams();
        delete $.borrowerLimitOverrideBps[borrowerId];
        delete $.borrowerLimitOverridden[borrowerId];
        emit BorrowerLimitOverrideCleared(borrowerId);
        _syncBorrowerBreach($, borrowerId);
    }

    /// @notice Sets the per-state concentration limit (bps of total book).
    function setStateLimit(uint16 limitBps) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (limitBps == 0 || limitBps > Config.BPS) revert Registry_BadParams();
        _storage().stateLimitBps = limitBps;
        emit StateLimitSet(limitBps);
    }

    /// @notice Sets the bootstrap concentration floor - the book size the relative limits
    ///         assume when the real book is smaller (see the contract-level note).
    /// @dev Bounded so the concentration arithmetic can never overflow. Raising the floor
    ///      raises every dimension's absolute allowance (`limitBps * floor / BPS`) on a book
    ///      below it; it can never disable the relative limits on a book above it. This is
    ///      the same class of governance power as `setClass`'s `concentrationLimitBps` and
    ///      is timelocked identically.
    function setConcentrationFloor(uint256 floor) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _requireAccrualIdle();
        if (floor > MAX_SAFE_EXPOSURE) revert Registry_BadParams();
        _storage().concentrationFloor = floor;
        emit ConcentrationFloorSet(floor);
    }

    // -- exposure accounting (credit layer) -------------------------------

    /// @inheritdoc ICollateralRegistry
    function recordExposureIncrease(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal)
        external
        onlyRole(Roles.CREDIT_ROLE)
    {
        _checkConcentration(classId, borrowerId, stateId, principal);
        RegistryStorage storage $ = _storage();
        $.classExp[classId] += principal;
        $.borrowerExp[borrowerId] += principal;
        if (stateId != bytes32(0)) $.stateExp[stateId] += principal;
        $.totalExp += principal;
        emit ExposureRecorded(classId, borrowerId, stateId, int256(principal));
        _syncClassBreaches($);
        _syncBorrowerBreach($, borrowerId);
        if (stateId != bytes32(0)) _syncStateBreach($, stateId);
    }

    /// @inheritdoc ICollateralRegistry
    function recordCapitalizedExposure(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal)
        external
        onlyRole(Roles.CREDIT_ROLE)
    {
        _requireAccrualFresh();
        RegistryStorage storage $ = _storage();
        // AN UNKNOWN CLASS IS STILL REFUSED. A capitalisation against a class that does not exist
        // is a wiring error, not a servicing act, and nothing legitimate reaches here with one.
        if (!$.known[classId]) revert Registry_UnknownClass(classId);
        // AN INACTIVE CLASS IS DELIBERATELY *NOT* REFUSED, and this is the second gate the
        // origination path applies that this one does not. Stated explicitly because it is a
        // behaviour change and an easy thing to "fix" back.
        //
        // `setClass(active: false)` stops the book taking on NEW exposure in a class. It is not a
        // statement that existing facilities have stopped accruing interest, and the borrower has
        // no say in it. If capitalisation reverted here, deactivating a class would freeze the
        // crank on every PIK facility in it, and a frozen crank does not merely fail: it stops
        // `ClaimBridge.nextPaymentDue` advancing and converts performing borrowers into
        // permissionlessly markable past-due facilities. That is the exact defect this function
        // exists to remove, reintroduced through a different lever. Governance keeps every tool it
        // had for a class it wants to wind down - it can decline to originate, and it can declare
        // and realise losses - without manufacturing a credit event against borrowers who are
        // paying as contracted. Pinned by
        // `test_PIK_anInactiveClassDoesNotFreezeTheCrank`.
        // The overflow bound stays too: the concentration arithmetic elsewhere in this contract
        // (and `_breaches` in particular) is only division-free and overflow-free inside it.
        if (principal > _numericHeadroom($, _totalExposure($))) revert Registry_PrincipalTooLarge();

        $.classExp[classId] += principal;
        $.borrowerExp[borrowerId] += principal;
        if (stateId != bytes32(0)) $.stateExp[stateId] += principal;
        $.totalExp += principal;
        emit ExposureRecorded(classId, borrowerId, stateId, int256(principal));
        emit CapitalizedExposureRecorded(classId, borrowerId, stateId, principal);
        // REPORTING IS PRESERVED IN FULL. The breach flags and the drift/heal events fire exactly
        // as they do on the origination path, so governance sees a class cross its limit here just
        // as it would there. The limit is not relaxed; it stops being a REVERT and stays a REPORT.
        _syncClassBreaches($);
        _syncBorrowerBreach($, borrowerId);
        if (stateId != bytes32(0)) _syncStateBreach($, stateId);
    }

    /// @inheritdoc IAccrualExposureRegistry
    /// @dev The reserve has already removed the same virtual amount and increased its local
    ///      recorded face. Write every native registry dimension before source-backed disclosure.
    ///      No origination concentration or active-class gate may veto contractual earned income.
    function recordAccruedExposure(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 amount) external {
        RegistryStorage storage $ = _storage();
        if ($.accrualReserve == address(0) || msg.sender != $.accrualReserve) {
            revert Registry_AccrualReserveOnly(msg.sender);
        }
        if (!$.known[classId]) revert Registry_UnknownClass(classId);
        if (amount > MAX_SAFE_EXPOSURE - _totalExposure($)) revert Registry_PrincipalTooLarge();
        $.classExp[classId] += amount;
        $.borrowerExp[borrowerId] += amount;
        if (stateId != bytes32(0)) $.stateExp[stateId] += amount;
        $.totalExp += amount;
        emit ExposureRecorded(classId, borrowerId, stateId, int256(amount));
        emit AccruedExposureRecorded(classId, borrowerId, stateId, amount);
        _syncClassBreaches($);
        _syncBorrowerBreach($, borrowerId);
        if (stateId != bytes32(0)) _syncStateBreach($, stateId);
    }

    /// @notice Removes the proved loss from the bound reserve's protected rounding continuation.
    /// @dev All ordinary credit writes retain idle admission; only the permanent source may continue.
    function recordAccruedWriteDown(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 amount) external {
        address reserve = _storage().accrualReserve;
        if (reserve == address(0) || msg.sender != reserve) revert Registry_AccrualReserveOnly(msg.sender);
        _decreaseExposure(classId, borrowerId, stateId, amount);
    }

    function _decreaseExposure(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal) private {
        RegistryStorage storage $ = _storage();
        if (
            $.classExp[classId] < principal || $.borrowerExp[borrowerId] < principal
                || (stateId != bytes32(0) && $.stateExp[stateId] < principal) || $.totalExp < principal
        ) revert Registry_ExposureUnderflow();
        $.classExp[classId] -= principal;
        $.borrowerExp[borrowerId] -= principal;
        if (stateId != bytes32(0)) $.stateExp[stateId] -= principal;
        $.totalExp -= principal;
        emit ExposureRecorded(classId, borrowerId, stateId, -int256(principal));
        // Reporting imposes no concentration veto on a repayment, default write-down or
        // cancellation. Effective source reads use the same capped, numerically bounded Book
        // as public disclosure. The idle gate above prevents overlapping host accounting.
        _syncClassBreaches($);
        _syncBorrowerBreach($, borrowerId);
        if (stateId != bytes32(0)) _syncStateBreach($, stateId);
    }

    /// @inheritdoc ICollateralRegistry
    function recordExposureDecrease(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal)
        external
        onlyRole(Roles.CREDIT_ROLE)
    {
        _requireAccrualIdle();
        _decreaseExposure(classId, borrowerId, stateId, principal);
    }

    /// @inheritdoc ICollateralRegistry
    function syncConcentrationBreaches(bytes32[] calldata borrowerIds, bytes32[] calldata stateIds) external {
        _requireAccrualIdle();
        RegistryStorage storage $ = _storage();
        _syncClassBreaches($);
        for (uint256 i = 0; i < borrowerIds.length; ++i) {
            _syncBorrowerBreach($, borrowerIds[i]);
        }
        for (uint256 i = 0; i < stateIds.length; ++i) {
            _syncStateBreach($, stateIds[i]);
        }
    }

    // -- views ------------------------------------------------------------

    /// @inheritdoc ICollateralRegistry
    function classParams(uint256 classId) external view returns (ClassParams memory) {
        RegistryStorage storage $ = _storage();
        if (!$.known[classId]) revert Registry_UnknownClass(classId);
        return $.classes[classId];
    }

    /// @inheritdoc ICollateralRegistry
    function checkConcentration(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal)
        external
        view
    {
        _checkConcentration(classId, borrowerId, stateId, principal);
    }

    /// @inheritdoc ICollateralRegistry
    function checkFundingConcentration(
        uint256 classId,
        bytes32 borrowerId,
        bytes32 stateId,
        uint256 principal,
        PendingExposure calldata pending
    ) external view {
        _requireAccrualFresh();
        RegistryStorage storage $ = _storage();
        if (!$.known[classId]) revert Registry_UnknownClass(classId);
        ClassParams storage p = $.classes[classId];
        if (!p.active) revert Registry_ClassInactive(classId);
        uint256 total = _totalExposure($);
        uint256 classAmount = _classExposure($, classId);
        uint256 borrowerAmount = _borrowerExposure($, borrowerId);
        uint256 stateAmount = _stateExposure($, stateId);
        if (
            pending.total > total || pending.classAmount > classAmount || pending.borrowerAmount > borrowerAmount
                || pending.stateAmount > stateAmount || pending.total < principal || pending.classAmount < principal
                || pending.borrowerAmount < principal || (stateId != bytes32(0) && pending.stateAmount < principal)
        ) revert Registry_InvalidPendingExposure();
        uint256 base = Math.max(total - pending.total + principal, $.concentrationFloor);
        uint256 wouldBe = classAmount - pending.classAmount + principal;
        if (_breaches(wouldBe, p.concentrationLimitBps, base)) {
            revert Registry_ConcentrationExceeded(classId, wouldBe, p.concentrationLimitBps);
        }
        wouldBe = borrowerAmount - pending.borrowerAmount + principal;
        uint16 bLimit = _borrowerLimit($, borrowerId);
        if (_breaches(wouldBe, bLimit, base)) {
            revert Registry_BorrowerConcentrationExceeded(borrowerId, wouldBe, bLimit);
        }
        if (stateId != bytes32(0)) {
            wouldBe = stateAmount - pending.stateAmount + principal;
            if (_breaches(wouldBe, $.stateLimitBps, base)) {
                revert Registry_StateConcentrationExceeded(stateId, wouldBe, $.stateLimitBps);
            }
        }
    }

    /// @inheritdoc ICollateralRegistry
    function classExposure(uint256 classId) external view returns (uint256) {
        return _classExposure(_storage(), classId);
    }

    /// @inheritdoc ICollateralRegistry
    function borrowerExposure(bytes32 borrowerId) external view returns (uint256) {
        return _borrowerExposure(_storage(), borrowerId);
    }

    /// @inheritdoc ICollateralRegistry
    function stateExposure(bytes32 stateId) external view returns (uint256) {
        return _stateExposure(_storage(), stateId);
    }

    /// @inheritdoc ICollateralRegistry
    function totalBookExposure() external view returns (uint256) {
        return _totalExposure(_storage());
    }

    /// @notice Current borrower/state limits (bps of total book) and bootstrap floor.
    function limits() external view returns (uint16 borrowerLimitBps, uint16 stateLimitBps, uint256 floor) {
        RegistryStorage storage $ = _storage();
        return ($.borrowerLimitBps, $.stateLimitBps, $.concentrationFloor);
    }

    /// @inheritdoc ICollateralRegistry
    function classConcentrationBps(uint256 classId) external view returns (uint256) {
        RegistryStorage storage $ = _storage();
        uint256 total = _totalExposure($);
        if (total == 0) return 0;
        return Math.mulDiv(_classExposure($, classId), Config.BPS, total);
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev Floor-independent on purpose: this is the DISCLOSURE fact ("is the book
    ///      actually above the cap right now"), not the admission test. A young book
    ///      below the bootstrap floor can read over-concentrated here and still admit
    ///      exposure - `concentrationHeadroom` is the authority on what is admissible.
    ///      `stateOver` is false when `stateId` is zero (classes carrying no state tag).
    function isOverConcentrated(uint256 classId, bytes32 borrowerId, bytes32 stateId)
        external
        view
        returns (bool classOver, bool borrowerOver, bool stateOver)
    {
        RegistryStorage storage $ = _storage();
        uint256 total = _totalExposure($);
        classOver = _breaches(_classExposure($, classId), $.classes[classId].concentrationLimitBps, total);
        borrowerOver = _breaches(_borrowerExposure($, borrowerId), _borrowerLimit($, borrowerId), total);
        stateOver = stateId != bytes32(0) && _breaches(_stateExposure($, stateId), $.stateLimitBps, total);
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev RECOMPUTED, never read from the cache. The cached bitmap exists only so the
    ///      drift/heal events fire once per transition; if it were served here it would
    ///      report a clean book in the window after an implementation upgrade, when the
    ///      appended slot still reads zero. That is the exact silent-breach condition this
    ///      fix exists to remove, so the view does the 5-class sweep itself.
    function overConcentratedClasses() external view returns (uint256 bitmap) {
        RegistryStorage storage $ = _storage();
        uint256 total = _totalExposure($);
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            if (_breaches(_classExposure($, c), $.classes[c].concentrationLimitBps, total)) bitmap |= 1 << (c - 1);
        }
    }

    /// @inheritdoc ICollateralRegistry
    function effectiveBorrowerLimitBps(bytes32 borrowerId) external view returns (uint16 limitBps, bool overridden) {
        RegistryStorage storage $ = _storage();
        return (_borrowerLimit($, borrowerId), $.borrowerLimitOverridden[borrowerId]);
    }

    /// @inheritdoc ICollateralRegistry
    function overConcentratedBorrowers(bytes32[] calldata borrowerIds) external view returns (bool[] memory over) {
        RegistryStorage storage $ = _storage();
        uint256 total = _totalExposure($);
        over = new bool[](borrowerIds.length);
        for (uint256 i = 0; i < borrowerIds.length; ++i) {
            // per-borrower: the limit is resolved INSIDE the loop, because an override
            // applies to one id and hoisting a single limit would misreport the others.
            over[i] = _breaches(_borrowerExposure($, borrowerIds[i]), _borrowerLimit($, borrowerIds[i]), total);
        }
    }

    /// @inheritdoc ICollateralRegistry
    function overConcentratedStates(bytes32[] calldata stateIds) external view returns (bool[] memory over) {
        RegistryStorage storage $ = _storage();
        uint256 total = _totalExposure($);
        uint16 limitBps = $.stateLimitBps;
        over = new bool[](stateIds.length);
        for (uint256 i = 0; i < stateIds.length; ++i) {
            over[i] = stateIds[i] != bytes32(0) && _breaches(_stateExposure($, stateIds[i]), limitBps, total);
        }
    }

    /// @inheritdoc ICollateralRegistry
    /// @dev Exact: `checkConcentration(classId, borrowerId, stateId, headroom)` passes and
    ///      `headroom + 1` reverts (fuzzed in the M-02 regression suite). Returns 0 for an
    ///      unknown or inactive class, for which no principal at all is admissible. The
    ///      result is always clamped to a value the admission path can actually accept, so
    ///      a "max" button wired to this view can never produce an undecodable panic - a
    ///      dimension that can never bind reports that clamp rather than `type(uint256).max`.
    function concentrationHeadroom(uint256 classId, bytes32 borrowerId, bytes32 stateId)
        external
        view
        returns (uint256)
    {
        RegistryStorage storage $ = _storage();
        if (!$.known[classId] || !$.classes[classId].active || !_accrualAvailable()) return 0;
        uint256 total = _totalExposure($);
        uint256 floor = $.concentrationFloor;

        uint256 room = _dimHeadroom(_classExposure($, classId), $.classes[classId].concentrationLimitBps, total, floor);
        uint256 bRoom = _dimHeadroom(_borrowerExposure($, borrowerId), _borrowerLimit($, borrowerId), total, floor);
        if (bRoom < room) room = bRoom;
        if (stateId != bytes32(0)) {
            uint256 sRoom = _dimHeadroom(_stateExposure($, stateId), $.stateLimitBps, total, floor);
            if (sRoom < room) room = sRoom;
        }
        uint256 numericRoom = _numericHeadroom($, total);
        return room < numericRoom ? room : numericRoom;
    }

    // -- internals --------------------------------------------------------

    /// @dev AUDIT FIX M-02. Every dimension is measured against `max(newTotal, floor)`:
    ///      above the floor that is the plain relative limit, below it an absolute
    ///      allowance of `limitBps * floor / BPS`. Keying the exemption on the BOOK rather
    ///      than on the bucket is what closes both halves of the finding - an origination
    ///      can neither CREATE a fresh breach on a mature book by staying under an absolute
    ///      floor, nor DEEPEN a standing one on a book of any size, at any floor setting.
    ///      A zero principal is always admitted: it moves nothing, so it can neither create
    ///      nor deepen a breach, and `checkConcentration(..., 0)` must stay a pure no-op.
    /// @dev The borrower limit actually in force: the per-borrower override when governance
    ///      has set one, else the global limit. EVERY read site -- admission, breach sync,
    ///      headroom and the disclosure views -- routes through here, so admission and
    ///      disclosure can never disagree about which number applies.
    /// @param $ Registry storage.
    /// @param borrowerId The borrower key.
    /// @return limitBps The effective limit in bps.
    function _borrowerLimit(RegistryStorage storage $, bytes32 borrowerId) private view returns (uint16 limitBps) {
        return $.borrowerLimitOverridden[borrowerId] ? $.borrowerLimitOverrideBps[borrowerId] : $.borrowerLimitBps;
    }

    function _checkConcentration(uint256 classId, bytes32 borrowerId, bytes32 stateId, uint256 principal)
        private
        view
    {
        _requireAccrualFresh();
        RegistryStorage storage $ = _storage();
        if (!$.known[classId]) revert Registry_UnknownClass(classId);
        ClassParams storage p = $.classes[classId];
        if (!p.active) revert Registry_ClassInactive(classId);
        if (principal == 0) return;

        uint256 total = _totalExposure($);
        // Keeps the book (and therefore every dimension) inside the range where the
        // concentration arithmetic cannot overflow, and fails with a decodable error rather
        // than a panic if a caller ever feeds an absurd principal.
        if (principal > _numericHeadroom($, total)) revert Registry_PrincipalTooLarge();
        uint256 floor = $.concentrationFloor;
        uint256 newTotal = total + principal;
        uint256 base = newTotal > floor ? newTotal : floor;

        uint256 wouldBe = _classExposure($, classId) + principal;
        if (_breaches(wouldBe, p.concentrationLimitBps, base)) {
            revert Registry_ConcentrationExceeded(classId, wouldBe, p.concentrationLimitBps);
        }

        wouldBe = _borrowerExposure($, borrowerId) + principal;
        uint16 bLimit = _borrowerLimit($, borrowerId);
        if (_breaches(wouldBe, bLimit, base)) {
            revert Registry_BorrowerConcentrationExceeded(borrowerId, wouldBe, bLimit);
        }

        if (stateId != bytes32(0)) {
            wouldBe = _stateExposure($, stateId) + principal;
            if (_breaches(wouldBe, $.stateLimitBps, base)) {
                revert Registry_StateConcentrationExceeded(stateId, wouldBe, $.stateLimitBps);
            }
        }
    }

    /// @dev Raw share test: does `exp` exceed `limitBps` of a book of `base`? Uses
    ///      `Math.mulDiv` (512-bit intermediate) so it CANNOT overflow for any inputs -
    ///      the decrease path calls this and must never be able to revert. Exact for
    ///      integers: `exp * BPS > limitBps * base` iff `exp > floor(limitBps * base / BPS)`.
    ///      An empty book reads false rather than dividing by zero.
    function _breaches(uint256 exp, uint16 limitBps, uint256 base) private pure returns (bool) {
        return exp > Math.mulDiv(uint256(limitBps), base, Config.BPS);
    }

    /// @dev Largest principal admissible on one dimension - the exact inverse of the
    ///      `_checkConcentration` rule, which is monotone in the amount added (the added
    ///      amount enters the left side with coefficient 1 and the right side with
    ///      coefficient `limitBps/BPS < 1`, or 0 below the floor), so the admissible set is
    ///      downward closed and the maximum is well defined.
    ///
    ///      Two regimes, whose union is taken:
    ///        A. `total + p <= floor` - measured against the floor, so `p <= limitBps *
    ///           floor / BPS - cur`, capped at `floor - total`;
    ///        B. `total + p > floor` - measured against the post-trade book, so
    ///           `p * (BPS - limitBps) <= limitBps * total - cur * BPS`.
    ///      The result is clamped to `MAX_SAFE_EXPOSURE - total` so the number handed back
    ///      is always one `checkConcentration` will accept rather than panic on.
    function _dimHeadroom(uint256 cur, uint16 limitBps, uint256 total, uint256 floor) private pure returns (uint256) {
        if (total >= MAX_SAFE_EXPOSURE) return 0;
        uint256 clamp = MAX_SAFE_EXPOSURE - total;
        if (floor > MAX_SAFE_EXPOSURE) floor = MAX_SAFE_EXPOSURE; // defensive: pre-bound state
        uint256 room = 0; // explicit: "nothing admissible" is the default answer

        // regime A - the bootstrap allowance, an ABSOLUTE cap of limitBps of the floor
        if (total <= floor) {
            uint256 allowance = Math.mulDiv(uint256(limitBps), floor, Config.BPS);
            if (allowance > cur) {
                uint256 a = allowance - cur;
                uint256 b = floor - total;
                room = a < b ? a : b;
            }
        }

        // regime B - the relative limit on the post-trade book
        uint256 ratioRoom;
        if (limitBps >= Config.BPS) {
            ratioRoom = clamp; // a dimension capped at the whole book can never bind
        } else {
            uint256 lhs = uint256(limitBps) * total;
            uint256 rhs = cur * Config.BPS;
            ratioRoom = lhs <= rhs ? 0 : (lhs - rhs) / (Config.BPS - uint256(limitBps));
        }
        // regime B only exists for amounts that actually push the book past the floor
        uint256 minForB = total > floor ? 0 : floor - total + 1;
        if (ratioRoom >= minForB && ratioRoom > room) room = ratioRoom;

        return room > clamp ? clamp : room;
    }

    /// @dev Recomputes and events transitions for the fixed class set. Source reads are constant
    ///      time and impose no concentration veto on repayments, write-downs or cancellations.
    function _syncClassBreaches(RegistryStorage storage $) private {
        uint256 total = _totalExposure($);
        uint256 prev = $.overLimitBits;
        bool aboveFloor = total > $.concentrationFloor;
        uint256 next = 0; // explicit: the recomputed breach set, bit classId-1
        for (uint256 c = 1; c <= Config.NUM_CLASSES; ++c) {
            uint16 limitBps = $.classes[c].concentrationLimitBps;
            uint256 exp = _classExposure($, c);
            uint256 bit = 1 << (c - 1);
            if (_breaches(exp, limitBps, total)) {
                next |= bit;
                if (prev & bit == 0) emit ConcentrationDrift(c, exp, total, limitBps, aboveFloor);
            } else if (prev & bit != 0) {
                emit ConcentrationHealed(c, exp, total, limitBps, aboveFloor);
            }
        }
        if (next != prev) $.overLimitBits = next;
    }

    /// @dev Per-borrower edge-detected disclosure. The borrower key set is unbounded and
    ///      not enumerable on-chain, so this fires for the borrower a write touches;
    ///      `syncConcentrationBreaches` covers any other id, and the full key set is
    ///      recoverable from the `ExposureRecorded` event stream. No concentration veto applies.
    function _syncBorrowerBreach(RegistryStorage storage $, bytes32 borrowerId) private {
        uint256 total = _totalExposure($);
        uint16 limitBps = _borrowerLimit($, borrowerId);
        uint256 exp = _borrowerExposure($, borrowerId);
        bool over = _breaches(exp, limitBps, total);
        if (over == $.borrowerOverLimit[borrowerId]) return;
        $.borrowerOverLimit[borrowerId] = over;
        bool aboveFloor = total > $.concentrationFloor;
        if (over) emit BorrowerConcentrationDrift(borrowerId, exp, total, limitBps, aboveFloor);
        else emit BorrowerConcentrationHealed(borrowerId, exp, total, limitBps, aboveFloor);
    }

    /// @dev Per-state counterpart of `_syncBorrowerBreach`, using the same effective source.
    function _syncStateBreach(RegistryStorage storage $, bytes32 stateId) private {
        if (stateId == bytes32(0)) return;
        uint256 total = _totalExposure($);
        uint16 limitBps = $.stateLimitBps;
        uint256 exp = _stateExposure($, stateId);
        bool over = _breaches(exp, limitBps, total);
        if (over == $.stateOverLimit[stateId]) return;
        $.stateOverLimit[stateId] = over;
        bool aboveFloor = total > $.concentrationFloor;
        if (over) emit StateConcentrationDrift(stateId, exp, total, limitBps, aboveFloor);
        else emit StateConcentrationHealed(stateId, exp, total, limitBps, aboveFloor);
    }

    /// @dev Total unposted interest is backed by the same reserve-local Book as every grouping.
    function _totalExposure(RegistryStorage storage $) private view returns (uint256) {
        return _effectiveExposure($, 0, bytes32(0), $.totalExp);
    }

    /// @dev Class identities use the source's explicit class-kind namespace.
    function _classExposure(RegistryStorage storage $, uint256 classId) private view returns (uint256) {
        return _effectiveExposure($, 1, bytes32(classId), $.classExp[classId]);
    }

    /// @dev Borrower identity zero retains its existing registry meaning.
    function _borrowerExposure(RegistryStorage storage $, bytes32 borrowerId) private view returns (uint256) {
        return _effectiveExposure($, 2, borrowerId, $.borrowerExp[borrowerId]);
    }

    /// @dev A zero state means no tagged state and is never charged a state exposure.
    function _stateExposure(RegistryStorage storage $, bytes32 stateId) private view returns (uint256) {
        if (stateId == bytes32(0)) return 0;
        return _effectiveExposure($, 3, stateId, $.stateExp[stateId]);
    }

    /// @dev Bound every effective dimension before multiplication in exact headroom arithmetic.
    function _effectiveExposure(RegistryStorage storage $, uint8 kind, bytes32 identity, uint256 stored)
        private
        view
        returns (uint256)
    {
        if ($.accrualReserve == address(0)) return stored;
        uint256 earned = IAccrualExposure($.accrualReserve).accrualExposure(kind, identity);
        if (stored > MAX_SAFE_EXPOSURE || earned > MAX_SAFE_EXPOSURE - stored) revert Registry_PrincipalTooLarge();
        return stored + earned;
    }

    /// @dev Future funded face is a numeric reservation, not a currently earned concentration.
    function _numericHeadroom(RegistryStorage storage $, uint256 total) private view returns (uint256) {
        uint256 remaining = MAX_SAFE_EXPOSURE - total;
        if ($.accrualReserve == address(0)) return remaining;
        uint256 reserved = IAccrualExposure($.accrualReserve).accrualReservedExposure();
        return reserved >= remaining ? 0 : remaining - reserved;
    }

    /// @dev Stale clocks block new admission, while the disclosure views retain their capped state.
    function _requireAccrualFresh() private view {
        address reserve = _storage().accrualReserve;
        if (reserve != address(0)) IContinuousAccrual(reserve).requireAccrualFresh();
    }

    /// @dev Price-independent decreases and governed changes require only a non-overlapping source.
    function _requireAccrualIdle() private view {
        address reserve = _storage().accrualReserve;
        if (reserve != address(0)) IAccrualExposure(reserve).requireAccrualIdle();
    }

    /// @dev Executable headroom is zero when the authoritative admission gate is unavailable.
    function _accrualAvailable() private view returns (bool) {
        address reserve = _storage().accrualReserve;
        if (reserve == address(0)) return true;
        try IContinuousAccrual(reserve).requireAccrualFresh() {
            return true;
        } catch {
            return false;
        }
    }

    /// @dev A malformed fixed-ABI governance probe cannot partially establish permanent binding.
    function _bindingReply(address target, bytes memory request, uint256 size, address reserve)
        private
        view
        returns (bytes memory data)
    {
        bool ok;
        (ok, data) = target.staticcall(request);
        if (!ok || data.length != size) revert Registry_InvalidAccrualReserve(reserve);
    }

    /// @dev Role membership is immutable during a source accounting or delivery callback.
    function _grantRole(bytes32 role, address account) internal override returns (bool) {
        _requireAccrualIdle();
        return super._grantRole(role, account);
    }

    /// @dev Includes governed revocation and a holder's own renunciation.
    function _revokeRole(bytes32 role, address account) internal override returns (bool) {
        _requireAccrualIdle();
        return super._revokeRole(role, account);
    }

    /// @dev An upgrade cannot replace source-facing accounting during a protected operation.
    function _authorizeUpgrade(address) internal view override onlyRole(Roles.UPGRADER_ROLE) {
        _requireAccrualIdle();
    }

    function _storage() private pure returns (RegistryStorage storage $) {
        assembly {
            $.slot := REGISTRY_STORAGE_LOCATION
        }
    }
}
