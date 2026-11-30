import {keccak256} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {BRIDGE,BSC_ASSETS,TESTNET_PROTOCOL_ROLES,bindingId,bridgeContext,parseBindings,sourceAsset,sourceAmountStep,supportedBscAssets} from './bscBridge';
import {bridgeNetworkFor,getBridgeNetwork,TESTNET_ASSETS} from './bscNetworks';
import {bridgeJson,parseBuyInput,parseBuyQuote,prepareBscBuy} from './bscBuyQuote';
import {buildPartnerDeposit} from './bscDepositCalldata';
import {bridgeClients,loadBscBuyConfig,validateBscReadRequest} from './bscBuy.server';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {ALICE,NOW,FixtureReader,fixtureBindings} from '@/test/fixtures/bscBridge';
import {testnetBindings,testnetReaders} from '@/test/fixtures/bscTestnet';

beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','11155111');});
afterEach(()=>vi.unstubAllEnvs());
const input=(route:'direct'|'stake'='direct',amount=100_000_000n)=>({account:ALICE,asset:'USDT' as const,route,amount,slippageBps:5n});
const env=()=>({NEXT_PUBLIC_BSC_BRIDGE_PROFILE:'sepolia-bsc-testnet',NEXT_PUBLIC_CHAIN_ID:'11155111',NEXT_PUBLIC_CROSS_CHAIN_BUY:'true',BSC_BUY_ENABLED:'true',BSC_BUY_DEPLOYMENT_JSON:bridgeJson(testnetBindings()),BSC_BUY_ETHEREUM_RPC_URL:'https://sepolia.invalid',BSC_BUY_BSC_RPC_URL:'https://bsc-testnet.invalid'});

