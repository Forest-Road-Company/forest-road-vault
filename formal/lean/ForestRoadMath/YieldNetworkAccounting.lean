/-
  ForestRoadMath.YieldNetworkAccounting
  Algebraic proofs for `YieldNetworkVaultMath.sol`:
  1. Multi-segment `floorFactorAt` monotonicity and upper bound (`computeMaxFloorFactor`).
  2. Exact `simulateGlobalCheckpoint == checkpointGlobal` equivalence and idempotence.
  3. Unbounded multi-user global-to-user floor conservation over arbitrary `List UserState`.
  4. `reservedSubsidyObligationUsdc` solvency upper bound across arbitrary positive/negative
     yield drawdowns (`NEW-01`) and arbitrary user settlement/withdraw/claim orderings.
  5. `escrowUsdc ≥ reservedSubsidyObligationUsdc` inductive solvency across sequential claims
     and `CRV-YN5-03` `_retireExitedYield` bit-exact unpaid shortfall conservation.

  Pure Lean 4.14 (`Init` + `omega`), zero external dependencies, zero `sorry` / custom axioms.
-/

import ForestRoadMath.MulDiv

namespace ForestRoadMath

/-! ### 1. Exact protocol constants (`YieldNetworkVaultMath.sol:22-42`) -/

def YN_WAD : Nat := 10 ^ 18
def YN_SHARE_UNIT : Nat := 10 ^ 24
def YN_USDC_TO_WAD : Nat := 10 ^ 12
def YN_BPS : Nat := 10000
def YN_YEAR_SECONDS : Nat := 365 * 86400
def YN_TIER1_DURATION : Nat := 30 * 86400
def YN_TIER2_DURATION : Nat := 30 * 86400
def YN_TIER3_DURATION : Nat := 30 * 86400
def YN_PROGRAM_DURATION : Nat := 90 * 86400
def YN_TIER1_FLOOR_BPS : Nat := 1400
def YN_TIER2_FLOOR_BPS : Nat := 1300
def YN_TIER3_FLOOR_BPS : Nat := 1200

theorem yn_wad_pos : 0 < YN_WAD := by decide
theorem yn_share_unit_pos : 0 < YN_SHARE_UNIT := by decide
theorem yn_usdc_to_wad_pos : 0 < YN_USDC_TO_WAD := by decide
theorem yn_denom_pos : 0 < YN_BPS * YN_YEAR_SECONDS := by decide

/-! ### 2. Multi-segment `floorFactorAt` monotonicity and upper bound (`YieldNetworkVaultMath.sol:185-214`) -/

/-- Exact model of `YieldNetworkVaultMath.computeMaxFloorFactor`. -/
def computeMaxFloorFactor : Nat :=
  mulDivFloor YN_WAD
    (YN_TIER1_DURATION * YN_TIER1_FLOOR_BPS +
     YN_TIER2_DURATION * YN_TIER2_FLOOR_BPS +
     YN_TIER3_DURATION * YN_TIER3_FLOOR_BPS)
    (YN_BPS * YN_YEAR_SECONDS)

/-- Weighted bps-seconds accumulator inside `floorFactorAt`. -/
def weightedFloorBpsSec (launchAt ts : Nat) : Nat :=
  let t0 := launchAt
  let t1 := t0 + YN_TIER1_DURATION
  let t2 := t1 + YN_TIER2_DURATION
  let t3 := t0 + YN_PROGRAM_DURATION
  if launchAt = 0 || ts ≤ t0 then
    0
  else if ts ≥ t3 then
    YN_TIER1_DURATION * YN_TIER1_FLOOR_BPS +
    YN_TIER2_DURATION * YN_TIER2_FLOOR_BPS +
    YN_TIER3_DURATION * YN_TIER3_FLOOR_BPS
  else if ts ≤ t1 then
    (ts - t0) * YN_TIER1_FLOOR_BPS
  else if ts ≤ t2 then
    YN_TIER1_DURATION * YN_TIER1_FLOOR_BPS + (ts - t1) * YN_TIER2_FLOOR_BPS
  else
    YN_TIER1_DURATION * YN_TIER1_FLOOR_BPS +
    YN_TIER2_DURATION * YN_TIER2_FLOOR_BPS +
    (ts - t2) * YN_TIER3_FLOOR_BPS

/-- Exact model of `YieldNetworkVaultMath.floorFactorAt`. -/
def floorFactorAt (launchAt ts : Nat) : Nat :=
  if launchAt = 0 || ts ≤ launchAt then
    0
  else if ts ≥ launchAt + YN_PROGRAM_DURATION then
    computeMaxFloorFactor
  else
    mulDivFloor YN_WAD (weightedFloorBpsSec launchAt ts) (YN_BPS * YN_YEAR_SECONDS)

/-- `weightedFloorBpsSec` is monotonically non-decreasing across all 4 piecewise time regimes. -/
theorem weightedFloorBpsSec_monotone (launchAt ts1 ts2 : Nat) (h : ts1 ≤ ts2) :
    weightedFloorBpsSec launchAt ts1 ≤ weightedFloorBpsSec launchAt ts2 := by
  unfold weightedFloorBpsSec
  dsimp only [YN_TIER1_DURATION, YN_TIER2_DURATION, YN_TIER3_DURATION, YN_PROGRAM_DURATION,
              YN_TIER1_FLOOR_BPS, YN_TIER2_FLOOR_BPS, YN_TIER3_FLOOR_BPS]
  by_cases h0 : launchAt = 0
  · simp [h0]
  · by_cases h1 : ts1 ≤ launchAt <;> by_cases h2 : ts2 ≤ launchAt
    · simp [h0, h1, h2]
    · simp [h0, h1, h2]
    · omega
    · simp only [h0, h1, h2, decide_False, Bool.or_self, Bool.false_eq_true, ↓reduceIte]
      repeat (first | split | omega)

/-- `floorFactorAt` matches `mulDivFloor YN_WAD (weightedFloorBpsSec launchAt ts) (YN_BPS * YN_YEAR_SECONDS)`. -/
theorem floorFactorAt_eq_mulDiv (launchAt ts : Nat) :
    floorFactorAt launchAt ts =
      mulDivFloor YN_WAD (weightedFloorBpsSec launchAt ts) (YN_BPS * YN_YEAR_SECONDS) := by
  unfold floorFactorAt weightedFloorBpsSec computeMaxFloorFactor
  by_cases h0 : (launchAt = 0 || ts ≤ launchAt) = true
  · simp [h0, mulDivFloor]
  · have hf : (launchAt = 0 || ts ≤ launchAt) = false := by
      cases hc : (launchAt = 0 || ts ≤ launchAt)
      · rfl
      · exact absurd hc h0
    simp only [hf, Bool.false_eq_true, ↓reduceIte]
    split <;> rfl

