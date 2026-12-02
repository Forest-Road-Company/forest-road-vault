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
import {encodeFunctionData, type Abi, type Address, type Hex} from "viem";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";

export function deduplicateBridgeReader(inner: BridgeReader): BridgeReader {
  const inFlightBlocks = new Map<string, Promise<BridgeHead>>();
  const codeCache = new Map<string, Promise<Hex | undefined>>();
  const storageCache = new Map<string, Promise<Hex | undefined>>();
  const readCache = new Map<string, Promise<unknown>>();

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
      const key = number === undefined ? "latest" : number.toString();
      const existing = inFlightBlocks.get(key);
      if (existing) return existing;
      const promise = inner.block(number).finally(() => {
        if (inFlightBlocks.get(key) === promise) inFlightBlocks.delete(key);
      });
      inFlightBlocks.set(key, promise);
      return promise;
    },
    code(at: Address, block: bigint): Promise<Hex | undefined> {
      return cached(codeCache, `${at.toLowerCase()}@${block.toString()}`, () => inner.code(at, block));
    },
    ...(inner.storage
      ? {
          storage(at: Address, slot: Hex, block: bigint): Promise<Hex | undefined> {
            const readStorage = inner.storage!;
            return cached(
              storageCache,
              `${at.toLowerCase()}:${slot.toLowerCase()}@${block.toString()}`,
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
      return cached(
        readCache as Map<string, Promise<T>>,
        `${at.toLowerCase()}:${calldata}@${block.toString()}`,
        () => inner.read<T>(at, abi, name, args, block),
      );
    },
  };
}
