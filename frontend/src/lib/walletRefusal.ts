/**
 * Whether a wallet request was refused by the person (Corrovera BP-W2-01). EIP-1193's 4001 is not the only form: viem
 * maps 5000 (`UserRejectedRequestError`'s CAIP-25 code, used by WalletConnect) the same way
 * (`viem/utils/buildRequest.ts`), and some wallets reject with only the text. The `cause` chain is walked as viem nests
 * errors, up to 8 levels. Used by the BNB Chain flows only; the Ethereum write flow is unchanged.
 */
const REFUSAL_TEXT = /user rejected|user denied|user cancel(?:led|ed)|rejected the request/i;

export function isWalletRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const e = current as {
      code?: unknown;
      message?: unknown;
      shortMessage?: unknown;
      cause?: unknown;
      error?: unknown;
      data?: {code?: unknown; originalError?: unknown};
    };
    if (
      e.code === 4001 ||
      e.code === "4001" ||
      e.code === 5000 ||
      e.code === "5000" ||
      e.data?.code === 4001 ||
      e.data?.code === "4001" ||
      e.data?.code === 5000 ||
      e.data?.code === "5000"
    ) {
      return true;
    }
    if (
      (typeof e.message === "string" && REFUSAL_TEXT.test(e.message)) ||
      (typeof e.shortMessage === "string" && REFUSAL_TEXT.test(e.shortMessage))
    ) {
      return true;
    }
    current = e.cause ?? e.error ?? e.data?.originalError;
  }
  return typeof error === "string" && REFUSAL_TEXT.test(error);
}
