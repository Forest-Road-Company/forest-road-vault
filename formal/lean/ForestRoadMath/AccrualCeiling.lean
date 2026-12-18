/-
  ForestRoadMath.AccrualCeiling
  Algebraic proofs for:
  1. `AccrualCeiling.sol`: migration-cutoff rounding bound, exponentiation-by-squaring
     `powMulUp_sound` (unbounded `exp : Nat`), US 30/360 February 2-day excess compounding,
     and full unbounded-`n` `pik_ceiling_sound`.
  2. `CivilDate30360.sol`: exact NASD US 30/360 February +2 day excess theorem across ALL
     Gregorian calendar dates `(y1, m1, d1) <= (y2, m2, d2)` and bilinear `us30360Seconds`
     +2 days sub-day upper bound.
  3. `AccrualIndex.sol`: exact `closeSegment` recovery of `amount` for ALL `amount, duration > 0`.

  Pure Lean 4.14 (`Init` + `omega`), zero external dependencies, zero `sorry` / custom axioms.
-/

import ForestRoadMath.MulDiv

namespace ForestRoadMath

/-! ### 1. Exact Gregorian calendar & universal NASD US 30/360 February 2-day excess lemma -/

/-- Exact Gregorian leap year rule matching `CivilDate30360.isLeapYear`. -/
def isLeapYear (y : Nat) : Bool :=
  (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)

/-- Exact days in Gregorian month `m ∈ [1, 12]` matching `CivilDate30360.daysInMonth`. -/
def daysInMonth (y m : Nat) : Nat :=
  match m with
  | 2 => if isLeapYear y then 29 else 28
  | 4 | 6 | 9 | 11 => 30
  | 1 | 3 | 5 | 7 | 8 | 10 | 12 => 31
  | _ => 0

/-- Exact end-of-February predicate matching `CivilDate30360.isEndOfFeb`. -/
def isEndOfFeb (y m d : Nat) : Bool :=
  m == 2 && d == (if isLeapYear y then 29 else 28)

/-- Cumulative Gregorian days elapsed before day 1 of month `m ∈ [1, 12]`. -/
def monthOffset (leap : Bool) (m : Nat) : Nat :=
  match m with
  | 1  => 0
  | 2  => 31
  | 3  => if leap then 60 else 59
  | 4  => if leap then 91 else 90
  | 5  => if leap then 121 else 120
  | 6  => if leap then 152 else 151
  | 7  => if leap then 182 else 181
  | 8  => if leap then 213 else 212
  | 9  => if leap then 244 else 243
  | 10 => if leap then 274 else 273
  | 11 => if leap then 305 else 304
  | 12 => if leap then 335 else 334
  | _  => 0

/-- Cumulative Gregorian days before Jan 1 of year `y`. -/
def yearDaysBefore : Nat → Nat
  | 0 => 0
  | y + 1 => yearDaysBefore y + (if isLeapYear y then 366 else 365)

theorem yearDaysBefore_succ (y : Nat) :
    yearDaysBefore (y + 1) = yearDaysBefore y + (if isLeapYear y then 366 else 365) := rfl

/-- Exact Gregorian day number for valid `(y, m, d)`. -/
def gregorianDay (y m d : Nat) : Nat :=
  yearDaysBefore y + monthOffset (isLeapYear y) m + (d - 1)

/-- Valid Gregorian civil date predicate. -/
def ValidDate (y m d : Nat) : Prop :=
  1 ≤ m ∧ m ≤ 12 ∧ 1 ≤ d ∧ d ≤ daysInMonth y m

/-- Exact NASD US 30/360 (`30U/360`) nominal day count matching `CivilDate30360.sol:146-163`. -/
def us30360Days (y1 m1 d1 y2 m2 d2 : Nat) : Nat :=
  let eom1 := isEndOfFeb y1 m1 d1
  let eom2 := isEndOfFeb y2 m2 d2
  let d2a := if eom1 && eom2 then 30 else d2
  let d1a := if eom1 || d1 == 31 then 30 else d1
  let d2b := if d2a == 31 && d1a == 30 then 30 else d2a
  let startTotal := 360 * y1 + 30 * m1 + d1a
  let endTotal := 360 * y2 + 30 * m2 + d2b
  endTotal - startTotal

theorem yearDaysBefore_mono {y1 y2 : Nat} (h : y1 ≤ y2) :
    yearDaysBefore y1 ≤ yearDaysBefore y2 := by
  induction y2 with
  | zero =>
    have hy1 : y1 = 0 := by omega
    subst hy1; exact Nat.le_refl _
  | succ k ih =>
    by_cases hle : y1 ≤ k
    · have hk := ih hle
      rw [yearDaysBefore_succ]
      split <;> omega
    · have hy1 : y1 = k + 1 := by omega
      subst hy1; exact Nat.le_refl _

/-- Every calendar year has at least 365 actual days, so across `y1 ≤ y2` actual days
    always grow by at least `365 * (y2 - y1)`. -/
theorem yearDaysBefore_diff_ge (y1 y2 : Nat) (h : y1 ≤ y2) :
    365 * (y2 - y1) ≤ yearDaysBefore y2 - yearDaysBefore y1 := by
  induction y2 with
  | zero =>
    have hy1 : y1 = 0 := by omega
    subst hy1; simp
  | succ k ih =>
    by_cases hlt : y1 ≤ k
    · have hk := ih hlt
      have hmono := yearDaysBefore_mono hlt
      rw [yearDaysBefore_succ]
      split <;> omega
    · have hy1 : y1 = k + 1 := by omega
      subst hy1; simp

/-- Day-of-year bounds for any valid Gregorian date: strictly less than the year length. -/
theorem dayOfYear_lt_yearLen {y m d : Nat} (hv : ValidDate y m d) :
    monthOffset (isLeapYear y) m + (d - 1) < (if isLeapYear y then 366 else 365) := by
  rcases hv with ⟨hm1, hm12, hd1, hdim⟩
  unfold daysInMonth at hdim
  have hm : m = 1 ∨ m = 2 ∨ m = 3 ∨ m = 4 ∨ m = 5 ∨ m = 6 ∨
            m = 7 ∨ m = 8 ∨ m = 9 ∨ m = 10 ∨ m = 11 ∨ m = 12 := by omega
  cases h : isLeapYear y <;>
  · rw [h] at hdim
    rcases hm with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    · simp [monthOffset] at hdim ⊢; omega

/-- If `gregorianDay y1 m1 d1 ≤ gregorianDay y2 m2 d2`, then `y1 ≤ y2`. -/
theorem year_le_of_gregorianDay_le {y1 m1 d1 y2 m2 d2 : Nat}
    (_hv1 : ValidDate y1 m1 d1) (hv2 : ValidDate y2 m2 d2)
    (hle : gregorianDay y1 m1 d1 ≤ gregorianDay y2 m2 d2) :
    y1 ≤ y2 := by
  by_cases hy : y1 ≤ y2
  · exact hy
  · exfalso
    have hgt : y2 + 1 ≤ y1 := by omega
    have hd2 := dayOfYear_lt_yearLen hv2
    have hstep : yearDaysBefore (y2 + 1) ≤ yearDaysBefore y1 := yearDaysBefore_mono hgt
    rw [yearDaysBefore_succ] at hstep
    unfold gregorianDay at hle
    omega

private theorem same_year_month_excess_le_two (leap : Bool) (m1 m2 : Nat)
    (h1 : 1 ≤ m1) (h12 : m1 ≤ m2) (h2 : m2 ≤ 12) :
    30 * m2 + monthOffset leap m1 ≤ 30 * m1 + monthOffset leap m2 + 2 := by
  have hm1 : m1 = 1 ∨ m1 = 2 ∨ m1 = 3 ∨ m1 = 4 ∨ m1 = 5 ∨ m1 = 6 ∨
             m1 = 7 ∨ m1 = 8 ∨ m1 = 9 ∨ m1 = 10 ∨ m1 = 11 ∨ m1 = 12 := by omega
  have hm2 : m2 = 1 ∨ m2 = 2 ∨ m2 = 3 ∨ m2 = 4 ∨ m2 = 5 ∨ m2 = 6 ∨
             m2 = 7 ∨ m2 = 8 ∨ m2 = 9 ∨ m2 = 10 ∨ m2 = 11 ∨ m2 = 12 := by omega
  cases leap <;>
  · rcases hm1 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    rcases hm2 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp [monthOffset] at * <;> omega

