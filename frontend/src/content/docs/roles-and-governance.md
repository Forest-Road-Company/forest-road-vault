# Access-Control Matrix, Forest Road Vault

**Audience:** external auditors. Derived from `src/libraries/Roles.sol`, the V2 deployment
handover and `script/ValidateMainnetProductionV2.s.sol`, which asserts the live topology,
positive and negative holdings (updated 18 December 2026 for 13 December `FRV-30360-01`,
`FRV-YN-STEP0-01`, and `YieldNetworkVault` v5.0 Option A). Across all 17 core Ethereum V2
contracts, all non-admin roles are admin'd by `DEFAULT_ADMIN_ROLE`; there is **no
`_setRoleAdmin` override anywhere** in the core protocol, so no non-admin role can grant itself
(under standard OpenZeppelin `AccessControl`, `DEFAULT_ADMIN_ROLE`, held solely by the governance
timelock on mainnet, is its own role admin across all 17 contracts). Standalone partner wrapper
`YieldNetworkVault` v5.0 sits outside the core 17 and is documented in its own section below.

> **Mainnet.** In Ethereum V2, `DEFAULT_ADMIN_ROLE` and `UPGRADER_ROLE` are held **only** by
> the governance timelock (`KEEP_OPS_ADMIN=false`), and the deployment validator rejects any
> retained ops admin. The Sepolia QA deployment differs: its ops EOA also retains
> `DEFAULT_ADMIN_ROLE` for test operations (`KEEP_OPS_ADMIN=true`), flagged in its manifest.

## Roles and holders

| Role | Held by (prod) | Purpose |
|---|---|---|
| `DEFAULT_ADMIN_ROLE` (0x00) | Governance **timelock** | Admin of all roles (grant/revoke); every parameter setter. |
| `UPGRADER_ROLE` | Governance **timelock** | `_authorizeUpgrade` on the clean deployment's role-gated UUPS modules, including `AssessedImpairmentSource`. `FRGovernor` authorizes upgrades through `onlyGovernance`; `GroveVotesAggregator` remains immutable and role-less. An `SGrove` upgrade can rewrite a vote source, so this authority is security-critical. |
| `GUARDIAN_ROLE` | Operations Safe and explicitly validated operational holders | Pause/unpause **user paths only** (never loss allocation), plus `ReserveManager.armReserveLossFreeze` and `CuratorModule` bounded custody withdrawal pre-arm (can arm only; cannot ratify write-downs or clear a genuine custody freeze). |
| `RESERVE_ADMIN_ROLE` | Governance **timelock** | Ratify bounded reserve losses and account for physically recovered reserve capital. |
| `MINTER_ROLE` | MintRedeemController | Mint USDfr (on `USDfr`). |
| `CONTROLLER_ROLE` | MintRedeemController | `ReserveManager.{depositUSDC, releaseUSDC}` (mint custody-in and redemption custody-out). |
| `CREDIT_ROLE` | WaterfallEngine, DefaultManager, ClaimBridge, ReserveManager | The **trusted internal-module** role, the only caller of the cross-module value/state primitives (below). Never held by an EOA. |
| `LOSS_BURNER_ROLE` | DefaultManager, ReserveManager | Burn USDfr to realize an authenticated loss in the cascade. Split from `CREDIT_ROLE` so the repayment engine cannot hold both mint and burn authority. Never held by an EOA. |
| `FEE_ACCOUNTING_ROLE` | CuratorModule, SGrove, DefaultManager | Checkpoints and locks fee accounting across mechanical junior-capacity changes. Never held by an EOA. |
| `ORIGINATOR_ROLE` | Ops (Forest Road) | `ClaimBridge.originate`. |
| `SERVICER_ROLE` | Ops (Forest Road) | Facility funding, exact-payment distribution, default/cure/amendment execution, acceleration and exact attested loss realization. |
| `ATTESTER_ROLE` | The m-of-n attester keys | Authorized EIP-712 signers; the oracle verifies `attest()` bundles against these holders. |
| `COMPLIANCE_ADMIN_ROLE` | Ops / compliance | KYC allow-list for the **mint/redeem primary gate** and sanctions blocklist. Points are per wallet; no compliance identity mapping exists. |
| `SETTLEMENT_KEEPER_ROLE` | Dedicated queue keeper, with the operations Safe as backstop | Drive `RedemptionQueue.closeEpoch`. Operational only: it chooses when a settlement runs but cannot choose recipients, reorder FIFO, set parameters, or exceed the contract's budget and pricing rules. |

## Role × privileged-function matrix

