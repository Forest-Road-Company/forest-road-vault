#!/usr/bin/env node
/**
 * Anti-vacuity & counterexample mutation gate for real-bytecode Halmos symbolic suites.
 *
 * Copies `contracts/` (symlinking read-only `lib/` and excluding `out/`/`cache/`) and
 * `tools/run-halmos-symbolic.py` into an isolated temporary directory so the working tree is
 * NEVER modified. Injects at least one deliberate mathematical bug into production Solidity
 * library code per new symbolic suite and verifies that Halmos produces a concrete `[FAIL]`
 * with a `Counterexample:` model for every single mutation.
 *
 * Usage:
 *   node tools/check-symbolic-vacuity.mjs [--python /path/to/halmos-venv/bin/python] [--only <id>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const MUTATIONS = [
  {
    id: "accrual-math-omit-cap",
    suite: "AccrualMathSymbolic",
    matchTest: "periodAmount_cap_grid_and_monotonic_in_basis",
    solver: "cvc5-int",
    loop: null,
    file: "contracts/src/libraries/AccrualMath.sol",
    description: "Remove cap clamp in AccrualMath.periodAmount",
    target:
      "        } else {\n" +
      "            amount = Math.mulDiv(basis, coefficient, denominator);\n" +
      "            if (amount > cap) amount = cap;\n" +
      "        }\n" +
      "        amount = (amount / scale) * scale;\n" +
      "    }\n\n" +
      "    /// @notice Period-exact linearized 30/360",
    replacement:
      "        } else {\n" +
      "            amount = Math.mulDiv(basis, coefficient, denominator);\n" +
      "        }\n" +
      "        amount = (amount / scale) * scale;\n" +
      "    }\n\n" +
      "    /// @notice Period-exact linearized 30/360",
  },
  {
    id: "civil-date-omit-d2-31-rule",
    suite: "CivilDate30360Symbolic",
    matchTest: "us30360Seconds_jan30_zero_nominal",
    solver: "cvc5-int",
    loop: 6,
    file: "contracts/src/libraries/CivilDate30360.sol",
    description: "Drop US 30/360 d2 == 31 && d1 == 30 adjustment in us30360Days",
    target: "        if (d2 == 31 && d1 == 30) d2 = 30;",
    replacement: "        // MUTATED: omitted US 30/360 d2=31 -> 30 rule",
  },
  {
    id: "civil-date-omit-both-eom-feb-rule",
    suite: "CivilDate30360Symbolic",
    matchTest: "us30360Days_bothEndsFeb_eom_rule",
    solver: "cvc5-int",
    loop: 6,
    file: "contracts/src/libraries/CivilDate30360.sol",
    description: "Drop US 30/360 both-ends-February EOM rule (eom1 && eom2 => d2 = 30)",
    target: "        bool eom2 = isEndOfFeb(y2, m2, d2);\n        if (eom1 && eom2) d2 = 30;",
    replacement: "        // MUTATED: omitted US 30/360 both-ends-Feb EOM rule",
  },
  {
    id: "civil-date-advance-date-omit-carry",
    suite: "CivilDate30360Symbolic",
    matchTest: "advanceDate_calendarMonth_eom_matches_nextDate",
    solver: "cvc5-int",
    loop: 6,
    file: "contracts/src/libraries/CivilDate30360.sol",
    description: "Drop cand <= through step-forward carry in CivilDate30360.advanceDate",
    target: "        if (cand <= through) cand = _addMonths(due, (k + 1) * step, anchor);",
    replacement: "        // MUTATED: omitted cand <= through carry in advanceDate",
  },
  {
    id: "vault-fee-ceil-rounding",
    suite: "VaultFeeAndStreamSymbolic",
    matchTest: "vaultFee_bounded_and_depositor_favorable",
    solver: "cvc5-int",
    loop: null,
    file: "contracts/src/libraries/VaultFeeMath.sol",
    description: "Flip performance fee asset rounding from Floor to Ceil in VaultFeeMath.calculate",
    target:
      "        calc.performanceAssets = Math.mulDiv(calc.profitAssets, p.performanceFeeBps, Config.BPS, Math.Rounding.Floor);",
    replacement:
      "        calc.performanceAssets = Math.mulDiv(calc.profitAssets, p.performanceFeeBps, Config.BPS, Math.Rounding.Ceil);",
  },
  {
    id: "reserve-rounding-allow-replay",
    suite: "SettlementAndRoundingSymbolic",
    matchTest: "reserveRounding_consumeBurn_single_use",
    solver: "cvc5-int",
    loop: 24,
    file: "contracts/src/libraries/ReserveRoundingLib.sol",
    description: "Drop single-use r.ready = false guard in ReserveRoundingLib.consumeBurn",
    target: "        r.ready = false;\n        return true;",
    replacement: "        r.ready = true;\n        return true;",
  },
  {
    id: "default-relief-drop-executable-cap",
    suite: "SettlementAndRoundingSymbolic",
    matchTest: "defaultRelief_pending_junior_absorption_and_cache",
    solver: "cvc5-int",
    loop: 24,
    file: "contracts/src/libraries/DefaultReliefLib.sol",
    description: "Drop executable vault-asset cap in DefaultReliefLib.pending",
    target:
      "            declaredSenior + Math.mulDiv(weightedPast, Math.min(pastAfter, executable), pastAfter, Math.Rounding.Ceil);",
    replacement:
      "            declaredSenior + Math.mulDiv(weightedPast, Math.max(pastAfter, executable), pastAfter, Math.Rounding.Ceil);",
  },
  {
    id: "mixed-interest-flip-aggregate-min",
    suite: "MixedInterestSymbolic",
    matchTest: "mixedInterest_setCashDue_monotonic_and_aggregate",
    solver: "cvc5-int",
    loop: null,
    file: "contracts/src/libraries/BridgeMixedInterestLib.sol",
    description: "Flip min to max in BridgeMixedInterestLib._aggregate",
    target: "        return cashDue < effectivePik ? cashDue : effectivePik;",
    replacement: "        return cashDue > effectivePik ? cashDue : effectivePik;",
  },
  {
    id: "waterfall-plan-pik-omit-catchup",
    suite: "MixedInterestSymbolic",
    matchTest: "waterfallAccrual_planLegacyPik_grid_and_catchup",
    solver: "cvc5-int",
    loop: null,
    file: "contracts/src/libraries/WaterfallAccrualLib.sol",
    description: "Adopt balanceAfter unconditionally during legacy PIK backlog in WaterfallAccrualLib.planLegacyPik",
    target: "        plan.nextBasis = caughtUp ? plan.balanceAfter : cur.basis + plan.amount;",
    replacement: "        plan.nextBasis = plan.balanceAfter;",
  },
  {
    id: "yield-network-halve-neg-yield-reserve",
    suite: "YieldNetworkLeavesSymbolic",
    matchTest: "reservedSubsidyObligation_covers_negative_yield_drawdown",
    solver: "cvc5-int",
    loop: null,
    file: "contracts/src/partners/YieldNetworkVaultMath.sol",
    description: "Halve negYieldReserveUsdc term in YieldNetworkVaultMath.reservedSubsidyObligationUsdc",
    target:
      "        return $.totalOwedShortfallUsdc + unsettledUsdc + negYieldReserveUsdc + $.unsettledUserCount;",
    replacement:
      "        return $.totalOwedShortfallUsdc + unsettledUsdc + (negYieldReserveUsdc / 2) + $.unsettledUserCount;",
  },
];

function parseArgs(argv) {
  let pythonBin = process.env.HALMOS_PYTHON || "python3";
  let onlyId = null;
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--python" && i + 1 < argv.length) {
      pythonBin = argv[++i];
    } else if (arg === "--only" && i + 1 < argv.length) {
      onlyId = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { pythonBin, onlyId };
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function stageIsolatedWorkspace(tempRoot) {
  const srcContracts = path.join(REPO_ROOT, "contracts");
  const dstContracts = path.join(tempRoot, "contracts");
  const dstTools = path.join(tempRoot, "tools");
  fs.mkdirSync(dstContracts, { recursive: true });
  fs.mkdirSync(dstTools, { recursive: true });

  // Copy runner script
  fs.copyFileSync(
    path.join(REPO_ROOT, "tools", "run-halmos-symbolic.py"),
    path.join(dstTools, "run-halmos-symbolic.py"),
  );

  // Copy Foundry config and mutable source/test directories; symlink read-only lib/
  for (const fileName of ["foundry.toml", "remappings.txt"]) {
    const srcFile = path.join(srcContracts, fileName);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(dstContracts, fileName));
    }
  }
  fs.symlinkSync(path.join(srcContracts, "lib"), path.join(dstContracts, "lib"), "dir");
  copyDir(path.join(srcContracts, "src"), path.join(dstContracts, "src"));
  copyDir(path.join(srcContracts, "test", "symbolic"), path.join(dstContracts, "test", "symbolic"));
  // Copy test/helpers or test/mocks if referenced by baseline/new symbolic suites
  for (const extraDir of ["helpers", "mocks"]) {
    const candidate = path.join(srcContracts, "test", extraDir);
    if (fs.existsSync(candidate)) {
      copyDir(candidate, path.join(dstContracts, "test", extraDir));
    }
  }
  return { dstContracts, runnerPath: path.join(dstTools, "run-halmos-symbolic.py") };
}

function applyExactMutation(absPath, target, replacement) {
  const original = fs.readFileSync(absPath, "utf8");
  const firstIdx = original.indexOf(target);
  if (firstIdx === -1) {
    throw new Error(`Target snippet not found in ${absPath}`);
  }
  if (original.indexOf(target, firstIdx + 1) !== -1) {
    throw new Error(`Target snippet matched more than once in ${absPath}`);
  }
  const mutated = original.slice(0, firstIdx) + replacement + original.slice(firstIdx + target.length);
  fs.writeFileSync(absPath, mutated, "utf8");
  return original;
}

function extractCounterexampleLine(output) {
  const lines = output.split(/\r?\n/);
  const failLine = lines.find((line) => line.includes("[FAIL]")) || "";
  const ceIndex = lines.findIndex((line) => line.includes("Counterexample:"));
  const ceSnippet =
    ceIndex >= 0
      ? lines
          .slice(ceIndex, ceIndex + 6)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(" | ")
      : "";
  return { failLine: failLine.trim(), ceSnippet };
}

function main() {
  const { pythonBin, onlyId } = parseArgs(process.argv);
  const selected = onlyId ? MUTATIONS.filter((m) => m.id === onlyId) : MUTATIONS;
  if (selected.length === 0) {
    throw new Error(`No mutations matched --only ${onlyId}`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "frv-symbolic-vacuity-"));
  const results = [];

  try {
    const { dstContracts, runnerPath } = stageIsolatedWorkspace(tempRoot);
    console.log(`[vacuity-gate] Staged isolated copy at ${tempRoot} (${selected.length} mutations)`);

    for (const m of selected) {
      const targetPath = path.join(tempRoot, m.file);
      const original = applyExactMutation(targetPath, m.target, m.replacement);
      const started = Date.now();
      let proc;
      try {
        const args = [
          runnerPath,
          "--contract",
          m.suite,
          "--match-test",
          m.matchTest,
          "--solver",
          m.solver,
          "--solver-threads",
          "2",
          "--solver-timeout-branching",
          "100ms",
          "--solver-timeout-assertion",
          "60s",
        ];
        if (m.loop !== null) {
          args.push("--loop", String(m.loop));
        }
        proc = spawnSync(pythonBin, args, {
          cwd: dstContracts,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
      } finally {
        fs.writeFileSync(targetPath, original, "utf8");
      }

      const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
      const combined = `${proc.stdout || ""}\n${proc.stderr || ""}`;
      const hasFail = combined.includes("[FAIL]");
      const hasCounterexample = combined.includes("Counterexample:");
      const killed = proc.status !== 0 && hasFail && hasCounterexample;
      const { failLine, ceSnippet } = extractCounterexampleLine(combined);

      results.push({
        id: m.id,
        suite: m.suite,
        matchTest: m.matchTest,
        file: m.file,
        description: m.description,
        killed,
        exitCode: proc.status,
        elapsedSec: Number(elapsedSec),
        failLine,
        counterexample: ceSnippet,
      });

      const tag = killed ? "KILLED" : "SURVIVED";
      console.log(
        `[vacuity-gate] [${tag}] ${m.id} (${m.suite}::${m.matchTest}, ${elapsedSec}s) -> ${failLine || `exit=${proc.status}`}`,
      );
      if (killed && ceSnippet) {
        console.log(`               ${ceSnippet}`);
      } else if (!killed) {
        console.error(combined.slice(-2000));
      }
    }

    const killedCount = results.filter((r) => r.killed).length;
    console.log(
      `\n[vacuity-gate] Summary: ${killedCount}/${results.length} deliberate math mutations killed with concrete Halmos counterexamples.`,
    );
    if (killedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main();