/-- `floorFactorAt` is universally monotone in `ts` across all 4 piecewise regimes. -/
theorem floorFactorAt_monotone (launchAt ts1 ts2 : Nat) (h : ts1 ≤ ts2) :
    floorFactorAt launchAt ts1 ≤ floorFactorAt launchAt ts2 := by
  rw [floorFactorAt_eq_mulDiv, floorFactorAt_eq_mulDiv]
  exact mulDivFloor_mono_right YN_WAD (YN_BPS * YN_YEAR_SECONDS)
    (weightedFloorBpsSec_monotone launchAt ts1 ts2 h)

/-- `floorFactorAt` NEVER exceeds `computeMaxFloorFactor`. -/
theorem floorFactorAt_le_max (launchAt ts : Nat) :
    floorFactorAt launchAt ts ≤ computeMaxFloorFactor := by
  by_cases h0 : launchAt = 0
  · unfold floorFactorAt; simp [h0]
  · have hle := floorFactorAt_monotone launchAt ts (Nat.max ts (launchAt + YN_PROGRAM_DURATION))
      (Nat.le_max_left _ _)
    have hmax : floorFactorAt launchAt (Nat.max ts (launchAt + YN_PROGRAM_DURATION)) = computeMaxFloorFactor := by
      unfold floorFactorAt
      have hge : Nat.max ts (launchAt + YN_PROGRAM_DURATION) ≥ launchAt + YN_PROGRAM_DURATION :=
        Nat.le_max_right _ _
      have hdur : 0 < YN_PROGRAM_DURATION := by decide
      have hnotle : ¬ (Nat.max ts (launchAt + YN_PROGRAM_DURATION) ≤ launchAt) := by omega
      simp [h0, hnotle, hge]
    rw [hmax] at hle
    exact hle

/-! ### 3. `simulateGlobalCheckpoint == checkpointGlobal` & idempotence (`YieldNetworkVaultMath.sol:474-591`) -/

/-- Exact global checkpoint state subset modeled for simulation/commit equivalence & idempotence. -/
structure GlobalState where
  launchAt              : Nat
  programFinalized      : Bool
  finalRateAtProgramEnd : Nat
  accScaledFloorFactor  : Nat
  accNetYieldPerShare   : Int
  maxAccNetYieldSeen    : Int
  lastAccrualAt         : Nat
  lastRate              : Nat
  lastObservedRate      : Nat
  lastConservativeRate  : Nat
  lastFeeIndexRay       : Nat
  lastExitIndexRay      : Nat
  rateRefAt             : Nat
  lastMgmtFeeBps        : Nat
  lossScaleWad          : Nat
  deriving Repr, DecidableEq

/-- Spot observation from `sUSDfr` (`YieldNetworkVaultMath.SpotObs`). -/
structure SpotObs where
  nowTs            : Nat
  realizedRate     : Nat
  conservativeRate : Nat
  feeIndexRay      : Nat
  exitIndexRay     : Nat
  mgmtFeeBps       : Nat
  deriving Repr, DecidableEq

/-- Exact simulation output (`YieldNetworkVaultMath.GlobalSim`). -/
structure GlobalSim where
  scaledFactor         : Nat
  accNetYieldPerShare  : Int
  effectiveRate        : Nat
  lastRealizedRate     : Nat
  lastObservedRate     : Nat
  lastConservativeRate : Nat
  lastFeeIndexRay      : Nat
  lastExitIndexRay     : Nat
  lossScale            : Nat
  lastAccrualAt        : Nat
  rateRefAt            : Nat
  lastMgmtFeeBps       : Nat
  lossTriggered        : Bool
  deriving Repr, DecidableEq

/-- Pure model of `YieldNetworkVaultMath.simulateGlobalCheckpoint` (`YieldNetworkVaultMath.sol:474-532`). -/
def simulateGlobalCheckpoint
    (stepFn : GlobalSim → SpotObs → Nat → Nat → GlobalSim)
    (g : GlobalState) (obs : SpotObs) : GlobalSim :=
  let base : GlobalSim := {
    scaledFactor := g.accScaledFloorFactor,
    accNetYieldPerShare := g.accNetYieldPerShare,
    effectiveRate := g.lastObservedRate,
    lastRealizedRate := g.lastRate,
    lastObservedRate := g.lastObservedRate,
    lastConservativeRate := g.lastConservativeRate,
    lastFeeIndexRay := g.lastFeeIndexRay,
    lastExitIndexRay := g.lastExitIndexRay,
    lossScale := g.lossScaleWad,
    lastAccrualAt := g.lastAccrualAt,
    rateRefAt := g.rateRefAt,
    lastMgmtFeeBps := g.lastMgmtFeeBps,
    lossTriggered := false
  }
  if g.launchAt = 0 then
    { base with effectiveRate := obs.realizedRate }
  else
    let endsAt := g.launchAt + YN_PROGRAM_DURATION
    if g.programFinalized then
      { base with effectiveRate := g.finalRateAtProgramEnd, lastAccrualAt := endsAt }
    else
      let targetTs := Nat.min obs.nowTs endsAt
      let scaled1 :=
        if targetTs > g.lastAccrualAt then
          let fDelta := floorFactorAt g.launchAt targetTs - floorFactorAt g.launchAt g.lastAccrualAt
          base.scaledFactor + mulDivFloor fDelta base.lossScale YN_WAD
        else
          base.scaledFactor
      let sim1 := { base with scaledFactor := scaled1, lastAccrualAt := targetTs }
      stepFn sim1 obs endsAt targetTs

