import type {MarketAction} from "./morphoMarket";
import {MARKET_BUFFER_LTV_BPS, postActionValues, repaymentQuote, withinMarketBuffer, type MarketSnapshotLike} from "./morphoMarketActions";

/** Shared by the Ethereum and BNB Chain markets; `units` names the market's own tokens in the copy, and `bufferBps` the
 *  page's LTV buffer (80% by default, the Ethereum market's; the BNB Chain page passes 70%, W-D8 (b)). */
export function validateAmount(action: MarketAction, amount: bigint | null, all: boolean, s: MarketSnapshotLike,
  units: {loan: string; collateral: string} = {loan: "USDC", collateral: "sUSDfr"}, bufferBps: bigint = MARKET_BUFFER_LTV_BPS): string | null {
  const buffer = `${Number(bufferBps) / 100}%`;
  const a = s.account;
  if (!a) return "Connect your wallet and refresh its balances.";
  if (all && action === "repay") return a.position.borrowShares === 0n ? "There is no debt to repay." : a.usdc < repaymentQuote(s).required ? `Your ${units.loan} balance cannot cover the full debt and five-minute interest estimate.` : null;
  if (all && action === "withdraw") return a.position.supplyShares === 0n ? "There are no lending shares to withdraw." : a.values.supplied > s.liquidity ? "The market does not have enough liquidity to withdraw all shares." : null;
  if (amount === null || amount <= 0n) return "Enter a positive amount with the token’s exact decimal precision.";
  if ((action === "supply" || action === "repay") && amount > a.usdc) return `Insufficient ${units.loan} in this wallet.`;
  if (action === "supplyCollateral" && amount > a.collateral) return `Insufficient ${units.collateral} in this wallet.`;
  if (action === "withdraw" && (amount > a.values.supplied || amount > s.liquidity)) return "The amount exceeds your lending balance or the market’s available liquidity.";
  if (action === "repay" && amount >= a.values.borrowed) return "Choose Repay all to close the debt by shares without leaving interest dust.";
  if (action === "borrow" && amount > a.values.borrowAvailable) return "The amount exceeds your collateral capacity or the market’s available liquidity.";
  if (action === "borrow" && !withinMarketBuffer(postActionValues(action, amount, false, s)!, bufferBps)) return `This borrow would exceed the page’s ${buffer} LTV safety buffer. Reduce the amount.`;
  if (action === "withdrawCollateral") {
    if (amount > a.position.collateral) return "The amount exceeds your posted collateral.";
    const after = postActionValues(action, amount, false, s)!;
    if (a.values.borrowed > after.liquidationDebt) return "This withdrawal would leave insufficient collateral for your debt.";
    if (!withinMarketBuffer(after, bufferBps)) return `This withdrawal would exceed the page’s ${buffer} LTV safety buffer. Reduce the amount or repay debt first.`;
  }
  return null;
}
