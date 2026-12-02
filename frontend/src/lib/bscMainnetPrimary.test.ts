import {decodeAbiParameters,keccak256,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {depositPayload,recipientWord,sourceAsset,bindingId} from './bscBridge';
import {bridgeJson,parseBuyQuote} from './bscBuyQuote';
import {prepareBscPrimaryMint} from './bscPrimaryQuote';
import {PRIMARY_CORE_ROLES,primaryMintBuildEnabled,primaryUsdcMinimum} from './bscPrimaryPolicy';
import {browserBscJournal,recoverIntentQuote,isIntentBlocking,type BscIntent} from './bscBuyWallet';
import {mainnetPrimaryFixture,mainnetPrimaryInput,NOW,ALICE} from '@/test/fixtures/bscMainnetPrimary';
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','ethereum-bsc-mainnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','1');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_MINT','true');vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','true');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH',mainnetPrimaryFixture().policyHash);});
afterEach(()=>vi.unstubAllEnvs());
type Fixture=ReturnType<typeof mainnetPrimaryFixture>;
const quote=(x=mainnetPrimaryFixture(),input=mainnetPrimaryInput())=>prepareBscPrimaryMint(x.b,input,x.e,x.s,x.policy,()=>NOW);
describe('explicit mainnet primary preparation',()=>{
 it('requires its dedicated mainnet opt-in; the older testnet flag cannot enable mainnet',async()=>{vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','false');expect(primaryMintBuildEnabled()).toBe(false);await expect(quote()).rejects.toThrow(/unavailable/);});
 it.each(['11155111','56','97','31337'])('refuses primary chain %s',async chain=>{vi.stubEnv('NEXT_PUBLIC_CHAIN_ID',chain);expect(primaryMintBuildEnabled()).toBe(false);await expect(quote()).rejects.toThrow(/unavailable/);});
 it.each(['USDC','USDT'] as const)('quotes %s through real mainnet precision, exact composer, policy and payload',async asset=>{
  const x=mainnetPrimaryFixture(),i=mainnetPrimaryInput(asset,50_000_000_000_000_123n),q=await quote(x,i);
  expect(q.amountIn).toBe(50_000_000_000_000_000n);expect(q.sourceDustRemainder).toBe(123n);
  expect(q.amountArrivingEthereum).toBe(49_950n);expect(q.sourceMinimum).toBe(49_950n*10n**12n);
  expect(q.quotedUsdc).toBe(asset==='USDC'?49_950n:49_945n);
  expect(q.estimatedRefundBscAmount).toBe(49_900n*10n**12n);
  expect(q.expectedShares).toBe(q.quotedUsdc*10n**18n);expect(q.send.to).toBe(recipientWord(x.b.depositComposer));
  expect(decodeAbiParameters([{type:'bytes32'},{type:'uint256'},{type:'uint256'}],q.send.composeMsg)).toEqual([recipientWord(ALICE),q.minimumShares,primaryUsdcMinimum(q.quotedUsdc,5n)]);
  expect(x.e.calls.some(c=>c.name==='quoteExactInputSingle')).toBe(asset==='USDT');expect(x.e.calls.some(c=>c.name==='routes'||c.name==='poolKey')).toBe(false);
  expect(parseBuyQuote(JSON.parse(bridgeJson(q)),x.b,i,NOW)).toEqual({...q,validUntil:NOW+30_000});
  // Corrovera BP-W1-02: a USDC mint's quoted USDC is exactly what arrives; its USDC minimum follows from it. A server
  // that names less (with a payload rebuilt to match) is refused in the browser. A USDT mint converts, so it differs.
  if(asset==='USDC'){
   const raw=JSON.parse(bridgeJson(q));raw.quotedUsdc=(q.quotedUsdc-1n).toString();raw.send.composeMsg=depositPayload(ALICE,q.minimumShares,primaryUsdcMinimum(q.quotedUsdc-1n,5n));
   expect(()=>parseBuyQuote(raw,x.b,i,NOW)).toThrow(/amount quote/);
  }else expect(q.quotedUsdc).not.toBe(q.amountArrivingEthereum);
 });
 it.each(PRIMARY_CORE_ROLES)('fails closed if %s proxy identity changes',async role=>{const x=mainnetPrimaryFixture();vi.spyOn(x.e,'code').mockImplementation(async at=>at.toLowerCase()===x.policy.core[role].address.toLowerCase()?'0x6000':'0x6001600055');await expect(quote(x)).rejects.toThrow(/implementation/);});
 it.each([
  ['backing deficit',(x:Fixture)=>x.e.set(x.policy.core.controller.address,'backingDeficit',1n)],
  ['custody shortfall',(x:Fixture)=>x.e.set(x.policy.core.reserves.address,'idleCustodyShortfall',1n)],
  ['controller pause',(x:Fixture)=>x.e.set(x.policy.core.controller.address,'paused',true)],
  ['missing sender permission',(x:Fixture)=>x.e.set(x.b.depositComposer,'senderAllowed',false)],
  ['wallet KYC',(x:Fixture)=>x.e.set(x.ctx.compliance,'isAllowed',false)],
  ['compliance hold',(x:Fixture)=>x.e.set(x.ctx.compliance,'isJurisdictionBlocked',true)],
  ['BSC sanctions',(x:Fixture)=>x.s.set(x.b.oft,'isBlocked',true)],
  ['six-decimal source substitution',(x:Fixture)=>x.s.set(sourceAsset('USDC').token,'decimals',6)],
  ['USDC swapper substitution',(x:Fixture)=>x.e.set(x.b.depositComposer,'assets',[x.ctx.usdc,6,true,x.b.usdtSwapper,0])],
  ['nonzero USDC conversion floor',(x:Fixture)=>x.e.set(x.b.depositComposer,'assets',[x.ctx.usdc,6,true,'0x0000000000000000000000000000000000000000',9950])],
 ]as const)('refuses %s',async(_name,change)=>{const x=mainnetPrimaryFixture();change(x);await expect(quote(x)).rejects.toThrow();});
 it('refuses dirty implementation slots, stale heads and wrong profile bindings',async()=>{
  const x=mainnetPrimaryFixture();x.e.slotOverride=('0x01'+'00'.repeat(11)+x.policy.core.controller.implementation.slice(2))as Hex;await expect(quote(x)).rejects.toThrow(/implementation/);
  x.e.slotOverride=undefined;x.e.head.timestamp-=91n;await expect(quote(x)).rejects.toThrow(/stale/);x.e.head.timestamp+=91n;
  x.b.profile='sepolia-bsc-testnet';await expect(quote(x)).rejects.toThrow(/profile/);
 });
 it('rejects the testnet USDT fee tier in a mainnet quote',async()=>{const x=mainnetPrimaryFixture();x.e.set(x.b.usdtSwapper,'fee',500);await expect(quote(x,mainnetPrimaryInput('USDT'))).rejects.toThrow(/fee changed/);});
 it('never accepts fractional shared units reported by the source pool',async()=>{const x=mainnetPrimaryFixture();x.s.set(sourceAsset('USDC').pool,'quoteOFT',[{minAmountLD:0n,maxAmountLD:10n**40n},[],{amountSentLD:mainnetPrimaryInput().amount,amountReceivedLD:49_950n*10n**12n+1n}]);await expect(quote(x)).rejects.toThrow(/Stargate/);});
 it('retains mainnet mint evidence in history and can recover its exact quote after reload',async()=>{
  const x=mainnetPrimaryFixture(),q=await quote(x),values=new Map<string,string>(),storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v);}};
  const journal=browserBscJournal(storage,x.b,ALICE),sourceHash=keccak256('0x1234');
  const intent:BscIntent={version:1,binding:bindingId(x.b),account:ALICE,asset:q.asset,route:'mint',phase:'submitted',quote:JSON.parse(bridgeJson(q)),slippageBps:'5',createdAt:NOW,sourceHash};
  journal.save(intent);expect(recoverIntentQuote(journal.load()!,x.b)).toEqual(q);journal.moveToHistory(sourceHash);
  const reloaded=browserBscJournal(storage,x.b,ALICE);expect(isIntentBlocking(reloaded.load())).toBe(false);expect(reloaded.load()?.trackingOnly).toBe(true);expect(reloaded.history()).toHaveLength(1);expect(recoverIntentQuote(reloaded.history()[0],x.b)).toEqual(q);
 });
});