private theorem cross_year_month_excess_le_two (leap1 leap2 : Bool) (m1 m2 : Nat)
    (h1 : 1 ≤ m1) (h1b : m1 ≤ 12) (h2 : 1 ≤ m2) (h2b : m2 ≤ 12) :
    (360 + 30 * m2) + monthOffset leap1 m1 ≤
      30 * m1 + ((if leap1 then 366 else 365) + monthOffset leap2 m2) + 2 := by
  have hm1 : m1 = 1 ∨ m1 = 2 ∨ m1 = 3 ∨ m1 = 4 ∨ m1 = 5 ∨ m1 = 6 ∨
             m1 = 7 ∨ m1 = 8 ∨ m1 = 9 ∨ m1 = 10 ∨ m1 = 11 ∨ m1 = 12 := by omega
  have hm2 : m2 = 1 ∨ m2 = 2 ∨ m2 = 3 ∨ m2 = 4 ∨ m2 = 5 ∨ m2 = 6 ∨
             m2 = 7 ∨ m2 = 8 ∨ m2 = 9 ∨ m2 = 10 ∨ m2 = 11 ∨ m2 = 12 := by omega
  cases leap1 <;> cases leap2 <;>
  · rcases hm1 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    rcases hm2 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp [monthOffset]

private theorem cross_year_month_excess_d1_31 (leap1 leap2 : Bool) (m1 m2 : Nat)
    (h31 : m1 = 1 ∨ m1 = 3 ∨ m1 = 5 ∨ m1 = 7 ∨ m1 = 8 ∨ m1 = 10 ∨ m1 = 12)
    (h2 : 1 ≤ m2) (h2b : m2 ≤ 12) :
    (360 + 30 * m2) + monthOffset leap1 m1 + 1 ≤
      30 * m1 + ((if leap1 then 366 else 365) + monthOffset leap2 m2) + 2 := by
  have hm2 : m2 = 1 ∨ m2 = 2 ∨ m2 = 3 ∨ m2 = 4 ∨ m2 = 5 ∨ m2 = 6 ∨
             m2 = 7 ∨ m2 = 8 ∨ m2 = 9 ∨ m2 = 10 ∨ m2 = 11 ∨ m2 = 12 := by omega
  cases leap1 <;> cases leap2 <;>
  · rcases h31 with rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    rcases hm2 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp [monthOffset]

private theorem same_year_month_excess_d1_31 (leap : Bool) (m1 m2 : Nat)
    (h31 : m1 = 1 ∨ m1 = 3 ∨ m1 = 5 ∨ m1 = 7 ∨ m1 = 8 ∨ m1 = 10 ∨ m1 = 12)
    (h12 : m1 ≤ m2) (h2 : m2 ≤ 12) :
    30 * m2 + monthOffset leap m1 + 1 ≤ 30 * m1 + monthOffset leap m2 + 2 := by
  have hm2 : m2 = 1 ∨ m2 = 2 ∨ m2 = 3 ∨ m2 = 4 ∨ m2 = 5 ∨ m2 = 6 ∨
             m2 = 7 ∨ m2 = 8 ∨ m2 = 9 ∨ m2 = 10 ∨ m2 = 11 ∨ m2 = 12 := by omega
  cases leap <;>
  · rcases h31 with rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    rcases hm2 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
    simp [monthOffset] at * <;> omega

private theorem d1_eq_31_implies_31day_month {y m d : Nat} (hv : ValidDate y m d) (hd : d = 31) :
    m = 1 ∨ m = 3 ∨ m = 5 ∨ m = 7 ∨ m = 8 ∨ m = 10 ∨ m = 12 := by
  rcases hv with ⟨hm1, hm12, _, hdim⟩
  subst hd
  unfold daysInMonth at hdim
  have hm : m = 1 ∨ m = 2 ∨ m = 3 ∨ m = 4 ∨ m = 5 ∨ m = 6 ∨
            m = 7 ∨ m = 8 ∨ m = 9 ∨ m = 10 ∨ m = 11 ∨ m = 12 := by omega
  rcases hm with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
  · left; rfl
  · cases h : isLeapYear y <;> simp [h] at hdim
  · right; left; rfl
  · simp at hdim
  · right; right; left; rfl
  · simp at hdim
  · right; right; right; left; rfl
  · right; right; right; right; left; rfl
  · simp at hdim
  · right; right; right; right; right; left; rfl
  · simp at hdim
  · right; right; right; right; right; right; rfl

private theorem same_year_month_le_of_day_le {y m1 d1 m2 d2 : Nat}
    (hv1 : ValidDate y m1 d1) (hv2 : ValidDate y m2 d2)
    (hle : gregorianDay y m1 d1 ≤ gregorianDay y m2 d2) :
    m1 ≤ m2 := by
  by_cases h : m1 ≤ m2
  · exact h
  · exfalso
    rcases hv1 with ⟨hm1a, hm1b, hd1a, hd1b⟩
    rcases hv2 with ⟨hm2a, hm2b, hd2a, hd2b⟩
    unfold gregorianDay at hle
    unfold daysInMonth at hd2b
    have hm1 : m1 = 1 ∨ m1 = 2 ∨ m1 = 3 ∨ m1 = 4 ∨ m1 = 5 ∨ m1 = 6 ∨
               m1 = 7 ∨ m1 = 8 ∨ m1 = 9 ∨ m1 = 10 ∨ m1 = 11 ∨ m1 = 12 := by omega
    have hm2 : m2 = 1 ∨ m2 = 2 ∨ m2 = 3 ∨ m2 = 4 ∨ m2 = 5 ∨ m2 = 6 ∨
               m2 = 7 ∨ m2 = 8 ∨ m2 = 9 ∨ m2 = 10 ∨ m2 = 11 ∨ m2 = 12 := by omega
    cases hl : isLeapYear y <;>
    · rw [hl] at hle hd2b
      rcases hm1 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
      rcases hm2 with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl <;>
      simp [monthOffset] at hle hd2b <;> omega

/-- Universal NASD US 30/360 February 2-day excess theorem:
    For EVERY pair of valid Gregorian dates `(y1, m1, d1) ≤ (y2, m2, d2)` in ALL of history,
    `us30360Days y1 m1 d1 y2 m2 d2 ≤ actualDays + 2`. -/
