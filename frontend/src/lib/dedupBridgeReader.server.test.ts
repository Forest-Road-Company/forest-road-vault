import {describe, expect, it, vi} from "vitest";
import {parseAbi, type Address, type Hex} from "viem";
import type {BridgeHead, BridgeReader} from "./bscBuyQuote";
import {deduplicateBridgeReader} from "./dedupBridgeReader.server";

const A1 = "0x1111111111111111111111111111111111111111" as Address;
const A2 = "0x2222222222222222222222222222222222222222" as Address;
const HASH_A = `0x${"aa".repeat(32)}` as Hex;
const HASH_B = `0x${"bb".repeat(32)}` as Hex;
const SLOT = `0x${"01".repeat(32)}` as Hex;
const ABI = parseAbi([
  "function paused() view returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
]);

describe("deduplicateBridgeReader", () => {
  it("coalesces simultaneous latest block lookups while keeping end-of-quote reorg checks fresh", async () => {
    let blockCalls = 0;
    let reorged = false;
    const inner: BridgeReader = {
      chainId: 8453,
      block: vi.fn(async (num?: bigint): Promise<BridgeHead> => {
        blockCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return {
          number: num ?? 500n,
          hash: reorged ? HASH_B : HASH_A,
          timestamp: 1_796_000_000n,
        };
      }),
      code: vi.fn(async () => "0x6001" as Hex),
      storage: vi.fn(async () => HASH_A),
      read: vi.fn(async () => false as never),
    };

    const reader = deduplicateBridgeReader(inner);
    // 3 simultaneous initial head lookups coalesce into 1 upstream call.
    const [h1, h2, h3] = await Promise.all([reader.block(), reader.block(), reader.block()]);
    expect(blockCalls).toBe(1);
    expect(h1.number).toBe(500n);
    expect(h2.hash).toBe(HASH_A);
    expect(h3.hash).toBe(HASH_A);

    // After settlement, a subsequent reorg check at block 500 MUST hit upstream fresh.
    reorged = true;
    const checked = await reader.block(500n);
    expect(blockCalls).toBe(2);
    expect(checked.hash).toBe(HASH_B);
  });

  it("memoizes identical block-pinned code, storage, and read calls and separates distinct blocks or args", async () => {
    const code = vi.fn(async () => "0x6001" as Hex);
    const storage = vi.fn(async () => HASH_A);
    const read = vi.fn(async (_at: Address, _abi: unknown, name: string, args: readonly unknown[]) => {
      if (name === "paused") return false;
      return args[0] === A1 ? 100n : 200n;
    });
    const inner: BridgeReader = {
      chainId: 1,
      block: vi.fn(async () => ({number: 100n, hash: HASH_A, timestamp: 1000n})),
      code,
      storage,
      read: read as BridgeReader["read"],
    };

    const reader = deduplicateBridgeReader(inner);
    const [c1, c2, c3] = await Promise.all([
      reader.code(A1, 100n),
      reader.code(A1.toLowerCase() as Address, 100n),
      reader.code(A1, 101n),
    ]);
    expect([c1, c2, c3]).toEqual(["0x6001", "0x6001", "0x6001"]);
    expect(code).toHaveBeenCalledTimes(2);

    await Promise.all([reader.storage!(A1, SLOT, 100n), reader.storage!(A1, SLOT, 100n)]);
    expect(storage).toHaveBeenCalledTimes(1);

    const [p1, p2, b1, b2, b3] = await Promise.all([
      reader.read<boolean>(A1, ABI, "paused", [], 100n),
      reader.read<boolean>(A1, ABI, "paused", [], 100n),
      reader.read<bigint>(A1, ABI, "balanceOf", [A1], 100n),
      reader.read<bigint>(A1, ABI, "balanceOf", [A1], 100n),
      reader.read<bigint>(A1, ABI, "balanceOf", [A2], 100n),
    ]);
    expect([p1, p2, b1, b2, b3]).toEqual([false, false, 100n, 100n, 200n]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("evicts rejected promises so transient failures are never cached", async () => {
    let fail = true;
    const read = vi.fn(async () => {
      if (fail) throw new Error("transient 429");
      return false;
    });
    const inner: BridgeReader = {
      chainId: 8453,
      block: vi.fn(async () => ({number: 100n, hash: HASH_A, timestamp: 1000n})),
      code: vi.fn(async () => "0x6001" as Hex),
      storage: vi.fn(async () => HASH_A),
      read: read as BridgeReader["read"],
    };

    const reader = deduplicateBridgeReader(inner);
    await expect(reader.read<boolean>(A1, ABI, "paused", [], 100n)).rejects.toThrow(/429/);
    fail = false;
    expect(await reader.read<boolean>(A1, ABI, "paused", [], 100n)).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
