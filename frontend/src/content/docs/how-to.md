# How to Use the App

This guide walks through every action in the [app](/app): getting USDfr, staking it into sUSDfr,
and getting back out. The banner at the top of the app identifies the connected deployment:
Sepolia preview actions use valueless test assets, while enabled Ethereum mainnet actions can
involve real assets. Read the [risk disclosures](/risk) and the [terms](/terms) first. Nothing here
is legal, tax or investment advice.

## The two tokens

- **USDfr** is minted 1:1 against USDC and can be redeemed for USDC. Its recognized backing
  includes idle reserves and deployed loan principal. Holding USDfr earns no yield, though it does
  earn [points](/points).
- **sUSDfr** is the staked vault share. Stake USDfr to receive sUSDfr. Its exchange rate reflects
  the loan book's performance after fees and losses. The rate is variable, never fixed, and it
  can fall: a credit loss larger than the curator and sGROVE layers ahead of it reduces sUSDfr
  principal.

## Before you start

You need:

- **An Ethereum wallet.** A browser-extension wallet, or a mobile wallet connected through
  WalletConnect.
- **ETH for gas.** Minting, staking and requesting a redemption request an ERC-20 approval
  transaction only when your current allowance for that contract is below the amount you entered
  (approving the entered amount, then submitting the action itself). If your wallet already holds a
  sufficient standing allowance, the app skips the approval step and submits the action directly,
  debiting only the entered amount without reducing any larger pre-existing allowance. You can
  inspect or revoke standing ERC-20 allowances at any time in your wallet or block explorer's token
  approval tool.
- **The configured USDC asset or USDfr.** Production uses canonical USDC; the Sepolia preview uses
  tUSDC. A KYC-verified address can mint USDfr, while the production app also exposes the
  third-party Uniswap route described below.

Reading needs no wallet. Supply, backing, the vault rate, the queue and the loan book are public
on the [transparency dashboard](/transparency).

## 1. Connect your wallet

Open the [app](/app) and press **Connect wallet**. Before it enables any action, the app checks
three things:

- **Network.** Use the deployment named in the banner: Ethereum mainnet in production or Sepolia
  in the preview. If your wallet is elsewhere, the app offers to switch to its configured network.
- **Wallet connection.** The app confirms that your wallet reads the same chain state it does. If
  your wallet uses a custom RPC or a fork, select the standard Ethereum network in your wallet
  and press **Check again**.
- **KYC status.** A badge shows **KYC verified** or **not KYC-verified** for the connected
  address.

## 2. Check what your address can do

The contracts enforce these rules on-chain; the app only mirrors them.

- **Needs a KYC-verified address:** minting USDfr with USDC, and redeeming USDfr for USDC.
- **Open to any address that is not blocked:** holding and transferring USDfr and sUSDfr,
  staking USDfr, requesting an sUSDfr redemption through the queue, and claiming it.

Every USDfr and sUSDfr transfer is screened. An address on the sanctions or jurisdiction
blocklist cannot send or receive either token, mint or redeem.

KYC applies per address. To have an address verified, email
[jevans@forestroad.com](mailto:jevans@forestroad.com) with the wallet address you want to use, and
Forest Road will guide you through onboarding. Use of the application remains subject to the
eligibility restrictions and agreements presented during onboarding.

## 3. Get USDfr

The **Get USDfr** card has two top-level tabs: **Buy** (default, open to any eligible address) and
**Mint 1:1** (KYC-verified addresses). Each tab includes an **Ethereum / BNB Chain** network
selector; choosing **BNB Chain** switches the card heading to **Get sUSDfr** (live since 11 December
2026).

