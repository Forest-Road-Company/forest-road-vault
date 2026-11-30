import {decodeFunctionData,type Hex} from 'viem';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {STARGATE_ABI,recipientWord,sourceAsset} from './bscBridge';
import {prepareBscPrimaryMint} from './bscPrimaryQuote';
import {browserBscJournal,recoverIntentQuote,submitBscBuy,type BscWalletPort} from './bscBuyWallet';
import {mainnetPrimaryFixture as primaryFixture,mainnetPrimaryInput as primaryInput,ALICE,NOW} from '@/test/fixtures/bscMainnetPrimary';
import {browserQuote} from '@/test/fixtures/bscBridge';
const TX=`0x${'ab'.repeat(32)}` as Hex;
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_BSC_BRIDGE_PROFILE','ethereum-bsc-mainnet');vi.stubEnv('NEXT_PUBLIC_CHAIN_ID','1');vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','true');vi.stubEnv('NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH',primaryFixture().policyHash);});
afterEach(()=>vi.unstubAllEnvs());
async function setup(){
 const x=primaryFixture(),input=primaryInput(),quote=browserQuote(await prepareBscPrimaryMint(x.b,input,x.e,x.s,x.policy,()=>NOW)),storage=new Map<string,string>();
 const journal=browserBscJournal({getItem:k=>storage.get(k)??null,setItem:(k,v)=>{storage.set(k,v);}},x.b,ALICE),dispatch=vi.fn().mockResolvedValue(TX);
 const port:BscWalletPort={nonce:vi.fn().mockResolvedValue(7n),assertAccountAndChain:vi.fn().mockResolvedValue(undefined),assertAligned:vi.fn().mockResolvedValue(undefined),tokenBalance:vi.fn().mockResolvedValue(input.amount),nativeBalance:vi.fn().mockResolvedValue(10n**18n),allowance:vi.fn().mockResolvedValue(input.amount),simulate:vi.fn().mockResolvedValue(undefined),send:vi.fn(async(to,data,value,before)=>{before();return dispatch(to,data,value);}),waitApproval:vi.fn().mockResolvedValue(true)};
 return {bindings:x.b,input,quote,port,journal,dispatch,isCurrent:()=>true,clock:()=>NOW};
}
describe('primary wallet handoff and recovery',()=>{
 it('simulates and submits exactly one Stargate send with the primary payload',async()=>{const x=await setup();await submitBscBuy(x);expect(x.dispatch).toHaveBeenCalledTimes(1);expect(x.dispatch.mock.calls[0][0]).toBe(sourceAsset('USDC').pool);const decoded=decodeFunctionData({abi:STARGATE_ABI,data:x.dispatch.mock.calls[0][1]});expect(decoded.functionName).toBe('send');if(decoded.functionName!=='send')throw new Error('Unexpected source call');expect(decoded.args[0].to).toBe(recipientWord(x.bindings.depositComposer));expect(x.journal.load()).toMatchObject({route:'mint',phase:'submitted',sourceHash:TX});});
 it('shares the global intent barrier with public market purchases',async()=>{const x=await setup();await submitBscBuy(x);await expect(submitBscBuy({...x,input:{...x.input,route:'direct'}})).rejects.toThrow(/earlier bridge intent/);expect(x.dispatch).toHaveBeenCalledTimes(1);});
 it('stops if the primary build gate closes during simulation',async()=>{const x=await setup();vi.mocked(x.port.simulate).mockImplementation(async()=>{vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','false');});await expect(submitBscBuy(x)).rejects.toThrow(/disabled/);expect(x.dispatch).not.toHaveBeenCalled();expect(x.journal.load()?.phase).toBe('stopped');});
 it('retains an ambiguous primary handoff and does not resend it',async()=>{const x=await setup();x.dispatch.mockRejectedValue(new Error('disconnected'));await expect(submitBscBuy(x)).rejects.toThrow();expect(x.journal.load()?.phase).toBe('source-wallet');await expect(submitBscBuy(x)).rejects.toThrow(/earlier bridge intent/);expect(x.dispatch).toHaveBeenCalledTimes(1);});
 it('restores the exact primary quote for read-only tracking after submission is disabled',async()=>{const x=await setup();await submitBscBuy(x);vi.stubEnv('NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT','false');expect(recoverIntentQuote(x.journal.load()!,x.bindings)).toEqual({...x.quote,validUntil:undefined});expect(x.dispatch).toHaveBeenCalledTimes(1);});
 it('signals same-tab panels after durable journal saves',async()=>{const x=await setup(),listener=vi.fn();window.addEventListener('frv-bsc-intent-change',listener);try{await submitBscBuy(x);expect(listener).toHaveBeenCalled();}finally{window.removeEventListener('frv-bsc-intent-change',listener);}});
});
