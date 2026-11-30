import {describe,expect,it} from "vitest";
import {bridgePurchaseAvailability} from "./bscBridgeAvailability";
describe("worker-service admission is separate from legacy deployment metadata",()=>{
 it("blocks new real BSC-testnet deposits",()=>{expect(bridgePurchaseAvailability("sepolia-bsc-testnet")).toMatchObject({available:false,message:expect.stringContaining("official support")});});
 it("retains mainnet service admission without claiming deployment or activation readiness",()=>{expect(bridgePurchaseAvailability("ethereum-bsc-mainnet")).toEqual({available:true});});
 it("rejects unknown profiles rather than choosing mainnet",()=>{expect(()=>bridgePurchaseAvailability("unknown")).toThrow();});
});