**Buy through Uniswap (Ethereum, any non-blocked address, subject to token pause).** On Ethereum
mainnet, **Buy → Ethereum** quotes and routes USDC → USDfr directly through the USDfr/USDC Uniswap
v4 pool
([view pool on Uniswap](https://app.uniswap.org/explore/pools/ethereum/0x72ef9130b1c7bd2daa49405e618b7ad27eb90e03c893629ba1d28a4562fc7b55)).
Uniswap is independent of Forest Road; USDfr transfer screening (sanctions/jurisdiction blocklist)
and any emergency token pause still apply. The pool's price is set by the market and can differ from
1:1, so check the quote, price warning and slippage setting before signing. The pool ID and router
addresses are on the [deployed-addresses page](/docs/addresses).

**Mint 1:1 with USDC (Ethereum, KYC-verified addresses).** Switch to **Mint 1:1 → Ethereum** inside
**Get USDfr**, enter a USDC amount, approve USDC if your existing allowance is below that amount,
then press **Mint USDfr**. You receive USDfr 1:1. Every mint is checked on-chain so that USDfr
supply can never exceed its backing.

**Get sUSDfr on BNB Smart Chain (live since 11 December 2026).** Select **BNB Chain** inside either
tab to switch your wallet to BNB Smart Chain:
- **Buy → BNB Chain (no KYC; USDC or USDT):** quotes and routes either instant native swaps through
  the seeded BSC Curve `sUSDfr/USDT` pool (`0x0926...27ec`) or Stargate / LayerZero V2 cross-chain
  market buys.
- **Mint 1:1 → BNB Chain (KYC-verified wallets on Ethereum; USDC or USDT):** routes cross-chain 1:1
  Primary Mint via Stargate / LayerZero V2 into Ethereum and back as native BSC sUSDfr.

## 4. Stake USDfr for yield

In **Stake**, enter a USDfr amount, approve USDfr if your existing allowance is below that amount,
then press **Stake**. The card shows the current exchange rate and how much sUSDfr you will
receive. Staking needs no KYC.

- Contractually accrued interest is recognized continuously before the cash arrives.
- The protocol takes 10% of the interest each facility earns. The vault then charges a 10%
  performance fee on profit above one protocol-wide high-water mark, and no management fee.
  The vault's fees are paid by minting new sUSDfr shares, not by removing backing. The Stake card
  shows the live rates, and [How it works](/how-it-works) explains them in full.
- If the card warns that the queued-exit value is impaired or that performance-fee exposure is
  deferred, read the warning before you stake: it means new shares would currently exit for less
  than they cost, or could bear a fee on gains made before you joined.

## 5. Get back out

### sUSDfr to USDfr: the redemption queue

There is no instant unstake: the protocol's only way to redeem sUSDfr is the redemption queue
below, which settles and pays out in **USDfr** (converting claimed USDfr to **USDC** via
`MintRedeemController` is a separate, KYC-gated step described under **USDfr to USDC**). **Any
non-blocked address (subject to token pause)** can instead sell sUSDfr for USDC on a third-party
Uniswap pool, without the queue (see **Sell sUSDfr on Uniswap** below).

1. In **Redeem**, choose **sUSDfr** and enter the amount. As of block `26,584,271`, the configured
   admission floor (`RedemptionQueue.minRedemptionValue`) is **1 USDfr**; timelocked governance may
   adjust or disable that admission floor (including setting it to `0`), separately from the
   non-configurable zero-distribution settlement guard that prevents an epoch from being consumed
   with zero payout.
2. Tick the acknowledgement, approve sUSDfr if your existing allowance is below the entered amount,
   then press **Request redemption**.
3. Your request waits out the governed **request admission hold** (`RedemptionQueue.redeemCooldown`,
   configurable by timelocked governance between **21 and 180 days**, currently **21 days** from
   `requestedAt`, and applied dynamically to pending irrevocable requests). After the hold,
   requests fill strictly first in, first out in **USDfr**. Settlement runs daily, and each
   settlement can fill requests worth at most **1.67% of settlement-qualified idle USDC**
   (`ReserveManager.settlementLiquidity()`): separately from the request hold, newly deposited
   primary USDC seasons for **21 days** before entering `settlementLiquidity()`, whereas verified
   borrower servicing receipts qualify immediately. A large exit, or one behind a long queue, can
   therefore take longer.
4. When it has filled, the request shows a **Claim** button under **Your queue positions**. Claim
   it to receive **USDfr** at the address that made the request.

Know before you request:

- **A request cannot be cancelled or withdrawn.**
- **It settles at the price when it fills, not when you request it.** Your shares stay exposed
  to the book until then. Under Stage 2 exit-integrity rules (live since 6 December 2026 via
  `ConservativeExitImpairmentSource`), queue settlement holds while any facility has unresolved
  past-due exposure; once a default is declared, queued exits **always** price off the
  zero-recovery `DefaultManager` credit-book impairment mark. Published `AssessedImpairmentSource`
  recovery assessments do **not** lower queued exit impairment after the 6 December 2026 cutover —
  they apply strictly to performance-fee accounting. See
  [Default recovery & exit pricing](/docs/recovery).
- The card lists your recent requests. To find an older one, enter its request ID in
  **Find any request by ID** under **Your queue positions**.

### Sell sUSDfr on Uniswap

**Any non-blocked address (subject to token pause)** can sell sUSDfr for USDC in a Uniswap v4 pool:
[sUSDfr/USDC on Uniswap](https://app.uniswap.org/explore/pools/ethereum/0x1d8694445872d16931c729de06086ccbdc4089875ee73fb6119963a922c92d5a).
This is a swap, not a redemption: it does not use the queue, it settles at once, and it pays
USDC, not USDfr. Uniswap is independent of Forest Road; sUSDfr transfer screening and any pause
still apply. The pool's price is set by the market and can differ from the vault's exchange rate
and from what the queue would pay, so check the quote and your slippage setting before you swap.
The pool ID is on the [deployed-addresses page](/docs/addresses).

### USDfr to USDC

**KYC-verified addresses** can redeem USDfr for USDC instantly in **Redeem → USDfr**, limited to
the idle USDC held in reserve. The app quotes the live redemption output on chain through
`MintRedeemController.previewRedeem` before submitting:

- **At par (normal operation):** while recognized backing remains at least equal to USDfr supply,
  redemption pays 1:1. USDC has six decimals, so the payout rounds down to the nearest `0.000001`
  USDC and any smaller remainder stays in your wallet as USDfr.
- **Below par (impaired backing):** if recognized backing falls below USDfr supply,
  `MintRedeemController.previewRedeem` quotes an **undrawn conservative lower bound** (assuming zero
  junior draw) that the app submits as your slippage-protected `minUsdcOut` through the canonical
  three-argument `redeem(amount, minUsdcOut, deadline)` entrypoint with a transaction deadline and
  an explicit sub-par acknowledgement. Actual execution may pay more than that floor — up to 1:1
  par — if available junior protection is drawn on-chain during settlement, subject to eligibility
  and idle liquidity.

**Any non-blocked address (subject to token pause)** can instead sell USDfr on the USDfr/USDC
Uniswap pool, at the market price.

### Redeem or sell sUSDfr on BNB Smart Chain

In **Redeem → BNB Chain**, holders of BSC sUSDfr can either sell immediately into USDT on the
native BSC Curve `sUSDfr/USDT` pool (market price, instant, no KYC) or submit a cross-chain 1:1
redemption through LayerZero V2 and `BscRedeemComposer` into Ethereum's canonical FIFO redemption
queue (KYC-verified wallets on Ethereum, because `BscRedeemComposer` redeems settled USDfr for USDC
through `MintRedeemController`, with an on-chain minimum USDT floor and tracked status steps).

## 6. Track your position

- The app's position panel shows your position, current expected yield, projected income,
  historical gain and the fees that apply (plus BNB Chain sUSDfr balances when active).
- The [borrow & lend page](/markets) connects directly to both the live Ethereum Morpho Blue
  USDC/sUSDfr market (supply USDC or post sUSDfr collateral and borrow USDC; supports Safe multisig
  batches) and the live BNB Smart Chain Morpho Blue USDT/sUSDfr lending surface (USDT lending live;
  BSC borrowing remains held off pending liquidity).
- Eligible allowlisted depositors can access **Yield Network Vault v5.0** on [/yn](/yn) (one-way
  90-day floor with 100% upside pass-through, deployed live 13 December 2026; Option A Phase 2 with
  Day-0 depositor points live 20 December 2026).
- Any non-blocked Ethereum wallet can also deposit into **Equity-Carry Vaults (frQQQ & frSPY)** on
  [/equity-carry](/equity-carry) — pairing `sUSDfr` private-credit yield (acquired via Uniswap v4
  `USDC → USDfr → sUSDfr` with zero primary `USDfr` minting, permissionless deposits live
  21 December 2026) with automated Nasdaq-100 (`QQQx`) or S&P 500 (`SPYx`) exposure. See the
  dedicated [Equity-Carry Vaults guide](/docs/equity-carry) for step-by-step instructions, live
  portfolio breakdown, claim mechanics, and audit history.
- The [curators page](/curators) describes first-loss curator participation and hosts the
  Ethereum and Solana curator surfaces for approved wallets.
- The [points page](/points) shows the participation points your wallet has accrued across
  on-chain balances, Morpho collateral, Pendle positions, and Yield Network Vault v5.0 Option A
  Phase 2 Day-0 depositor positions (live since 20 December 2026).
- The [transparency dashboard](/transparency) reconciles supply, backing, the loan book, the
  loss layers and the queue to on-chain state.
- To see the tokens in your wallet, add them by address from the
  [deployed-addresses page](/docs/addresses). USDfr uses 18 decimals and sUSDfr uses 24.

## If something goes wrong

- **The app shows an error instead of opening your wallet.** Every action is simulated first.
  If it would fail, the app shows the contract's own reason and sends nothing.
- **Mint and instant redeem are disabled.** The connected address is not KYC-verified. Staking,
  transfers and queue exits still work. Email
  [jevans@forestroad.com](mailto:jevans@forestroad.com) to begin onboarding.
- **Wrong network or RPC mismatch.** Use the switch banner, or select the standard Ethereum
  network in your wallet and press **Check again**.
- **A transfer to or from an address fails.** One side may be sanctions- or
  jurisdiction-blocked, or an emergency pause may be in effect. The
  [status page](/docs/status) reports operating conditions.
- **Something looks wrong with the protocol itself.** Report it privately as described under
  [Security & testing](/docs/security).
