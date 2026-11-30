import {readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {createPublicClient, decodeErrorResult, decodeEventLog, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, http, keccak256, numberToHex,
  pad, parseAbi, type Abi, type Address, type Hex, type PublicClient} from "viem";
import {bsc as bscChain, mainnet} from "viem/chains";
import {STARGATE_ABI, parseBindings, recipientWord} from "../src/lib/bscBridge";
import {bridgeReader} from "../src/lib/bscBuy.server";
import {bridgeNetworkFor} from "../src/lib/bscNetworks";
import {MARKET_TOKEN_ABI, marketAction} from "../src/lib/morphoMarket";
import {BSC_MORPHO, BSC_ORACLE_ABI, bscMarketErrorMessage, bscMarketTarget, bscMorphoMarketId, parseBscMorphoConfig} from "../src/lib/bscMorphoMarket";
import {readBscMorphoMarket} from "../src/lib/bscMorphoMarketReader";
import {OFT_SEND_ABI, REDEEM, REDEEM_ERRORS_ABI, REDEEM_WRITE_ABI} from "../src/lib/bscRedeem";
import {prepareRedeemQuote} from "../src/lib/bscRedeemQuote";
import {displayPhase} from "../src/lib/bscRedeemStatus";
import {readRedeemStatus, redeemStatusReader} from "../src/lib/bscRedeemStatus.server";
import {revertDataOf} from "../src/lib/bscRevert";

/**
 * Two pinned, disposable anvil forks (Ethereum and BNB Chain), each behind a loopback read proxy started by the
 * caller, so no credential reaches this process. The redemption composer, the BNB Chain rate receiver and oracle are
 * deployed from ../bsc-bridge/out with the reviewed draft constructor inputs, the BNB Chain market is created, and the
 * website's own quote, status, reader and calldata are exercised against the real contracts. LayerZero delivery
 * between the forks is emulated exactly as the bridge's own fork tests do (endpoint impersonation); nothing here can
 * reach a real chain. `scripts/run-bsc-two-fork.mjs` starts both forks at the pinned blocks (BNB Chain 135,485,731, after
 * step 3 set the enforced SEND_AND_CALL entry; Ethereum 26,440,800) and requires every case here to pass.
 */
const ETH_RPC = process.env.BSC_TWO_FORK_ETH_RPC_URL, BSC_RPC = process.env.BSC_TWO_FORK_BSC_RPC_URL;
for (const e of [ETH_RPC, BSC_RPC]) if (e) {const u = new URL(e); if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || !u.port) throw new Error("Only disposable loopback anvils are accepted.");}
const enabled = !!ETH_RPC && !!BSC_RPC;
const OUT = resolve(process.cwd(), "../bsc-bridge/out");
const artifact = (file: string) => {const a = JSON.parse(readFileSync(join(OUT, `${file}.sol/${file}.json`), "utf8")); return {abi: a.abi as Abi, bytecode: a.bytecode.object as Hex};};
const draft = enabled ? JSON.parse(readFileSync(resolve(process.cwd(), "../bsc-bridge/config/bsc-redeem-mainnet.draft.json"), "utf8")) : null;

const ENDPOINT = "0x1a44076050125825900e736c501f859c50fE728c" as Address;
const ADAPTER = "0x9022D706D15273865DbF3deAa34d0DdC465524aB" as Address, OFT = "0xde6dDBFEbbEe79B5261A728d227ab3068fb21794" as Address;
const VAULT = "0xAF559d1D59B33ca4b950AB2091372Af8a773E234" as Address, QUEUE = "0xa3a91Cf083B76bCc1a963C81A2977c8F7350d1f8" as Address;
const RESERVES = "0x8317736611B542DDb4A820fE344b621A904BdD48" as Address, COMPLIANCE = "0x1f9491817a039A0Cc9781994F7B9E507ebAee062" as Address;
const OPS = "0x297e88C997c2e0EDF70A5F817AAdcA2858Aa6c04" as Address, TIMELOCK = "0x28B36b6a48eD3f7409464c811A9eD538A824120E" as Address;
const BSC_SAFE = "0x30BfEd592b916a43Eda9615768236F1A5e4685f5" as Address;
const OWNER = getAddress("0x00000000000000000000000000000000000b5c01"), STRANGER = getAddress("0x00000000000000000000000000000000000b5c02");
const DEPLOYER = getAddress("0x00000000000000000000000000000000000b5c03"), LENDER = getAddress("0x00000000000000000000000000000000000b5c04");
const SENDER_WORD = pad("0x00000000000000000000000000000000000b5c05" as Hex);
const SHARES_BSC = 10n * 10n ** 18n;

