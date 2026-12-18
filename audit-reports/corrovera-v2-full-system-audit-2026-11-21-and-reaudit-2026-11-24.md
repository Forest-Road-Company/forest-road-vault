# Forest Road Vault V2: Full-System Pre-Upgrade Audit & LMV Delta Re-Audit — Public Executive Summary

- **Issued By:** Corrovera Security (external AI-assisted, deterministic execution, and live-fork engagement; see Methodology Disclosure below)
- **Engagement Dates (UTC):** `2026-11-21` (Full-System Pre-Upgrade Audit), `2026-11-23` (LMV Delta Audit), `2026-11-24` (LMV Delta Re-Audit **`PASS`**)
- **Live Mainnet Activation:** Stage 1 executed `2026-11-29` (`0x8344...6b3e`); **Stage 2 executed `2026-12-06` at block `26,569,101` (`0xdd4b...00f3`)**
- **Reviewed Baselines:** Full-system candidate `1a26a72b` -> delta repair `58e651f1` (blocked, never deployed) -> final audited remediation `ee9b228a` (`ee9b228ad05e5a5888c1aa496ea53318036d37a3`)
- **Authoritative Web Register:** [`https://forestroadvault.com/docs/audit/2026-11-21-lmv-full-system-corrovera`](https://forestroadvault.com/docs/audit/2026-11-21-lmv-full-system-corrovera) and [`https://forestroadvault.com/docs/audit/2026-11-24-lmv-protocol-delta-reaudit-corrovera`](https://forestroadvault.com/docs/audit/2026-11-24-lmv-protocol-delta-reaudit-corrovera)
- **Methodology Disclosure:** This public executive summary reproduces the published findings, dispositions, caveats, and live deployment status from Forest Road Vault's public Audit Register. Corrovera engagements combine multi-lineage automated review with deterministic Foundry/Node test, mutation, and mainnet-fork execution; they do **not** claim to be an unqualified third-party human security audit. Raw working archives and reproduction recipes remain withheld under [SECURITY.md](../SECURITY.md).

---

## 1. Executive Summary

Between **21 November and 24 November 2026**, Corrovera Security conducted a three-stage pre-upgrade security engagement covering Forest Road Vault V2's Live Mainnet Verification (LMV) upgrade candidate:

| Stage | Date (UTC) | Commit | Verdict | Key Outcome |
| --- | --- | --- | --- | --- |
| **Full-System Pre-Upgrade Audit** | `2026-11-21` | `1a26a72b` | `CONDITIONAL_GO` | **0 Critical, 0 High**, 2 Medium (`FRV-NEW-01..02`), 5 Low (`FRV-NEW-03..07`) across 22 workstreams (all 98 production Ethereum V2 Solidity files, Stage 1 release-monitor, BSC bridge contracts, off-chain keepers, live Railway liquidation-bot snapshot, and frontend). |
| **LMV Protocol Delta Audit** | `2026-11-23` | `58e651f1` | `NO-GO` | Blocked promotion on 5 delta findings (`CORR-DELTA-01..05`, including 2 High and 1 Medium). Commit `58e651f1` was never deployed to mainnet proxies. |
| **LMV Delta Re-Audit** | `2026-11-24` | `ee9b228a` | **`PASS`** | All 5 delta findings (`CORR-DELTA-01..05`) and surviving `Mutant M3` verified **CLOSED** (`10/10` delta mutations killed; `0` new or regressed Solidity defects). Paired with `66/66` green hosted CI `Security gates` Run #753 and green `Persisted counterexample gate` Run #664. |
| **Mainnet Stage 1 & Stage 2 Execution** | `2026-11-29` & `2026-12-06` | `ee9b228a` | **LIVE** | All 38 newly compiled Stage 2 contracts and libraries verified `exact_match` (`38/38`) on Sourcify (block `26,486,122`). Stage 2 executed `2026-12-06` at block `26,569,101` (`0xdd4b...00f3`), upgrading all 11 core UUPS proxies, activating `ConservativeExitImpairmentSource` (`0x4385...e8CC`), and closing `LMV-09`, `LMV-14`, `LMV-18`, `FRV-NEW-01`, and `FRV-NEW-03..07` on live Ethereum mainnet proxies. |

---

## 2. Full-System Audit Scope (`2026-11-21`, `1a26a72b`)

Corrovera's 22-workstream dual-prong pre-upgrade review examined:

1. **All 98 production Ethereum V2 Solidity files** (core accounting, `USDfr`, `sUSDfr`, `MintRedeemController`, `ReserveManager`, `RedemptionQueue`, `ClaimBridge`, `WaterfallEngine`, `DefaultManager`, `CollateralRegistry`, `AttestationOracle`, `ComplianceRegistry`, `CuratorModule`, `PointsModule`, governance/timelock, and `ConservativeExitImpairmentSource`).
2. **Stage 1 preliminary release-monitor bundle** (15 components deployed `2026-11-20`).
3. **BNB Smart Chain bridge contracts** and cross-chain accounting boundaries.
4. **Off-chain keeper suites** and a captured snapshot of the live Railway `liquidation-bot` image.
5. **Frontend logic and contract-UI sync suites.**

The review verified 11 targeted LMV remediation items (including contract fixes for `LMV-09` and `LMV-18`), challenged 24 reachability hypotheses, found **zero Critical and zero High blockers**, and confirmed seven new/residual findings (`FRV-NEW-01` through `FRV-NEW-07`).

---

## 3. Finding Register & Current Dispositions

### 3.1 Full-System Pre-Upgrade Findings (`2026-11-21`)

| ID | Severity | Summary | Current Status |
| --- | --- | --- | --- |
| `FRV-NEW-01` | Medium | Double points-hook token paths could fail closed under the 16.78M transaction gas cap if governance replaced `PointsModule` with a gas-burning contract. | **Remediated** in `ee9b228a`; verified in `2026-11-24` re-audit; live on proxies `2026-12-06` (`0xdd4b...00f3`). |
| `FRV-NEW-02` | Medium | Deployed 5 November Railway `liquidation-bot` image lacked `HV-01` `coldReliefGasOverride()` and `JO-08` per-marked-leg gas scaling. | **Open (operational confirmation pending):** Audited `ee9b228a` (`HV-01`/`JO-08`) was rolled out and live-verified on Railway `2026-11-25` and upgraded `2026-12-06` with batched scans and secondary RPC failover; retained **Open** pending independent Corrovera confirmation and live liquidation execution. |
| `FRV-NEW-03` | Low | `SettlementWithheld` `requestId` attribution when the next queue head quotes zero. | **Remediated** in `ee9b228a`; live `2026-12-06`. |
| `FRV-NEW-04` | Low | Chunk-2 `Queue_NoLiquidity` wedge after liquidity drops below the settlement floor. | **Remediated** in `ee9b228a`; live `2026-12-06`. |
| `FRV-NEW-05` | Low | Dormant PIK repayment did not sync `ClaimBridge.nextPaymentDue`. | **Remediated** in `ee9b228a`; live `2026-12-06`. |
| `FRV-NEW-06` | Low | EIP-150 63/64 forwarding precision in `PointsHookGas.requireSafeFailure`. | **Remediated** in `ee9b228a`; live `2026-12-06`. |
| `FRV-NEW-07` | Low | Affordable full-head rejection when nominal remaining share budget rounds to zero assets. | **Remediated** in `ee9b228a`; live `2026-12-06`. |

### 3.2 LMV Delta Audit & Re-Audit Closure (`2026-11-23` -> `2026-11-24`)

| ID | Severity | Summary | Closure Status (`ee9b228a`) |
| --- | --- | --- | --- |
| `CORR-DELTA-01` | High | Extracting `drawForSeniorExit` into `DefaultLossLib` increased `DefaultManager` link references from 3 to 4, breaking `library-link-binding` / CI `deployment-ceremony`. | **CLOSED** (`2026-11-24` re-audit `PASS`; CI Run #753 `66/66` PASS). |
| `CORR-DELTA-02` | High | `CuratorModule._callPoints` swallowed observer failures regardless of caller-supplied gas, allowing tight-gas withdrawal to skip `onCuratorStakeChange` and leave phantom 5x curator points. | **CLOSED** (`2026-11-24` re-audit `PASS`; live `2026-12-06`). |
| `CORR-DELTA-03` | Medium | `RedemptionQueue._canReachSettlementFloor` walked queued heads without checking `redeemCooldown`, allowing a sub-floor eligible head followed by a cooling request to latch `isSettling() == true`. | **CLOSED** (`2026-11-24` re-audit `PASS`; live `2026-12-06`). |
| `CORR-DELTA-04` | Low | Targeted mutation `M3` deleting the zero-value later-head guard survived the unit suite. | **CLOSED** (`Mutant M3` killed; `10/10` delta mutations killed). |
| `CORR-DELTA-05` | Low | `CuratorModule.claimClosedRound` emitted `_notifyPoints` before bounded 32-hop `_settleStaleRound` reached `pool.round`. | **CLOSED** (`2026-11-24` re-audit `PASS`; live `2026-12-06`). |
| `CORR-REAUDIT-04` | High (CI gate) | Hosted `Security gates` Run #753 had jobs still running / 1 transient runner error at the `08:20 UTC` sealing snapshot. | **CLOSED** (`11:45 UTC`, `2026-11-24`: `66/66` jobs PASS + `Persisted counterexample gate` Run #664 PASS). |

### 3.3 Accepted / Deferred Pre-Existing Items (Retained Visible)

None of the following pre-existing touched-file items was introduced or worsened by `ee9b228a`; all remain explicitly documented on the Audit Register rather than silently dropped:

- **`CORR-REAUDIT-01` (Medium, Deferred under Owner Option A, `2026-11-24`):** Bounded open-settlement budget-refresh recovery when settlement runs under `MAX_REQUESTS = 1`. Forest Road froze `ee9b228a` to preserve the `PASS`, retained operational batch sizing (`MAX_REQUESTS` up to 25) on `queue-keeper`, and queued contract hardening for the next scheduled `RedemptionQueue` / `CuratorModule` upgrade.
- **`CORR-DELTA-06..09` and `CORR-REAUDIT-02..03` (Low / Informational, Accepted or Deferred):** `ADR-0022/A1` `stopReason == 2` heartbeat semantics, Timelock UUPS recovery if `custodyLossUnabsorbed()` reverted, admin-only `setEpochDuration` upper bound, and zero-residual `CommitmentLedger` delegatecall.
- **Prior LMV items closed live (`2026-12-06`):** `LMV-09`, `LMV-14`, and `LMV-18` were remediated on live Ethereum mainnet proxies when Stage 2 executed (`0xdd4b...00f3`).

---

## 4. Subsequent December 2026 Updates Beyond `ee9b228a`

Following the `2026-12-06` Stage 2 upgrade, targeted December 2026 Corrovera engagements cleared subsequent protocol changes:

- **US 30/360 Period-Exact Accrual (`2026-12-01`):** `0 C / 0 H / 0 M / 0 L` (`3dce20a2` / `87d83c96`); executed live on Ethereum mainnet `2026-12-13` via `FRV-30360-01` (block `26,619,580`, tx `0xcbbf...5e97`).
- **Step 0 Option-1 `sUSDfr` (`2026-12-07`):** `UNCONDITIONAL GO` (`6a738602`, `0 C / 0 H / 0 M`); executed live `2026-12-13` via `FRV-YN-STEP0-01` (upgrading `sUSDfr` to `0x00Be...A3f2`).
- **Yield Network Vault v5.0 Option A (`2026-12-13`):** Round-2 **`GO`** (`0023e07c`, `0 C / 0 H / 0 M / 0 L`, `11/11` closed); see [`corrovera-yield-network-vault-v5-audit-2026-12-13.md`](corrovera-yield-network-vault-v5-audit-2026-12-13.md).
- **Core Smart-Contract & 4-Chain Verification Brief (`2026-12-14`):** `0 C / 0 H / 0 M` across `1,378,304` stateful invariant calls (including `2,048` live mainnet fork calls at block `26,626,822`) and `0`-wei 4-chain bridge supply conservation; see [`FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md`](FOREST_ROAD_VAULT_CORE_VERIFICATION_BRIEF_2026-12-14.md).

---

## 5. Limits and Methodological Notes

- The `2026-11-24` re-audit verified the `58e651f1 -> ee9b228a` delta (`CuratorModule.sol`, `RedemptionQueue.sol`, tests, and tooling pins) and confirmed `DefaultManager.sol` and `DefaultLossLib.sol` byte-identical to `58e651f1`. Two open-weight panel stages ended incomplete due to upstream HTTP 502 errors and were compensated by full frontier panel coverage, single-model open-weight review, and Foundry PoC/mutation adjudication. Pinned Slither `0.11.5` passed exit 0 in local and hosted CI gates.
- No automated or AI-assisted security review proves a protocol risk-free or replaces independent third-party human audit, real-world legal/credit diligence, or operational custody controls.
