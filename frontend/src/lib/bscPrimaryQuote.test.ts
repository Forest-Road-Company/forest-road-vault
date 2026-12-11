import {decodeAbiParameters,keccak256,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {recipientWord,sourceAsset} from './bscBridge';
import {assertCurrentQuote,bridgeJson,parseBuyQuote,prepareBscBuy} from './bscBuyQuote';
import {prepareBscPrimaryMint} from './bscPrimaryQuote';
import {parsePrimaryPolicy,primaryMintBuildEnabled,primaryPolicyHash,primaryUsdcMinimum,PRIMARY_CORE_ROLES} from './bscPrimaryPolicy';
import {NOW,primaryFixture,primaryInput} from '@/test/fixtures/bscPrimary';

beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','sepolia-bsc-testnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','11155111');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','true');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH',primaryFixture().policyHash);});
afterEach(()=>vi.unstubAllEnvs());
type Fixture=ReturnType<typeof primaryFixture>;
const quote=(x=primaryFixture(),clock=()=>NOW)=>prepareBscPrimaryMint(x.b,primaryInput(),x.e,x.s,x.policy,clock);

describe('allowlisted BSC primary quote',()=>{
  it('quotes issuance at par after stablecoin conversion and binds the primary composer',async()=>{
    const x=primaryFixture(),q=await quote(x);
    expect(q.route).toBe('mint');expect(q.routeId).toBe(0n);expect(q.primaryPolicyHash).toBe(x.policyHash);
    expect(q.send.to).toBe(recipientWord(x.b.depositComposer));
    expect(q.expectedShares).toBe(q.quotedUsdc*10n**18n);
    expect(decodeAbiParameters([{type:'bytes32'},{type:'uint256'},{type:'uint256'}],q.send.composeMsg)).toEqual([recipientWord(q.account),q.minimumShares,primaryUsdcMinimum(q.quotedUsdc,5n)]);
    expect(x.e.calls.some(c=>c.name==='requireAccrualFresh')).toBe(true);
    expect(x.e.calls.some(c=>c.name==='poolKey'||c.name==='routes')).toBe(false);
    expect(parseBuyQuote(JSON.parse(bridgeJson(q)),x.b,primaryInput(),NOW)).toEqual({...q,validUntil:NOW+30_000});
  });
  it('does not dispatch primary input through the public market quote',async()=>{const x=primaryFixture();await expect(prepareBscBuy(x.b,primaryInput(),x.e,x.s,()=>NOW)).rejects.toThrow(/primary/i);});
  it.each([
    ['core pause',(x:Fixture)=>x.e.set(x.policy.core.controller.address,'paused',true),/paused/],
    ['reserve pause',(x:Fixture)=>x.e.set(x.policy.core.reserves.address,'paused',true),/paused/],
    ['composer pause',(x:Fixture)=>x.e.set(x.b.depositComposer,'paused',true),/paused/],
    ['adapter pause',(x:Fixture)=>x.e.set(x.b.adapter,'paused',true),/paused/],
    ['OFT pause',(x:Fixture)=>x.s.set(x.b.oft,'paused',true),/paused/],
    ['global source gate',(x:Fixture)=>x.e.set(x.b.depositComposer,'sourceAllowed',false),/allowlisted/],
    ['source sender gate',(x:Fixture)=>x.e.set(x.b.depositComposer,'senderAllowed',false),/allowlisted/],
    ['KYC',(x:Fixture)=>x.e.set(x.ctx.compliance,'isAllowed',false),/allowlisted/],
    ['Sepolia hold',(x:Fixture)=>x.e.set(x.ctx.compliance,'isJurisdictionBlocked',true),/hold/],
    ['BSC hold',(x:Fixture)=>x.s.set(x.b.oft,'isBlocked',true),/hold/],
    ['one wei deficit',(x:Fixture)=>x.e.set(x.policy.core.controller.address,'backingDeficit',1n),/deficit/],
    ['one wei custody shortfall',(x:Fixture)=>x.e.set(x.policy.core.reserves.address,'idleCustodyShortfall',1n),/custody/i],
    ['controller binding',(x:Fixture)=>x.e.set(x.b.depositComposer,'controller',x.b.adapter),/modules/],
    ['controller modules',(x:Fixture)=>x.e.set(x.policy.core.controller.address,'modules',[x.ctx.usdfr,x.ctx.compliance,x.b.adapter]),/modules/],
    ['reserve collateral',(x:Fixture)=>x.e.set(x.policy.core.reserves.address,'usdc',x.ctx.usdt),/modules/],
    ['vault collateral',(x:Fixture)=>x.e.set(x.ctx.vault,'asset',x.ctx.usdc),/modules/],
    ['asset disabled',(x:Fixture)=>x.e.set(x.b.depositComposer,'assets',[x.ctx.usdt,6,false,x.b.usdtSwapper,9950]),/conversion/],
    ['asset floor',(x:Fixture)=>x.e.set(x.b.depositComposer,'assets',[x.ctx.usdt,6,true,x.b.usdtSwapper,9900]),/conversion/],
    ['fee tier',(x:Fixture)=>x.e.set(x.b.usdtSwapper,'fee',100),/fee changed/],
    ['poor conversion',(x:Fixture)=>x.e.set(x.b.v3Quoter,'quoteExactInputSingle',[1n,0n,0,0n]),/conversion/],
    ['BSC capacity',(x:Fixture)=>x.s.set(x.b.oft,'inboundCapacity',[0n,0n]),/capacity/],
    ['source precision',(x:Fixture)=>x.s.set(sourceAsset('USDT').token,'decimals',18),/precision/],
    ['share precision',(x:Fixture)=>x.e.set(x.ctx.vault,'decimals',18),/binding/],
    ['peer',(x:Fixture)=>x.e.set(x.b.adapter,'peers',`0x${'ff'.repeat(32)}`),/binding/],
    ['unfresh accrual',(x:Fixture)=>x.e.set(x.policy.core.reserves.address,'requireAccrualFresh',new Error('AccrualNotFresh')),/AccrualNotFresh/],
    ['source fee token',(x:Fixture)=>x.s.set(sourceAsset('USDT').pool,'quoteSend',{nativeFee:1n,lzTokenFee:1n}),/native-only/],
    ['return fee token',(x:Fixture)=>x.e.set(x.b.adapter,'quoteSend',{nativeFee:1n,lzTokenFee:1n}),/fee token/],
  ] as const)('fails closed on %s',async(_name,change,message)=>{const x=primaryFixture();change(x);await expect(quote(x)).rejects.toThrow(message);});
  it.each(PRIMARY_CORE_ROLES)('refuses changed %s proxy runtime',async role=>{const x=primaryFixture();vi.spyOn(x.e,'code').mockImplementation(async at=>at.toLowerCase()===x.policy.core[role].address.toLowerCase()?'0x6000':'0x6001600055');await expect(quote(x)).rejects.toThrow(/implementation/);});
  it('checks the full implementation word, including dirty upper bits',async()=>{const x=primaryFixture();x.e.slotOverride=('0x01'+'00'.repeat(11)+x.policy.core.controller.implementation.slice(2)) as Hex;await expect(quote(x)).rejects.toThrow(/implementation/);});
  it('refuses an implementation runtime change independently of the proxy',async()=>{const x=primaryFixture();vi.spyOn(x.e,'code').mockImplementation(async at=>at.toLowerCase()===x.policy.core.reserves.implementation.toLowerCase()?'0x6000':'0x6001600055');await expect(quote(x)).rejects.toThrow(/implementation/);});
  it('requires an explicit testnet build flag and reviewed primary hash',async()=>{const x=primaryFixture();vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','false');expect(primaryMintBuildEnabled()).toBe(false);await expect(quote(x)).rejects.toThrow(/unavailable/);vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','true');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH',keccak256('0x'));await expect(quote(x)).rejects.toThrow(/policy/);});
  it('refuses missing policy or storage capabilities',async()=>{const x=primaryFixture();await expect(prepareBscPrimaryMint(x.b,primaryInput(),x.e,x.s,undefined,()=>NOW)).rejects.toThrow(/unavailable/);Object.assign(x.e,{storage:undefined});await expect(quote(x)).rejects.toThrow(/implementation reads/);});
  it('rejects stale heads, reorgs and an overlong preparation',async()=>{const x=primaryFixture();x.e.head.timestamp-=91n;await expect(quote(x)).rejects.toThrow(/stale/);x.e.head.timestamp+=91n;x.s.reorg=true;await expect(quote(x)).rejects.toThrow(/block changed/);x.s.reorg=false;let n=0;await expect(quote(x,()=>NOW+(n++?30_000:0))).rejects.toThrow(/too long/);});
  it('rejects edited primary policy, payload, minimum and expiry in the wire quote',async()=>{const x=primaryFixture(),q=await quote(x);for(const change of [{primaryPolicyHash:keccak256('0x')},{minimumShares:1n},{send:{...q.send,to:recipientWord(x.b.buyComposer)}}])expect(()=>parseBuyQuote(JSON.parse(bridgeJson({...q,...change})),x.b,primaryInput(),NOW)).toThrow();expect(()=>parseBuyQuote(JSON.parse(bridgeJson(q)),x.b,primaryInput(),NOW,NOW+30_000)).toThrow(/expired/);expect(()=>assertCurrentQuote({...q,expiresAt:q.expiresAt-1},x.b,primaryInput())).toThrow(/expired/);});
  it('validates policy shape, uniqueness and the ABI-encoded hash',()=>{const x=primaryFixture();expect(primaryPolicyHash(parsePrimaryPolicy(x.policy))).toBe(x.policyHash);for(const raw of [null,{}, {...x.policy,version:2},{...x.policy,core:{...x.policy.core,reserves:x.policy.core.controller}}])expect(()=>parsePrimaryPolicy(raw)).toThrow();expect(primaryPolicyHash({...x.policy,core:{...x.policy.core,controller:{...x.policy.core.controller,implementationHash:keccak256('0x')}}})).not.toBe(x.policyHash);});
  it('rejects missing policy members and a valid-shaped but unreviewed policy',()=>{const x=primaryFixture();expect(()=>parsePrimaryPolicy({...x.policy,core:{...x.policy.core,controller:undefined}})).toThrow(/missing/);expect(()=>parsePrimaryPolicy({...x.policy,core:{...x.policy.core,controller:{...x.policy.core.controller,implementationHash:keccak256('0x')}}})).toThrow(/reviewed build/);});
  it('funds the return with a 20% fee buffer when it is more expensive than the stablecoin refund',async()=>{const x=primaryFixture();x.e.set(x.b.adapter,'quoteSend',{nativeFee:8000n,lzTokenFee:0n});expect((await quote(x)).composeValueWei).toBe(9600n);});
  it('refuses primary mint when sUSDfr maxDeposit cannot accept the quoted deposit (H-5)',async()=>{const x=primaryFixture();x.e.set(x.ctx.vault,'maxDeposit',0n);await expect(quote(x)).rejects.toThrow(/staking is temporarily/i);});
  it('propagates RPC transport failures on requireAccrualFresh without mislabelling them as AccrualNotFresh (R1-MED-1)',async()=>{const x=primaryFixture();x.e.set(x.policy.core.reserves.address,'requireAccrualFresh',new Error('provider timeout'));await expect(quote(x)).rejects.toThrow(/provider timeout/);});
  it('ceil-rounds the USDC floor across 10000 integer boundary cases',()=>{for(let n=1n;n<=10000n;n++){const bps=5n+n%296n,v=n*999983n,f=primaryUsdcMinimum(v,bps);expect(f*10000n).toBeGreaterThanOrEqual(v*(10000n-bps));expect((f-1n)*10000n).toBeLessThan(v*(10000n-bps));}for(const args of [[0n,5n],[1n,4n],[1n,301n]])expect(()=>primaryUsdcMinimum(args[0],args[1])).toThrow();});
});