const ethClient = createPublicClient({chain: mainnet, transport: http(ETH_RPC ?? "http://127.0.0.1:1", {retryCount: 0}), cacheTime: 0}) as PublicClient;
const bscClient = createPublicClient({chain: bscChain, transport: http(BSC_RPC ?? "http://127.0.0.1:1", {retryCount: 0}), cacheTime: 0}) as PublicClient;
async function rpc(url: string, method: string, params: unknown[] = []) {
  const r = await fetch(url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params})});
  const body = await r.json() as {result?: unknown; error?: {message?: string; data?: unknown}};
  if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), {data: body.error.data});
  return body.result;
}
async function send(url: string, client: PublicClient, from: Address, to: Address | null, data: Hex, value = 0n, gas = 15_000_000n) {
  await rpc(url, "anvil_impersonateAccount", [from]);
  await rpc(url, "anvil_setBalance", [from, numberToHex(10n ** 21n)]);
  const hash = await rpc(url, "eth_sendTransaction", [{from, ...(to ? {to} : {}), data, value: numberToHex(value), gas: numberToHex(gas)}]) as Hex;
  const receipt = await client.waitForTransactionReceipt({hash});
  if (receipt.status !== "success") throw new Error(`transaction reverted: ${hash}`);
  return receipt;
}
async function deploy(url: string, client: PublicClient, file: string, args: readonly unknown[]) {
  const a = artifact(file);
  const ctor = (a.abi as readonly {type: string; inputs?: readonly unknown[]}[]).find(i => i.type === "constructor");
  const data = ctor ? `${a.bytecode}${encodeAbiParameters(ctor.inputs as never, args as never).slice(2)}` as Hex : a.bytecode;
  return getAddress((await send(url, client, DEPLOYER, null, data)).contractAddress!);
}
async function alignClock(url: string, client: PublicClient) {
  const head = await client.getBlock();
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (head.timestamp < now) {await rpc(url, "evm_setNextBlockTimestamp", [Number(now)]); await rpc(url, "evm_mine");}
}
/** Pretend the wall clock is the fork's head, so the website's freshness checks hold after a time warp. */
async function followHead() {
  const [e, b] = await Promise.all([ethClient.getBlock(), bscClient.getBlock()]);
  const t = e.timestamp > b.timestamp ? e.timestamp : b.timestamp;
  vi.spyOn(Date, "now").mockReturnValue(Number(t) * 1000 + 500);
}
async function warp(seconds: bigint) {
  for (const url of [ETH_RPC!, BSC_RPC!]) {await rpc(url, "evm_increaseTime", [Number(seconds)]); await rpc(url, "evm_mine");}
  await followHead();
}

const composerAbi = () => artifact("BscRedeemComposer").abi;
const env: {composer?: Address; receiver?: Address; oracle?: Address; guid?: Hex; config?: ReturnType<typeof redeemConfig>; market?: ReturnType<typeof parseBscMorphoConfig>} = {};
function redeemConfig(composer: Address, codeHash: Hex, adapterHash: Hex, oftHash: Hex, startBlock: bigint) {
  const other = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
  const bindings = parseBindings({adapter: ADAPTER, oft: OFT, buyComposer: other(0xb1), depositComposer: other(0xb2), directRoute: other(0xb3), stakeRoute: other(0xb4), usdtSwapper: other(0xb5),
    v3Quoter: other(0xb6), directRouteId: "1", stakeRouteId: "2", ethereumStartBlock: "1", bscStartBlock: "1",
    codeHashes: {adapter: adapterHash, oft: oftHash, buyComposer: adapterHash, depositComposer: adapterHash, directRoute: adapterHash, stakeRoute: adapterHash, usdtSwapper: adapterHash, v3Quoter: adapterHash}},
  bridgeNetworkFor("ethereum-bsc-mainnet"));
  return {bindings, redeem: {composer, composerCodeHash: codeHash, ethereumStartBlock: startBlock}, ethereumRpc: ETH_RPC!, bscRpc: BSC_RPC!};
}

