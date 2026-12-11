import {keccak256, zeroAddress, type Abi, type Address, type Hex} from "viem";
import {BSC_ASSETS, MAINNET_SHARE_BRIDGE, bridgeContext, sourceAsset, parseBindings, recipientWord, type BridgeBindings} from "@/lib/bscBridge";
import {bridgeNetworkFor} from '@/lib/bscNetworks';
import type {BridgeHead, BridgeReader} from "@/lib/bscBuyQuote";

export const ALICE = "0x9999999999999999999999999999999999999999" as const;
export const NOW = 1_793_714_400_000;
export const CODE = "0x6001600055" as const;
/** Immutable ERC1967Proxy runtime bytecode of the Ethereum mainnet sUSDfr Vault (`keccak256 === MAINNET_VAULT_PROXY_CODE_HASH`). */
export const MAINNET_VAULT_PROXY_CODE =
  "0x6080604052600a600c565b005b60186014601a565b6050565b565b5f604b7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc546001600160a01b031690565b905090565b365f5f375f5f365f845af43d5f5f3e8080156069573d5ff35b3d5ffdfea26469706673582212207050a0f5f257e7107d051d17c1024e122001fc57c0c13dbc79f10ec02da7ae0164736f6c634300081e0033" as const;
/** A quote as the browser holds it after parsing: `validUntil` is its request time plus the lifetime (BP-W1-10). Tests
 *  that call `submitBscBuy` directly take the server's own `createdAt` as that request time. */
export function browserQuote<T extends {createdAt: number}>(q: T): T & {validUntil: number} {return {...q, validUntil: q.createdAt + 30_000};}
export function fixtureBindings(): BridgeBindings {
  // The live adapter and OFT: on the mainnet profile parseBindings refuses any other (Corrovera BP-W2-03, the "now" check).
  return parseBindings({adapter:MAINNET_SHARE_BRIDGE.adapter,oft:MAINNET_SHARE_BRIDGE.oft,buyComposer:"0x3333333333333333333333333333333333333333",depositComposer:"0x4444444444444444444444444444444444444444",directRoute:"0x5555555555555555555555555555555555555555",stakeRoute:"0x6666666666666666666666666666666666666666",usdtSwapper:"0x7777777777777777777777777777777777777777",v3Quoter:"0x8888888888888888888888888888888888888888",directRouteId:"1",stakeRouteId:"2",ethereumStartBlock:"100",bscStartBlock:"200",codeHashes:Object.fromEntries(["adapter","oft","buyComposer","depositComposer","directRoute","stakeRoute","usdtSwapper","v3Quoter"].map(k=>[k,keccak256(CODE)]))},bridgeNetworkFor('ethereum-bsc-mainnet'));
}

export class FixtureReader implements BridgeReader {
  readonly calls: {at:Address;name:string;args:readonly unknown[];block:bigint}[] = [];
  readonly overrides = new Map<string,unknown>();
  head: BridgeHead;
  reorg = false;
  runtime: Hex | undefined = CODE;
  constructor(readonly chainId:number, readonly b=fixtureBindings()) {
    this.head={number:chainId===bridgeNetworkFor(b.profile).ethereumChainId?500n:600n,hash:`0x${(chainId===bridgeNetworkFor(b.profile).ethereumChainId?"11":"22").repeat(32)}`,timestamp:BigInt(NOW/1000)};
  }
  async block(number?:bigint) {return {...this.head,hash:number!==undefined&&this.reorg?`0x${"ff".repeat(32)}` as Hex:this.head.hash};}
  async code(at:Address,_block:bigint){
    if(!this.b.profile && this.chainId===1 && at.toLowerCase()===bridgeContext(this.b,bridgeNetworkFor(this.b.profile)).vault.toLowerCase()){
      return MAINNET_VAULT_PROXY_CODE;
    }
    return this.runtime;
  }
  set(at:Address,name:string,value:unknown) {this.overrides.set(at.toLowerCase()+":"+name,value);return this;}
  async read<T>(at:Address,_abi:Abi,name:string,args:readonly unknown[],block:bigint):Promise<T> {
    this.calls.push({at,name,args,block});
    const key=at.toLowerCase()+":"+name;
    if(this.overrides.has(key)) {const v=this.overrides.get(key);if(v instanceof Error)throw v;return v as T;}
    const network=bridgeNetworkFor(this.b.profile),bridge=bridgeContext(this.b,network);
    const asset=sourceAsset("USDT",network),source=this.chainId===network.bscChainId;
    const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();
    const p=args[0] as {amountLD:bigint;poolKey?:{currency0:Address;currency1:Address};exactAmount?:bigint;amountIn?:bigint};
    let value:unknown;
    switch(name){
      case "paused":case "isAllowed":case "isJurisdictionBlocked":case "isBlocked":value=false;break;
      case "sourceAllowed":case "approvalRequired":value=true;break;
      case "routes":value=[args[0]===1n?this.b.directRoute:this.b.stakeRoute,true,9500];break;
      case "assets":value=same(args[0] as Address,BSC_ASSETS.USDC.ethereumPool)?[bridge.usdc,6,true,zeroAddress,0]:[bridge.usdt,6,true,this.b.usdtSwapper,9950];break;
      case "token":value=!source?bridge.vault:same(at,BSC_ASSETS.USDC.pool)?BSC_ASSETS.USDC.token:asset.token;break;
      case "decimals":value=source?(same(at,this.b.oft)?18:asset.decimals):24;break;
      case "sharedDecimals":value=6;break;
      case "fee":value=100;break;
      case "inboundCapacity":value=[0n,10_000_000n*10n**6n];break;
      case "peers":value=recipientWord(!source?this.b.oft:this.b.adapter);break;
      case "poolKey":value={currency0:bridge.usdc,currency1:same(at,this.b.directRoute)?bridge.vault:bridge.usdfr,fee:375,tickSpacing:4,hooks:zeroAddress};break;
      case "poolManager":value=bridge.poolManager;break;
      case "vault":value=bridge.vault;break;
      case "tokenOut":value=same(at,this.b.directRoute)?bridge.vault:bridge.usdfr;break;
      case "stake":value=same(at,this.b.stakeRoute);break;
      case "previewDeposit":case "convertToShares":value=(args[0] as bigint)*10n**6n;break;
      case "maxDeposit":value=(1n<<256n)-1n;break;
      case "convertToAssets":case "previewRedeem":value=(args[0] as bigint)/10n**6n;break;
      case "quoteExactInputSingle":value=p.poolKey?[p.exactAmount!*(same(p.poolKey.currency0,bridge.vault)||same(p.poolKey.currency1,bridge.vault)?10n**18n:10n**12n),50_000n]:[p.amountIn!*9999n/10_000n,1n,0,50_000n];break;
      case "quoteOFT":{
        const output=source?p.amountLD/bridge.sourceDust*999n/1000n*bridge.sourceDust:same(at,this.b.adapter)?p.amountLD:p.amountLD*999n/1000n;
        value=[{minAmountLD:0n,maxAmountLD:10n**40n},[],{amountSentLD:p.amountLD,amountReceivedLD:output}];break;
      }
      case "quoteSend":value={nativeFee:source?30_000n:same(at,this.b.adapter)?1_000n:2_000n,lzTokenFee:0n};break;
      default:throw new Error(`Fixture has no read for ${name}`);
    }
    return value as T;
  }
}
