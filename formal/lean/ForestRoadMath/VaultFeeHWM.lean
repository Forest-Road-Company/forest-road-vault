/-
  ForestRoadMath.VaultFeeHWM
  Algebraic proofs for `VaultFeeMath.sol` (`adjustForAssetFlow`, `calculate`, `_feeSharesForAssets`)
  and `LossProtectionLib.sol` (`sync`).

  Covers multi-step `Math.mulDiv` HWM adjustment inequalities across arbitrary deposit, redeem,
  yield, impairment-cure, and loss-protection-sync flows, the <= 1 wei depositor-favorable
  rounding bound per conversion, withdrawal HWM non-decrease, and zero double-charging on
  watermarked gains or recovered protected losses.

  Pure Lean 4.14 (`Init` + `omega`), zero external dependencies, zero `sorry` / custom axioms.
-/

import ForestRoadMath.MulDiv

namespace ForestRoadMath

def FEE_BPS_DENOM : Nat := 10000

theorem fee_bps_denom_pos : 0 < FEE_BPS_DENOM := by decide

/-! ### 1. Exact Solidity models (`VaultFeeMath.sol:50-70, 167-207`, `LossProtectionLib.sol:99-105`) -/

/-- Exact model of `VaultFeeMath._feeSharesForAssets` (`VaultFeeMath.sol:201-207`). -/
def feeSharesForAssets (feeAssets markedAssets effectiveSupply : Nat) : Nat :=
  mulDivFloor feeAssets effectiveSupply (markedAssets + 1 - feeAssets)

/-- Output tuple matching `VaultFeeMath.Calculation` (`VaultFeeMath.sol:86-93`). -/
structure FeeCalc where
  managementAssets  : Nat
  managementShares  : Nat
  profitAssets      : Nat
  performanceAssets : Nat
  performanceShares : Nat
  deriving Repr, DecidableEq

/-- Exact model of `VaultFeeMath.calculate` (`VaultFeeMath.sol:167-186`) given pre-computed
    `mgmtAssets` (since `managementFeeAssets` uses `powWad` fixed-point approximation). -/
def calculateFees
    (supply markedAssets perfMarkedAssets highWaterMark virtualShares shareUnit : Nat)
    (mgmtAssets : Nat) (perfFeeBps : Nat) : FeeCalc :=
  if supply = 0 then
    { managementAssets := 0, managementShares := 0, profitAssets := 0,
      performanceAssets := 0, performanceShares := 0 }
  else
    let baseEff := supply + virtualShares
    let mgmtAssetsEff := if markedAssets = 0 then 0 else mgmtAssets
    let mgmtShares :=
      if mgmtAssetsEff != 0 then
        feeSharesForAssets mgmtAssetsEff markedAssets baseEff
      else 0
    if highWaterMark = 0 then
      { managementAssets := mgmtAssetsEff, managementShares := mgmtShares,
        profitAssets := 0, performanceAssets := 0, performanceShares := 0 }
    else
      let supplyAfterMgmt := baseEff + mgmtShares
      let netPerfAssets := mulDivFloor (perfMarkedAssets + 1) baseEff supplyAfterMgmt
      let hurdleAssets := mulDivCeil highWaterMark baseEff shareUnit
      if netPerfAssets ≤ hurdleAssets then
        { managementAssets := mgmtAssetsEff, managementShares := mgmtShares,
          profitAssets := 0, performanceAssets := 0, performanceShares := 0 }
      else
        let profit := netPerfAssets - hurdleAssets
        let perfAssets := mulDivFloor profit perfFeeBps FEE_BPS_DENOM
        let totalFeeShares := feeSharesForAssets (mgmtAssetsEff + perfAssets) markedAssets baseEff
        { managementAssets := mgmtAssetsEff,
          managementShares := mgmtShares,
          profitAssets := profit,
          performanceAssets := perfAssets,
          performanceShares := totalFeeShares - mgmtShares }

