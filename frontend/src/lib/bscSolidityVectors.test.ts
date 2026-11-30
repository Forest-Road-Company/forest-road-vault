import {describe,expect,it} from "vitest";
import type {Address} from "viem";
import {buyPayload,depositPayload,executorOptions,plainSend,sendCalldata} from "./bscBridge";
import vectors from "@/test/fixtures/bscSolidityVectors.json";

// Emitted by solc 0.8.30 using the pinned LayerZero OptionsBuilder and actual IOFT.send ABI.
// The generation harness and dependency hashes are retained in the private review evidence.
const alice="0x1111111111111111111111111111111111111111" as Address;
const composer="0x2222222222222222222222222222222222222222" as Address;
const shares=90n*10n**24n;
const value=123456789012345678n;
describe("frontend bytes match separately compiled Solidity SDK vectors",()=>{
  it.each([[1n,"optionsOne"],[value,"optionsSample"],[(1n<<128n)-1n,"optionsMaximum"]] as const)("matches Type3 executor funding %s",(funding,key)=>{
    expect(executorOptions(funding)).toBe(vectors[key]);
  });
  it("matches distinct buy and deposit payload order",()=>{
    expect(buyPayload(0n,alice,shares)).toBe(vectors.buy);
    expect(buyPayload((1n<<256n)-1n,alice,10n**18n)).toBe(vectors.buyMaximumRoute);
    expect(depositPayload(alice,shares,98n*10n**6n)).toBe(vectors.deposit);
  });
  it.each(["buy","deposit"] as const)("matches the full Stargate %s transaction bytes",kind=>{
    const p={...plainSend(30101,composer,100n*10n**18n,99n*10n**18n),extraOptions:executorOptions(value),composeMsg:kind==="buy"?buyPayload(0n,alice,shares):depositPayload(alice,shares,98n*10n**6n)};
    expect(sendCalldata(p,5678n,alice)).toBe(kind==="buy"?vectors.sendBuy:vectors.sendDeposit);
  });
});