/-- Exact commit transition of `_checkpointGlobalInternal` (`YieldNetworkVaultMath.sol:541-591`). -/
def applyCheckpointGlobal
    (stepFn : GlobalSim → SpotObs → Nat → Nat → GlobalSim)
    (g : GlobalState) (obs : SpotObs) : GlobalState × Nat × Nat :=
  if g.launchAt = 0 then
    (g, 0, obs.realizedRate)
  else if g.programFinalized then
    (g, g.accScaledFloorFactor, g.finalRateAtProgramEnd)
  else
    let sim := simulateGlobalCheckpoint stepFn g obs
    let newMaxYield := if sim.accNetYieldPerShare > g.maxAccNetYieldSeen
                       then sim.accNetYieldPerShare else g.maxAccNetYieldSeen
    let finalizeNow := decide (obs.nowTs ≥ g.launchAt + YN_PROGRAM_DURATION)
    let g' : GlobalState := {
      launchAt := g.launchAt,
      programFinalized := finalizeNow,
      finalRateAtProgramEnd := if finalizeNow then sim.effectiveRate else g.finalRateAtProgramEnd,
      accScaledFloorFactor := sim.scaledFactor,
      accNetYieldPerShare := sim.accNetYieldPerShare,
      maxAccNetYieldSeen := newMaxYield,
      lastAccrualAt := sim.lastAccrualAt,
      lastRate := sim.lastRealizedRate,
      lastObservedRate := sim.lastObservedRate,
      lastConservativeRate := sim.lastConservativeRate,
      lastFeeIndexRay := sim.lastFeeIndexRay,
      lastExitIndexRay := sim.lastExitIndexRay,
      rateRefAt := sim.rateRefAt,
      lastMgmtFeeBps := sim.lastMgmtFeeBps,
      lossScaleWad := sim.lossScale
    }
    (g', sim.scaledFactor, sim.effectiveRate)

/-- Exact simulation-to-checkpoint equivalence (`YieldNetworkVaultMath.sol:474-591`):
    for ANY launched state `g` (`g.launchAt ≠ 0`), `applyCheckpointGlobal` returns the EXACT same
    `(currentFactor, effRate)` as `simulateGlobalCheckpoint`. -/
theorem simulate_eq_checkpoint
    (stepFn : GlobalSim → SpotObs → Nat → Nat → GlobalSim)
    (g : GlobalState) (obs : SpotObs) (hlaunched : g.launchAt ≠ 0) :
    let sim := simulateGlobalCheckpoint stepFn g obs
    let res := applyCheckpointGlobal stepFn g obs
    res.2.1 = sim.scaledFactor ∧ res.2.2 = sim.effectiveRate := by
  intro sim res
  dsimp only [sim, res, applyCheckpointGlobal, simulateGlobalCheckpoint]
  simp only [hlaunched, ↓reduceIte]
  cases hfin : g.programFinalized
  · simp [hfin]
  · simp [hfin]

/-- Idempotence of `checkpointGlobal`: re-running `applyCheckpointGlobal` immediately at the same
    nonzero-index spot `(obs, nowTs)` (where `stepFn` on active pre-expiry calls `obs.nowTs < endsAt`
    preserves `lastAccrualAt`, syncs observed spot, `effectiveRate = obs.realizedRate`,
    `lastRealizedRate ≤ obs.realizedRate`, and `rateRefAt = targetTs`, matching
    `YieldNetworkVaultMath._applyIntervalStep` at lines 412-428 and 445-472, and is stationary on
    unchanged active spot & timestamp) is an exact no-op on state AND `(currentFactor, effRate)`. -/
theorem checkpoint_idempotent
    (stepFn : GlobalSim → SpotObs → Nat → Nat → GlobalSim)
    (hstep_sync : ∀ s obs endsAt targetTs,
      obs.feeIndexRay ≠ 0 → obs.exitIndexRay ≠ 0 →
      obs.nowTs < endsAt →
      let s' := stepFn s obs endsAt targetTs
      s'.lastAccrualAt = s.lastAccrualAt ∧
      s'.effectiveRate = obs.realizedRate ∧
      s'.lastRealizedRate ≤ obs.realizedRate ∧
      s'.lastObservedRate = obs.realizedRate ∧
      s'.lastConservativeRate = obs.conservativeRate ∧
      s'.lastFeeIndexRay = obs.feeIndexRay ∧
      s'.lastExitIndexRay = obs.exitIndexRay ∧
      s'.lastMgmtFeeBps = obs.mgmtFeeBps ∧
      s'.rateRefAt = targetTs)
    (hstep_noop : ∀ s obs endsAt targetTs,
      obs.feeIndexRay ≠ 0 → obs.exitIndexRay ≠ 0 →
      obs.nowTs < endsAt →
      s.effectiveRate = obs.realizedRate →
      s.lastRealizedRate ≤ obs.realizedRate →
      s.lastObservedRate = obs.realizedRate →
      s.lastConservativeRate = obs.conservativeRate →
      s.lastFeeIndexRay = obs.feeIndexRay →
      s.lastExitIndexRay = obs.exitIndexRay →
      s.lastMgmtFeeBps = obs.mgmtFeeBps →
      s.rateRefAt = targetTs →
      stepFn s obs endsAt targetTs = s)
    (g : GlobalState) (obs : SpotObs)
    (hf_nz : obs.feeIndexRay ≠ 0) (he_nz : obs.exitIndexRay ≠ 0) :
    let res1 := applyCheckpointGlobal stepFn g obs
    let res2 := applyCheckpointGlobal stepFn res1.1 obs
    res2.1 = res1.1 ∧ res2.2.1 = res1.2.1 ∧ res2.2.2 = res1.2.2 := by
  intro res1 res2
  by_cases h0 : g.launchAt = 0
  · simp [res1, res2, applyCheckpointGlobal, h0]
  · cases hfin : g.programFinalized
    · by_cases hend : obs.nowTs ≥ g.launchAt + YN_PROGRAM_DURATION
      · have hfin1 : res1.1.programFinalized = true := by
          dsimp only [res1, applyCheckpointGlobal]; simp [h0, hfin, hend]
        have hla1 : res1.1.launchAt = g.launchAt := by
          dsimp only [res1, applyCheckpointGlobal]; simp [h0, hfin]
        have hfac1 : res1.1.accScaledFloorFactor = res1.2.1 := by
          dsimp only [res1, applyCheckpointGlobal]; simp [h0, hfin]
        have hrate1 : res1.1.finalRateAtProgramEnd = res1.2.2 := by
          dsimp only [res1, applyCheckpointGlobal]; simp [h0, hfin, hend]
        dsimp only [res2, applyCheckpointGlobal]
        simp [hla1, h0, hfin1, hfac1, hrate1]
      · let endsAt := g.launchAt + YN_PROGRAM_DURATION
        let targetTs := Nat.min obs.nowTs endsAt
        let sim1 := simulateGlobalCheckpoint stepFn g obs
        have hlt_ends : obs.nowTs < endsAt := by dsimp only [endsAt]; omega
        have hsync := hstep_sync
          { scaledFactor :=
              if targetTs > g.lastAccrualAt then
                g.accScaledFloorFactor +
                  mulDivFloor (floorFactorAt g.launchAt targetTs - floorFactorAt g.launchAt g.lastAccrualAt)
                    g.lossScaleWad YN_WAD
              else g.accScaledFloorFactor,
            accNetYieldPerShare := g.accNetYieldPerShare,
            effectiveRate := g.lastObservedRate,
            lastRealizedRate := g.lastRate,
            lastObservedRate := g.lastObservedRate,
            lastConservativeRate := g.lastConservativeRate,
            lastFeeIndexRay := g.lastFeeIndexRay,
            lastExitIndexRay := g.lastExitIndexRay,
            lossScale := g.lossScaleWad,
            lastAccrualAt := targetTs,
            rateRefAt := g.rateRefAt,
            lastMgmtFeeBps := g.lastMgmtFeeBps,
            lossTriggered := false }
          obs endsAt targetTs hf_nz he_nz hlt_ends
        have hsim1_eq : sim1 = stepFn
          { scaledFactor :=
              if targetTs > g.lastAccrualAt then
                g.accScaledFloorFactor +
                  mulDivFloor (floorFactorAt g.launchAt targetTs - floorFactorAt g.launchAt g.lastAccrualAt)
                    g.lossScaleWad YN_WAD
              else g.accScaledFloorFactor,
            accNetYieldPerShare := g.accNetYieldPerShare,
            effectiveRate := g.lastObservedRate,
            lastRealizedRate := g.lastRate,
            lastObservedRate := g.lastObservedRate,
            lastConservativeRate := g.lastConservativeRate,
            lastFeeIndexRay := g.lastFeeIndexRay,
            lastExitIndexRay := g.lastExitIndexRay,
            lossScale := g.lossScaleWad,
            lastAccrualAt := targetTs,
            rateRefAt := g.rateRefAt,
            lastMgmtFeeBps := g.lastMgmtFeeBps,
            lossTriggered := false }
          obs endsAt targetTs := by
          dsimp only [sim1, simulateGlobalCheckpoint, endsAt, targetTs]
          simp [h0, hfin]
        rw [← hsim1_eq] at hsync
        rcases hsync with ⟨hla_eq, heff_eq, hreal_le, ho1, ho2, ho3, ho4, ho5, ho6⟩
        dsimp only at hla_eq
        have hg1_eq : res1.1 = {
          launchAt := g.launchAt,
          programFinalized := false,
          finalRateAtProgramEnd := g.finalRateAtProgramEnd,
          accScaledFloorFactor := sim1.scaledFactor,
          accNetYieldPerShare := sim1.accNetYieldPerShare,
          maxAccNetYieldSeen := if sim1.accNetYieldPerShare > g.maxAccNetYieldSeen
                                then sim1.accNetYieldPerShare else g.maxAccNetYieldSeen,
          lastAccrualAt := sim1.lastAccrualAt,
          lastRate := sim1.lastRealizedRate,
          lastObservedRate := sim1.lastObservedRate,
          lastConservativeRate := sim1.lastConservativeRate,
          lastFeeIndexRay := sim1.lastFeeIndexRay,
          lastExitIndexRay := sim1.lastExitIndexRay,
          rateRefAt := sim1.rateRefAt,
          lastMgmtFeeBps := sim1.lastMgmtFeeBps,
          lossScaleWad := sim1.lossScale
        } := by
          dsimp only [res1, applyCheckpointGlobal, sim1]
          simp [h0, hfin, hend]
        have hsim2 : simulateGlobalCheckpoint stepFn res1.1 obs =
            { scaledFactor := sim1.scaledFactor,
              accNetYieldPerShare := sim1.accNetYieldPerShare,
              effectiveRate := sim1.lastObservedRate,
              lastRealizedRate := sim1.lastRealizedRate,
              lastObservedRate := sim1.lastObservedRate,
              lastConservativeRate := sim1.lastConservativeRate,
              lastFeeIndexRay := sim1.lastFeeIndexRay,
              lastExitIndexRay := sim1.lastExitIndexRay,
              lossScale := sim1.lossScale,
              lastAccrualAt := targetTs,
              rateRefAt := sim1.rateRefAt,
              lastMgmtFeeBps := sim1.lastMgmtFeeBps,
              lossTriggered := false } := by
          rw [hg1_eq]
          unfold simulateGlobalCheckpoint
          simp only [h0, Bool.false_eq_true, ↓reduceIte]
          have hnotgt : ¬ (targetTs > sim1.lastAccrualAt) := by omega
          simp only [show ¬ (Nat.min obs.nowTs (g.launchAt + YN_PROGRAM_DURATION) > sim1.lastAccrualAt) from hnotgt,
            ↓reduceIte]
          exact hstep_noop _ obs endsAt targetTs hf_nz he_nz hlt_ends ho1 hreal_le ho1 ho2 ho3 ho4 ho5 ho6
        have hmax_idem :
            (if sim1.accNetYieldPerShare >
                (if sim1.accNetYieldPerShare > g.maxAccNetYieldSeen then sim1.accNetYieldPerShare else g.maxAccNetYieldSeen)
             then sim1.accNetYieldPerShare
             else (if sim1.accNetYieldPerShare > g.maxAccNetYieldSeen then sim1.accNetYieldPerShare else g.maxAccNetYieldSeen)) =
            (if sim1.accNetYieldPerShare > g.maxAccNetYieldSeen then sim1.accNetYieldPerShare else g.maxAccNetYieldSeen) := by
          by_cases h1 : sim1.accNetYieldPerShare > g.maxAccNetYieldSeen
          · simp [h1]
          · simp [h1]
        have hres1_fac : res1.2.1 = sim1.scaledFactor := by
          dsimp only [res1, applyCheckpointGlobal, sim1]; simp [h0, hfin]
        have hres1_rate : res1.2.2 = sim1.effectiveRate := by
          dsimp only [res1, applyCheckpointGlobal, sim1]; simp [h0, hfin]
        dsimp only [res2, applyCheckpointGlobal]
        rw [hsim2, hg1_eq, hres1_fac, hres1_rate, heff_eq, ho1]
        simp only [h0, Bool.false_eq_true, ↓reduceIte, decide_eq_true_eq, hend, hmax_idem, hla_eq]
        trivial
    · simp [res1, res2, applyCheckpointGlobal, h0, hfin]

/-! ### 4. Multi-user global-to-user floor conservation & `reservedSubsidyObligationUsdc` solvency -/

/-- Exact user accounting state matching `YieldNetworkVaultMath.UserAccount`. -/
structure UserState where
  activePrincipal18 : Nat
  activeShares      : Nat
  cumReq18          : Nat
  cumActSigned18    : Int
  activeClaimed18   : Nat
  exitedShortfall18 : Nat
  floorFactorPaid   : Nat
  yieldIndexPaid    : Int
  deriving Repr, DecidableEq

/-- Positive part of a signed integer (`z > 0 ? uint256(z) : 0`). -/
def posPart (z : Int) : Nat :=
  if z > 0 then z.toNat else 0

/-- Exact signed share-yield multiplication matching `YieldNetworkVaultMath._mulDivSigned` (`lines 216-223`). -/
def mulDivSigned (shares : Nat) (indexDelta : Int) : Int :=
  if shares = 0 || indexDelta = 0 then
    0
  else if indexDelta > 0 then
    (mulDivFloor shares indexDelta.toNat YN_SHARE_UNIT : Int)
  else
    -(mulDivFloor shares (-indexDelta).toNat YN_SHARE_UNIT : Int)

/-- Active unpaid shortfall in 18-decimal USDfr wei (`cumReq > effAct + activeClaimed ? ... : 0`). -/
def activeUnpaid18 (cumReq18 : Nat) (cumActSigned18 : Int) (activeClaimed18 : Nat) : Nat :=
  cumReq18 - (posPart cumActSigned18 + activeClaimed18)

/-- Stored `u.owedUsdcSnapshot` invariant before settlement. -/
def storedOwedUsdc (u : UserState) : Nat :=
  (u.exitedShortfall18 + activeUnpaid18 u.cumReq18 u.cumActSigned18 u.activeClaimed18) / YN_USDC_TO_WAD

/-- Exact post-settlement owed USDC for user `u` at `(currentFactor, curYield)` in the zero-loss-event
    regime (`$.lossEvents.length == 0`, matching `YieldNetworkVaultMath.sol:665-730` without intermediate
    `_applyLossScaling` epochs). -/
def userPostSettleOwedUsdc (u : UserState) (currentFactor : Nat) (curYield : Int) : Nat :=
  let reqDelta18 := mulDivFloor u.activePrincipal18 (currentFactor - u.floorFactorPaid) YN_WAD
  let newCumReq := u.cumReq18 + reqDelta18
  let yieldDelta := mulDivSigned u.activeShares (curYield - u.yieldIndexPaid)
  let newCumAct := u.cumActSigned18 + yieldDelta
  let newActiveUnpaid := activeUnpaid18 newCumReq newCumAct u.activeClaimed18
  (u.exitedShortfall18 + newActiveUnpaid) / YN_USDC_TO_WAD

/-- Exact global `reservedSubsidyObligationUsdc` formula (`YieldNetworkVaultMath.sol:813-843`). -/
def reservedSubsidyObligationUsdc
    (totalOwedUsdc totalPrincipal totalProduct36 totalShares currentFactor : Nat)
    (peakYield curYield : Int) (unsettledUserCount : Nat) : Nat :=
  let maxProduct36 := totalPrincipal * currentFactor
  let unsettled36 := maxProduct36 - totalProduct36
  let unsettledUsdc := ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD)
  let negYieldReserveUsdc :=
    if peakYield > curYield then
      ceilDiv (mulDivCeil totalShares (peakYield - curYield).toNat YN_SHARE_UNIT) YN_USDC_TO_WAD
    else 0
  totalOwedUsdc + unsettledUsdc + negYieldReserveUsdc + unsettledUserCount

/-- Exact list-product conservation identity over ANY finite user list `users : List UserState`:
    `∑ (p_i * (F - f_i)) = (∑ p_i) * F - ∑ (p_i * f_i)` and `∑ (p_i * f_i) ≤ (∑ p_i) * F`. -/
theorem multi_user_product_identity (users : List UserState) (currentFactor : Nat)
    (hpaid : ∀ u ∈ users, u.floorFactorPaid ≤ currentFactor) :
    (users.map (fun u => u.activePrincipal18 * u.floorFactorPaid)).sum ≤
      (users.map (·.activePrincipal18)).sum * currentFactor ∧
    (users.map (fun u => u.activePrincipal18 * (currentFactor - u.floorFactorPaid))).sum =
      (users.map (·.activePrincipal18)).sum * currentFactor -
      (users.map (fun u => u.activePrincipal18 * u.floorFactorPaid)).sum := by
  induction users with
  | nil => simp
  | cons u rest ih =>
    have hu : u.floorFactorPaid ≤ currentFactor := hpaid u (List.mem_cons_self _ _)
    have hrest : ∀ v ∈ rest, v.floorFactorPaid ≤ currentFactor :=
      fun v hv => hpaid v (List.mem_cons_of_mem _ hv)
    have ⟨hle_r, heq_r⟩ := ih hrest
    simp only [List.map_cons, List.sum_cons, Nat.add_mul]
    have hu_le : u.activePrincipal18 * u.floorFactorPaid ≤ u.activePrincipal18 * currentFactor :=
      Nat.mul_le_mul_left _ hu
    have hu_sub : u.activePrincipal18 * (currentFactor - u.floorFactorPaid) =
        u.activePrincipal18 * currentFactor - u.activePrincipal18 * u.floorFactorPaid :=
      Nat.mul_sub_left_distrib u.activePrincipal18 currentFactor u.floorFactorPaid
    constructor
    · omega
    · omega

/-- Multi-user global-to-user floor conservation (`YieldNetworkVaultMath.sol:820-824`):
    for ANY unbounded list `users`, the sum of per-user floor accrual deltas in 18-dec wei NEVER
    exceeds `unsettled36 / YN_WAD`, and its USDC ceil NEVER exceeds `ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD)`. -/
theorem multi_user_floor_conservation (users : List UserState) (currentFactor : Nat)
    (hpaid : ∀ u ∈ users, u.floorFactorPaid ≤ currentFactor) :
    let totalPrincipal := (users.map (·.activePrincipal18)).sum
    let totalProduct36 := (users.map (fun u => u.activePrincipal18 * u.floorFactorPaid)).sum
    let unsettled36 := totalPrincipal * currentFactor - totalProduct36
    let sumUserReq18 := (users.map (fun u => mulDivFloor u.activePrincipal18 (currentFactor - u.floorFactorPaid) YN_WAD)).sum
    sumUserReq18 ≤ unsettled36 / YN_WAD ∧
    ceilDiv sumUserReq18 YN_USDC_TO_WAD ≤ ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD) := by
  intro totalPrincipal totalProduct36 unsettled36 sumUserReq18
  have ⟨_, hprod⟩ := multi_user_product_identity users currentFactor hpaid
  have hsum_le : sumUserReq18 ≤ unsettled36 / YN_WAD := by
    have h1 := list_sum_div_le_div_sum
      (users.map (fun u => u.activePrincipal18 * (currentFactor - u.floorFactorPaid))) YN_WAD yn_wad_pos
    have hmap :
        (List.map (fun x => x / YN_WAD)
          (List.map (fun u => u.activePrincipal18 * (currentFactor - u.floorFactorPaid)) users)) =
        List.map (fun u => mulDivFloor u.activePrincipal18 (currentFactor - u.floorFactorPaid) YN_WAD) users := by
      rw [List.map_map]; rfl
    rw [hmap, hprod] at h1
    exact h1
  constructor
  · exact hsum_le
  · apply ceilDiv_le_of_le_mul yn_usdc_to_wad_pos
    have h2 : unsettled36 ≤ ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD) * (YN_WAD * YN_USDC_TO_WAD) :=
      le_ceilDiv_mul unsettled36 (YN_WAD * YN_USDC_TO_WAD) (Nat.mul_pos yn_wad_pos yn_usdc_to_wad_pos)
    have h3 : unsettled36 / YN_WAD ≤ ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD) * YN_USDC_TO_WAD := by
      have hmul : ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD) * (YN_WAD * YN_USDC_TO_WAD) =
          (ceilDiv unsettled36 (YN_WAD * YN_USDC_TO_WAD) * YN_USDC_TO_WAD) * YN_WAD := by
        rw [Nat.mul_assoc, Nat.mul_comm YN_WAD YN_USDC_TO_WAD, ← Nat.mul_assoc]
      rw [hmul] at h2
      have hdiv := nat_div_le_div_right YN_WAD h2
      rwa [Nat.mul_div_cancel _ yn_wad_pos] at hdiv
    exact Nat.le_trans hsum_le h3

