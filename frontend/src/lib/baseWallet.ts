/**
 * Base mainnet (chain 8453) wallet helpers: network switch, wallet identity & optional EOA verification,
 * ERC-20 balance/allowance reads, `eth_call` simulation, single `eth_sendTransaction`, and receipt polling.
 *
 * All non-signing reads (`eth_call`, `eth_getCode`, `eth_getBalance`, `eth_getTransactionReceipt`,
 * `eth_blockNumber`, `eth_getBlockByNumber`) route through the server-side target-allowlisted proxy
 * `POST /api/base/read`, keeping WalletConnect's head-only `/api/base/rpc` namespace strictly minimal
 * while ensuring WalletConnect & mobile wallets work identically to injected wallets.
 */
import {decodeFunctionResult, encodeFunctionData, parseAbi, toHex, type Address, type Hex} from "viem";
import {BASE_BRIDGE, baseHash} from "./baseBridge";
import {decodeBaseRedeemWriteError} from "./baseRedeem";
import {walletChainId} from "./bscWrite";
import {isWalletRefusal} from "./walletRefusal";
import type {RpcRequest} from "./rpcAlignment";

export const BASE_CHAIN_ID = BASE_BRIDGE.baseChain;

export type BaseCall = {to: Address; data: Hex; value: bigint};
export type BaseProvider = {request: RpcRequest};

const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const HEX_UINT = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const HEX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** Calls the server-side allowlisted Base read proxy (`POST /api/base/read`). */
export async function baseReadProxy(
  args: {method: string; params?: readonly unknown[]},
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch("/api/base/read", {
    method: "POST",
    headers: {"content-type": "application/json"},
    cache: "no-store",
    body: JSON.stringify({method: args.method, params: args.params ?? []}),
    signal,
  });
  const body = (await res.json().catch(() => null)) as {result?: unknown; error?: string; revert?: string} | null;
  if (res.status === 409 && body?.revert && /^0x[0-9a-fA-F]{8,4096}$/.test(body.revert)) {
    const err = new Error(body.error || "Base call reverted.") as Error & {data?: string};
    err.data = body.revert;
    throw err;
  }
  if (!res.ok || !body || !("result" in body)) {
    throw new Error(body?.error || "Base read unavailable.");
  }
  return body.result;
}

export const baseReadRpc: RpcRequest = (args) => baseReadProxy(args);

export function baseErrorMessage(error: unknown): string {
  if (isWalletRefusal(error)) return "Transaction was cancelled in your wallet.";
  const decoded = decodeBaseRedeemWriteError(error);
  const raw = decoded.message || (error instanceof Error ? error.message : "Base transaction failed.");
  const sanitized = raw.replace(/https?:\/\/\S+/gi, "[rpc]").trim();
  return sanitized.length > 260 ? `${sanitized.slice(0, 257)}...` : sanitized;
}

function errorHasCode4902(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const e = current as {code?: unknown; cause?: unknown; error?: unknown; data?: {originalError?: unknown}};
    if (e.code === 4902 || e.code === "4902") return true;
    current = e.cause ?? e.error ?? e.data?.originalError;
  }
  return false;
}

export async function switchToBase(provider: BaseProvider): Promise<void> {
  const hexChainId = toHex(BASE_CHAIN_ID);
  try {
    await provider.request({method: "wallet_switchEthereumChain", params: [{chainId: hexChainId}]});
  } catch (err) {
    if (errorHasCode4902(err)) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: hexChainId,
            chainName: "Base",
            nativeCurrency: {name: "Ether", symbol: "ETH", decimals: 18},
            rpcUrls: ["https://mainnet.base.org"],
            blockExplorerUrls: [BASE_BRIDGE.baseExplorer],
          },
        ],
      });
      // Some wallets add the chain without automatically switching to it.
      try {
        await provider.request({method: "wallet_switchEthereumChain", params: [{chainId: hexChainId}]});
      } catch {
        // Verify active chain below.
      }
      const chain = await provider.request({method: "eth_chainId"});
      if (walletChainId(chain) !== BigInt(BASE_CHAIN_ID)) {
        throw new Error("Base was added to your wallet. Switch to Base (8453) to continue.");
      }
      return;
    }
    throw err;
  }
  const chain = await provider.request({method: "eth_chainId"});
  if (walletChainId(chain) !== BigInt(BASE_CHAIN_ID)) {
    throw new Error("Wallet did not switch to Base (8453).");
  }
}

