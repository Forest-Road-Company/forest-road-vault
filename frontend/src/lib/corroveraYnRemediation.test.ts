import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeFunctionData, getAddress, parseAbi, toFunctionSelector} from "viem";
import {spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

import {CONTRACTS} from "@/config/contracts";
import {
  handleRpcProxyRequest,
  resetRpcProxyStateForTests,
  rpcProxyEntryRefusal,
  RPC_PROXY_MAX_MULTICALL_CALLS,
} from "@/lib/rpcProxy.server";
import {
  estimate90DayLaunchFloor,
  formatYnDuration,
  parseExactDecimalInput,
  YIELD_NETWORK_VAULT_ABI,
  YN_ERROR_MESSAGES,
  YN_VAULT_READ_SIGNATURES,
  YN_VAULT_WRITE_SIGNATURES,
  ynSylvaAddress,
  ynVaultAddress,
} from "@/lib/yieldNetworkVault";
import {evaluateRpcProxyBuild, resolveYnPreExemptionBuild} from "../../next.config";
import {isYnPointsEnabled} from "@/lib/ynPointsFlag.server";
import * as PointsPageMod from "@/app/points/page";
import * as YnPageMod from "@/app/yn/page";

const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const YN_VAULT = "0x31DF0240c577f16b73b6B7D5ba02268565321220";
const QUEUE = CONTRACTS.RedemptionQueue!;

const MULTICALL3_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "function aggregate3(Call3[] calls) returns ((bool success, bytes returnData)[])",
]);

const YN_WRITE_ABI = parseAbi([
  "function deposit(uint256 usdcAmount, uint256 minSharesOut, uint256 deadline) returns (uint256)",
  "function requestWithdraw(uint256 shares) returns (uint256)",
  "function requestWithdrawAll(uint256 minSharesOut) returns (uint256, uint256)",
  "function withdrawDustAsSUSDfr() returns (uint256)",
  "function claimWithdrawal(uint256 queueRequestId, uint256 minUsdcOut, uint256 deadline) returns (uint256)",
  "function claimWithdrawalAsUSDfr(uint256 queueRequestId) returns (uint256)",
  "function claimShortfall() returns (uint256)",
  "function checkpoint()",
  "function getUserRequestIds(address) view returns (uint256[])",
  "function withdrawals(uint256) view returns (address, uint256, uint64, uint256)",
]);

const QUEUE_READ_ABI = parseAbi([
  "function request(uint256) view returns (address, uint256, uint256, uint256, uint256)",
  "function eligibleToSettleAt(uint256) view returns (uint256)",
]);

const TEST_ENV: Record<string, string | undefined> = {
  NEXT_PUBLIC_CHAIN_ID: "1",
  NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
  NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
  RPC_PROXY_UPSTREAM_URL: "https://upstream.invalid/rpc",
};

function makeProxyRequest(body: unknown): Request {
  return new Request("https://forestroadvault.com/api/rpc", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://forestroadvault.com",
    },
    body: JSON.stringify(body),
  });
}

