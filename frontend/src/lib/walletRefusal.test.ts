import {describe, expect, it} from "vitest";
import {UserRejectedRequestError} from "viem";
import {isWalletRefusal} from "./walletRefusal";

describe("a wallet refusal, classified as viem does (Corrovera BP-W2-01)", () => {
  it.each([
    ["EIP-1193 4001", {code: 4001}],
    ["CAIP-25 5000 (WalletConnect)", {code: 5000, message: "Rejected"}],
    ["a nested 4001", {message: "outer", cause: {message: "middle", cause: {code: 4001}}}],
    ["a nested 5000 seven levels down", {cause: {cause: {cause: {cause: {cause: {cause: {cause: {code: 5000}}}}}}}}],
    ["the text alone", new Error("User rejected.")],
    ["viem's short message", {shortMessage: "User rejected the request."}],
    ["viem's own error", new UserRejectedRequestError(new Error("no"))],
  ])("is true for %s", (_name, error) => expect(isWalletRefusal(error)).toBe(true));
  it.each([
    ["4100 unauthorised", {code: 4100}],
    ["4900 disconnected", {code: 4900}],
    ["-32603 internal", {code: -32603, message: "Internal error"}],
    ["other text", new Error("insufficient funds")],
    ["a 4001 past eight levels", {cause: {cause: {cause: {cause: {cause: {cause: {cause: {cause: {code: 4001}}}}}}}}}],
    ["nothing", undefined],
  ])("is false for %s", (_name, error) => expect(isWalletRefusal(error)).toBe(false));
});
