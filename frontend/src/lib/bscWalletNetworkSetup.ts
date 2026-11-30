import {toHex} from "viem";
import {getBridgeNetwork} from "./bscNetworks";
import {switchToBsc,type BscProvider} from "./bscBuyClient";

/** Public official-node metadata only; private provider credentials never enter a wallet request. */
export function bscTestnetWalletSetup(){
  const network=getBridgeNetwork();
  if(!network.testnet)return null;
  const configured=process.env.NEXT_PUBLIC_BSC_TESTNET_WALLET_RPC_URL?.trim();
  if(!configured)return null;
  try{
    const url=new URL(configured);
    if(url.protocol!=="https:" || !url.hostname.endsWith(".bnbchain.org") || url.username || url.password || url.search || url.hash || url.pathname!=="/")return null;
    return {chainId:toHex(network.bscChainId),chainName:network.bscLabel,nativeCurrency:{name:"Test BNB",symbol:"tBNB",decimals:18},rpcUrls:[url.href],blockExplorerUrls:[network.bscExplorer]};
  }catch{return null;}
}
/** A distinct user action, never an automatic retry or a transaction submission. */
export async function addBscTestnetNetwork(provider:BscProvider){
  const setup=bscTestnetWalletSetup();
  if(!setup)throw new Error("BNB Chain Testnet wallet setup is unavailable. Use the official network settings to add chain97 manually.");
  await provider.request({method:"wallet_addEthereumChain",params:[setup]});
  await switchToBsc(provider);
}
