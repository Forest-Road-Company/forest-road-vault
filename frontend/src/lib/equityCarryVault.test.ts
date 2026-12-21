import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {decodeFunctionData, encodeErrorResult, isAddress, toFunctionSelector} from "viem";
import {
  BEST_EXECUTION_ROUTER_ABI,
  COW_ORDER_ESCROW_READ_ABI,
  EQUITY_CARRY_ORACLE_ABI,
  EQUITY_CARRY_VAULT_ABI,
  MORPHO_BLUE_READ_ABI,
  buildDexSettleDepositSafeBatch,
  buildDexTrancheSafeBatch,
  computeExactSusdfrFloor,
  computeExactTargetFloor,
  computeExpectedSettlementBorrow,
  computeNetEquityCarryApy,
  computePortfolioBreakdown,
  decodeEquityCarryError,
  evaluateEquityDeploymentState,
  evaluateLiveEquityQuote,
  formatLtvBps,
  parseExactDecimalInput,
  resolveEquityCarryVaultConfig,
  resolveEquityCarryVaults,
} from "./equityCarryVault";

const VALID_VAULT = "0x95401dc811bb5740090279Ba06cfA8fcF6113778" as const;
const VALID_FRSPY = "0xFa45Fe8b5461e62EcBA976732C1Fa0de5308465c" as const;