describe("Corrovera Audit Remediation — YieldNetworkVault v4.0 Proxy, Lib, Manifest & Merge-Base Gates", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    resetRpcProxyStateForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("CRV-YN-FE-01 [HIGH]: refuses ALL 7 state-changing YN write selectors at depth=1 inside Multicall3.aggregate3 and removes checkpoint()/unused selectors", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1"}), {
        status: 200,
        headers: {"content-type": "application/json"},
      }),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const writePayloads = [
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "deposit", args: [100_000_000n, 1n, 1_900_000_000n]}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "requestWithdraw", args: [10n ** 24n]}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "requestWithdrawAll", args: [1n]}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "withdrawDustAsSUSDfr", args: []}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "claimWithdrawal", args: [1n, 1n, 1_900_000_000n]}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "claimWithdrawalAsUSDfr", args: [1n]}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "claimShortfall", args: []}),
    ];

    // Top-level (depth=0) simulation remains permitted for wallet pre-flight checks
    for (const payload of writePayloads) {
      expect(
        rpcProxyEntryRefusal(
          {method: "eth_call", params: [{to: YN_VAULT, data: payload}, "latest"]},
          {chainId: 1, env: TEST_ENV},
        ),
      ).toBeNull();
    }

    // EVERY write selector MUST be refused (-32602) when nested at depth=1 inside Multicall3.aggregate3!
    for (const payload of writePayloads) {
      const mcData = encodeFunctionData({
        abi: MULTICALL3_ABI,
        functionName: "aggregate3",
        args: [[{target: YN_VAULT as `0x${string}`, allowFailure: true, callData: payload}]],
      });
      const res = await handleRpcProxyRequest(
        makeProxyRequest({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to: MULTICALL3, data: mcData}, "latest"]}),
        {upstreamUrl: "https://upstream.invalid/rpc", chainId: 1, env: TEST_ENV},
      );
      const json = (await res.json()) as {error?: {code: number}};
      expect(json.error?.code).toBe(-32602);
    }

    // Unused checkpoint(), unpaginated getUserRequestIds(address), and removed v4 selectors are refused even at depth=0!
    for (const unusedCall of [
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "checkpoint", args: []}),
      encodeFunctionData({abi: YN_WRITE_ABI, functionName: "getUserRequestIds", args: [YN_VAULT]}),
      `${toFunctionSelector("previewUserFixedTerm(address)")}${"0".repeat(64)}`,
      `${toFunctionSelector("claimSurplusShares(address,uint256)")}${"0".repeat(128)}`,
    ]) {
      expect(
        rpcProxyEntryRefusal(
          {method: "eth_call", params: [{to: YN_VAULT, data: unusedCall}, "latest"]},
          {chainId: 1, env: TEST_ENV},
        )?.code,
      ).toBe(-32602);
    }

    // Upstream was NEVER called for any refused nested write!
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(YN_VAULT_READ_SIGNATURES.length).toBe(22);
    expect(YN_VAULT_READ_SIGNATURES).toContain("previewUserFloor(address)");
    expect(YN_VAULT_READ_SIGNATURES).not.toContain("previewUserFixedTerm(address)");
    expect(YN_VAULT_WRITE_SIGNATURES.length).toBe(7);
  });

  it("CRV-YN-FE-02 [HIGH]: rejects whitespace-padded / invalid-EIP-55 addresses and enforces committed manifest SHA-256 + live chain-1 verification", () => {
    const badChecksumPadded = "  0x31df0240c577f16b73b6B7D5ba02268565321220  ";
    const badChecksumUnpadded = "0x31df0240c577f16b73b6B7D5ba02268565321220";
    const lowercaseOnly = YN_VAULT.toLowerCase();
    const paddedValid = ` ${YN_VAULT} `;

    expect(ynVaultAddress(badChecksumPadded)).toBeNull();
    expect(ynVaultAddress(badChecksumUnpadded)).toBeNull();
    expect(ynVaultAddress(lowercaseOnly)).toBeNull();
    expect(ynVaultAddress(paddedValid)).toBeNull();
    expect(ynVaultAddress(YN_VAULT)).toBe(YN_VAULT);
    expect(ynSylvaAddress(badChecksumUnpadded)).toBeNull();
    expect(ynSylvaAddress(paddedValid)).toBeNull();

    // CRV-YN4-FE-05: Use exact allowlisted tvlCapUsdc() selector (0xdb6b6846) and prove BOTH
    // positive acceptance on valid TEST_ENV AND negative refusal on invalid/padded YN addresses.
    const tvlSel = toFunctionSelector("tvlCapUsdc()");
    expect(tvlSel).toBe("0xdb6b6846");
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: YN_VAULT, data: tvlSel}, "latest"]},
        {chainId: 1, env: TEST_ENV},
      ),
    ).toBeNull();
    const badEnv = {
      NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
      NEXT_PUBLIC_YN_VAULT_ADDRESS: badChecksumPadded,
    };
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: YN_VAULT, data: tvlSel}, "latest"]},
        {chainId: 1, env: badEnv},
      )?.code,
    ).toBe(-32602);
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: YN_VAULT, data: tvlSel}, "latest"]},
        {chainId: 1, env: {NEXT_PUBLIC_YN_VAULT_ENABLED: "false", NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT}},
      )?.code,
    ).toBe(-32602);

    // next.config.ts evaluateRpcProxyBuild rejects missing YN_APPROVED_MANIFEST_SHA256 and invalid EIP-55 on Vercel mainnet
    const vercelBase = {
      VERCEL: "1",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      RPC_PROXY_UPSTREAM_URL: "https://eth-mainnet.g.alchemy.com/v2/demo",
      NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
    };
    expect(
      evaluateRpcProxyBuild({...vercelBase, NEXT_PUBLIC_YN_VAULT_ADDRESS: badChecksumPadded}).problem,
    ).toMatch(/strict EIP-55/i);
    expect(
      evaluateRpcProxyBuild({...vercelBase, NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT}).problem,
    ).toMatch(/YN_APPROVED_MANIFEST_SHA256/);

    // CRV-YN4-FE-05 & CRV-YN4-FE-06d: Execute tools/frontend-env-from-manifest.mjs --verify-build-env
    // behaviorally (no readFileSync grep) across unpinned manifest, bad EIP-55, V2 contract collisions,
    // Multicall3 collision, and sylva===vault collision.
    const manifestCli = resolve(__dirname, "../../../tools/frontend-env-from-manifest.mjs");
    const runGate = (extraEnv: Record<string, string>) =>
      spawnSync(process.execPath, [manifestCli, "--verify-build-env"], {
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          PATH: process.env.PATH ?? "",
          NEXT_PUBLIC_CHAIN_ID: "1",
          NEXT_PUBLIC_RPC_URL: "/api/rpc",
          NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK: "26006832",
          NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION: "1",
          NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
          ...extraEnv,
        },
      });

    // 1. Missing YN_APPROVED_MANIFEST_SHA256 on mainnet
    const rUnpinned = runGate({NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT});
    expect(rUnpinned.status).not.toBe(0);
    expect(rUnpinned.stderr).toMatch(/YN_APPROVED_MANIFEST_SHA256|manifest/i);

    // 2. Padded / invalid EIP-55 address
    const rBadEip55 = runGate({NEXT_PUBLIC_YN_VAULT_ADDRESS: badChecksumPadded});
    expect(rBadEip55.status).not.toBe(0);
    expect(rBadEip55.stderr).toMatch(/EIP-55/i);

    // 3. Canonical V2 protocol contract collisions (PointsModule, ConservativeExitImpairmentSource, FRGovernor, Multicall3)
    for (const rawAddr of [
      "0xef80f6b70fd91f162c2f1be533fc1d270cdea9fa", // PointsModule
      "0x43854ee26d293d9f5e4b01045ed4c2013964e8cc", // ConservativeExitImpairmentSource
      "0x6cbb4ca6769dd4b57f51d1e62a000110b7fd2d1b", // FRGovernor
      "0xca11bde05977b3631167028862be2a173976ca11", // Multicall3
    ]) {
      const forbidden = getAddress(rawAddr);
      const rCol = runGate({NEXT_PUBLIC_YN_VAULT_ADDRESS: forbidden});
      expect(rCol.status, forbidden).not.toBe(0);
      expect(rCol.stderr, forbidden).toMatch(/collide|forbidden/i);
    }

    // 4. sylva === vault collision
    const rSameSylva = runGate({
      NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
      NEXT_PUBLIC_YN_SYLVA_ADDRESS: YN_VAULT,
    });
    expect(rSameSylva.status).not.toBe(0);
    expect(rSameSylva.stderr).toMatch(/must not collide with NEXT_PUBLIC_YN_VAULT_ADDRESS/i);

    // 5. All v5.0 custom errors are present in YIELD_NETWORK_VAULT_ABI & YN_ERROR_MESSAGES (and removed surplus error absent)
    const abiErrorNames = new Set<string>(
      YIELD_NETWORK_VAULT_ABI.filter((item) => item.type === "error").map((item) => item.name),
    );
    for (const errName of [
      "YN_SeniorImpairmentActive",
      "YN_InvalidRecipient",
    ]) {
      expect(abiErrorNames.has(errName), errName).toBe(true);
      expect(YN_ERROR_MESSAGES[errName], errName).toBeTruthy();
    }
    expect(abiErrorNames.has("YN_InsufficientSurplusShares")).toBe(false);
    expect(YN_ERROR_MESSAGES.YN_InsufficientSurplusShares).toBeUndefined();
    expect(abiErrorNames.has("YN_VaultNotProtocolExempt")).toBe(false);
    expect(YN_ERROR_MESSAGES.YN_VaultNotProtocolExempt).toBeUndefined();
    expect(YN_ERROR_MESSAGES.YN_ProgramStillActive).not.toMatch(/surplus/i);
  });

  it("CRV-YN-FE-04 & CRV-YN4-FE-04 [MEDIUM]: parseExactDecimalInput rejects European decimal commas INCLUDING leading-zero 3-decimal forms ('0,500', '0,250', '00,500')", () => {
    for (const bad of ["1,5", "100,50", "10,00", "1,23", "12,3456", ",500", "0,500", "0,250", "0,001", "00,500", "000,500", "0,000"]) {
      const parsed = parseExactDecimalInput(bad, 6);
      expect(parsed.value, bad).toBeNull();
      expect(parsed.error, bad).toMatch(/Invalid number format/i);
    }

    // Valid standard US 3-digit comma groups and dot-decimals continue to parse cleanly
    expect(parseExactDecimalInput("1,000.50", 6)).toEqual({value: 1_000_500_000n, error: null});
    expect(parseExactDecimalInput("1,234,567.89", 6)).toEqual({value: 1_234_567_890_000n, error: null});
    expect(parseExactDecimalInput("1.5", 6)).toEqual({value: 1_500_000n, error: null});
    expect(parseExactDecimalInput("0.500", 6)).toEqual({value: 500_000n, error: null});
  });

  it("CRV-YN-FE-05 [MEDIUM]: paginated page size (20 requests = 60 Multicall3 calls <= 160 cap) succeeds on /api/rpc even for 54+ lifetime requests", async () => {
    const fetchSpy = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const raw = typeof init?.body === "string" ? init.body : "";
      if (raw.includes("eth_chainId")) {
        return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1"}), {
          status: 200,
          headers: {"content-type": "application/json"},
        });
      }
      return new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x"}), {
        status: 200,
        headers: {"content-type": "application/json"},
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    // One page of 20 requests -> 60 Multicall3 sub-calls (well under 160 limit)
    const pageIds = Array.from({length: 20}, (_, i) => BigInt(54 - i));
    const calls = pageIds.flatMap((id) => [
      {
        target: QUEUE as `0x${string}`,
        allowFailure: true,
        callData: encodeFunctionData({abi: QUEUE_READ_ABI, functionName: "request", args: [id]}),
      },
      {
        target: QUEUE as `0x${string}`,
        allowFailure: true,
        callData: encodeFunctionData({abi: QUEUE_READ_ABI, functionName: "eligibleToSettleAt", args: [id]}),
      },
      {
        target: YN_VAULT as `0x${string}`,
        allowFailure: true,
        callData: encodeFunctionData({abi: YN_WRITE_ABI, functionName: "withdrawals", args: [id]}),
      },
    ]);
    expect(calls.length).toBe(60);
    expect(calls.length).toBeLessThanOrEqual(RPC_PROXY_MAX_MULTICALL_CALLS);

    const mcData = encodeFunctionData({abi: MULTICALL3_ABI, functionName: "aggregate3", args: [calls]});
    const res = await handleRpcProxyRequest(
      makeProxyRequest({jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to: MULTICALL3, data: mcData}, "latest"]}),
      {upstreamUrl: "https://upstream.invalid/rpc", chainId: 1, env: TEST_ENV},
    );
    const json = (await res.json()) as {result?: string; error?: unknown};
    expect(res.status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result).toBe("0x");
  });

  it("CRV-YN-FE-09 [LOW]: formatYnDuration renders '< 1m' for 1-59s and estimator flags clamped principal/APR explicitly", () => {
    expect(formatYnDuration(45)).toBe("< 1m");
    expect(formatYnDuration(1)).toBe("< 1m");
    expect(formatYnDuration(60)).toBe("1m");
    expect(formatYnDuration(0)).toBe("Ended");

    const est = estimate90DayLaunchFloor(5_000_000_000_000, 150, 0);
    expect(est.principalClamped).toBe(true);
    expect(est.aprClamped).toBe(true);
    expect(est.principalUsd).toBe(1_000_000_000_000);
    expect(est.assumedVariableAprPct).toBe(100);

    const clean = estimate90DayLaunchFloor(1_000_000, 10.5, 0);
    expect(clean.principalClamped).toBe(false);
    expect(clean.aprClamped).toBe(false);
  });

  it("CRV-YN-MB-01 / MB-02 / MB-04 [CRITICAL/HIGH/MEDIUM]: rebased post-FC6 rpcProxy refuses Multicall3 ABI offset-aliasing zip-bomb, Multicall3 eth_estimateGas, and accessList", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({jsonrpc: "2.0", id: 1, result: "0x1"}), {
        status: 200,
        headers: {"content-type": "application/json"},
      }),
    );
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    // 1. CRV-YN-MB-01 / CRV-YN4-FE-05: 160x aliased Multicall3.aggregate3 zip-bomb using the REAL allowlisted
    //    tvlCapUsdc() selector (0xdb6b6846) MUST be refused (-32602) BEFORE upstream, while a canonical 1-call
    //    Multicall3 with the exact same selector is accepted!
    const tvlSel = toFunctionSelector("tvlCapUsdc()");
    expect(tvlSel).toBe("0xdb6b6846");
    const validYnMc = encodeFunctionData({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      args: [[{target: YN_VAULT as `0x${string}`, allowFailure: true, callData: tvlSel}]],
    });
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: MULTICALL3, data: validYnMc}, "latest"]},
        {chainId: 1, env: TEST_ENV},
      ),
    ).toBeNull();

    const word = (n: bigint) => n.toString(16).padStart(64, "0");
    const addrWord = YN_VAULT.toLowerCase().slice(2).padStart(64, "0");
    const sharedElemOffset = BigInt(160 * 32);
    const readSel = tvlSel.slice(2); // exact allowlisted tvlCapUsdc() = db6b6846
    const sharedElement =
      addrWord +
      word(1n) +
      word(96n) +
      word(4n) +
      readSel.padEnd(64, "0");
    const aliasedZipBomb =
      "0x82ad56cb" +
      word(32n) +
      word(160n) +
      word(sharedElemOffset).repeat(160) +
      sharedElement;

    const zipRes = await handleRpcProxyRequest(
      makeProxyRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{to: MULTICALL3, data: aliasedZipBomb}, "latest"],
      }),
      {upstreamUrl: "https://upstream.invalid/rpc", chainId: 1, env: TEST_ENV},
    );
    const zipJson = (await zipRes.json()) as {error?: {code: number}};
    expect(zipJson.error?.code).toBe(-32602);

    // 2. CRV-YN-MB-02: Multicall3.aggregate3 on eth_estimateGas MUST be refused (-32602)
    const validMc = encodeFunctionData({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      args: [
        [
          {
            target: QUEUE as `0x${string}`,
            allowFailure: true,
            callData: encodeFunctionData({abi: QUEUE_READ_ABI, functionName: "request", args: [1n]}),
          },
        ],
      ],
    });
    expect(
      rpcProxyEntryRefusal(
        {method: "eth_estimateGas", params: [{to: MULTICALL3, data: validMc}, "latest"]},
        {chainId: 1, env: TEST_ENV},
      )?.code,
    ).toBe(-32602);

    // 3. CRV-YN-MB-04: accessList key in eth_call MUST be refused (-32602)
    expect(
      rpcProxyEntryRefusal(
        {
          method: "eth_call",
          params: [
            {
              to: QUEUE,
              data: encodeFunctionData({abi: QUEUE_READ_ABI, functionName: "request", args: [1n]}),
              accessList: [],
            },
            "latest",
          ],
        },
        {chainId: 1, env: TEST_ENV},
      )?.code,
    ).toBe(-32602);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("CRV-YN5-01, CRV-YN5-02, CRV-YN5-04, CRV-YN5-05, CRV-YN5-06: enforces fail-closed YN_POINTS_ENABLED, dynamic SSR, Phase-1 build lock, canonical PointsModule check, and PointsDashboard gating", () => {
    const validSha = "a".repeat(64);
    const vercelYnBase = {
      VERCEL: "1",
      NEXT_PUBLIC_CHAIN_ID: "1",
      NEXT_PUBLIC_RPC_URL: "/api/rpc",
      RPC_PROXY_UPSTREAM_URL: "https://eth-mainnet.g.alchemy.com/v2/demo",
      NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
      NEXT_PUBLIC_YN_VAULT_ADDRESS: YN_VAULT,
      YN_APPROVED_MANIFEST_SHA256: validSha,
    };

    // 1. CRV-YN5-01: evaluateRpcProxyBuild requires explicit "true" or "false" when YN enabled and rejects typos even when disabled
    for (const badVal of [undefined, "", "False", "0", "false ", "true ", "yes"]) {
      expect(
        evaluateRpcProxyBuild({...vercelYnBase, YN_POINTS_ENABLED: badVal}).problem,
        `enabled YN_POINTS_ENABLED=${JSON.stringify(badVal)}`,
      ).toMatch(/YN_POINTS_ENABLED/);
    }
    expect(evaluateRpcProxyBuild({...vercelYnBase, YN_POINTS_ENABLED: "false"}).problem).toBeNull();
    expect(evaluateRpcProxyBuild({...vercelYnBase, YN_POINTS_ENABLED: "true"}).problem).toBeNull();
    expect(
      evaluateRpcProxyBuild({
        ...vercelYnBase,
        NEXT_PUBLIC_YN_VAULT_ENABLED: "false",
        YN_POINTS_ENABLED: "False",
      }).problem,
    ).toMatch(/YN_POINTS_ENABLED/);
    expect(
      evaluateRpcProxyBuild({
        ...vercelYnBase,
        NEXT_PUBLIC_YN_VAULT_ENABLED: "false",
        YN_POINTS_ENABLED: undefined,
      }).problem,
    ).toBeNull();

    // 2. CRV-YN5-01 + CRV-YN5-05: isYnPointsEnabled single fail-closed runtime parser + Phase-1 lock
    for (const badVal of [undefined, "", "false", "False", "0", "false ", "yes"]) {
      expect(
        isYnPointsEnabled({NEXT_PUBLIC_YN_VAULT_ENABLED: "true", YN_POINTS_ENABLED: badVal}, false),
      ).toBe(false);
    }
    expect(isYnPointsEnabled({NEXT_PUBLIC_YN_VAULT_ENABLED: "true", YN_POINTS_ENABLED: "true"}, false)).toBe(true);
    expect(isYnPointsEnabled({NEXT_PUBLIC_YN_VAULT_ENABLED: "true", YN_POINTS_ENABLED: "true"}, true)).toBe(false);
    expect(
      isYnPointsEnabled({
        NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
        YN_POINTS_ENABLED: "true",
        YN_PRE_EXEMPTION_BUILD: "true",
      }),
    ).toBe(false);

    // 3. CRV-YN5-05: resolveYnPreExemptionBuild bakes Phase-1 lock from manifest and fails closed when missing/malformed
    const tmpDir = mkdtempSync(join(tmpdir(), "yn-pre-exempt-"));
    try {
      const p1 = join(tmpDir, "phase1.json");
      const p2 = join(tmpDir, "phase2.json");
      const badJson = join(tmpDir, "bad.json");
      const nullJson = join(tmpDir, "null.json");
      const strFlagJson = join(tmpDir, "strflag.json");
      writeFileSync(p1, JSON.stringify({preExemptionLaunch: true}), "utf8");
      writeFileSync(p2, JSON.stringify({preExemptionLaunch: false}), "utf8");
      writeFileSync(badJson, "{not-json", "utf8");
      writeFileSync(nullJson, "null", "utf8");
      writeFileSync(strFlagJson, JSON.stringify({preExemptionLaunch: "false"}), "utf8");

      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, p1)).toBe("true");
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, p2)).toBe("false");
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, badJson)).toBe("true");
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, nullJson)).toBe("true");
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, strFlagJson)).toBe("true");
      expect(
        resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "true"}, join(tmpDir, "missing.json")),
      ).toBe("true");
      // Mainnet YN-disabled build also locks pre-exemption="true" so runtime toggles cannot bypass build gates
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "1", NEXT_PUBLIC_YN_VAULT_ENABLED: "false"}, p2)).toBe("true");
      expect(resolveYnPreExemptionBuild({NEXT_PUBLIC_CHAIN_ID: "11155111", NEXT_PUBLIC_YN_VAULT_ENABLED: "false"}, p1)).toBe("false");
    } finally {
      rmSync(tmpDir, {recursive: true, force: true});
    }

    // 4. CRV-YN5-02: /points and /yn both opt into dynamic SSR so build-time flag never bakes into static HTML/RSC
    expect(PointsPageMod.dynamic).toBe("force-dynamic");
    expect(YnPageMod.dynamic).toBe("force-dynamic");

    // 5. CRV-YN5-01 & CRV-YN5-04: tools/frontend-env-from-manifest.mjs rejects malformed global YN_POINTS_ENABLED
    //    behaviorally and pins Phase-2 converse + canonical deployment.points in verifyPointsCleanAt
    const manifestCli = resolve(__dirname, "../../../tools/frontend-env-from-manifest.mjs");
    const badGlobalFlag = spawnSync(process.execPath, [manifestCli, "--verify-build-env"], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        NEXT_PUBLIC_CHAIN_ID: "1",
        NEXT_PUBLIC_RPC_URL: "/api/rpc",
        NEXT_PUBLIC_PROTOCOL_DEPLOYMENT_BLOCK: "26006832",
        NEXT_PUBLIC_SUSDFR_FEE_ABI_VERSION: "1",
        NEXT_PUBLIC_YN_VAULT_ENABLED: "false",
        YN_POINTS_ENABLED: "False",
      },
    });
    expect(badGlobalFlag.status).not.toBe(0);
    expect(badGlobalFlag.stderr).toMatch(/YN_POINTS_ENABLED/);

    const gateLibSrc = readFileSync(resolve(__dirname, "../../../tools/lib/yn-manifest-gate.mjs"), "utf8");
    expect(gateLibSrc).toContain("is in Phase-2 (preExemptionLaunch is not true); set YN_POINTS_ENABLED=true");
    expect(gateLibSrc).toContain("const expectedPoints = String(deployment.points ?? \"\").toLowerCase()");
    expect(gateLibSrc).toContain("expected canonical PointsModule");

    // 6. CRV-YN5-06: PointsDashboard gates YnVaultPointsCard on ynPointsEnabled prop
    const dashboardSrc = readFileSync(resolve(__dirname, "../components/app/PointsDashboard.tsx"), "utf8");
    expect(dashboardSrc).toContain("ynPointsEnabled && ynVaultBuildEnabled()");
  });
});
