# Forest Road Vault website

This Next.js (App Router) application is the depositor, borrower/lender, curator, points and
transparency interface plus the public protocol documentation for **Forest Road Vault**
(`https://forestroadvault.com`).

Ethereum V2 is live on mainnet. Minting USDfr and redeeming it directly for USDC require a
KYC-verified address; holding, transferring, staking (`sUSDfr`), Uniswap v4 swaps (via the
in-app Buy tab), Morpho Blue lending/borrowing (`/markets`) and points tracking (`/points`) are
open to any address that is not sanctions- or jurisdiction-blocked.

The site derives every mainnet contract address and deployment identity from required build
variables (`tools/frontend-env-from-manifest.mjs --verify-build-env`) and refuses an incomplete
mainnet configuration. Current public documentation lives in `src/content/docs/`. Keep
`src/content/docs/status.md`, `src/app/docs/addresses/page.tsx` and the audit register
(`src/content/audits.ts`) synchronized with every release. The USD 100 million Ethereum value is a
bootstrap concentration floor for credit exposure, not a deposit cap.

## Key Routes

- `/` — Protocol overview and live on-chain telemetry
- `/app` — Deposit/Mint, Buy (Uniswap v4), Stake (`sUSDfr`), Redeem (instant par/sub-par USDfr
  or FIFO sUSDfr queue) and position tracking
- `/markets` — Live Ethereum Morpho Blue USDC/sUSDfr lending and borrowing surface (with Safe
  multisig batching support), gated by server-evaluated launch switches (`/api/morpho/launch`)
- `/curators` — First-loss curator programme, live Ethereum `CuratorModule` actions and Solana
  devnet curator-vault preview
- `/points` — Participation points across on-chain balances, Morpho collateral and Pendle SY/YT/LP
- `/transparency` — Live on-chain solvency, loan book, loss cascade, redemption queue and
  historical charts (`/api/transparency/history`)
- `/docs/*` — Public protocol documentation, deployed addresses and dated audit register
- `/liquidity`, `/liquidity/susdfr`, `/liquidity/susdfr-v2` — Internal (`noindex`) Treasury
  Uniswap execution and verification surfaces

## Local Development

