/**
 * Which mutation controls a run selects (Corrovera BP-CI-06, AE-W-06, LMV). A selection is refused when it is empty,
 * when multiple selections are asked for, for any unknown argument, and when its size differs from the pinned count,
 * so a control cannot silently drop out of a gate. The full default gate (no argument) runs every control.
 */
export const EXPECTED_BSC_CONTROLS = 145;
export const EXPECTED_MORPHO_CONTROLS = 69;
export const EXPECTED_LMV_CONTROLS = 9;
const BSC_FILE = /(^|\/)(bsc|Bsc)|useBscWriteFlow|walletRefusal|bscRedeemFreeze|app\/api\/bsc\/|MarketsSurface|RedeemCard|GetUsdfrCard|NetworkBanner|wagmi\.ts|rpcAlignment|morphoMarketActions/;
const MORPHO_FILE = /morpho(Market|Safe|Treasury)|MorphoMarketSurface|useMorphoSafe|useWriteFlow/;

export function isLmvControl(c) {return c.name.startsWith("LMV ");}
export function isBscControl(c) {return !isLmvControl(c) && (BSC_FILE.test(c.file) || c.name.startsWith("BSC ") || c.name.startsWith("Morpho BSC "));}
export function isMorphoControl(c) {return !isLmvControl(c) && (MORPHO_FILE.test(c.file) || c.name.startsWith("Morpho "));}

export function selectControls(
  args,
  cases,
  expected = {bsc: EXPECTED_BSC_CONTROLS, morpho: EXPECTED_MORPHO_CONTROLS, lmv: EXPECTED_LMV_CONTROLS},
) {
  for (const arg of args) {
    if (arg !== "--morpho" && arg !== "--bsc" && arg !== "--lmv") {
      throw new Error(`Unknown argument: ${arg}. Use --morpho, --bsc, --lmv or no argument for the full gate.`);
    }
  }
  if (new Set(args).size !== args.length) throw new Error("Each selection may be given once.");
  if (args.length > 1) throw new Error("Choose only one of --morpho, --bsc, or --lmv, not both.");
  const kind = args.includes("--bsc") ? "bsc" : args.includes("--morpho") ? "morpho" : args.includes("--lmv") ? "lmv" : "all";
  const selected = kind === "bsc"
    ? cases.filter(isBscControl)
    : kind === "morpho"
      ? cases.filter(isMorphoControl)
      : kind === "lmv"
        ? cases.filter(isLmvControl)
        : cases;
  if (selected.length === 0) throw new Error("No mutation controls were selected; an empty gate proves nothing.");
  if (kind !== "all" && selected.length !== expected[kind]) {
    throw new Error(`Selected ${selected.length} ${kind} mutation controls, but ${expected[kind]} are pinned. Update the pin with the controls, never alone.`);
  }
  return {kind, selected};
}