### Governance-only (`DEFAULT_ADMIN_ROLE` = timelock)
Every economic / safety parameter. A compromised holder is the top of the threat model,
hence the timelock + (prod) no-EOA rule.

| Contract | Functions |
|---|---|
| CollateralRegistry | `setClass`, `setBorrowerLimit`, `setBorrowerLimitOverride`, `clearBorrowerLimitOverride`, `setStateLimit`, `setPastDueWeight`, `setConcentrationFloor` |
| ComplianceRegistry | `setProtocolExempt`, `setFundingRecipientAllowed` (transfers are sanctions-only, no per-token transfer allow-list) |
| ClaimBridge | `setRequiredMintAttestations` |
| sUSDfr | `setRedemptionQueue`, `setPointsModule`, `setImpairmentSource` (validated normal path), `clearUnreadableImpairmentSource` (recovery-only clear), `clearStaleFeeOperation` (evented trusted-module lock recovery), `setYieldVestingPeriod` *(legacy/unavailable for any non-zero period in Ethereum V2's permanently bound continuous-accrual mode — reverts `SUSDfr_AccrualVestingConflict`)*, `setPerformanceFee` (0–20%, prospective), `setManagementFee` (0–2% annual, prospective), `setFeeRecipient` |
| ReserveManager | `recognizePrincipalImpairment`, `releasePrincipalImpairment`, custody-incident and continuous-accrual wiring/controls; no asset-list, reserve-instrument or DSRA setter exists (canonical USDC is immutable deployment wiring) |
| USDfr | `setComplianceModule`, `setPointsModule` |
| CuratorModule | `setCuratorApproved`, `setFirstLossTarget`, **`liftDefaultFreeze`** (audit R4-EC2) |
| AttestationOracle | `setThreshold` (floored ≥2 for high-value kinds), `revoke` |
| RedemptionQueue | `setEpochDuration`, `setEpochLiquidityBps`, `setRedeemCooldown`, `setMinRedemptionValue` |
| AssessedImpairmentSource *(wrapped by ConservativeExitImpairmentSource since Stage 2, 6 Dec 2026)* | Publish/clear a time-limited, revision-bound professional senior-impairment assessment; change its zero-recovery base source (which clears the assessment). Since 6 December 2026, `sUSDfr.impairmentSource()` points to immutable `ConservativeExitImpairmentSource` (`0x4385…e8CC`), which enforces the unresolved past-due exit hold. |
| WaterfallEngine | `setProtocolFee`, `setOriginationFee`, `setFeeRecipient`, `setDefaultManager` |
| DefaultManager | `setRemedyRef`, `setCureWindow`, `setGraceWindow`, `setBackstop` |
| SGrove | `setUnbondingPeriod`, **`setRewardsDuration`** (audit R4-EC1) |
| PointsModule | `setRate`, `setUSDfrMultiplier`, `setCuratorMultiplier`, `setCuratorModule` (multiples bounded; changes apply forward, never retroactively) |

### Operational roles (Forest Road, single-purpose)

| Role | Function(s) | Guard beyond the role |
|---|---|---|
| `ORIGINATOR_ROLE` | `ClaimBridge.originate` | + full attestation mint-gate (m-of-n) + concentration limits |
| `SERVICER_ROLE` | `WaterfallEngine.{fund, distribute}`, `DefaultManager.{declareDefault, accelerate, realizeLoss, clearPastDue}` | Funding uses signed terms. Payments, defaults, cures and losses consume exact payload-bound attestations; the payment atomically pulls USDC from the signed payer. |
| `MINTER_ROLE` | `USDfr.{mint, burn}` | Held only by the controller; every mint is backing-asserted. The removed dormant `BURNER_ROLE` is not part of V2. |
| `CONTROLLER_ROLE` | `ReserveManager.{depositUSDC, releaseUSDC}` | Held only by the controller (`CREDIT_ROLE` may also call `depositUSDC` for repayments). |
| `COMPLIANCE_ADMIN_ROLE` | `ComplianceRegistry.{setAllowed, setAllowedBatch, setJurisdictionBlocked}` | Cannot reach `protocolExempt` (that is `DEFAULT_ADMIN_ROLE`). |
| `SETTLEMENT_KEEPER_ROLE` | `RedemptionQueue.closeEpoch` | Strict FIFO, the per-epoch liquidity budget, the minimum hold and the pricing rules are all contract-enforced. |
| `ATTESTER_ROLE` | (signer, not a caller) `AttestationOracle.attest` verifies signatures against holders | m-of-n threshold per kind |

### `CREDIT_ROLE` & `LOSS_BURNER_ROLE`: trusted internal-module primitives (never an EOA)
These are the cross-module value/state operations. Each is callable **only** by the
specific sibling module granted the role at deploy, and the loss-cascade legs are
**non-pausable** at their own entry points (including `ReserveManager.recordPrincipalWritedown`,
which has no `whenNotPaused` guard so a guardian pause on `ReserveManager` cannot block a
realized principal write-down).

| Callee . function | Authorized caller(s) | Role | Pausable? |
|---|---|---|---|
| `MintRedeemController.mintYield` | WaterfallEngine | `CREDIT_ROLE` | via mint path |
| `MintRedeemController.burnLoss` | DefaultManager, ReserveManager | `LOSS_BURNER_ROLE` | **no** (cascade; WaterfallEngine is explicitly excluded) |
| `CuratorModule.absorbLoss` | DefaultManager | `CREDIT_ROLE` | **no** (cascade) |
| `CuratorModule.absorbGlobalLoss` | ReserveManager | `CREDIT_ROLE` | **no** (custody-loss cascade) |
| `CuratorModule.freezeOnDefault` | DefaultManager | `CREDIT_ROLE` | **no** |
| `SGrove.coverShortfall` | DefaultManager, ReserveManager | `CREDIT_ROLE` | **no** (cascade) |
| `sUSDfr.beginYieldNotification` / `notifyYield` | WaterfallEngine | `CREDIT_ROLE` | **no**; one vault-side lock spans both interest-leg mints, then Waterfall calls permissionless `accrueFees` |
| `AttestationOracle.consume` | WaterfallEngine, DefaultManager, ClaimBridge, ReserveManager | `CREDIT_ROLE` | **no** (internal servicing/cascade hook) |
| `ClaimBridge.transitionState` | WaterfallEngine, DefaultManager | `CREDIT_ROLE` | **no** (internal servicing/cascade hook) |
| `ReserveManager.{recordDeployment, recordFeeCapitalization, recordPikCapitalization, recordPayment}` | WaterfallEngine | `CREDIT_ROLE` | **yes** (pausable on `ReserveManager`) |
| `ReserveManager.recordPrincipalWritedown` | DefaultManager | `CREDIT_ROLE` | **no** (cascade write-down is not blocked by `ReserveManager` pause) |
| `CollateralRegistry` exposure record/decrease | ClaimBridge, WaterfallEngine, DefaultManager | `CREDIT_ROLE` | **no** (internal exposure accounting) |

### `FEE_ACCOUNTING_ROLE`: fee-neutral junior-capacity changes

CuratorModule brackets first-loss posts/withdrawals, SGrove brackets coverage funding,
and DefaultManager brackets backstop replacement with
`sUSDfr.beginFeeNeutralMarkedNavChange` /
`sUSDfr.endFeeNeutralMarkedNavChange`. The vault checkpoints first, snapshots share supply,
and keeps permissionless fee accrual locked between the calls. It does not infer a hurdle
change from a free-running NAV read. Instead, performance-fee NAV excludes temporary
junior-capital credit at its source, so a capacity write cannot become chargeable profit.
The never-pausable `absorbLoss` and `coverShortfall` cascade legs deliberately do not add
this external-call surface.

### Permissionless: staked-GROVE voting (ADR-0026)
`SGrove.delegate(address)` and `SGrove.delegateBySig(...)` are inherited from OpenZeppelin
`VotesUpgradeable` and carry no role: a staker re-points their own staked-GROVE voting power.
They are deliberately **not** guardian-pausable. Delegation moves no value, and a pausable
`delegate` would be a stronger governance-censorship lever than the pause already is.
`stake`/`requestUnstake` *are* pausable, so a guardian pause freezes the composition of the
sGROVE electorate; vote **reads** are never pausable, so the Governor itself never stalls.

`GroveVotesAggregator`, the Governor's vote source, is immutable, holds no roles and has no
privileged functions. It sums voting power across GROVE and staked GROVE, while sourcing the
quorum denominator from **GROVE alone** so staking cannot move the quorum bar.

### Governance process

Proposals need 1,000,000 GROVE of voting power to submit. Voting opens one day after a proposal
and lasts two days; quorum is 40,000,000 GROVE, 4% of the fixed 1,000,000,000 supply. A passed
proposal is queued in the timelock and can execute only after a two-day delay. At launch the
Forest Road treasury Safe holds the GROVE supply, proposes, and decides outcomes; progressive
decentralization is a later roadmap item, not a launch commitment.

### Guardian (emergency)
`GUARDIAN_ROLE` may:
- `pause`/`unpause` the **user-facing** paths of every pausable module (mint/redeem,
  stake/unstake/claims, deposit, `AttestationOracle.attest`, and the permissionless MTM triggers);
- call `ReserveManager.armReserveLossFreeze` during a suspected custody shortfall; and
- activate `CuratorModule`'s bounded custody withdrawal pre-arm (one-way only; clearing a pre-arm
  requires timelocked governance and cannot override a genuine reserve custody freeze).

