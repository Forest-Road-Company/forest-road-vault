/**
 * Request-scoped `BridgeReader` deduplicator for parallel multi-venue smart-quote routes.
 *
 * Security & reorg invariants:
 * - Instantiated per HTTP request (never shared across requests).
 * - Coalesces simultaneous in-flight `block()` / `block(number)` calls, clearing each slot on
 *   settlement (`finally`) so end-of-quote reorg checks (`block(head.number)`) always hit the
 *   upstream provider fresh after reads complete.
 * - Memoizes block-pinned `code(address, block)`, `storage(address, slot, block)`, and
 *   `read(address, abi, name, args, block)` calls by `(address, calldata/slot, blockNumber)` for
 *   the lifetime of that single request; rejected promises are evicted immediately.
 */
import {encodeFunctionData, toFunctionSelector, type Abi, type AbiParameter, type Address, type Hex} from "viem";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";

function formatAbiParamType(p: AbiParameter): string {
  const nameTag = p.name ? `${p.name}:` : ":";
  if (p.type.startsWith("tuple") && "components" in p && Array.isArray(p.components)) {
    const inner = p.components.map(formatAbiParamType).join(",");
    return `${nameTag}(${inner})${p.type.slice("tuple".length)}`;
  }
  return `${nameTag}${p.type}`;
}

/** CRV-FC2-11: match the exact ABI overload by encoded 4-byte calldata selector instead of name+arity alone. */
function outputAbiSignature(abi: Abi, name: string, calldata: string): string {
  const selector = calldata.slice(0, 10).toLowerCase();
  const fn = abi.find((item): item is Extract<Abi[number], {type: "function"}> => {
    if (item.type !== "function" || item.name !== name) return false;
    try {
      return toFunctionSelector(item).toLowerCase() === selector;
    } catch {
      return false;
    }
  });
  if (!fn || !Array.isArray(fn.outputs)) return "unknown";
  return fn.outputs.map(formatAbiParamType).join(",");
}

export function deduplicateBridgeReader(inner: BridgeReader): BridgeReader {
  let inFlightHead: Promise<BridgeHead> | null = null;
  const knownBlockHashes = new Map<string, Hex>();
  const codeCache = new Map<string, Promise<Hex | undefined>>();
  const storageCache = new Map<string, Promise<Hex | undefined>>();
  const readCache = new Map<string, Promise<unknown>>();

  const clearStateCaches = () => {
    codeCache.clear();
    storageCache.clear();
    readCache.clear();
  };

  const observeBlock = (head: BridgeHead): BridgeHead => {
    const heightKey = head.number.toString();
    const prevHash = knownBlockHashes.get(heightKey);
    if (prevHash !== undefined && prevHash.toLowerCase() !== head.hash.toLowerCase()) {
      clearStateCaches();
    }
    knownBlockHashes.set(heightKey, head.hash);
    return head;
  };

  const cached = <T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
    const existing = map.get(key);
    if (existing) return existing;
    const promise = load().catch((err) => {
      map.delete(key);
      throw err;
    });
    map.set(key, promise);
    return promise;
  };

  return {
    chainId: inner.chainId,
    block(number?: bigint): Promise<BridgeHead> {
      // Never coalesce explicit `block(number)` post-read reorg checks; coalesce only head fetches.
      if (number !== undefined) {
        return inner.block(number).then(observeBlock);
      }
      if (inFlightHead) return inFlightHead;
      const promise = inner
        .block(undefined)
        .then(observeBlock)
        .finally(() => {
          if (inFlightHead === promise) inFlightHead = null;
        });
      inFlightHead = promise;
      return promise;
    },
    code(at: Address, block: bigint, options?: {skipCache?: boolean}): Promise<Hex | undefined> {
      const hashTag = knownBlockHashes.get(block.toString()) ?? "";
      return cached(codeCache, `${at.toLowerCase()}@${block.toString()}:${hashTag}`, () =>
        inner.code(at, block, options),
      );
    },
    ...(inner.storage
      ? {
          storage(at: Address, slot: Hex, block: bigint): Promise<Hex | undefined> {
            const readStorage = inner.storage!;
            const hashTag = knownBlockHashes.get(block.toString()) ?? "";
            return cached(
              storageCache,
              `${at.toLowerCase()}:${slot.toLowerCase()}@${block.toString()}:${hashTag}`,
              () => readStorage(at, slot, block),
            );
          },
        }
      : {}),
    read<T>(at: Address, abi: Abi, name: string, args: readonly unknown[], block: bigint): Promise<T> {
      let calldata: string;
      try {
        calldata = encodeFunctionData({abi, functionName: name, args}).toLowerCase();
      } catch {
        return inner.read<T>(at, abi, name, args, block);
      }
      const outSig = outputAbiSignature(abi, name, calldata);
      const hashTag = knownBlockHashes.get(block.toString()) ?? "";
      return cached(
        readCache as Map<string, Promise<T>>,
        `${at.toLowerCase()}:${calldata}:out(${outSig})@${block.toString()}:${hashTag}`,
        () => inner.read<T>(at, abi, name, args, block),
      );
    },
  };
}