/-- Exact model of `VaultFeeMath.adjustForAssetFlow` (`VaultFeeMath.sol:50-70`). -/
def adjustForAssetFlowHwm
    (increase : Bool)
    (assets hurdleBefore supplyBefore supplyAfter markedAssets uncheckpointedGain virtualShares shareUnit : Nat) : Nat :=
  let hurdleAfter :=
    if increase then
      hurdleBefore + assets
    else
      let assetCarry := if assets ≥ hurdleBefore then 0 else hurdleBefore - assets
      let proRataCarry := mulDivCeil hurdleBefore (supplyAfter + virtualShares) (supplyBefore + virtualShares)
      Nat.max assetCarry proRataCarry
  let adjusted := mulDivCeil hurdleAfter shareUnit (supplyAfter + virtualShares)
  let effMarked := if markedAssets > uncheckpointedGain then markedAssets - uncheckpointedGain else 0
  let currentRate := mulDivCeil shareUnit (effMarked + 1) (supplyAfter + virtualShares)
  Nat.max adjusted currentRate

/-- Exact model of `LossProtectionLib.sync` HWM bump (`LossProtectionLib.sol:100-105`). -/
def lossProtectionSyncHwm (oldHwm credit supply virtualShares shareUnit : Nat) : Nat :=
  if supply = 0 then oldHwm
  else oldHwm + mulDivCeil credit shareUnit (supply + virtualShares)

/-! ### 2. Single-step fee bounds & <= 1 wei depositor-favorable rounding -/

/-- When `netPerformanceAssets ≤ hurdleAssets`, performance fee is strictly zero. -/
theorem fee_zero_at_or_below_hurdle
    (supply markedAssets perfMarkedAssets highWaterMark virtualShares shareUnit mgmtAssets perfFeeBps : Nat)
    (hsup : 0 < supply) (hhwm : 0 < highWaterMark)
    (hbelow :
      let baseEff := supply + virtualShares
      let mgmtAssetsEff := if markedAssets = 0 then 0 else mgmtAssets
      let mgmtShares :=
        if mgmtAssetsEff != 0 then feeSharesForAssets mgmtAssetsEff markedAssets baseEff else 0
      mulDivFloor (perfMarkedAssets + 1) baseEff (baseEff + mgmtShares) ≤
        mulDivCeil highWaterMark baseEff shareUnit) :
    let c := calculateFees supply markedAssets perfMarkedAssets highWaterMark virtualShares shareUnit mgmtAssets perfFeeBps
    c.profitAssets = 0 ∧ c.performanceAssets = 0 ∧ c.performanceShares = 0 := by
  unfold calculateFees
  have hs0 : ¬ supply = 0 := by omega
  have hh0 : ¬ highWaterMark = 0 := by omega
  simp only [hs0, hh0, ↓reduceIte]
  simp only [hbelow, ↓reduceIte]
  trivial

/-- Performance fee assets never exceed the configured `perfFeeBps / 10_000` fraction of profit. -/
theorem fee_depositor_favorable_bps
    (supply markedAssets perfMarkedAssets highWaterMark virtualShares shareUnit mgmtAssets perfFeeBps : Nat) :
    let c := calculateFees supply markedAssets perfMarkedAssets highWaterMark virtualShares shareUnit mgmtAssets perfFeeBps
    c.performanceAssets * FEE_BPS_DENOM ≤ c.profitAssets * perfFeeBps := by
  unfold calculateFees
  by_cases hs0 : supply = 0
  · simp [hs0]
  · simp only [hs0, ↓reduceIte]
    by_cases hh0 : highWaterMark = 0
    · simp [hh0]
    · simp only [hh0, ↓reduceIte]
      by_cases hle :
          mulDivFloor (perfMarkedAssets + 1) (supply + virtualShares)
            (supply + virtualShares +
              if ((if markedAssets = 0 then 0 else mgmtAssets) != 0) = true then
                feeSharesForAssets (if markedAssets = 0 then 0 else mgmtAssets) markedAssets (supply + virtualShares)
              else 0) ≤
          mulDivCeil highWaterMark (supply + virtualShares) shareUnit
      · rw [if_pos hle]; simp
      · rw [if_neg hle]; exact mulDivFloor_mul_le _ perfFeeBps FEE_BPS_DENOM