export async function assertBaseWallet(
  provider: BaseProvider,
  account: Address,
  opts: {requireEoa?: boolean; readRpc?: RpcRequest} = {},
): Promise<void> {
  const readRpc = opts.readRpc ?? baseReadRpc;
  const [chain, accounts] = await Promise.all([
    provider.request({method: "eth_chainId"}),
    provider.request({method: "eth_accounts"}),
  ]);
  if (walletChainId(chain) !== BigInt(BASE_CHAIN_ID)) {
    throw new Error("Switch your wallet to Base (8453) first.");
  }
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== account.toLowerCase()) {
    throw new Error("The connected wallet account changed.");
  }
  if (opts.requireEoa) {
    const code = await readRpc({method: "eth_getCode", params: [account, "latest"]});
    if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) {
      throw new Error("Could not verify Base wallet type. No wallet request was opened.");
    }
    if (code !== "0x") {
      throw new Error("Queue redemptions require a standard wallet (EOA). Smart-contract wallets cannot act for themselves on Ethereum.");
    }
  }
}

export async function readBaseTokenBalance(
  token: Address,
  account: Address,
  readRpc: RpcRequest = baseReadRpc,
): Promise<bigint> {
  const data = encodeFunctionData({abi: ERC20_ABI, functionName: "balanceOf", args: [account]});
  const raw = await readRpc({method: "eth_call", params: [{to: token, data}, "latest"]});
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error("Could not read Base token balance.");
  return decodeFunctionResult({abi: ERC20_ABI, functionName: "balanceOf", data: raw as Hex});
}

export async function readBaseNativeBalance(
  account: Address,
  readRpc: RpcRequest = baseReadRpc,
): Promise<bigint> {
  const raw = await readRpc({method: "eth_getBalance", params: [account, "latest"]});
  if (typeof raw !== "string" || !HEX_UINT.test(raw)) throw new Error("Could not read Base ETH balance.");
  return BigInt(raw);
}

export async function readBaseAllowance(
  token: Address,
  owner: Address,
  spender: Address,
  readRpc: RpcRequest = baseReadRpc,
): Promise<bigint> {
  const data = encodeFunctionData({abi: ERC20_ABI, functionName: "allowance", args: [owner, spender]});
  const raw = await readRpc({method: "eth_call", params: [{to: token, data}, "latest"]});
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error("Could not read Base token allowance.");
  return decodeFunctionResult({abi: ERC20_ABI, functionName: "allowance", data: raw as Hex});
}

const OFT_ENFORCED_OPTIONS_ABI = parseAbi([
  "function enforcedOptions(uint32 eid, uint16 msgType) view returns (bytes)",
]);

export async function readBaseEnforcedOptions(
  oft: Address,
  eid: number,
  msgType: number,
  readRpc: RpcRequest = baseReadRpc,
): Promise<Hex> {
  const data = encodeFunctionData({
    abi: OFT_ENFORCED_OPTIONS_ABI,
    functionName: "enforcedOptions",
    args: [eid, msgType],
  });
  const raw = await readRpc({method: "eth_call", params: [{to: oft, data}, "latest"]});
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new Error("Could not verify live Base bridge enforced options.");
  }
  return decodeFunctionResult({
    abi: OFT_ENFORCED_OPTIONS_ABI,
    functionName: "enforcedOptions",
    data: raw as Hex,
  });
}

export function buildErc20ApproveCall(token: Address, spender: Address, amount: bigint): BaseCall {
  return {
    to: token,
    data: encodeFunctionData({abi: ERC20_ABI, functionName: "approve", args: [spender, amount]}),
    value: 0n,
  };
}

/** Verifies ERC-20 `approve` simulation output (accepts empty void return or ABI-encoded `true`). */
export function assertErc20ApproveResult(data: Hex): void {
  if (data === "0x") return;
  try {
    const ok = decodeFunctionResult({abi: ERC20_ABI, functionName: "approve", data});
    if (ok === true) return;
  } catch {
    // Fall through to throw below.
  }
  throw new Error("Token approval simulation returned false.");
}