theorem us30360_feb_two_day_excess_exact {y1 m1 d1 y2 m2 d2 : Nat}
    (hv1 : ValidDate y1 m1 d1) (hv2 : ValidDate y2 m2 d2)
    (hle : gregorianDay y1 m1 d1 ≤ gregorianDay y2 m2 d2) :
    us30360Days y1 m1 d1 y2 m2 d2 ≤ gregorianDay y2 m2 d2 - gregorianDay y1 m1 d1 + 2 := by
  have hy : y1 ≤ y2 := year_le_of_gregorianDay_le hv1 hv2 hle
  rcases hv1 with ⟨hm1a, hm1b, hd1a, hd1b⟩
  rcases hv2 with ⟨hm2a, hm2b, hd2a, hd2b⟩
  have hv1' : ValidDate y1 m1 d1 := ⟨hm1a, hm1b, hd1a, hd1b⟩
  have hv2' : ValidDate y2 m2 d2 := ⟨hm2a, hm2b, hd2a, hd2b⟩
  unfold us30360Days
  -- Let's expose the adjusted day variables explicitly:
  dsimp only
  -- Notice the two adjustments only ever satisfy:
  --  (A) If `eom1 && eom2`: `d1a = 30, d2b = 30`, `m1 = 2, m2 = 2`.
  --  (B) Otherwise: `d2b ≤ d2`, AND either `d1a ≥ d1` (when `eom1` or `d1 ≤ 30`), OR `d1 = 31` (`d1a = 30`).
  by_cases heom_both : (isEndOfFeb y1 m1 d1 && isEndOfFeb y2 m2 d2) = true
  · have heom1 : isEndOfFeb y1 m1 d1 = true := by simp at heom_both; exact heom_both.1
    have heom2 : isEndOfFeb y2 m2 d2 = true := by simp at heom_both; exact heom_both.2
    have hm1e : m1 = 2 := by unfold isEndOfFeb at heom1; simp at heom1; exact heom1.1
    have hm2e : m2 = 2 := by unfold isEndOfFeb at heom2; simp at heom2; exact heom2.1
    have hd1e : d1 = if isLeapYear y1 then 29 else 28 := by unfold isEndOfFeb at heom1; simp at heom1; exact heom1.2
    have hd2e : d2 = if isLeapYear y2 then 29 else 28 := by unfold isEndOfFeb at heom2; simp at heom2; exact heom2.2
    simp only [heom_both, heom1, heom2, Bool.and_self, Bool.true_or, ↓reduceIte,
      show (30 == 31) = false by decide, Bool.false_and, Bool.false_eq_true]
    rw [hm1e, hm2e] at hle ⊢
    by_cases hyeq : y1 = y2
    · subst hyeq; omega
    · have hygt : y1 + 1 ≤ y2 := by omega
      have hgap := yearDaysBefore_diff_ge (y1 + 1) y2 hygt
      have hmono := yearDaysBefore_mono hygt
      have hstep := yearDaysBefore_succ y1
      unfold gregorianDay at hle ⊢
      cases hl1 : isLeapYear y1 <;> cases hl2 : isLeapYear y2 <;>
      · simp [hl1, hl2, monthOffset] at hd1e hd2e hstep hgap hmono hle ⊢
        omega
  · -- Not both Feb EOM: hence `d2a = d2`, and `d2b ≤ d2`.
    have hnotboth : (isEndOfFeb y1 m1 d1 && isEndOfFeb y2 m2 d2) = false := by
      cases h : (isEndOfFeb y1 m1 d1 && isEndOfFeb y2 m2 d2)
      · rfl
      · exact absurd h heom_both
    simp only [hnotboth, Bool.false_eq_true, ↓reduceIte]
    have hd2b_le : (if (d2 == 31 && (if (isEndOfFeb y1 m1 d1 || d1 == 31) = true then 30 else d1) == 30) = true
                    then 30 else d2) ≤ d2 := by
      by_cases hc : (d2 == 31 && (if (isEndOfFeb y1 m1 d1 || d1 == 31) = true then 30 else d1) == 30) = true
      · rw [if_pos hc]
        have : d2 = 31 := by simp at hc; exact hc.1
        omega
      · rw [if_neg hc]
        exact Nat.le_refl d2
    by_cases hd1_31 : d1 = 31
    · -- `d1 = 31`: `d1a = 30`, `m1` is a 31-day month
      have h31m := d1_eq_31_implies_31day_month hv1' hd1_31
      have hd1a_eq : (if (isEndOfFeb y1 m1 d1 || d1 == 31) = true then 30 else d1) = 30 := by
        simp [hd1_31]
      by_cases hyeq : y1 = y2
      · subst hyeq
        have hmle := same_year_month_le_of_day_le hv1' hv2' hle
        have hmo31 := same_year_month_excess_d1_31 (isLeapYear y1) m1 m2 h31m hmle hm2b
        unfold gregorianDay at hle ⊢
        omega
      · have hygt : y1 + 1 ≤ y2 := by omega
        have hgap := yearDaysBefore_diff_ge (y1 + 1) y2 hygt
        have hmono := yearDaysBefore_mono hygt
        have hstep := yearDaysBefore_succ y1
        have hmo31 := cross_year_month_excess_d1_31 (isLeapYear y1) (isLeapYear y2) m1 m2 h31m hm2a hm2b
        unfold gregorianDay at hle ⊢
        omega
    · -- `d1 ≠ 31`: hence `d1 ≤ 30`, so `d1a ≥ d1` (either `d1a = 30 ≥ d1` on `eom1`, or `d1a = d1`)
      have hd1le30 : d1 ≤ 30 := by
        unfold daysInMonth at hd1b
        have hm : m1 = 1 ∨ m1 = 2 ∨ m1 = 3 ∨ m1 = 4 ∨ m1 = 5 ∨ m1 = 6 ∨
                  m1 = 7 ∨ m1 = 8 ∨ m1 = 9 ∨ m1 = 10 ∨ m1 = 11 ∨ m1 = 12 := by omega
        rcases hm with rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl | rfl
        · simp at hd1b; omega
        · cases hl : isLeapYear y1 <;> simp [hl] at hd1b <;> omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
        · simp at hd1b; omega
      have hd1a_ge : d1 ≤ (if (isEndOfFeb y1 m1 d1 || d1 == 31) = true then 30 else d1) := by
        split
        · exact hd1le30
        · exact Nat.le_refl d1
      by_cases hyeq : y1 = y2
      · subst hyeq
        have hmle := same_year_month_le_of_day_le hv1' hv2' hle
        have hmo := same_year_month_excess_le_two (isLeapYear y1) m1 m2 hm1a hmle hm2b
        unfold gregorianDay at hle ⊢
        omega
      · have hygt : y1 + 1 ≤ y2 := by omega
        have hgap := yearDaysBefore_diff_ge (y1 + 1) y2 hygt
        have hmono := yearDaysBefore_mono hygt
        have hstep := yearDaysBefore_succ y1
        have hmo := cross_year_month_excess_le_two (isLeapYear y1) (isLeapYear y2) m1 m2 hm1a hm1b hm2a hm2b
        unfold gregorianDay at hle ⊢
        omega

/-- Tightness witness: non-leap `2025-02-27 -> 2025-03-01` has 2 actual days and 4 nominal days (+2 excess). -/
theorem us30360_feb_two_day_excess_attained :
    us30360Days 2025 2 27 2025 3 1 = 4 ∧
    gregorianDay 2025 3 1 - gregorianDay 2025 2 27 = 2 := by
  constructor
  · decide
  · unfold gregorianDay
    have hleap : isLeapYear 2025 = false := by decide
    rw [hleap]
    simp [monthOffset]
    omega

/-! ### 2. Exact bilinear `us30360Seconds` sub-day +2 days bound (`CivilDate30360.sol:185-189`) -/

def SECONDS_PER_DAY : Nat := 86400

/-- Exact bilinear interpolation of `CivilDate30360.us30360Seconds` across adjacent UTC midnights. -/
def bilinearNominalSeconds (startRem endRem d00 d01 d10 d11 : Nat) : Nat :=
  let f0 := (SECONDS_PER_DAY - endRem) * d00 + endRem * d01
  let f1 := (SECONDS_PER_DAY - endRem) * d10 + endRem * d11
  ((SECONDS_PER_DAY - startRem) * f0 + startRem * f1) / SECONDS_PER_DAY

/-- Universal sub-day bilinear bound for `CivilDate30360.us30360Seconds`. -/
theorem us30360Seconds_bilinear_two_day_bound
    (startDay endDay startRem endRem d00 d01 d10 d11 : Nat)
    (hday : startDay < endDay)
    (hsr : startRem < SECONDS_PER_DAY)
    (her : endRem < SECONDS_PER_DAY)
    (h00 : d00 ≤ endDay - startDay + 2)
    (h01 : d01 ≤ endDay + 1 - startDay + 2)
    (h10 : d10 ≤ endDay - (startDay + 1) + 2)
    (h11 : d11 ≤ endDay + 1 - (startDay + 1) + 2) :
    bilinearNominalSeconds startRem endRem d00 d01 d10 d11 ≤
      (endDay * SECONDS_PER_DAY + endRem) - (startDay * SECONDS_PER_DAY + startRem) + 2 * SECONDS_PER_DAY := by
  unfold bilinearNominalSeconds
  let D := SECONDS_PER_DAY
  have hD : 0 < D := by decide
  let span := endDay - startDay
  have hf0 : (D - endRem) * d00 + endRem * d01 ≤ D * (span + 2) + endRem := by
    have ha : (D - endRem) * d00 ≤ (D - endRem) * (span + 2) := Nat.mul_le_mul_left _ h00
    have hb : endRem * d01 ≤ endRem * (span + 3) := Nat.mul_le_mul_left _ (by omega)
    have hcomb : (D - endRem) * (span + 2) + endRem * (span + 3) = D * (span + 2) + endRem := by
      have h1 : endRem * (span + 3) = endRem * (span + 2) + endRem := by
        rw [show span + 3 = (span + 2) + 1 by omega, Nat.mul_add, Nat.mul_one]
      rw [h1, ← Nat.add_assoc, ← Nat.add_mul, Nat.sub_add_cancel (Nat.le_of_lt her)]
    omega
  have hf1 : (D - endRem) * d10 + endRem * d11 ≤ D * (span + 1) + endRem := by
    have ha : (D - endRem) * d10 ≤ (D - endRem) * (span + 1) := Nat.mul_le_mul_left _ (by omega)
    have hb : endRem * d11 ≤ endRem * (span + 2) := Nat.mul_le_mul_left _ (by omega)
    have hcomb : (D - endRem) * (span + 1) + endRem * (span + 2) = D * (span + 1) + endRem := by
      have h1 : endRem * (span + 2) = endRem * (span + 1) + endRem := by
        rw [show span + 2 = (span + 1) + 1 by omega, Nat.mul_add, Nat.mul_one]
      rw [h1, ← Nat.add_assoc, ← Nat.add_mul, Nat.sub_add_cancel (Nat.le_of_lt her)]
    omega
  let rhs := (endDay * D + endRem) - (startDay * D + startRem) + 2 * D
  have hrhs : rhs = D * (span + 2) + endRem - startRem := by
    have heq : endDay * D = startDay * D + span * D := by
      rw [← Nat.add_mul, Nat.add_sub_of_le (Nat.le_of_lt hday)]
    have hcomm : span * D = D * span := Nat.mul_comm span D
    have h2 : D * (span + 2) = D * span + 2 * D := by rw [Nat.mul_add]; omega
    have hspan_pos : 1 ≤ span := by omega
    have hD_le : D ≤ D * span := by
      calc D = D * 1 := (Nat.mul_one D).symm
        _ ≤ D * span := Nat.mul_le_mul_left D hspan_pos
    have hsr_le : startRem ≤ D * span := Nat.le_trans (Nat.le_of_lt hsr) hD_le
    dsimp only [rhs, D] at heq hcomm h2 hD_le hsr_le ⊢
    omega
  have hnum :
      (D - startRem) * ((D - endRem) * d00 + endRem * d01) +
        startRem * ((D - endRem) * d10 + endRem * d11) ≤
      rhs * D := by
    have h1 := Nat.mul_le_mul_left (D - startRem) hf0
    have h2 := Nat.mul_le_mul_left startRem hf1
    have hbound :
        (D - startRem) * (D * (span + 2) + endRem) + startRem * (D * (span + 1) + endRem) =
        rhs * D := by
      have hsplit : D * (span + 2) + endRem = (D * (span + 1) + endRem) + D := by
        rw [show span + 2 = (span + 1) + 1 by omega, Nat.mul_add, Nat.mul_one]; omega
      have hstep1 :
          (D - startRem) * ((D * (span + 1) + endRem) + D) + startRem * (D * (span + 1) + endRem) =
          D * (D * (span + 1) + endRem) + (D - startRem) * D := by
        rw [Nat.mul_add]
        have hre :
            (D - startRem) * (D * (span + 1) + endRem) + (D - startRem) * D +
              startRem * (D * (span + 1) + endRem) =
            ((D - startRem) + startRem) * (D * (span + 1) + endRem) + (D - startRem) * D := by
          rw [Nat.add_mul]; omega
        rw [hre, Nat.sub_add_cancel (Nat.le_of_lt hsr)]
      rw [hsplit, hstep1, hrhs]
      have hsub : D * (span + 2) + endRem - startRem = (D * (span + 1) + endRem) + (D - startRem) := by
        rw [show span + 2 = (span + 1) + 1 by omega, Nat.mul_add, Nat.mul_one]; omega
      rw [hsub, Nat.add_mul, Nat.mul_comm (D * (span + 1) + endRem) D]
    omega
  have hdiv : ((D - startRem) * ((D - endRem) * d00 + endRem * d01) +
        startRem * ((D - endRem) * d10 + endRem * d11)) / D ≤ (rhs * D) / D :=
    nat_div_le_div_right D hnum
  rwa [Nat.mul_div_cancel rhs hD] at hdiv

