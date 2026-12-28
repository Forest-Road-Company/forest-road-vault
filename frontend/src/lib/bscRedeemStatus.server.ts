/** Server-only lifecycle reads for one BNB Chain redemption, bounded per request and resumable by cursor. */
import {TransactionReceiptNotFoundError, decodeEventLog, decodeFunctionData, getAddress, parseAbi, toEventSelector, toHex, type Address, type Hex} from "viem";
import {BRIDGE, STARGATE_ABI, address, hash, recipientWord, uint, type BridgeBindings} from "./bscBridge";
import {bridgeClients, bridgeReader, ensureBridgeClientChainId} from "./bscBuy.server";
import type {BridgeReader} from "./bscBuyQuote";
import {deduplicateBridgeReader} from "./dedupBridgeReader.server";
import type {BscRedeemConfig} from "./bscFeatures.server";
import {BSC_USDT_POOL, OFT_SEND_ABI, REDEEM_COMPOSER_BINDINGS, REDEEM_EVENTS_ABI, REDEEM_QUEUE_ABI, REDEEM_QUOTE_ABI, REDEEM_VIEW_ABI, decodeRequest, isRedeemPayload} from "./bscRedeem";
import {readSettlementFreeze, type SettlementState} from "./bscRedeemFreeze";
import {parReturnState, redeemRevertName, verifyComposer} from "./bscRedeemQuote";
import {parseRedeemCursor, type RedeemCursor, type RedeemStatus} from "./bscRedeemStatus";

export const QUEUE_VIEW_ABI = parseAbi([
  "function request(uint256 requestId) view returns (address owner, uint256 sharesRemaining, uint256 assetsClaimable, uint256 epochRequested, uint256 requestedAt)",
  "function eligibleToSettleAt(uint256 requestId) view returns (uint256)",
]);
export const ENDPOINT_COMPOSE_ABI = parseAbi(["function composeQueue(address from, address to, bytes32 guid, uint16 index) view returns (bytes32)"]);
export const BSC_CONFIRMATIONS = 20n;
const BSC_LOG_WINDOW = 2_000n;
const BSC_LOG_WINDOWS_PER_READ = 4n;
const ETH_LOG_WINDOW = 9_000n;
const ETH_LOG_WAVE_SIZE = 6;
const ETH_LOG_WAVES_PER_READ = 4;

/** `lookup` (Corrovera BP-W1-06): a value the owner pasted, either a BNB Chain transaction hash or a redemption id; the
 *  server tells them apart. Exclusive with `sourceHash` and `guid`, and only with the owner's wallet. */
export type StatusInput = {account?: Address; sourceHash?: Hex; guid?: Hex; lookup?: Hex; cursor: RedeemCursor};
export type RawLog = {address: Address; data: Hex; topics: readonly Hex[]; transactionHash: Hex; blockNumber: bigint};
export interface RedeemStatusReader {
  eth: BridgeReader;
  bsc: BridgeReader;
  bscReceipt(tx: Hex): Promise<null | {status: "success" | "reverted"; from: Address; to: Address | null; blockNumber: bigint; blockHash: Hex; input?: Hex; logs: readonly RawLog[]}>;
  logs(chain: "ethereum" | "bsc", at: Address, topics: readonly (Hex | readonly Hex[] | null)[], from: bigint, to: bigint): Promise<readonly RawLog[]>;
}

export function parseStatusInput(value: unknown): StatusInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid status request.");
  const v = value as Record<string, unknown>;
  const out: StatusInput = {cursor: parseRedeemCursor(v.cursor)};
  if (v.account !== undefined) out.account = address(v.account, "account");
  if (v.sourceHash !== undefined) out.sourceHash = hash(v.sourceHash);
  if (v.guid !== undefined) out.guid = hash(v.guid);
  if (v.lookup !== undefined) out.lookup = hash(v.lookup);
  if (out.lookup && (out.sourceHash || out.guid)) throw new Error("A lookup is exclusive with a transaction hash and a redemption id.");
  if (out.lookup && !out.account) throw new Error("A wallet is required with a lookup.");
  if (!out.sourceHash && !out.guid && !out.lookup) throw new Error("A BNB Chain transaction hash or a redemption id is required.");
  if (out.sourceHash && !out.account) throw new Error("A wallet is required with a transaction hash.");
  return out;
}