export async function simulateBaseCall(
  account: Address,
  call: BaseCall,
  readRpc: RpcRequest = baseReadRpc,
): Promise<Hex> {
  const raw = await readRpc({
    method: "eth_call",
    params: [{from: account, to: call.to, data: call.data, value: toHex(call.value)}, "latest"],
  });
  // CRV-FC3-09: Fail closed on null/malformed/odd-length/non-hex eth_call outputs instead of coercing to "0x".
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) {
    throw new Error("Base transaction simulation returned an invalid response.");
  }
  return raw as Hex;
}

export async function sendBaseCall(
  provider: BaseProvider,
  account: Address,
  call: BaseCall,
  beforeHandoff: () => void,
  opts: {requireEoa?: boolean; readRpc?: RpcRequest} = {},
): Promise<Hex> {
  await assertBaseWallet(provider, account, opts);
  beforeHandoff();
  const tx = await provider.request({
    method: "eth_sendTransaction",
    params: [{chainId: toHex(BASE_CHAIN_ID), from: account, to: call.to, data: call.data, value: toHex(call.value)}],
  });
  return baseHash(tx, "transaction hash");
}

export async function waitBaseReceipt(
  _provider: BaseProvider,
  tx: Hex,
  {
    confirmations = 1n,
    timeoutMs = 120_000,
    pollMs = 2_000,
    readRpc = baseReadRpc,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    signal,
  }: {
    confirmations?: bigint;
    timeoutMs?: number;
    pollMs?: number;
    readRpc?: RpcRequest;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<"success" | "reverted"> {
  const abortableSleep = (ms: number) =>
    signal
      ? new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("Receipt polling aborted."));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("Receipt polling aborted."));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          signal.addEventListener("abort", onAbort, {once: true});
        })
      : sleep(ms);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error("Receipt polling aborted.");
    let receipt: {transactionHash?: string; blockNumber?: string; blockHash?: string; status?: string} | null = null;
    try {
      receipt = (await readRpc({method: "eth_getTransactionReceipt", params: [tx]})) as
        | {transactionHash?: string; blockNumber?: string; blockHash?: string; status?: string}
        | null;
    } catch {
      await abortableSleep(pollMs);
      continue;
    }
    if (signal?.aborted) throw new Error("Receipt polling aborted.");
    if (receipt && typeof receipt === "object") {
      if (
        typeof receipt.transactionHash !== "string" ||
        !HEX_HASH.test(receipt.transactionHash) ||
        receipt.transactionHash.toLowerCase() !== tx.toLowerCase()
      ) {
        throw new Error("Receipt transaction hash mismatch.");
      }
      if (
        typeof receipt.blockNumber === "string" &&
        HEX_UINT.test(receipt.blockNumber) &&
        typeof receipt.blockHash === "string" &&
        HEX_HASH.test(receipt.blockHash)
      ) {
        const bn = BigInt(receipt.blockNumber);
        let headRaw: unknown;
        try {
          headRaw = await readRpc({method: "eth_blockNumber"});
        } catch {
          await abortableSleep(pollMs);
          continue;
        }
        if (typeof headRaw === "string" && HEX_UINT.test(headRaw)) {
          const head = BigInt(headRaw);
          if (head + 1n >= bn + confirmations) {
            // Reorg check: verify the receipt's block hash is still canonical on Base.
            let canon: {hash?: string} | null = null;
            try {
              canon = (await readRpc({
                method: "eth_getBlockByNumber",
                params: [receipt.blockNumber, false],
              })) as {hash?: string} | null;
            } catch {
              await abortableSleep(pollMs);
              continue;
            }
            if (signal?.aborted) throw new Error("Receipt polling aborted.");
            if (!canon || typeof canon.hash !== "string" || canon.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
              await abortableSleep(pollMs);
              continue;
            }
            // CRV-FC3-09: Only return "reverted" on explicit EIP-658 failure status ("0x0"/"0x00");
            // retry on missing or malformed status rather than falsely reporting a confirmed revert.
            if (receipt.status === "0x1" || receipt.status === "0x01") return "success";
            if (receipt.status === "0x0" || receipt.status === "0x00") return "reverted";
          }
        }
      }
    }
    await abortableSleep(pollMs);
  }
  throw new Error("Transaction confirmation timed out. Check BaseScan before trying again.");
}
