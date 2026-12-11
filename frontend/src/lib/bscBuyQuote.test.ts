import {decodeAbiParameters, zeroAddress, type Hex} from "viem";
import {describe,expect,it} from "vitest";
import {BRIDGE, BSC_ASSETS, buyPayload, type BridgeBindings} from "./bscBridge";
import {BROWSER_MAX_BUY_COMPOSE_VALUE,assertBuyQuoteLive,assertCurrentQuote,bridgeJson,parseBuyInput,parseBuyQuote,prepareBscBuy,type BuyInput} from "./bscBuyQuote";
import {ALICE,NOW,FixtureReader,fixtureBindings} from "@/test/fixtures/bscBridge";

const input=(extra:Partial<BuyInput>={}):BuyInput=>({account:ALICE,asset:"USDC",route:"direct",amount:100n*10n**18n,slippageBps:5n,...extra});
function setup(){const b=fixtureBindings();return {b,e:new FixtureReader(1,b),s:new FixtureReader(56,b)};}
const quote=(x=setup(),i=input(),clock=()=>NOW)=>prepareBscBuy(x.b,i,x.e,x.s,clock);

describe("BSC two-hop quote",()=>{
  it.each(["USDC","USDT"] as const)("quotes %s with correct source/ETH/final decimal units",async asset=>{
    const x=setup();const q=await quote(x,input({asset}));
    expect(q.amountArrivingEthereum).toBe(99_900_000n);
    expect(q.quotedUsdc).toBe(asset==="USDC"?99_900_000n:99_890_010n);
    expect(q.expectedBscShares).toBe(q.expectedShares/10n**6n);
    expect(q.composeValueWei).toBe(2_400n);expect(q.nativeFee).toBe(30_000n);
    expect(q.sourceMinimum).toBe(99_900_000n*10n**12n);
    expect(q.send.dstEid).toBe(30101);expect(q.send.oftCmd).toBe("0x");
    expect(decodeAbiParameters([{type:"uint256"},{type:"bytes32"},{type:"uint256"}],q.send.composeMsg)[2]).toBe(q.minimumShares);
    expect(q.expiresAt).toBe(NOW+30_000);
    expect(x.e.calls.every(c=>c.block===500n)).toBe(true);expect(x.s.calls.every(c=>c.block===600n)).toBe(true);
  });
  it("quotes the market-buy-then-stake route without calling the mint controller",async()=>{
    const x=setup();const q=await quote(x,input({route:"stake"}));expect(q.routeId).toBe(2n);
    expect(x.e.calls.some(c=>c.name==="previewDeposit")).toBe(true);
    expect(x.e.calls.some(c=>c.name==="mint")).toBe(false);
    expect(q.expectedShares).toBe(99_900_000n*10n**18n);
  });
  it("leaves unbridgeable input dust in the source wallet",async()=>{
    const q=await quote(setup(),input({amount:100n*10n**18n+123n}));expect(q.amountIn).toBe(100n*10n**18n);expect(q.sourceDustRemainder).toBe(123n);
  });
  it("funds the more expensive return with a 20% fee buffer rather than adding BNB and ETH units",async()=>{
    const x=setup();x.e.set(x.b.adapter,"quoteSend",{nativeFee:8_000n,lzTokenFee:0n});
    expect((await quote(x)).composeValueWei).toBe(9_600n);
  });
  it("refuses the stake route when sUSDfr maxDeposit cannot accept the quoted USDfr (H-5)",async()=>{
    const x=setup();x.e.set(BRIDGE.vault,"maxDeposit",0n);
    await expect(quote(x,input({route:"stake"}))).rejects.toThrow(/staking is temporarily/i);
  });
  it("serializes all integers without JSON precision loss",async()=>{const q=await quote();expect(JSON.parse(bridgeJson(q)).amountIn).toBe("100000000000000000000");});
  it("round-trips the HTTP quote independently of JSON property order",async()=>{
    const x=setup(),i=input(),q=await quote(x,i);const raw=JSON.parse(bridgeJson(q));raw.send={oftCmd:raw.send.oftCmd,composeMsg:raw.send.composeMsg,extraOptions:raw.send.extraOptions,minAmountLD:raw.send.minAmountLD,amountLD:raw.send.amountLD,to:raw.send.to,dstEid:raw.send.dstEid};
    // The browser adds its own validUntil: its request time plus the lifetime (Corrovera BP-W1-10).
    expect(parseBuyQuote(raw,x.b,i,NOW)).toEqual({...q,validUntil:NOW+30_000});
    // Recovery parses a saved quote by shape and bindings only, with no liveness of its own.
    expect(parseBuyQuote(raw,x.b,i,null)).toEqual(q);
  });

  it.each([
    ["composer pause",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"paused",true),/paused/],
    ["adapter pause",(x:ReturnType<typeof setup>)=>x.e.set(x.b.adapter,"paused",true),/paused/],
    ["OFT pause",(x:ReturnType<typeof setup>)=>x.s.set(x.b.oft,"paused",true),/paused/],
    ["Ethereum block",(x:ReturnType<typeof setup>)=>x.e.set(BRIDGE.compliance,"isJurisdictionBlocked",true),/compliance hold/],
    ["BSC block",(x:ReturnType<typeof setup>)=>x.s.set(x.b.oft,"isBlocked",true),/compliance hold/],
    ["composer KYC",(x:ReturnType<typeof setup>)=>x.e.set(BRIDGE.compliance,"isAllowed",true),/mint allowlist/],
    ["source disabled",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"sourceAllowed",false),/registered buy route/],
    ["route disabled",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"routes",[x.b.directRoute,false,9500]),/registered buy route/],
    ["route target",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"routes",[x.b.stakeRoute,true,9500]),/registered buy route/],
    ["NAV floor drift",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"routes",[x.b.directRoute,true,9400]),/registered buy route/],
    ["asset disabled",(x:ReturnType<typeof setup>)=>x.e.set(x.b.buyComposer,"assets",[BRIDGE.usdc,6,false,zeroAddress,0]),/asset configuration/],
    ["source token",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.pool,"token",BRIDGE.usdc),/source pool/],
    ["source approval semantics",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.pool,"approvalRequired",false),/source pool/],
    ["source decimals",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.token,"decimals",6),/source pool/],
    ["shared precision",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.pool,"sharedDecimals",8),/source pool/],
    ["adapter peer",(x:ReturnType<typeof setup>)=>x.e.set(x.b.adapter,"peers",`0x${"ab".repeat(32)}`),/peer or token/],
    ["OFT peer",(x:ReturnType<typeof setup>)=>x.s.set(x.b.oft,"peers",`0x${"ab".repeat(32)}`),/peer or token/],
    ["adapter token",(x:ReturnType<typeof setup>)=>x.e.set(x.b.adapter,"token",BRIDGE.usdfr),/peer or token/],
    ["OFT decimals",(x:ReturnType<typeof setup>)=>x.s.set(x.b.oft,"decimals",24),/peer or token/],
    ["market key",(x:ReturnType<typeof setup>)=>x.e.set(x.b.directRoute,"poolKey",{currency0:BRIDGE.usdc,currency1:BRIDGE.vault,fee:300,tickSpacing:4,hooks:zeroAddress}),/reviewed pool/],
    ["market stake mode",(x:ReturnType<typeof setup>)=>x.e.set(x.b.directRoute,"stake",true),/reviewed pool/],
    ["wrong manager",(x:ReturnType<typeof setup>)=>x.e.set(x.b.directRoute,"poolManager",zeroAddress),/reviewed pool/],
    ["bad source fee token",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.pool,"quoteSend",{nativeFee:1n,lzTokenFee:1n}),/native-only/],
    ["zero source fee",(x:ReturnType<typeof setup>)=>x.s.set(BSC_ASSETS.USDC.pool,"quoteSend",{nativeFee:0n,lzTokenFee:0n}),/native-only/],
    ["bad return fee token",(x:ReturnType<typeof setup>)=>x.e.set(x.b.adapter,"quoteSend",{nativeFee:1n,lzTokenFee:1n}),/fee token/],
    ["upstream unavailable",(x:ReturnType<typeof setup>)=>x.e.set(x.b.adapter,"paused",new Error("offline")),/offline/],
  ] as const)("refuses %s",async(_name,change,error)=>{const x=setup();change(x);await expect(quote(x)).rejects.toThrow(error);});

  it("refuses missing or changed runtime identity",async()=>{
    const x=setup();x.s.runtime="0x";await expect(quote(x)).rejects.toThrow(/Runtime identity/);
    x.s.runtime="0x6000";await expect(quote(x)).rejects.toThrow(/Runtime identity/);
  });
  it("refuses source and return capacity clipping",async()=>{
    const x=setup();x.s.set(BSC_ASSETS.USDC.pool,"quoteOFT",[{minAmountLD:0n,maxAmountLD:1n},[],{amountSentLD:1n,amountReceivedLD:1n}]);await expect(quote(x)).rejects.toThrow(/complete quoted input/);
    const y=setup();y.e.set(y.b.adapter,"quoteOFT",[{minAmountLD:0n,maxAmountLD:1n},[],{amountSentLD:1n,amountReceivedLD:1n}]);await expect(quote(y)).rejects.toThrow(/insufficient capacity/);
  });
  it("checks the BSC inbound bucket separately from Ethereum outbound capacity",async()=>{
    const x=setup();x.s.set(x.b.oft,"inboundCapacity",[0n,0n]);await expect(quote(x)).rejects.toThrow(/BSC destination/);
  });
  it("refuses Ethereum precision drift instead of silently scaling a different token",async()=>{
    const x=setup();x.e.set(BRIDGE.vault,"decimals",18);await expect(quote(x)).rejects.toThrow(/peer or token/);
    const y=setup();y.e.set(y.b.adapter,"sharedDecimals",8);await expect(quote(y)).rejects.toThrow(/peer or token/);
  });
  it("refuses a USDT quote below its conversion floor",async()=>{
    const x=setup();x.e.set(x.b.v3Quoter,"quoteExactInputSingle",[1n,0n,0,0n]);await expect(quote(x,input({asset:"USDT"}))).rejects.toThrow(/USDT conversion/);
  });
  it("refuses USDT asset-floor drift",async()=>{
    const x=setup();x.e.set(x.b.buyComposer,"assets",[BRIDGE.usdt,6,true,x.b.usdtSwapper,9900]);await expect(quote(x,input({asset:"USDT"}))).rejects.toThrow(/asset configuration/);
  });
  it("refuses the 95% NAV fallback even when user slippage differs",async()=>{
    const x=setup();x.e.set(BRIDGE.v4Quoter,"quoteExactInputSingle",[90n*10n**24n,1n]);await expect(quote(x)).rejects.toThrow(/NAV/);
  });
  it("rejects wrong chain ports, stale/future heads, unmined deployments and reorged anchors",async()=>{
    const x=setup();await expect(prepareBscBuy(x.b,input(),x.s,x.e,()=>NOW)).rejects.toThrow(/networks/);
    x.e.head.timestamp-=91n;await expect(quote(x)).rejects.toThrow(/stale/);
    x.e.head.timestamp=BigInt(NOW/1000)+16n;await expect(quote(x)).rejects.toThrow(/future/);
    x.e.head.timestamp=BigInt(NOW/1000);x.e.head.number=99n;await expect(quote(x)).rejects.toThrow(/deployment/);
    x.e.head.number=500n;x.s.reorg=true;await expect(quote(x)).rejects.toThrow(/block changed/);
  });
  it("does not issue a fresh-looking quote after a slow preparation",async()=>{
    const x=setup();let n=0;await expect(quote(x,input(),()=>NOW+(n++===0?0:30_000))).rejects.toThrow(/too long/);
  });
  it("rejects malformed and zero input before reads",()=>{
    for(const bad of [null,[],{}, {account:ALICE,asset:"DAI",route:"direct",amount:"1",slippageBps:"5"}, {account:ALICE,asset:"USDC",route:"direct",amount:"0",slippageBps:"5"}, {account:ALICE,asset:"USDC",route:"direct",amount:"1000000000000",slippageBps:"0"}])expect(()=>parseBuyInput(bad)).toThrow();
  });
  it("checks current account, amount, chain deployment, minimum and calldata",async()=>{
    const x=setup();const i=input();const q=await quote(x,i);
    expect(()=>assertCurrentQuote(q,x.b,i)).not.toThrow();
    expect(()=>assertCurrentQuote({...q,expiresAt:q.expiresAt+1},x.b,i)).toThrow(/expired/);
    expect(()=>assertCurrentQuote(q,x.b,{...i,amount:i.amount+1n})).toThrow(/changed/);
    expect(()=>assertCurrentQuote(q,x.b,{...i,account:x.b.adapter})).toThrow(/changed/);
    expect(()=>assertCurrentQuote(q,{...x.b,directRouteId:"3"} as BridgeBindings,i)).toThrow(/changed/);
    expect(()=>assertCurrentQuote({...q,minimumShares:1n},x.b,i)).toThrow(/slippage/);
    expect(()=>assertCurrentQuote({...q,send:{...q.send,to:`0x${"ab".repeat(32)}` as Hex}},x.b,i)).toThrow(/does not match/);
  });
  it("refuses a wire quote whose purchase payload differs from the one built here (lens W2 B5)",async()=>{
    const x=setup();const i=input();const q=await quote(x,i);
    for(const composeMsg of [buyPayload(q.routeId,x.b.adapter,q.minimumShares),buyPayload(q.routeId,i.account,q.minimumShares-BRIDGE.shareDust)]){
      const raw=JSON.parse(bridgeJson(q));raw.send.composeMsg=composeMsg;
      expect(()=>parseBuyQuote(raw,x.b,i,NOW)).toThrow(/does not match/);
    }
  });
  it("counts the lifetime on the browser's own clock from its request, whatever the server's clock says (Corrovera BP-W1-10)",async()=>{
    const x=setup();const i=input();const raw=JSON.parse(bridgeJson(await quote(x,i)));
    // A browser 5 seconds slow (asked at NOW - 5,000, answer 2 seconds later) and one 30 seconds fast: both accepted
    // for 30 seconds from their own request, and refused at exactly requestedAt + 30,000.
    for(const requestedAt of [NOW-5_000,NOW+30_000]){
      const parsed=parseBuyQuote(raw,x.b,i,requestedAt,requestedAt+2_000);
      expect(parsed.validUntil).toBe(requestedAt+30_000);
      expect(()=>assertBuyQuoteLive(parsed.validUntil,requestedAt+29_999)).not.toThrow();
      expect(()=>assertBuyQuoteLive(parsed.validUntil,requestedAt+30_000)).toThrow(/expired/);
    }
    expect(()=>parseBuyQuote(raw,x.b,i,NOW,NOW+30_000)).toThrow(/expired/);
    expect(()=>assertBuyQuoteLive(undefined,NOW)).toThrow(/expired/);
    expect(()=>parseBuyQuote({...raw,validUntil:NOW+999_999},x.b,i,NOW)).toThrow(/Invalid quote times/);
  });
  it("refuses compose funding above the browser's 0.05 ETH ceiling and accepts exactly it (owner decision W-D2, BP-W1-02)",async()=>{
    expect(BROWSER_MAX_BUY_COMPOSE_VALUE).toBe(5n*10n**16n);
    const x=setup();x.e.set(x.b.adapter,"quoteSend",{nativeFee:BROWSER_MAX_BUY_COMPOSE_VALUE,lzTokenFee:0n});
    const q=await quote(x);expect(q.composeValueWei).toBe(BROWSER_MAX_BUY_COMPOSE_VALUE);
    const clamped=setup();clamped.e.set(clamped.b.adapter,"quoteSend",{nativeFee:45_000_000_000_000_000n,lzTokenFee:0n});
    expect((await quote(clamped)).composeValueWei).toBe(BROWSER_MAX_BUY_COMPOSE_VALUE);
    const y=setup();y.e.set(y.b.adapter,"quoteSend",{nativeFee:BROWSER_MAX_BUY_COMPOSE_VALUE+1n,lzTokenFee:0n});
    await expect(quote(y)).rejects.toThrow(/more ETH funding on Ethereum than this page will send/);
    // A server that names more is refused in the browser too, before any wallet request.
    const raw=JSON.parse(bridgeJson(q));raw.composeValueWei=(BROWSER_MAX_BUY_COMPOSE_VALUE+1n).toString();
    expect(()=>parseBuyQuote(raw,x.b,input(),NOW)).toThrow(/more ETH funding/);
  });
});