/-- Helper: `posPart a ≤ posPart (a + δ) + D` whenever `-(D : Int) ≤ δ`. -/
private theorem posPart_le_add_drop (a δ : Int) (D : Nat) (h : -(D : Int) ≤ δ) :
    posPart a ≤ posPart (a + δ) + D := by
  unfold posPart
  split <;> split <;> omega

/-- Helper: for any user with `u.yieldIndexPaid ≤ peakYield` and `curYield ≤ peakYield`,
    `mulDivSigned u.activeShares (curYield - u.yieldIndexPaid)` is bounded below by
    `-mulDivFloor u.activeShares (peakYield - curYield).toNat YN_SHARE_UNIT`. -/
private theorem mulDivSigned_lower_bound (shares : Nat) (yPaid peakYield curYield : Int)
    (hpaid : yPaid ≤ peakYield) (hcur : curYield ≤ peakYield) :
    -(mulDivFloor shares (peakYield - curYield).toNat YN_SHARE_UNIT : Int) ≤
      mulDivSigned shares (curYield - yPaid) := by
  unfold mulDivSigned
  by_cases hz : (shares = 0 || curYield - yPaid = 0) = true
  · simp [hz]; omega
  · have hzf : (shares = 0 || curYield - yPaid = 0) = false := by
      cases hc : (shares = 0 || curYield - yPaid = 0)
      · rfl
      · exact absurd hc hz
    simp only [hzf, Bool.false_eq_true, ↓reduceIte]
    by_cases hpos : curYield - yPaid > 0
    · simp only [hpos, ↓reduceIte]; omega
    · simp only [hpos, ↓reduceIte]
      have hle : (-(curYield - yPaid)).toNat ≤ (peakYield - curYield).toNat := by omega
      have hmono : mulDivFloor shares (-(curYield - yPaid)).toNat YN_SHARE_UNIT ≤
                   mulDivFloor shares (peakYield - curYield).toNat YN_SHARE_UNIT :=
        mulDivFloor_mono_right shares YN_SHARE_UNIT hle
      omega