describe("equityCarryVault production helper", () => {
  it("keeps build flag OFF unless explicitly exact 'true'", () => {
    expect(resolveEquityCarryVaultConfig({})).toEqual({enabled: false, vaultAddress: null});
    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "false",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT,
      }),
    ).toEqual({enabled: false, vaultAddress: null});
    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "1",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT,
      }),
    ).toEqual({enabled: false, vaultAddress: null});
  });

  it("enforces strict EIP-55 checksum and rejects whitespace, lowercase, and zero address", () => {
    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT.toLowerCase(),
      }),
    ).toEqual({enabled: false, vaultAddress: null});

    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: ` ${VALID_VAULT}`,
      }),
    ).toEqual({enabled: false, vaultAddress: null});

    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: "0x0000000000000000000000000000000000000000",
      }),
    ).toEqual({enabled: false, vaultAddress: null});

    expect(
      resolveEquityCarryVaultConfig({
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
        NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT,
      }),
    ).toEqual({enabled: true, vaultAddress: VALID_VAULT});
  });

  it("resolves multi-vault frQQQ + frSPY list with strict checksums, deduplication, and empty-string fallback", () => {
    const both = resolveEquityCarryVaults({
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
      NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: VALID_VAULT,
      NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: VALID_FRSPY,
    });
    expect(both.map((v) => ({symbol: v.symbol, address: v.address}))).toEqual([
      {symbol: "frQQQ", address: VALID_VAULT},
      {symbol: "frSPY", address: VALID_FRSPY},
    ]);

    // Empty FRQQQ env falls back to legacy VAULT_ADDRESS; malformed FRQQQ fails closed without fallback
    const fallback = resolveEquityCarryVaults({
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
      NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: "",
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT,
      NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: VALID_FRSPY,
    });
    expect(fallback.map((v) => v.symbol)).toEqual(["frQQQ", "frSPY"]);

    const malformedFrqqq = resolveEquityCarryVaults({
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
      NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: VALID_VAULT.toLowerCase(),
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ADDRESS: VALID_VAULT,
      NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: VALID_FRSPY,
    });
    expect(malformedFrqqq.map((v) => v.symbol)).toEqual(["frSPY"]);

    const dedup = resolveEquityCarryVaults({
      NEXT_PUBLIC_EQUITY_CARRY_VAULT_ENABLED: "true",
      NEXT_PUBLIC_EQUITY_CARRY_FRQQQ_ADDRESS: VALID_VAULT,
      NEXT_PUBLIC_EQUITY_CARRY_FRSPY_ADDRESS: VALID_VAULT,
    });
    expect(dedup).toHaveLength(1);
    expect(dedup[0]?.symbol).toBe("frQQQ");
  });

  it("decodes custom EquityCarryVault Solidity revert data into plain English", () => {
    const belowMinData = encodeErrorResult({
      abi: EQUITY_CARRY_VAULT_ABI,
      errorName: "ECV_DepositBelowMinimum",
      args: [100_000_000n, 1_000_000_000n],
    });
    expect(decodeEquityCarryError({cause: {data: belowMinData}})).toBe(
      "Deposit amount ($100.00) is below the current minimum ($1,000.00 USDC).",
    );

    const notAllowlistedData = encodeErrorResult({
      abi: EQUITY_CARRY_VAULT_ABI,
      errorName: "ECV_NotAllowlisted",
      args: [VALID_VAULT],
    });
    expect(decodeEquityCarryError({data: notAllowlistedData})).toMatch(/not yet allowlisted/i);

    expect(decodeEquityCarryError(new Error("User rejected the request."))).toBe("Request cancelled in your wallet.");
    expect(decodeEquityCarryError(new Error("ERC20: transfer amount exceeds balance"))).toMatch(
      /Insufficient token balance/i,
    );
  });

  it("computes live net carry APY and equity exposure % accurately and fails closed when feeds are unavailable", () => {
    const live = computeNetEquityCarryApy({
      susdfrNetApyBps: 1529,
      borrowRateBps: 25n,
      ltvBps: 0n,
      debtUsdc: 0n,
      targetLtvBps: 7000,
      minBufferBps: 200,
      maxOpenBorrowRateBps: 1000,
      managementFeeBps: 50,
      performanceFeeBps: 500,
    });
    expect(live).not.toBeNull();
    expect(live?.deployedCollateralBps).toBe(9800);
    expect(live?.equityExposureBps).toBe(6860); // 98% * 70% = 68.6%
    expect(live?.netCarryApyBps).toBe(1360); // (14.9842% - 0.1715% - 0.50%) * 0.95 = 13.60%
    expect(live?.isProjectedAtTargetLtv).toBe(true);

    // Rate cap active on zero-debt vault -> 0% equity exposure, earns credit yield net of fees
    const capped = computeNetEquityCarryApy({
      susdfrNetApyBps: 1529,
      borrowRateBps: 1150n,
      ltvBps: 0n,
      debtUsdc: 0n,
      targetLtvBps: 7000,
      minBufferBps: 200,
      maxOpenBorrowRateBps: 1000,
      managementFeeBps: 50,
      performanceFeeBps: 500,
    });
    expect(capped?.equityExposureBps).toBe(0);
    expect(capped?.netCarryApyBps).toBe(1376); // (14.9842% - 0.50%) * 0.95 = 13.76%

    // Fails closed when credit yield or borrow rate is unavailable
    expect(
      computeNetEquityCarryApy({
        susdfrNetApyBps: null,
        borrowRateBps: 25n,
        ltvBps: 0n,
        debtUsdc: 0n,
        targetLtvBps: 7000,
        minBufferBps: 200,
        maxOpenBorrowRateBps: 1000,
        managementFeeBps: 50,
        performanceFeeBps: 500,
      }),
    ).toBeNull();
  });

  it("parses exact decimal inputs strictly without rounding or scientific notation", () => {
    expect(parseExactDecimalInput("10000.123456", 6)).toBe(10_000_123_456n);
    expect(() => parseExactDecimalInput("10.1234567", 6)).toThrow(/at most 6/);
    expect(() => parseExactDecimalInput("1e6", 6)).toThrow(/non-negative/);
    expect(() => parseExactDecimalInput("-5", 6)).toThrow(/non-negative/);
    expect(() => parseExactDecimalInput("0", 6)).toThrow(/greater than zero/);
    expect(formatLtvBps(7_125n)).toBe("71.25%");
    expect(formatLtvBps((1n << 256n) - 1n)).toBe(">1,000% (insolvent)");
  });

  it("encodes complete Safe Transaction Builder batches for DEX settlement with pinned expectedBatchUsdc and positive floors", () => {
    const batch = buildDexSettleDepositSafeBatch({
      chainId: 1,
      vaultAddress: VALID_VAULT,
      expectedBatchUsdc: 100_000_000_000n,
      maxBorrowUsdc: 35_000_000_000n,
      minSusdfrOut: 40_000n * 10n ** 24n,
      minTargetOut: 50n * 10n ** 18n,
      susdfrRouteCount: 2,
      targetRouteCount: 1,
    });
    expect(batch.chainId).toBe("1");
    expect(batch.meta.txBuilderVersion).toBe("1.18.0");
    expect(batch.transactions).toHaveLength(1);
    expect(batch.transactions[0]?.contractMethod).toBeNull();
    expect(batch.transactions[0]?.contractInputsValues).toBeNull();
    const decoded = decodeFunctionData({
      abi: EQUITY_CARRY_VAULT_ABI,
      data: batch.transactions[0]!.data,
    });
    expect(decoded.functionName).toBe("settleDepositEpochAndDeploySplit");
    if (decoded.functionName !== "settleDepositEpochAndDeploySplit") {
      throw new Error("Expected settleDepositEpochAndDeploySplit");
    }
    expect(decoded.args[0].expectedBatchUsdc).toBe(100_000_000_000n);
    expect(decoded.args[0].maxBorrowUsdc).toBe(35_000_000_000n);
    expect(decoded.args[0].susdfrSplitLegs).toEqual([]);
    expect(decoded.args[0].targetSplitLegs).toEqual([]);

    expect(() =>
      buildDexSettleDepositSafeBatch({
        chainId: 1,
        vaultAddress: VALID_VAULT,
        expectedBatchUsdc: 0n,
        maxBorrowUsdc: 35_000_000_000n,
        minSusdfrOut: 1n,
        minTargetOut: 1n,
        susdfrRouteCount: 2,
        targetRouteCount: 1,
      }),
    ).toThrow(/expectedBatchUsdc|batch size/i);

    expect(() =>
      buildDexSettleDepositSafeBatch({
        chainId: 1,
        vaultAddress: VALID_VAULT,
        expectedBatchUsdc: 100_000_000_000n,
        maxBorrowUsdc: 35_000_000_000n,
        minSusdfrOut: 0n,
        minTargetOut: 1n,
        susdfrRouteCount: 2,
        targetRouteCount: 1,
      }),
    ).toThrow(/minSusdfrOut/);

    expect(() =>
      buildDexSettleDepositSafeBatch({
        chainId: 1,
        vaultAddress: VALID_VAULT,
        expectedBatchUsdc: 100_000_000_000n,
        maxBorrowUsdc: 35_000_000_000n,
        minSusdfrOut: 1n,
        minTargetOut: 0n,
        susdfrRouteCount: 2,
        targetRouteCount: 1,
      }),
    ).toThrow(/minTargetOut/);

    expect(() =>
      buildDexSettleDepositSafeBatch({
        chainId: 1,
        vaultAddress: VALID_VAULT,
        expectedBatchUsdc: 100_000_000_000n,
        maxBorrowUsdc: 35_000_000_000n,
        minSusdfrOut: 1n,
        minTargetOut: 1n,
        susdfrRouteCount: 2,
        targetRouteCount: 0,
      }),
    ).toThrow(/active target DEX route/);
  });

  it("sizes settlement borrow headroom conservatively against existing vault LTV and Morpho liquidity (R1-M03, R2-L04)", () => {
    const exitPriceWad = 1_050_000_000_000_000_000n; // $1.05 per sUSDfr (1e18 WAD)
    // Existing vault at 66% LTV ($660k debt / $1M coll) vs 65% targetLtvBps; new $95k deploy adds $95k coll ->
    // post-supply headroom = ($1,095k * 65%) - $660k = $51,750 (NOT $95k * 65% = $61,750!)
    expect(
      computeExpectedSettlementBorrow({
        deployUsdc: 95_000_000_000n,
        expectedSusdfrOut: 0n,
        susdfrExitPriceWad: exitPriceWad,
        existingCollateralUsdc: 1_000_000_000_000n,
        existingDebtUsdc: 660_000_000_000n,
        availableMorphoUsdc: 500_000_000_000n,
        targetLtvBps: 6_500,
      }),
    ).toBe(51_750_000_000n);

    // Clamps to availableMorphoUsdc when Morpho liquidity is tighter than headroom
    expect(
      computeExpectedSettlementBorrow({
        deployUsdc: 95_000_000_000n,
        expectedSusdfrOut: 0n,
        susdfrExitPriceWad: exitPriceWad,
        existingCollateralUsdc: 0n,
        existingDebtUsdc: 0n,
        availableMorphoUsdc: 7_763_000_000n,
        targetLtvBps: 6_500,
      }),
    ).toBe(7_763_000_000n);

    // Returns 0n when existing vault debt already exceeds post-supply target LTV
    expect(
      computeExpectedSettlementBorrow({
        deployUsdc: 10_000_000_000n,
        expectedSusdfrOut: 0n,
        susdfrExitPriceWad: exitPriceWad,
        existingCollateralUsdc: 1_000_000_000_000n,
        existingDebtUsdc: 700_000_000_000n,
        availableMorphoUsdc: 500_000_000_000n,
        targetLtvBps: 6_500,
      }),
    ).toBe(0n);

    // Fails closed (0n) when susdfrExitPriceWad === 0n even on a zero-collateral vault (`R2-L04`)
    expect(
      computeExpectedSettlementBorrow({
        deployUsdc: 95_000_000_000n,
        expectedSusdfrOut: 90_000n * 10n ** 24n,
        susdfrExitPriceWad: 0n,
        existingCollateralUsdc: 0n,
        existingDebtUsdc: 0n,
        availableMorphoUsdc: 500_000_000_000n,
        targetLtvBps: 6_500,
      }),
    ).toBe(0n);
  });

  it("encodes valid Path 2 JIT TWAP DEX tranche Safe batch and requires positive slippage floor", () => {
    const batch = buildDexTrancheSafeBatch({
      chainId: 1,
      vaultAddress: VALID_VAULT,
      borrowUsdc: 25_000_000_000n,
      minTargetOut: 38n * 10n ** 18n,
      targetRouteCount: 1,
    });
    const decoded = decodeFunctionData({
      abi: EQUITY_CARRY_VAULT_ABI,
      data: batch.transactions[0]!.data,
    });
    expect(decoded.functionName).toBe("deployTargetTranche");
    expect(decoded.args[0]).toBe(25_000_000_000n);
    expect(decoded.args[1]).toBe(38n * 10n ** 18n);
    expect(decoded.args[2]).toEqual([]);
    expect(decoded.args[3]).toEqual([]);

    expect(() =>
      buildDexTrancheSafeBatch({
        chainId: 1,
        vaultAddress: VALID_VAULT,
        borrowUsdc: 25_000_000_000n,
        minTargetOut: 0n,
        targetRouteCount: 1,
      }),
    ).toThrow(/minTargetOut/);
  });

  it("computes exact-size sUSDfr and target slippage floors with oracle fallback and zero fail-closed (CRV-ECV-CRUCIBLE-06)", () => {
    // sUSDfr: exact DEX quote takes precedence over oracle
    expect(
      computeExactSusdfrFloor({
        exactBestQuoteOut: 95_000n * 10n ** 18n,
        exactOracleQuoteOut: 94_000n * 10n ** 18n,
        slipBps: 100n,
      }),
    ).toBe(94_050n * 10n ** 18n);

    // sUSDfr: falls back to exact oracle.usdcToSusdfr(deployUsdc) when DEX quote is 0
    expect(
      computeExactSusdfrFloor({
        exactBestQuoteOut: 0n,
        exactOracleQuoteOut: 94_000n * 10n ** 18n,
        slipBps: 100n,
      }),
    ).toBe(93_060n * 10n ** 18n);

    // sUSDfr: fails closed to 0n when both DEX & oracle return 0 or slippage invalid
    expect(computeExactSusdfrFloor({exactBestQuoteOut: 0n, exactOracleQuoteOut: 0n, slipBps: 100n})).toBe(0n);
    expect(computeExactSusdfrFloor({exactBestQuoteOut: 1000n, exactOracleQuoteOut: 1000n, slipBps: 0n})).toBe(0n);

    // Target: uses exact DEX quote directly (non-linear concentrated-liquidity price impact respected)
    expect(
      computeExactTargetFloor({
        borrowUsdc: 250_000_000_000n,
        exactBestQuoteOut: 380_000_000_000_000_000_000n,
        targetPriceWad: 640_000_000_000_000_000_000n,
        targetDecimals: 18,
        slipBps: 50n,
      }),
    ).toBe(378_100_000_000_000_000_000n);

    // Target: falls back to oracle targetPriceWad when exact DEX quote is 0
    expect(
      computeExactTargetFloor({
        borrowUsdc: 64_000_000_000n, // $64,000
        exactBestQuoteOut: 0n,
        targetPriceWad: 640_000_000_000_000_000_000n, // $640
        targetDecimals: 18,
        slipBps: 100n,
      }),
    ).toBe(99_000_000_000_000_000_000n);

    // Target: fails closed to 0n when both DEX & oracle unavailable
    expect(
      computeExactTargetFloor({
        borrowUsdc: 64_000_000_000n,
        exactBestQuoteOut: 0n,
        targetPriceWad: 0n,
        targetDecimals: 18,
        slipBps: 100n,
      }),
    ).toBe(0n);
  });

  it("evaluates collateral-only sUSDfr staging, partial borrow liquidity, and borrow-rate cap states", () => {
    // Zero Morpho borrow liquidity -> awaiting_borrow, depositAwaitsBorrow=true
    const zeroBorrow = evaluateEquityDeploymentState({
      availableMorphoUsdc: 0n,
      morphoCollateralUsdc: 100_000_000_000n,
      debtUsdc: 0n,
      ltvBps: 0n,
      borrowRateBps: 500n,
      targetLtvBps: 7_000,
      minBufferBps: 500,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(zeroBorrow.status).toBe("awaiting_borrow");
    expect(zeroBorrow.depositAwaitsBorrow).toBe(true);
    expect(zeroBorrow.vaultStagedCollateralOnly).toBe(true);
    expect(zeroBorrow.estimatedBorrowNeededForDepositUsdc).toBe(6_650_000_000n); // $10k * 95% * 70%

    // Staged collateral at 0% LTV while Morpho liquidity IS available -> ready_for_equity (`COW-12`)
    const readyForEquity = evaluateEquityDeploymentState({
      availableMorphoUsdc: 500_000_000_000n,
      morphoCollateralUsdc: 100_000_000_000n,
      debtUsdc: 0n,
      ltvBps: 0n,
      borrowRateBps: 500n,
      targetLtvBps: 7_000,
      minBufferBps: 200,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(readyForEquity.status).toBe("ready_for_equity");
    expect(readyForEquity.vaultStagedCollateralOnly).toBe(true);
    expect(readyForEquity.depositAwaitsBorrow).toBe(false);

    // Borrow liquidity available ($5k) but smaller than needed for $10k deposit ($6.65k)
    const partialBorrow = evaluateEquityDeploymentState({
      availableMorphoUsdc: 5_000_000_000n,
      morphoCollateralUsdc: 100_000_000_000n,
      debtUsdc: 70_000_000_000n,
      ltvBps: 7_000n,
      borrowRateBps: 500n,
      targetLtvBps: 7_000,
      minBufferBps: 500,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(partialBorrow.status).toBe("active");
    expect(partialBorrow.depositAwaitsBorrow).toBe(true);

    // Borrow rate above ceiling (10.5% > 10%) -> rate_capped even when liquidity exists
    const rateCapped = evaluateEquityDeploymentState({
      availableMorphoUsdc: 500_000_000_000n,
      morphoCollateralUsdc: 100_000_000_000n,
      debtUsdc: 70_000_000_000n,
      ltvBps: 7_000n,
      borrowRateBps: 1_050n,
      targetLtvBps: 7_000,
      minBufferBps: 500,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(rateCapped.status).toBe("rate_capped");
    expect(rateCapped.rateExceedsCap).toBe(true);
    expect(rateCapped.depositAwaitsBorrow).toBe(true);

    // CRV-ECV-COW-09: Fail closed to "unavailable" when Morpho oracle/health metrics are null, and "idle" on empty vault
    const oracleDown = evaluateEquityDeploymentState({
      availableMorphoUsdc: 500_000_000_000n,
      morphoCollateralUsdc: null,
      debtUsdc: null,
      ltvBps: null,
      borrowRateBps: null,
      targetLtvBps: 7_000,
      minBufferBps: 200,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(oracleDown.status).toBe("unavailable");

    const emptyVault = evaluateEquityDeploymentState({
      availableMorphoUsdc: 500_000_000_000n,
      morphoCollateralUsdc: 0n,
      debtUsdc: 0n,
      ltvBps: 0n,
      borrowRateBps: 500n,
      targetLtvBps: 7_000,
      minBufferBps: 200,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(emptyVault.status).toBe("idle");

    // Healthy liquidity and rate -> active, depositAwaitsBorrow=false
    const healthy = evaluateEquityDeploymentState({
      availableMorphoUsdc: 500_000_000_000n,
      morphoCollateralUsdc: 100_000_000_000n,
      debtUsdc: 70_000_000_000n,
      ltvBps: 7_000n,
      borrowRateBps: 550n,
      targetLtvBps: 7_000,
      minBufferBps: 500,
      maxOpenBorrowRateBps: 1_000,
      enteredDepositUsdc: 10_000_000_000n,
    });
    expect(healthy.status).toBe("active");
    expect(healthy.depositAwaitsBorrow).toBe(false);
  });

  it("matches every function selector, output type, and tuple component type against compiled Foundry contract artifacts (`R2-C-01`)", () => {
    const outDir = path.resolve(process.cwd(), "../contracts/out");
    type AbiParam = {type: string; components?: readonly AbiParam[]};
    type AbiEntry = {type: string; name?: string; outputs?: readonly AbiParam[]};

    const serializeParamShape = (p: AbiParam): string =>
      p.components ? `${p.type}(${p.components.map(serializeParamShape).join(",")})` : p.type;

    const pairs: Array<{
      label: string;
      artifact: string;
      abi: readonly AbiEntry[];
    }> = [
      {label: "EquityCarryVault", artifact: "EquityCarryVault.sol/EquityCarryVault.json", abi: EQUITY_CARRY_VAULT_ABI},
      {label: "EquityCarryOracle", artifact: "EquityCarryOracle.sol/EquityCarryOracle.json", abi: EQUITY_CARRY_ORACLE_ABI},
      {
        label: "BestExecutionRouter",
        artifact: "BestExecutionRouter.sol/BestExecutionRouter.json",
        abi: BEST_EXECUTION_ROUTER_ABI,
      },
      {
        label: "IMorphoBlue",
        artifact: "IMorphoBlue.sol/IMorphoBlue.json",
        abi: MORPHO_BLUE_READ_ABI,
      },
      {
        label: "CowOrderEscrow",
        artifact: "CowOrderEscrow.sol/CowOrderEscrow.json",
        abi: COW_ORDER_ESCROW_READ_ABI,
      },
    ];

    // Non-vacuous check even on frontend-only runners without `contracts/out/`
    const cowFnNames = COW_ORDER_ESCROW_READ_ABI.filter((i) => i.type === "function").map((i) => i.name);
    expect(cowFnNames).toEqual(expect.arrayContaining(["isOrderActive", "activeOrder", "activeFilledSellAmount"]));

    const hasOutDir = fs.existsSync(outDir);
    if (!hasOutDir && process.env.REQUIRE_COMPILED_ARTIFACTS === "1") {
      throw new Error(`Compiled Foundry artifacts missing at ${outDir}`);
    }
    if (!hasOutDir) return;

    for (const {label, artifact, abi} of pairs) {
      const fullPath = path.join(outDir, artifact);
      expect(fs.existsSync(fullPath), `${label}: missing compiled Foundry artifact ${fullPath}`).toBe(true);
      const compiled = JSON.parse(fs.readFileSync(fullPath, "utf8")) as {abi: AbiEntry[]};
      const compiledFnMap = new Map<string, AbiEntry>();
      for (const item of compiled.abi) {
        if (item.type === "function") {
          const sel = toFunctionSelector(item as unknown as Parameters<typeof toFunctionSelector>[0]);
          compiledFnMap.set(sel, item);
        }
      }
      for (const item of abi) {
        if (item.type !== "function") continue;
        const sel = toFunctionSelector(item as unknown as Parameters<typeof toFunctionSelector>[0]);
        const match = compiledFnMap.get(sel);
        expect(match, `${label}: selector ${sel} (${item.name}) missing from compiled ABI`).toBeDefined();
        const expectedShapes = (match?.outputs ?? []).map(serializeParamShape);
        const actualShapes = (item.outputs ?? []).map(serializeParamShape);
        expect(actualShapes, `${label}.${item.name}: return output types mismatch`).toEqual(expectedShapes);
      }
    }
  });

  it("computes exact vault-wide and pro-rata user portfolio breakdown (24-dec sUSDfr, borrowed USDC, target shares, unclaimed active shares)", () => {
    const res = computePortfolioBreakdown({
      totalSupply: 2_000n * 10n ** 18n,
      userWalletShares: 400n * 10n ** 18n,
      userUnclaimedShares: 600n * 10n ** 18n, // 1,000 total = 50% ownership
      trackedSusdfrShares: 1_856_486_064_802_445_660_708_942_000n, // 1,856.486... sUSDfr (24 dec)
      morphoCollateralUsdc: 1_960_000_000n,
      susdfrExitPriceWad: 1_055_758_000_000_000_000n, // ~$1.055758
      debtUsdc: 1_370_628_000n, // $1,370.628 borrowed
      trackedTargetBalance: 2_020_680_000_000_000_000n, // 2.02068 QQQx (18 dec)
      targetPriceWad: 678_300_000_000_000_000_000n, // $678.30
      targetDecimals: 18,
      activeIdleUsdc: 40_000_000n, // $40.00 buffer
      activeNavUsdc: 2_000_000_000n, // $2,000.00 NAV
      navPerShareWad: 1_000_000_000_000_000_000n,
    });

    expect(res.vault.susdfrShares).toBe(1_856_486_064_802_445_660_708_942_000n);
    expect(res.vault.borrowedUsdc).toBe(1_370_628_000n);
    expect(res.vault.targetShares).toBe(2_020_680_000_000_000_000n);
    expect(res.vault.targetValueUsdc).toBe(1_370_627_244n); // ~$1,370.63
    expect(res.vault.idleUsdc).toBe(40_000_000n);

    expect(res.user).not.toBeNull();
    expect(res.user!.ownershipBps).toBe(5_000);
    expect(res.user!.totalShares).toBe(1_000n * 10n ** 18n);
    expect(res.user!.susdfrShares).toBe(928_243_032_401_222_830_354_471_000n);
    expect(res.user!.borrowedUsdc).toBe(685_314_000n);
    expect(res.user!.targetShares).toBe(1_010_340_000_000_000_000n);
    expect(res.user!.idleUsdc).toBe(20_000_000n);
    expect(res.user!.netValueUsdc).toBe(1_000_000_000n);

    // Zero user shares returns user: null while preserving vault breakdown
    const noUser = computePortfolioBreakdown({
      totalSupply: 1_000n * 10n ** 18n,
      userWalletShares: 0n,
      userUnclaimedShares: 0n,
      trackedSusdfrShares: 928_243_032_401_222_830_354_471_000n,
      morphoCollateralUsdc: 980_000_000n,
      susdfrExitPriceWad: 1_055_758_000_000_000_000n,
      debtUsdc: 0n,
      trackedTargetBalance: 0n,
      targetPriceWad: 678_300_000_000_000_000_000n,
      targetDecimals: 18,
      activeIdleUsdc: 20_000_000n,
      activeNavUsdc: 1_000_000_000n,
      navPerShareWad: 1_000_000_000_000_000_000n,
    });
    expect(noUser.user).toBeNull();
    expect(noUser.vault.susdfrShares).toBe(928_243_032_401_222_830_354_471_000n);
  });

  it("evaluates live DEX vs CoW equity quotes against oracle price and slippage shield", () => {
    // 1. Live SPYx-style CoW fill within 1.00% shield (~0.11% slippage)
    const tightCow = evaluateLiveEquityQuote({
      quoteUsdc: 685_000_000n, // $685
      targetPriceWad: 727_010_000_000_000_000_000n, // $727.01
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 0n,
      cowOut: 941_058_657_596_620_114n, // 0.9411 SPYx (~$727.90 implied)
    });
    expect(tightCow.bestVenue).toBe("cow");
    expect(tightCow.withinShield).toBe(true);
    expect(tightCow.bestSlippageBps).toBeGreaterThanOrEqual(0);
    expect(tightCow.bestSlippageBps).toBeLessThanOrEqual(20);

    // 2. Live Sunday QQQx-style CoW quote (~91.7% loss -> blocked by 100 bps shield)
    const wideCow = evaluateLiveEquityQuote({
      quoteUsdc: 685_000_000n, // $685
      targetPriceWad: 678_300_000_000_000_000_000n, // $678.30
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 0n,
      cowOut: 83_756_922_236_701_816n, // 0.08376 QQQx (~$8,178 implied)
    });
    expect(wideCow.bestVenue).toBe("cow");
    expect(wideCow.withinShield).toBe(false);
    expect(wideCow.bestSlippageBps).toBeGreaterThan(9_000);

    // 3. DEX beats CoW when DEX yields more target tokens
    const dexWins = evaluateLiveEquityQuote({
      quoteUsdc: 1_000_000_000n,
      targetPriceWad: 500_000_000_000_000_000_000n, // $500 -> 2.00 fair
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 1_995_000_000_000_000_000n, // 0.25% slip
      cowOut: 1_980_000_000_000_000_000n, // 1.00% slip
    });
    expect(dexWins.bestVenue).toBe("dex");
    expect(dexWins.withinShield).toBe(true);
    expect(dexWins.bestSlippageBps).toBe(25);

    // 4. Zero quotes from both venues fails closed
    const none = evaluateLiveEquityQuote({
      quoteUsdc: 685_000_000n,
      targetPriceWad: 678_300_000_000_000_000_000n,
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 0n,
      cowOut: 0n,
    });
    expect(none.bestVenue).toBe("none");
    expect(none.withinShield).toBe(false);
    expect(none.bestSlippageBps).toBeNull();

    // 5. Sub-bps shortfall past 100 bps (100.5 bps) MUST NOT truncate to 100 bps and pass withinShield
    const outOfShield = evaluateLiveEquityQuote({
      quoteUsdc: 1_000_000_000n, // $1,000
      targetPriceWad: 1_000_000_000_000_000_000n, // $1.00 -> 1,000.00 fair
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 0n,
      cowOut: 989_950_000_000_000_000_000n, // 100.5 bps shortfall
    });
    expect(outOfShield.withinShield).toBe(false);
    expect(outOfShield.bestSlippageBps).toBe(101); // rounded UP

    // 6. Exact 0 bps oracle match clears shield cleanly
    const exactOracle = evaluateLiveEquityQuote({
      quoteUsdc: 1_000_000_000n,
      targetPriceWad: 500_000_000_000_000_000_000n,
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 2_000_000_000_000_000_000n,
      cowOut: 0n,
    });
    expect(exactOracle.withinShield).toBe(true);
    expect(exactOracle.bestSlippageBps).toBe(0);

    // 7. Corrupted >20% "free money" quote and out-of-range decimals/slippage fail closed
    const bogusFreeMoney = evaluateLiveEquityQuote({
      quoteUsdc: 1_000_000_000n,
      targetPriceWad: 500_000_000_000_000_000_000n,
      targetDecimals: 18,
      maxSlippageBps: 100,
      dexOut: 0n,
      cowOut: 5_000_000_000_000_000_000n, // 2.5x fair value (-150% slip)
    });
    expect(bogusFreeMoney.bestVenue).toBe("none");
    expect(bogusFreeMoney.withinShield).toBe(false);

    const invalidDecimals = evaluateLiveEquityQuote({
      quoteUsdc: 1_000_000_000n,
      targetPriceWad: 500_000_000_000_000_000_000n,
      targetDecimals: 99,
      maxSlippageBps: 100,
      dexOut: 2_000_000_000_000_000_000n,
      cowOut: 0n,
    });
    expect(invalidDecimals.withinShield).toBe(false);
    expect(invalidDecimals.bestVenue).toBe("none");
  });

  it("fails closed in computeNetEquityCarryApy on insolvent vaults and preserves null valuations in computePortfolioBreakdown during outages", () => {
    expect(
      computeNetEquityCarryApy({
        susdfrNetApyBps: 1529,
        borrowRateBps: 25n,
        ltvBps: 12_500n, // 125% LTV insolvent
        debtUsdc: 10_000_000_000n,
        targetLtvBps: 7_000,
        minBufferBps: 200,
        maxOpenBorrowRateBps: 1_000,
        managementFeeBps: 50,
        performanceFeeBps: 500,
      }),
    ).toBeNull();

    expect(
      computeNetEquityCarryApy({
        susdfrNetApyBps: 1529,
        borrowRateBps: -1n,
        ltvBps: 0n,
        debtUsdc: 0n,
        targetLtvBps: 7_000,
        minBufferBps: 200,
        maxOpenBorrowRateBps: 1_000,
        managementFeeBps: 50,
        performanceFeeBps: 500,
      }),
    ).toBeNull();

    const outage = computePortfolioBreakdown({
      totalSupply: 1_000n * 10n ** 18n,
      userWalletShares: 500n * 10n ** 18n,
      userUnclaimedShares: 0n,
      trackedSusdfrShares: 928n * 10n ** 24n,
      trackedIdleUsdfr: 15_000_000_000_000_000_000n, // $15 USDfr unwinding
      morphoCollateralUsdc: null,
      susdfrExitPriceWad: 0n,
      debtUsdc: null,
      trackedTargetBalance: 1_000_000_000_000_000_000n,
      targetPriceWad: 0n,
      targetDecimals: 18,
      activeIdleUsdc: 20_000_000n,
      activeNavUsdc: null,
      navPerShareWad: null,
    });
    expect(outage.vault.susdfrValueUsdc).toBeNull();
    expect(outage.vault.borrowedUsdc).toBeNull();
    expect(outage.vault.targetValueUsdc).toBeNull();
    expect(outage.vault.netValueUsdc).toBeNull();
    expect(outage.vault.idleUsdfrUsdc).toBe(15_000_000n);
    expect(outage.user?.susdfrValueUsdc).toBeNull();
    expect(outage.user?.borrowedUsdc).toBeNull();
    expect(outage.user?.netValueUsdc).toBeNull();
    expect(outage.user?.idleUsdfrUsdc).toBe(7_500_000n);
  });

  it("keeps every mainnet ECV address in docs, audit records, and addresses page strictly EIP-55 checksummed and synced with deployment manifest", () => {
    const filesToCheck = [
      path.resolve(process.cwd(), "src/app/docs/addresses/page.tsx"),
      path.resolve(process.cwd(), "src/content/docs/equity-carry.md"),
      path.resolve(process.cwd(), "src/content/docs/audits/2026-12-20-equity-carry-vault-reviews.md"),
    ];
    for (const file of filesToCheck) {
      const text = fs.readFileSync(file, "utf8");
      const matches = text.match(/0x[0-9a-fA-F]{40}/g) ?? [];
      for (const addr of matches) {
        expect(isAddress(addr, {strict: true}), `${path.basename(file)} contains non-EIP-55 address ${addr}`).toBe(true);
      }
    }

    const manifestPath = path.resolve(process.cwd(), "../contracts/deployments/1-equity-carry-vaults-mainnet.json");
    if (!fs.existsSync(manifestPath)) return;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      vaults?: Array<{
        symbol: string;
        targetAsset: string;
        contracts: {
          vaultProxy: string;
          vaultImplementation: string;
          oracle: string;
          router: string;
          cowOrderEscrow: string;
        };
      }>;
    };
    const addressesPageText = fs.readFileSync(filesToCheck[0]!, "utf8");
    const guideText = fs.readFileSync(filesToCheck[1]!, "utf8");
    const auditRecordText = fs.readFileSync(filesToCheck[2]!, "utf8");
    expect((manifest.vaults ?? []).length).toBeGreaterThanOrEqual(2);
    for (const entry of manifest.vaults ?? []) {
      const checks: Array<[string, string]> = [
        ["targetAsset", entry.targetAsset],
        ["vaultProxy", entry.contracts.vaultProxy],
        ["vaultImplementation", entry.contracts.vaultImplementation],
        ["oracle", entry.contracts.oracle],
        ["router", entry.contracts.router],
        ["cowOrderEscrow", entry.contracts.cowOrderEscrow],
      ];
      for (const [field, expected] of checks) {
        expect(isAddress(expected, {strict: true}), `manifest ${entry.symbol}.${field} invalid EIP-55`).toBe(true);
        expect(addressesPageText, `addresses/page.tsx missing canonical ${entry.symbol}.${field} (${expected})`).toContain(
          expected,
        );
        expect(guideText, `equity-carry.md missing canonical ${entry.symbol}.${field} (${expected})`).toContain(
          expected,
        );
        if (field !== "targetAsset") {
          expect(
            auditRecordText,
            `2026-12-20-equity-carry-vault-reviews.md missing canonical ${entry.symbol}.${field} (${expected})`,
          ).toContain(expected);
        }
      }
    }
  });
});
