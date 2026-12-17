import {concatHex, decodeErrorResult, encodeFunctionData, parseAbi, toHex, type Address, type Hex, type PublicClient} from "viem";
import {PROTOCOL_ERRORS} from "./abi";
import {ERROR_MESSAGES} from "./errors";
import {MORPHO_MARKET, isTreasury, type MarketCall} from "./morphoMarket";

/** Canonical Safe v1.3 CALL-only MultiSend, also usable by later Safes. */
export const SAFE_MULTISEND_CALL_ONLY = "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D";
const multisendAbi = parseAbi(["function multiSend(bytes transactions)"]);
const simulationAbi = parseAbi(["function simulateAndRevert(address targetContract,bytes calldataPayload)"]);
const REVERT_DECODE_ABI = [
  ...PROTOCOL_ERRORS,
  ...parseAbi(["error Error(string)", "error Panic(uint256)"]),
] as const;
const ALLOWED_EXTERNAL_SAFE_TARGETS = new Set<string>([
  MORPHO_MARKET.address.toLowerCase(),
  MORPHO_MARKET.params.loanToken.toLowerCase(),
  MORPHO_MARKET.params.collateralToken.toLowerCase(),
]);

function formatExternalSafeSimulationError(error: unknown): string {
  const raw = revertData(error);
  if (raw && raw.length >= 10) {
    try {
      const decoded = decodeErrorResult({
        abi: REVERT_DECODE_ABI,
        data: raw.toLowerCase() as Hex,
      });
      if (decoded.errorName === "Error") {
        const reason = typeof decoded.args?.[0] === "string" ? decoded.args[0].trim() : "";
        if (reason && reason.length <= 140) {
          return `Safe call simulation reverted (${reason}). No proposal was submitted.`;
        }
      } else if (decoded.errorName === "Panic") {
        const code = typeof decoded.args?.[0] === "bigint" ? `0x${decoded.args[0].toString(16)}` : "";
        return `Safe call simulation reverted with Panic${code ? ` (${code})` : ""}. No proposal was submitted.`;
      } else {
        const mapped = ERROR_MESSAGES[decoded.errorName];
        if (mapped && mapped.length <= 220) {
          return mapped;
        }
        if (decoded.errorName.length <= 80) {
          return `Safe call simulation reverted (${decoded.errorName}). No proposal was submitted.`;
        }
      }
    } catch {
      // Unrecognized revert selector: fall through to clean generic message.
    }
  }
  return "The Safe transaction did not simulate successfully. No proposal was submitted.";
}

export function encodeSafeCalls(calls: readonly MarketCall[]): Hex {
  if (!calls.length || calls.some(c => c.value !== "0")) throw new Error("Only zero-ETH market calls are supported.");
  return encodeFunctionData({abi: multisendAbi, functionName: "multiSend", args: [concatHex(calls.map(c =>
    concatHex(["0x00", c.to, toHex(0n, {size: 32}), toHex(BigInt((c.data.length - 2) / 2), {size: 32}), c.data])))]});
}

function revertData(error: unknown): Hex | undefined {
  let current = error;
  for (let depth = 0; depth < 12 && current && typeof current === "object"; depth++) {
    const row = current as {data?: unknown; raw?: unknown; cause?: unknown};
    if (typeof row.data === "string" && /^0x[\da-f]+$/i.test(row.data)) return row.data as Hex;
    if (row.data && typeof row.data === "object") {
      const nested = (row.data as {data?: unknown}).data;
      if (typeof nested === "string" && /^0x[\da-f]+$/i.test(nested)) return nested as Hex;
    }
    if (typeof row.raw === "string" && /^0x[\da-f]+$/i.test(row.raw)) return row.raw as Hex;
    current = row.cause;
  }
}

/** Safe deliberately reverts with (success word, byte length, raw returndata), not ABI bytes. */
export function assertSafeSimulationResult(data: Hex | undefined) {
  if (!data || data.length < 130 || (data.length - 2) % 2 !== 0
    || BigInt(`0x${data.slice(2, 66)}`) !== 1n
    || BigInt(`0x${data.slice(66, 130)}`) !== BigInt((data.length - 130) / 2)) {
    throw new Error("The complete Safe batch did not simulate successfully. No proposal was submitted.");
  }
}

/**
 * Simulates Safe market calls before handing the batch to Safe App review.
 * - Forest Road Treasury Safe runs the full atomic MultiSend `simulateAndRevert` check against
 *   the allowlisted Treasury Safe contract on `/api/rpc` (CRV-FC-02).
 * - External institutional Safes cannot call arbitrary Safe targets on `/api/rpc`; instead we
 *   verify every target is an allowlisted market/token contract and simulate the first call
 *   directly against `/api/rpc` (exact Morpho action for 1-call batches, or ERC-20 approve for
 *   2-call batches), while app.safe.global simulates the full atomic batch in its confirmation modal.
 */
export async function simulateSafeMarketCalls(client: PublicClient, safe: Address, calls: readonly MarketCall[]) {
  if (await client.getChainId() !== 1) throw new Error("Switch to Ethereum mainnet.");
  if (!calls.length || calls.some((c) => c.value !== "0")) {
    throw new Error("Only zero-ETH market calls are supported.");
  }
  if (!isTreasury(safe)) {
    if (calls.some((c) => !ALLOWED_EXTERNAL_SAFE_TARGETS.has(c.to.toLowerCase()))) {
      throw new Error("The Safe batch contains an unsupported target contract.");
    }
    const first = calls[0];
    let res: {data?: Hex};
    try {
      res = await client.call({account: safe, to: first.to, data: first.data, batch: false});
    } catch (error) {
      throw new Error(formatExternalSafeSimulationError(error));
    }
    if (
      first.data.slice(0, 10).toLowerCase() === "0x095ea7b3" &&
      res?.data &&
      /^0x[0-9a-fA-F]{64}$/.test(res.data) &&
      BigInt(res.data) === 0n
    ) {
      throw new Error("Token approval simulation returned false. No proposal was submitted.");
    }
    return;
  }
  const code = await client.getCode({address: SAFE_MULTISEND_CALL_ONLY});
  if (!code || code === "0x") throw new Error("The canonical Safe batch contract is unavailable.");
  const data = encodeFunctionData({abi: simulationAbi, functionName: "simulateAndRevert",
    args: [SAFE_MULTISEND_CALL_ONLY, encodeSafeCalls(calls)]});
  try {
    await client.call({account: safe, to: safe, data});
  } catch (error) {
    assertSafeSimulationResult(revertData(error));
    return;
  }
  throw new Error("The Safe returned an unexpected simulation result. No proposal was submitted.");
}