It can **never** pause `absorbLoss`, `coverShortfall`, `burnLoss`, `realizeLoss`, or
`AttestationOracle.consume`. Loss allocation itself is therefore unpausable for any already-accepted
`LossRealized` fact; note, however, that admitting a **new** `LossRealized` attestation through
`AttestationOracle.attest` requires `AttestationOracle` to be unpaused (`whenNotPaused`,
`AttestationOracle.sol:130`).

## Standalone partner wrapper: `YieldNetworkVault` v5.0 Option A

Deployed live on Ethereum mainnet on **13 December 2026** (block `26,622,821`; `YieldNetworkVault`
`0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5` linking `YieldNetworkVaultMath`
`0x891cEabBba99068a56c4214E0aeD3499D60e49C1`, superseding dormant v4.5 `0xfA44...B6d7` at
`tvlCapUsdc = 0`). `YieldNetworkVault` is an **immutable, non-upgradeable** standalone wrapper
outside the core 17 UUPS modules (no `UPGRADER_ROLE`). It uses OpenZeppelin
`AccessControlDefaultAdminRules` with a mandatory **2-day** `DEFAULT_ADMIN_ROLE` transfer delay
and isolates Sylva's USDC subsidy escrow via a self-administered `SYLVA_ROLE`
(`_setRoleAdmin(SYLVA_ROLE, SYLVA_ROLE)`).