type Receipt = Awaited<ReturnType<RedeemStatusReader["bscReceipt"]>>;
export async function readRedeemStatus(config: Pick<BscRedeemConfig, "bindings" | "redeem">, input: StatusInput, r: RedeemStatusReader): Promise<RedeemStatus> {
  const b = config.bindings, composer = config.redeem.composer;
  const status: RedeemStatus = {guid: input.guid ?? null, source: null, compose: null, ethereum: null, delivery: null, cursor: {...input.cursor}};
  // A lookup is a BNB Chain transaction when this wallet's receipt exists; otherwise it may be a redemption id.
  let sourceHash = input.sourceHash, prefetched: Receipt | undefined;
  if (input.lookup) {
    prefetched = await r.bscReceipt(input.lookup);
    if (prefetched) {sourceHash = input.lookup; status.resolved = "source";}
  }
  if (sourceHash) {
    const receipt = prefetched ?? await r.bscReceipt(sourceHash);
    if (!receipt) {status.source = {hash: sourceHash, status: "pending"}; return status;}
    if (receipt.from.toLowerCase() !== input.account!.toLowerCase() || receipt.to?.toLowerCase() !== b.oft.toLowerCase()) {
      throw new Error("This transaction is not this wallet's sUSDfr bridge send.");
    }
    if (receipt.status !== "success") {status.source = {hash: sourceHash, status: "reverted", block: receipt.blockNumber}; return status;}
    const sent = receipt.logs.map(l => {
      if (l.address.toLowerCase() !== b.oft.toLowerCase()) return null;
      try {return decodeEventLog({abi: OFT_SEND_ABI, eventName: "OFTSent", data: l.data, topics: l.topics as [Hex, ...Hex[]], strict: true}).args;} catch {return null;}
    }).filter(x => x !== null);
    if (sent.length !== 1 || sent[0]!.dstEid !== BRIDGE.ethereumEid || sent[0]!.fromAddress.toLowerCase() !== input.account!.toLowerCase() || sent[0]!.amountSentLD <= 0n) {
      throw new Error("This transaction did not send sUSDfr to Ethereum.");
    }
    // CRV-FC2-09: when raw tx input is available (always true on live redeemStatusReader), verify the OFT send
    // actually targeted this redemption composer with a valid redeem composeMsg payload (not a plain transfer).
    if (receipt.input !== undefined) {
      let decodedSend: ReturnType<typeof decodeFunctionData<typeof OFT_SEND_ABI>>;
      try {
        decodedSend = decodeFunctionData({abi: OFT_SEND_ABI, data: receipt.input});
      } catch {
        throw new Error("This transaction is not a valid sUSDfr redemption send.");
      }
      if (decodedSend.functionName !== "send") {
        throw new Error("This transaction is not a valid sUSDfr redemption send.");
      }
      const sendParam = decodedSend.args[0];
      if (
        sendParam.dstEid !== BRIDGE.ethereumEid ||
        sendParam.to.toLowerCase() !== recipientWord(composer).toLowerCase() ||
        !isRedeemPayload(sendParam.composeMsg)
      ) {
        throw new Error("This transaction did not carry a valid redemption compose payload for this composer.");
      }
    }
    const guid = hash(sent[0]!.guid);
    if (input.guid && input.guid !== guid) throw new Error("The transaction and the redemption id do not match.");
    status.guid = guid;
    const head = await r.bsc.block();
    const bscNow = BigInt(Date.now());
    if (head.timestamp * 1000n < bscNow - 90_000n || head.timestamp * 1000n > bscNow + 15_000n) {
      throw new Error("Stale BNB Chain head.");
    }
    const confirmations = head.number >= receipt.blockNumber ? head.number - receipt.blockNumber : 0n;
    status.source = {hash: sourceHash, status: confirmations >= BSC_CONFIRMATIONS ? "sent" : "confirming", block: receipt.blockNumber, confirmations, amount: sent[0]!.amountSentLD};
    if (status.source.status === "confirming") return status;
    if (status.cursor.bscFrom === undefined) status.cursor.bscFrom = receipt.blockNumber;
  }
  const guid = status.guid ?? input.lookup!;
  const e = await r.eth.block();
  const now = BigInt(Date.now());
  if (e.timestamp * 1000n < now - 90_000n || e.timestamp * 1000n > now + 15_000n) throw new Error("Stale Ethereum head.");
  await verifyComposer(r.eth, composer, config.redeem.composerCodeHash, b, e.number);
  const read = <T>(name: string, args: readonly unknown[] = []) => r.eth.read<T>(composer, REDEEM_VIEW_ABI, name, args, e.number);
  const raw = await read<readonly [Address, number, number, number, boolean, bigint, bigint, bigint, Hex, bigint, bigint]>("requests", [guid]);
  const request = decodeRequest(raw);
  if (request.state === "None") {
    const queued = await r.eth.read<Hex>(REDEEM_COMPOSER_BINDINGS.endpoint, ENDPOINT_COMPOSE_ABI, "composeQueue", [b.adapter, composer, guid, 0], e.number);
    if (input.lookup && !sourceHash) {
      // Neither this wallet's BNB Chain transaction nor a redemption known on Ethereum: nothing is saved or polled.
      if (BigInt(queued) === 0n) {status.resolved = "not-found"; return status;}
      status.resolved = "guid"; status.guid = guid;
    }
    status.compose = BigInt(queued) === 0n ? "in-flight" : BigInt(queued) === 1n ? "composed" : "awaiting-compose";
    return status;
  }
  if (input.lookup && !sourceHash) {status.resolved = "guid"; status.guid = guid;}
  status.compose = "composed";
  if (input.account && request.owner.toLowerCase() !== input.account.toLowerCase()) throw new Error("This redemption belongs to another wallet.");
  const B = REDEEM_COMPOSER_BINDINGS;
  // lastUnpausedAt (BA-E1-02) is read like every other field: a failed read fails the whole status, never reads as zero.
  const [floor, soldAtMarket, settledSeenAt, lastUnpausedAt, composerPaused, ownerAllowed, composerAllowed] = await Promise.all([
    read<bigint>("minUsdtPerUsdfr", [guid]), read<boolean>("soldAtMarket", [guid]), read<bigint>("settledSeenAt", [guid]), read<bigint>("lastUnpausedAt"),
    read<boolean>("paused"),
    r.eth.read<boolean>(B.compliance, parseAbi(["function isAllowed(address) view returns (bool)"]), "isAllowed", [request.owner], e.number),
    r.eth.read<boolean>(B.compliance, parseAbi(["function isAllowed(address) view returns (bool)"]), "isAllowed", [composer], e.number),
  ]);
  // Corrovera BA-E1-04 (with BF-SW-02) and AE-W-04: for a held request, the queue's settlement freeze and its pause. A
  // failed freeze read is "unread", which withholds the retry but keeps the rest of the status, so the owner's recovery
  // stays offered; a failed pause read is simply not shown.
  let settlement: SettlementState | null = null, queuePaused: boolean | null = null;
  if (request.state === "Held") {
    const [freeze, paused] = await Promise.allSettled([readSettlementFreeze(r.eth, e.number), r.eth.read<boolean>(B.queue, REDEEM_QUEUE_ABI, "paused", [], e.number)]);
    settlement = freeze.status === "fulfilled" ? freeze.value : {state: "unread"};
    queuePaused = paused.status === "fulfilled" && typeof paused.value === "boolean" ? paused.value : null;
  }
  let queue: NonNullable<RedeemStatus["ethereum"]>["queue"] = null;
  let par: NonNullable<RedeemStatus["ethereum"]>["par"] = null, parError: string | null = null;
  let returnFee: bigint | null = null, returnCredit: bigint | null = null, parUsdt: bigint | null = null;
  if (request.state === "Queued") {
    const [q, eligibleAt] = await Promise.all([
      r.eth.read<readonly [Address, bigint, bigint, bigint, bigint]>(B.queue, QUEUE_VIEW_ABI, "request", [request.queueId], e.number),
      r.eth.read<bigint>(B.queue, QUEUE_VIEW_ABI, "eligibleToSettleAt", [request.queueId], e.number),
    ]);
    if (q[0].toLowerCase() !== composer.toLowerCase()) throw new Error("The queue record does not belong to the redemption contract.");
    queue = {remaining: q[1], claimable: q[2], requestedAt: q[4], eligibleAt};
    if (q[1] === 0n && q[2] > 0n) {
      // quoteParOnBsc is not `view`: it is only ever executed here, inside eth_call, never sent.
      try {
        const [usdcAtPar, usdtOut, bscReceipt, minimumUsdt] = await r.eth.read<readonly [bigint, bigint, bigint, bigint]>(composer, REDEEM_QUOTE_ABI, "quoteParOnBsc", [guid], e.number);
        par = {usdcAtPar, usdtOut, bscReceipt, minimumUsdt};
      } catch (error) {parError = redeemRevertName(error) ?? "QuoteUnavailable";}
      // The current Stargate fee, to compare with the request's ETH credit, and Stargate's USDT credit toward BNB Chain,
      // to name it when it is what holds completion back (Corrovera BA-E1-01).
      ({returnFee, returnCredit, parUsdt} = await parReturnState(r.eth, request.owner, q[2], e.number));
    }
  }
  status.ethereum = {block: e.number, timestamp: e.timestamp, request, floor, soldAtMarket, settledSeenAt, lastUnpausedAt, queue, par, parError, returnFee,
    returnCredit, parUsdt, settlement, queuePaused, composerPaused, ownerAllowed, composerAllowed};
  if (request.state === "Completed") await findDelivery(config, guid, request.returnGuid, request.owner, e.number, status, r);
  return status;
}