describe.skipIf(!enabled)("BNB Chain website flows against both pinned forks", () => {
  beforeAll(async () => {
    expect(await ethClient.getChainId()).toBe(1);
    expect(await bscClient.getChainId()).toBe(56);
    await alignClock(ETH_RPC!, ethClient); await alignClock(BSC_RPC!, bscClient);
    // Gas money for the owner on both chains (anvil only); the owner's simulations need a funded sender.
    for (const url of [ETH_RPC!, BSC_RPC!]) await rpc(url, "anvil_setBalance", [OWNER, numberToHex(10n ** 20n)]);
    // Ethereum: the reviewed draft's sell route and composer, KYC for both, unpaused by the timelock.
    const sr = draft.ethereum.sellRoute.constructor, cc = draft.ethereum.composer.constructor;
    const sellRoute = await deploy(ETH_RPC!, ethClient, "UniswapV4SellRoute", [sr.poolManager, sr.key, sr.sellAsset, sr.usdc]);
    env.composer = await deploy(ETH_RPC!, ethClient, "BscRedeemComposer", [{endpoint: cc.endpoint, shareAdapter: cc.shareAdapter, vault: cc.vault, usdfr: cc.usdfr, usdc: cc.usdc,
      usdt: cc.usdt, controller: cc.controller, queue: cc.queue, usdtPool: cc.usdtPool, router: cc.router, compliance: cc.compliance, admin: cc.admin, guardian: cc.guardian,
      bscEid: cc.bscEid, swapFee: cc.swapFee, sellRoute, minUsdtPerUsdfrFloor: BigInt(cc.minUsdtPerUsdfrFloor), quoter: cc.quoter, minReturnCredit: BigInt(cc.minReturnCredit)}]);
    const allow = parseAbi(["function setAllowed(address,bool)"]);
    await send(ETH_RPC!, ethClient, OPS, COMPLIANCE, encodeFunctionData({abi: allow, functionName: "setAllowed", args: [env.composer, true]}));
    await send(ETH_RPC!, ethClient, OPS, COMPLIANCE, encodeFunctionData({abi: allow, functionName: "setAllowed", args: [OWNER, true]}));
    await send(ETH_RPC!, ethClient, TIMELOCK, env.composer, encodeFunctionData({abi: parseAbi(["function unpause()"]), functionName: "unpause"}));
    const [composerCode, adapterCode, oftCode] = await Promise.all([ethClient.getCode({address: env.composer}), ethClient.getCode({address: ADAPTER}), bscClient.getCode({address: OFT})]);
    env.config = redeemConfig(env.composer, keccak256(composerCode!), keccak256(adapterCode!), keccak256(oftCode!), await ethClient.getBlockNumber());
    // BNB Chain: receiver and oracle as the rate-feed draft deploys them, a first price, and the market.
    env.receiver = await deploy(BSC_RPC!, bscClient, "SUSDfrRateReceiver", [ENDPOINT, DEPLOYER, DEPLOYER, 30101, 300_000_000_000_000_000n, 2_592_000n, 129_600n]);
    const rx = artifact("SUSDfrRateReceiver").abi;
    await send(BSC_RPC!, bscClient, DEPLOYER, env.receiver, encodeFunctionData({abi: rx, functionName: "setPeer", args: [30101, SENDER_WORD]}));
    await send(BSC_RPC!, bscClient, DEPLOYER, env.receiver, encodeFunctionData({abi: rx, functionName: "setGuardian", args: [BSC_SAFE]}));
    env.oracle = await deploy(BSC_RPC!, bscClient, "SUSDfrMorphoOracle", [env.receiver, OFT, BSC_MORPHO.loanToken, 18, 129_600n]);
    await pushRate(1_040_000_000_000_000_000n, true, 1n);
    const marketId = bscMorphoMarketId({oracle: env.oracle});
    env.market = parseBscMorphoConfig({oracle: env.oracle, oracleCodeHash: keccak256((await bscClient.getCode({address: env.oracle}))!), rateFeed: env.receiver,
      rateFeedCodeHash: keccak256((await bscClient.getCode({address: env.receiver}))!), marketId, fromBlock: (await bscClient.getBlockNumber()).toString()});
    await send(BSC_RPC!, bscClient, DEPLOYER, BSC_MORPHO.address, encodeFunctionData({abi: parseAbi(["function createMarket((address,address,address,address,uint256))"]),
      functionName: "createMarket", args: [[BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken, env.oracle, BSC_MORPHO.irm, BSC_MORPHO.lltv]]}));
    // A lender seeds 25,000 USDT; the owner receives 50 sUSDfr exactly as a bridge-in mints it.
    await setUsdt(LENDER, 25_000n * 10n ** 18n);
    await send(BSC_RPC!, bscClient, LENDER, BSC_MORPHO.loanToken, encodeFunctionData({abi: MARKET_TOKEN_ABI, functionName: "approve", args: [BSC_MORPHO.address, 25_000n * 10n ** 18n]}));
    await send(BSC_RPC!, bscClient, LENDER, BSC_MORPHO.address, encodeFunctionData(marketAction("supply", 25_000n * 10n ** 18n, LENDER, 0n, bscMarketTarget(env.market)) as never));
    await bridgeIn(OWNER, 50n * 10n ** 18n);
    // Refresh the market's lastUpdate past the five-minute projection floor, then follow the forks' clocks.
    await warp(400n);
    await send(BSC_RPC!, bscClient, LENDER, BSC_MORPHO.address, encodeFunctionData({abi: parseAbi(["function accrueInterest((address,address,address,address,uint256))"]),
      functionName: "accrueInterest", args: [[BSC_MORPHO.loanToken, BSC_MORPHO.collateralToken, env.oracle, BSC_MORPHO.irm, BSC_MORPHO.lltv]]}));
    await followHead();
  });
  afterAll(() => {vi.restoreAllMocks();});

  async function pushRate(price: bigint, ok: boolean, sequence: bigint) {
    const head = await ethClient.getBlock();
    const message = encodeAbiParameters([{type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}, {type: "uint256"}],
      [2n, price, ok ? 1n : 0n, head.timestamp, head.number, sequence]);
    const abi = parseAbi(["function lzReceive((uint32 srcEid, bytes32 sender, uint64 nonce) origin, bytes32 guid, bytes message, address executor, bytes extraData) payable"]);
    await send(BSC_RPC!, bscClient, ENDPOINT, env.receiver!, encodeFunctionData({abi, functionName: "lzReceive", args: [{srcEid: 30101, sender: SENDER_WORD, nonce: sequence}, keccak256(numberToHex(sequence)), message, DEPLOYER, "0x"]}));
  }
  async function bridgeIn(to: Address, amount: bigint) {
    const abi = parseAbi(["function lzReceive((uint32 srcEid, bytes32 sender, uint64 nonce) origin, bytes32 guid, bytes message, address executor, bytes extraData) payable"]);
    const message = encodePacked(["bytes32", "uint64"], [recipientWord(to), amount / 10n ** 12n]);
    await send(BSC_RPC!, bscClient, ENDPOINT, OFT, encodeFunctionData({abi, functionName: "lzReceive", args: [{srcEid: 30101, sender: recipientWord(ADAPTER), nonce: 1n}, keccak256("0xbeef"), message, DEPLOYER, "0x"]}));
  }
  async function setUsdt(holder: Address, amount: bigint) {
    for (let slot = 0n; slot < 8n; slot++) {
      const key = keccak256(encodeAbiParameters([{type: "address"}, {type: "uint256"}], [holder, slot]));
      await rpc(BSC_RPC!, "anvil_setStorageAt", [BSC_MORPHO.loanToken, key, pad(numberToHex(amount))]);
      if (await bscClient.readContract({address: BSC_MORPHO.loanToken, abi: MARKET_TOKEN_ABI, functionName: "balanceOf", args: [holder]}) === amount) return;
      await rpc(BSC_RPC!, "anvil_setStorageAt", [BSC_MORPHO.loanToken, key, pad("0x0")]);
    }
    throw new Error("USDT balance slot not found");
  }

  it("quotes a real redemption from both chains: 1:1 meets a 0.99 floor and the transaction is bound", async () => {
    const q = await prepareRedeemQuote(env.config!, {account: OWNER, amount: SHARES_BSC, floor: 990_000_000_000_000_000n, swapBps: 50n, bridgeBps: 50n},
      bridgeReader(ethClient as never), bridgeReader(bscClient as never));
    expect(q.parMeetsFloor).toBe(true);
    expect(q.parPrice).toBeGreaterThan(990_000_000_000_000_000n);
    expect(q.parPrice).toBeLessThan(REDEEM.priceScale);
    expect(q.nativeFee).toBeGreaterThan(0n);
    // W-D1: at the pinned BNB Chain block the enforced entry carries 400,000 + 3,000,000 gas and the draft's 0.001 ETH, so
    // the site adds no options; the queue's minimum, Stargate's credit and the settlement freeze are read live.
    expect(q.optionsMode).toBe("enforced");
    expect(q.send.extraOptions).toBe("0x");
    expect(q.composeValueWei).toBe(BigInt(draft.ethereum.composer.constructor.minReturnCredit));
    expect(q.minReturnCredit).toBe(q.composeValueWei);
    expect(q.estimatedClaim * 100n).toBeGreaterThanOrEqual(q.queueMinimum * 101n);
    expect(q.queueMinimum).toBeGreaterThan(0n);
    expect(q.parUsdt).toBeLessThanOrEqual(q.returnCredit);
    expect(q.settlement).toEqual({state: "open", reserveLossLocked: false, pastDueWei: null});
    console.log(`quote: claim ${q.estimatedClaim} USDfr-wei, 1:1 delivers ${q.parReceipt} (6 dp) on BSC, ${q.parPrice} per USDfr, BNB fee ${q.nativeFee}, ETH credit ${q.composeValueWei}`);
    // The OFT accepts exactly the website's send: simulated, then sent from the owner on the BNB Chain fork.
    const data = encodeFunctionData({abi: STARGATE_ABI, functionName: "send", args: [q.send, {nativeFee: q.nativeFee, lzTokenFee: 0n}, OWNER]});
    const sim = await bscClient.call({account: OWNER, to: OFT, data, value: q.nativeFee});
    expect(sim.data).toBeDefined();
    const receipt = await send(BSC_RPC!, bscClient, OWNER, OFT, data, q.nativeFee);
    const sent = receipt.logs.map(l => {try {return decodeEventLog({abi: OFT_SEND_ABI, eventName: "OFTSent", data: l.data, topics: l.topics});} catch {return null;}}).find(Boolean)!;
    expect(sent.args.amountSentLD).toBe(SHARES_BSC);
    env.guid = sent.args.guid;
    // The website then tracks it from the BNB Chain transaction hash.
    await rpc(BSC_RPC!, "anvil_mine", ["0x20"]);
    await followHead();
    const status = await readRedeemStatus(env.config!, {account: OWNER, sourceHash: receipt.transactionHash, cursor: {}}, redeemStatusReader(env.config!));
    expect(status.guid).toBe(env.guid);
    expect(displayPhase(status)).toBe("in-flight");
    // Ethereum: the adapter releases the shares and the endpoint runs the compose with the enforced gas and value.
    const composeMsg = encodePacked(["bytes32", "bytes"], [recipientWord(OWNER), q.send.composeMsg]);
    const message = encodePacked(["uint64", "uint32", "uint256", "bytes"], [1n, 30102, q.ethereumShares, composeMsg]);
    await send(ETH_RPC!, ethClient, ADAPTER, VAULT, encodeFunctionData({abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [env.composer!, q.ethereumShares]}));
    await send(ETH_RPC!, ethClient, ADAPTER, ENDPOINT, encodeFunctionData({abi: parseAbi(["function sendCompose(address,bytes32,uint16,bytes)"]), functionName: "sendCompose", args: [env.composer!, env.guid!, 0, message]}));
    await followHead();
    expect(displayPhase(await readRedeemStatus(env.config!, {guid: env.guid!, cursor: {}}, redeemStatusReader(env.config!)))).toBe("awaiting-compose");
    await send(ETH_RPC!, ethClient, STRANGER, ENDPOINT, encodeFunctionData({abi: parseAbi(["function lzCompose(address,address,bytes32,uint16,bytes,bytes) payable"]),
      functionName: "lzCompose", args: [ADAPTER, env.composer!, env.guid!, 0, message, "0x"]}), q.composeValueWei, REDEEM.composeGas + 200_000n);
    await followHead();
    const queued = await readRedeemStatus(env.config!, {account: OWNER, sourceHash: receipt.transactionHash, cursor: {}}, redeemStatusReader(env.config!));
    expect(displayPhase(queued)).toBe("queued");
    expect(queued.ethereum!.floor).toBe(990_000_000_000_000_000n);
    expect(queued.ethereum!.request.nativeCredit).toBe(q.composeValueWei);
  });

  it("settles through the existing queue, reads quoteParOnBsc by eth_call, and enforces the 24-hour owner window", async () => {
    const queueAbi = parseAbi(["function eligibleToSettleAt(uint256) view returns (uint256)", "function request(uint256) view returns (address,uint256,uint256,uint256,uint256)", "function closeEpoch(uint256)"]);
    const status0 = await readRedeemStatus(env.config!, {guid: env.guid!, cursor: {}}, redeemStatusReader(env.config!));
    const queueId = status0.ethereum!.request.queueId;
    const eligible = await ethClient.readContract({address: QUEUE, abi: queueAbi, functionName: "eligibleToSettleAt", args: [queueId]});
    const head = await ethClient.getBlock();
    if (eligible > head.timestamp) await warp(eligible - head.timestamp + 1n);
    const reserveAbi = parseAbi(["function checkpointAccrual(uint256) returns (uint256, bool)"]);
    for (let i = 0; i < 32; i++) {
      const [, remaining] = await ethClient.readContract({address: QUEUE, abi: queueAbi, functionName: "request", args: [queueId]});
      if (remaining === 0n) break;
      await send(ETH_RPC!, ethClient, STRANGER, RESERVES, encodeFunctionData({abi: reserveAbi, functionName: "checkpointAccrual", args: [32n]}));
      await send(ETH_RPC!, ethClient, OPS, QUEUE, encodeFunctionData({abi: queueAbi, functionName: "closeEpoch", args: [64n]}));
    }
    await followHead();
    const settled = await readRedeemStatus(env.config!, {guid: env.guid!, cursor: {}}, redeemStatusReader(env.config!));
    expect(displayPhase(settled)).toBe("settled-unnoted");
    const par = settled.ethereum!.par!;
    expect(par.bscReceipt).toBeGreaterThanOrEqual(par.minimumUsdt);
    console.log(`quoteParOnBsc: ${par.usdcAtPar} USDC, ${par.usdtOut} USDT, ${par.bscReceipt} on BSC, minimum ${par.minimumUsdt}`);
    // Anyone notes settlement with the website's calldata; a stranger's 1:1 completion is then reserved for 24 hours.
    await send(ETH_RPC!, ethClient, STRANGER, env.composer!, encodeFunctionData({abi: REDEEM_WRITE_ABI, functionName: "noteSettled", args: [env.guid!]}));
    await followHead();
    const noted = await readRedeemStatus(env.config!, {guid: env.guid!, cursor: {}}, redeemStatusReader(env.config!));
    expect(displayPhase(noted)).toBe("settled-reserved");
    const complete = encodeFunctionData({abi: REDEEM_WRITE_ABI, functionName: "complete", args: [env.guid!]});
    const data = await ethClient.call({account: STRANGER, to: env.composer!, data: complete}).then(() => "0x" as Hex, (e: unknown) => revertDataOf(e)!);
    expect(decodeErrorResult({abi: REDEEM_ERRORS_ABI, data}).errorName).toBe("ParCompletionReserved");
  });

  it("completes for the owner through the market entry with the website's gas floor, at par", async () => {
    const data = encodeFunctionData({abi: REDEEM_WRITE_ABI, functionName: "completeWithMarketFallback", args: [env.guid!]});
    await ethClient.call({account: OWNER, to: env.composer!, data, gas: REDEEM.marketEntryGas});
    const receipt = await send(ETH_RPC!, ethClient, OWNER, env.composer!, data, 0n, REDEEM.marketEntryGas);
    console.log(`completeWithMarketFallback gas used ${receipt.gasUsed}`);
    await followHead();
    const done = await readRedeemStatus(env.config!, {guid: env.guid!, cursor: {}}, redeemStatusReader(env.config!));
    expect(displayPhase(done)).toBe("completed-par");
    expect(done.ethereum!.request.usdtReceived).toBeGreaterThan(0n);
    expect(done.cursor.completionBlock).toBe(receipt.blockNumber);
    expect(composerAbi().length).toBeGreaterThan(0);
  });

  it("reads the BNB Chain market live, takes collateral and a loan with the website's calldata", async () => {
    // The redemption's queue wait moved both clocks weeks ahead: a fresh push, as the six-hourly pusher would send.
    await pushRate(1_040_000_000_000_000_000n, true, 2n);
    await followHead();
    const s = await readBscMorphoMarket(bscClient, env.market!, OWNER);
    expect(s.oracle.status).toBe("live");
    expect(s.price).toBe(1_040_000_000_000_000_000n * 10n ** 18n);
    expect(s.market.totalSupplyAssets).toBe(25_000n * 10n ** 18n);
    const target = bscMarketTarget(env.market!);
    await send(BSC_RPC!, bscClient, OWNER, OFT, encodeFunctionData({abi: MARKET_TOKEN_ABI, functionName: "approve", args: [BSC_MORPHO.address, 20n * 10n ** 18n]}));
    await send(BSC_RPC!, bscClient, OWNER, BSC_MORPHO.address, encodeFunctionData(marketAction("supplyCollateral", 20n * 10n ** 18n, OWNER, 0n, target) as never));
    await send(BSC_RPC!, bscClient, OWNER, BSC_MORPHO.address, encodeFunctionData(marketAction("borrow", 10n * 10n ** 18n, OWNER, 0n, target) as never));
    await followHead();
    const after = await readBscMorphoMarket(bscClient, env.market!, OWNER);
    expect(after.account!.position.collateral).toBe(20n * 10n ** 18n);
    expect(after.account!.values.borrowed).toBeGreaterThanOrEqual(10n * 10n ** 18n);
    expect(after.account!.usdc).toBe(10n * 10n ** 18n);
  });

  it("shows a guardian freeze and a stale price as the oracle reverts them, blocking borrowing but not repayment", async () => {
    const rx = artifact("SUSDfrRateReceiver").abi, target = bscMarketTarget(env.market!);
    const borrow = encodeFunctionData(marketAction("borrow", 10n ** 18n, OWNER, 0n, target) as never);
    const repay = encodeFunctionData(marketAction("repay", 10n ** 18n, OWNER, 0n, target) as never);
    await send(BSC_RPC!, bscClient, OWNER, BSC_MORPHO.loanToken, encodeFunctionData({abi: MARKET_TOKEN_ABI, functionName: "approve", args: [BSC_MORPHO.address, 10n ** 18n]}));
    await send(BSC_RPC!, bscClient, BSC_SAFE, env.receiver!, encodeFunctionData({abi: rx, functionName: "freeze"}));
    await followHead();
    expect((await readBscMorphoMarket(bscClient, env.market!, OWNER)).oracle.status).toBe("guardian-frozen");
    const data = await bscClient.call({account: OWNER, to: BSC_MORPHO.address, data: borrow}).then(() => "0x" as Hex, (e: unknown) => revertDataOf(e)!);
    expect(decodeErrorResult({abi: BSC_ORACLE_ABI, data}).errorName).toBe("MorphoOracle_GuardianFrozen");
    expect(bscMarketErrorMessage({data: {errorName: "MorphoOracle_GuardianFrozen"}})).toMatch(/Safe has frozen/);
    await bscClient.call({account: OWNER, to: BSC_MORPHO.address, data: repay});
    await send(BSC_RPC!, bscClient, BSC_SAFE, env.receiver!, encodeFunctionData({abi: rx, functionName: "unfreeze"}));
    await warp(129_601n + 60n);
    const stale = await readBscMorphoMarket(bscClient, env.market!, OWNER);
    expect(stale.oracle.status).toBe("stale");
    expect(stale.price).toBe(0n);
    const staleRefusal = await bscClient.call({account: OWNER, to: BSC_MORPHO.address, data: borrow}).then(() => "0x" as Hex, (e: unknown) => revertDataOf(e)!);
    expect(decodeErrorResult({abi: BSC_ORACLE_ABI, data: staleRefusal}).errorName).toBe("MorphoOracle_Stale");
    await bscClient.call({account: OWNER, to: BSC_MORPHO.address, data: repay});
  });
});
