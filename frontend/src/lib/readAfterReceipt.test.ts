import {describe, expect, it, vi} from "vitest";

import {NodeBehindReceiptError, blockAtOrAfterReceipt} from "./readAfterReceipt";

const node = (head: unknown) => ({getBlockNumber: vi.fn(async () => head as bigint)});

describe("the block a mined transaction's effect is read at", () => {
  it.each([
    ["the receipt's own block", 100n, 100n],
    ["a later block", 104n, 100n],
  ])("is the node's newest block when that is %s", async (_label, head, receiptBlock) => {
    const client = node(head);
    await expect(blockAtOrAfterReceipt(client, receiptBlock)).resolves.toBe(head);
    // Never from viem's block-number cache: a cached number can be older than the receipt.
    expect(client.getBlockNumber).toHaveBeenCalledWith({cacheTime: 0});
  });

  it("refuses a node that is one block behind the receipt", async () => {
    const error = await blockAtOrAfterReceipt(node(99n), 100n).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NodeBehindReceiptError);
    expect((error as Error).message).toContain("block 99");
    expect((error as Error).message).toContain("block 100");
  });

  it.each([
    ["a newest block that is not a block number", "0x64", 100n],
    ["no newest block", undefined, 100n],
    ["a receipt without a block number", 100n, undefined],
    ["a receipt block given as a number", 100n, 100],
    ["a negative receipt block", 100n, -1n],
  ])("refuses %s", async (_label, head, receiptBlock) => {
    await expect(blockAtOrAfterReceipt(node(head), receiptBlock)).rejects.toBeInstanceOf(NodeBehindReceiptError);
  });

  it("passes on a failure to read the newest block", async () => {
    const client = {getBlockNumber: vi.fn(async () => Promise.reject(new Error("upstream unavailable")))};
    await expect(blockAtOrAfterReceipt(client, 100n)).rejects.toThrow("upstream unavailable");
  });
});
