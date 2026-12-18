#!/usr/bin/env node
/**
 * Provenance drift-check, zero-sorry/zero-custom-axiom audit, and AxiomCheck completeness gate
 * for `formal/lean/`.
 *
 * Checks:
 *  1. Every binding in `formal/lean/PROVENANCE.json` matches exact full-file and line-slice
 *     SHA-256 hashes of the modeled Solidity / runner sources, and every referenced Lean symbol
 *     exists in its bound Lean module.
 *  2. Zero forbidden escape hatches (`sorry`, `sorryAx`, `admit`, `axiom`, `opaque`, `unsafe`,
 *     `partial`, `implemented_by`, `extern`, `native_decide`, `ofReduceBool`, `ofReduceNat`,
 *     `reduceBool`, `reduceNat`, `trustCompiler`, `_cstage[12]`) anywhere in ANY `.lean` file
 *     recursively under `formal/lean/` (fail-closed comment stripper rejecting string/char
 *     literals and ambiguous comment openers so parser-state desync is impossible).
 *  3. Every non-private `theorem` or `lemma` across all `ForestRoadMath/` proof modules
 *     (including indented, attribute-prefixed, `protected`, `noncomputable`, or `nonrec`
 *     declarations) is explicitly audited by `#print axioms` in `ForestRoadMath/AxiomCheck.lean`.
 *  4. With `--with-lean`: executes `lake build`, `lake env lean ForestRoadMath/AxiomCheck.lean`,
 *     and a direct Lean 4.14.0 kernel `Environment` audit across every constant in every proof
 *     module, verifying EVERY axiom belongs strictly to `{propext, Quot.sound, Classical.choice}`
 *     with zero custom axioms, opaque/unsafe/implemented_by/extern overrides, or unaudited theorems.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LEAN_ROOT = __dirname;
const REPO_ROOT = path.resolve(LEAN_ROOT, "..", "..");

const ALLOWED_AXIOMS = new Set(["propext", "Quot.sound", "Classical.choice"]);

const FORBIDDEN_PATTERNS = [
  { name: "sorry", regex: /\bsorry\b/ },
  { name: "sorryAx", regex: /\bsorryAx\b/ },
  { name: "admit", regex: /\badmit\b/ },
  { name: "axiom declaration", regex: /\baxiom\b/ },
  { name: "opaque declaration", regex: /\bopaque\b/ },
  { name: "unsafe modifier", regex: /\bunsafe\b/ },
  { name: "partial modifier", regex: /\bpartial\b/ },
  { name: "implemented_by attribute", regex: /\bimplemented_by\b/ },
  { name: "extern attribute", regex: /\bextern\b/ },
  { name: "native_decide", regex: /\bnative_decide\b/ },
  { name: "ofReduceBool", regex: /\bofReduceBool\b/ },
  { name: "ofReduceNat", regex: /\bofReduceNat\b/ },
  { name: "reduceBool", regex: /\breduceBool\b/ },
  { name: "reduceNat", regex: /\breduceNat\b/ },
  { name: "trustCompiler", regex: /\btrustCompiler\b/ },
  { name: "LCNF stage name", regex: /\b_cstage[12]\b/ },
];

// Exact Lean 4.14.0 identifier character classes (`Init/Meta.lean:81-101` & `Init/Data/Char/Basic.lean:80-89`).
function isLeanIdFirst(ch) {
  const cp = ch.codePointAt(0);
  if (cp === 0x03a0 || cp === 0x03a3 || cp === 0x03bb) return false; // Π, Σ, λ
  if (cp >= 0x03aa && cp <= 0x03b0) return false;
  return (
    (cp >= 0x41 && cp <= 0x5a) || // A-Z
    (cp >= 0x61 && cp <= 0x7a) || // a-z
    cp === 0x5f || // _
    (cp >= 0x0391 && cp <= 0x03fb) ||
    (cp >= 0x1f00 && cp <= 0x1ffe) ||
    (cp >= 0x2100 && cp <= 0x214f) ||
    (cp >= 0x1d49c && cp <= 0x1d59f)
  );
}

function isLeanIdRest(ch) {
  if (isLeanIdFirst(ch)) return true;
  const cp = ch.codePointAt(0);
  return (
    (cp >= 0x30 && cp <= 0x39) || // ASCII 0-9
    cp === 0x27 || // '
    cp === 0x21 || // !
    cp === 0x3f || // ?
    (cp >= 0x2080 && cp <= 0x2089) || // subscript digits
    (cp >= 0x2090 && cp <= 0x209c) || // subscript letters
    (cp >= 0x1d62 && cp <= 0x1d6a)
  );
}

/**
 * Strips nested Lean block comments (`/- ... -/`, including 3-char `/--` and `/-!` doc-comment
 * openers) and line comments (`-- ...`) over full Unicode code points while tracking exact
 * Lean 4.14.0 identifier state (`inIdent`).
 *
 * All files in `formal/lean/` (proof modules, `AxiomCheck.lean`, and `lakefile.lean`) are pure
 * math/config with zero string or character literals; double quotes (`"`), raw strings (`r#`, `r"`),
 * interpolated strings (`!"`), French quotes (`«`, `»`), non-primed single quotes (`'`), and
 * ambiguous doc-comment post-opener comment tokens (`/-! --`, `/-- --`, `/---`, `/--/-`) are
 * rejected fail-closed, eliminating parser-state desynchronization by construction.
 */
