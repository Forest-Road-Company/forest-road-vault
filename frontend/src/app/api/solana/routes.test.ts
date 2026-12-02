// @vitest-environment node

import {PublicKey} from "@solana/web3.js";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {getAddress, type Address} from "viem";
import * as buyRoute from "./buy/route";
import * as marketsRoute from "./markets/route";
import * as redeemRoute from "./redeem/route";
import * as redeemStatusRoute from "./redeem/status/route";
import * as rpcRoute from "./rpc/route";
import {SOLANA_BRIDGE} from "@/lib/solanaBridge";
import {
  checkSolanaClientRateLimit,
  isValidSolanaUsedNonceAccount,
  loadSolanaBuyConfig,
  loadSolanaMarketsConfig,
  loadSolanaReadAccess,
  loadSolanaRedeemConfig,
  loadSolanaRedeemTrackingConfig,
  parseAndVerifySolanaIrisMessage,
  parseSolanaRpcUrl,
  resetSolanaGenesisCacheForTests,
  validateSolanaWalletRpc,
} from "@/lib/solanaFeatures.server";

const ENV_KEYS = [
  "NEXT_PUBLIC_CHAIN_ID",
  "NEXT_PUBLIC_SOLANA_BUY",
  "NEXT_PUBLIC_SOLANA_PRIMARY_MINT",
  "NEXT_PUBLIC_SOLANA_REDEEM",
  "NEXT_PUBLIC_SOLANA_KAMINO_MARKET",
  "NEXT_PUBLIC_SOLANA_JUPITER_MARKET",
  "SOLANA_BUY_ENABLED",
  "SOLANA_PRIMARY_MINT_ENABLED",
  "SOLANA_REDEEM_ENABLED",
  "SOLANA_KAMINO_MARKET_ENABLED",
  "SOLANA_KAMINO_LENDING_OPEN",
  "SOLANA_KAMINO_BORROWING_OPEN",
  "SOLANA_JUPITER_MARKET_ENABLED",
  "SOLANA_JUPITER_LENDING_OPEN",
  "SOLANA_JUPITER_BORROWING_OPEN",
  "SOLANA_RPC_URL",
  "SOLANA_BRIDGE_BINDINGS_JSON",
  "SOLANA_MARKETS_CONFIG_JSON",
];

const SAMPLE_BINDINGS = JSON.stringify({
  susdfrMint: "CPygCXUqhUiaXb2DDucmJC9RdgPeDGiMQx1qzW8w6Xui",
  oftProgram: "G1nBUrxsjE9vzYr6rkSSoqUBXAzdLsKCiLeLangKbqht",
  oftStorePda: "FPWuCr7CXVAbGRAUcTYygs1vCEwQGL5X2wZuYGUYBbZd",
  rateReceiverProgram: "Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ",
  rateStatePda: "4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb",
  meteoraPool: "F7gu9kLcpn4bSTZn183mhn2RXUuMy7zckdxJZdUjuALw",
  ethereumDepositComposer: "0x1111111111111111111111111111111111111111",
  ethereumBuyComposer: "0x2222222222222222222222222222222222222222",
  ethereumRedeemComposer: "0x3333333333333333333333333333333333333333",
  ethereumRateSender: "0x4444444444444444444444444444444444444444",
  primaryPolicyHash: `0x${"cd".repeat(32)}`,
});

function padEvm32(addr: Address): Buffer {
  const out = Buffer.alloc(32);
  Buffer.from(getAddress(addr).slice(2), "hex").copy(out, 12);
  return out;
}

function makeIrisBurnMessageHex(messageSender: Address): string {
  const buf = Buffer.alloc(376);
  buf.writeUInt32BE(1, 0); // version
  buf.writeUInt32BE(SOLANA_BRIDGE.ethereumCctpDomain, 4);
  buf.writeUInt32BE(SOLANA_BRIDGE.solanaCctpDomain, 8);
  Buffer.alloc(32, 0x11).copy(buf, 12); // nonce
  padEvm32(SOLANA_BRIDGE.ethereumTokenMessengerV2).copy(buf, 44);
  Buffer.from(new PublicKey(SOLANA_BRIDGE.solanaTokenMessengerMinterV2).toBytes()).copy(buf, 76);
  buf.writeUInt32BE(1000, 140);
  buf.writeUInt32BE(2000, 144);
  buf.writeUInt32BE(1, 148); // burnVersion
  padEvm32(SOLANA_BRIDGE.ethereumUsdc).copy(buf, 152);
  Buffer.from(new PublicKey("Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ").toBytes()).copy(buf, 184);
  buf.writeBigUInt64BE(1_000_000_000n, 240); // amount
  padEvm32(messageSender).copy(buf, 248);
  return `0x${buf.toString("hex")}`;
}