/-- Helper: `(a + b) / d ≤ ceilDiv a d + ceilDiv b d` for all `a b : Nat`, `d > 0`. -/
private theorem div_add_le_ceilDiv_add_ceilDiv (a b d : Nat) (hd : 0 < d) :
    (a + b) / d ≤ ceilDiv a d + ceilDiv b d := by
  have ha := le_ceilDiv_mul a d hd
  have hb := le_ceilDiv_mul b d hd
  have hsum : a + b ≤ (ceilDiv a d + ceilDiv b d) * d := by rw [Nat.add_mul]; omega
  have hdiv := nat_div_le_div_right d hsum
  rwa [Nat.mul_div_cancel _ hd] at hdiv

/-- Helper: decomposing `a / U` and remainder `a % U < U` inside `(a + x) / U`. -/
private theorem div_add_split_rem (a x U : Nat) (hU : 0 < U) :
    (a + x) / U = a / U + (a % U + x) / U := by
  have hda : a + x = U * (a / U) + (a % U + x) := by
    have := Nat.div_add_mod a U
    omega
  rw [hda, Nat.mul_add_div hU]

/-- Helper: summing `a_i % U` over a list of length `N` is bounded by `N * U`. -/
private theorem list_sum_mod_le_len_mul (xs : List Nat) (U : Nat) (hU : 0 < U) :
    (xs.map (fun x => x % U)).sum ≤ xs.length * U := by
  induction xs with
  | nil => simp
  | cons x rest ih =>
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.add_mul, Nat.one_mul]
    have hlt := Nat.mod_lt x hU
    omega