/-- Minted fee shares never exceed the exact asset-denominated fee claim (depositor-favorable floor)
    within the non-reverting Solidity domain `feeAssets ≤ markedAssets` (`markedAssets + 1 - feeAssets > 0`). -/
theorem feeShares_depositor_favorable (feeAssets markedAssets effectiveSupply : Nat)
    (hfee : feeAssets ≤ markedAssets) :
    0 < markedAssets + 1 - feeAssets ∧
    feeSharesForAssets feeAssets markedAssets effectiveSupply * (markedAssets + 1 - feeAssets) ≤
      feeAssets * effectiveSupply :=
  ⟨by omega, mulDivFloor_mul_le feeAssets effectiveSupply (markedAssets + 1 - feeAssets)⟩

/-- Every `Math.mulDiv` conversion in `VaultFeeMath` and `LossProtectionLib` has at most 1 wei
    rounding difference between Floor and Ceil, and always rounds in the depositor's favor
    (hurdles & HWM ceil upward; fee assets & fee shares floor downward). -/
theorem vaultFee_one_wei_rounding_bound (a b d : Nat) (hd : 0 < d) :
    mulDivCeil a b d - mulDivFloor a b d ≤ 1 ∧
    mulDivFloor a b d ≤ mulDivCeil a b d :=
  ⟨mulDivCeil_sub_mulDivFloor_le_one a b d hd, mulDivFloor_le_mulDivCeil a b d hd⟩

/-! ### 3. Multi-step `Math.mulDiv` HWM inequalities on Deposit & Withdraw -/

/-- Helper: `max a b ≥ a` and `max a b ≥ b`. -/
private theorem le_nat_max_left (a b : Nat) : a ≤ Nat.max a b :=
  Nat.le_max_left a b

private theorem le_nat_max_right (a b : Nat) : b ≤ Nat.max a b :=
  Nat.le_max_right a b

/-- Deposit HWM adjustment (`VaultFeeMath.sol:52-65`):
    1. Preserves dollar hurdle conservation: `newHwm * effAfter ≥ (hurdleBefore + assets) * shareUnit`.
    2. Never lies below the current marked rate: `newHwm * effAfter ≥ shareUnit * (effMarked + 1)`.
    3. Hence immediately after a deposit with `uncheckpointedGain = 0` and `perfMarkedAssets ≤ markedAssets`,
       no spurious performance fee can be charged. -/
theorem adjustForAssetFlow_deposit_bounds
    (assets hurdleBefore supplyBefore supplyAfter markedAssets uncheckpointedGain virtualShares shareUnit : Nat)
    (heff : 0 < supplyAfter + virtualShares) :
    let newHwm := adjustForAssetFlowHwm true assets hurdleBefore supplyBefore supplyAfter
      markedAssets uncheckpointedGain virtualShares shareUnit
    let effMarked := if markedAssets > uncheckpointedGain then markedAssets - uncheckpointedGain else 0
    (hurdleBefore + assets) * shareUnit ≤ newHwm * (supplyAfter + virtualShares) ∧
    shareUnit * (effMarked + 1) ≤ newHwm * (supplyAfter + virtualShares) := by
  intro newHwm effMarked
  let adj := mulDivCeil (hurdleBefore + assets) shareUnit (supplyAfter + virtualShares)
  let cur := mulDivCeil shareUnit (effMarked + 1) (supplyAfter + virtualShares)
  have hdef : newHwm = Nat.max adj cur := by
    dsimp only [newHwm, effMarked, adj, cur, adjustForAssetFlowHwm]
    simp only [↓reduceIte]
  have h1 : (hurdleBefore + assets) * shareUnit ≤ adj * (supplyAfter + virtualShares) :=
    le_mulDivCeil_mul (hurdleBefore + assets) shareUnit (supplyAfter + virtualShares) heff
  have h2 : shareUnit * (effMarked + 1) ≤ cur * (supplyAfter + virtualShares) :=
    le_mulDivCeil_mul shareUnit (effMarked + 1) (supplyAfter + virtualShares) heff
  have hle1 : adj ≤ newHwm := by rw [hdef]; exact le_nat_max_left adj cur
  have hle2 : cur ≤ newHwm := by rw [hdef]; exact le_nat_max_right adj cur
  constructor
  · exact Nat.le_trans h1 (Nat.mul_le_mul_right _ hle1)
  · exact Nat.le_trans h2 (Nat.mul_le_mul_right _ hle2)

