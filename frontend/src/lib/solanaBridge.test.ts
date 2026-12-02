// @vitest-environment node

import {describe, expect, it} from "vitest";
import {
  SOLANA_BRIDGE,
  SOLANA_RATE_STATE_BYTE_LEN,
  SOLANA_RATE_STATE_DISCRIMINATOR,
  assertSafePlainOftRecipient,
  decodeSolanaRateState,
  deriveSolanaUsdcAta,
  encodeSolanaDepositHookData,
  encodeSolanaRedeemComposePayload,
  formatBpsPercent,
  parseSolanaBindings,
  parseSolanaMarketsConfig,
  solanaAnyBuildEnabled,
  solanaBuyBuildEnabled,
  solanaJupiterFluidDisclosure,
  solanaJupiterMarketBuildEnabled,
  solanaKaminoIsolationDisclosure,
  solanaKaminoMarketBuildEnabled,
  solanaPrimaryMintBuildEnabled,
  solanaRedeemBuildEnabled,
} from "./solanaBridge";

describe("solanaBridge switches, codecs, ATA derivation, and disclosures", () => {
  it("defaults every Solana build switch OFF and requires === 'true' on Ethereum mainnet", () => {
    expect(solanaBuyBuildEnabled({})).toBe(false);
    expect(solanaPrimaryMintBuildEnabled({})).toBe(false);
    expect(solanaRedeemBuildEnabled({})).toBe(false);
    expect(solanaKaminoMarketBuildEnabled({})).toBe(false);
    expect(solanaJupiterMarketBuildEnabled({})).toBe(false);
    expect(solanaAnyBuildEnabled({})).toBe(false);

    // Wrong chain (Sepolia 11155111) stays OFF even when flag is true
    expect(solanaBuyBuildEnabled({NEXT_PUBLIC_SOLANA_BUY: "true", NEXT_PUBLIC_CHAIN_ID: "11155111"})).toBe(false);
    expect(solanaBuyBuildEnabled({NEXT_PUBLIC_SOLANA_BUY: "true", NEXT_PUBLIC_CHAIN_ID: "1"})).toBe(true);
    expect(
      solanaPrimaryMintBuildEnabled({
        NEXT_PUBLIC_SOLANA_BUY: "true",
        NEXT_PUBLIC_SOLANA_PRIMARY_MINT: "true",
        NEXT_PUBLIC_CHAIN_ID: "1",
      }),
    ).toBe(true);
    expect(
      solanaKaminoMarketBuildEnabled({NEXT_PUBLIC_SOLANA_KAMINO_MARKET: "true", NEXT_PUBLIC_CHAIN_ID: "1"}),
    ).toBe(true);
    expect(
      solanaJupiterMarketBuildEnabled({NEXT_PUBLIC_SOLANA_JUPITER_MARKET: "true", NEXT_PUBLIC_CHAIN_ID: "1"}),
    ).toBe(true);
  });

  it("derives exact canonical Squads USDC ATA matching Rust anchor_spl and TypeScript keepers", () => {
    expect(deriveSolanaUsdcAta(SOLANA_BRIDGE.solanaOpsSafeVault)).toBe(
      "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
    );
  });

  it("encodes 224-byte deposit hookData and 160-byte redeem composeMsg matching Solidity and Rust", () => {
    const policyHash = `0x${"ab".repeat(32)}` as const;
    const depositHook = encodeSolanaDepositHookData({
      solanaRecipient: SOLANA_BRIDGE.solanaOpsSafeVault,
      refundWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
      policyHash,
      maxRelayerFeeUsdc: 10_000_000n,
      minShares24: 1_000n * 10n ** 24n,
      deadline: 1_900_000_000n,
    });
    expect(depositHook.length).toBe(2 + 224 * 2);

    expect(() =>
      encodeSolanaDepositHookData({
        solanaRecipient: SOLANA_BRIDGE.solanaOpsSafeVault,
        refundWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
        policyHash,
        maxRelayerFeeUsdc: 25_000_001n, // exceeds 25 USDC cap
        minShares24: 1_000n * 10n ** 24n,
        deadline: 1_900_000_000n,
      }),
    ).toThrow(/25 USDC/);

    const redeemPayload = encodeSolanaRedeemComposePayload({
      recipientWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
      maxCctpFeeBps: 100n,
      minFinalityThreshold: 1000,
      minUsdcPerUsdfr18: 980_000_000_000_000_000n,
    });
    expect(redeemPayload.length).toBe(2 + 160 * 2);

    // Rejects Standard (2000) with non-zero fee
    expect(() =>
      encodeSolanaRedeemComposePayload({
        recipientWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
        maxCctpFeeBps: 10n,
        minFinalityThreshold: 2000,
        minUsdcPerUsdfr18: 980_000_000_000_000_000n,
      }),
    ).toThrow(/Invalid CCTP fee/);

    // OPS-R1-M01: rejects insufficient combined PAR_HEADROOM (0.99 + 100 bps = 1.00, 0 bp headroom < 1 bp)
    expect(() =>
      encodeSolanaRedeemComposePayload({
        recipientWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
        maxCctpFeeBps: 100n,
        minFinalityThreshold: 1000,
        minUsdcPerUsdfr18: 990_000_000_000_000_000n,
      }),
    ).toThrow(/par headroom/);
  });

  it("decodes exact 376-byte RateState PDA layout and enforces binding overlap/LTV validation", () => {
    const buf = new Uint8Array(SOLANA_RATE_STATE_BYTE_LEN);
    const view = new DataView(buf.buffer);
    buf.set(SOLANA_RATE_STATE_DISCRIMINATOR, 0);
    buf[8] = 1;
    buf[10] = 1;
    buf[11] = 0;
    view.setUint32(12, 30101, true);
    const price = 1_050_000_000_000_000_000n;
    view.setBigUint64(16, price & 0xffff_ffff_ffff_ffffn, true);
    view.setBigUint64(24, price >> 64n, true);
    view.setBigUint64(40, 1_795_600_000n, true);
    view.setBigUint64(64, 1_795_600_030n, true);
    view.setBigUint64(72, price & 0xffff_ffff_ffff_ffffn, true);
    view.setBigUint64(80, price >> 64n, true);
    view.setBigUint64(144, 129_600n, true);

    const decoded = decodeSolanaRateState(buf);
    expect(decoded.ok).toBe(true);
    expect(decoded.guardianFrozen).toBe(false);
    expect(decoded.price).toBe(price);
    expect(decoded.maxReportAge).toBe(129_600n);

    // OPS-R1-L08: exact 376B length and strict boolean bytes (<= 1)
    expect(() => decodeSolanaRateState(new Uint8Array(SOLANA_RATE_STATE_BYTE_LEN + 1))).toThrow(/length/);
    const badBool = new Uint8Array(buf);
    badBool[10] = 2;
    expect(() => decodeSolanaRateState(badBool)).toThrow(/boolean/);

    // OPS-R1-L05: clean fractional bps formatting
    expect(formatBpsPercent(8200)).toBe("82%");
    expect(formatBpsPercent(8250)).toBe("82.5%");

    expect(solanaKaminoIsolationDisclosure()).toContain("strictly isolated");
    expect(solanaJupiterFluidDisclosure()).toContain("Fluid");
    expect(solanaJupiterFluidDisclosure()).toContain("20%");

    // Overlapping addresses rejected
    expect(() =>
      parseSolanaBindings({
        susdfrMint: SOLANA_BRIDGE.solanaUsdcMint, // overlap with USDC!
        oftProgram: "CPygCXUqhUiaXb2DDucmJC9RdgPeDGiMQx1qzW8w6Xui",
        oftStorePda: "G1nBUrxsjE9vzYr6rkSSoqUBXAzdLsKCiLeLangKbqht",
        rateReceiverProgram: "FPWuCr7CXVAbGRAUcTYygs1vCEwQGL5X2wZuYGUYBbZd",
        rateStatePda: "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
        meteoraPool: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
        ethereumDepositComposer: "0x1111111111111111111111111111111111111111",
        ethereumBuyComposer: "0x2222222222222222222222222222222222222222",
        ethereumRedeemComposer: "0x3333333333333333333333333333333333333333",
        ethereumRateSender: "0x4444444444444444444444444444444444444444",
        primaryPolicyHash: `0x${"cd".repeat(32)}`,
      }),
    ).toThrow(/overlap/);

    // R2-L04: Canonical Solana program/vault and Ethereum reserved addresses rejected in parseSolanaBindings!
    expect(() =>
      parseSolanaBindings({
        susdfrMint: "CPygCXUqhUiaXb2DDucmJC9RdgPeDGiMQx1qzW8w6Xui",
        oftProgram: "G1nBUrxsjE9vzYr6rkSSoqUBXAzdLsKCiLeLangKbqht",
        oftStorePda: "FPWuCr7CXVAbGRAUcTYygs1vCEwQGL5X2wZuYGUYBbZd",
        rateReceiverProgram: "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
        rateStatePda: SOLANA_BRIDGE.solanaOpsSafeVault, // canonical Squads vault forbidden!
        meteoraPool: "So11111111111111111111111111111111111111112",
        ethereumDepositComposer: "0x1111111111111111111111111111111111111111",
        ethereumBuyComposer: "0x2222222222222222222222222222222222222222",
        ethereumRedeemComposer: "0x3333333333333333333333333333333333333333",
        ethereumRateSender: "0x4444444444444444444444444444444444444444",
        primaryPolicyHash: `0x${"cd".repeat(32)}`,
      }),
    ).toThrow(/overlap/);

    expect(() =>
      parseSolanaBindings({
        susdfrMint: "CPygCXUqhUiaXb2DDucmJC9RdgPeDGiMQx1qzW8w6Xui",
        oftProgram: "G1nBUrxsjE9vzYr6rkSSoqUBXAzdLsKCiLeLangKbqht",
        oftStorePda: "FPWuCr7CXVAbGRAUcTYygs1vCEwQGL5X2wZuYGUYBbZd",
        rateReceiverProgram: "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
        rateStatePda: "So11111111111111111111111111111111111111112",
        meteoraPool: "4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb",
        ethereumDepositComposer: SOLANA_BRIDGE.ethereumUsdc, // canonical ETH USDC forbidden!
        ethereumBuyComposer: "0x2222222222222222222222222222222222222222",
        ethereumRedeemComposer: "0x3333333333333333333333333333333333333333",
        ethereumRateSender: "0x4444444444444444444444444444444444444444",
        primaryPolicyHash: `0x${"cd".repeat(32)}`,
      }),
    ).toThrow(/overlap/);

    // Invalid LTV >= LT rejected
    expect(() =>
      parseSolanaMarketsConfig({
        susdfrMint: "CPygCXUqhUiaXb2DDucmJC9RdgPeDGiMQx1qzW8w6Xui",
        rateReceiverProgram: "66666666666666666666666666666666666666666666",
        rateStatePda: "G1nBUrxsjE9vzYr6rkSSoqUBXAzdLsKCiLeLangKbqht",
        kamino: {
          lendingMarket: "4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb",
          susdfrReserve: "F7gu9kLcpn4bSTZn183mhn2RXUuMy7zckdxJZdUjuALw",
          usdcReserve: "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
          scopePriceFeed: "FPWuCr7CXVAbGRAUcTYygs1vCEwQGL5X2wZuYGUYBbZd",
          liquidationThresholdBps: 8600,
          borrowLtvBps: 8600, // must be strictly < LT!
          lendingOpen: false,
          borrowingOpen: false,
        },
      }),
    ).toThrow(/Invalid Kamino LTV/);

    // CRV-SOL-02: Unaligned minShares24 (not multiple of 1e18 = 6-dec shared unit) rejected cleanly!
    expect(() =>
      encodeSolanaDepositHookData({
        solanaRecipient: SOLANA_BRIDGE.solanaOpsSafeVault,
        refundWalletOwner: SOLANA_BRIDGE.solanaOpsSafeVault,
        policyHash: `0x${"ab".repeat(32)}`,
        maxRelayerFeeUsdc: 0n,
        minShares24: 1_000_000_000_000_000_000_000_001n,
        deadline: 1_900_000_000n,
      }),
    ).toThrow(/6-decimal Solana OFT granularity/);

    // CRV-SOL-13 frontend guard: Plain non-composed OFT transfers reject protocol composers/bridge contracts
    const sampleEthBindings = {
      ethereumDepositComposer: "0x1111111111111111111111111111111111111111" as const,
      ethereumBuyComposer: "0x2222222222222222222222222222222222222222" as const,
      ethereumRedeemComposer: "0x3333333333333333333333333333333333333333" as const,
      ethereumRateSender: "0x4444444444444444444444444444444444444444" as const,
    };
    expect(() =>
      assertSafePlainOftRecipient(sampleEthBindings.ethereumRedeemComposer, sampleEthBindings),
    ).toThrow(/protocol composer/);
    expect(() =>
      assertSafePlainOftRecipient(SOLANA_BRIDGE.ethereumShareAdapter, sampleEthBindings),
    ).toThrow(/protocol composer/);
    expect(
      assertSafePlainOftRecipient("0x5555555555555555555555555555555555555555", sampleEthBindings),
    ).toBe("0x5555555555555555555555555555555555555555");
  });
});
