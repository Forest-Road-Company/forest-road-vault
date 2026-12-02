/**
 * Base mainnet (chain 8453) wallet helpers: network switch, wallet identity & optional EOA verification,
 * ERC-20 balance/allowance reads, `eth_call` simulation, single `eth_sendTransaction`, and receipt polling.
 * Uses the connected wallet's EIP-1193 provider directly so `/api/base/rpc` remains strictly head-only.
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

export function baseErrorMessage(error: unknown): string {
  if (isWalletRefusal(error)) return "Transaction was cancelled in your wallet.";
  const decoded = decodeBaseRedeemWriteError(error);
  const raw = decoded.message || (error instanceof Error ? error.message : "Base transaction failed.");
  const sanitized = raw.replace(/https?:\/\/\S+/gi, "[rpc]").trim();
  return sanitized.length > 260 ? `${sanitized.slice(0, 257)}...` : sanitized;
}

export async function switchToBase(provider: BaseProvider): Promise<void> {
  const hexChainId = toHex(BASE_CHAIN_ID);
  try {
    await provider.request({method: "wallet_switchEthereumChain", params: [{chainId: hexChainId}]});
  } catch (err) {
    const code = (err as {code?: unknown; data?: {originalError?: {code?: unknown}}})?.code ??
      (err as {data?: {originalError?: {code?: unknown}}})?.data?.originalError?.code;
    if (code === 4902) {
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
      return;
    }
    throw err;
  }
}

export async function assertBaseWallet(
  provider: BaseProvider,
  account: Address,
  opts: {requireEoa?: boolean} = {},
): Promise<void> {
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
    const code = await provider.request({method: "eth_getCode", params: [account, "latest"]});
    if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) {
      throw new Error("Could not verify Base wallet type. No wallet request was opened.");
    }
    if (code !== "0x") {
      throw new Error("Queue redemptions require a standard wallet (EOA). Smart-contract wallets cannot act for themselves on Ethereum.");
    }
  }
}

export async function readBaseTokenBalance(provider: BaseProvider, token: Address, account: Address): Promise<bigint> {
  const data = encodeFunctionData({abi: ERC20_ABI, functionName: "balanceOf", args: [account]});
  const raw = await provider.request({method: "eth_call", params: [{to: token, data}, "latest"]});
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error("Could not read Base token balance.");
  return decodeFunctionResult({abi: ERC20_ABI, functionName: "balanceOf", data: raw as Hex});
}

export async function readBaseAllowance(
  provider: BaseProvider,
  token: Address,
  owner: Address,
  spender: Address,
): Promise<bigint> {
  const data = encodeFunctionData({abi: ERC20_ABI, functionName: "allowance", args: [owner, spender]});
  const raw = await provider.request({method: "eth_call", params: [{to: token, data}, "latest"]});
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) throw new Error("Could not read Base token allowance.");
  return decodeFunctionResult({abi: ERC20_ABI, functionName: "allowance", data: raw as Hex});
}

export function buildErc20ApproveCall(token: Address, spender: Address, amount: bigint): BaseCall {
  return {
    to: token,
    data: encodeFunctionData({abi: ERC20_ABI, functionName: "approve", args: [spender, amount]}),
    value: 0n,
  };
}

export async function simulateBaseCall(provider: BaseProvider, account: Address, call: BaseCall): Promise<Hex> {
  const raw = await provider.request({
    method: "eth_call",
    params: [{from: account, to: call.to, data: call.data, value: toHex(call.value)}, "latest"],
  });
  return typeof raw === "string" && /^0x[0-9a-fA-F]*$/.test(raw) ? (raw as Hex) : "0x";
}

export async function sendBaseCall(
  provider: BaseProvider,
  account: Address,
  call: BaseCall,
  beforeHandoff: () => void,
  opts: {requireEoa?: boolean} = {},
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
  provider: BaseProvider,
  tx: Hex,
  {
    confirmations = 1n,
    timeoutMs = 120_000,
    pollMs = 2_000,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = {},
): Promise<"success" | "reverted"> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const chain = await provider.request({method: "eth_chainId"});
    if (walletChainId(chain) !== BigInt(BASE_CHAIN_ID)) {
      throw new Error("The wallet switched away from Base while waiting for confirmation.");
    }
    const receipt = (await provider.request({method: "eth_getTransactionReceipt", params: [tx]})) as
      | {transactionHash?: string; blockNumber?: string; status?: string}
      | null;
    if (receipt && typeof receipt === "object") {
      if (typeof receipt.transactionHash === "string" && receipt.transactionHash.toLowerCase() !== tx.toLowerCase()) {
        throw new Error("Receipt transaction hash mismatch.");
      }
      const bn = receipt.blockNumber ? BigInt(receipt.blockNumber) : null;
      if (bn !== null) {
        const headRaw = await provider.request({method: "eth_blockNumber"});
        const head = typeof headRaw === "string" ? BigInt(headRaw) : bn;
        if (head + 1n >= bn + confirmations) {
          return receipt.status === "0x1" || receipt.status === "0x01" ? "success" : "reverted";
        }
      }
    }
    await sleep(pollMs);
  }
  throw new Error("Transaction confirmation timed out. Check BaseScan before trying again.");
}
