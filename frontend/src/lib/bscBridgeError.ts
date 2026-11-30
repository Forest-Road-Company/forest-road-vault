import {BaseError,decodeErrorResult,parseAbi,type Hex} from "viem";
import {getBridgeNetwork} from "./bscNetworks";
import {isWalletRefusal} from "./walletRefusal";

/** Names and arguments come from the pinned Stargate v11 and reviewed bridge contracts. */
export const BSC_BUY_ERRORS=parseAbi([
  "error Stargate_Paused()","error Stargate_SlippageTooHigh()","error Stargate_InvalidAmount()","error Stargate_InsufficientFare()","error Stargate_InvalidPath()","error Stargate_OnlyTaxi()",
  "error InsufficientReturnFee(uint256 required, uint256 available)","error InsufficientRefundFee(uint256 required, uint256 available)",
  "error SharesBelowMinimum(uint256 received, uint256 minimum)","error SwapBelowMinimum(uint256 received, uint256 minimum)",
  "error AddressBlocked(address account)","error RateLimitExceeded(uint32 eid, bool inbound, uint256 amountSD, uint256 availableSD)",
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)","error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)","error EnforcedPause()",
]);
const COPY:Record<string,string>={
  Stargate_Paused:"The Stargate pool is paused.",Stargate_SlippageTooHigh:"Stargate would deliver less than the quoted minimum. Refresh the quote.",
  Stargate_InvalidAmount:"Stargate refused this amount or native fee. Refresh the quote.",Stargate_InsufficientFare:"The message fee increased. Refresh the quote before another wallet request.",
  Stargate_InvalidPath:"This Stargate route is unavailable.",Stargate_OnlyTaxi:"This composed purchase requires Stargate taxi mode.",
  InsufficientReturnFee:"Ethereum execution needs more native funding for the share return. Track the existing message before attempting a retry.",
  InsufficientRefundFee:"Ethereum execution needs more native funding for the refund. Track the existing message before attempting a retry.",
  SharesBelowMinimum:"The purchase is below its minimum sUSDfr amount.",SwapBelowMinimum:"The USDT conversion is below its approved minimum.",
  AddressBlocked:"An address is subject to a compliance hold.",RateLimitExceeded:"The bridge has insufficient rate-limit capacity for this amount.",
  ERC20InsufficientBalance:"The token balance is below this amount.",ERC20InsufficientAllowance:"The token allowance is below this amount.",EnforcedPause:"The bridge path is paused.",
};
export function bscErrorMessage(error:unknown):string{
  // Corrovera BP-W2-01: 4001, 5000 and "user rejected" are all a refusal.
  if(isWalletRefusal(error))return "The wallet request was rejected.";
  let current=error;
  for(let depth=0;depth<8 && current && typeof current==="object";depth++){
    const e=current as {code?:unknown;data?:unknown;raw?:unknown;cause?:unknown};
    if(e.code===4902){const network=getBridgeNetwork();return `Your wallet does not recognize ${network.bscLabel} (chain ${network.bscChainId}). Open the network setup below or add it in your wallet's custom networks.`;}
    const data=typeof e.raw==="string"?e.raw:typeof e.data==="string"?e.data:e.data && typeof e.data==="object"?(e.data as {data?:unknown}).data:undefined;
    if(typeof data==="string" && /^0x[0-9a-fA-F]{8,}$/.test(data)){
      try{const d=decodeErrorResult({abi:BSC_BUY_ERRORS,data:data as Hex});return COPY[d.errorName];}catch{/* Unknown selectors retain an explicit failure message below. */}
    }
    current=e.cause;
  }
  const text=error instanceof BaseError?error.shortMessage:error instanceof Error?error.message:"The bridge request could not be completed.";
  return text.replace(/https?:\/\/\S+/g,"[provider]").slice(0,600);
}
