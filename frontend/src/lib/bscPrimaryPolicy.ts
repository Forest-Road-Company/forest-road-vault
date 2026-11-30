import {encodeAbiParameters,keccak256,type Address,type Hex} from "viem";
import {address,hash} from "./bscBridge";
import {getBridgeNetwork} from "./bscNetworks";

export const PRIMARY_CORE_ROLES=["controller","reserves","usdfr","vault","compliance"] as const;
export type PrimaryCoreRole=typeof PRIMARY_CORE_ROLES[number];
export type PrimaryCoreBinding={address:Address;proxyHash:Hex;implementation:Address;implementationHash:Hex};
export type PrimaryMintPolicy={version:1;core:Record<PrimaryCoreRole,PrimaryCoreBinding>};
export function primaryMintBuildEnabled(){
 const n=getBridgeNetwork();
 return process.env.NEXT_PUBLIC_CHAIN_ID===String(n.ethereumChainId)&&(n.testnet
  ?process.env.NEXT_PUBLIC_BSC_PRIMARY_MINT==="true"
  :process.env.NEXT_PUBLIC_BSC_MAINNET_PRIMARY_MINT==="true");
}
export function primaryPolicyHash(p:PrimaryMintPolicy):Hex{
 const tuples=PRIMARY_CORE_ROLES.map(k=>{const x=p.core[k];return {address:x.address,proxyHash:x.proxyHash,implementation:x.implementation,implementationHash:x.implementationHash};});
 return keccak256(encodeAbiParameters([{type:"uint256"},{type:"tuple[]",components:[{name:"address",type:"address"},{name:"proxyHash",type:"bytes32"},{name:"implementation",type:"address"},{name:"implementationHash",type:"bytes32"}]}],[1n,tuples]));
}
export function configuredPrimaryPolicyHash():Hex{return hash(process.env.NEXT_PUBLIC_BSC_PRIMARY_POLICY_HASH);}
export function parsePrimaryPolicy(raw:unknown):PrimaryMintPolicy{
 if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new Error("Primary mint policy is missing.");
 const r=raw as Record<string,unknown>;if(r.version!==1||!r.core||typeof r.core!=="object")throw new Error("Primary mint policy is invalid.");
 const core=Object.fromEntries(PRIMARY_CORE_ROLES.map(k=>{const v=(r.core as Record<string,unknown>)[k];if(!v||typeof v!=="object")throw new Error("Primary core binding is missing.");const x=v as Record<string,unknown>;return [k,{address:address(x.address),proxyHash:hash(x.proxyHash),implementation:address(x.implementation),implementationHash:hash(x.implementationHash)}];})) as PrimaryMintPolicy["core"];
 if(new Set(PRIMARY_CORE_ROLES.map(k=>core[k].address.toLowerCase())).size!==5)throw new Error("Primary core bindings overlap.");
 const policy:PrimaryMintPolicy={version:1,core};if(primaryPolicyHash(policy)!==configuredPrimaryPolicyHash())throw new Error("Primary mint policy differs from the reviewed build.");return policy;
}
export function primaryUsdcMinimum(quotedUsdc:bigint,slippageBps:bigint){if(quotedUsdc<=0n||slippageBps<5n||slippageBps>300n)throw new Error("Invalid primary mint bounds.");return (quotedUsdc*(10000n-slippageBps)+9999n)/10000n;}
