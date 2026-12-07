import {BaseError, ContractFunctionRevertedError} from "viem";

/**
 * Whether a failed contract read is the contract's own answer (it reverted) and not a read that
 * failed to get an answer.
 *
 * viem reports a node's internal error (JSON-RPC code -32603) as `ContractFunctionRevertedError`
 * too, because some nodes return reverts under that code. A transient node fault, or this site's
 * RPC proxy answering "Upstream RPC unavailable", therefore looks like a revert to an `instanceof`
 * check alone. A caller that unlocks on a revert must not unlock on those, so this accepts only
 * evidence that the EVM ran and reverted:
 *   - revert data of at least a four-byte selector, or
 *   - the node saying "execution reverted" (how a revert without data is reported).
 * Anything else, including a bare "Internal error", is not a proven revert.
 */
export function isProvenContractRevert(error: unknown): boolean {
  if (!(error instanceof BaseError)) return false;
  const revert = error.walk((cause) => cause instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return false;
  if (typeof revert.raw === "string" && /^0x[0-9a-fA-F]{8,}$/.test(revert.raw)) return true;
  return typeof revert.reason === "string" && /execution reverted/i.test(revert.reason);
}