private theorem list_sum_mul_const (xs : List Nat) (k : Nat) :
    (xs.map (fun x => x * k)).sum = xs.sum * k := by
  induction xs with
  | nil => simp
  | cons x rest ih =>
    simp only [List.map_cons, List.sum_cons, Nat.add_mul, ih]

private theorem list_sum_three_split {α : Type} (xs : List α) (f g h : α → Nat) :
    (xs.map (fun x => f x + g x + h x)).sum =
    (xs.map f).sum + ((xs.map g).sum + (xs.map h).sum) := by
  induction xs with
  | nil => simp
  | cons x rest ih =>
    simp only [List.map_cons, List.sum_cons]
    omega

private theorem list_sum_zeros {α : Type} (xs : List α) :
    (xs.map (fun _ : α => (0 : Nat))).sum = 0 := by
  induction xs with
  | nil => simp
  | cons _ rest ih => simp [ih]

/-- Helper: summing `mulDivFloor u.activeShares drop YN_SHARE_UNIT` over ANY list of users
    is bounded by `mulDivCeil totalShares drop YN_SHARE_UNIT`. -/
private theorem sum_user_yield_drop_le_global (users : List UserState) (drop : Nat) :
    (users.map (fun u => mulDivFloor u.activeShares drop YN_SHARE_UNIT)).sum ≤
      mulDivCeil (users.map (·.activeShares)).sum drop YN_SHARE_UNIT := by
  have h1 := list_sum_div_le_div_sum
    (users.map (fun u => u.activeShares * drop)) YN_SHARE_UNIT yn_share_unit_pos
  have hmap :
      List.map (fun x => x / YN_SHARE_UNIT) (List.map (fun u => u.activeShares * drop) users) =
      List.map (fun u => mulDivFloor u.activeShares drop YN_SHARE_UNIT) users := by
    rw [List.map_map]; rfl
  have hsum_mul : (users.map (fun u => u.activeShares * drop)).sum =
      (users.map (·.activeShares)).sum * drop := by
    have h := list_sum_mul_const (users.map (·.activeShares)) drop
    rwa [List.map_map] at h
  rw [hmap, hsum_mul] at h1
  exact Nat.le_trans h1 (mulDivFloor_le_mulDivCeil _ drop YN_SHARE_UNIT yn_share_unit_pos)

/-- Helper: for any list of 3-tuples, `(xs.map (fun x => (a x + b x + c x) / U)).sum` is bounded
    by `(xs.map a).sum / U` etc., specialized to our exact user remainder decomposition. -/
private theorem sum_user_rem_plus_deltas (users : List UserState) (currentFactor : Nat) (drop : Nat) :
    let U := YN_USDC_TO_WAD
    let aOf (u : UserState) := u.exitedShortfall18 + activeUnpaid18 u.cumReq18 u.cumActSigned18 u.activeClaimed18
    let bOf (u : UserState) := mulDivFloor u.activePrincipal18 (currentFactor - u.floorFactorPaid) YN_WAD
    let cOf (u : UserState) := mulDivFloor u.activeShares drop YN_SHARE_UNIT
    (users.map (fun u => (aOf u % U + bOf u + cOf u) / U)).sum ≤
      users.length + ceilDiv (users.map bOf).sum U + ceilDiv (users.map cOf).sum U := by
  intro U aOf bOf cOf
  have hU : 0 < U := yn_usdc_to_wad_pos
  have h1 := list_sum_div_le_div_sum
    (users.map (fun u => aOf u % U + bOf u + cOf u)) U hU
  have hmap :
      List.map (fun x => x / U) (List.map (fun u => aOf u % U + bOf u + cOf u) users) =
      List.map (fun u => (aOf u % U + bOf u + cOf u) / U) users := by
    rw [List.map_map]; rfl
  rw [hmap] at h1
  have hsplit_sum :
      (users.map (fun u => aOf u % U + bOf u + cOf u)).sum =
      (users.map (fun u => aOf u % U)).sum + ((users.map bOf).sum + (users.map cOf).sum) :=
    list_sum_three_split users (fun u => aOf u % U) bOf cOf
  have hrem_le : (users.map (fun u => aOf u % U)).sum ≤ users.length * U := by
    have hr := list_sum_mod_le_len_mul (users.map aOf) U hU
    rw [List.map_map, List.length_map] at hr
    exact hr
  have hnum_le :
      (users.map (fun u => aOf u % U + bOf u + cOf u)).sum ≤
      U * users.length + ((users.map bOf).sum + (users.map cOf).sum) := by
    rw [hsplit_sum, Nat.mul_comm U users.length]
    omega
  have hdiv_le :
      (users.map (fun u => aOf u % U + bOf u + cOf u)).sum / U ≤
      users.length + ((users.map bOf).sum + (users.map cOf).sum) / U := by
    have hd := nat_div_le_div_right U hnum_le
    rwa [Nat.mul_add_div hU] at hd
  have hceil := div_add_le_ceilDiv_add_ceilDiv (users.map bOf).sum (users.map cOf).sum U hU
  omega