```bash
npm ci
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The landing page entry point is
`src/app/page.tsx`, and the application loads `Merriweather`, `Inter_Tight` and `Azeret_Mono`
via `next/font/google` in `src/app/layout.tsx`.

## Verification Gates

Run the full local suite from `frontend/` before opening a pull request:

```bash
npx tsc --noEmit
npm run lint
npm run test:logic          # node audit-logic-test.mts
npm run test:sync           # node contract-ui-sync-test.mts
npm run test:render         # vitest run (use --maxWorkers=2 when parallelized)
npm run test:mutations      # compiled mutation controls (run sequentially; mutates files during run)
npm run test:server         # server route tests (points-route-server-test.mts + rpc-route-server-test.mts)
npm run build               # next build --webpack + check-bundle-rpc-secrets.mjs
```

## BNB Chain features (all switches off in production)

The ten BNB Chain switches (`NEXT_PUBLIC_CROSS_CHAIN_BUY`, `BSC_BUY_ENABLED`, `BSC_PRIMARY_MINT_ENABLED`,
`NEXT_PUBLIC_BSC_PRIMARY_MINT`, `NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT`, `NEXT_PUBLIC_BSC_REDEEM`, `BSC_REDEEM_ENABLED`,
`NEXT_PUBLIC_BSC_MORPHO`, `BSC_MORPHO_LENDING_ENABLED`, `BSC_MORPHO_BORROWING_ENABLED`) open only on the exact string
`true`. With all of them off the BNB Chain code ships inert: no panel is mounted and every `/api/bsc/*` route answers 503.

- **Server switches close new actions only.** `BSC_BUY_ENABLED` gates new buy quotes and `BSC_REDEEM_ENABLED` new
  redemption quotes. Tracking, the recovery reads and a redemption's status and identity need only the build switch,
  the profile and the deployment, so closing new actions in an incident never strands a transfer or a redemption in
  flight. Do not turn a build switch off while transfers or redemptions are in flight.
- **Redemption delivery options.** The site adds no LayerZero options of its own to a redemption. It refuses one unless
  the OFT's enforced SEND_AND_CALL entry toward Ethereum carries at least 400,000 lzReceive gas, at least 3,000,000
  lzCompose gas and a compose value between the composer's `minReturnCredit` and twice it, never above 0.01 ETH. An
  enforced SEND_AND_CALL compose value above twice the composer's `minReturnCredit` makes the website refuse every
  redemption until a website release raises its bound.
- **Wallet alignment.** BNB Chain writes accept a wallet up to 267 blocks from the site's own BNB Chain provider (120
  seconds at 0.4502 seconds a block). For a WalletConnect session the probe's wallet side reaches this site's
  `/api/bsc/rpc`, so the check compares the site's provider with itself; it proves nothing about the wallet's node, which
  signs and broadcasts on its own node either way. Extension wallets are compared with their own node. If the
  `/api/bsc/rpc` URL ever changes, change `WALLETCONNECT_STORAGE_PREFIX` in `src/lib/wagmi.ts` with it.
- **Per-source limit (a precondition before any server switch).** Every `/api/bsc/*` route refuses a foreign origin, but
  a script can omit its origin. Before a BNB Chain server switch is turned on, a Vercel firewall rule in deny or
  rate-limit mode (not log-only) must cover `/api/bsc/*`, `/api/bsc/rpc` included; its export, mode, threshold and date go
  into the review evidence.
- **Deployment inputs.** On the mainnet profile the bindings must name the live sUSDfr OFT and lockbox adapter, or every
  BNB Chain route answers 503. `scripts/check-vercelignore-manifest.mjs` checks that `.vercelignore` keeps the reviewed
  BNB Chain manifest (`bsc-bridge/deployments/bsc-mainnet.json`) and the build tools in the site's build.

> **Sequential rule:** Do not run `npm run test:render` or `npm run build` concurrently with
> `npm run test:mutations`, because `scripts/mutation-controls.mjs` temporarily mutates source
> files in place and restores them on completion.

## Production Environment & Vercel Deployment

Production builds (`next build --webpack`) require Vercel's 40-character `VERCEL_GIT_COMMIT_SHA`
and run `scripts/check-bundle-rpc-secrets.mjs` to ensure zero upstream RPC credentials leak into
client bundles:

- **Same-origin RPC proxy:** Browser JSON-RPC traffic routes through `/api/rpc` using server-only
  `RPC_PROXY_UPSTREAM_URL` (with `NEXT_PUBLIC_RPC_URL=/api/rpc` in production). Verify no
  credentials are embedded with `node scripts/check-bundle-rpc-secrets.mjs --expect-proxy`.
- **Persistence & caching:** Private Vercel Blob (`BLOB_READ_WRITE_TOKEN`) backs server-side
  transparency history, Morpho/Pendle points snapshots, leaderboard caches (with CAS locking) and
  curator rate-limit gates.
- **Morpho market switches:** `MORPHO_LENDING_ENABLED`, `MORPHO_BORROWING_ENABLED` and
  `MORPHO_TREASURY_SUPPLY_ENABLED` control `/markets` actions via `/api/morpho/launch`.
- **Hourly cleanup cron & WAF:** `CRON_SECRET` authorizes the **hourly** cron in `vercel.json`
  (`0 * * * *` → `/api/internal/curator-rate-cleanup`), which deletes only expired
  `curators-rate/` Blob objects alongside a fixed-window WAF rule on
  `POST /api/curators/interest` (max 16 requests per source IP per 600 seconds).
- **WalletConnect / Reown origins:** The Reown project must allow both custom domains and the
  stable Vercel production domain; `prebuild` verifies the public origin policy.

After promoting a production deployment, bind the served site to the exact reviewed commit:

```bash
node tools/verify-frontend-revision.mjs \
  --url https://forestroadvault.com \
  --commit <40-character-final-commit>
```