function stripLeanComments(src) {
  let out = "";
  let i = 0;
  let depth = 0;
  let inIdent = false;

  while (i < src.length) {
    const cp = src.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const ch = src.slice(i, i + step);

    if (depth === 0) {
      if (ch === '"') {
        throw new Error(`Unexpected string literal in Lean file at offset ${i}`);
      }
      if (ch === "«" || ch === "»") {
        throw new Error(`Unsupported French-quoted identifier (${ch}) in Lean file`);
      }
      if (ch === "r" && (src[i + 1] === "#" || src[i + 1] === '"')) {
        throw new Error(`Unsupported Lean raw string literal (r${src[i + 1]}...) in Lean file`);
      }
      if (ch === "!" && src[i + 1] === '"') {
        throw new Error('Unsupported Lean interpolated string literal (!"...") in Lean file');
      }
      if (ch === "'") {
        if (inIdent) {
          if (src[i + 1] === '"' || src[i + 1] === "\\") {
            throw new Error(`Unsupported quote/escape immediately after primed identifier at offset ${i}`);
          }
          out += "'";
          i += 1;
          continue;
        }
        throw new Error(`Unexpected character literal in Lean file at offset ${i}`);
      }
      if (ch === "-" && src[i + 1] === "-") {
        inIdent = false;
        while (i < src.length && src[i] !== "\n") i += 1;
        continue;
      }
      // Lean 4 doc-comment openers (`/-!` and `/--`, including `/---`): advance 3 chars,
      // skip post-opener whitespace (preserving `\n`), and fail closed if `--` or `/-` appears
      // before the doc body (preventing Lean's `mkTokenAndFixPos` post-opener whitespace desync).
      if (ch === "/" && src[i + 1] === "-" && (src[i + 2] === "!" || src[i + 2] === "-")) {
        inIdent = false;
        i += 3;
        if (src[i] === "-") {
          throw new Error(`Ambiguous multi-dash doc-comment opener at offset ${i - 3}`);
        }
        while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\r" || src[i] === "\n")) {
          if (src[i] === "\n") out += "\n";
          i += 1;
        }
        if ((src[i] === "-" && src[i + 1] === "-") || (src[i] === "/" && src[i + 1] === "-")) {
          throw new Error(`Ambiguous comment token inside doc-comment post-opener whitespace at offset ${i}`);
        }
        depth = 1;
        continue;
      }
      // Lean 4 `whitespace` (`Lean/Parser/Basic.lean:569-576`) skips the 3rd char of `/-<c>` before
      // calling `finishCommentBlock 1`, so `/-/` can diverge if `<c>` is `/`; fail closed.
      if (ch === "/" && src[i + 1] === "-" && src[i + 2] === "/") {
        throw new Error(`Ambiguous block-comment opener (/-/) at offset ${i}`);
      }
    }

    if (ch === "/" && src[i + 1] === "-") {
      depth += 1;
      inIdent = false;
      i += 2;
      continue;
    }

    if (depth > 0 && ch === "-" && src[i + 1] === "/") {
      depth -= 1;
      if (depth === 0) {
        out += " ";
      }
      i += 2;
      continue;
    }

    if (depth === 0) {
      out += ch;
      if (inIdent) {
        inIdent = isLeanIdRest(ch);
      } else {
        inIdent = isLeanIdFirst(ch);
      }
    } else if (ch === "\n") {
      out += "\n";
    }
    i += step;
  }

  if (depth !== 0) {
    throw new Error(`Unterminated Lean block comment (depth=${depth})`);
  }
  return out;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function walkLeanFiles(dir, relBase = "") {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === ".lake" || entry.name === "build") continue;
    const abs = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkLeanFiles(abs, rel));
    } else if (entry.isFile() && entry.name.endsWith(".lean")) {
      results.push({ abs, rel });
    }
  }
  return results;
}

