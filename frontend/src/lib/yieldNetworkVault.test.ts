import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeAbiParameters,
  encodeFunctionData,
  decodeFunctionResult,
  type Address,
} from "viem";
import {QUEUE_ABI} from "@/lib/abi";
import {
  YIELD_NETWORK_VAULT_ABI,
  YIELD_NETWORK_VAULT_WRITE_ABI,
  YN_VAULT_RPC_SIGNATURES,
  computeYnPrincipalBasisDisplay,
  decodeQueueRequestTuple,
  decodeYnWriteError,
  estimate90DayLaunchFloor,
  formatSafeUtcTimestamp,
  formatYnDuration,
  parseExactDecimalInput,
  ynVaultAddress,
  ynVaultBuildEnabled,
} from "@/lib/yieldNetworkVault";
import {defaultAllowedCallAddresses, rpcProxyEntryRefusal} from "@/lib/rpcProxy.server";
import {generateMetadata as generateYnMetadata} from "@/app/yn/page";

const SAMPLE_YN_VAULT: Address = "0x31DF0240c577f16b73b6B7D5ba02268565321220";

describe("yieldNetworkVault", () => {
  it("defaults build switch OFF unless explicitly exact 'true' and validates addresses", () => {
    expect(ynVaultBuildEnabled(undefined)).toBe(false);
    expect(ynVaultBuildEnabled("")).toBe(false);
    expect(ynVaultBuildEnabled("false")).toBe(false);
    expect(ynVaultBuildEnabled("true ")).toBe(false);
    expect(ynVaultBuildEnabled("1")).toBe(false);
    expect(ynVaultBuildEnabled("true")).toBe(true);

    expect(ynVaultAddress(undefined)).toBeNull();
    expect(ynVaultAddress("0x0000000000000000000000000000000000000000")).toBeNull();
    expect(ynVaultAddress("not-an-address")).toBeNull();
    // CRV-YN-FE-02: Strict EIP-55 checksum & zero whitespace padding required!
    expect(ynVaultAddress("0x31df0240c577f16b73b6b7d5ba02268565321220")).toBeNull();
    expect(ynVaultAddress(`  ${SAMPLE_YN_VAULT}  `)).toBeNull();
    expect(ynVaultAddress("0x31df0240c577f16b73b6B7D5ba02268565321220")).toBeNull();
    expect(ynVaultAddress(SAMPLE_YN_VAULT)).toBe(SAMPLE_YN_VAULT);
  });

  it("matches compiled YieldNetworkVault.sol ABI for every declared read/write function and custom error", () => {
    const artifactPath = path.resolve(
      process.cwd(),
      "../contracts/out/YieldNetworkVault.sol/YieldNetworkVault.json",
    );
    const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as {
      abi: Array<{type: string; name?: string; inputs?: Array<{type: string}>; outputs?: Array<{type: string}>}>;
    };
    const artifactKey = (item: {type: string; name?: string; inputs?: readonly {type: string}[]}) =>
      `${item.type}:${item.name ?? ""}(${(item.inputs ?? []).map((i) => i.type).join(",")})`;

    const compiledMap = new Map(artifact.abi.map((item) => [artifactKey(item), item]));
    for (const entry of YIELD_NETWORK_VAULT_ABI) {
      if (entry.type === "function" || entry.type === "error") {
        const compiled = compiledMap.get(artifactKey(entry));
        expect(compiled, artifactKey(entry)).toBeDefined();
        if (entry.type === "function" && compiled) {
          const frontendOuts = (entry.outputs ?? []).map((o) => o.type).join(",");
          const compiledOuts = (compiled.outputs ?? []).map((o) => o.type).join(",");
          expect(frontendOuts, `${entry.name} outputs`).toBe(compiledOuts);
        }
      }
    }
    // Write ABI must include canonical downstream protocol errors (`[H-02]`) and omit removed v4 surplus errors
    const writeErrorNames = new Set(
      YIELD_NETWORK_VAULT_WRITE_ABI.filter((e) => e.type === "error").map((e) => ("name" in e ? e.name : "")),
    );
    expect(writeErrorNames.has("Queue_BelowMinRedemption")).toBe(true);
    expect(writeErrorNames.has("Controller_SlippageExceeded")).toBe(true);
    expect(writeErrorNames.has("YN_ShortfallLockedUntilProgramEndOrExit")).toBe(true);
    expect(writeErrorNames.has("YN_AccrualStale")).toBe(true);
    expect(writeErrorNames.has("YN_InsufficientSurplusShares")).toBe(false);
  });

  it("decodes viem positional 5-tuple from RedemptionQueue.request(uint256) ([C-01])", () => {
    const encoded = encodeAbiParameters(
      [
        {type: "address"},
        {type: "uint256"},
        {type: "uint256"},
        {type: "uint256"},
        {type: "uint256"},
      ],
      [SAMPLE_YN_VAULT, 50_000n * 10n ** 24n, 12_345n * 10n ** 18n, 7n, 1_800_000_000n],
    );
    const decodedByViem = decodeFunctionResult({
      abi: QUEUE_ABI,
      functionName: "request",
      data: encoded,
    });
    const parsed = decodeQueueRequestTuple(decodedByViem);
    expect(parsed).not.toBeNull();
    expect(parsed!.owner.toLowerCase()).toBe(SAMPLE_YN_VAULT.toLowerCase());
    expect(parsed!.sharesRemaining).toBe(50_000n * 10n ** 24n);
    expect(parsed!.assetsClaimable).toBe(12_345n * 10n ** 18n);
    expect(parsed!.epochRequested).toBe(7n);
    expect(parsed!.requestedAt).toBe(1_800_000_000);
    expect(decodeQueueRequestTuple({shares: 1n})).toBeNull();
  });

  it("rejects excess fractional digits in parseExactDecimalInput and never rounds up ([M-02])", () => {
    expect(parseExactDecimalInput("100.123456", 6)).toEqual({value: 100_123_456n, error: null});
    expect(parseExactDecimalInput("1,000.5", 6)).toEqual({value: 1_000_500_000n, error: null});
    expect(parseExactDecimalInput("1.1234567", 6).value).toBeNull();
    expect(parseExactDecimalInput("1.1234567", 6).error).toMatch(/Maximum 6 decimal/i);
    expect(parseExactDecimalInput("0.9999999", 6).value).toBeNull();
    expect(parseExactDecimalInput("0", 6).value).toBeNull();
    expect(parseExactDecimalInput("-5", 6).value).toBeNull();
  });

  it("computes exact 90-day 14% / 13% / 12% simple-APR floor and handles adversarial inputs without NaN ([M-01])", () => {
    const est = estimate90DayLaunchFloor(1_000_000, 10.5);
    expect(est.coveredDays).toBe(90);
    expect(est.tiers).toHaveLength(3);
    expect(est.totalRequiredFloorUsd).toBeCloseTo((1_000_000 * 30 * (0.14 + 0.13 + 0.12)) / 365, 2);
    expect(est.totalBaseYieldUsd).toBeCloseTo((1_000_000 * 90 * 0.105) / 365, 2);
    expect(est.totalSylvaShortfallUsd).toBeCloseTo(est.totalRequiredFloorUsd - est.totalBaseYieldUsd, 2);
    expect(est.totalAboveFloorUpsideUsd).toBe(0);
    expect(est.totalCombinedYieldUsd).toBeCloseTo(est.totalRequiredFloorUsd, 2);
    expect(est.blendedAprPct).toBeCloseTo(13.0, 2);

    // Above-floor variable APR yields zero shortfall AND 100% upside pass-through to depositors (16.50% blended)
    const aboveFloor = estimate90DayLaunchFloor(1_000_000, 16.5);
    expect(aboveFloor.totalSylvaShortfallUsd).toBe(0);
    expect(aboveFloor.totalAboveFloorUpsideUsd).toBeCloseTo(
      aboveFloor.totalBaseYieldUsd - aboveFloor.totalRequiredFloorUsd,
      2,
    );
    expect(aboveFloor.totalCombinedYieldUsd).toBeCloseTo(aboveFloor.totalBaseYieldUsd, 2);
    expect(aboveFloor.blendedAprPct).toBeCloseTo(16.5, 2);

    // Mid-program depositor entering at Day 45 sees exactly 45 remaining days
    const mid = estimate90DayLaunchFloor(1_000_000, 10.0, 45);
    expect(mid.coveredDays).toBe(45);
    expect(mid.tiers[0].days).toBe(0);
    expect(mid.tiers[1].days).toBe(15);
    expect(mid.tiers[2].days).toBe(30);

    // Exact break-even APRs MUST evaluate to exact 0 (zero IEEE-754 drift -> no "+$0.00 Sylva")
    for (const principal of [25_000, 50_000, 100_000, 1_000_000]) {
      const breakeven90 = estimate90DayLaunchFloor(principal, 13.0, 0);
      expect(breakeven90.totalSylvaShortfallUsd).toBe(0);
      expect(breakeven90.totalAboveFloorUpsideUsd).toBe(0);
      expect(breakeven90.tiers[1].sylvaShortfallUsd).toBe(0);
      expect(breakeven90.tiers[1].aboveFloorUpsideUsd).toBe(0);
    }
    const breakeven60 = estimate90DayLaunchFloor(1_000_000, 12.5, 30);
    expect(breakeven60.totalSylvaShortfallUsd).toBe(0);
    expect(breakeven60.totalAboveFloorUpsideUsd).toBe(0);

    // Adversarial huge / NaN / Infinity inputs MUST NEVER return NaN or Infinity
    for (const [p, apr] of [
      [1_000_000, 1e308],
      [1e308, 1e308],
      [Number.NaN, Number.POSITIVE_INFINITY],
      [-500, -10],
    ]) {
      const adv = estimate90DayLaunchFloor(p, apr);
      expect(Number.isFinite(adv.totalRequiredFloorUsd)).toBe(true);
      expect(Number.isFinite(adv.totalBaseYieldUsd)).toBe(true);
      expect(Number.isFinite(adv.totalSylvaShortfallUsd)).toBe(true);
      expect(Number.isFinite(adv.blendedAprPct)).toBe(true);
    }
  });

  it("decodes YN and canonical protocol ContractFunctionRevertedError safely without BigInt JSON crashes ([H-02])", () => {
    const makeRevert = (errorName: string) => {
      const revert = Object.create(ContractFunctionRevertedError.prototype) as ContractFunctionRevertedError;
      Object.defineProperty(revert, "data", {value: {errorName, args: []}, configurable: true});
      const outer = new BaseError("Execution reverted", {cause: revert});
      return outer;
    };

    expect(decodeYnWriteError(makeRevert("YN_ShortfallLockedUntilProgramEndOrExit")).message).toMatch(/90-day/i);
    expect(decodeYnWriteError(makeRevert("YN_AccrualStale")).message).toMatch(/checkpointAccrual/i);
    expect(decodeYnWriteError(makeRevert("YN_DepositBelowMinimum")).message).toMatch(/\$1,000/);
    expect(decodeYnWriteError(makeRevert("Queue_BelowMinRedemption")).message).toMatch(/\$1 minimum/i);
    expect(decodeYnWriteError(makeRevert("Controller_SlippageExceeded")).message).toMatch(/minimum USDC/i);

    // Non-Error object containing BigInt must NEVER throw TypeError
    expect(() => decodeYnWriteError({code: 4001, value: 123n})).not.toThrow();
  });

  it("formats timestamps safely within ECMAScript Date bounds and formats durations ([M-07])", () => {
    expect(formatSafeUtcTimestamp(1_800_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
    expect(formatSafeUtcTimestamp(0)).toBe("–");
    expect(formatSafeUtcTimestamp(18_446_744_073_709_551_615n)).toBe("–");
    expect(formatSafeUtcTimestamp(Number.MAX_SAFE_INTEGER)).toBe("–");
    expect(formatYnDuration(90 * 86_400)).toBe("90d 0h");
    expect(formatYnDuration(0)).toBe("Ended");
  });

  it("emits noindex/nofollow without a conflicting canonical URL on /yn when enabled and notFound when disabled ([M-05], [LOW-01])", () => {
    const prevEn = process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
    const prevAddr = process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
    try {
      process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = "true";
      process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = SAMPLE_YN_VAULT;
      const ynPageMetadata = generateYnMetadata();
      expect(ynPageMetadata.robots).toEqual({index: false, follow: false});
      expect(ynPageMetadata.alternates?.canonical).toBeNull();
    } finally {
      if (prevEn === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ENABLED;
      else process.env.NEXT_PUBLIC_YN_VAULT_ENABLED = prevEn;
      if (prevAddr === undefined) delete process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS;
      else process.env.NEXT_PUBLIC_YN_VAULT_ADDRESS = prevAddr;
    }
  });

  it("permits YieldNetworkVault /yn RPC calls ONLY when enabled via hermetic env injection and blocks when disabled ([C-02], [MEDIUM-02])", () => {
    const enabledEnv = {
      NEXT_PUBLIC_YN_VAULT_ENABLED: "true",
      NEXT_PUBLIC_YN_VAULT_ADDRESS: SAMPLE_YN_VAULT,
    };
    const disabledEnv = {
      NEXT_PUBLIC_YN_VAULT_ENABLED: "false",
      NEXT_PUBLIC_YN_VAULT_ADDRESS: SAMPLE_YN_VAULT,
    };

    const allowedWhenOn = defaultAllowedCallAddresses(1, enabledEnv);
    const allowedWhenOff = defaultAllowedCallAddresses(1, disabledEnv);
    expect(allowedWhenOn?.has(SAMPLE_YN_VAULT.toLowerCase())).toBe(true);
    expect(allowedWhenOff?.has(SAMPLE_YN_VAULT.toLowerCase())).toBe(false);

    // Hermetic env forwarding (ZERO global process.env mutation!) — least-privilege 22 reads + 7 depth-0 writes
    const sampleCalls = [
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "tvlCapUsdc"}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "programState"}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "getUserRequestCount", args: [SAMPLE_YN_VAULT]}),
      encodeFunctionData({
        abi: YIELD_NETWORK_VAULT_ABI,
        functionName: "getUserRequestIdsSlice",
        args: [SAMPLE_YN_VAULT, 0n, 20n],
      }),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "previewUserShortfall", args: [SAMPLE_YN_VAULT]}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "previewUserFloor", args: [SAMPLE_YN_VAULT]}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "requestWithdrawAll", args: [1n]}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "withdrawDustAsSUSDfr"}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "deposit", args: [1_000_000_000n, 1n, 1_900_000_000n]}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "claimWithdrawal", args: [1n, 1n, 1_900_000_000n]}),
      encodeFunctionData({abi: YIELD_NETWORK_VAULT_ABI, functionName: "claimShortfall"}),
    ];
    for (const data of sampleCalls) {
      const refusal = rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: SAMPLE_YN_VAULT, data}, "latest"]},
        {chainId: 1, env: enabledEnv},
      );
      expect(refusal).toBeNull();
      const refusedWhenOff = rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: SAMPLE_YN_VAULT, data}, "latest"]},
        {chainId: 1, env: disabledEnv},
      );
      expect(refusedWhenOff?.code).toBe(-32602);
    }
    // Admin-only / unused selectors (including checkpoint() 0xc2c4c5c1) MUST be refused (-32602)
    for (const unusedSel of ["0x42246266", "0xc2c4c5c1"] as const) {
      const blocked = rpcProxyEntryRefusal(
        {method: "eth_call", params: [{to: SAMPLE_YN_VAULT, data: unusedSel}, "latest"]},
        {chainId: 1, env: enabledEnv},
      );
      expect(blocked?.code).toBe(-32602);
    }
    expect(YN_VAULT_RPC_SIGNATURES.length).toBe(29);
  });

  it("H-02 (YN-01 / D094a): computeYnPrincipalBasisDisplay handles all 4 Layer-3 loss scenarios without Day 90 jump or false labels", () => {
    const E18 = 10n ** 18n;

    // (a) Pure in-term depositor ($1,000 before 20% loss -> $800 surviving) at Day 89 AND Day 90 (pre-finalization / unsettled)
    const day89InTerm = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_000n * E18,
      depositedBasis18: 1_000n * E18,
      lossScaleWad: 800_000_000_000_000_000n,
      programState: 3,
      programSettled: false,
      cumReq18: 30n * E18,
      cumActSigned18: 25n * E18,
      claimedShortfall18: 0n,
    });
    expect(day89InTerm).toEqual({
      primaryAmount18: 800n * E18,
      label: "Surviving principal basis (loss-adjusted)",
      secondaryAmount18: 1_000n * E18,
      secondaryLabel: "Unscaled deposited basis",
    });

    const day90UnsettledInTerm = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_000n * E18,
      depositedBasis18: 1_000n * E18,
      lossScaleWad: 800_000_000_000_000_000n,
      programState: 4,
      programSettled: false,
      cumReq18: 30n * E18,
      cumActSigned18: 25n * E18,
      claimedShortfall18: 0n,
    });
    expect(day90UnsettledInTerm).toEqual(day89InTerm);
    expect(day90UnsettledInTerm?.primaryAmount18).toBe(800n * E18);

    // (b) Pure post-term depositor after finalization ($1,000 at historical 0.8 scale) -> $1,000 unscaled, no misleading secondary
    const purePostTerm = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_000n * E18,
      depositedBasis18: 1_000n * E18,
      lossScaleWad: 800_000_000_000_000_000n,
      programState: 4,
      programSettled: true,
      cumReq18: 0n,
      cumActSigned18: 0n,
      claimedShortfall18: 0n,
    });
    expect(purePostTerm).toEqual({
      primaryAmount18: 1_000n * E18,
      label: "Post-term deposit basis (unscaled)",
    });
    expect(purePostTerm?.secondaryAmount18).toBeUndefined();
    expect(purePostTerm?.secondaryLabel).toBeUndefined();

    // (c) Mixed in-term + post-term settled account -> honest labels, zero false "excludes post-term scaling" claim
    const mixedSettled = computeYnPrincipalBasisDisplay({
      activePrincipal18: 2_000n * E18,
      depositedBasis18: 2_000n * E18,
      lossScaleWad: 800_000_000_000_000_000n,
      programState: 4,
      programSettled: true,
      cumReq18: 30n * E18,
      cumActSigned18: 25n * E18,
      claimedShortfall18: 0n,
    });
    expect(mixedSettled).toEqual({
      primaryAmount18: 2_000n * E18,
      label: "Cumulative deposited basis (unscaled; includes any post-term deposits)",
      secondaryAmount18: 1_600n * E18,
      secondaryLabel: "Conservative lower bound if all active basis were in-term (loss-scaled)",
    });
    expect(mixedSettled?.secondaryLabel).not.toMatch(/excludes post-term scaling/i);

    // (d) Post-loss in-term depositor (deposited $500 at 0.4 scale -> activePrincipal18 = 1250e18, depositedBasis18 = 500e18) -> stays $500
    const postLossInTermDay89 = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_250n * E18,
      depositedBasis18: 500n * E18,
      lossScaleWad: 400_000_000_000_000_000n,
      programState: 3,
      programSettled: false,
      cumReq18: 0n,
      cumActSigned18: 0n,
      claimedShortfall18: 0n,
    });
    expect(postLossInTermDay89?.primaryAmount18).toBe(500n * E18);
    expect(postLossInTermDay89?.label).toBe("Surviving principal basis (loss-adjusted)");

    const postLossInTermDay90PreFinal = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_250n * E18,
      depositedBasis18: 500n * E18,
      lossScaleWad: 400_000_000_000_000_000n,
      programState: 4,
      programSettled: false,
      cumReq18: 0n,
      cumActSigned18: 0n,
      claimedShortfall18: 0n,
    });
    expect(postLossInTermDay90PreFinal?.primaryAmount18).toBe(500n * E18);
    expect(postLossInTermDay90PreFinal?.label).toBe("Surviving principal basis (loss-adjusted)");

    // Even if settled with zero accrual counters, activePrincipal18 !== depositedBasis18 prevents misclassifying as post-term-only
    const postLossSettled = computeYnPrincipalBasisDisplay({
      activePrincipal18: 1_250n * E18,
      depositedBasis18: 500n * E18,
      lossScaleWad: 400_000_000_000_000_000n,
      programState: 4,
      programSettled: true,
      cumReq18: 0n,
      cumActSigned18: 0n,
      claimedShortfall18: 0n,
    });
    expect(postLossSettled?.primaryAmount18).toBe(500n * E18);
    expect(postLossSettled?.label).not.toBe("Post-term deposit basis (unscaled)");
  });
});
