import {BaseError,decodeErrorResult,parseAbi,type Hex} from "viem";
import {getBridgeNetwork} from "./bscNetworks";
import {isWalletRefusal} from "./walletRefusal";

/** Names and arguments come from the pinned Stargate v11 and reviewed bridge contracts. */
export const BSC_BUY_ERRORS=parseAbi([
  "error Stargate_Paused()","error Stargate_SlippageTooHigh()","error Stargate_InvalidAmount()","error Stargate_InsufficientFare()","error Stargate_InvalidPath()","error Stargate_OnlyTaxi()",
  "error InsufficientReturnFee(uint256 required, uint256 available)","error InsufficientRefundFee(uint256 required, uint256 available)",
  "error SharesBelowMinimum(uint256 received, uint256 minimum)","error SwapBelowMinimum(uint256 received, uint256 minimum)",
  "error SlippageExceeded(uint256 amountLD, uint256 minAmountLD)",
  "error AddressBlocked(address account)","error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)","error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)","error EnforcedPause()",
  "error RateAdapter_GuardianFrozen()","error RateAdapter_Uninitialised()","error RateAdapter_SourceFrozen(uint64 ethTimestamp)","error RateAdapter_Stale(uint256 staleness, uint256 maxStaleness)",
]);
const COPY:Record<string,string>={
  Stargate_Paused:"The Stargate pool is paused.",Stargate_SlippageTooHigh:"Stargate would deliver less than the quoted minimum. Refresh the quote.",
  Stargate_InvalidAmount:"Stargate refused this amount or native fee. Refresh the quote.",Stargate_InsufficientFare:"The message fee increased. Refresh the quote before another wallet request.",
  Stargate_InvalidPath:"This Stargate route is unavailable.",Stargate_OnlyTaxi:"This composed purchase requires Stargate taxi mode.",
  InsufficientReturnFee:"Ethereum execution needs more native funding for the share return. Track the existing message before attempting a retry.",
  InsufficientRefundFee:"Ethereum execution needs more native funding for the refund. Track the existing message before attempting a retry.",
  SharesBelowMinimum:"The purchase is below its minimum sUSDfr amount.",SwapBelowMinimum:"The USDT conversion is below its approved minimum.",
  SlippageExceeded:"The LayerZero OFT send fell below its minimum deliverable amount. Refresh the quote and retry.",
  AddressBlocked:"An address is subject to a compliance hold.",RateLimitExceeded:"The bridge has insufficient rate-limit capacity for this amount.",
  ERC20InsufficientBalance:"The token balance is below this amount.",ERC20InsufficientAllowance:"The token allowance is below this amount.",EnforcedPause:"The bridge path is paused.",
  RateAdapter_GuardianFrozen:"The Curve rate adapter is frozen by the guardian. Instant Curve swaps are temporarily paused.",
  RateAdapter_Uninitialised:"The Curve rate adapter has not been initialized yet.",
  RateAdapter_SourceFrozen:"The Ethereum sUSDfr rate source is frozen. Instant Curve swaps are temporarily paused.",
  RateAdapter_Stale:"The Curve sUSDfr rate oracle is stale. Instant Curve swaps are temporarily paused.",
};
export function bscErrorMessage(error:unknown):string{
  // Corrovera BP-W2-01: 4001, 5000 and "user rejected" are all a refusal.
  if(isWalletRefusal(error))return "The wallet request was rejected.";
  let current:unknown=error;
  for(let depth=0;depth<12 && current && typeof current==="object";depth++){
    const e=current as {code?:unknown;data?:unknown;raw?:unknown;cause?:unknown;error?:unknown};
    if(e.code===4902 || e.code==="4902"){
      const network=getBridgeNetwork();
      return network.testnet
        ? `Your wallet does not recognize ${network.bscLabel} (chain ${network.bscChainId}). Open the network setup below or add it in your wallet's custom networks.`
        : `Your wallet does not recognize ${network.bscLabel} (chain ${network.bscChainId}). Add BNB Smart Chain (chain ID 56) in your wallet's network settings and retry.`;
    }
    const data=typeof e.raw==="string"?e.raw:typeof e.data==="string"?e.data:e.data && typeof e.data==="object"?(e.data as {data?:unknown}).data:undefined;
    if(typeof data==="string" && /^0x[0-9a-fA-F]{8,}$/.test(data)){
      try{
        const d=decodeErrorResult({abi:BSC_BUY_ERRORS,data:data as Hex}) as {errorName:string;args?:readonly unknown[]};
        if(d.errorName==="Error" && typeof d.args?.[0]==="string" && d.args[0].trim()){
          return d.args[0].replace(/https?:\/\/\S+/gi,"[provider]").trim().slice(0,300);
        }
        if(d.errorName==="Panic")return "The contract reverted with an internal panic. Refresh the quote and try again.";
        if(COPY[d.errorName])return COPY[d.errorName];
      }catch{/* Unknown selectors retain an explicit failure message below. */}
    }
    const original=e.data && typeof e.data==="object"?(e.data as {originalError?:unknown}).originalError:undefined;
    current=e.cause ?? e.error ?? original;
  }
  const text=error instanceof BaseError?error.shortMessage:error instanceof Error?error.message:"The bridge request could not be completed.";
  return text.replace(/https?:\/\/\S+/gi,"[provider]").slice(0,600);
}