function checkProvenance(errors) {
  const provPath = path.join(LEAN_ROOT, "PROVENANCE.json");
  const prov = JSON.parse(fs.readFileSync(provPath, "utf8"));
  const toolchain = fs.readFileSync(path.join(LEAN_ROOT, "lean-toolchain"), "utf8").trim();
  if (prov.leanToolchain !== toolchain) {
    errors.push(`Toolchain mismatch: PROVENANCE.json=${prov.leanToolchain} vs lean-toolchain=${toolchain}`);
  }

  for (const b of prov.bindings) {
    const absSource = path.join(REPO_ROOT, b.sourcePath);
    if (!fs.existsSync(absSource)) {
      errors.push(`[${b.id}] Missing source file: ${b.sourcePath}`);
      continue;
    }
    const raw = fs.readFileSync(absSource, "utf8");
    const actualFileHash = sha256(raw);
    if (actualFileHash !== b.fileSha256) {
      errors.push(
        `[${b.id}] File SHA-256 drift in ${b.sourcePath}: expected ${b.fileSha256}, got ${actualFileHash}`,
      );
    }
    const lines = raw.split(/\r?\n/);
    if (b.startLine < 1 || b.endLine > lines.length || b.startLine > b.endLine) {
      errors.push(`[${b.id}] Invalid line range ${b.startLine}-${b.endLine} for ${b.sourcePath}`);
      continue;
    }
    const slice = lines.slice(b.startLine - 1, b.endLine).join("\n");
    const actualSliceHash = sha256(slice);
    if (actualSliceHash !== b.sliceSha256) {
      errors.push(
        `[${b.id}] Slice SHA-256 drift in ${b.sourcePath}:${b.startLine}-${b.endLine}: expected ${b.sliceSha256}, got ${actualSliceHash}`,
      );
    }

    const leanPath = path.join(LEAN_ROOT, b.leanModule);
    if (!fs.existsSync(leanPath)) {
      errors.push(`[${b.id}] Missing Lean module: ${b.leanModule}`);
      continue;
    }
    const leanCode = stripLeanComments(fs.readFileSync(leanPath, "utf8"));
    for (const sym of b.leanSymbols) {
      const re = new RegExp(
        `^\\s*(?:@\\[[^\\]]*\\]\\s*)*(?:(?:protected|noncomputable)\\s+)*(?:theorem|lemma|def|structure|inductive)\\s+${sym}\\b`,
        "m",
      );
      if (!re.test(leanCode)) {
        errors.push(`[${b.id}] Lean symbol '${sym}' not found in ${b.leanModule}`);
      }
    }
  }
  return prov.bindings.length;
}

