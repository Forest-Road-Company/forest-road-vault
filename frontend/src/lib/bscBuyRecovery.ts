import {bridgeNetworkFor} from "./bscNetworks";
import {parseBuyProgress,type BscBuyProgress} from "./bscBuyStatus";
import type {BscIntent} from "./bscBuyWallet";

export const BSC_PROGRESS:Record<BscBuyProgress["phase"],string>={
  "source-pending":"Waiting for the BSC source receipt", "source-confirming":"Confirming the BSC transaction",
  "source-reverted":"The BSC transaction reverted", "awaiting-verification":"Waiting for LayerZero verification on Ethereum",
  "awaiting-receive":"Waiting for LayerZero delivery on Ethereum", "awaiting-compose":"Waiting for Ethereum processing",
  "retryable":"Ethereum execution needs a retry", "return-pending":"sUSDfr is on its return journey to BNB Chain",
  "refund-pending":"A stablecoin refund is on its return journey", "frozen":"Funds are held for compliance review",
  "hold-resolved":"The hold was resolved on Ethereum", "received":"sUSDfr received on BNB Chain", "refunded":"Stablecoin refund received on BNB Chain",
};
export function bscProgressMessage(progress:BscBuyProgress,profile:BscIntent["profile"]):string{
  const network=bridgeNetworkFor(profile);
  return BSC_PROGRESS[progress.phase].replaceAll("Ethereum",network.ethereumLabel).replaceAll("BNB Chain",network.bscLabel);
}
export function bscRecoveryAdvice(intent:BscIntent):string{
  const p=intent.progress?parseBuyProgress(intent.progress):null;
  if(p?.phase==="source-reverted")return "The source transaction reverted, so this transfer did not bridge your tokens. Network gas was still charged.";
  if(p?.phase==="received" || p?.phase==="refunded")return "A confirmed destination receipt proves the recorded credit. Keep the recovery record for your records.";
  if(p?.phase==="frozen")return "This is a compliance hold. Forest Road governance must review it; a message retry cannot bypass the hold or guarantee a refund.";
  if(p?.phase==="hold-resolved")return "Review the resolution transaction for its recipient and asset. This does not prove a payment reached your BSC wallet.";
  if(p?.phase==="awaiting-verification")return "Your source deposit succeeded, but LayerZero has not committed verification on the destination chain. Your funds have not reached the Forest Road composer. Open LayerZero tracking and contact official LayerZero/Stargate support with the recovery record. A destination execution retry cannot bypass the missing verification. There is no automatic source-chain timeout refund.";
  if(p?.phase==="awaiting-receive")return "The message is verified and awaits destination delivery. Use LayerZero tracking to inspect delivery and any available execution retry. A retry may require destination gas; it does not send a new source deposit.";
  if(p?.phase==="retryable")return "Destination processing reported a failure. Inspect the message and retry options on LayerZero, or contact official support. A successful retry may complete the purchase or start a refund; fees can reduce the refund. Do not repeat the original deposit.";
  if(p?.phase==="refund-pending")return "A refund message was sent, but your source wallet has not yet received a confirmed credit. Track the return message and give both message IDs to official support if it stalls.";
  if(p?.phase==="return-pending")return "The destination purchase completed and the share-return message is pending. Track the return message. Do not repeat the source deposit to recover this transfer.";
  if(p?.phase==="awaiting-compose")return "Destination processing is still pending. Inspect receive and compose status on LayerZero. A failed compose can need a retry with additional gas or message funding before the purchase or its refund can finish.";
  return "Check the source transaction in your wallet and explorer. A missing status response does not prove failure. Keep the recorded identifiers and resolve any open wallet prompt before another deposit.";
}
/** A deliberately public-field-only handover: no full quote, private RPC URL, keys or browser journal. */
export function bscRecoveryRecord(intent:BscIntent){
  const network=bridgeNetworkFor(intent.profile),p=intent.progress?parseBuyProgress(intent.progress):null;
  const scan=`https://${network.testnet?"testnet.":""}layerzeroscan.com`;
  return {
    format:"FRV_BRIDGE_RECOVERY_V1",account:intent.account,profile:intent.profile??"ethereum-bsc-mainnet",binding:intent.binding,
    sourceChainId:network.bscChainId,destinationChainId:network.ethereumChainId,asset:intent.asset,route:intent.route,
    createdAt:new Date(intent.createdAt).toISOString(),lastKnownPhase:p?.phase??intent.phase,trackingOnly:intent.trackingOnly===true,
    sourceTransaction:intent.sourceHash??null,approvalTransaction:intent.approvalHash??null,
    sourceGuid:p?.sourceGuid??intent.trackingSourceGuid??null,firstRecordedSourceGuid:intent.trackingSourceGuid??null,
    returnGuid:p?.returnGuid??null,processingTransaction:p?.composeHash??null,destinationTransaction:p?.destinationHash??null,
    outboundTracking:intent.sourceHash?`${scan}/tx/${intent.sourceHash}`:null,
    returnTracking:p?.composeHash&&p.returnGuid?`${scan}/tx/${p.composeHash}`:null,
    sourceExplorer:intent.sourceHash?`${network.bscExplorer}/tx/${intent.sourceHash}`:null,
    support:"https://docs.layerzero.network/community",guidance:bscRecoveryAdvice(intent),
    note:"Moving to history does not cancel, resend, refund or complete the transfer. The original transfer may still complete. Status is the last recorded observation, not a guarantee of present state.",
  };
}
