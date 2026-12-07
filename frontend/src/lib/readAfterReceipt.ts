/**
 * The block to read live state at when that state decides what a mined transaction did
 * (Fix-Check #11 package check, 6 December 2026).
 *
 * A read at "latest" is answered by whichever node the provider picks, and that node may not have
 * seen the transaction's block yet. It then reports the state from before the transaction, and a
 * position that is "not minted yet" reads exactly like one that is "gone". On the liquidity pages
 * that released a hash whose receipt had just proven the mint, and the page sent a second mint.
 *
 * Reading at an explicit block number at or after the receipt's block closes that. A node that has
 * that block has the transaction's effect in its state. A node that does not have it fails the read
 * instead of answering from the past, and a failed read is "the chain has not answered".
 */
export class NodeBehindReceiptError extends Error {
  constructor(head: unknown, receiptBlock: unknown) {
    super(
      `The node that answered is at block ${String(head)}, which is not at or after this transaction's block ${String(receiptBlock)}.`,
    );
    this.name = "NodeBehindReceiptError";
  }
}

type BlockNumberReader = {getBlockNumber: (args?: {cacheTime?: number}) => Promise<bigint>};

/**
 * The newest block number the answering node reports, never served from viem's cache. Throws
 * {@link NodeBehindReceiptError} when that is before the receipt's block, or when either number is
 * not a block number at all. Callers pass the result as `blockNumber` to every read that decides.
 */
export async function blockAtOrAfterReceipt(
  publicClient: BlockNumberReader,
  receiptBlockNumber: unknown,
): Promise<bigint> {
  const head: unknown = await publicClient.getBlockNumber({cacheTime: 0});
  if (typeof head !== "bigint" || typeof receiptBlockNumber !== "bigint" || receiptBlockNumber < 0n || head < receiptBlockNumber) {
    throw new NodeBehindReceiptError(head, receiptBlockNumber);
  }
  return head;
}
