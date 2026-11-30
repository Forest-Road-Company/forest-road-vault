import {BaseError,encodeErrorResult} from "viem";
import {describe,expect,it} from "vitest";
import {BSC_BUY_ERRORS,bscErrorMessage} from "./bscBridgeError";
describe("BSC custom errors and safe fallbacks",()=>{
  it.each(BSC_BUY_ERRORS)("decodes $name",error=>{
    const args=error.inputs.map(x=>x.type==="address"?"0x1111111111111111111111111111111111111111":x.type==="bool"?true:x.type==="uint32"?30102:1n);
    const data=encodeErrorResult({abi:[error],errorName:error.name,args:args as never});
    expect(bscErrorMessage({cause:{data:{data}}})).not.toBe("The bridge request could not be completed.");
    expect(bscErrorMessage({raw:data})).toBe(bscErrorMessage({data}));
  });
  it("handles wallet rejection, unknown selectors, primitive errors and cyclic causes",()=>{
    expect(bscErrorMessage({cause:{code:4001}})).toContain("rejected");expect(bscErrorMessage(null)).toContain("could not");
    expect(bscErrorMessage({data:"0x12345678"})).toContain("could not");
    const e:{cause?:unknown}={};e.cause=e;expect(bscErrorMessage(e)).toContain("could not");
  });
  it("redacts URLs from fallback text",()=>{
    expect(bscErrorMessage(new Error("Read failed https://provider.invalid/secret-key"))).toBe("Read failed [provider]");
    expect(bscErrorMessage(new BaseError("RPC failed"))).toContain("RPC failed");
  });
});
