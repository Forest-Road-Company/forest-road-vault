import {test} from "node:test";
import assert from "node:assert/strict";
import {cases} from "./mutation-controls.mjs";
import {
  EXPECTED_BSC_CONTROLS,
  EXPECTED_LMV_CONTROLS,
  EXPECTED_MORPHO_CONTROLS,
  isBscControl,
  isLmvControl,
  isMorphoControl,
  selectControls,
} from "./mutation-selection.mjs";

test("refuses an unknown argument, both selections together, a repeated one and an empty selection", () => {
  assert.throws(() => selectControls(["--bsc", "--morpho"], cases), /not both/);
  assert.throws(() => selectControls(["--BSC"], cases), /Unknown argument/);
  assert.throws(() => selectControls(["--bsc", "--bsc"], cases), /once/);
  assert.throws(() => selectControls(["--bsc"], []), /No mutation controls/);
  assert.throws(() => selectControls([], []), /No mutation controls/);
});
test("refuses a selection whose size differs from its pin", () => {
  assert.throws(() => selectControls(["--bsc"], cases, {bsc: EXPECTED_BSC_CONTROLS + 1, morpho: EXPECTED_MORPHO_CONTROLS}), /pinned/);
  assert.throws(() => selectControls(["--morpho"], cases, {bsc: EXPECTED_BSC_CONTROLS, morpho: EXPECTED_MORPHO_CONTROLS - 1}), /pinned/);
});
test("selects exactly the listed controls for each flag, and every control for none", () => {
  const bsc = selectControls(["--bsc"], cases);
  assert.equal(bsc.selected.length, EXPECTED_BSC_CONTROLS);
  assert.deepEqual(bsc.selected, cases.filter(isBscControl));
  const morpho = selectControls(["--morpho"], cases);
  assert.equal(morpho.selected.length, EXPECTED_MORPHO_CONTROLS);
  assert.deepEqual(morpho.selected, cases.filter(isMorphoControl));
  const lmv = selectControls(["--lmv"], cases);
  assert.equal(lmv.selected.length, EXPECTED_LMV_CONTROLS);
  assert.deepEqual(lmv.selected, cases.filter(isLmvControl));
  assert.equal(selectControls([], cases).selected.length, cases.length);
  // The BNB Chain write flow and the market's "Morpho BSC" controls are in the BNB Chain selection (AE-W-06).
  assert.ok(bsc.selected.some(c => c.file.endsWith("useBscWriteFlow.tsx")));
  assert.ok(bsc.selected.some(c => c.name.startsWith("Morpho BSC ")) && morpho.selected.some(c => c.name.startsWith("Morpho BSC ")));
  // Names are unique, so a log line names one control.
  assert.equal(new Set(cases.map(c => c.name)).size, cases.length);
});
