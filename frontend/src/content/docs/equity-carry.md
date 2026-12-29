# Equity-Carry Vaults (frQQQ & frSPY)

Forest Road's Equity-Carry Vaults (**frQQQ** for Nasdaq-100 / `QQQx` and **frSPY** for S&P 500 / `SPYx`) pair institutional private-credit yield with long equity index exposure inside a single on-chain Ethereum Mainnet vault. Instead of holding unyielding cash or paying funding to hold equity leverage, depositors earn private-credit yield on their collateral underneath while holding conservative, automated equity exposure on top.

> **Important disclosures.** Yields, borrow rates, and equity returns are variable and never guaranteed. Equity prices can fall, credit losses in the underlying `sUSDfr` loan book can reduce collateral value, and leverage amplifies market drawdowns. Nothing in this guide is legal, tax, or investment advice or a securities-law representation; token characterization is a matter for counsel. Read the [risk disclosures](/risk) and [terms](/terms) before participating.

---

## How the positive-carry engine works

Every settled USDC deposit follows a four-step on-chain balance sheet managed automatically by smart-contract risk bounds and bounded AWS KMS keepers:

1. **Deploy into institutional private credit (`98%` collateral + `2%` cash buffer).**
   Upon batch settlement, `98%` of deposited USDC is converted into **sUSDfr** (Forest Road's yield-bearing private-credit vault share) on-chain and supplied as collateral on Ethereum Morpho Blue. Under Option 3 two-bucket routing (`FRV-ECV-OPTION3-01`, live 28 December 2026), KYC-allowlisted deposits route through `PrimarySUSDfrMintRoute` (Route `0`, `1:1` primary mint) while non-KYC deposits route strictly through the Uniswap v4 `USDC → USDfr → sUSDfr` pool (`DexUSDfrStakeSUSDfrRoute`, Route `2`, zero primary `USDfr` minting). The remaining `2%` stays in the vault as a liquid USDC buffer.
2. **Borrow conservatively against credit collateral.**
   When Morpho Blue borrow rates sit below the vault's safety ceiling (currently `10.00%` max open borrow APR), the vault borrows USDC conservatively against its `sUSDfr` collateral up to its target Loan-to-Value (`70%` target LTV, `75%` max open LTV — equating to roughly `68.6%` of total deposited USDC value).
3. **Acquire tokenized equities with strict slippage protection (`QQQx` / `SPYx`).**
   Borrowed USDC buys tokenized **QQQx** (Nasdaq-100) or **SPYx** (S&P 500) on-chain via automated best-execution routing across registered DEXs and CoW Protocol institutional solvers, enforcing an on-chain oracle price floor and a strict slippage collar (max `1.00%`).
4. **Capture the net yield spread plus equity upside.**
   Whenever `sUSDfr` private-credit yield exceeds the Morpho Blue borrow cost and vault fees, the net positive spread compounds into the vault's share price alongside `~68.6%` equity price exposure. If borrow rates ever rise above the `10.00%` safety cap, new borrowing pauses automatically and existing capital keeps earning private-credit yield until rates normalize.

### Worked example (`$10,000` USDC deposit at target LTV)

| Balance-sheet leg | Amount | Role |
|---|---:|---|
| **sUSDfr Collateral (Morpho Blue)** | `$9,800` (`98%`) | Earns variable institutional private-credit yield |
| **USDC Liquidity Buffer** | `$200` (`2%`) | Cash reserve for fees and routine operations |
| **Borrowed USDC (Morpho Blue)** | `~$6,860` (`70%` LTV on collateral) | Low-cost funding for the equity leg (paused above `10%` APR) |
| **Tokenized Equity (`QQQx` / `SPYx`)** | `~$6,860` (`~68.6%` of deposit) | Tracks Nasdaq-100 (`frQQQ`) or S&P 500 (`frSPY`) price moves |
| **Net Position Value (NAV)** | **`$10,000`** | `Collateral + Equities + Cash Buffer − Borrowed USDC` |

---

## Step-by-step how-to guide

### Prerequisites

- **An eligible Ethereum wallet (open access, no KYC required for deposits).** On **21 December 2026**, both `frQQQ` and `frSPY` opened permissionless public deposits (`allowlistEnabled = false`), and on **28 December 2026** `FRV-ECV-OPTION3-01` enabled two-bucket routing so KYC-allowlisted deposits use `PrimarySUSDfrMintRoute` (Route `0`) while non-KYC deposits remain strictly DEX-only via the Uniswap v4 `USDC → USDfr → sUSDfr` pool (`DexUSDfrStakeSUSDfrRoute`, Route `2`) with zero primary `USDfr` minting. On-chain sanctions and jurisdiction screening via Forest Road's `ComplianceRegistry` continues to apply to all deposits and token transfers.
- **Canonical Ethereum Mainnet USDC** (`0xA0b8...eB48`) plus a small amount of **ETH** for wallet gas.
- **Minimum deposit:** `$1,000` USDC for a vault's initial seeding deposit, and `$100` USDC for all subsequent deposits.

### Step 1: Select a vault & connect your wallet

Open the [Equity-Carry Vaults app](/equity-carry), switch between **frQQQ (Nasdaq-100 Carry)** and **frSPY (S&P 500 Carry)** at the top left, and click **Connect wallet** on Ethereum Mainnet. The app checks your network, USDC balance, allowance, and on-chain eligibility automatically.

### Step 2: Deposit USDC into the active batch

1. In the **Deposit USDC** card, enter an amount (or click **MAX**).
2. Click **Approve & Deposit USDC** (or **Deposit USDC** if your allowance already covers the amount). The app simulates every transaction before opening your wallet so reverting calls are blocked before you spend gas.
3. Your USDC enters the vault's open deposit batch on-chain. Until that batch settles, you can click **Cancel & Refund** at any time to withdraw `100%` of your queued USDC immediately.

### Step 3: Automated 24/7 settlement & adaptive equity slicing

Forest Road's keeper network monitors pending batches and live liquidity continuously:

- **Stage 1 — Immediate credit collateral staging:** As soon as a deposit batch meets the minimum size, the keeper settles the batch on-chain into `sUSDfr` collateral on Morpho Blue (`98%`) plus the `2%` USDC cash buffer, minting your `frQQQ` / `frSPY` vault shares right away so you begin earning private-credit yield immediately at `0%` LTV if equity spreads are wide (for example, on weekends or outside US equity market hours).
- **Stage 2 — 24/7 slippage-gated equity acquisition:** Immediately after settlement — and every **15 minutes** thereafter — the keeper probes live on-chain DEX pools and CoW Protocol solvers across adaptive slice sizes. If full-size or sliced execution fits inside the strict `≤ 1.00%` slippage collar (and Morpho borrow APR is within the `10.00%` cap), the keeper automatically borrows USDC and buys `QQQx` / `SPYx` on-chain. Whenever off-hours liquidity is thin or spreads exceed `1.00%`, the slippage shield refuses the quote and keeps your capital earning private-credit yield safely until quotes tighten.

### Step 4: Track your exact position in the Live Portfolio Breakdown

Right above the Deposit and Withdraw cards, the **Live Portfolio Breakdown** reads directly from the vault's on-chain `trackedPositions()` and Morpho Blue state with a toggle between **Your Position** (your exact pro-rata share) and **Total Vault**:

- **sUSDfr Collateral** — exact 24-decimal `sUSDfr` share count, live USD value, and live `sUSDfr` APY
- **Borrowed USDC** — exact Morpho Blue USDC debt, live borrow APR, and current LTV
- **QQQ / SPY Equity Shares (`QQQx` / `SPYx`)** — exact tokenized share count and live USD value (or live 15-minute probing status while awaiting tight liquidity)
- **USDC Cash Buffer** — exact idle USDC reserve and reconciled **Net Position Value (NAV)**

Your active position updates automatically as soon as your batch settles — even before you claim shares to your wallet.

### Step 5: Claim your vault shares (`Claim frQQQ` / `Claim frSPY`)

Once your batch settles, a **Claim frQQQ** / **Claim frSPY** button appears in the Deposit card.

**Why does the claim step exist?**
- **Already active & earning:** Your vault shares are already minted inside the vault contract and accrue `100%` of net yield and equity performance from the block your batch settles — there is no deadline to claim.
- **Why ERC-7540 pull-claiming is used:** Settling a batch for dozens or hundreds of depositors in a single transaction requires constant `O(1)` gas. Pushing ERC-20 tokens to every depositor's address in a loop could exceed the Ethereum block gas limit or let one restricted address block settlement for everyone else.
- **When to click Claim:** Click **Claim frQQQ** / **Claim frSPY** whenever you want the ERC-20 shares sitting directly in your wallet — for wallet balance display (MetaMask / Rabby), transferring to another non-blocked address, or queueing a quarterly withdrawal in the Withdraw panel.

### Step 6: Quarterly withdrawals

Equity-Carry Vault withdrawals settle on a **quarterly cycle with 30 days' notice** so both the underlying private-credit collateral and equity positions unwind orderly without forced fire-sale slippage:

1. Claim any settled vault shares into your wallet (if still unclaimed).
2. In the **Withdraw** card, enter the `frQQQ` / `frSPY` share amount (or click **MAX**) and click **Request Quarterly Withdrawal**.
3. Once the quarterly redemption epoch finalizes, return to the **Withdraw** card and click **Claim USDC** to withdraw your settled USDC proceeds.

---

## Fees, risk parameters & governance

| Parameter | Current mainnet configuration |
|---|---|
| **Vault management fee** | `0.50%` annualized (`50 bps`) |
| **Vault performance fee** | `5.00%` (`500 bps`) above high-water mark (underlying `sUSDfr` protocol/vault fees are already reflected in `sUSDfr` NAV) |
| **Target / Max Open LTV** | `70.00%` target / `75.00%` max open |
| **Automated Rebalance / Emergency LTV** | `78.00%` rebalance trigger / `80.00%` emergency deleverage (vs `86.00%` Morpho Blue LLTV) |
| **Max Open Borrow Rate Cap** | `10.00%` APR (new borrowing pauses automatically above cap) |
| **Minimum Cash Buffer** | `2.00%` (`200 bps`) USDC |
| **Max Execution Slippage Collar** | `1.00%` (`100 bps`, enforced on-chain via oracle floor) |
| **Upgrade Authority** | `ForestRoadTimelock` (`0x28B3...120E`, **48-hour timelock** — sole `UPGRADER_ROLE` holder verified on-chain at finalized block `26,669,824`) |
| **Keeper Execution Isolation** | Dedicated AWS KMS policy signers (`frv-keeper-signer-ecv-frqqq` / `frspy`) enforcing strict contract, function selector, gas, fee, and slippage bounds; zero ability to withdraw funds or call admin/upgrade functions |

---

## Live Ethereum Mainnet contracts

Both vaults deployed on Ethereum Mainnet on **20 December 2026** from reviewed release commit `3cb93cd2`, permissionless Uniswap v4 `USDC → USDfr → sUSDfr` deposit routes (`DexUSDfrStakeSUSDfrRoute` + `UniswapV4DexSwapAdapter`) deployed and verified on Etherscan on **21 December 2026** (PR #218 `62d930b6` / PR #219 `06a17484`, Corrovera Crucible Fix-Check #1 **`GO`**), and both proxies upgraded atomically to the audited **Option 3 two-bucket KYC / non-KYC implementation** (`0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971`, Corrovera Crucible Fix-Check #4 **`GO`** `afa35a70`, `7/7` Etherscan verified) via `FRV-ECV-OPTION3-01` on **28 December 2026** (block `26,728,640`), reactivating primary Route `0` for KYC deposits while enforcing strict DEX-only routing for non-KYC deposits:

| Component | frQQQ (Nasdaq-100 Carry) | frSPY (S&P 500 Carry) |
|---|---|---|
| **Vault Proxy (UUPS)** | [`0x2d77c32144B60Dc816aD8630211a7ed0646F116a`](https://etherscan.io/address/0x2d77c32144B60Dc816aD8630211a7ed0646F116a) | [`0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c`](https://etherscan.io/address/0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c) |
| **Vault Implementation (Option 3 V2, shared)** | [`0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971`](https://etherscan.io/address/0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971) | [`0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971`](https://etherscan.io/address/0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971) |
| **Target Equity Asset** | `QQQx` [`0xa753A7395cAe905Cd615Da0B82A53E0560f250af`](https://etherscan.io/address/0xa753A7395cAe905Cd615Da0B82A53E0560f250af) | `SPYx` [`0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48`](https://etherscan.io/address/0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48) |
| **EquityCarryOracle** | [`0xAbFb5E27005aca5B1019A41cCBb7B4c0D1aBDd83`](https://etherscan.io/address/0xAbFb5E27005aca5B1019A41cCBb7B4c0D1aBDd83) | [`0x9b2785f2756E5c761379DD0D5039D49343D4d376`](https://etherscan.io/address/0x9b2785f2756E5c761379DD0D5039D49343D4d376) |
| **BestExecutionRouter** | [`0xCc23F11c55e3b6b45B06FC023bD2C9433C021C9C`](https://etherscan.io/address/0xCc23F11c55e3b6b45B06FC023bD2C9433C021C9C) | [`0x09944140869f0b6a64Bc4e8936Fa5923D9FF05c6`](https://etherscan.io/address/0x09944140869f0b6a64Bc4e8936Fa5923D9FF05c6) |
| **Uniswap v4 USDfr→sUSDfr Route (`DexUSDfrStakeSUSDfrRoute`, Route 2)** | [`0x4b9f92Cb4EF9cFc451cB9428acAE90aB9b04eD1d`](https://etherscan.io/address/0x4b9f92Cb4EF9cFc451cB9428acAE90aB9b04eD1d) | [`0xEFEd3d3C4F68D17EDD6361feBd4Eb1Fb1Ad238e6`](https://etherscan.io/address/0xEFEd3d3C4F68D17EDD6361feBd4Eb1Fb1Ad238e6) |
| **Uniswap v4 USDfr/USDC Adapter (`UniswapV4DexSwapAdapter`)** | [`0xE743A393b475F4BC345b43D920517288FFEeB3b9`](https://etherscan.io/address/0xE743A393b475F4BC345b43D920517288FFEeB3b9) | [`0x6a4263349c24A8d340082f46D9fA6c6CD3a1Bb3C`](https://etherscan.io/address/0x6a4263349c24A8d340082f46D9fA6c6CD3a1Bb3C) |
| **CowOrderEscrow** | [`0x1583Fbd5687f7Ddf4A460175e28Edb48efCD214F`](https://etherscan.io/address/0x1583Fbd5687f7Ddf4A460175e28Edb48efCD214F) | [`0x0ae4a12d7688827ed97A1d2cFC8d1f6942766acD`](https://etherscan.io/address/0x0ae4a12d7688827ed97A1d2cFC8d1f6942766acD) |
| **EquityCarryDiscountHook (Uniswap v4 Instant Exit / Resale)** | [`0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888`](https://etherscan.io/address/0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888) *(live, seeded with $25,000 USDC)* | [`0x95151bCc474A2d6E07e5864f71843a001F1ae888`](https://etherscan.io/address/0x95151bCc474A2d6E07e5864f71843a001F1ae888) *(deployed, funding withheld until positive supply)* |
| **EquityCarryDiscountRouter (Zero-Custody Shared Router)** | [`0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae`](https://etherscan.io/address/0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae) | [`0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae`](https://etherscan.io/address/0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae) |
| **Upgrade Timelock (48h)** | [`0x28B36b6a48eD3f7409464c811A9eD538A824120E`](https://etherscan.io/address/0x28B36b6a48eD3f7409464c811A9eD538A824120E) | [`0x28B36b6a48eD3f7409464c811A9eD538A824120E`](https://etherscan.io/address/0x28B36b6a48eD3f7409464c811A9eD538A824120E) |

### Instant Liquidity Pool (Uniswap v4 Discount Hook)

In addition to zero-discount quarterly redemptions through the vault, holders can exit immediately to USDC (and buyers can purchase repurchased shares at a discount) through the zero-hotkey **Uniswap v4 `EquityCarryDiscountHook`** and allowlisted **`EquityCarryDiscountRouter`**:

- **Instant Exit (`0.950x` NAV / 5.00% discount):** Sells `frQQQ` (or `frSPY` once funded) for USDC atomically in a single transaction, priced against Chainlink 24/5 equity feeds and conservative fee-adjusted vault NAV, subject to available pool USDC liquidity and `$50,000` single-swap / 24h leaky-bucket outflow caps.
- **Discount Buy (`0.985x` NAV / 1.50% discount):** Any vault shares purchased by the hook via Instant Exit become available to buy for USDC at `0.985x` NAV, recycling the USDC buffer on-chain with zero hotkey custody (`100%` of assets remain governed by `TreasurySafe`; `OperationsSafe` holds pause-only guardian powers).

*(See the [Deployed Addresses](/docs/addresses) page for the full protocol contract directory.)*

---

## Security & audit history

Equity-Carry Vault smart contracts, Uniswap v4 deposit routing, Option 3 two-bucket routing, Track 1 Instant Liquidity Discount Hooks, CoW Protocol escrow, KMS signers, off-chain keepers, and frontend completed multiple adversarial review and fix-check rounds between **16 December and 28 December 2026**:

| Date | Review / Milestone | Scope | Result |
|---|---|---|---|
| **16–17 Dec 2026** | Corrovera Crucible Fix-Checks #1–#5 (`427bbce4` / `a04e4cde` / `72f4d5d7`) | Solidity contracts (`EquityCarryVault`, libraries, `CowOrderEscrow`), `keeper-signer/`, `cow-order-helper.mjs`, frontend, and off-chain keeper | **0 Critical / 0 High / 0 Medium** on Solidity, KMS signer, CoW helper, and frontend (`206–214` Foundry tests, `229,376` invariant calls / `0` reverts, live pinned mainnet CoW fork pass, `77/77` EIP-170 sizes, `85/85` storage layouts). Automated execution-benchmark review (`NO_HUMAN_STUDY`); `COW_DELEVERAGE_ENABLED` kept `false` in production pending keeper CoW-deleverage closure. |
| **17 Dec 2026** | Independent Adversarial Freeze Reviews (`427bbce4` & `ce020143`) | Frozen contracts, keeper, KMS signer, and frontend | **0 Critical / 0 High / 0 Medium** across all modules (`214` Solidity tests, `212` signer tests, `78` keeper tests, `27` frontend tests); 2 remaining Low library hygiene items documented transparently. |
| **20 Dec 2026** | Mainnet Deployment & Upgrader Exclusivity Verification (`3cb93cd2`) | Live `frQQQ` & `frSPY` proxies, implementations, routers, and timelock | Verified `24/24` runtime bytecodes and confirmed `ForestRoadTimelock` (48h) as sole `UPGRADER_ROLE` holder at finalized block `26,669,824`. |
| **20 Dec 2026** | Independent Review R1 (`18603e9f`) & Fix-Check #1 (`b4fe7302` / `da0437a4`) + Mainnet Gas-Cap Fix (`dfebf29c`) | PR #210 24/7 auto-settlement & adaptive equity slicing (`keeper-signer/` + `equity-carry-keeper/`) and PR #211 dedicated `8M` settle gas ceiling | R1 surfaced `1 Medium` (`K-01`) + `9 Low` (`6` keeper `K-02..K-07` + `3` signer `S-01..S-03`; zero fund loss); Fix-Check #1 verified **0 Critical / 0 High / 0 Medium** (`K-01..K-07` & `S-03` closed; `keeper-signer/` **GO** `217/217` + 15 new mutants killed; all 3 FC1 Lows `FC1-01..03` closed pre-merge). Low availability-only finding `S-01`/`S-02` accepted in writing by Forest Road. First live mainnet `frQQQ` batch settled cleanly at block `26,672,804`. |
| **21 Dec 2026** | PR #217 CoW TWAP Floor & EIP-1271 Quote Fix (`a62f2efe`) | `equity-carry-keeper/` ComposableCoW TWAP small-slice threshold & `appData` hash alignment | Verified `94/94` keeper tests; first live mainnet `frQQQ` 2-part ComposableCoW TWAP buy filled `1.005730 QQQx` for `$685.54 USDC` on-chain. |
| **21 Dec 2026** | Corrovera Crucible Option 2 R1 (`3a9df2b0`) & Fix-Check #1 **`GO`** (`74880769`, PR #218 `62d930b6` / PR #219 `06a17484`) | `DexUSDfrStakeSUSDfrRoute` + `UniswapV4DexSwapAdapter` permissionless Uniswap v4 deposit routing (`USDC → USDfr → sUSDfr`) | R1 surfaced `0C / 0H / 2M / 1L` (`CRV-ECV-O2-01..03`: adapter `authorizedCaller` validation & CI Slither/assurance baseline); Fix-Check #1 verified **3/3 CLOSED — `GO` (`0C / 0H / 0M / 0L / 2I`)** (`8/8` Forge tests, pinned mainnet Uniswap v4 fork check at block `26,677,975` with `0` wei primary `USDfr` mint, CI-pinned Slither `0.11.5`, `20/20` assurance controls). All 4 contracts deployed & verified on Etherscan (`26,678,845`–`26,678,849`), wired atomically with Route `0` (`PrimarySUSDfrMintRoute`) deactivated, and public deposits opened (`allowlistEnabled = false`) on `frQQQ` & `frSPY` at block `26,679,446`. |
| **22 & 28 Dec 2026** | Option 3 Two-Bucket KYC/Non-KYC Upgrade (`afa35a70` / `37fe20f5`, `FRV-ECV-OPTION3-01`) | Shared `EquityCarryVault` V2 implementation (`0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971`) & 6 linked libraries | Corrovera Crucible Fix-Check #4 **`GO`** (`0C / 0H / 0M / 6L / 1I`), `7/7` Etherscan verified 22 Dec (blocks `26,684,281`-`26,684,288`); `FRV-ECV-EXEMPT-01` executed 26 Dec (block `26,712,842`); `FRV-ECV-OPTION3-01` executed & activated atomically 28 Dec (block `26,728,640`, tx `0xc46c...413c`), reactivating primary Route `0` for KYC deposits while keeping non-KYC strictly DEX-only. |
| **22-28 Dec 2026** | Track 1 Uniswap v4 Discount Hook (`PR #231` `498b5377` / `PR #235` `a45cb229`) | Zero-hotkey `EquityCarryDiscountHook` (`frQQQ` `0xD5ce...2888`, `frSPY` `0x9515...e888`) & allowlisted `EquityCarryDiscountRouter` (`0x37C4...22ae`) | Corrovera Crucible Fix-Check #1 (`0C / 0H / 0M` on code, `9/9` Audit #1 findings closed, Option B permissionless pool scope recorded) + Independent Diff-Check (`0C / 0H / 0M / 1L DC-01 / 3I`, Router & Deploy **`GO`**, Hook **`CONDITIONAL GO`** with 25h Chainlink 24/5 freshness + OperationsSafe guardian pause). Deployed & Etherscan-verified `3/3` on 28 Dec (blocks `26,729,753`-`26,729,757`); `frQQQ` Hook seeded with `$25,000 USDC` from `TreasurySafe` at block `26,731,477` (`0xb212...4cbc`), verified 1:1 against canonical `V4Quoter`. |

Read the complete findings, dispositions, and explicit review limitations on the [Equity-Carry Vault Audit Record](/docs/audit/2026-12-20-equity-carry-vault-reviews) and the full [Audit Register](/docs/audit). Automated and independent engineering reviews complement, and do not replace, a third-party human security firm audit.