/** Ethereum completion block, then the BNB Chain block of that time, then Stargate's `OFTReceived` for the return. */
async function findDelivery(config: Pick<BscRedeemConfig, "bindings" | "redeem">, guid: Hex, returnGuid: Hex, owner: Address, ethHead: bigint, status: RedeemStatus, r: RedeemStatusReader) {
  const c = status.cursor;
  const ethStart = config.redeem.ethereumStartBlock;
  const bscStart = BigInt(config.bindings.bscStartBlock);
  const ETH_FINALITY_LAG = 2n;
  const BSC_FINALITY_LAG = 15n;
  const safeEthHead = ethHead > ETH_FINALITY_LAG ? ethHead - ETH_FINALITY_LAG : 0n;
  if (c.ethFrom !== undefined && c.ethFrom < ethStart) c.ethFrom = ethStart;
  // CRV-FC5-11: Clamp client-supplied `completionBlock` against `safeEthHead` (not unfinalized `ethHead`).
  if (c.completionBlock !== undefined && (c.completionBlock < ethStart || c.completionBlock > safeEthHead)) c.completionBlock = undefined;
  if (c.bscFrom !== undefined && c.bscFrom < bscStart) c.bscFrom = bscStart;
  if (c.completionBlock === undefined && c.bscFrom === undefined) {
    const completionTopics = [toEventSelector(REDEEM_EVENTS_ABI[4]), toEventSelector(REDEEM_EVENTS_ABI[5])] as const;
    const completionTopicSet = new Set(completionTopics.map(t => t.toLowerCase()));
    const topics = [completionTopics, guid] as const;
    let from = c.ethFrom ?? ethStart;
    for (let wave = 0; wave < ETH_LOG_WAVES_PER_READ && from <= ethHead; wave++) {
      const ranges: Array<{from: bigint; to: bigint}> = [];
      for (let i = 0; i < ETH_LOG_WAVE_SIZE && from <= ethHead; i++) {
        const to = from + ETH_LOG_WINDOW - 1n < ethHead ? from + ETH_LOG_WINDOW - 1n : ethHead;
        ranges.push({from, to});
        from = to + 1n;
      }
      const waveLogs = await Promise.all(
        ranges.map((range) => r.logs("ethereum", config.redeem.composer, topics, range.from, range.to)),
      );
      let foundFinalized = false;
      for (let i = 0; i < ranges.length; i++) {
        const logs = waveLogs[i]!;
        const matching = logs.filter(
          l =>
            l.topics[0] !== undefined &&
            completionTopicSet.has(l.topics[0].toLowerCase()) &&
            l.topics[1]?.toLowerCase() === guid.toLowerCase(),
        );
        const finalizedHit = matching
          .filter(l => l.blockNumber <= safeEthHead)
          .sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))[0];
        if (finalizedHit) {
          c.completionBlock = finalizedHit.blockNumber;
          foundFinalized = true;
          break;
        }
        if (matching.length > 0) {
          // CRV-FC4-08: Wait for ETH_FINALITY_LAG (`safeEthHead`) before committing `completionBlock`
          // so a shallow Ethereum reorg cannot permanently skew `bscFrom` past canonical BSC delivery.
          const earliestUnfinalized = matching.reduce(
            (min, l) => (l.blockNumber < min ? l.blockNumber : min),
            matching[0].blockNumber,
          );
          const safeResume = safeEthHead + 1n;
          const clamped = earliestUnfinalized < safeResume ? earliestUnfinalized : safeResume;
          c.ethFrom = c.ethFrom !== undefined && c.ethFrom > clamped ? c.ethFrom : clamped;
          return;
        }
      }
      if (foundFinalized) break;
    }
    if (c.completionBlock === undefined) {
      const nextEthFrom = from <= safeEthHead + 1n ? from : safeEthHead + 1n;
      c.ethFrom = c.ethFrom !== undefined && c.ethFrom > nextEthFrom ? c.ethFrom : nextEthFrom;
      return;
    }
  }
  if (c.bscFrom === undefined) {
    const at = (await r.eth.block(c.completionBlock!)).timestamp;
    c.bscFrom = await bscBlockAtOrBefore(r.bsc, at > 600n ? at - 600n : 0n, bscStart);
  }
  const bscHeadBlock = await r.bsc.block();
  const bscNow = BigInt(Date.now());
  if (bscHeadBlock.timestamp * 1000n < bscNow - 90_000n || bscHeadBlock.timestamp * 1000n > bscNow + 15_000n) {
    throw new Error("Stale BNB Chain head.");
  }
  const head = bscHeadBlock.number;
  const safeBscHead = head > BSC_FINALITY_LAG ? head - BSC_FINALITY_LAG : 0n;
  const topic0 = toEventSelector(STARGATE_ABI.find(x => x.type === "event" && x.name === "OFTReceived")!);
  let cursor = c.bscFrom!;
  for (let i = 0n; i < BSC_LOG_WINDOWS_PER_READ && cursor <= head; i++) {
    const from: bigint = cursor;
    const to: bigint = from + BSC_LOG_WINDOW - 1n < head ? from + BSC_LOG_WINDOW - 1n : head;
    const logs = await r.logs("bsc", BSC_USDT_POOL, [topic0, returnGuid], from, to);
    // CRV-FC3-07 / CRV-FC4-08 / CRV-FC5-11: Decode & validate `OFTReceived` fields (`srcEid === 30101`,
    // `toAddress === owner`, `amountReceivedLD > 0n`) inside try/catch, ignoring malformed logs, and
    // prefer finalized hits (`blockNumber <= safeBscHead`) over unfinalized hits in the same window.
    const matching: Array<{log: RawLog; amountReceivedLD: bigint}> = [];
    for (const l of logs) {
      if (l.topics[0]?.toLowerCase() !== topic0.toLowerCase() || l.topics[1]?.toLowerCase() !== returnGuid.toLowerCase()) {
        continue;
      }
      try {
        const decoded = decodeEventLog({
          abi: STARGATE_ABI,
          eventName: "OFTReceived",
          data: l.data,
          topics: l.topics as [Hex, ...Hex[]],
          strict: true,
        }).args;
        if (
          decoded.srcEid === BRIDGE.ethereumEid &&
          decoded.toAddress.toLowerCase() === owner.toLowerCase() &&
          decoded.amountReceivedLD > 0n
        ) {
          matching.push({log: l, amountReceivedLD: decoded.amountReceivedLD});
        }
      } catch {
        // Ignore malformed/non-matching logs rather than failing the whole poll.
      }
    }
    const finalizedHit = matching
      .filter(m => m.log.blockNumber <= safeBscHead)
      .sort((a, b) => (a.log.blockNumber < b.log.blockNumber ? -1 : a.log.blockNumber > b.log.blockNumber ? 1 : 0))[0];
    const hit = finalizedHit ?? matching[0];
    if (hit) {
      if (hit.log.blockNumber > safeBscHead) {
        const safeResume = safeBscHead + 1n;
        const clamped = hit.log.blockNumber < safeResume ? hit.log.blockNumber : safeResume;
        c.bscFrom = c.bscFrom !== undefined && c.bscFrom > clamped ? c.bscFrom : clamped;
        return;
      }
      status.delivery = {hash: hit.log.transactionHash, amount: hit.amountReceivedLD, block: hit.log.blockNumber};
      return;
    }
    cursor = to + 1n;
  }
  const nextBscFrom = cursor <= safeBscHead + 1n ? cursor : safeBscHead + 1n;
  c.bscFrom = c.bscFrom! > nextBscFrom ? c.bscFrom! : nextBscFrom;
}