| Role | Live mainnet holder | Role admin | Purpose & limits |
|---|---|---|---|
| `DEFAULT_ADMIN_ROLE` | Treasury Safe (`0x0687...215E`) | Self (2-day transfer delay) | `setTvlCap`, `setDepositsPaused(true\|false)`, `rescueExcessToken` (stray/excess tokens only; never depositor shares or subsidy escrow), admin of `GUARDIAN_ROLE` and `COMPLIANCE_ROLE` only. Cannot grant or revoke `SYLVA_ROLE`. |
| `GUARDIAN_ROLE` | Operations Safe (`0x297e...6c04`) | `DEFAULT_ADMIN_ROLE` | `setDepositsPaused(true)` (pause new deposits only; unpause requires `DEFAULT_ADMIN_ROLE`). Withdrawals, claims, settlement, and checkpoints are never pausable. |
| `COMPLIANCE_ROLE` | Operations Safe (`0x297e...6c04`) | `DEFAULT_ADMIN_ROLE` | `setAllowlistEnabled`, `setDepositorsAllowed` (deposit admission only; never blocks existing depositor withdrawals or shortfall claims). |
| `SYLVA_ROLE` | Operations Safe (`0x297e...6c04`) | `SYLVA_ROLE` (self-administered) | Pre-launch `fundSubsidy` and post-program/cooldown `withdrawExcessSubsidy` (bounded strictly to excess above maximum floor obligation or finalized unpaid liability). |
| *Permissionless* (no role) | Anyone (automated by zero-role AWS KMS `yn-checkpoint-keeper` `0x3e1C...0d45`) | n/a | `checkpoint()`, `settleUsers(accounts)`, post-launch `fundSubsidy`, and depositor exit/claim paths (`requestWithdraw`, `requestWithdrawAll`, `withdrawDustAsSUSDfr`, `claimWithdrawal`, `claimWithdrawalAsUSDfr`, `claimShortfall`). |

Core protocol governance (`FRGovernor` / `ForestRoadTimelock`) retains exclusive authority over
`ComplianceRegistry.setProtocolExempt` and `PointsModule.retireProtocolCustodyPoints` for the
vault address.

## Verification
- **Static:** unit tests exercise every role-gated function with an authorized AND an
  unauthorized caller (100% branch on access paths).
- **Live:** `ValidateMainnetProductionV2.s.sol` asserts, on the deployed chain, that the timelock holds
  `DEFAULT_ADMIN`/`UPGRADER` everywhere, that no EOA holds `MINTER`/`CREDIT` on value
  modules, and (when `!keepOpsAdmin`) that the deployer holds nothing.
- **Review:** the role/function graph and its residual privilege set are checked by generated
  access-control and deployed-topology gates. The V2 deployed review also reconstructed the live
  role set from events and found no unexpected admin, upgrader, minter, controller, credit,
  reserve-admin or loss-burner holder.

*Living document. Any new role or privileged function must be added here and to
`ValidateMainnetProductionV2.s.sol` in the same change.*