describe("/api/solana/* fail-closed routes, kill-switches, RPC allowlisting, and Iris auth", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    resetSolanaGenesisCacheForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("fails closed with 503 on all 5 Solana endpoints when switches are OFF and 405 with Allow: GET, HEAD on GET routes (OPS-R1-L03)", async () => {
    const req = new Request("https://forestroadvault.com/api/solana/buy");
    expect((await buyRoute.GET(req)).status).toBe(503);
    const buy405 = buyRoute.POST();
    expect(buy405.status).toBe(405);
    expect(buy405.headers.get("allow")).toBe("GET, HEAD");

    expect((await redeemRoute.GET(req)).status).toBe(503);
    expect(redeemRoute.POST().headers.get("allow")).toBe("GET, HEAD");

    expect((await redeemStatusRoute.GET(req)).status).toBe(503);
    expect(redeemStatusRoute.POST().headers.get("allow")).toBe("GET, HEAD");

    expect((await marketsRoute.GET(req)).status).toBe(503);
    expect(marketsRoute.POST().headers.get("allow")).toBe("GET, HEAD");

    const postReq = new Request("https://forestroadvault.com/api/solana/rpc", {
      method: "POST",
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "getSlot", params: []}),
    });
    expect((await rpcRoute.POST(postReq)).status).toBe(503);
    expect(rpcRoute.GET().status).toBe(405);
  });

  it("enforces runtime server kill-switches while keeping W-D4(1) redeem tracking open (OPS-R1-M03)", () => {
    const env = {
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_SOLANA_BUY: "true",
      NEXT_PUBLIC_SOLANA_REDEEM: "true",
      NEXT_PUBLIC_SOLANA_KAMINO_MARKET: "true",
      SOLANA_BRIDGE_BINDINGS_JSON: SAMPLE_BINDINGS,
      SOLANA_MARKETS_CONFIG_JSON: JSON.stringify({
        susdfrMint: (JSON.parse(SAMPLE_BINDINGS) as {susdfrMint: string}).susdfrMint,
        rateReceiverProgram: (JSON.parse(SAMPLE_BINDINGS) as {rateReceiverProgram: string}).rateReceiverProgram,
        rateStatePda: (JSON.parse(SAMPLE_BINDINGS) as {rateStatePda: string}).rateStatePda,
        kamino: {
          lendingMarket: "2qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          susdfrReserve: "3qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          usdcReserve: "5qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          scopePriceFeed: "6qGyiNeWyZxNdkvWHc2jT5qkCnYa1j1gDLSSUmyoWMh8",
          liquidationThresholdBps: 8600,
          borrowLtvBps: 8200,
          lendingOpen: true,
          borrowingOpen: true,
        },
      }),
      SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
    };

    // Runtime switches unset -> buy, new redeems, and markets all refuse!
    expect(() => loadSolanaBuyConfig(env)).toThrow();
    expect(() => loadSolanaRedeemConfig(env)).toThrow();
    expect(() => loadSolanaMarketsConfig(env)).toThrow();

    // W-D4(1): redeem status tracking stays open when NEXT_PUBLIC_SOLANA_REDEEM=true even if SOLANA_REDEEM_ENABLED is OFF!
    expect(loadSolanaRedeemTrackingConfig(env).bindings.ethereumRedeemComposer).toBe(
      "0x3333333333333333333333333333333333333333",
    );

    // Enabling Kamino venue without lending/borrowing open keeps entry switches FALSE
    const mkt = loadSolanaMarketsConfig({...env, SOLANA_KAMINO_MARKET_ENABLED: "true"});
    expect(mkt.markets.kamino?.lendingOpen).toBe(false);
    expect(mkt.markets.kamino?.borrowingOpen).toBe(false);
  });

  it("enforces strict Solana RPC method + account allowlist, non-archival signature lookup, and SSRF hardening (OPS-R1-H05/L04)", () => {
    const allowed = new Set(["AybcEps9z8eUug3ct6L7KkLMH3SVG2Ss3dRVya7ave9n"]);

    const badSend = validateSolanaWalletRpc({jsonrpc: "2.0", id: 1, method: "sendTransaction", params: ["abc"]}, allowed);
    expect("error" in badSend && badSend.error.code).toBe(-32601);

    // Non-allowlisted account rejected on getAccountInfo (OPS-R1-H05)
    const badAcct = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]},
      allowed,
    );
    expect("error" in badAcct && badAcct.error.code).toBe(-32602);

    // Allowlisted account gets bounded dataSlice
    const okAcct = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 3, method: "getAccountInfo", params: ["AybcEps9z8eUug3ct6L7KkLMH3SVG2Ss3dRVya7ave9n"]},
      allowed,
    );
    expect("method" in okAcct && okAcct.method).toBe("getAccountInfo");
    if ("params" in okAcct) {
      expect((okAcct.params[1] as {dataSlice?: {length: number}}).dataSlice?.length).toBe(4096);
    }

    // getSignatureStatuses forces searchTransactionHistory: false (OPS-R1-H05)
    const okSigs = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 4, method: "getSignatureStatuses", params: [["1".repeat(80)]]},
      allowed,
    );
    expect("params" in okSigs && (okSigs.params[1] as {searchTransactionHistory: boolean}).searchTransactionHistory).toBe(false);

    // R2-H04: getTokenAccountBalance rejects arbitrary third-party SPL accounts; derives canonical ATA from [owner, mint]
    const badTokBal = validateSolanaWalletRpc(
      {jsonrpc: "2.0", id: 5, method: "getTokenAccountBalance", params: ["4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb"]},
      allowed,
    );
    expect("error" in badTokBal && badTokBal.error.code).toBe(-32602);
    const okTokBal = validateSolanaWalletRpc(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "getTokenAccountBalance",
        params: [SOLANA_BRIDGE.solanaOpsSafeVault, SOLANA_BRIDGE.solanaUsdcMint],
      },
      allowed,
      new Set([SOLANA_BRIDGE.solanaUsdcMint]),
    );
    expect("params" in okTokBal && okTokBal.params[0]).toBe("Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ");

    // R2-H04: Rate limiter uses rightmost XFF / Vercel IP so spoofing leftmost X-Forwarded-For CANNOT bypass!
    const spoof1 = new Request("https://forestroadvault.com/api/solana/rpc", {
      headers: {"x-forwarded-for": "1.2.3.4, 203.0.113.9"},
    });
    const spoof2 = new Request("https://forestroadvault.com/api/solana/rpc", {
      headers: {"x-forwarded-for": "5.6.7.8, 203.0.113.9"},
    });
    expect(checkSolanaClientRateLimit(spoof1, "test-rl", 1, 1000)).toBeNull();
    expect(checkSolanaClientRateLimit(spoof2, "test-rl", 1, 1001)?.status).toBe(429);

    // R2-L03: loadSolanaReadAccess pairs build + server switches (mismatched buy build OFF + market server ON fails closed!)
    expect(() =>
      loadSolanaReadAccess({
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_SOLANA_BUY: "true",
        SOLANA_KAMINO_MARKET_ENABLED: "true", // build switch is for BUY, server switch is for KAMINO -> mismatched!
        SOLANA_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=ok",
      }),
    ).toThrow();

    // SSRF protection rejects cloud metadata, .internal/.local, multicast, and private IPs (OPS-R1-L04)
    expect(() => parseSolanaRpcUrl("http://169.254.169.254/latest/meta-data", {NODE_ENV: "production"})).toThrow();
    expect(() => parseSolanaRpcUrl("https://10.0.0.1/rpc", {NODE_ENV: "production"})).toThrow();
    expect(() => parseSolanaRpcUrl("https://service.internal/rpc", {NODE_ENV: "production"})).toThrow();
    expect(() => parseSolanaRpcUrl("https://224.0.0.1/rpc", {NODE_ENV: "production"})).toThrow();
    expect(() => parseSolanaRpcUrl("https://user:pass@rpc.helius.xyz/", {NODE_ENV: "production"})).toThrow();
    expect(parseSolanaRpcUrl("https://mainnet.helius-rpc.com/?api-key=ok", {NODE_ENV: "production"})).toContain("https://");
  });

  it("authenticates Circle Iris BurnMessageV2 and rejects spoofed senders or zero txHash (OPS-R1-H06)", async () => {
    const composer: Address = "0x3333333333333333333333333333333333333333";
    const goodMsg = makeIrisBurnMessageHex(composer);
    const spoofMsg = makeIrisBurnMessageHex("0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    const fullAtt = `0x${"ab".repeat(130)}`;

    const verified = parseAndVerifySolanaIrisMessage(
      {status: "complete", message: goodMsg, attestation: fullAtt},
      composer,
    );
    expect(verified?.status).toBe("complete");
    expect(verified?.mintRecipient).toBe("Eu5QZdmHQvs7WtL2fzzHP9NEHvz38Hh9cTDToHojNaYJ");

    // Short attestation stays "pending"
    expect(
      parseAndVerifySolanaIrisMessage({status: "complete", message: goodMsg, attestation: "0x1234"}, composer)?.status,
    ).toBe("pending");

    // Wrong messageSender dropped (returns null)
    expect(
      parseAndVerifySolanaIrisMessage({status: "complete", message: spoofMsg, attestation: fullAtt}, composer),
    ).toBeNull();

    // R2-H05: Non-376B trailing bytes and non-65B-multiple attestation rejected/pending; Fast expiration detected!
    expect(
      parseAndVerifySolanaIrisMessage({status: "complete", message: `${goodMsg}00`, attestation: fullAtt}, composer),
    ).toBeNull();
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: goodMsg, attestation: `0x${"ab".repeat(131)}`},
        composer,
      )?.status,
    ).toBe("pending");
    // R2-H05 + OPS-R3-H04: Fast Transfer expiration checks destination Solana slot BEFORE "complete"!
    const fastExpBuf = Buffer.from(goodMsg.slice(2), "hex");
    fastExpBuf.writeUInt32BE(1000, 144); // finalityThresholdExecuted = 1000 (Fast)
    fastExpBuf.writeBigUInt64BE(370_000_000n, 368); // expirationBlock = Solana slot 370_000_000
    const fastExpHex = `0x${fastExpBuf.toString("hex")}`;

    // Already-attested Fast transfer whose Solana expiration slot passed and nonce is confirmed UNUSED reports "expired"
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: fastExpHex, attestation: fullAtt},
        composer,
        370_000_005n,
        false,
      )?.status,
    ).toBe("expired");
    // CRV-WEB-17: If on-chain nonce check is unavailable (undefined), fail closed to "pending" rather than false "expired"
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: fastExpHex, attestation: fullAtt},
        composer,
        370_000_005n,
        undefined,
      )?.status,
    ).toBe("pending");

    // Same Fast transfer BEFORE its Solana expiration slot reports "complete"
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: fastExpHex, attestation: fullAtt},
        composer,
        369_999_990n,
      )?.status,
    ).toBe("complete");

    // CRV-SOL-08 (1): Already-delivered Fast transfer (on-chain used_nonce exists) MUST stay "complete"
    // even AFTER expirationBlock has passed!
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: fastExpHex, attestation: fullAtt},
        composer,
        370_000_500n,
        true,
      )?.status,
    ).toBe("complete");

    // CRV-SOL-08 (2): Unfinalized Fast transfer MUST fail CLOSED to "pending" when currentSolanaSlot is undefined!
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: fastExpHex, attestation: fullAtt},
        composer,
        undefined,
      )?.status,
    ).toBe("pending");

    // Standard finalized transfer (finalityThresholdExecuted = 2000) NEVER expires on Solana slot!
    const stdBuf = Buffer.from(goodMsg.slice(2), "hex");
    stdBuf.writeUInt32BE(2000, 144);
    stdBuf.writeBigUInt64BE(370_000_000n, 368);
    expect(
      parseAndVerifySolanaIrisMessage(
        {status: "complete", message: `0x${stdBuf.toString("hex")}`, attestation: fullAtt},
        composer,
        370_000_005n,
      )?.status,
    ).toBe("complete");

    // CRV-SOL-08-DUST: 1-lamport SystemProgram dust or wrong-owner/empty PDA MUST NOT report delivered!
    expect(isValidSolanaUsedNonceAccount({value: null})).toBe(false);
    expect(
      isValidSolanaUsedNonceAccount({
        value: {owner: "11111111111111111111111111111111", data: ["", "base64"], lamports: 1},
      }),
    ).toBe(false);
    expect(
      isValidSolanaUsedNonceAccount({
        value: {owner: SOLANA_BRIDGE.solanaMessageTransmitterV2, data: ["", "base64"], lamports: 1},
      }),
    ).toBe(false);
    expect(
      isValidSolanaUsedNonceAccount({
        value: {
          owner: SOLANA_BRIDGE.solanaMessageTransmitterV2,
          data: [Buffer.alloc(16, 1).toString("base64"), "base64"],
          lamports: 1_000_000,
        },
      }),
    ).toBe(true);

    // Zero txHash returns 400
    process.env.NEXT_PUBLIC_CHAIN_ID = "1";
    process.env.NEXT_PUBLIC_SOLANA_REDEEM = "true";
    process.env.SOLANA_BRIDGE_BINDINGS_JSON = SAMPLE_BINDINGS;
    const zeroReq = new Request(
      `https://forestroadvault.com/api/solana/redeem/status?txHash=0x${"0".repeat(64)}`,
    );
    expect((await redeemStatusRoute.GET(zeroReq)).status).toBe(400);
  });
});
