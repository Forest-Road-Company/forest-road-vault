/**
 * One BNB Chain write: wallet identity and network checks, an eth_call simulation through the server's read proxy,
 * a final guard, exactly one `eth_sendTransaction`, then a receipt read on the same proxy. The Ethereum write flow
 * (`useWriteFlow`) is pinned to Ethereum, so BNB Chain writes use the connected wallet's own provider, as the
 * existing BNB Chain buy flow does.
 */
import {TransactionReceiptNotFoundError, toHex, type Address, type Hex, type PublicClient} from "viem";
import {hash} from "./bscBridge";
import {parseRpcQuantity, probeRpcAlignment, type RpcRequest} from "./rpcAlignment";

export type BscCall = {to: Address; data: Hex; value: bigint};
export type BscProvider = {request: RpcRequest};
export const BSC_CHAIN_ID = 56;
/**
 * The BNB Chain tip gap the alignment check accepts (Corrovera BP-W2-02): 267 blocks, 120 seconds at Corrovera's
 * measured 0.4502 seconds a block (PIN_BSC 134,446,992), against Ethereum's 20 blocks (240 seconds). Counted in blocks
 * rather than head timestamps because that leaves the live Ethereum path's code untouched (AE-W-22). Not derived from
 * viem's `bsc` chain definition, which says 750 ms blocks. A BNB Chain block-time change must revisit it.
 *
 * For a WalletConnect session the probe's wallet side reaches this site's own `/api/bsc/rpc` (the session's read RPC),
 * so the check then compares the site's provider with itself and proves nothing about the wallet's node; the wallet
 * signs and broadcasts on its own node either way (AE-W-13).
 */
export const BSC_MAX_DRIFT_BLOCKS = 267n;

/** A wallet's `eth_chainId` answer as a number (AE-W-14): the shared parser's rule (a safe non-negative number, a hex
 *  string, or a bare decimal string, as some WalletConnect wallets answer), plus an upper-case `0X` prefix, which this
 *  check accepted before. Null for anything else; every caller refuses on null or another chain. */
export function walletChainId(value: unknown): bigint | null {
  return parseRpcQuantity(typeof value === "string" && /^0X[0-9a-fA-F]+$/.test(value) ? `0x${value.slice(2)}` : value);
}

/** The wallet is on BNB Chain, reports this account, and is a standard wallet (no code, no delegation). */
export async function assertBscWallet(provider: BscProvider, account: Address, read: Pick<PublicClient, "request">) {
  const [chain, accounts] = await Promise.all([provider.request({method: "eth_chainId"}), provider.request({method: "eth_accounts"})]);
  if (walletChainId(chain) !== BigInt(BSC_CHAIN_ID)) throw new Error("Switch this wallet to BNB Chain first.");
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== account.toLowerCase()) throw new Error("The connected wallet account changed.");
  const code = await read.request({method: "eth_getCode", params: [account, "latest"]} as never);
  if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) throw new Error("The BNB Chain wallet type could not be verified. No wallet request was opened.");
  if (code !== "0x") throw new Error("This BNB Chain flow supports standard wallets only. Smart-contract and delegated wallets need a separate transaction adapter; no wallet request was opened.");
}

export async function assertBscAligned(provider: BscProvider, read: Pick<PublicClient, "request">) {
  const result = await probeRpcAlignment(read.request as RpcRequest, provider.request.bind(provider), {expectedChainId: BSC_CHAIN_ID, requireExactTip: false, maxDriftBlocks: BSC_MAX_DRIFT_BLOCKS});
  if (!result.aligned) throw new Error(`BNB Chain RPC check failed. ${result.message}`);
}