function checkLeanSourcesAndAxiomCoverage(errors) {
  const allLeanFiles = walkLeanFiles(LEAN_ROOT);
  const publicTheorems = [];

  for (const { abs, rel } of allLeanFiles) {
    let code;
    try {
      code = stripLeanComments(fs.readFileSync(abs, "utf8"));
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
      continue;
    }
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(code)) {
        errors.push(`Forbidden construct (${rule.name}) found in ${rel}`);
      }
    }
    // Collect every non-private `theorem` or `lemma` across proof modules regardless of leading
    // command/section/namespace/attribute prefix. Modifiers are captured in group 1 so `private`
    // in attributes or prior expressions never skips a public theorem; includes Lean 4's `nonrec`.
    if (rel !== "ForestRoadMath/AxiomCheck.lean" && rel !== "lakefile.lean") {
      const declRe =
        /(?:^|[\s;)\]}])((?:(?:private|protected|noncomputable|nonrec|local|scoped)\s+)*)(theorem|lemma)\s+([\p{L}\p{N}_'!?]+)/gmu;
      for (const match of code.matchAll(declRe)) {
        const modifiers = match[1] || "";
        if (/\bprivate\b/.test(modifiers)) continue;
        publicTheorems.push({ file: rel, name: match[3] });
      }
    }
  }

  const axiomCheckPath = path.join(LEAN_ROOT, "ForestRoadMath", "AxiomCheck.lean");
  if (!fs.existsSync(axiomCheckPath)) {
    errors.push("Missing ForestRoadMath/AxiomCheck.lean");
    return { publicTheorems, audited: new Set(), auditedCount: 0, filesScanned: allLeanFiles.length, proofModules: [] };
  }
  let axiomCheckCode = "";
  try {
    axiomCheckCode = stripLeanComments(fs.readFileSync(axiomCheckPath, "utf8"));
  } catch (err) {
    errors.push(`ForestRoadMath/AxiomCheck.lean: ${err.message}`);
    return { publicTheorems, audited: new Set(), auditedCount: 0, filesScanned: allLeanFiles.length, proofModules: [] };
  }
  const audited = new Set();
  for (const match of axiomCheckCode.matchAll(/^[ \t]*#print\s+axioms\s+ForestRoadMath\.([\p{L}\p{N}_'!?]+)/gmu)) {
    audited.add(match[1]);
  }
  for (const thm of publicTheorems) {
    if (!audited.has(thm.name)) {
      errors.push(`Public theorem/lemma ForestRoadMath.${thm.name} (${thm.file}) is missing from AxiomCheck.lean`);
    }
  }
  const proofModules = allLeanFiles
    .map((f) => f.rel)
    .filter((rel) => rel !== "lakefile.lean" && rel !== "ForestRoadMath/AxiomCheck.lean")
    .map((rel) => rel.replace(/\.lean$/, "").replace(/\//g, "."));
  return { publicTheorems, audited, auditedCount: audited.size, filesScanned: allLeanFiles.length, proofModules };
}

function runLeanBuildAndAxiomAudit(errors, expectedCount, proofModules, audited) {
  const build = spawnSync("lake", ["build"], {
    cwd: LEAN_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (build.status !== 0) {
    errors.push(`lake build failed (exit=${build.status}):\n${build.stdout}\n${build.stderr}`);
    return null;
  }
  const buildCombined = `${build.stdout || ""}\n${build.stderr || ""}`;
  if (/uses 'sorry'|\bsorry\b/i.test(buildCombined)) {
    errors.push(`lake build emitted sorry warning:\n${buildCombined}`);
  }

  const audit = spawnSync("lake", ["env", "lean", "ForestRoadMath/AxiomCheck.lean"], {
    cwd: LEAN_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (audit.status !== 0) {
    errors.push(`AxiomCheck.lean failed (exit=${audit.status}):\n${audit.stdout}\n${audit.stderr}`);
    return null;
  }
  if ((audit.stderr || "").trim() !== "") {
    errors.push(`AxiomCheck.lean emitted unexpected stderr/warnings:\n${audit.stderr}`);
  }

  const lines = (audit.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const axiomCounts = {};
  let checkedLines = 0;

  for (const line of lines) {
    const depMatch = line.match(/^'([^']+)' depends on axioms: \[([^\]]*)\]$/);
    const noneMatch = line.match(/^'([^']+)' does not depend on any axioms$/);
    if (depMatch) {
      checkedLines += 1;
      const thm = depMatch[1];
      const axioms = depMatch[2]
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean);
      for (const ax of axioms) {
        axiomCounts[ax] = (axiomCounts[ax] || 0) + 1;
        if (!ALLOWED_AXIOMS.has(ax)) {
          errors.push(`Disallowed axiom '${ax}' used by ${thm}`);
        }
      }
    } else if (noneMatch) {
      checkedLines += 1;
    } else {
      errors.push(`Unexpected AxiomCheck output line: ${line}`);
    }
  }

  if (checkedLines !== expectedCount) {
    errors.push(`AxiomCheck audited ${checkedLines} theorems, expected ${expectedCount}`);
  }

  // Kernel-level environment audit across EVERY module under `formal/lean/`: catches custom axioms,
  // `opaque`, `unsafe`/`partial`, `implemented_by`, `extern`, `sorryAx`, `ofReduceBool`, `ofReduceNat`,
  // `trustCompiler`, or hidden declarations directly in Lean's compiled `Environment` regardless of
  // surface syntax. Never exempts `.thmInfo` or skips `collectAxioms`; only compiler-generated LCNF
  // `._cstage1`/`._cstage2` `.defnInfo`s with a safe computable parent `.defnInfo` in the same module
  // may carry `isUnsafe` / `lcProof`.
  const imports = ["import Lean", ...proofModules.map((m) => `import ${m}`)].join("\n");
  const modListLiteral = proofModules.map((m) => `\`${m}`).join(", ");
  const auditedListLiteral = [...audited].sort().map((t) => `\`ForestRoadMath.${t}`).join(", ");
  const kernelAuditSrc = `${imports}

open Lean in
def hasSafeParentDef (env : Environment) (midx : ModuleIdx) (n : Name) : Bool :=
  let rec go : Name → Nat → Bool
    | .anonymous, _ => false
    | _, 0 => false
    | cur, fuel + 1 =>
      match env.getModuleIdxFor? cur, env.find? cur with
      | some pIdx, some (.defnInfo baseVal) =>
        if pIdx == midx && baseVal.safety == .safe && !isNoncomputable env cur then true
        else go cur.getPrefix fuel
      | _, _ => go cur.getPrefix fuel
  go n.getPrefix 8

open Lean in
#eval show MetaM Unit from do
  let env ← getEnv
  let allowed : Array Name := #[\`\`propext, \`\`Quot.sound, \`\`Classical.choice]
  let targetNames : Array Name := #[${modListLiteral}]
  let auditedThms : Array Name := #[${auditedListLiteral}]
  let mut ownMods : Array Nat := #[]
  for h : idx in [:env.header.moduleNames.size] do
    let mname := env.header.moduleNames[idx]
    if targetNames.contains mname then
      ownMods := ownMods.push idx
  if ownMods.size != targetNames.size then
    throwError s!"KERNEL_AUDIT_MISSING_MODULE: matched {ownMods.size} of {targetNames.size}"
  let mut checkedDecls := 0
  let mut kernelPubThms := 0
  for (n, ci) in env.constants.map₁.toList do
    if let some midx := env.getModuleIdxFor? n then
      if ownMods.contains midx then
        checkedDecls := checkedDecls + 1
        match ci with
        | .axiomInfo _ => throwError s!"FORBIDDEN_AXIOM: {n}"
        | .opaqueInfo _ => throwError s!"FORBIDDEN_OPAQUE: {n}"
        | _ => pure ()
        if (Compiler.getImplementedBy? env n).isSome then
          throwError s!"FORBIDDEN_IMPLEMENTED_BY: {n}"
        if isExtern env n then
          throwError s!"FORBIDDEN_EXTERN: {n}"
        let s := n.toString
        let isLcnfDef :=
          (ci matches .defnInfo _) &&
          (s.endsWith "._cstage1" || s.endsWith "._cstage2") &&
          hasSafeParentDef env midx n
        if ci.isUnsafe && !isLcnfDef then
          throwError s!"FORBIDDEN_UNSAFE: {n}"
        let axs ← collectAxioms n
        for ax in axs do
          let okAx := allowed.contains ax || (isLcnfDef && ax == \`lcProof)
          if !okAx then
            throwError s!"DISALLOWED_AXIOM: {n} uses {ax}"
        if ci matches .thmInfo _ then
          if !isPrivateName n && !n.isInternalDetail && !isAuxRecursor env n &&
             (n.getPrefix == \`ForestRoadMath || n.getPrefix == .anonymous) then
            kernelPubThms := kernelPubThms + 1
            if !auditedThms.contains n then
              throwError s!"UNAUDITED_PUBLIC_THEOREM: {n}"
  IO.println s!"KERNEL_ENV_AUDIT_OK modules={ownMods.size} checked_decls={checkedDecls} public_thms={kernelPubThms}"
`;
  const kernelAudit = spawnSync("lake", ["env", "lean", "--stdin"], {
    cwd: LEAN_ROOT,
    input: kernelAuditSrc,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  let kernelDecls = 0;
  if (kernelAudit.status !== 0) {
    errors.push(`Lean kernel environment audit failed (exit=${kernelAudit.status}):\n${kernelAudit.stdout}\n${kernelAudit.stderr}`);
  } else if ((kernelAudit.stderr || "").trim() !== "") {
    errors.push(`Lean kernel environment audit emitted unexpected stderr:\n${kernelAudit.stderr}`);
  } else {
    const trimmedOut = (kernelAudit.stdout || "").trim();
    const m = trimmedOut.match(/^KERNEL_ENV_AUDIT_OK modules=(\d+) checked_decls=(\d+) public_thms=(\d+)$/);
    if (!m) {
      errors.push(`Unexpected Lean kernel environment audit output: ${kernelAudit.stdout}`);
    } else {
      kernelDecls = Number(m[2]);
      if (Number(m[3]) !== expectedCount) {
        errors.push(`Kernel public theorem count (${m[3]}) != expected (${expectedCount})`);
      }
    }
  }

  return { checkedLines, axiomCounts, kernelDecls };
}

function main() {
  const withLean = process.argv.includes("--with-lean");
  const errors = [];

  const bindingCount = checkProvenance(errors);
  const { publicTheorems, audited, auditedCount, filesScanned, proofModules } = checkLeanSourcesAndAxiomCoverage(errors);
  let leanAudit = null;
  if (withLean) {
    leanAudit = runLeanBuildAndAxiomAudit(errors, publicTheorems.length, proofModules, audited);
  }

  if (errors.length > 0) {
    console.error("[lean-provenance] FAILED:");
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[lean-provenance] PASS: ${bindingCount} provenance bindings verified, ${filesScanned} Lean files scanned recursively, ${publicTheorems.length} public theorems (${auditedCount} in AxiomCheck.lean), 0 sorry/custom axioms.`,
  );
  if (leanAudit) {
    console.log(
      `[lean-provenance] Lean kernel audit PASS: ${leanAudit.checkedLines} public theorems + ${leanAudit.kernelDecls} kernel declarations across ${proofModules.length} modules verified, axiom histogram = ${JSON.stringify(leanAudit.axiomCounts)}`,
    );
  }
}

main();
