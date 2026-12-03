import {keccak256,pad,type Abi,type Address,type Hex} from 'viem';
import {bridgeContext,type BscAsset} from '@/lib/bscBridge';
import {PRIMARY_CORE_ROLES,primaryPolicyHash,type PrimaryMintPolicy} from '@/lib/bscPrimaryPolicy';
import {FixtureReader,CODE,MAINNET_VAULT_PROXY_CODE,ALICE,NOW,fixtureBindings} from './bscBridge';
export {ALICE,NOW};
export const mainnetPrimaryInput=(asset:BscAsset='USDC',amount=50_000_000_000_000_000n)=>({account:ALICE,asset,route:'mint' as const,amount,slippageBps:5n});
export function mainnetPrimaryFixture(){
 const b=fixtureBindings(),ctx=bridgeContext(b);
 const addresses={controller:'0x50aC018eb6400F247ffe0fa7F1D4e0e900CdB47C',reserves:'0x8317736611B542DDb4A820fE344b621A904BdD48',usdfr:ctx.usdfr,vault:ctx.vault,compliance:ctx.compliance} as const;
 const policy:PrimaryMintPolicy={version:1,core:Object.fromEntries(PRIMARY_CORE_ROLES.map((k,index)=>[k,{address:addresses[k],proxyHash:k==='vault'?keccak256(MAINNET_VAULT_PROXY_CODE):keccak256(CODE),implementation:`0xb00000000000000000000000000000000000000${index+1}`,implementationHash:keccak256(CODE)}])) as PrimaryMintPolicy['core']};
 class PrimaryReader extends FixtureReader{
  slotOverride:Hex|undefined;
  async storage(at:Address,_slot:Hex,_block:bigint){return this.slotOverride??pad(PRIMARY_CORE_ROLES.map(k=>policy.core[k]).find(x=>x.address.toLowerCase()===at.toLowerCase())!.implementation,{size:32});}
  async read<T>(at:Address,abi:Abi,name:string,args:readonly unknown[],block:bigint):Promise<T>{
   if(this.overrides.has(at.toLowerCase()+':'+name))return super.read<T>(at,abi,name,args,block);
   const fixed:Record<string,unknown>={senderAllowed:true,isAllowed:true,controller:addresses.controller,modules:[ctx.usdfr,ctx.compliance,addresses.reserves],usdc:ctx.usdc,asset:ctx.usdfr,backingDeficit:0n,idleCustodyShortfall:0n,requireAccrualFresh:undefined};
   if(name in fixed){this.calls.push({at,name,args,block});return fixed[name] as T;}
   return super.read<T>(at,abi,name,args,block);
  }
 }
 return {b,ctx,policy,policyHash:primaryPolicyHash(policy),e:new PrimaryReader(1,b),s:new PrimaryReader(56,b)};
}