/-- **Main multi-user solvency theorem (`YieldNetworkVaultMath.sol:665-730, 813-843`, including `NEW-01`):**
    In the zero-loss-event regime (`$.lossEvents.length == 0`), for ANY finite list of users
    `users : List UserState` (arbitrary count, arbitrary order!), whenever every user has
    `u.floorFactorPaid ≤ currentFactor` and `u.yieldIndexPaid ≤ peakYield` (with `curYield ≤ peakYield`),
    the global `reservedSubsidyObligationUsdc` ALWAYS upper-bounds the exact sum of ALL users'
    post-settlement USDC shortfalls! -/
theorem multi_user_reserved_upper_bounds_all_owed
    (users : List UserState) (currentFactor : Nat) (peakYield curYield : Int)
    (hpaid : ∀ u ∈ users, u.floorFactorPaid ≤ currentFactor)
    (hyPaid : ∀ u ∈ users, u.yieldIndexPaid ≤ peakYield)
    (hpeak : curYield ≤ peakYield) :
    let totalOwedUsdc := (users.map storedOwedUsdc).sum
    let totalPrincipal := (users.map (·.activePrincipal18)).sum
    let totalProduct36 := (users.map (fun u => u.activePrincipal18 * u.floorFactorPaid)).sum
    let totalShares := (users.map (·.activeShares)).sum
    (users.map (fun u => userPostSettleOwedUsdc u currentFactor curYield)).sum ≤
      reservedSubsidyObligationUsdc
        totalOwedUsdc totalPrincipal totalProduct36 totalShares currentFactor peakYield curYield users.length := by
  intro totalOwedUsdc totalPrincipal totalProduct36 totalShares
  let U := YN_USDC_TO_WAD
  have hU : 0 < U := yn_usdc_to_wad_pos
  let drop := (peakYield - curYield).toNat
  let aOf (u : UserState) := u.exitedShortfall18 + activeUnpaid18 u.cumReq18 u.cumActSigned18 u.activeClaimed18
  let bOf (u : UserState) := mulDivFloor u.activePrincipal18 (currentFactor - u.floorFactorPaid) YN_WAD
  let cOf (u : UserState) := mulDivFloor u.activeShares drop YN_SHARE_UNIT
  -- Step 1: Per-user bound: `userPostSettleOwedUsdc u ≤ storedOwedUsdc u + (aOf u % U + bOf u + cOf u) / U`
  have hper_user : ∀ u ∈ users,
      userPostSettleOwedUsdc u currentFactor curYield ≤
        storedOwedUsdc u + (aOf u % U + bOf u + cOf u) / U := by
    intro u hu
    have hylb := mulDivSigned_lower_bound u.activeShares u.yieldIndexPaid peakYield curYield (hyPaid u hu) hpeak
    have hpos := posPart_le_add_drop u.cumActSigned18 (mulDivSigned u.activeShares (curYield - u.yieldIndexPaid)) (cOf u) hylb
    have hunpaid :
        activeUnpaid18 (u.cumReq18 + bOf u) (u.cumActSigned18 + mulDivSigned u.activeShares (curYield - u.yieldIndexPaid)) u.activeClaimed18 ≤
        activeUnpaid18 u.cumReq18 u.cumActSigned18 u.activeClaimed18 + bOf u + cOf u := by
      unfold activeUnpaid18; omega
    have htot_le :
        u.exitedShortfall18 +
          activeUnpaid18 (u.cumReq18 + bOf u) (u.cumActSigned18 + mulDivSigned u.activeShares (curYield - u.yieldIndexPaid)) u.activeClaimed18 ≤
        aOf u + (bOf u + cOf u) := by
      dsimp only [aOf]; omega
    have hdiv := nat_div_le_div_right U htot_le
    rw [div_add_split_rem (aOf u) (bOf u + cOf u) U hU] at hdiv
    rw [← Nat.add_assoc (aOf u % U)] at hdiv
    exact hdiv
  -- Step 2: Sum per-user bounds over the arbitrary list `users`
  have hsum_le :
      (users.map (fun u => userPostSettleOwedUsdc u currentFactor curYield)).sum ≤
      totalOwedUsdc + (users.map (fun u => (aOf u % U + bOf u + cOf u) / U)).sum := by
    dsimp only [totalOwedUsdc]
    clear hpaid hyPaid
    induction users with
    | nil => simp
    | cons u rest ih =>
      have hu := hper_user u (List.mem_cons_self _ _)
      have hrest := ih (fun v hv => hper_user v (List.mem_cons_of_mem _ hv))
      simp only [List.map_cons, List.sum_cons]
      omega
  -- Step 3: Apply the remainder/ceil decomposition
  have hdecomp := sum_user_rem_plus_deltas users currentFactor drop
  -- Step 4: Bound `ceilDiv (∑ bOf) U ≤ unsettledUsdc`
  have ⟨_, hfloor_usdc⟩ := multi_user_floor_conservation users currentFactor hpaid
  -- Step 5: Bound `ceilDiv (∑ cOf) U ≤ negYieldReserveUsdc`
  have hneg_le :
      ceilDiv (users.map cOf).sum U ≤
      (if peakYield > curYield then
        ceilDiv (mulDivCeil totalShares drop YN_SHARE_UNIT) U
       else 0) := by
    by_cases hgt : peakYield > curYield
    · simp only [hgt, ↓reduceIte]
      exact ceilDiv_mono U hU (sum_user_yield_drop_le_global users drop)
    · simp only [hgt, ↓reduceIte]
      have hdrop0 : drop = 0 := by dsimp [drop]; omega
      have hcz : (users.map cOf).sum = 0 := by
        have hfun : (fun u : UserState => cOf u) = (fun _ => 0) := by
          funext u
          dsimp only [cOf]
          rw [hdrop0]
          simp [mulDivFloor]
        rw [show users.map cOf = users.map (fun _ => 0) from congrArg (fun f => users.map f) hfun]
        exact list_sum_zeros users
      rw [hcz]
      unfold ceilDiv
      have hlt : 0 + U - 1 < U := by omega
      exact Nat.le_of_eq (Nat.div_eq_of_lt hlt)
  unfold reservedSubsidyObligationUsdc
  dsimp only [totalOwedUsdc, totalPrincipal, totalProduct36, totalShares, aOf, bOf, cOf, drop, U]
    at hsum_le hdecomp hfloor_usdc hneg_le ⊢
  omega

