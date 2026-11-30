import type {Hex} from "viem";

/** The contract's own revert bytes from a provider or viem error chain, and nothing else: no message, no URL. */
export function revertDataOf(error:unknown):Hex|undefined{
  let current:unknown=error;
  for(let depth=0;depth<12&&current&&typeof current==="object";depth++){
    const e=current as {data?:unknown;cause?:unknown;error?:unknown};
    const data=typeof e.data==="string"?e.data:e.data&&typeof e.data==="object"?(e.data as {data?:unknown}).data:undefined;
    if(typeof data==="string"&&/^0x(?:[0-9a-fA-F]{2}){4,2048}$/.test(data))return data.toLowerCase() as Hex;
    current=e.cause??e.error;
  }
  return undefined;
}
