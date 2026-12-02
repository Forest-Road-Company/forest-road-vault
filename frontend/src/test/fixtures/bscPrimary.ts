import {keccak256,pad,type Abi,type Address,type Hex} from 'viem';
import {bridgeContext} from '@/lib/bscBridge';
import {PRIMARY_CORE_ROLES,primaryPolicyHash,type PrimaryMintPolicy} from '@/lib/bscPrimaryPolicy';
import {FixtureReader,CODE,ALICE,NOW} from './bscBridge';
import {testnetBindings} from './bscTestnet';

export {ALICE,NOW};
export const primaryInput=()=>({account:ALICE,asset:'USDT' as const,route:'mint' as const,amount:5_000_000n,slippageBps:5n});
export function primaryFixture(){
  const b=testnetBindings(),ctx=bridgeContext(b);
  const addresses={controller:'0xa000000000000000000000000000000000000001',reserves:'0xa000000000000000000000000000000000000002',usdfr:ctx.usdfr,vault:ctx.vault,compliance:ctx.compliance} as const;
  const policy:PrimaryMintPolicy={version:1,core:Object.fromEntries(PRIMARY_CORE_ROLES.map((k,index)=>[k,{address:addresses[k],proxyHash:keccak256(CODE),implementation:`0xb00000000000000000000000000000000000000${index+1}`,implementationHash:keccak256(CODE)}])) as PrimaryMintPolicy['core']};
  class PrimaryReader extends FixtureReader {
    slotOverride:Hex|undefined;
    async storage(at:Address,_slot:Hex,_block:bigint){return this.slotOverride??pad(PRIMARY_CORE_ROLES.map(k=>policy.core[k]).find(x=>x.address.toLowerCase()===at.toLowerCase())!.implementation,{size:32});}
    async read<T>(at:Address,abi:Abi,name:string,args:readonly unknown[],block:bigint):Promise<T>{
      if(this.overrides.has(at.toLowerCase()+':'+name))return super.read<T>(at,abi,name,args,block);
      const fixed:Record<string,unknown>={senderAllowed:true,isAllowed:true,controller:addresses.controller,modules:[ctx.usdfr,ctx.compliance,addresses.reserves],usdc:ctx.usdc,asset:ctx.usdfr,backingDeficit:0n,idleCustodyShortfall:0n,requireAccrualFresh:undefined,fee:500};
      if(name in fixed){this.calls.push({at,name,args,block});return fixed[name] as T;}
      return super.read<T>(at,abi,name,args,block);
    }
  }
  return {b,ctx,policy,policyHash:primaryPolicyHash(policy),e:new PrimaryReader(11155111,b),s:new PrimaryReader(97,b)};
}
