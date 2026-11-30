/** Unsigned institutional calldata only. This helper neither proves an allowlist nor sends a transaction. */
import {bridgeContext,sourceAsset,supportedBscAssets,address,depositPayload,executorOptions,plainSend,sendCalldata,type BscAsset,type BridgeBindings} from "./bscBridge";

export type PartnerDepositInput={
  asset:BscAsset;sender:string;recipient:string;
  amountBscLD:bigint;minimumStargateBscLD:bigint;
  minimumEthereumShares:bigint;minimumEthereumUsdc:bigint;
  ethereumComposeValueWei:bigint;quotedBscNativeFee:bigint;
};
export function buildPartnerDeposit(b:BridgeBindings,i:PartnerDepositInput){
  const bridge=bridgeContext(b);
  if(!supportedBscAssets().includes(i.asset))throw new Error("Unsupported partner asset.");
  const asset=sourceAsset(i.asset);
  const sender=address(i.sender,"source caller");const recipient=address(i.recipient,"beneficiary");
  if(i.amountBscLD<=0n || i.amountBscLD%bridge.sourceDust!==0n || i.amountBscLD/bridge.sourceDust>=1n<<64n || i.minimumStargateBscLD<=0n || i.minimumStargateBscLD>=1n<<256n || i.minimumStargateBscLD%bridge.sourceDust!==0n)throw new Error("Invalid source amount or Stargate minimum.");
  if(i.minimumEthereumShares%bridge.shareDust!==0n)throw new Error("The share minimum contains unbridgeable dust.");
  const send={...plainSend(bridge.ethereumEid,b.depositComposer,i.amountBscLD,i.minimumStargateBscLD),composeMsg:depositPayload(recipient,i.minimumEthereumShares,i.minimumEthereumUsdc),extraOptions:executorOptions(i.ethereumComposeValueWei)};
  return {label:"Allowlisted institutional subscription; no public retail mint route",chainId:bridge.bscChain,from:sender,to:asset.pool,data:sendCalldata(send,i.quotedBscNativeFee,sender),value:i.quotedBscNativeFee,send,
    prerequisites:["Confirm the source Stargate caller is allowlisted by the deposit composer.","Confirm the Ethereum deposit composer is KYC-allowlisted and counsel has approved this path.","Obtain fresh quoteOFT and quoteSend results for this exact deposit payload and executor options.","Simulate the exact approval and payable send before the human wallet handoff."]};
}