/** Adaptive interpolation-seeded binary search for the last BNB Chain block at or before `timestamp`. */
export async function bscBlockAtOrBefore(bsc: BridgeReader, timestamp: bigint, minBlock = 1n): Promise<bigint> {
  const head = await bsc.block();
  if (head.timestamp <= timestamp) return head.number;
  let low = minBlock > 1n ? minBlock : 1n;
  if (low >= head.number) return head.number;
  let high = head.number;
  let highTs = head.timestamp;
  const lowHead = await bsc.block(low);
  if (lowHead.timestamp > timestamp) return low;
  let lowTs = lowHead.timestamp;
  let useInterp = true;
  for (let i = 0; i < 36 && high - low > 1n; i++) {
    const prevSpan = high - low;
    let probe: bigint;
    if (useInterp && highTs > lowTs) {
      const interp = low + ((timestamp - lowTs) * (high - low)) / (highTs - lowTs);
      probe = interp <= low ? low + 1n : interp >= high ? high - 1n : interp;
    } else {
      probe = (low + high) / 2n;
    }
    const mid = await bsc.block(probe);
    if (mid.timestamp <= timestamp) {
      low = probe;
      lowTs = mid.timestamp;
    } else {
      high = probe;
      highTs = mid.timestamp;
    }
    if (useInterp && (high - low) * 2n > prevSpan) {
      useInterp = false;
    }
  }
  return low;
}

