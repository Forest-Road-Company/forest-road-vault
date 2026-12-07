import {
  HttpRequestError,
  TimeoutError,
  createPublicClient,
  custom,
  encodeErrorResult,
  parseAbi,
} from "viem";
import {describe, expect, it} from "vitest";

import {isProvenContractRevert} from "./contractRevert";

const abi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address owner)"]);
const rpcError = (code: number, message: string, data?: unknown) =>
  Object.assign(new Error(message), data === undefined ? {code} : {code, data});

/** What viem throws for an `eth_call` that the transport fails with `thrown`. No network. */
async function readFailure(thrown: unknown): Promise<unknown> {
  const client = createPublicClient({
    transport: custom(
      {
        async request({method}: {method: string}) {
          if (method !== "eth_call") throw new Error(`unexpected ${method}`);
          throw thrown;
        },
      },
      {retryCount: 0},
    ),
  });
  try {
    await client.readContract({
      address: "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e",
      abi,
      functionName: "ownerOf",
      args: [1n],
    });
  } catch (error) {
    return error;
  }
  throw new Error("the read unexpectedly succeeded");
}

const NOT_MINTED = encodeErrorResult({
  abi: parseAbi(["error Error(string)"]),
  errorName: "Error",
  args: ["NOT_MINTED"],
});

describe("isProvenContractRevert (Fix-Check #10 response review)", () => {
  it.each([
    ["code 3 with revert data", rpcError(3, "execution reverted: NOT_MINTED", NOT_MINTED)],
    ["code 3 with empty revert data", rpcError(3, "execution reverted", "0x")],
    ["code 3 with no data", rpcError(3, "execution reverted")],
    ["an internal-error code that carries revert data", rpcError(-32603, "Internal JSON-RPC error.", NOT_MINTED)],
  ])("accepts %s as the contract's answer", async (_label, thrown) => {
    expect(isProvenContractRevert(await readFailure(thrown))).toBe(true);
  });

  it.each([
    ["a bare internal error", rpcError(-32603, "Internal error")],
    ["the RPC proxy's upstream failure", rpcError(-32603, "Upstream RPC unavailable")],
    ["an internal error with a non-hex data field", rpcError(-32603, "Internal error", "trace id 91f2")],
    ["an internal error with empty data", rpcError(-32603, "Internal error", "0x")],
    ["a lagging node", rpcError(-32000, "header not found")],
    ["a rate limit", rpcError(-32005, "Upstream RPC rate limited")],
    ["an HTTP 502", new HttpRequestError({url: "https://site.invalid/api/rpc", status: 502, body: {method: "eth_call"}})],
    ["a timeout", new TimeoutError({body: {method: "eth_call"}, url: "https://site.invalid/api/rpc"})],
  ])("does not accept %s", async (_label, thrown) => {
    expect(isProvenContractRevert(await readFailure(thrown))).toBe(false);
  });

  it("does not accept a value that is not a viem error", () => {
    expect(isProvenContractRevert(new Error("execution reverted"))).toBe(false);
    expect(isProvenContractRevert(undefined)).toBe(false);
  });
});