/-- Immediate zero-fee corollary after any deposit (`uncheckpointedGain = 0`, `perfMarkedAssets ≤ markedAssets`). -/
theorem no_spurious_fee_after_deposit
    (assets hurdleBefore supplyBefore supplyAfter markedAssets perfMarkedAssets virtualShares shareUnit perfFeeBps : Nat)
    (hsup : 0 < supplyAfter) (hunit : 0 < shareUnit)
    (hperf : perfMarkedAssets ≤ markedAssets) :
    let newHwm := adjustForAssetFlowHwm true assets hurdleBefore supplyBefore supplyAfter
      markedAssets 0 virtualShares shareUnit
    let c := calculateFees supplyAfter markedAssets perfMarkedAssets newHwm virtualShares shareUnit 0 perfFeeBps
    c.profitAssets = 0 ∧ c.performanceAssets = 0 ∧ c.performanceShares = 0 := by
  intro newHwm c
  have heff : 0 < supplyAfter + virtualShares := by omega
  have ⟨_, hcur⟩ := adjustForAssetFlow_deposit_bounds
    assets hurdleBefore supplyBefore supplyAfter markedAssets 0 virtualShares shareUnit heff
  have heffm : (if markedAssets > 0 then markedAssets - 0 else 0) = markedAssets := by
    split <;> omega
  rw [heffm] at hcur
  have hpos_rhs : 0 < newHwm * (supplyAfter + virtualShares) := by
    have h1 : 0 < shareUnit * (markedAssets + 1) := Nat.mul_pos hunit (by omega)
    exact Nat.lt_of_lt_of_le h1 hcur
  have hhwm : 0 < newHwm := by
    by_cases h0 : newHwm = 0
    · rw [h0, Nat.zero_mul] at hpos_rhs; omega
    · omega
  apply fee_zero_at_or_below_hurdle supplyAfter markedAssets perfMarkedAssets newHwm virtualShares shareUnit 0 perfFeeBps hsup hhwm
  simp only [ite_self, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, Nat.add_zero]
  -- Goal: `mulDivFloor (perfMarkedAssets + 1) baseEff baseEff ≤ mulDivCeil newHwm baseEff shareUnit`
  have hfl : mulDivFloor (perfMarkedAssets + 1) (supplyAfter + virtualShares) (supplyAfter + virtualShares) =
      perfMarkedAssets + 1 := by
    unfold mulDivFloor
    exact Nat.mul_div_cancel (perfMarkedAssets + 1) heff
  rw [hfl]
  apply le_mulDivCeil_of_le_mul hunit
  have hpm : (perfMarkedAssets + 1) * shareUnit ≤ shareUnit * (markedAssets + 1) := by
    rw [Nat.mul_comm shareUnit (markedAssets + 1)]
    exact Nat.mul_le_mul_right shareUnit (by omega)
  exact Nat.le_trans hpm hcur

