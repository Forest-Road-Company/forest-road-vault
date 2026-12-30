import type {Address} from "viem";

/**
 * Who the public points leaderboard leaves out of its ranks (Forest Road direction, 11 October
 * 2026). Mainnet only: the leaderboard is off on a testnet build.
 *
 * Forest Road's own wallets are not ranked; their points are summed into one labelled line under
 * the table, so the board still adds up. Forest Road chose not to publish which wallets those are,
 * so they are server-only configuration (`forestRoadWallets` in `pointsLeaderboard.server.ts`),
 * never in source or the client bundle. Every other address ranks as an ordinary participant.
 */

/**
 * Contracts that hold sUSDfr or USDfr on behalf of many people. The PointsModule credits the
 * contract itself, so its points are no one's personal balance: each is shown as its own line under
 * the table, never ranked. Pendle and Morpho positions are credited to their owners instead, as
 * computed points that do rank.
 */
export const POINTS_VENUES: readonly {key: string; label: string; address: Address; note: string}[] = Object.freeze([
  {
    key: "uniswap-v4",
    label: "Uniswap v4 PoolManager",
    address: "0x000000000004444c5dc75cB358380D2e3dE08A90",
    note: "Liquidity in Uniswap v4 pools. The PoolManager holds every pool's tokens, so its points are not attributed to individual liquidity providers.",
  },
  {
    key: "uniswap-v2-susdfr",
    label: "sUSDfr/USDC Uniswap v2 pair",
    address: "0xA3A922Ecfa8cb41154AcA336462c822F16FEfab4",
    note: "Liquidity in the Uniswap v2 pair. Its points are not attributed to individual liquidity providers.",
  },
  {
    key: "pendle-sy-susdfr",
    label: "Pendle SY-sUSDfr",
    address: "0xa6E23d9A6F7F4FB5EC305b50b29418dD119Eb692",
    note: "sUSDfr held through Pendle. Its YT holders, LPs and direct SY holders are credited as Pendle points in the table; PT earns nothing.",
  },
  {
    key: "pendle-sy-usdfr",
    label: "Pendle SY-USDfr",
    address: "0xef10D4eD86E12B57f1fA178D3AB7BFd5cC2F97DF",
    note: "USDfr held through Pendle. Its YT holders, LPs and direct SY holders are credited as Pendle points in the table; PT earns nothing.",
  },
  {
    key: "morpho-blue",
    label: "Morpho Blue",
    address: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
    note: "sUSDfr posted as collateral on Morpho. Each owner of that collateral is credited with Morpho points in the table.",
  },
  {
    key: "bsc-oft-lockbox",
    label: "sUSDfr LayerZero OFT lockbox (BSC, Base & Solana)",
    address: "0x9022D706D15273865DbF3deAa34d0DdC465524aB",
    note: "Ethereum escrow locking sUSDfr bridged to BNB Smart Chain, Base, and Solana. Individual BSC holders are credited separately via BSC points checkpoints.",
  },
  {
    key: "bsc-deposit-composer",
    label: "BNB Chain Deposit Composer",
    address: "0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1",
    note: "Cross-chain subscription router bridging BNB Chain USDC or USDT into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "bsc-buy-composer",
    label: "BNB Chain Buy Composer",
    address: "0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7",
    note: "Cross-chain market-buy router swapping BNB Chain USDC or USDT into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "bsc-redeem-composer",
    label: "BNB Chain Redeem Composer",
    address: "0x3bbef9a3dd57861Cdae35E1C88254BC5bf91530C",
    note: "Cross-chain redemption router holding BNB Chain sUSDfr shares awaiting Ethereum queue admission or settlement; not a ranked participant.",
  },
  {
    key: "base-cctp-deposit-composer",
    label: "Base CCTP Deposit Composer",
    address: "0x128F22B3B25D167e6a4712BCAA275d9A62C074F1",
    note: "Cross-chain subscription router bridging Base USDC into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "base-cctp-buy-composer",
    label: "Base CCTP Buy Composer",
    address: "0x98eD35dF2cffe56f64Ea59cDA99D887D2252a66f",
    note: "Cross-chain market-buy router swapping Base USDC into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "base-redeem-composer",
    label: "Base Redeem Composer",
    address: "0x035297Eff0e3512353CE14603aD5D058D6A208c8",
    note: "Cross-chain redemption router holding Base sUSDfr shares awaiting Ethereum queue admission or settlement; not a ranked participant.",
  },
  {
    key: "solana-cctp-deposit-composer",
    label: "Solana CCTP Deposit Composer",
    address: "0xca76b0d8B90e7EA867e41A9921e4Dd98F69E74CC",
    note: "Cross-chain subscription router bridging Solana USDC into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "solana-cctp-buy-composer",
    label: "Solana CCTP Buy Composer",
    address: "0x4b028316499E4Af5a668759183cc652812f9B266",
    note: "Cross-chain market-buy router swapping Solana USDC into sUSDfr; any transient balance or bridge dust held here is not a ranked participant.",
  },
  {
    key: "solana-redeem-composer",
    label: "Solana Redeem Composer",
    address: "0x3e8119c9f9Dce49B6098210a188C51B034867b0F",
    note: "Cross-chain redemption router holding Solana sUSDfr shares awaiting Ethereum queue admission or settlement; not a ranked participant.",
  },
  {
    key: "ecv-frqqq",
    label: "frQQQ Equity-Carry Vault",
    address: "0x2d77c32144B60Dc816aD8630211a7ed0646F116a",
    note: "sUSDfr held inside the frQQQ Equity-Carry Vault. Individual frQQQ holders are credited with Equity Carry points in the table.",
  },
  {
    key: "ecv-frspy",
    label: "frSPY Equity-Carry Vault",
    address: "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c",
    note: "sUSDfr held inside the frSPY Equity-Carry Vault. Individual frSPY holders are credited with Equity Carry points in the table.",
  },
  {
    key: "ecv-frqqq-discount-hook",
    label: "frQQQ Discount Hook",
    address: "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888",
    note: "Pooled liquidity hook for instant frQQQ exits; excluded from individual participant rankings.",
  },
  {
    key: "ecv-frspy-discount-hook",
    label: "frSPY Discount Hook",
    address: "0x95151bCc474A2d6E07e5864f71843a001F1ae888",
    note: "Pooled liquidity hook for instant frSPY exits; excluded from individual participant rankings.",
  },
  {
    key: "ecv-discount-router",
    label: "Equity-Carry Discount Router",
    address: "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae",
    note: "Router for instant Equity-Carry Vault exits; excluded from individual participant rankings.",
  },
]);

/**
 * Deterministic CREATE2 Ethereum mainnet YieldNetworkVault v5.0 Option A address (`L-2`).
 * Always excluded from individual leaderboard rankings on mainnet even before `NEXT_PUBLIC_YN_VAULT_ADDRESS`
 * is configured in a live Vercel build, so Days 0-5 pre-exemption custody points never rank the wrapper contract.
 */
export const CANONICAL_YN_V5_VAULT_ADDRESS: Address = "0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5";

/** How many ranked rows one answer carries; the count of every ranked wallet is reported beside them. */
export const LEADERBOARD_MAX_ROWS = 1_000;
