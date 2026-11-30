import {decodeAbiParameters,decodeFunctionData,type Address} from "viem";
import {describe,expect,it} from "vitest";
import {BRIDGE,BSC_ASSETS,STARGATE_ABI,recipientWord} from "./bscBridge";
import {buildPartnerDeposit,type PartnerDepositInput} from "./bscDepositCalldata";
import {ALICE,fixtureBindings} from "@/test/fixtures/bscBridge";
const input=():PartnerDepositInput=>({asset:"USDT",sender:ALICE,recipient:ALICE,amountBscLD:100n*10n**18n,minimumStargateBscLD:99n*10n**18n,minimumEthereumShares:90n*10n**24n,minimumEthereumUsdc:98n*10n**6n,ethereumComposeValueWei:1234n,quotedBscNativeFee:5678n});
describe("partner deposit calldata is separate from public market buy",()=>{
  it("encodes the actual deposit composer, sender refund and three-word deposit payload",()=>{
    const b=fixtureBindings(),i=input();const out=buildPartnerDeposit(b,i);
    expect(out.to).toBe(BSC_ASSETS.USDT.pool);expect(out.chainId).toBe(56);expect(out.value).toBe(5678n);
    const d=decodeFunctionData({abi:STARGATE_ABI,data:out.data});expect(d.functionName).toBe("send");
    if(d.functionName!=="send")throw new Error("not send");expect(d.args[0].to).toBe(recipientWord(b.depositComposer));expect(d.args[0].to).not.toBe(recipientWord(b.buyComposer));expect(d.args[2]).toBe(ALICE);
    expect(decodeAbiParameters([{type:"bytes32"},{type:"uint256"},{type:"uint256"}],out.send.composeMsg)).toEqual([recipientWord(ALICE),i.minimumEthereumShares,i.minimumEthereumUsdc]);
  });
  it("allows an explicitly named distinct beneficiary without changing the source allowlist identity",()=>{
    const b=fixtureBindings();const out=buildPartnerDeposit(b,{...input(),recipient:b.oft});expect(out.from).toBe(ALICE);expect(out.send.composeMsg.slice(2,66)).toBe(recipientWord(b.oft).slice(2));
  });
  it.each([0n,1n,-1n,(1n<<64n)*BRIDGE.sourceDust])("rejects an unsupported source amount %s",amount=>expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),amountBscLD:amount})).toThrow());
  it.each([0n,1n,-1n,1n<<256n])("rejects an invalid source minimum %s",minimum=>expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),minimumStargateBscLD:minimum})).toThrow());
  it("refuses aliases, zero funding and share dust",()=>{
    expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),recipient:`0x01${"00".repeat(31)}` as Address})).toThrow();
    expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),ethereumComposeValueWei:0n})).toThrow();
    expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),minimumEthereumShares:1n})).toThrow();
  });
  it("rejects an unsupported partner asset instead of building a transaction",()=>{
    expect(()=>buildPartnerDeposit(fixtureBindings(),{...input(),asset:"DAI" as PartnerDepositInput["asset"]})).toThrow(/Unsupported partner asset/);
  });
});
