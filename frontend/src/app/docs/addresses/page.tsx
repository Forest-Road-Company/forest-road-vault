import type {Metadata} from "next";
import { pageMetadata } from "@/lib/shareCards";
import Link from "next/link";
import {PageShell} from "@/components/site/PageShell";
import {
  CHAIN_ID,
  CONTRACTS,
  EXPLORER_BASE_URL,
  IS_MAINNET,
  IS_TESTNET,
  NETWORK_NAME,
  PROTOCOL_DEPLOYMENT_BLOCK,
  type ContractName,
} from "@/config/contracts";
import {SUSDFR_USDC_POOL, USDFR_USDC_POOL} from "@/config/markets";
import {MORPHO_MARKET} from "@/lib/morphoMarket";
import {PERMIT2} from "@/lib/uniswapV4Liquidity";
import {UNIVERSAL_ROUTER, V4_QUOTER} from "@/lib/uniswapV4Swap";
import {ProtocolScene} from "@/components/site/ProtocolScene";

export const metadata: Metadata = pageMetadata({
  title: "Deployed Addresses | Forest Road Vault",
  description:
    "Every Forest Road Vault contract address, what each contract does, and the live external markets, with block-explorer links.",
  path: "/docs/addresses",
});

function sectionId(title: string): string {
  return `group-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
}

const LIVE_MAINNET_INTEGRATIONS = {
  uniswapV2SusdfrUsdc: "0xA3A922Ecfa8cb41154AcA336462c822F16FEfab4",
  pendleSySusdfr: "0xa6E23d9A6F7F4FB5EC305b50b29418dD119Eb692",
  pendleSyUsdfr: "0xef10D4eD86E12B57f1fA178D3AB7BFd5cC2F97DF",
  bscOftLockbox: "0x9022D706D15273865DbF3deAa34d0DdC465524aB",
  conservativeExitImpairmentSource: "0x43854EE26D293D9f5E4B01045ED4C2013964e8CC",
  susdfrExitValueOracleV2: "0x346Ce36998b03BFf59242D9e34998a7c582c09eE",
  yieldNetworkVaultV5: "0xc995C1FC955db5C8c4DD47730B9540A859A4DEd5",
  yieldNetworkVaultMathV5: "0x891cEabBba99068a56c4214E0aeD3499D60e49C1",
  ecvFrQqqProxy: "0x2d77c32144B60Dc816aD8630211a7ed0646F116a",
  ecvFrQqqImpl: "0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971",
  ecvFrQqqTarget: "0xa753A7395cAe905Cd615Da0B82A53E0560f250af",
  ecvFrQqqOracle: "0xAbFb5E27005aca5B1019A41cCBb7B4c0D1aBDd83",
  ecvFrQqqRouter: "0xCc23F11c55e3b6b45B06FC023bD2C9433C021C9C",
  ecvFrQqqUsdfrStakeRoute: "0x4b9f92Cb4EF9cFc451cB9428acAE90aB9b04eD1d",
  ecvFrQqqUsdfrV4Adapter: "0xE743A393b475F4BC345b43D920517288FFEeB3b9",
  ecvFrQqqEscrow: "0x1583Fbd5687f7Ddf4A460175e28Edb48efCD214F",
  ecvFrQqqDiscountHook: "0xD5cefA8ac1EC3E52c001D6E8AE4b7370c7442888",
  ecvDiscountRouter: "0x37C4459636a9AaF4Fa82c44Aa01F661dD09A22ae",
  ecvFrSpyProxy: "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c",
  ecvFrSpyImpl: "0xcFECf12C9cF3213Adbda21bC6ab5eF3e78E15971",
  ecvFrSpyTarget: "0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48",
  ecvFrSpyOracle: "0x9b2785f2756E5c761379DD0D5039D49343D4d376",
  ecvFrSpyRouter: "0x09944140869f0b6a64Bc4e8936Fa5923D9FF05c6",
  ecvFrSpyUsdfrStakeRoute: "0xEFEd3d3C4F68D17EDD6361feBd4Eb1Fb1Ad238e6",
  ecvFrSpyUsdfrV4Adapter: "0x6a4263349c24A8d340082f46D9fA6c6CD3a1Bb3C",
  ecvFrSpyEscrow: "0x0ae4a12d7688827ed97A1d2cFC8d1f6942766acD",
  ecvFrSpyDiscountHook: "0x95151bCc474A2d6E07e5864f71843a001F1ae888",
} as const;

const CROSS_CHAIN_DEPLOYMENTS: readonly {
  name: string;
  status: string;
  description: string;
  entries: readonly {label: string; address: string; explorerBase?: string; pathPrefix?: string}[];
}[] = [
  {
    name: "BNB Smart Chain (Chain 56)",
    status: "Live on forestroadvault.com (Buy, Curve, 1:1 Primary Mint, 1:1 Redeem, Morpho Lending)",
    description:
      "Bridged sUSDfr OFT, live LayerZero rate feed, seeded Curve StableSwap-NG sUSDfr/USDT pool, and Morpho Blue 86% LLTV lending market on BNB Smart Chain, paired with Ethereum buy, deposit, and redemption composers. FRV-BSC-REDEEM-01 executed 7 Dec (unpausing BscRedeemComposer with all BSC keepers live in send mode), and BNB Chain Buy, Curve, 1:1 Primary Mint, 1:1 Redeem, and Morpho Lending opened live on forestroadvault.com on 11 Dec 2026 (Morpho Borrowing remains off pending USDT seed and liquidation float).",
    entries: [
      {label: "sUSDfr OFT (BSC)", address: "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794", explorerBase: "https://bscscan.com"},
      {label: "BscDepositComposer (ETH)", address: "0x7756A05d04ff368E8A3fC46d97395dB7e5306dE1", explorerBase: "https://etherscan.io"},
      {label: "BscBuyComposer (ETH)", address: "0xAEb2bb8604315143B86A5A9518655B3A3A0A67e7", explorerBase: "https://etherscan.io"},
      {label: "BscRedeemComposer (ETH, live)", address: "0x3bbef9a3dd57861Cdae35E1C88254BC5bf91530C", explorerBase: "https://etherscan.io"},
      {label: "SUSDfrRateSender (ETH, live)", address: "0x14F3E387805D36718D36611f7184e7dED9b03820", explorerBase: "https://etherscan.io"},
      {label: "Curve sUSDfr/USDT pool (BSC, seeded)", address: "0x0926404f90Cb0368b6a1f8bcAC6c9247F12427ec", explorerBase: "https://bscscan.com"},
      {label: "Curve rate adapter (BSC)", address: "0x9d8092C415AEa957C91f8DA7DA4BD179f3E7fA29", explorerBase: "https://bscscan.com"},
      {label: "Morpho Blue (BSC)", address: "0x01b0Bd309AA75547f7a37Ad7B1219A898E67a83a", explorerBase: "https://bscscan.com"},
      {label: "Morpho oracle (BSC, live)", address: "0x1A3150863f5D95630847b540D276987496BbB645", explorerBase: "https://bscscan.com"},
      {label: "Rate feed (BSC, live)", address: "0x5E89ccd6002c2782498156A34f090a033f12b869", explorerBase: "https://bscscan.com"},
      {label: "Morpho Market ID (BSC, sUSDfr/USDT 86% LLTV)", address: "0x4392098484a0af395564cd4dec00d9bb6cbfb6866790c76f69915ce29e41de8d"},
    ],
  },
  {
    name: "Base (Chain 8453)",
    status: "Contracts & keepers live on-chain · website switches off",
    description:
      "Bridged sUSDfr OFT, live LayerZero rate feed, Curve StableSwap-NG pool, and Morpho Blue 86% market oracle on Base, paired with Ethereum CCTP deposit, buy, and redemption composers. FRV-BASE-02 Part 2 (3.0M compose gas) executed 6 Dec and Part 1 (300k rate gas) executed 7 Dec with all three Base keepers live; website routes remain off pending final web sign-off.",
    entries: [
      {label: "sUSDfr OFT (Base)", address: "0xf98B646c34964d8E0571B7b60b486973ACeE0f63", explorerBase: "https://basescan.org"},
      {label: "BaseCctpDepositComposer (ETH)", address: "0x128F22B3B25D167e6a4712BCAA275d9A62C074F1", explorerBase: "https://etherscan.io"},
      {label: "BaseCctpBuyComposer (ETH)", address: "0x98eD35dF2cffe56f64Ea59cDA99D887D2252a66f", explorerBase: "https://etherscan.io"},
      {label: "BaseRedeemComposer (ETH, 3M compose gas live)", address: "0x035297Eff0e3512353CE14603aD5D058D6A208c8", explorerBase: "https://etherscan.io"},
      {label: "Curve sUSDfr/USDC pool (Base)", address: "0xe2E00C00909e0850BF2b0521379fDf394718D240", explorerBase: "https://basescan.org"},
      {label: "Curve rate adapter (Base)", address: "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794", explorerBase: "https://basescan.org"},
      {label: "Morpho oracle (Base, live)", address: "0x69Ea1f34C145dF1a09A928b9B0dBb40cd67aCe78", explorerBase: "https://basescan.org"},
      {label: "Rate feed (Base, live)", address: "0xAbDf9914F0Df50829aBDb0704ca99A9413F14044", explorerBase: "https://basescan.org"},
    ],
  },
  {
    name: "Solana Mainnet (Native Bridge)",
    status: "Bridge & keepers live on-chain · website switches off",
    description:
      "Native SPL sUSDfr mint, LayerZero V2 OFT and rate-receiver programs (upgrade authority and 5-day timelock held by Squads v4 Vault), and four Ethereum Solana-bridge contracts (three pausable composers plus non-pausable SolanaRateSender). FRV-SOL-01 and Solana Squads #3 executed 8 Dec 2026, unpausing susdfr_oft and the three pausable Ethereum composers with live LayerZero V2 rate pushes and all four Solana keepers active; website routes remain off pending final web sign-off.",
    entries: [
      {label: "SPL sUSDfr mint (Solana)", address: "9NEJopisdEHQzvhx5KDtmQGNaFo3TvbjnvhbQoFwvufu", explorerBase: "https://solscan.io", pathPrefix: "token"},
      {label: "susdfr_oft program (Solana, live)", address: "9sdSA6pd3cdUWDqpgx2PBCv8DdLzzk6p1GPLT4FpPd87", explorerBase: "https://solscan.io", pathPrefix: "account"},
      {label: "OFT Store PDA (Solana)", address: "4TCvSmkXD5Y4vc3TuY8ut52ckWTnb968aoeDzhpu8Pz6", explorerBase: "https://solscan.io", pathPrefix: "account"},
      {label: "susdfr_rate_receiver program (Solana, live)", address: "3aGd4sDxWHLomEUhZwjN1fpEcaM4XqhtwBqmb7W63gSj", explorerBase: "https://solscan.io", pathPrefix: "account"},
      {label: "RateState PDA (Solana)", address: "6Go5nHReVJbKzkuu2XbxQvSa5BvonaAxqgjMXQqf6fMP", explorerBase: "https://solscan.io", pathPrefix: "account"},
      {label: "5-day Squads v4 Vault (Solana)", address: "4GTKuxTkBEedqaNzL6uvfKJtgmFgmsyyD8SJpySzk4P7", explorerBase: "https://solscan.io", pathPrefix: "account"},
      {label: "SolanaRateSender (ETH, live)", address: "0x47037b3e051f1b2162e79cDE52ab83B877Ed0347", explorerBase: "https://etherscan.io"},
      {label: "SolanaCctpDepositComposer (ETH, live)", address: "0xca76b0d8B90e7EA867e41A9921e4Dd98F69E74CC", explorerBase: "https://etherscan.io"},
      {label: "SolanaCctpBuyComposer (ETH, live)", address: "0x4b028316499E4Af5a668759183cc652812f9B266", explorerBase: "https://etherscan.io"},
      {label: "SolanaRedeemComposer (ETH, live)", address: "0x3e8119c9f9Dce49B6098210a188C51B034867b0F", explorerBase: "https://etherscan.io"},
    ],
  },
];

/**
 * What each contract does, in a reader's terms.
 *
 * This map is prose only: the addresses come from CONTRACTS, the same typed configuration the
 * application calls, and the production build gate checks every one of them against the approved
 * deployment manifest, so this page cannot show a stale address.
 */
const ROLE: Record<ContractName, string> = {
  USDfr:
    "Minted 1:1 against USDC and redeemable back to USDC. Recognized backing includes idle reserves and deployed loan principal. Holding USDfr earns no yield by itself.",
  sUSDfr:
    "The yield vault (ERC-4626). Stake USDfr to receive sUSDfr, whose exchange rate reflects net loan-book performance after fees and realized losses (and can fall if losses reach senior depositors). Exits go through the redemption queue.",
  GROVE:
    "The governance token. Fixed supply, minted in full to the Forest Road treasury. It carries voting rights and sGROVE staking eligibility, and no automatic right to protocol revenue.",
  sGROVE:
    "The second loss layer. It holds the USDfr coverage reserve that absorbs losses after curator first-loss capital and before senior sUSDfr principal. GROVE can be staked here too; staked GROVE keeps its vote and is never sold to cover a loss.",
  USDC: "Circle's USD Coin. The reserve asset used to mint USDfr and paid out on redemption.",
  MintRedeemController:
    "Mints and burns USDfr, and enforces the backing invariant on every mint: USDfr supply can never exceed the reserves and loans behind it.",
  ReserveManager:
    "Custodies the protocol's USDC, records deployed loan principal at conservative marks, and runs continuous interest accrual across the loan book. USDC sent to it directly is treated as a donation and never inflates backing.",
  RedemptionQueue:
    "The sUSDfr exit. Requests wait out a minimum hold, then settle strictly first-in, first-out within each settlement's liquidity budget, at the price struck when they fill. Settled requests are claimed in USDfr.",
  ComplianceRegistry:
    "Holds the KYC allowlist for minting and instant redemption, the sanctions and jurisdiction blocklist screened on every transfer, and the governance-approved list of loan payout destinations.",
  ClaimBridge:
    "Issues the Loan NFT for each facility once its required attestations are in place, and holds the facility's signed terms: amount, rates, schedule and payout destination.",
  AttestationOracle:
    "Verifies threshold-signed attestations from the approved m-of-n attester set. Originations, payments, valuations and terms changes all enter through it. This is the protocol's main trust assumption: it acts on whatever an attester quorum signs.",
  CollateralRegistry:
    "The book's rulebook: collateral classes, loan-to-value and tenor limits, and the borrower, state and class concentration limits every loan must pass.",
  WaterfallEngine:
    "Funds each originated facility from reserves and routes every attested repayment: interest to the protocol fee and the vault, principal back to reserves, with nothing created or lost on the way.",
  DefaultManager:
    "Marks loans past due, declares defaults, runs liquidations and the loss cascade, and computes the impairment that prices vault exits during a default.",
  AssessedImpairmentSource:
    "Carries any timelocked professional recovery assessment. Since LMV Stage 2 (6 December 2026), ConservativeExitImpairmentSource wraps it so assessments apply strictly to performance-fee accounting (floored at the conservative senior mark) and never lower queued exit impairment.",
  MtmAtomicExecutor:
    "Protects digital-asset loans: relays a signed collateral valuation and, in the same transaction, applies the liquidation, margin call or cure the on-chain rules require. Anyone can call it; it holds no authority of its own.",
  CuratorModule:
    "Holds curators' first-loss capital for each collateral class. It absorbs losses first, ahead of sGROVE and senior sUSDfr holders.",
  PointsModule:
    "Accrues participation points on USDfr, sUSDfr and curator capital held over time. Points are not a claim on any asset or token.",
  Governor:
    "Where governance proposals are made and voted on with GROVE. Forest Road holds the GROVE supply, so it controls governance outcomes at launch.",
  Timelock:
    "Executes approved proposals after a mandatory delay, and holds upgrade authority over every upgradeable contract.",
  GroveVotesAggregator:
    "Adds GROVE held in wallets to GROVE staked in sGROVE, so staking never costs a holder their vote. The Governor reads voting power from here.",
};

/** Reading order. A contract missing from every group still renders, under "Other". */
const GROUPS: ReadonlyArray<{title: string; names: readonly ContractName[]}> = [
  {title: "Tokens", names: ["USDfr", "sUSDfr", "GROVE", "sGROVE", "USDC"]},
  {
    title: "Minting, reserves and exits",
    names: ["MintRedeemController", "ReserveManager", "RedemptionQueue", "ComplianceRegistry"],
  },
  {
    title: "Loans",
    names: [
      "ClaimBridge",
      "AttestationOracle",
      "CollateralRegistry",
      "WaterfallEngine",
      "DefaultManager",
      "AssessedImpairmentSource",
      "MtmAtomicExecutor",
    ],
  },
  {title: "Loss protection", names: ["CuratorModule"]},
  {title: "Governance", names: ["Governor", "Timelock", "GroveVotesAggregator"]},
  {title: "Participation", names: ["PointsModule"]},
];

const configured = (name: ContractName) => Boolean(CONTRACTS[name]);
const grouped = new Set(GROUPS.flatMap((group) => group.names));
const SECTIONS = [
  ...GROUPS.map((group) => ({...group, names: group.names.filter(configured)})),
  {
    title: "Other",
    names: (Object.keys(CONTRACTS) as ContractName[]).filter(
      (name) => configured(name) && !grouped.has(name),
    ),
  },
].filter((section) => section.names.length > 0);
const MAINNET_EXTRA_PROTOCOL_CONTRACTS =
  IS_MAINNET && SECTIONS.some((section) => section.title === "Loans") ? 1 : 0;
const COUNT =
  SECTIONS.reduce((total, section) => total + section.names.length, 0) +
  MAINNET_EXTRA_PROTOCOL_CONTRACTS;

function AddressLink({address}: {address: string}) {
  return EXPLORER_BASE_URL ? (
    <a
      href={`${EXPLORER_BASE_URL}/address/${address}`}
      target="_blank"
      rel="noreferrer"
      className="u-link inline-flex min-h-[24px] items-center break-all font-mono text-[12px] leading-relaxed text-ink-muted hover:text-accent"
    >
      {address}
    </a>
  ) : (
    <span className="break-all font-mono text-[12px] leading-relaxed text-ink-muted">{address}</span>
  );
}

const HEAD = "text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-faint";

export default function AddressesPage() {
  return (
    <PageShell
      section="Deployed addresses"
      title="Every contract, and what it does."
      lede={`Generated from the same typed configuration the application itself uses, so nothing here can drift from what the site actually calls. Network: ${NETWORK_NAME} (chain ${CHAIN_ID}).`}
      visual={<ProtocolScene scene="docs" />}
    >
      <div className="mt-10 rounded-card border border-line bg-accent-faint/60 p-5">
        <p className="text-[13.5px] leading-relaxed text-ink-muted">
          {IS_TESTNET ? (
            <>
              <strong className="text-ink">Test deployment.</strong> These are{" "}
              {NETWORK_NAME} addresses. The tokens have no value: USDfr is a test
              token, and nothing here is a production deployment. A mainnet build publishes
              its own addresses in this same table.
            </>
          ) : (
            <>
              <strong className="text-ink">Live Ethereum mainnet addresses.</strong> Bootstrap
              authority has been surrendered to timelocked governance and the protocol is
              lending. Minting USDfr and redeeming it instantly for USDC require KYC; holding,
              transferring and staking are open to any wallet that is not sanctions- or
              jurisdiction-blocked. Read the{" "}
              <Link href="/docs/status" className="u-link text-ink">
                live status
              </Link>{" "}
              and the risk disclosures before transacting.
            </>
          )}{" "}
          Proxy addresses are the permanent entry points; implementations sit behind them and
          change on upgrade, so verify state through the proxy. Deployment block{" "}
          <span className="font-mono text-[12.5px]">{PROTOCOL_DEPLOYMENT_BLOCK.toString()}</span>.
        </p>
      </div>

      <div className="mt-10">
        <div className={`hidden gap-6 border-b border-line pb-3 md:grid md:grid-cols-[13rem_1fr_minmax(0,24rem)]`}>
          <span className={HEAD}>Contract</span>
          <span className={HEAD}>What it does</span>
          <span className={HEAD}>Address</span>
        </div>
        {SECTIONS.map((section) => {
          const headingId = sectionId(section.title);
          return (
          <section key={section.title} aria-labelledby={headingId}>
            <h2
              id={headingId}
              className="mt-8 text-[12px] font-semibold uppercase tracking-[0.16em] text-accent"
            >
              {section.title}
            </h2>
            <ul className="mt-2">
              {section.names.map((name) => (
                <li
                  key={name}
                  className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6"
                >
                  <span className="text-[13.5px] font-medium text-ink">{name}</span>
                  <span className="text-[13px] leading-relaxed text-ink-muted">{ROLE[name]}</span>
                  <span className="min-w-0">
                    <AddressLink address={CONTRACTS[name]!} />
                  </span>
                </li>
              ))}
              {IS_MAINNET && section.title === "Loans" ? (
                <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                  <span className="text-[13.5px] font-medium text-ink">
                    ConservativeExitImpairmentSource
                  </span>
                  <span className="text-[13px] leading-relaxed text-ink-muted">
                    Active Stage 2 sUSDfr exit-pricing source (activated 6 December 2026). Holds
                    share-destroying exits whenever unresolved past-due exposure is non-zero and
                    always prices queued exits at DefaultManager&apos;s zero-recovery mark.
                  </span>
                  <span className="min-w-0">
                    <AddressLink address={LIVE_MAINNET_INTEGRATIONS.conservativeExitImpairmentSource} />
                  </span>
                </li>
              ) : null}
            </ul>
          </section>
          );
        })}

        {IS_MAINNET ? (
          <section aria-labelledby="group-market">
            <h2
              id="group-market"
              className="mt-8 text-[12px] font-semibold uppercase tracking-[0.16em] text-accent"
            >
              Markets &amp; external integrations
            </h2>
            <ul className="mt-2">
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">USDfr/USDC pool</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  A Uniswap v4 pool pairing USDfr with USDC (0.0375% fee, no hooks). Uniswap is
                  independent of Forest Road; its price can differ from the 1:1 mint and redeem
                  rate.{" "}
                  <a href={USDFR_USDC_POOL.url} target="_blank" rel="noreferrer" className="u-link text-ink">
                    View on Uniswap
                  </a>
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">Pool ID</span>
                  <span className="block break-all font-mono text-[12px] leading-relaxed text-ink-muted">
                    {USDFR_USDC_POOL.id}
                  </span>
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">
                    Uniswap v4 PoolManager
                  </span>
                  <AddressLink address={USDFR_USDC_POOL.manager} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">sUSDfr/USDC pool</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  A Uniswap v4 pool pairing sUSDfr with USDC (0.0375% fee, no hooks), where sUSDfr can be sold without
                  the redemption queue. Uniswap is independent of Forest Road; its price can differ from the vault&apos;s
                  rate and from what the queue would pay.{" "}
                  <a href={SUSDFR_USDC_POOL.url} target="_blank" rel="noreferrer" className="u-link text-ink">
                    View on Uniswap
                  </a>
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">Pool ID</span>
                  <span className="block break-all font-mono text-[12px] leading-relaxed text-ink-muted">
                    {SUSDFR_USDC_POOL.id}
                  </span>
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">
                    Uniswap v4 PoolManager
                  </span>
                  <AddressLink address={SUSDFR_USDC_POOL.manager} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Uniswap Universal Router</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  The Buy card sends its swap to this router. It is also the spender named in the signed Permit2 allowance.
                </span>
                <span className="min-w-0"><AddressLink address={UNIVERSAL_ROUTER} /></span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Uniswap Permit2</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  The Buy card asks for a one-time USDC approval to this contract. Its approval has no expiry until revoked.
                </span>
                <span className="min-w-0"><AddressLink address={PERMIT2} /></span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Uniswap V4Quoter</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  The Buy card reads a USDC-to-USDfr quote from this contract before preparing a swap.
                </span>
                <span className="min-w-0"><AddressLink address={V4_QUOTER} /></span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">sUSDfr/USDC Uniswap v2 pair</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  A third-party Uniswap v2 pool pairing sUSDfr with USDC. Shown separately from individual wallets on the points leaderboard.
                </span>
                <span className="min-w-0"><AddressLink address={LIVE_MAINNET_INTEGRATIONS.uniswapV2SusdfrUsdc} /></span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Morpho Blue (USDC/sUSDfr)</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Live Ethereum Morpho Blue lending market (86% LLTV) served by the{" "}
                  <Link href="/markets" className="u-link text-ink">Borrow &amp; lend</Link> surface, priced by the Forest Road exit-value oracle.
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">Market ID</span>
                  <span className="block break-all font-mono text-[12px] leading-relaxed text-ink-muted">
                    {MORPHO_MARKET.id}
                  </span>
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Morpho Blue</span>
                  <AddressLink address={MORPHO_MARKET.address} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Exit-value oracle (V1, active market)</span>
                  <AddressLink address={MORPHO_MARKET.params.oracle} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">SUSDfrExitValueOracleV2 (Deployed &amp; verified, staged)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.susdfrExitValueOracleV2} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Pendle SY wrappers</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Standardized Yield contracts wrapping sUSDfr and USDfr on Pendle. YT holders, LPs and direct SY holders receive pass-through points on the points page; PT earns nothing.
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">SY-sUSDfr</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.pendleSySusdfr} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">SY-USDfr</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.pendleSyUsdfr} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">sUSDfr cross-chain LayerZero OFT lockbox</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Shared escrow adapter on Ethereum locking bridged sUSDfr represented on BNB Smart Chain, Base, and Solana (
                  <code className="font-mono text-[12px]">SUSDfrOFTAdapter</code>). Excluded from personal wallet leaderboard ranks.
                </span>
                <span className="min-w-0"><AddressLink address={LIVE_MAINNET_INTEGRATIONS.bscOftLockbox} /></span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Yield Network Vault v5.0 (Option A)</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Allowlist-gated Ethereum partner wrapper served by{" "}
                  <Link href="/yn" className="u-link text-ink">/yn</Link>{" "}
                  (live 13 December 2026, blocks 26,622,820 and 26,622,821; $100M initial TVL cap; allowlist ON). Routes USDC into
                  canonical sUSDfr with a one-way 90-day tiered yield floor (14% / 13% / 12% p.a. simple) funded from an isolated
                  USDC shortfall escrow and 100% upside pass-through. Excluded from personal wallet leaderboard ranks; points mirror
                  live from Day 0 following FRV-YN-EXEMPT-02 execution on 20 December 2026 (Option A Phase 2).
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">YieldNetworkVault v5.0</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.yieldNetworkVaultV5} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">YieldNetworkVaultMath v5.0</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.yieldNetworkVaultMathV5} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Equity-Carry Vault: frQQQ (Nasdaq-100)</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Open-access Ethereum ERC-7540 vault (deployed 20 December 2026, block 26,669,715; upgraded to audited
                  Option 3 two-bucket KYC/non-KYC routing via FRV-ECV-OPTION3-01 on 28 December 2026, block 26,728,640,
                  with PrimarySUSDfrMintRoute active for KYC deposits, Uniswap v4 DEX-only routing enforced for non-KYC
                  deposits, and upgrade authority locked to 48h ForestRoadTimelock) pairing sUSDfr private-credit
                  collateral on Morpho Blue with automated QQQx (Nasdaq-100) equity exposure. See the{" "}
                  <Link href="/docs/equity-carry" className="u-link text-ink">Equity-Carry Vault guide</Link>.
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">frQQQ Vault Proxy</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqProxy} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Implementation</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqImpl} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Target Asset (QQQx)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqTarget} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryOracle</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqOracle} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">BestExecutionRouter</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqRouter} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">DexUSDfrStakeSUSDfrRoute (Uniswap v4)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqUsdfrStakeRoute} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">UniswapV4DexSwapAdapter (USDfr/USDC)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqUsdfrV4Adapter} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">CowOrderEscrow</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqEscrow} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryDiscountHook (Uniswap v4 · 0.950x Exit / 0.985x Buy)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrQqqDiscountHook} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryDiscountRouter (Shared)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvDiscountRouter} />
                </span>
              </li>
              <li className="grid gap-1.5 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6">
                <span className="text-[13.5px] font-medium text-ink">Equity-Carry Vault: frSPY (S&amp;P 500)</span>
                <span className="text-[13px] leading-relaxed text-ink-muted">
                  Open-access Ethereum ERC-7540 vault (deployed 20 December 2026, block 26,669,729; upgraded to audited
                  Option 3 two-bucket KYC/non-KYC routing via FRV-ECV-OPTION3-01 on 28 December 2026, block 26,728,640,
                  with PrimarySUSDfrMintRoute active for KYC deposits, Uniswap v4 DEX-only routing enforced for non-KYC
                  deposits, and upgrade authority locked to 48h ForestRoadTimelock) pairing sUSDfr private-credit
                  collateral on Morpho Blue with automated SPYx (S&amp;P 500) equity exposure. See the{" "}
                  <Link href="/docs/equity-carry" className="u-link text-ink">Equity-Carry Vault guide</Link>.
                </span>
                <span className="min-w-0 space-y-1">
                  <span className="block text-[11px] uppercase tracking-[0.14em] text-ink-faint">frSPY Vault Proxy</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyProxy} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Implementation</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyImpl} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">Target Asset (SPYx)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyTarget} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryOracle</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyOracle} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">BestExecutionRouter</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyRouter} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">DexUSDfrStakeSUSDfrRoute (Uniswap v4)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyUsdfrStakeRoute} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">UniswapV4DexSwapAdapter (USDfr/USDC)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyUsdfrV4Adapter} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">CowOrderEscrow</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyEscrow} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryDiscountHook (Uniswap v4 · Deployed, Unfunded)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvFrSpyDiscountHook} />
                  <span className="block pt-1 text-[11px] uppercase tracking-[0.14em] text-ink-faint">EquityCarryDiscountRouter (Shared)</span>
                  <AddressLink address={LIVE_MAINNET_INTEGRATIONS.ecvDiscountRouter} />
                </span>
              </li>
            </ul>
          </section>
        ) : null}

        {IS_MAINNET ? (
          <section aria-labelledby="group-cross-chain">
            <h2
              id="group-cross-chain"
              className="mt-8 text-[12px] font-semibold uppercase tracking-[0.16em] text-accent"
            >
              Cross-chain bridges &amp; remote deployments
            </h2>
            <ul className="mt-2">
              {CROSS_CHAIN_DEPLOYMENTS.map((deployment) => (
                <li
                  key={deployment.name}
                  className="grid gap-2 border-b border-line/60 py-4 md:grid-cols-[13rem_1fr_minmax(0,24rem)] md:gap-6"
                >
                  <div>
                    <span className="block text-[13.5px] font-medium text-ink">{deployment.name}</span>
                    <span className="mt-1 inline-block rounded-pill border border-line bg-surface px-2 py-0.5 text-[10.5px] font-medium text-ink-muted">
                      {deployment.status}
                    </span>
                  </div>
                  <span className="text-[13px] leading-relaxed text-ink-muted">
                    {deployment.description}
                  </span>
                  <span className="min-w-0 space-y-1.5">
                    {deployment.entries.map((entry) => (
                      <span key={entry.label} className="block">
                        <span className="block text-[10.5px] uppercase tracking-[0.12em] text-ink-faint">
                          {entry.label}
                        </span>
                        {entry.explorerBase ? (
                          <a
                            href={`${entry.explorerBase}/${entry.pathPrefix ?? "address"}/${entry.address}`}
                            target="_blank"
                            rel="noreferrer"
                            className="u-link inline-flex min-h-[24px] items-center break-all font-mono text-[11.5px] leading-relaxed text-ink-muted hover:text-accent"
                          >
                            {entry.address}
                          </a>
                        ) : (
                          <span className="block break-all font-mono text-[11.5px] leading-relaxed text-ink-muted">
                            {entry.address}
                          </span>
                        )}
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      <p className="mt-8 text-[13px] leading-relaxed text-ink-faint">
        {COUNT} protocol contracts.{" "}
        {EXPLORER_BASE_URL
          ? "Each address links to the block explorer, where the verified source can be read and every figure on the transparency dashboard reconciled independently."
          : "This local fork has no block explorer."}
      </p>

      <div className="mt-10 flex flex-wrap gap-3">
        <Link
          href="/transparency"
          className="rounded-pill border border-line bg-raised/70 px-5 py-2 text-[13px] text-ink transition-colors hover:border-accent/50"
        >
          Reconcile live state →
        </Link>
        <Link
          href="/docs/audit"
          className="rounded-pill border border-line bg-raised/70 px-5 py-2 text-[13px] text-ink transition-colors hover:border-accent/50"
        >
          Audit register →
        </Link>
      </div>
    </PageShell>
  );
}
