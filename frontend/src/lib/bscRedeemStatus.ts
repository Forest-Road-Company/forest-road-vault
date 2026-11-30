/** The BNB Chain redemption status wire format, parsed from untrusted HTTP data before anything is shown or signed. */
import {getAddress, isAddress, type Address, type Hex} from "viem";
import {hash, uint} from "./bscBridge";
import {REDEEM_STATES, decodeRequest, openToAnyoneAt, redeemPhase, type RedeemPhase, type RedeemRequest} from "./bscRedeem";
import {parseSettlement, type SettlementState} from "./bscRedeemFreeze";

export type RedeemCursor = {ethFrom?: bigint; completionBlock?: bigint; bscFrom?: bigint};
export type RedeemStatus = {
  /** Only for a lookup (BP-W1-06): what the pasted value turned out to be. "not-found" saves nothing. */
  resolved?: "source" | "guid" | "not-found";
  guid: Hex | null;
  source: null | {hash: Hex; status: "pending" | "confirming" | "reverted" | "sent"; block?: bigint; confirmations?: bigint; amount?: bigint};
  /** 0: not delivered to Ethereum yet; 1: composed; anything else: delivered but the compose step has not run. */
  compose: "in-flight" | "awaiting-compose" | "composed" | null;
  ethereum: null | {
    block: bigint; timestamp: bigint; request: RedeemRequest; floor: bigint; soldAtMarket: boolean; settledSeenAt: bigint;
    /** The composer's `lastUnpausedAt()` at `block` (BA-E1-02): the window counts from the later of it and the note. */
    lastUnpausedAt: bigint;
    queue: null | {remaining: bigint; claimable: bigint; requestedAt: bigint; eligibleAt: bigint};
    par: null | {usdcAtPar: bigint; usdtOut: bigint; bscReceipt: bigint; minimumUsdt: bigint};
    parError: string | null; returnFee: bigint | null;
    /** Stargate's current USDT credit toward BNB Chain and the 1:1 USDT amount (6 decimals), when they could be read
     *  (Corrovera BA-E1-01). */
    returnCredit: bigint | null; parUsdt: bigint | null;
    /** For a held request only: the queue settlement freeze (BA-E1-04), "unread" when it could not be read, and the
     *  queue's own pause. Null otherwise. */
    settlement: SettlementState | null; queuePaused: boolean | null;
    composerPaused: boolean; ownerAllowed: boolean; composerAllowed: boolean;
  };
  delivery: null | {hash: Hex; amount: bigint; block: bigint};
  cursor: RedeemCursor;
};

const big = (v: unknown, name: string) => uint(v, name);
/** A field that is present and either null or an unsigned integer; absent is refused (strict). */
const nullable = (v: unknown, name: string) => {if (v === undefined) throw new Error(`Invalid ${name}.`); return v === null ? null : uint(v, name);};
const optHash = (v: unknown) => v === null || v === undefined ? null : hash(v);
function obj(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`Invalid ${name}.`);
  return v as Record<string, unknown>;
}
function bool(v: unknown, name: string): boolean {if (typeof v !== "boolean") throw new Error(`Invalid ${name}.`); return v;}

export function parseRedeemCursor(v: unknown): RedeemCursor {
  if (v === undefined || v === null) return {};
  const c = obj(v, "cursor"), out: RedeemCursor = {};
  for (const k of ["ethFrom", "completionBlock", "bscFrom"] as const) if (c[k] !== undefined) out[k] = uint(c[k], k, 64);
  return out;
}

