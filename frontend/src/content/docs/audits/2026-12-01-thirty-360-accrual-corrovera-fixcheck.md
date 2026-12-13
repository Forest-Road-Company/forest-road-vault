# Corrovera delta and fix-check review of US 30/360 period-exact linearized accrual (3dce20a2 / 87d83c96)

## Result

Corrovera Security reviewed the US 30/360 period-exact linearized accrual upgrade (`3dce20a2`) and
its follow-up fix (`87d83c96`, closing `CORR-30360-01`), concluding with **0 Critical, 0 High,
0 Medium, and 0 Low** findings. All `371/371` US 30/360 and accrual Foundry tests (`27` suites,
`1,024` fuzz runs), storage-layout checks (`67` structs / `27` ERC-7201 slots), EIP-170 size
checks (`60/60` contracts under `24,576` bytes), and cryptographic origination tool-identity
provenance checks (`tools/origination/reviewed.test.mjs`) passed.

## Mainnet execution (13 December 2026)

Following the mandatory governance voting and 2-day Timelock delay, proposal **`FRV-30360-01`**
executed atomically on Ethereum mainnet on **13 December 2026 at `06:36:35 UTC`** (block
`26,619,580`, tx `0xcbbf4b7d...5e97`), upgrading four core UUPS proxies to their audited US 30/360
implementations:

- `ClaimBridge` -> `0x4eb5392da628b4f3a62fc5e35012baacf4498def`
- `ReserveManager` -> `0x7bcc2b5fCedc174e1E91cC4157F7e1b453841477`
- `WaterfallEngine` -> `0x71f8243b48bfe3919cfd92f7208acaa676a77bbe`
- `DefaultManager` -> `0xccb3b8389bf29af2df2a9faa1b69c95a53919b1a`

The live source commits were merged cleanly onto `main` in PR #148 (`b3cfcc99`, preserving
`3dce20a2` and `87d83c96` as Git ancestors).