describe('testnet source isolation and explicit bindings',()=>{
  it('quotes the fee of the reviewed deployed swapper, including a 500-tier Sepolia pool',async()=>{
    const x=testnetReaders();x.e.set(x.b.usdtSwapper,'fee',500);
    await prepareBscBuy(x.b,input(),x.e,x.s,()=>NOW);
    const call=x.e.calls.find(c=>c.at.toLowerCase()===x.b.v3Quoter.toLowerCase()&&c.name==='quoteExactInputSingle');
    expect(call?.args[0]).toMatchObject({fee:500,tokenIn:TESTNET_ASSETS.usdt,tokenOut:TESTNET_ASSETS.usdc});
  });
  it('refuses an unconfigured zero swapper fee before requesting a V3 quote',async()=>{
    const x=testnetReaders();x.e.set(x.b.usdtSwapper,'fee',0);
    await expect(prepareBscBuy(x.b,input(),x.e,x.s,()=>NOW)).rejects.toThrow(/swapper fee/);
    expect(x.e.calls.some(c=>c.at.toLowerCase()===x.b.v3Quoter.toLowerCase()&&c.name==='quoteExactInputSingle')).toBe(false);
  });
  it.each(['direct','stake'] as const)('quotes a sorted %s pool when the new token sorts before USDC',async route=>{
    const x=testnetReaders();const out='0x1000000000000000000000000000000000000000';
    if(route==='direct')x.b.protocol!.vault=out;else x.b.protocol!.usdfr=out;
    const target=route==='direct'?x.b.directRoute:x.b.stakeRoute;
    x.e.set(target,'poolKey',{currency0:out,currency1:TESTNET_ASSETS.usdc,fee:375,tickSpacing:4,hooks:'0x0000000000000000000000000000000000000000'});
    const quote=await prepareBscBuy(x.b,input(route),x.e,x.s,()=>NOW);
    expect(quote.minimumShares).toBeGreaterThan(0n);
    const call=x.e.calls.find(c=>c.at.toLowerCase()===x.b.protocol!.v4Quoter.toLowerCase()&&c.name==='quoteExactInputSingle');
    expect(call?.args[0]).toMatchObject({zeroForOne:false,poolKey:{currency0:out,currency1:TESTNET_ASSETS.usdc}});
  });
  it('keeps legacy mainnet binding identity and metadata unchanged',()=>{
    const b=fixtureBindings();expect(Object.keys(b)).not.toContain('profile');
    expect(parseBindings({...b,profile:'ethereum-bsc-mainnet'},bridgeNetworkFor('ethereum-bsc-mainnet'))).toEqual(b);
    expect(bindingId(b)).not.toBe(bindingId(testnetBindings()));
    expect(BRIDGE.ethereumEid).toBe(30101);expect(BSC_ASSETS.USDT.decimals).toBe(18);
    expect(bridgeNetworkFor(undefined).bscChainId).toBe(56);expect(bridgeNetworkFor('').ethereumChainId).toBe(1);
    expect(()=>bridgeNetworkFor(null)).toThrow(/Unknown/);expect(()=>bridgeNetworkFor('typo')).toThrow(/Unknown/);
  });
  it('never fills absent testnet USDC from mainnet',()=>{
    expect(supportedBscAssets()).toEqual(['USDT']);expect(sourceAsset('USDT').decimals).toBe(6);expect(sourceAmountStep('USDT')).toBe(1n);
    expect(()=>sourceAsset('USDC')).toThrow(/Unsupported/);
    expect(()=>parseBuyInput({...input(),asset:'USDC',amount:'1000000',slippageBps:'5'})).toThrow(/Unsupported/);
  });
  it('refuses missing, wrong-profile, overlapping and mainnet protocol bindings',()=>{
    const b=testnetBindings(),n=getBridgeNetwork();
    for(const value of [{...b,profile:undefined},{...b,protocol:null},{...b,protocolCodeHashes:null},{...b,profile:'ethereum-bsc-mainnet'},{...b,protocol:{...b.protocol,vault:b.adapter}},{...b,protocol:{...b.protocol,vault:BRIDGE.vault}}])expect(()=>parseBindings(value,n)).toThrow();
    for(const role of TESTNET_PROTOCOL_ROLES){expect(()=>parseBindings({...b,protocol:{...b.protocol,[role]:'0x'+'00'.repeat(20)}},n)).toThrow();expect(()=>parseBindings({...b,protocolCodeHashes:{...b.protocolCodeHashes,[role]:'0x12'}},n)).toThrow();}
    expect(()=>bridgeContext(fixtureBindings())).toThrow(/unavailable/);
    expect(()=>bridgeContext(b,bridgeNetworkFor(undefined))).toThrow(/another network/);
    expect(()=>parseBindings(b,bridgeNetworkFor(undefined))).toThrow(/another network/);
  });
  it('requires both flags, correct core chain and complete bindings',()=>{
    for(const change of [{NEXT_PUBLIC_CROSS_CHAIN_BUY:'false'},{BSC_BUY_ENABLED:'false'},{NEXT_PUBLIC_CHAIN_ID:'1'},{BSC_BUY_DEPLOYMENT_JSON:'null'},{BSC_BUY_DEPLOYMENT_JSON:undefined},{NEXT_PUBLIC_BSC_BRIDGE_PROFILE:undefined}])expect(()=>loadBscBuyConfig({...env(),...change})).toThrow();
    const c=loadBscBuyConfig(env()),clients=bridgeClients(c);expect(clients.ethereum.chain.id).toBe(11155111);expect(clients.bsc.chain.id).toBe(97);
    const call=(to:string)=>({method:'eth_call',params:[{to,data:'0x12345678'},'latest']});
    expect(validateBscReadRequest(call(TESTNET_ASSETS.USDT.token),c.bindings).method).toBe('eth_call');
    for(const to of [BSC_ASSETS.USDT.token,BSC_ASSETS.USDC.pool,BRIDGE.vault])expect(()=>validateBscReadRequest(call(to),c.bindings)).toThrow();
  });
  // Owner decision W-D5 (a), Corrovera BP-W2-08: the proof-of-reserve relay is removed from every profile, so no
  // reserve proof can be requested for a testnet deployment either (its old case here asserted that refusal).
  it('has no proof-of-reserve route or loader in any profile',()=>{
    expect(existsSync(resolve(process.cwd(),'src/app/api/bsc/proof-of-reserve'))).toBe(false);
    expect(existsSync(resolve(process.cwd(),'src/lib/bscProof.server.ts'))).toBe(false);
    expect(existsSync(resolve(process.cwd(),'src/lib/bscProof.ts'))).toBe(false);
  });
});
describe('six-decimal USDT quotation with unchanged share economics',()=>{
  it.each(['direct','stake'] as const)('quotes and decodes the %s route in testnet units',async route=>{
    const x=testnetReaders(),i=input(route),q=await prepareBscBuy(x.b,i,x.e,x.s,()=>NOW);
    expect(q.amountIn).toBe(100_000_000n);expect(q.sourceMinimum).toBe(99_900_000n);expect(q.amountArrivingEthereum).toBe(99_900_000n);expect(q.quotedUsdc).toBe(99_890_010n);
    expect(q.expectedShares).toBe(99_890_010n*10n**18n);expect(q.expectedBscShares).toBe(q.expectedShares/10n**6n);expect(q.sourceDustRemainder).toBe(0n);expect(q.estimatedRefundBscAmount).toBe(99_800_100n);
    expect(q.send.dstEid).toBe(40161);expect(parseBuyQuote(JSON.parse(bridgeJson(q)),x.b,i,NOW)).toEqual({...q,validUntil:NOW+30_000});
    expect(x.e.calls.find(c=>c.name==='sourceAllowed')?.args).toEqual([40102]);expect(x.s.calls.find(c=>c.name==='peers')?.args).toEqual([40161]);
    expect(x.e.calls.filter(c=>c.name==='quoteSend').every(c=>(c.args[0] as {dstEid:number}).dstEid===40102)).toBe(true);
    expect(x.e.calls.some(c=>c.at.toLowerCase()===BRIDGE.vault.toLowerCase())).toBe(false);
  });
  it('accepts one smallest source unit and rejects zero and uint64 overflow before reads',()=>{
    const parse=(amount:string)=>parseBuyInput({...input(),amount,slippageBps:'5'});
    expect(parse('1').amount).toBe(1n);expect(parse(((1n<<64n)-1n).toString()).amount).toBe((1n<<64n)-1n);
    for(const amount of ['0',(1n<<64n).toString(),'-1','1.1'])expect(()=>parse(amount)).toThrow();
  });
  it('keeps exact integer source conversion across 10000 deterministic quantities',()=>{
    let n=17n;for(let k=0;k<10_000;k++){n=(n*48271n)%2147483647n;const amount=n+1n;const parsed=parseBuyInput({...input(),amount:amount.toString(),slippageBps:'5'});expect(parsed.amount/sourceAmountStep('USDT')).toBe(amount);}
  });
  it.each(TESTNET_PROTOCOL_ROLES)('rejects a changed %s runtime before contract reads',async role=>{
    const x=testnetReaders();vi.spyOn(x.e,'code').mockImplementation(async at=>at.toLowerCase()===x.b.protocol![role].toLowerCase()?'0x6000':'0x6001600055');
    await expect(prepareBscBuy(x.b,input(),x.e,x.s,()=>NOW)).rejects.toThrow(`Runtime identity changed: ${role}`);expect(x.e.calls).toHaveLength(0);
  });
  it('rejects mainnet ports, source18 precision and mainnet EIDs in a wire quote',async()=>{
    const x=testnetReaders(),i=input();await expect(prepareBscBuy(x.b,i,new FixtureReader(1,x.b),new FixtureReader(56,x.b),()=>NOW)).rejects.toThrow(/networks/);
    x.s.set(TESTNET_ASSETS.USDT.token,'decimals',18);await expect(prepareBscBuy(x.b,i,x.e,x.s,()=>NOW)).rejects.toThrow(/precision/);x.s.overrides.clear();
    const q=await prepareBscBuy(x.b,i,x.e,x.s,()=>NOW),raw=JSON.parse(bridgeJson(q));raw.send.dstEid=30101;expect(()=>parseBuyQuote(raw,x.b,i,NOW)).toThrow(/calldata/);
    raw.send.dstEid=40161;raw.amountArrivingEthereum='1';expect(()=>parseBuyQuote(raw,x.b,i,NOW)).toThrow(/amount quote/);
  });
  it('builds only unsigned partner calldata on chain97 with six-decimal source amounts',()=>{
    const x=testnetBindings(),i={asset:'USDT' as const,sender:ALICE,recipient:ALICE,amountBscLD:1_000_001n,minimumStargateBscLD:999_999n,minimumEthereumShares:10n**18n,minimumEthereumUsdc:1n,ethereumComposeValueWei:100n,quotedBscNativeFee:200n};
    const p=buildPartnerDeposit(x,i);expect(p.chainId).toBe(97);expect(p.to).toBe(TESTNET_ASSETS.USDT.pool);expect(p.send.dstEid).toBe(40161);expect(p.send.amountLD).toBe(1_000_001n);expect(keccak256(p.data)).toMatch(/^0x/);
    expect(()=>buildPartnerDeposit(x,{...i,asset:'USDC'})).toThrow(/Unsupported partner/);
  });
});