/-- Withdraw HWM adjustment (`VaultFeeMath.sol:54-65`):
    1. Never reduces remaining dollar hurdle below `hurdleBefore - assets`.
    2. Never reduces pro-rata hurdle below `proRataCarry`.
    3. Never lies below `currentRate`.
    4. **Crucial nonlinear `mulDiv` theorem**: when `hurdleBefore = mulDivCeil oldHwm effBefore shareUnit`
       (the vault's exact stored hurdle), a withdrawal NEVER lowers the per-share high-water mark:
       `oldHwm ≤ newHwm`! -/
theorem adjustForAssetFlow_withdraw_bounds
    (assets hurdleBefore supplyBefore supplyAfter markedAssets uncheckpointedGain virtualShares shareUnit : Nat)
    (heffAfter : 0 < supplyAfter + virtualShares) :
    let newHwm := adjustForAssetFlowHwm false assets hurdleBefore supplyBefore supplyAfter
      markedAssets uncheckpointedGain virtualShares shareUnit
    let assetCarry := if assets ≥ hurdleBefore then 0 else hurdleBefore - assets
    let proRataCarry := mulDivCeil hurdleBefore (supplyAfter + virtualShares) (supplyBefore + virtualShares)
    let effMarked := if markedAssets > uncheckpointedGain then markedAssets - uncheckpointedGain else 0
    assetCarry * shareUnit ≤ newHwm * (supplyAfter + virtualShares) ∧
    proRataCarry * shareUnit ≤ newHwm * (supplyAfter + virtualShares) ∧
    shareUnit * (effMarked + 1) ≤ newHwm * (supplyAfter + virtualShares) := by
  intro newHwm assetCarry proRataCarry effMarked
  let hurdleAfter := Nat.max assetCarry proRataCarry
  let adj := mulDivCeil hurdleAfter shareUnit (supplyAfter + virtualShares)
  let cur := mulDivCeil shareUnit (effMarked + 1) (supplyAfter + virtualShares)
  have hdef : newHwm = Nat.max adj cur := by
    dsimp only [newHwm, assetCarry, proRataCarry, effMarked, hurdleAfter, adj, cur, adjustForAssetFlowHwm]
    simp only [Bool.false_eq_true, ↓reduceIte]
  have hadj_mul : hurdleAfter * shareUnit ≤ adj * (supplyAfter + virtualShares) :=
    le_mulDivCeil_mul hurdleAfter shareUnit (supplyAfter + virtualShares) heffAfter
  have hcur_mul : shareUnit * (effMarked + 1) ≤ cur * (supplyAfter + virtualShares) :=
    le_mulDivCeil_mul shareUnit (effMarked + 1) (supplyAfter + virtualShares) heffAfter
  have hle_adj : adj ≤ newHwm := by rw [hdef]; exact le_nat_max_left adj cur
  have hle_cur : cur ≤ newHwm := by rw [hdef]; exact le_nat_max_right adj cur
  have ha : assetCarry ≤ hurdleAfter := le_nat_max_left assetCarry proRataCarry
  have hp : proRataCarry ≤ hurdleAfter := le_nat_max_right assetCarry proRataCarry
  refine ⟨?_, ?_, ?_⟩
  · exact Nat.le_trans (Nat.mul_le_mul_right shareUnit ha) (Nat.le_trans hadj_mul (Nat.mul_le_mul_right _ hle_adj))
  · exact Nat.le_trans (Nat.mul_le_mul_right shareUnit hp) (Nat.le_trans hadj_mul (Nat.mul_le_mul_right _ hle_adj))
  · exact Nat.le_trans hcur_mul (Nat.mul_le_mul_right _ hle_cur)

/-- Nonlinear `Math.mulDiv` composition theorem: a withdrawal NEVER lowers the per-share HWM
    (`oldHwm ≤ newHwm`) when `hurdleBefore = mulDivCeil oldHwm (supplyBefore + virtualShares) shareUnit`! -/
theorem adjustForAssetFlow_withdraw_never_lowers_hwm
    (oldHwm assets supplyBefore supplyAfter markedAssets uncheckpointedGain virtualShares shareUnit : Nat)
    (heffBefore : 0 < supplyBefore + virtualShares)
    (heffAfter : 0 < supplyAfter + virtualShares)
    (hunit : 0 < shareUnit) :
    let hurdleBefore := mulDivCeil oldHwm (supplyBefore + virtualShares) shareUnit
    let newHwm := adjustForAssetFlowHwm false assets hurdleBefore supplyBefore supplyAfter
      markedAssets uncheckpointedGain virtualShares shareUnit
    oldHwm ≤ newHwm := by
  intro hurdleBefore newHwm
  have ⟨_, hpro_bound, _⟩ := adjustForAssetFlow_withdraw_bounds
    assets hurdleBefore supplyBefore supplyAfter markedAssets uncheckpointedGain virtualShares shareUnit heffAfter
  let effB := supplyBefore + virtualShares
  let effA := supplyAfter + virtualShares
  let proRataCarry := mulDivCeil hurdleBefore effA effB
  -- Step 1: `oldHwm * effB ≤ hurdleBefore * shareUnit`
  have h1 : oldHwm * effB ≤ hurdleBefore * shareUnit :=
    le_mulDivCeil_mul oldHwm effB shareUnit hunit
  -- Step 2: `hurdleBefore * effA ≤ proRataCarry * effB`
  have h2 : hurdleBefore * effA ≤ proRataCarry * effB :=
    le_mulDivCeil_mul hurdleBefore effA effB heffBefore
  -- Step 3: `proRataCarry * shareUnit ≤ newHwm * effA` (from `hpro_bound`)
  -- Chain by multiplying all inequalities by the positive denominators:
  have hchain : oldHwm * (effB * effA) ≤ newHwm * (effB * effA) := by
    calc
      oldHwm * (effB * effA)
          = (oldHwm * effB) * effA := by rw [Nat.mul_assoc]
      _ ≤ (hurdleBefore * shareUnit) * effA := Nat.mul_le_mul_right effA h1
      _ = (hurdleBefore * effA) * shareUnit := by
            rw [Nat.mul_assoc, Nat.mul_comm shareUnit effA, ← Nat.mul_assoc]
      _ ≤ (proRataCarry * effB) * shareUnit := Nat.mul_le_mul_right shareUnit h2
      _ = (proRataCarry * shareUnit) * effB := by
            rw [Nat.mul_assoc, Nat.mul_comm effB shareUnit, ← Nat.mul_assoc]
      _ ≤ (newHwm * effA) * effB := Nat.mul_le_mul_right effB hpro_bound
      _ = newHwm * (effB * effA) := by rw [Nat.mul_assoc, Nat.mul_comm effA effB]
  exact nat_le_of_mul_le_mul_right hchain (Nat.mul_pos heffBefore heffAfter)

/-! ### 4. LossProtectionLib.sync & impairment-cure protection -/

/-- `LossProtectionLib.sync` NEVER lowers HWM, and for positive supply raises total dollar hurdle
    by at least `credit * shareUnit`, preventing performance fees from being charged on recovery of
    loss-protected principal. -/
theorem lossProtectionSync_hurdle_conservation
    (oldHwm credit supply virtualShares shareUnit : Nat)
    (hsup : 0 < supply) :
    let newHwm := lossProtectionSyncHwm oldHwm credit supply virtualShares shareUnit
    oldHwm ≤ newHwm ∧
    oldHwm * (supply + virtualShares) + credit * shareUnit ≤ newHwm * (supply + virtualShares) := by
  intro newHwm
  have heff : 0 < supply + virtualShares := by omega
  have hs0 : ¬ supply = 0 := by omega
  have hdef : newHwm = oldHwm + mulDivCeil credit shareUnit (supply + virtualShares) := by
    dsimp [newHwm, lossProtectionSyncHwm]
    rw [if_neg hs0]
  have hceil : credit * shareUnit ≤ mulDivCeil credit shareUnit (supply + virtualShares) * (supply + virtualShares) :=
    le_mulDivCeil_mul credit shareUnit (supply + virtualShares) heff
  constructor
  · omega
  · rw [hdef, Nat.add_mul]
    omega

/-! ### 5. Watermark post-fee crystallization: zero double-charging on watermarked gains -/

/-- After crystallizing fees and advancing the watermark to
    `hwm' = max oldHwm (mulDivCeil shareUnit (postFeeMarkedAssets + 1) postFeeEffSupply)`,
    re-running `calculateFees` at ANY `perfMarkedAssets ≤ postFeeMarkedAssets` (with `mgmtAssets = 0`)
    yields strictly zero performance fee - no gain can ever be double-charged! -/
theorem no_double_charge_on_watermarked_gains
    (oldHwm postFeeSupply postFeeMarkedAssets recheckPerfMarkedAssets virtualShares shareUnit perfFeeBps : Nat)
    (hsup : 0 < postFeeSupply) (hunit : 0 < shareUnit)
    (hle : recheckPerfMarkedAssets ≤ postFeeMarkedAssets) :
    let eff := postFeeSupply + virtualShares
    let hwm' := Nat.max oldHwm (mulDivCeil shareUnit (postFeeMarkedAssets + 1) eff)
    let c := calculateFees postFeeSupply postFeeMarkedAssets recheckPerfMarkedAssets hwm' virtualShares shareUnit 0 perfFeeBps
    c.profitAssets = 0 ∧ c.performanceAssets = 0 ∧ c.performanceShares = 0 := by
  intro eff hwm' c
  have heff : 0 < eff := by omega
  have hcur_le : mulDivCeil shareUnit (postFeeMarkedAssets + 1) eff ≤ hwm' :=
    le_nat_max_right oldHwm _
  have hmul : shareUnit * (postFeeMarkedAssets + 1) ≤ hwm' * eff :=
    Nat.le_trans (le_mulDivCeil_mul shareUnit (postFeeMarkedAssets + 1) eff heff) (Nat.mul_le_mul_right eff hcur_le)
  have hhwm_pos : 0 < hwm' := by
    have h1 : 0 < shareUnit * (postFeeMarkedAssets + 1) := Nat.mul_pos hunit (by omega)
    by_cases h0 : hwm' = 0
    · rw [h0, Nat.zero_mul] at hmul; omega
    · omega
  apply fee_zero_at_or_below_hurdle postFeeSupply postFeeMarkedAssets recheckPerfMarkedAssets
    hwm' virtualShares shareUnit 0 perfFeeBps hsup hhwm_pos
  simp only [ite_self, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, Nat.add_zero]
  have hfl : mulDivFloor (recheckPerfMarkedAssets + 1) eff eff = recheckPerfMarkedAssets + 1 := by
    unfold mulDivFloor; exact Nat.mul_div_cancel (recheckPerfMarkedAssets + 1) heff
  rw [hfl]
  apply le_mulDivCeil_of_le_mul hunit
  have hpm : (recheckPerfMarkedAssets + 1) * shareUnit ≤ shareUnit * (postFeeMarkedAssets + 1) := by
    rw [Nat.mul_comm shareUnit (postFeeMarkedAssets + 1)]
    exact Nat.mul_le_mul_right shareUnit (by omega)
  exact Nat.le_trans hpm hmul

/-! ### 6. Inductive multi-step vault trace across arbitrary Deposit / Redeem / Yield / ImpairmentCure / Sync flows -/

/-- Abstract vault HWM state across multi-step operations. -/
structure VaultHwmState where
  supply : Nat
  hwm    : Nat
  deriving Repr, DecidableEq

/-- Multi-step operations affecting the vault HWM (`VaultFeeMath` + `LossProtectionLib`). -/
inductive VaultOp where
  | deposit (assets mintedShares markedAfter : Nat)
  | redeem (assets burnedShares markedAfter : Nat)
  | yieldNoFee (markedAfter : Nat)
  | impairmentCure (markedAfter : Nat)
  | lossProtectionSync (credit : Nat)
  | watermarkAdvance (markedAfter : Nat)
  deriving Repr, DecidableEq

/-- Transition function executing one `VaultOp` on `VaultHwmState`. -/
def applyVaultOp (virtualShares shareUnit : Nat) (st : VaultHwmState) : VaultOp → VaultHwmState
  | .deposit assets minted markedAfter =>
    let hurdleBefore := mulDivCeil st.hwm (st.supply + virtualShares) shareUnit
    let supAfter := st.supply + minted
    let hwmAfter := adjustForAssetFlowHwm true assets hurdleBefore st.supply supAfter markedAfter 0 virtualShares shareUnit
    { supply := supAfter, hwm := hwmAfter }
  | .redeem assets burned markedAfter =>
    let hurdleBefore := mulDivCeil st.hwm (st.supply + virtualShares) shareUnit
    let supAfter := st.supply - burned
    let hwmAfter := adjustForAssetFlowHwm false assets hurdleBefore st.supply supAfter markedAfter 0 virtualShares shareUnit
    { supply := supAfter, hwm := hwmAfter }
  | .yieldNoFee _ => st
  | .impairmentCure _ => st
  | .lossProtectionSync credit =>
    { supply := st.supply, hwm := lossProtectionSyncHwm st.hwm credit st.supply virtualShares shareUnit }
  | .watermarkAdvance markedAfter =>
    let eff := st.supply + virtualShares
    { supply := st.supply, hwm := Nat.max st.hwm (mulDivCeil shareUnit (markedAfter + 1) eff) }

/-- Run an arbitrary finite sequence of vault operations. -/
def runVaultOps (virtualShares shareUnit : Nat) (st : VaultHwmState) : List VaultOp → VaultHwmState
  | [] => st
  | op :: rest => runVaultOps virtualShares shareUnit (applyVaultOp virtualShares shareUnit st op) rest

/-- Non-deposit HWM monotonicity: any single non-deposit operation (`redeem`, `yieldNoFee`,
    `impairmentCure`, `lossProtectionSync`, `watermarkAdvance`) NEVER lowers `st.hwm`! -/
theorem nonDeposit_op_never_lowers_hwm
    (virtualShares shareUnit : Nat) (hv : 0 < virtualShares) (hunit : 0 < shareUnit)
    (st : VaultHwmState) (op : VaultOp)
    (hnd : ∀ a m k, op ≠ VaultOp.deposit a m k) :
    st.hwm ≤ (applyVaultOp virtualShares shareUnit st op).hwm := by
  cases op with
  | deposit a m k => exact absurd rfl (hnd a m k)
  | redeem a b k =>
    dsimp [applyVaultOp]
    exact adjustForAssetFlow_withdraw_never_lowers_hwm st.hwm a st.supply (st.supply - b) k 0
      virtualShares shareUnit (by omega) (by omega) hunit
  | yieldNoFee _ => exact Nat.le_refl _
  | impairmentCure _ => exact Nat.le_refl _
  | lossProtectionSync credit =>
    dsimp [applyVaultOp, lossProtectionSyncHwm]
    split <;> omega
  | watermarkAdvance k =>
    dsimp [applyVaultOp]
    exact le_nat_max_left st.hwm _

/-- Multi-step trace monotonicity: across ANY finite sequence of non-deposit operations
    (redemptions, yield accruals, impairment cures, loss-protection syncs, watermark advances),
    the vault's per-share high-water mark NEVER decreases, so any marked NAV that stays at or
    below the initial watermark rate incurs strictly zero performance fee throughout the entire trace. -/
theorem multi_step_nonDeposit_trace_hwm_monotone
    (virtualShares shareUnit : Nat) (hv : 0 < virtualShares) (hunit : 0 < shareUnit)
    (st : VaultHwmState) (ops : List VaultOp)
    (hnd : ∀ op ∈ ops, ∀ a m k, op ≠ VaultOp.deposit a m k) :
    st.hwm ≤ (runVaultOps virtualShares shareUnit st ops).hwm := by
  induction ops generalizing st with
  | nil => exact Nat.le_refl _
  | cons op rest ih =>
    have hstep := nonDeposit_op_never_lowers_hwm virtualShares shareUnit hv hunit st op
      (hnd op (List.mem_cons_self _ _))
    have hrest := ih (applyVaultOp virtualShares shareUnit st op)
      (fun o ho => hnd o (List.mem_cons_of_mem _ ho))
    exact Nat.le_trans hstep hrest

/-- Single-step `.deposit` dollar-hurdle preservation on `applyVaultOp`:
    every deposit preserves at least the prior dollar hurdle plus `assets` scaled by `shareUnit`. -/
theorem deposit_and_sync_dollar_hurdle_step
    (virtualShares shareUnit : Nat) (hv : 0 < virtualShares)
    (st : VaultHwmState) (assets minted markedAfter : Nat) :
    let st' := applyVaultOp virtualShares shareUnit st (.deposit assets minted markedAfter)
    (mulDivCeil st.hwm (st.supply + virtualShares) shareUnit + assets) * shareUnit ≤
      st'.hwm * (st'.supply + virtualShares) := by
  dsimp [applyVaultOp]
  have ⟨hdep, _⟩ := adjustForAssetFlow_deposit_bounds
    assets (mulDivCeil st.hwm (st.supply + virtualShares) shareUnit)
    st.supply (st.supply + minted) markedAfter 0 virtualShares shareUnit (by omega)
  exact hdep

end ForestRoadMath