export function redeemStatusReader(config: Pick<BscRedeemConfig, "bindings" | "ethereumRpc" | "bscRpc">, signal?: AbortSignal): RedeemStatusReader {
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000);
  const clients = bridgeClients(config as BscRedeemConfig, effectiveSignal);
  const pick = (chain: "ethereum" | "bsc") => chain === "ethereum" ? clients.ethereum : clients.bsc;
  return {
    eth: deduplicateBridgeReader(bridgeReader(clients.ethereum)),
    bsc: deduplicateBridgeReader(bridgeReader(clients.bsc)),
    async bscReceipt(tx) {
      try {
        await ensureBridgeClientChainId(clients.bsc, BRIDGE.bscChain, "Wrong BNB Chain network.");
        const receipt = await clients.bsc.getTransactionReceipt({hash: tx});
        if (receipt.transactionHash.toLowerCase() !== tx.toLowerCase()) throw new Error("Inconsistent receipt.");
        const [block, rawTx] = await Promise.all([
          clients.bsc.getBlock({blockNumber: receipt.blockNumber}),
          clients.bsc.getTransaction({hash: tx}),
        ]);
        if (
          block.number !== receipt.blockNumber ||
          !block.hash ||
          block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()
        ) {
          throw new Error("Receipt block hash is not canonical.");
        }
        if (
          rawTx.hash.toLowerCase() !== tx.toLowerCase() ||
          rawTx.from.toLowerCase() !== receipt.from.toLowerCase() ||
          (rawTx.to ?? null)?.toLowerCase() !== (receipt.to ?? null)?.toLowerCase()
        ) {
          throw new Error("Transaction does not match its receipt.");
        }
        return {status: receipt.status, from: getAddress(receipt.from), to: receipt.to ? getAddress(receipt.to) : null, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, input: rawTx.input,
          logs: receipt.logs.map(l => {
            if (l.removed) throw new Error("Reorged receipt log.");
            if (l.transactionHash.toLowerCase() !== tx.toLowerCase() || l.blockNumber !== receipt.blockNumber) {
              throw new Error("Receipt log does not match its transaction.");
            }
            return {address: getAddress(l.address), data: l.data, topics: l.topics as Hex[], transactionHash: l.transactionHash, blockNumber: l.blockNumber};
          })};
      } catch (error) {if (error instanceof TransactionReceiptNotFoundError) return null; throw error;}
    },
    async logs(chain, at, topics, from, to) {
      const maxRange = chain === "ethereum" ? ETH_LOG_WINDOW : BSC_LOG_WINDOW;
      if (to < from || to - from >= maxRange) throw new Error("Invalid log range.");
      const client = pick(chain);
      await ensureBridgeClientChainId(
        client,
        chain === "ethereum" ? BRIDGE.ethereumChain : BRIDGE.bscChain,
        "Wrong log network.",
      );
      const rows = await client.request({method: "eth_getLogs", params: [{address: at, fromBlock: toHex(from), toBlock: toHex(to), topics: topics as Hex[]}]});
      return rows.map(l => {
        if (l.removed) throw new Error("Reorged log.");
        if (!l.blockNumber || !l.transactionHash || l.address.toLowerCase() !== at.toLowerCase()) throw new Error("Malformed log.");
        const n = BigInt(l.blockNumber);
        if (n < from || n > to) throw new Error("Log outside the requested range.");
        return {address: getAddress(l.address), data: l.data, topics: l.topics.map(t => hash(t)), transactionHash: hash(l.transactionHash), blockNumber: n};
      });
    },
  };
}
export {uint};
export type {BridgeBindings, SettlementState};