export function parseRedeemStatus(value: unknown): RedeemStatus {
  const v = obj(value, "redemption status");
  const source = v.source === null || v.source === undefined ? null : (() => {
    const s = obj(v.source, "source");
    if (!["pending", "confirming", "reverted", "sent"].includes(String(s.status))) throw new Error("Invalid source status.");
    return {hash: hash(s.hash), status: s.status as "pending" | "confirming" | "reverted" | "sent",
      ...(s.block !== undefined ? {block: uint(s.block, "block", 64)} : {}), ...(s.confirmations !== undefined ? {confirmations: uint(s.confirmations, "confirmations", 64)} : {}),
      ...(s.amount !== undefined ? {amount: big(s.amount, "amount")} : {})};
  })();
  if (v.compose !== null && v.compose !== undefined && !["in-flight", "awaiting-compose", "composed"].includes(String(v.compose))) throw new Error("Invalid compose state.");
  let ethereum: RedeemStatus["ethereum"] = null;
  if (v.ethereum !== null && v.ethereum !== undefined) {
    const e = obj(v.ethereum, "Ethereum status"), r = obj(e.request, "request");
    if (typeof r.owner !== "string" || !isAddress(r.owner) || !REDEEM_STATES.includes(r.state as never) || typeof r.validTerms !== "boolean") throw new Error("Invalid request.");
    const request = decodeRequest([getAddress(r.owner), REDEEM_STATES.indexOf(r.state as never), Number(r.swapSlippageBps), Number(r.bridgeFeeBps), r.validTerms,
      big(r.shares, "shares"), big(r.queueId, "queue id"), big(r.nativeCredit, "native credit"), (r.returnGuid === `0x${"0".repeat(64)}` ? r.returnGuid : hash(r.returnGuid)) as Hex,
      big(r.usdtSent, "USDT sent"), big(r.usdtReceived, "USDT received")]);
    if (![request.swapSlippageBps, request.bridgeFeeBps].every(x => Number.isInteger(x) && x >= 0 && x <= 65_535)) throw new Error("Invalid request bounds.");
    const q = e.queue === null || e.queue === undefined ? null : obj(e.queue, "queue");
    const p = e.par === null || e.par === undefined ? null : obj(e.par, "par quote");
    ethereum = {block: uint(e.block, "block", 64), timestamp: uint(e.timestamp, "timestamp", 64), request, floor: big(e.floor, "floor"),
      soldAtMarket: bool(e.soldAtMarket, "market flag"), settledSeenAt: big(e.settledSeenAt, "settlement time"),
      lastUnpausedAt: big(e.lastUnpausedAt, "last unpause time"),
      queue: q ? {remaining: big(q.remaining, "remaining"), claimable: big(q.claimable, "claimable"), requestedAt: big(q.requestedAt, "requested at"), eligibleAt: big(q.eligibleAt, "eligible at")} : null,
      par: p ? {usdcAtPar: big(p.usdcAtPar, "USDC at par"), usdtOut: big(p.usdtOut, "USDT out"), bscReceipt: big(p.bscReceipt, "BSC receipt"), minimumUsdt: big(p.minimumUsdt, "minimum")} : null,
      parError: typeof e.parError === "string" ? e.parError.slice(0, 80) : null, returnFee: e.returnFee === null || e.returnFee === undefined ? null : big(e.returnFee, "return fee"),
      returnCredit: nullable(e.returnCredit, "return credit"), parUsdt: nullable(e.parUsdt, "1:1 USDT"),
      settlement: e.settlement === null ? null : parseSettlement(e.settlement, true), queuePaused: e.queuePaused === null ? null : bool(e.queuePaused, "queue pause"),
      composerPaused: bool(e.composerPaused, "pause"), ownerAllowed: bool(e.ownerAllowed, "owner KYC"), composerAllowed: bool(e.composerAllowed, "composer KYC")};
    // The freeze and the queue pause are read for a held request only, and always then.
    if ((request.state === "Held") !== (ethereum.settlement !== null)) throw new Error("Invalid settlement state.");
  }
  const d = v.delivery === null || v.delivery === undefined ? null : obj(v.delivery, "delivery");
  if (v.resolved !== undefined && !["source", "guid", "not-found"].includes(String(v.resolved))) throw new Error("Invalid lookup result.");
  return {...(v.resolved !== undefined ? {resolved: v.resolved as RedeemStatus["resolved"]} : {}), guid: optHash(v.guid) as Hex | null, source, compose: (v.compose ?? null) as RedeemStatus["compose"], ethereum,
    delivery: d ? {hash: hash(d.hash), amount: big(d.amount, "delivered amount"), block: uint(d.block, "delivery block", 64)} : null,
    cursor: parseRedeemCursor(v.cursor)};
}

/** The single phase the page shows, including the stages before Ethereum knows the request. */
export type DisplayPhase = RedeemPhase | "source-pending" | "source-confirming" | "source-reverted" | "awaiting-compose";
export function displayPhase(s: RedeemStatus): DisplayPhase {
  if (s.source?.status === "pending") return "source-pending";
  if (s.source?.status === "confirming") return "source-confirming";
  if (s.source?.status === "reverted") return "source-reverted";
  if (!s.ethereum) return s.compose === "awaiting-compose" ? "awaiting-compose" : "in-flight";
  return redeemPhase({request: s.ethereum.request, floor: s.ethereum.floor, soldAtMarket: s.ethereum.soldAtMarket, settledSeenAt: s.ethereum.settledSeenAt,
    lastUnpausedAt: s.ethereum.lastUnpausedAt, queue: s.ethereum.queue, delivered: !!s.delivery}, s.ethereum.timestamp);
}
export const SOURCE_COPY: Record<"source-pending" | "source-confirming" | "source-reverted" | "awaiting-compose", string> = {
  "source-pending": "Waiting for your BNB Chain transaction to be included.",
  "source-confirming": "Sent on BNB Chain. Waiting for 20 BNB Chain confirmations before LayerZero verifies it.",
  "source-reverted": "Your BNB Chain transaction reverted. No sUSDfr left your wallet.",
  "awaiting-compose": "Delivered to Ethereum. Waiting for the step that hands it to the redemption contract. That step must carry the contract's minimum ETH credit for the USDT return and enough gas; if it stalls, anyone can run it again with them. Contact Forest Road if it does not complete.",
};
export {openToAnyoneAt};
export type {Address};
