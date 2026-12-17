import {describe, expect, it, vi} from "vitest";
import {decodeFunctionData, parseAbi, type PublicClient} from "viem";
import {MORPHO_MARKET, treasurySupplyCalls} from "./morphoMarket";
import {SAFE_MULTISEND_CALL_ONLY, simulateSafeMarketCalls} from "./morphoSafe";

const SUCCESS = `0x${"0".repeat(63)}1${"0".repeat(64)}`;
function fakeClient() {
  const methods = {getChainId: vi.fn(async () => 1), getCode: vi.fn(async () => "0x1234" as `0x${string}` | undefined),
    call: vi.fn().mockRejectedValue({cause: {cause: {data: SUCCESS}}})};
  return {methods, client: methods as unknown as PublicClient};
}
describe("actual Safe simulateAndRevert integration", () => {
  it("uses only eth_call in the connected Safe context and decodes a nested intentional revert", async () => {
    const {client, methods} = fakeClient();
    await simulateSafeMarketCalls(client, MORPHO_MARKET.treasury, treasurySupplyCalls());
    expect(methods.call).toHaveBeenCalledTimes(1);
    const request = methods.call.mock.calls[0][0];
    expect(request).toMatchObject({account: "0x0687a13c490B2573d4666fb3a7c21826a621215E", to: "0x0687a13c490B2573d4666fb3a7c21826a621215E"});
    const decoded = decodeFunctionData({abi: parseAbi(["function simulateAndRevert(address targetContract,bytes calldataPayload)"]), data: request.data});
    expect(decoded.functionName).toBe("simulateAndRevert");expect(decoded.args![0]).toBe("0x40A2aCCbd92BCA938b02010E17A5b8929b49130D");
    expect(methods.getCode).toHaveBeenCalledExactlyOnceWith({address: SAFE_MULTISEND_CALL_ONLY});
  });
  it("rejects a wrong chain before executing a call", async () => {
    const {client, methods} = fakeClient();methods.getChainId.mockResolvedValue(5);
    await expect(simulateSafeMarketCalls(client, MORPHO_MARKET.treasury, treasurySupplyCalls())).rejects.toThrow(/Ethereum mainnet/);
    expect(methods.call).not.toHaveBeenCalled();
  });
  it.each([undefined, "0x" as const])("rejects an unavailable canonical MultiSend (%s)", async code => {
    const {client, methods} = fakeClient();methods.getCode.mockResolvedValue(code);
    await expect(simulateSafeMarketCalls(client, MORPHO_MARKET.treasury, treasurySupplyCalls())).rejects.toThrow(/unavailable/);
    expect(methods.call).not.toHaveBeenCalled();
  });
  it("does not confuse a normal RPC success with intentional simulation success", async () => {
    const {client, methods} = fakeClient();methods.call.mockResolvedValue({data: SUCCESS});
    await expect(simulateSafeMarketCalls(client, MORPHO_MARKET.treasury, treasurySupplyCalls())).rejects.toThrow(/unexpected simulation result/);
  });
  it.each([{data: `0x${"0".repeat(128)}`}, {cause: {data: "0x08c379a0"}}, {message: "transport failed"}, null, {data: "not hex"}])("refuses failed or malformed simulation %j", async failure => {
    const {client, methods} = fakeClient();methods.call.mockRejectedValue(failure);
    await expect(simulateSafeMarketCalls(client, MORPHO_MARKET.treasury, treasurySupplyCalls())).rejects.toThrow(/did not simulate successfully/);
  });
  it("simulates non-Treasury external Safe calls directly against allowlisted Morpho/token targets without calling simulateAndRevert on the Safe", async () => {
    const EXTERNAL_SAFE = "0x1111111111111111111111111111111111111111" as const;
    const {client, methods} = fakeClient();
    methods.call.mockResolvedValue({data: "0x0000000000000000000000000000000000000000000000000000000000000001"});
    const calls = treasurySupplyCalls(); // [USDC.approve, Morpho.supply]

    // 2-call batch: simulates approve directly from the Safe (app.safe.global simulates the full atomic batch).
    await simulateSafeMarketCalls(client, EXTERNAL_SAFE, calls);
    expect(methods.getCode).not.toHaveBeenCalled();
    expect(methods.call).toHaveBeenCalledExactlyOnceWith({
      account: EXTERNAL_SAFE,
      to: calls[0].to,
      data: calls[0].data,
      batch: false,
    });

    // 1-call batch: simulates Morpho action directly from the Safe.
    methods.call.mockClear();
    await simulateSafeMarketCalls(client, EXTERNAL_SAFE, [calls[1]]);
    expect(methods.call).toHaveBeenCalledExactlyOnceWith({
      account: EXTERNAL_SAFE,
      to: calls[1].to,
      data: calls[1].data,
      batch: false,
    });

    // Rejects any call targeting an unallowlisted contract.
    methods.call.mockClear();
    await expect(
      simulateSafeMarketCalls(client, EXTERNAL_SAFE, [{to: EXTERNAL_SAFE, value: "0", data: "0x12345678"}]),
    ).rejects.toThrow(/unsupported target contract/i);
    expect(methods.call).not.toHaveBeenCalled();

    // Rejects ERC-20 approve returning boolean false without reverting.
    methods.call.mockResolvedValue({data: `0x${"0".repeat(64)}`});
    await expect(simulateSafeMarketCalls(client, EXTERNAL_SAFE, calls)).rejects.toThrow(/returned false/i);

    // Surfaces decoded Error(string) revert reason cleanly (under MorphoMarketSurface's 240-char limit).
    const revertString =
      "0x08c379a0" +
      "0000000000000000000000000000000000000000000000000000000000000020" +
      "0000000000000000000000000000000000000000000000000000000000000017" +
      "696e73756666696369656e7420636f6c6c61746572616c000000000000000000";
    methods.call.mockRejectedValue({cause: {data: revertString}});
    await expect(simulateSafeMarketCalls(client, EXTERNAL_SAFE, [calls[1]])).rejects.toThrow(/insufficient collateral/i);

    // Surfaces decoded protocol custom error (SUSDfr_TransferBlocked) & Panic(uint256) from raw client.call revert bytes.
    const {encodeErrorResult} = await import("viem");
    const {PROTOCOL_ERRORS} = await import("./abi");
    const blockedBytes = encodeErrorResult({
      abi: PROTOCOL_ERRORS,
      errorName: "SUSDfr_TransferBlocked",
      args: [EXTERNAL_SAFE, MORPHO_MARKET.address],
    });
    methods.call.mockRejectedValue({cause: {data: blockedBytes}});
    await expect(simulateSafeMarketCalls(client, EXTERNAL_SAFE, [calls[1]])).rejects.toThrow(/sanctions blocklist/i);

    const panicBytes =
      "0x4e487b710000000000000000000000000000000000000000000000000000000000000011";
    methods.call.mockRejectedValue({cause: {data: panicBytes}});
    await expect(simulateSafeMarketCalls(client, EXTERNAL_SAFE, [calls[1]])).rejects.toThrow(/Panic \(0x11\)/i);
  });
});
