# Corrovera Round-2 re-audit of Yield Network Vault v5.0 Option A (0023e07c)

## Result

Corrovera Security issued **GO (offline verified)** on commit `0023e07c8c68035f25abfb5ebad0d3e1bc1fcd23`
(`HEAD^{tree}` `2d47d3c807facb9b2f83b5e6c47ed4bd78fde920`), with **0 Critical, 0 High, 0 Medium, and
0 Low open actionable findings** and **11 of 11 prior findings verified CLOSED** across Corrovera
Round-1 (`CRV-YN5-01` through `CRV-YN5-06`) and the independent second review (`M-1`, `L-1`, `L-2`,
`L-4`, `L-6`).

All unmodified Round-1 defect PoCs (Solidity P7 and frontend PoC-OA-1..3) flipped closed, and new
Round-2 Solidity stress PoCs (`3/3`, covering fractional dust, partial escrow, 40% Layer-3 credit
loss, management-fee drag, dust exit, and Day-90 sweep to exact 0 wei) and frontend PoCs (`4/4`)
passed. A 5-lineage zero-data-retention model panel (`10/10` calls parsed) confirmed 0 new
actionable findings. Clean offline compilation (Solc `0.8.30`, `0` warnings) matched the pinned
CREATE2 outputs bit-for-bit:

- `YieldNetworkVaultMath` v5.0: `0x891cEabBba99068a56c4214E0aeD3499D60e49C1` (`19,196` bytes,
  `+5,380` bytes EIP-170 margin)
- `YieldNetworkVault` v5.0 Option A: `0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5` (`22,980` bytes,
  `+1,596` bytes EIP-170 margin, 22 library link references)

## Live mainnet fork status and deployment state

Corrovera's local fork replay of `YieldNetworkVaultFork.t.sol` at block `26,619,800` returned
`BLOCKED_TECHNICAL` solely because Corrovera's local Alchemy RPC app returned `HTTP 403` (inactive
app). Forest Road independently executed `YieldNetworkVaultFork.t.sol` against live post-upgrade
Ethereum mainnet block `26,619,800` (`3/3` PASS) and completed a full end-to-end Anvil live mainnet
fork rehearsal at block `26,620,639` covering CREATE2 deployment, all 17 post-deploy invariants,
Day-0 `OperationsSafe` allowlist activation, pre-exemption deposit and temporary custody-point
accrual, 5-day `FRV-YN-EXEMPT-02` governance clearing custody balances and points to exact 0,
keeper `checkpoint()`, and post-exemption deposit.

Rebased cleanly onto `main` in PR #149 (`acfb8fecc53a059f1770483972bb3f53e5bde112`) with verified
byte-for-byte parity on all Solidity, keeper, frontend, and build-gate files. On **13 December 2026**,
both contracts deployed live on Ethereum mainnet (`YieldNetworkVaultMath` `0x891c...49C1` at block
`26,622,820`, tx `0xa77f...a92a`; `YieldNetworkVault` `0xc995...DEd5` at block `26,622,821`, tx
`0xb29c...977f`), AWS Lambda signer `frv-keeper-signer-yn-checkpoint-keeper` was updated and its KMS
key enabled, Railway `yn-checkpoint-keeper` entered active `BOT_MODE=send`, `OperationsSafe` enabled
compliance and depositor allowlisting (`allowlistEnabled = true`), `TreasurySafe` proposed
`FRV-YN-EXEMPT-02` and set the initial `$100,000,000 USDC` TVL cap, and `/yn` opened live in Option A
Phase 1 (`PR #152`, `YN_POINTS_ENABLED=false` pending Day-5 `FRV-YN-EXEMPT-02` retroactive points
cutover on or after 18 December 2026).

## Non-blocking operational notes

Corrovera recorded three non-blocking informational notes (`CRV-YN5-R2-NOTE-01` through `-03`):
explicitly updating Railway `YN_VAULT_ADDRESS` to `0xc995...DEd5` alongside the AWS Lambda signer
redeploy before lifting `tvlCapUsdc > 0` (completed and verified live in `BOT_MODE=send` ahead of
the `$100M` cap update), plus two minor post-launch code hygiene cleanups in
`yn-checkpoint-keeper/src/config.ts` and `BootstrapYieldNetworkLocal.mjs`.