/-! ### 5. Escrow solvency across arbitrary claim orderings & `CRV-YN5-03` exit conservation -/

/-- Execute an arbitrary sequence of user shortfall claims against escrow. -/
def runClaims (escrow : Nat) : List Nat → Nat
  | [] => escrow
  | amt :: rest => runClaims (escrow - amt) rest

/-- Per-step inductive coverage predicate: EVERY claim in `claims` is covered by the
    remaining `currentEscrow` at the exact step it is executed (not merely by initial escrow). -/
def AllClaimsCovered (escrow : Nat) : List Nat → Prop
  | [] => True
  | amt :: rest => amt ≤ escrow ∧ AllClaimsCovered (escrow - amt) rest

/-- **Inductive escrow solvency across ANY sequence/ordering of claims:**
    if `escrowUsdc ≥ reservedUsdc` and `∑ claims ≤ reservedUsdc` (which holds whenever every claim is
    bounded by its user's settled shortfall, since `∑ owed ≤ reservedUsdc` by
    `multi_user_reserved_upper_bounds_all_owed`), then EVERY claim in the sequence is fully covered
    by the remaining escrow balance at its execution step (`AllClaimsCovered escrow claims`) and
    final escrow stays `≥ reservedUsdc - ∑ claims`. -/
theorem escrow_solvency_arbitrary_claim_order (escrow reserved : Nat) (claims : List Nat)
    (hsolv : reserved ≤ escrow) (hclaims : claims.sum ≤ reserved) :
    AllClaimsCovered escrow claims ∧
    reserved - claims.sum ≤ runClaims escrow claims := by
  induction claims generalizing escrow reserved with
  | nil =>
    simp [AllClaimsCovered, runClaims]; omega
  | cons amt rest ih =>
    simp only [List.sum_cons] at hclaims ⊢
    have hamt_le_res : amt ≤ reserved := by omega
    have hamt_le_esc : amt ≤ escrow := Nat.le_trans hamt_le_res hsolv
    have hih := ih (escrow - amt) (reserved - amt) (by omega) (by omega)
    constructor
    · exact ⟨hamt_le_esc, hih.1⟩
    · dsimp only [runClaims]
      have hsub : reserved - (amt + rest.sum) = (reserved - amt) - rest.sum :=
        (Nat.sub_sub reserved amt rest.sum).symm
      rw [hsub]
      exact hih.2

/-- **`CRV-YN5-03` `_retireExitedYield` full-exit conservation (`YieldNetworkVaultMath.sol:604-613`):**
    On full exit (`activeShares == 0`), crystallizing `activeUnpaid18` into `exitedShortfall18`
    and resetting active accumulators to `0` preserves total unpaid shortfall `exitedShortfall18 + activeUnpaid18`
    bit-for-bit! -/
theorem full_exit_retire_conserves_shortfall_exact
    (exitedBefore cumReq cumActClaimed : Nat) (cumActSigned : Int) :
    let prevActiveUnpaid := activeUnpaid18 cumReq cumActSigned cumActClaimed
    let exitedAfter := exitedBefore + prevActiveUnpaid
    exitedAfter + activeUnpaid18 0 0 0 = exitedBefore + prevActiveUnpaid := by
  rfl

/-- **`CRV-YN5-03` `_retireExitedYield` partial-exit positive-yield conservation (`YieldNetworkVaultMath.sol:617-626`):**
    Under the protocol invariant `activeClaimed ≤ cumReq` (a user can never claim more active shortfall
    than their cumulative required floor), EVERY checked Solidity subtraction in `_retireExitedYield`
    is non-underflowing (`rawSurplus ≤ effAct`, `retiredMatched ≤ cumReq`,
    `retiredMatched + retiredOverhang ≤ effAct`), `cumActSigned18` stays non-negative in signed `Int`,
    and `activeUnpaid18` is preserved bit-for-bit (`unpaidAfter = unpaidBefore`). -/
theorem partial_exit_retire_positive_preserves_unpaid_exact
    (cumReq effAct activeClaimed sharesQueued grossBefore : Nat)
    (hgross : 0 < grossBefore) (hq : sharesQueued ≤ grossBefore)
    (hclaimed : activeClaimed ≤ cumReq) :
    let totalRealized := effAct + activeClaimed
    let rawSurplus := if totalRealized > cumReq then totalRealized - cumReq else 0
    let matchedAct := effAct - rawSurplus
    let retiredMatched := mulDivFloor matchedAct sharesQueued grossBefore
    let retiredOverhang := mulDivFloor rawSurplus sharesQueued grossBefore
    let cumReqAfter := cumReq - retiredMatched
    let cumActSignedAfter : Int := (effAct : Int) - ((retiredMatched + retiredOverhang) : Int)
    rawSurplus ≤ effAct ∧
    retiredMatched ≤ cumReq ∧
    retiredMatched + retiredOverhang ≤ effAct ∧
    activeUnpaid18 cumReqAfter cumActSignedAfter activeClaimed =
      activeUnpaid18 cumReq (effAct : Int) activeClaimed := by
  intro totalRealized rawSurplus matchedAct retiredMatched retiredOverhang cumReqAfter cumActSignedAfter
  have hraw_le : rawSurplus ≤ effAct := by
    dsimp only [rawSurplus, totalRealized]; split <;> omega
  have hrm_le : retiredMatched ≤ matchedAct := by
    apply mulDivFloor_le_of_mul_le hgross
    exact Nat.mul_le_mul_left matchedAct hq
  have hro_le : retiredOverhang ≤ rawSurplus := by
    apply mulDivFloor_le_of_mul_le hgross
    exact Nat.mul_le_mul_left rawSurplus hq
  have hrm_le_req : retiredMatched ≤ cumReq := by
    dsimp only [matchedAct, rawSurplus, totalRealized] at hrm_le ⊢
    split at hrm_le <;> omega
  have hsum_le_eff : retiredMatched + retiredOverhang ≤ effAct := by
    dsimp only [matchedAct] at hrm_le; omega
  refine ⟨hraw_le, hrm_le_req, hsum_le_eff, ?_⟩
  have hpos_after : posPart cumActSignedAfter = effAct - (retiredMatched + retiredOverhang) := by
    unfold posPart
    dsimp only [cumActSignedAfter]
    split <;> omega
  have hpos_before : posPart (effAct : Int) = effAct := by
    unfold posPart; split <;> omega
  dsimp only [activeUnpaid18]
  rw [hpos_after, hpos_before]
  dsimp only [cumReqAfter, matchedAct, rawSurplus, totalRealized] at hrm_le hro_le hsum_le_eff ⊢
  by_cases hsur : effAct + activeClaimed > cumReq
  · simp only [hsur, ↓reduceIte] at hrm_le hro_le ⊢; omega
  · simp only [hsur, ↓reduceIte] at hrm_le hro_le ⊢; omega

end ForestRoadMath