/** eth_call from the account; a revert throws with its data intact so callers can decode it. */
export async function simulateBscCall(read: Pick<PublicClient, "request">, account: Address, call: BscCall): Promise<Hex> {
  // CRV-FC5-01: Call raw `eth_call` via `read.request` (matching `baseWallet.ts:simulateBaseCall`) instead of
  // high-level `read.call()`, because viem's `PublicClient.call()` maps canonical void return `"0x"` to
  // `{ data: undefined }`, which would break void-returning BNB Chain writes (`supplyCollateral`, `withdrawCollateral`, `approve`).
  const raw = await read.request({
    method: "eth_call",
    params: [{from: account, to: call.to, data: call.data, value: toHex(call.value)}, "latest"],
  } as never);
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) {
    throw new Error("BNB Chain simulation returned a malformed response. No wallet request was opened.");
  }
  return raw as Hex;
}

/** Exactly one wallet method; an ambiguous broadcast stays unknown rather than being retried. */
export async function sendBscCall(provider: BscProvider, account: Address, call: BscCall, read: Pick<PublicClient, "request">, beforeHandoff: () => void): Promise<Hex> {
  await assertBscWallet(provider, account, read);
  beforeHandoff();
  return hash(await provider.request({method: "eth_sendTransaction", params: [{chainId: toHex(BSC_CHAIN_ID), from: account, to: call.to, data: call.data, value: toHex(call.value)}]}));
}

/** Hard receipt integrity failure (wrong chain, mismatched tx hash) that must never be retried. */
class ReceiptIntegrityError extends Error {}

/** Poll the read proxy until the receipt is canonical and `confirmations` deep. Never resubmits. */
export async function waitBscReceipt(read: Pick<PublicClient, "getChainId" | "getTransactionReceipt" | "getBlockNumber" | "getBlock">, tx: Hex,
  {confirmations = 3n, timeoutMs = 120_000, pollMs = 2_000, maxTransientErrors = 3, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)), signal}: {confirmations?: bigint; timeoutMs?: number; pollMs?: number; maxTransientErrors?: number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal} = {}): Promise<"success" | "reverted"> {
  const abortableSleep = (ms: number) =>
    signal
      ? new Promise<void>((resolve, reject) => {
          if (signal.aborted) { reject(new Error("Receipt polling aborted.")); return; }
          const onAbort = () => { clearTimeout(timer); reject(new Error("Receipt polling aborted.")); };
          const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
          signal.addEventListener("abort", onAbort, {once: true});
        })
      : sleep(ms);
  const until = Date.now() + timeoutMs;
  let consecutiveErrors = 0;
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error("Receipt polling aborted.");
    try {
      if (await read.getChainId() !== BSC_CHAIN_ID) throw new ReceiptIntegrityError("The receipt read network changed.");
      const receipt = await read.getTransactionReceipt({hash: tx});
      if (receipt.transactionHash.toLowerCase() !== tx.toLowerCase()) throw new ReceiptIntegrityError("The receipt does not match the requested transaction.");
      const [head, block] = await Promise.all([read.getBlockNumber({cacheTime: 0}), read.getBlock({blockNumber: receipt.blockNumber})]);
      if (signal?.aborted) throw new Error("Receipt polling aborted.");
      if (block.number !== receipt.blockNumber) throw new ReceiptIntegrityError("The receipt block number does not match its block.");
      consecutiveErrors = 0;
      const sameBlockHash =
        typeof block.hash === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(block.hash) &&
        typeof receipt.blockHash === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(receipt.blockHash) &&
        block.hash.toLowerCase() === receipt.blockHash.toLowerCase();
      if (sameBlockHash && head + 1n >= receipt.blockNumber + confirmations && (receipt.status === "success" || receipt.status === "reverted")) return receipt.status;
    } catch (error) {
      if (signal?.aborted) throw new Error("Receipt polling aborted.");
      if (error instanceof ReceiptIntegrityError) throw error;
      if (error instanceof TransactionReceiptNotFoundError) {
        consecutiveErrors = 0;
      } else {
        consecutiveErrors += 1;
        if (consecutiveErrors >= maxTransientErrors) throw error;
        await abortableSleep(Math.min(pollMs, 400 * consecutiveErrors));
        continue;
      }
    }
    await abortableSleep(pollMs);
  }
  throw new Error("The transaction receipt is not available yet. It may still confirm; check its hash before trying again.");
}
