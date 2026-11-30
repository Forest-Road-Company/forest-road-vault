import {bridgeNetworkFor} from "./bscNetworks";

/** Current worker-service admission, distinct from deployed addresses and contract pauses.
 * LayerZero's September 15 update ended non-prioritized testnets by end October.
 * Rechecked November 9: docs omit BSC testnet and live Scan rejects EID40102.
 * Keep recovery/read APIs available; never admit another deposit on a retired route.
 */
export function bridgePurchaseAvailability(profile:unknown):{available:boolean;message?:string}{
  const network=bridgeNetworkFor(profile);
  if(network.testnet)return {available:false,message:"LayerZero no longer lists BNB Chain Testnet as supported. New deposits on this route are disabled. Existing transfers can still be tracked and taken to official support."};
  return {available:true};
}