/-! ### 3. Exact `AccrualIndex.closeSegment` recovery theorem (`AccrualIndex.sol:57-128`) -/

/-- For ALL `amount : Nat`, `duration > 0`, initial `accrued0 : Nat`, and `rem0 < PRECISION`,
    running `rateFor(amount, duration)` for `duration` seconds and settling its endpoint remainder
    `(amount * PRECISION) % duration` recovers exact `(accrued0 + amount, rem0)`. -/
theorem accrualIndex_closeSegment_exact (amount duration accrued0 rem0 : Nat)
    (hrem : rem0 < PRECISION) :
    let rateWhole := amount / duration
    let rateFrac := ((amount % duration) * PRECISION) / duration
    let fracGrowth := rateFrac * duration + rem0
    let accruedAfterPreview := accrued0 + rateWhole * duration + fracGrowth / PRECISION
    let remAfterPreview := fracGrowth % PRECISION
    let closeFrac := remAfterPreview + (amount * PRECISION) % duration
    accruedAfterPreview + closeFrac / PRECISION = accrued0 + amount ∧
    closeFrac % PRECISION = rem0 := by
  intro rateWhole rateFrac fracGrowth accruedAfterPreview remAfterPreview closeFrac
  have hP : 0 < PRECISION := precision_pos
  have hmod_eq : (amount * PRECISION) % duration = ((amount % duration) * PRECISION) % duration := by
    calc
      (amount * PRECISION) % duration
          = ((amount % duration) * (PRECISION % duration)) % duration := Nat.mul_mod _ _ _
      _ = (((amount % duration) % duration) * (PRECISION % duration)) % duration := by rw [Nat.mod_mod]
      _ = ((amount % duration) * PRECISION) % duration := (Nat.mul_mod _ _ _).symm
  have hfrac_exact : rateFrac * duration + (amount * PRECISION) % duration = (amount % duration) * PRECISION := by
    dsimp [rateFrac]
    rw [hmod_eq, Nat.mul_comm (((amount % duration) * PRECISION) / duration) duration]
    exact Nat.div_add_mod ((amount % duration) * PRECISION) duration
  have htot : fracGrowth + (amount * PRECISION) % duration = (amount % duration) * PRECISION + rem0 := by
    dsimp [fracGrowth]
    omega
  have hfg_decomp : PRECISION * (fracGrowth / PRECISION) + remAfterPreview = fracGrowth :=
    Nat.div_add_mod fracGrowth PRECISION
  have hsum_eq : PRECISION * (fracGrowth / PRECISION) + closeFrac = (amount % duration) * PRECISION + rem0 := by
    dsimp [closeFrac]
    omega
  have hsum_div :
      (PRECISION * (fracGrowth / PRECISION) + closeFrac) / PRECISION =
      ((amount % duration) * PRECISION + rem0) / PRECISION :=
    congrArg (· / PRECISION) hsum_eq
  rw [Nat.mul_add_div hP, Nat.mul_comm (amount % duration) PRECISION, Nat.mul_add_div hP,
      Nat.div_eq_of_lt hrem, Nat.add_zero] at hsum_div
  have hsum_mod :
      (PRECISION * (fracGrowth / PRECISION) + closeFrac) % PRECISION =
      ((amount % duration) * PRECISION + rem0) % PRECISION :=
    congrArg (· % PRECISION) hsum_eq
  rw [Nat.mul_add_mod, Nat.mul_comm (amount % duration) PRECISION, Nat.mul_add_mod,
      Nat.mod_eq_of_lt hrem] at hsum_mod
  have hamt_decomp : rateWhole * duration + amount % duration = amount := by
    dsimp [rateWhole]
    rw [Nat.mul_comm (amount / duration) duration]
    exact Nat.div_add_mod amount duration
  constructor
  · dsimp [accruedAfterPreview]
    omega
  · exact hsum_mod

/-! ### 4. Exact `AccrualCeiling.pik` exponentiation-by-squaring & unbounded-`n` soundness -/

/-- Exact recursive model of the exponentiation-by-squaring loop in `AccrualCeiling.sol:68-73` & `81-85`. -/
def powMulUp (ceiling factor exp : Nat) : Nat :=
  if exp = 0 then
    ceiling
  else
    let ceiling' := if exp % 2 = 1 then mulUp ceiling factor PRECISION else ceiling
    let exp' := exp / 2
    if exp' = 0 then ceiling'
    else powMulUp ceiling' (mulUp factor factor PRECISION) exp'
termination_by exp
decreasing_by
  omega

/-- Strong-induction proof for unbounded `exp : Nat`:
    `ceiling * factor ^ exp ≤ powMulUp ceiling factor exp * PRECISION ^ exp`.
    Matches `AccrualCeiling.sol:68-73` and `81-85` bit-for-bit. -/
theorem powMulUp_sound (ceiling factor exp : Nat) :
    ceiling * factor ^ exp ≤ powMulUp ceiling factor exp * PRECISION ^ exp := by
  unfold powMulUp
  by_cases hn0 : exp = 0
  · simp [hn0]
  · simp only [hn0, ↓reduceIte]
    have hP : 0 < PRECISION := precision_pos
    let c1 := if exp % 2 = 1 then mulUp ceiling factor PRECISION else ceiling
    let n' := exp / 2
    have hn_eq : exp = 2 * n' + exp % 2 := by omega
    by_cases hn'0 : n' = 0
    · have hn1 : exp = 1 := by omega
      subst hn1
      simp only [show (1 : Nat) % 2 = 1 by decide, show (1 : Nat) / 2 = 0 by decide,
        ↓reduceIte, Nat.pow_one]
      exact le_mulUp_mul ceiling factor PRECISION hP
    · simp only [show exp / 2 ≠ 0 from hn'0, ↓reduceIte]
      let f2 := mulUp factor factor PRECISION
      have hih : c1 * f2 ^ n' ≤ powMulUp c1 f2 n' * PRECISION ^ n' :=
        powMulUp_sound c1 f2 n'
      have hsq : factor * factor ≤ f2 * PRECISION := le_mulUp_mul factor factor PRECISION hP
      have hpow_sq : (factor * factor) ^ n' ≤ (f2 * PRECISION) ^ n' :=
        Nat.pow_le_pow_left hsq n'
      have hpow_f : factor ^ (2 * n') = (factor * factor) ^ n' := by
        rw [Nat.pow_mul, Nat.pow_two]
      have hpow_rhs : (f2 * PRECISION) ^ n' = f2 ^ n' * PRECISION ^ n' :=
        Nat.mul_pow f2 PRECISION n'
      by_cases hodd : exp % 2 = 1
      · have hc1 : c1 = mulUp ceiling factor PRECISION := by dsimp [c1]; rw [if_pos hodd]
        have hlsb : ceiling * factor ≤ c1 * PRECISION := by
          rw [hc1]; exact le_mulUp_mul ceiling factor PRECISION hP
        have hP_exp : PRECISION ^ exp = PRECISION * (PRECISION ^ n' * PRECISION ^ n') := by
          rw [hn_eq, hodd, Nat.pow_add, Nat.pow_one, Nat.pow_mul, Nat.pow_two, Nat.mul_pow]
          rw [Nat.mul_comm]
        calc
          ceiling * factor ^ exp
              = ceiling * (factor ^ (2 * n') * factor) := by rw [hn_eq, hodd, Nat.pow_add, Nat.pow_one]
          _ = (ceiling * factor) * factor ^ (2 * n') := by
              rw [Nat.mul_comm (factor ^ (2 * n')) factor, Nat.mul_assoc]
          _ ≤ (c1 * PRECISION) * (f2 ^ n' * PRECISION ^ n') := by
              apply Nat.mul_le_mul hlsb
              rw [hpow_f, ← hpow_rhs]; exact hpow_sq
          _ = (c1 * f2 ^ n') * (PRECISION * PRECISION ^ n') := by
              rw [Nat.mul_assoc c1 PRECISION, Nat.mul_comm PRECISION (f2 ^ n' * PRECISION ^ n'),
                  ← Nat.mul_assoc c1 (f2 ^ n' * PRECISION ^ n'),
                  ← Nat.mul_assoc c1 (f2 ^ n') (PRECISION ^ n'),
                  Nat.mul_assoc (c1 * f2 ^ n'), Nat.mul_comm (PRECISION ^ n') PRECISION]
          _ ≤ (powMulUp c1 f2 n' * PRECISION ^ n') * (PRECISION * PRECISION ^ n') :=
              Nat.mul_le_mul_right _ hih
          _ = powMulUp c1 f2 n' * PRECISION ^ exp := by
              rw [hP_exp]
              calc
                powMulUp c1 f2 n' * PRECISION ^ n' * (PRECISION * PRECISION ^ n')
                    = powMulUp c1 f2 n' * (PRECISION ^ n' * (PRECISION * PRECISION ^ n')) := by
                        rw [Nat.mul_assoc]
                _ = powMulUp c1 f2 n' * (PRECISION * (PRECISION ^ n' * PRECISION ^ n')) := by
                        rw [← Nat.mul_assoc (PRECISION ^ n') PRECISION, Nat.mul_comm (PRECISION ^ n') PRECISION,
                            Nat.mul_assoc PRECISION]
      · have heven : exp % 2 = 0 := by omega
        have hc1 : c1 = ceiling := by dsimp [c1]; rw [if_neg hodd]
        have hP_exp : PRECISION ^ exp = PRECISION ^ n' * PRECISION ^ n' := by
          rw [hn_eq, heven, Nat.add_zero, Nat.pow_mul, Nat.pow_two, Nat.mul_pow]
        calc
          ceiling * factor ^ exp
              = c1 * factor ^ (2 * n') := by rw [hc1, hn_eq, heven, Nat.add_zero]
          _ ≤ c1 * (f2 ^ n' * PRECISION ^ n') := by
              apply Nat.mul_le_mul_left c1
              rw [hpow_f, ← hpow_rhs]; exact hpow_sq
          _ = (c1 * f2 ^ n') * PRECISION ^ n' := by rw [Nat.mul_assoc]
          _ ≤ (powMulUp c1 f2 n' * PRECISION ^ n') * PRECISION ^ n' :=
              Nat.mul_le_mul_right _ hih
          _ = powMulUp c1 f2 n' * PRECISION ^ exp := by
              rw [hP_exp, Nat.mul_assoc]
termination_by exp
decreasing_by
  omega

/-- Monotonicity of `powMulUp` in the initial ceiling. -/
theorem powMulUp_mono_ceiling {c1 c2 : Nat} (factor exp : Nat) (h : c1 ≤ c2) :
    powMulUp c1 factor exp ≤ powMulUp c2 factor exp := by
  unfold powMulUp
  by_cases hn0 : exp = 0
  · simp [hn0, h]
  · simp only [hn0, ↓reduceIte]
    have hP : 0 < PRECISION := precision_pos
    have hc' : (if exp % 2 = 1 then mulUp c1 factor PRECISION else c1) ≤
               (if exp % 2 = 1 then mulUp c2 factor PRECISION else c2) := by
      split
      · exact mulDivCeil_mono_left factor PRECISION hP h
      · exact h
    by_cases hn' : exp / 2 = 0
    · simp [hn', hc']
    · simp only [hn', ↓reduceIte]
      exact powMulUp_mono_ceiling (mulUp factor factor PRECISION) (exp / 2) hc'
termination_by exp
decreasing_by
  omega

/-- Grid-rounded floor interest step matching `AccrualMath.periodAmount` (uncapped). -/
def periodInterest (basis rateBps duration denom scale : Nat) : Nat :=
  (mulDivFloor basis (rateBps * duration) denom / scale) * scale

/-- First period migration-cutoff bound matching `AccrualCeiling.sol:54-60`. -/
theorem migration_first_period_bound
    (x0 frozenBasis rateBps firstActualDur firstDurationBound denom scale : Nat)
    (hdenom : 0 < denom) (hscale : 0 < scale)
    (hdur : firstActualDur ≤ firstDurationBound) :
    let yActual := frozenBasis * (rateBps * firstActualDur)
    let recognizedUnits := ((x0 + yActual) / denom) / scale - (x0 / denom) / scale
    recognizedUnits * scale ≤
      mulUp frozenBasis (rateBps * firstDurationBound) (denom * scale) * scale := by
  intro yActual recognizedUnits
  have h1 : recognizedUnits ≤ ceilDiv yActual (denom * scale) :=
    nested_floor_migration_bound x0 yActual denom scale hdenom hscale
  have h2 : yActual ≤ frozenBasis * (rateBps * firstDurationBound) :=
    Nat.mul_le_mul_left frozenBasis (Nat.mul_le_mul_left rateBps hdur)
  have h3 : ceilDiv yActual (denom * scale) ≤
      mulUp frozenBasis (rateBps * firstDurationBound) (denom * scale) :=
    ceilDiv_mono (denom * scale) (Nat.mul_pos hdenom hscale) h2
  exact Nat.mul_le_mul_right scale (Nat.le_trans h1 h3)

/-- Single compounding factor definition from `AccrualCeiling.sol:66-67` & `79-80`. -/
def stepFactor (rateBps duration denom : Nat) : Nat :=
  PRECISION + mulDivCeil (rateBps * duration) PRECISION denom

/-- Exact rational inequality for one simple-interest step (without grid rounding):
    `(B + mulDivFloor B (rateBps * dur) denom) * PRECISION ≤ B * stepFactor rateBps durBound denom`. -/
theorem single_simple_step_le_factor
    (B rateBps dur durBound denom : Nat)
    (hdenom : 0 < denom) (hdur : dur ≤ durBound) :
    (B + mulDivFloor B (rateBps * dur) denom) * PRECISION ≤
      B * stepFactor rateBps durBound denom := by
  unfold stepFactor
  have hfl_mul : mulDivFloor B (rateBps * dur) denom * denom ≤ B * (rateBps * dur) :=
    mulDivFloor_mul_le B (rateBps * dur) denom
  have hceil_mul : (rateBps * durBound) * PRECISION ≤
      mulDivCeil (rateBps * durBound) PRECISION denom * denom :=
    le_mulDivCeil_mul (rateBps * durBound) PRECISION denom hdenom
  have hdur_le : rateBps * dur ≤ rateBps * durBound := Nat.mul_le_mul_left rateBps hdur
  have hint_le : mulDivFloor B (rateBps * dur) denom * PRECISION ≤
      B * mulDivCeil (rateBps * durBound) PRECISION denom := by
    apply nat_le_of_mul_le_mul_right _ hdenom
    calc
      mulDivFloor B (rateBps * dur) denom * PRECISION * denom
          = (mulDivFloor B (rateBps * dur) denom * denom) * PRECISION := by
              rw [Nat.mul_assoc, Nat.mul_comm PRECISION denom, ← Nat.mul_assoc]
      _ ≤ (B * (rateBps * dur)) * PRECISION := Nat.mul_le_mul_right PRECISION hfl_mul
      _ ≤ (B * (rateBps * durBound)) * PRECISION :=
              Nat.mul_le_mul_right PRECISION (Nat.mul_le_mul_left B hdur_le)
      _ = B * ((rateBps * durBound) * PRECISION) := by rw [Nat.mul_assoc]
      _ ≤ B * (mulDivCeil (rateBps * durBound) PRECISION denom * denom) :=
              Nat.mul_le_mul_left B hceil_mul
      _ = B * mulDivCeil (rateBps * durBound) PRECISION denom * denom := by rw [Nat.mul_assoc]
  rw [Nat.add_mul, Nat.mul_add]
  omega

/-- Exact rational inequality for one compounded step (with grid rounding). -/
theorem single_compounded_step_le_factor
    (B rateBps dur durBound denom scale : Nat)
    (hdenom : 0 < denom) (hdur : dur ≤ durBound) :
    (B + periodInterest B rateBps dur denom scale) * PRECISION ≤
      B * stepFactor rateBps durBound denom := by
  unfold periodInterest
  have hgrid : (mulDivFloor B (rateBps * dur) denom / scale) * scale ≤
               mulDivFloor B (rateBps * dur) denom := by
    rw [Nat.mul_comm]
    exact Nat.mul_div_le _ scale
  have hbase := single_simple_step_le_factor B rateBps dur durBound denom hdenom hdur
  have hmul : (B + (mulDivFloor B (rateBps * dur) denom / scale) * scale) * PRECISION ≤
              (B + mulDivFloor B (rateBps * dur) denom) * PRECISION :=
    Nat.mul_le_mul_right PRECISION (by omega)
  exact Nat.le_trans hmul hbase

/-- Key US 30/360 compounding domination lemma (`AccrualCeiling.sol:74-86`). -/
theorem stepFactor_mul_febFactor_dominates (B rateBps dur interval extra denom scale : Nat)
    (hdenom : 0 < denom) (hdur : dur ≤ interval + extra) :
    (B + periodInterest B rateBps dur denom scale) * (PRECISION * PRECISION) ≤
      B * (stepFactor rateBps interval denom * stepFactor rateBps extra denom) := by
  have hsub : mulDivCeil (rateBps * (interval + extra)) PRECISION denom ≤
      mulDivCeil (rateBps * interval) PRECISION denom + mulDivCeil (rateBps * extra) PRECISION denom := by
    rw [Nat.mul_add, mulDivCeil_eq_ceilDiv, mulDivCeil_eq_ceilDiv, mulDivCeil_eq_ceilDiv, Nat.add_mul]
    exact ceilDiv_add_le_add_ceilDiv _ _ denom hdenom
  have hprod :
      stepFactor rateBps (interval + extra) denom * PRECISION ≤
      stepFactor rateBps interval denom * stepFactor rateBps extra denom := by
    unfold stepFactor
    let A := mulDivCeil (rateBps * interval) PRECISION denom
    let C := mulDivCeil (rateBps * extra) PRECISION denom
    let S := mulDivCeil (rateBps * (interval + extra)) PRECISION denom
    calc
      (PRECISION + S) * PRECISION
          ≤ (PRECISION + (A + C)) * PRECISION := Nat.mul_le_mul_right PRECISION (by omega)
      _ = PRECISION * PRECISION + A * PRECISION + C * PRECISION := by
          rw [Nat.add_mul, Nat.add_mul, ← Nat.add_assoc]
      _ ≤ PRECISION * PRECISION + A * PRECISION + C * PRECISION + A * C := Nat.le_add_right _ _
      _ = (PRECISION + A) * (PRECISION + C) := by
          rw [Nat.add_mul, Nat.mul_add, Nat.mul_add, Nat.mul_comm PRECISION C]
          omega
  have hstep := single_compounded_step_le_factor B rateBps dur (interval + extra) denom scale hdenom hdur
  calc
    (B + periodInterest B rateBps dur denom scale) * (PRECISION * PRECISION)
        = (B + periodInterest B rateBps dur denom scale) * PRECISION * PRECISION := by rw [Nat.mul_assoc]
    _ ≤ (B * stepFactor rateBps (interval + extra) denom) * PRECISION :=
        Nat.mul_le_mul_right PRECISION hstep
    _ = B * (stepFactor rateBps (interval + extra) denom * PRECISION) := by rw [Nat.mul_assoc]
    _ ≤ B * (stepFactor rateBps interval denom * stepFactor rateBps extra denom) :=
        Nat.mul_le_mul_left B hprod

/-- Exact iterative PIK compounding across an arbitrary unbounded schedule of `List (Nat × Bool)`. -/
def foldActualPik (rateBps denom scale : Nat) (initB : Nat) : List (Nat × Bool) → Nat
  | [] => initB
  | (dur, _) :: rest =>
    foldActualPik rateBps denom scale (initB + periodInterest initB rateBps dur denom scale) rest

/-- Inductive multi-period compounding invariant for ANY unbounded schedule `steps : List (Nat × Bool)`. -/
theorem foldActualPik_rational_bound
    (rateBps interval febExtra denom scale initB : Nat)
    (hdenom : 0 < denom)
    (steps : List (Nat × Bool))
    (hsteps : ∀ s ∈ steps, s.1 ≤ (if s.2 then interval + febExtra else interval)) :
    let factor := stepFactor rateBps interval denom
    let febFactor := stepFactor rateBps febExtra denom
    let k := steps.length
    let f := (steps.filter Prod.snd).length
    foldActualPik rateBps denom scale initB steps * PRECISION ^ (k + f) ≤
      initB * (factor ^ k * febFactor ^ f) := by
  induction steps generalizing initB with
  | nil =>
    simp [foldActualPik]
  | cons hd tl ih =>
    rcases hd with ⟨dur, isFeb⟩
    have hhd : dur ≤ (if isFeb then interval + febExtra else interval) :=
      hsteps (dur, isFeb) (List.mem_cons_self _ _)
    have htl : ∀ s ∈ tl, s.1 ≤ (if s.2 then interval + febExtra else interval) :=
      fun s hs => hsteps s (List.mem_cons_of_mem _ hs)
    let nextB := initB + periodInterest initB rateBps dur denom scale
    have hih := ih nextB htl
    let factor := stepFactor rateBps interval denom
    let febFactor := stepFactor rateBps febExtra denom
    let k' := tl.length
    let f' := (tl.filter Prod.snd).length
    cases isFeb
    · simp only [List.length_cons, List.filter_cons, Bool.false_eq_true, ↓reduceIte, foldActualPik]
      simp only [Bool.false_eq_true, ↓reduceIte] at hhd
      have h1 := single_compounded_step_le_factor initB rateBps dur interval denom scale hdenom hhd
      have hP_exp : PRECISION ^ (k' + 1 + f') = PRECISION ^ (k' + f') * PRECISION := by
        rw [show k' + 1 + f' = (k' + f') + 1 by omega, Nat.pow_succ]
      calc
        foldActualPik rateBps denom scale nextB tl * PRECISION ^ (k' + 1 + f')
            = (foldActualPik rateBps denom scale nextB tl * PRECISION ^ (k' + f')) * PRECISION := by
                rw [hP_exp, Nat.mul_assoc]
        _ ≤ (nextB * (factor ^ k' * febFactor ^ f')) * PRECISION :=
                Nat.mul_le_mul_right PRECISION hih
        _ = (nextB * PRECISION) * (factor ^ k' * febFactor ^ f') := by
                rw [Nat.mul_assoc, Nat.mul_comm (factor ^ k' * febFactor ^ f') PRECISION, ← Nat.mul_assoc]
        _ ≤ (initB * factor) * (factor ^ k' * febFactor ^ f') :=
                Nat.mul_le_mul_right _ h1
        _ = initB * (factor ^ (k' + 1) * febFactor ^ f') := by
                rw [Nat.pow_succ, Nat.mul_comm (factor ^ k') factor]
                rw [Nat.mul_assoc initB factor, Nat.mul_assoc factor (factor ^ k')]
    · simp only [List.length_cons, List.filter_cons, ↓reduceIte, foldActualPik]
      simp only [↓reduceIte] at hhd
      have h1 := stepFactor_mul_febFactor_dominates initB rateBps dur interval febExtra denom scale hdenom hhd
      have hP_exp : PRECISION ^ (k' + 1 + (f' + 1)) = PRECISION ^ (k' + f') * (PRECISION * PRECISION) := by
        rw [show k' + 1 + (f' + 1) = (k' + f') + 2 by omega, Nat.pow_add, Nat.pow_two]
      calc
        foldActualPik rateBps denom scale nextB tl * PRECISION ^ (k' + 1 + (f' + 1))
            = (foldActualPik rateBps denom scale nextB tl * PRECISION ^ (k' + f')) * (PRECISION * PRECISION) := by
                rw [hP_exp, Nat.mul_assoc]
        _ ≤ (nextB * (factor ^ k' * febFactor ^ f')) * (PRECISION * PRECISION) :=
                Nat.mul_le_mul_right (PRECISION * PRECISION) hih
        _ = (nextB * (PRECISION * PRECISION)) * (factor ^ k' * febFactor ^ f') := by
                rw [Nat.mul_assoc, Nat.mul_comm (factor ^ k' * febFactor ^ f') (PRECISION * PRECISION),
                    ← Nat.mul_assoc]
        _ ≤ (initB * (factor * febFactor)) * (factor ^ k' * febFactor ^ f') :=
                Nat.mul_le_mul_right _ h1
        _ = initB * (factor ^ (k' + 1) * febFactor ^ (f' + 1)) := by
                rw [Nat.pow_succ factor k', Nat.pow_succ febFactor f']
                calc
                  initB * (factor * febFactor) * (factor ^ k' * febFactor ^ f')
                      = initB * ((factor * febFactor) * (factor ^ k' * febFactor ^ f')) := by
                          rw [Nat.mul_assoc]
                  _ = initB * ((factor ^ k' * factor) * (febFactor ^ f' * febFactor)) := by
                          congr 1
                          calc
                            (factor * febFactor) * (factor ^ k' * febFactor ^ f')
                                = factor * (febFactor * (factor ^ k' * febFactor ^ f')) := by rw [Nat.mul_assoc]
                            _ = factor * (factor ^ k' * (febFactor * febFactor ^ f')) := by
                                  rw [← Nat.mul_assoc febFactor (factor ^ k'),
                                      Nat.mul_comm febFactor (factor ^ k'), Nat.mul_assoc]
                            _ = (factor * factor ^ k') * (febFactor * febFactor ^ f') := by rw [Nat.mul_assoc]
                            _ = (factor ^ k' * factor) * (febFactor ^ f' * febFactor) := by
                                  rw [Nat.mul_comm factor (factor ^ k'), Nat.mul_comm febFactor (febFactor ^ f')]

/-- Monotonicity of `stepFactor`: every `stepFactor ≥ PRECISION`. -/
theorem precision_le_stepFactor (rateBps dur denom : Nat) :
    PRECISION ≤ stepFactor rateBps dur denom := by
  unfold stepFactor; omega

/-- Full unbounded-`n` `AccrualCeiling.pik` soundness theorem (`AccrualCeiling.sol:42-94`).
    Handles BOTH:
    (1) Direct stub bound (`actualStubDur ≤ stubDuration`), AND
    (2) Calendar-month US 30/360 absorption where `steps.length < count` and an unused compounding
        factor absorbs a full-month stub (`actualStubDur ≤ interval`, e.g., multi-31-day-month schedules
        such as `2025-03-31 -> 2025-08-30` with `4` full periods + `30d` stub vs `count = 5`). -/
theorem pik_ceiling_sound
    (face frozenBasis scale denom rateBps x0 : Nat)
    (firstActualDur firstDuration interval febExtra count febExp actualStubDur stubDuration : Nat)
    (hdenom : 0 < denom) (hscale : 0 < scale)
    (hfirst : firstActualDur ≤ firstDuration)
    (steps : List (Nat × Bool))
    (hsteps : ∀ s ∈ steps, s.1 ≤ (if s.2 then interval + febExtra else interval))
    (hk : steps.length ≤ count)
    (hf : (steps.filter Prod.snd).length ≤ febExp)
    (hstub : actualStubDur ≤ stubDuration ∨ (steps.length < count ∧ actualStubDur ≤ interval)) :
    let firstUnitsActual := ((x0 + frozenBasis * (rateBps * firstActualDur)) / denom) / scale - (x0 / denom) / scale
    let bAfterFirst := face + firstUnitsActual * scale
    let bAfterComp := foldActualPik rateBps denom scale bAfterFirst steps
    let actualStub := mulDivFloor bAfterComp (rateBps * actualStubDur) denom
    let actualFinal := bAfterComp + actualStub
    let firstUnitsCeil := mulUp frozenBasis (rateBps * firstDuration) (denom * scale)
    let cAfterFirst := face + firstUnitsCeil * scale
    let factor := stepFactor rateBps interval denom
    let febFactor := stepFactor rateBps febExtra denom
    let cAfterCount := powMulUp cAfterFirst factor count
    let cAfterComp := powMulUp cAfterCount febFactor febExp
    let tailCeil := mulUp cAfterComp (rateBps * stubDuration) denom
    let pikCeiling := cAfterComp + tailCeil
    actualFinal ≤ pikCeiling := by
  intro firstUnitsActual bAfterFirst bAfterComp actualStub actualFinal
  intro firstUnitsCeil cAfterFirst factor febFactor cAfterCount cAfterComp tailCeil pikCeiling
  have hP : 0 < PRECISION := precision_pos
  have h1 : bAfterFirst ≤ cAfterFirst := by
    have hm := migration_first_period_bound x0 frozenBasis rateBps firstActualDur firstDuration denom scale hdenom hscale hfirst
    dsimp [bAfterFirst, cAfterFirst, firstUnitsActual, firstUnitsCeil]
    omega
  let k := steps.length
  let f := (steps.filter Prod.snd).length
  have hrat := foldActualPik_rational_bound rateBps interval febExtra denom scale bAfterFirst hdenom steps hsteps
  have hpow1 : cAfterFirst * factor ^ count ≤ cAfterCount * PRECISION ^ count :=
    powMulUp_sound cAfterFirst factor count
  have hpow2 : cAfterCount * febFactor ^ febExp ≤ cAfterComp * PRECISION ^ febExp :=
    powMulUp_sound cAfterCount febFactor febExp
  have hlift_f : febFactor ^ f * PRECISION ^ (febExp - f) ≤ febFactor ^ febExp := by
    have hle : PRECISION ^ (febExp - f) ≤ febFactor ^ (febExp - f) :=
      Nat.pow_le_pow_left (precision_le_stepFactor rateBps febExtra denom) (febExp - f)
    calc
      febFactor ^ f * PRECISION ^ (febExp - f)
          ≤ febFactor ^ f * febFactor ^ (febExp - f) := Nat.mul_le_mul_left _ hle
      _ = febFactor ^ (f + (febExp - f)) := (Nat.pow_add febFactor f (febExp - f)).symm
      _ = febFactor ^ febExp := by rw [Nat.add_sub_of_le hf]
  have hP_cf : PRECISION ^ (count + febExp) = PRECISION ^ count * PRECISION ^ febExp :=
    Nat.pow_add PRECISION count febExp
  rcases hstub with hstub_le | ⟨hk_lt, hstub_int⟩
  · -- Case 1: direct stub bound `actualStubDur ≤ stubDuration`
    have hlift_k : factor ^ k * PRECISION ^ (count - k) ≤ factor ^ count := by
      have hle : PRECISION ^ (count - k) ≤ factor ^ (count - k) :=
        Nat.pow_le_pow_left (precision_le_stepFactor rateBps interval denom) (count - k)
      calc
        factor ^ k * PRECISION ^ (count - k)
            ≤ factor ^ k * factor ^ (count - k) := Nat.mul_le_mul_left _ hle
        _ = factor ^ (k + (count - k)) := (Nat.pow_add factor k (count - k)).symm
        _ = factor ^ count := by rw [Nat.add_sub_of_le hk]
    have hcomp_mul : bAfterComp * PRECISION ^ (count + febExp) ≤ cAfterComp * PRECISION ^ (count + febExp) := by
      have hP_split : PRECISION ^ (count + febExp) =
          PRECISION ^ (k + f) * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f)) := by
        rw [← Nat.pow_add, ← Nat.pow_add]; congr 1; omega
      calc
        bAfterComp * PRECISION ^ (count + febExp)
            = (bAfterComp * PRECISION ^ (k + f)) * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f)) := by
                rw [hP_split, Nat.mul_assoc]
        _ ≤ (bAfterFirst * (factor ^ k * febFactor ^ f)) * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f)) :=
                Nat.mul_le_mul_right _ hrat
        _ ≤ (cAfterFirst * (factor ^ k * febFactor ^ f)) * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f)) :=
                Nat.mul_le_mul_right _ (Nat.mul_le_mul_right _ h1)
        _ = cAfterFirst * ((factor ^ k * PRECISION ^ (count - k)) * (febFactor ^ f * PRECISION ^ (febExp - f))) := by
                rw [Nat.mul_assoc cAfterFirst]; congr 1
                calc
                  factor ^ k * febFactor ^ f * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f))
                      = factor ^ k * (febFactor ^ f * (PRECISION ^ (count - k) * PRECISION ^ (febExp - f))) := by
                          rw [Nat.mul_assoc]
                  _ = factor ^ k * (PRECISION ^ (count - k) * (febFactor ^ f * PRECISION ^ (febExp - f))) := by
                          rw [← Nat.mul_assoc (febFactor ^ f) (PRECISION ^ (count - k)),
                              Nat.mul_comm (febFactor ^ f) (PRECISION ^ (count - k)), Nat.mul_assoc]
                  _ = (factor ^ k * PRECISION ^ (count - k)) * (febFactor ^ f * PRECISION ^ (febExp - f)) := by
                          rw [Nat.mul_assoc]
        _ ≤ cAfterFirst * (factor ^ count * febFactor ^ febExp) :=
                Nat.mul_le_mul_left cAfterFirst (Nat.mul_le_mul hlift_k hlift_f)
        _ = (cAfterFirst * factor ^ count) * febFactor ^ febExp := by rw [Nat.mul_assoc]
        _ ≤ (cAfterCount * PRECISION ^ count) * febFactor ^ febExp := Nat.mul_le_mul_right _ hpow1
        _ = (cAfterCount * febFactor ^ febExp) * PRECISION ^ count := by
                rw [Nat.mul_assoc, Nat.mul_comm (PRECISION ^ count) (febFactor ^ febExp), ← Nat.mul_assoc]
        _ ≤ (cAfterComp * PRECISION ^ febExp) * PRECISION ^ count := Nat.mul_le_mul_right _ hpow2
        _ = cAfterComp * PRECISION ^ (count + febExp) := by
                rw [hP_cf, Nat.mul_assoc, Nat.mul_comm (PRECISION ^ febExp) (PRECISION ^ count)]
    have h2 : bAfterComp ≤ cAfterComp := nat_le_of_mul_le_mul_right hcomp_mul (Nat.pow_pos hP)
    have h3 : actualStub ≤ tailCeil := by
      dsimp [actualStub, tailCeil, mulUp]
      have hmul : bAfterComp * (rateBps * actualStubDur) ≤ cAfterComp * (rateBps * stubDuration) :=
        Nat.mul_le_mul h2 (Nat.mul_le_mul_left rateBps hstub_le)
      have hfl : mulDivFloor bAfterComp (rateBps * actualStubDur) denom ≤
                 mulDivFloor cAfterComp (rateBps * stubDuration) denom := by
        unfold mulDivFloor; exact nat_div_le_div_right denom hmul
      exact Nat.le_trans hfl (mulDivFloor_le_mulDivCeil _ _ denom hdenom)
    dsimp [actualFinal, pikCeiling]; omega
  · -- Case 2: unused compounding step (`k + 1 ≤ count`) absorbs `actualStubDur ≤ interval`,
    -- proving `actualFinal ≤ cAfterComp ≤ pikCeiling` directly!
    have hstep_stub : actualFinal * PRECISION ≤ bAfterComp * factor :=
      single_simple_step_le_factor bAfterComp rateBps actualStubDur interval denom hdenom hstub_int
    have hk1 : k + 1 ≤ count := by dsimp [k]; omega
    have hlift_k1 : (factor ^ k * factor) * PRECISION ^ (count - (k + 1)) ≤ factor ^ count := by
      have hle : PRECISION ^ (count - (k + 1)) ≤ factor ^ (count - (k + 1)) :=
        Nat.pow_le_pow_left (precision_le_stepFactor rateBps interval denom) (count - (k + 1))
      calc
        (factor ^ k * factor) * PRECISION ^ (count - (k + 1))
            = factor ^ (k + 1) * PRECISION ^ (count - (k + 1)) := by rw [← Nat.pow_succ]
        _ ≤ factor ^ (k + 1) * factor ^ (count - (k + 1)) := Nat.mul_le_mul_left _ hle
        _ = factor ^ ((k + 1) + (count - (k + 1))) := (Nat.pow_add factor (k + 1) (count - (k + 1))).symm
        _ = factor ^ count := by rw [Nat.add_sub_of_le hk1]
    have hfin_mul : actualFinal * PRECISION ^ (count + febExp) ≤ cAfterComp * PRECISION ^ (count + febExp) := by
      have hP_split : PRECISION ^ (count + febExp) =
          PRECISION * (PRECISION ^ (k + f) * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) := by
        rw [← Nat.pow_add, ← Nat.pow_add, ← Nat.pow_succ']
        congr 1; omega
      calc
        actualFinal * PRECISION ^ (count + febExp)
            = (actualFinal * PRECISION) *
                (PRECISION ^ (k + f) * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) := by
                rw [hP_split, Nat.mul_assoc]
        _ ≤ (bAfterComp * factor) *
                (PRECISION ^ (k + f) * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) :=
                Nat.mul_le_mul_right _ hstep_stub
        _ = (bAfterComp * PRECISION ^ (k + f)) *
                (factor * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) := by
                rw [Nat.mul_assoc bAfterComp factor,
                    ← Nat.mul_assoc factor (PRECISION ^ (k + f)),
                    Nat.mul_comm factor (PRECISION ^ (k + f)),
                    Nat.mul_assoc (PRECISION ^ (k + f)) factor,
                    ← Nat.mul_assoc bAfterComp (PRECISION ^ (k + f))]
        _ ≤ (bAfterFirst * (factor ^ k * febFactor ^ f)) *
                (factor * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) :=
                Nat.mul_le_mul_right _ hrat
        _ ≤ (cAfterFirst * (factor ^ k * febFactor ^ f)) *
                (factor * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) :=
                Nat.mul_le_mul_right _ (Nat.mul_le_mul_right _ h1)
        _ = cAfterFirst *
                (((factor ^ k * factor) * PRECISION ^ (count - (k + 1))) *
                 (febFactor ^ f * PRECISION ^ (febExp - f))) := by
                rw [Nat.mul_assoc cAfterFirst]; congr 1
                calc
                  factor ^ k * febFactor ^ f * (factor * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f)))
                      = (factor ^ k * febFactor ^ f * factor) * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f)) := by
                          rw [← Nat.mul_assoc (factor ^ k * febFactor ^ f) factor]
                  _ = ((factor ^ k * factor) * febFactor ^ f) * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f)) := by
                          rw [Nat.mul_assoc (factor ^ k) (febFactor ^ f) factor,
                              Nat.mul_comm (febFactor ^ f) factor, ← Nat.mul_assoc (factor ^ k) factor]
                  _ = (factor ^ k * factor) * (febFactor ^ f * (PRECISION ^ (count - (k + 1)) * PRECISION ^ (febExp - f))) := by
                          rw [Nat.mul_assoc]
                  _ = (factor ^ k * factor) * (PRECISION ^ (count - (k + 1)) * (febFactor ^ f * PRECISION ^ (febExp - f))) := by
                          congr 1
                          rw [← Nat.mul_assoc (febFactor ^ f), Nat.mul_comm (febFactor ^ f) (PRECISION ^ (count - (k + 1))),
                              Nat.mul_assoc]
                  _ = ((factor ^ k * factor) * PRECISION ^ (count - (k + 1))) * (febFactor ^ f * PRECISION ^ (febExp - f)) := by
                          rw [← Nat.mul_assoc (factor ^ k * factor)]
        _ ≤ cAfterFirst * (factor ^ count * febFactor ^ febExp) :=
                Nat.mul_le_mul_left cAfterFirst (Nat.mul_le_mul hlift_k1 hlift_f)
        _ = (cAfterFirst * factor ^ count) * febFactor ^ febExp := by rw [Nat.mul_assoc]
        _ ≤ (cAfterCount * PRECISION ^ count) * febFactor ^ febExp := Nat.mul_le_mul_right _ hpow1
        _ = (cAfterCount * febFactor ^ febExp) * PRECISION ^ count := by
                rw [Nat.mul_assoc, Nat.mul_comm (PRECISION ^ count) (febFactor ^ febExp), ← Nat.mul_assoc]
        _ ≤ (cAfterComp * PRECISION ^ febExp) * PRECISION ^ count := Nat.mul_le_mul_right _ hpow2
        _ = cAfterComp * PRECISION ^ (count + febExp) := by
                rw [hP_cf, Nat.mul_assoc, Nat.mul_comm (PRECISION ^ febExp) (PRECISION ^ count)]
    have hfin_le : actualFinal ≤ cAfterComp := nat_le_of_mul_le_mul_right hfin_mul (Nat.pow_pos hP)
    dsimp [pikCeiling]; omega

end ForestRoadMath
