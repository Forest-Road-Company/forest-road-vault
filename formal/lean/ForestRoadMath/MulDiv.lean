/-
  ForestRoadMath.MulDiv
  Exact natural-number arithmetic models of OpenZeppelin `Math.mulDiv` (Floor / Ceil),
  `Math.ceilDiv`, and `AccrualCeiling._mulUp` (at `PRECISION = 10^27`).

  All proofs use pure Lean 4.14 core (`Init` + `omega`), zero external dependencies,
  and zero `sorry` or custom axioms.
-/

namespace ForestRoadMath

/-! ### Minimal core `Nat` division/multiplication helpers (pure Lean 4.14 `Init`) -/

theorem nat_le_of_mul_le_mul_right {a b c : Nat} (h : a * c ≤ b * c) (hc : 0 < c) : a ≤ b := by
  by_cases hab : a ≤ b
  · exact hab
  · exfalso
    have hlt : b < a := Nat.lt_of_not_le hab
    have h1 : b * c + c ≤ a * c := by
      have : (b + 1) * c ≤ a * c := Nat.mul_le_mul_right c hlt
      rwa [Nat.succ_mul] at this
    omega

theorem nat_div_le_div_right {a b : Nat} (c : Nat) (h : a ≤ b) : a / c ≤ b / c := by
  by_cases hc : c = 0
  · subst hc; simp
  · have hpos : 0 < c := Nat.pos_of_ne_zero hc
    have ha : (a / c) * c ≤ a := by rw [Nat.mul_comm]; exact Nat.mul_div_le a c
    have hba : (a / c) * c ≤ b := Nat.le_trans ha h
    exact (Nat.le_div_iff_mul_le hpos).2 hba

theorem nat_div_le_div_left {a b c : Nat} (h : b ≤ c) (hb : 0 < b) : a / c ≤ a / b := by
  have hc : 0 < c := Nat.lt_of_lt_of_le hb h
  have h1 : (a / c) * c ≤ a := by rw [Nat.mul_comm]; exact Nat.mul_div_le a c
  have h2 : (a / c) * b ≤ (a / c) * c := Nat.mul_le_mul_left (a / c) h
  exact (Nat.le_div_iff_mul_le hb).2 (Nat.le_trans h2 h1)

/-! ### Exact OpenZeppelin / AccrualCeiling arithmetic definitions -/

/-- OpenZeppelin `Math.mulDiv(a, b, d, Math.Rounding.Floor)` for `d > 0`. -/
def mulDivFloor (a b d : Nat) : Nat :=
  (a * b) / d

/-- OpenZeppelin `Math.mulDiv(a, b, d, Math.Rounding.Ceil)` for `d > 0`. -/
def mulDivCeil (a b d : Nat) : Nat :=
  (a * b + d - 1) / d

/-- OpenZeppelin `Math.ceilDiv(x, d)` for `d > 0`. -/
def ceilDiv (x d : Nat) : Nat :=
  (x + d - 1) / d

/-- `AccrualCeiling.PRECISION = 1e27`. -/
def PRECISION : Nat := 10 ^ 27

/-- `AccrualCeiling._mulUp(x, y, d)` (in the non-overflowing arithmetic domain). -/
def mulUp (x y d : Nat) : Nat :=
  mulDivCeil x y d

theorem precision_pos : 0 < PRECISION := by
  decide

/-! ### Basic equivalence between `(x + d - 1) / d` and `x / d + (if x % d = 0 then 0 else 1)` -/

theorem ceilDiv_eq_floor_add_ite (x d : Nat) (hd : 0 < d) :
    ceilDiv x d = x / d + if x % d = 0 then 0 else 1 := by
  unfold ceilDiv
  have hdiv := Nat.div_add_mod x d
  have hmod := Nat.mod_lt x hd
  by_cases hr : x % d = 0
  · simp only [hr, ↓reduceIte, Nat.add_zero]
    have hx : x = d * (x / d) := by omega
    have h1 : x + d - 1 = (d - 1) + d * (x / d) := by omega
    rw [h1, Nat.add_mul_div_left _ _ hd]
    have hlt : d - 1 < d := by omega
    rw [Nat.div_eq_of_lt hlt, Nat.zero_add]
  · simp only [hr, ↓reduceIte]
    have h1 : x + d - 1 = (x % d - 1) + d * (x / d + 1) := by
      have : d * (x / d + 1) = d * (x / d) + d := Nat.mul_succ d (x / d)
      omega
    rw [h1, Nat.add_mul_div_left _ _ hd]
    have hlt : x % d - 1 < d := by omega
    rw [Nat.div_eq_of_lt hlt, Nat.zero_add]

theorem mulDivCeil_eq_ceilDiv (a b d : Nat) :
    mulDivCeil a b d = ceilDiv (a * b) d := rfl

theorem mulDivCeil_eq_floor_add_ite (a b d : Nat) (hd : 0 < d) :
    mulDivCeil a b d = mulDivFloor a b d + if (a * b) % d = 0 then 0 else 1 :=
  ceilDiv_eq_floor_add_ite (a * b) d hd

/-! ### Core ordering and 1-wei rounding gap theorems -/

theorem mulDivFloor_le_mulDivCeil (a b d : Nat) (hd : 0 < d) :
    mulDivFloor a b d ≤ mulDivCeil a b d := by
  rw [mulDivCeil_eq_floor_add_ite a b d hd]
  omega

theorem mulDivCeil_sub_mulDivFloor_le_one (a b d : Nat) (hd : 0 < d) :
    mulDivCeil a b d - mulDivFloor a b d ≤ 1 := by
  rw [mulDivCeil_eq_floor_add_ite a b d hd]
  split <;> omega

theorem mulDivCeil_le_mulDivFloor_add_one (a b d : Nat) (hd : 0 < d) :
    mulDivCeil a b d ≤ mulDivFloor a b d + 1 := by
  rw [mulDivCeil_eq_floor_add_ite a b d hd]
  split <;> omega

theorem ceilDiv_le_div_add_one (x d : Nat) (hd : 0 < d) :
    ceilDiv x d ≤ x / d + 1 := by
  rw [ceilDiv_eq_floor_add_ite x d hd]
  split <;> omega

theorem div_le_ceilDiv (x d : Nat) (hd : 0 < d) :
    x / d ≤ ceilDiv x d := by
  rw [ceilDiv_eq_floor_add_ite x d hd]
  omega

/-! ### Monotonicity -/

theorem mulDivFloor_mono_left {a1 a2 : Nat} (b d : Nat) (h : a1 ≤ a2) :
    mulDivFloor a1 b d ≤ mulDivFloor a2 b d := by
  unfold mulDivFloor
  exact nat_div_le_div_right d (Nat.mul_le_mul_right b h)

theorem mulDivFloor_mono_right (a : Nat) {b1 b2 : Nat} (d : Nat) (h : b1 ≤ b2) :
    mulDivFloor a b1 d ≤ mulDivFloor a b2 d := by
  unfold mulDivFloor
  exact nat_div_le_div_right d (Nat.mul_le_mul_left a h)

theorem mulDivCeil_mono_left {a1 a2 : Nat} (b d : Nat) (hd : 0 < d) (h : a1 ≤ a2) :
    mulDivCeil a1 b d ≤ mulDivCeil a2 b d := by
  unfold mulDivCeil
  have hmul : a1 * b ≤ a2 * b := Nat.mul_le_mul_right b h
  have hsub : a1 * b + d - 1 ≤ a2 * b + d - 1 := by omega
  exact nat_div_le_div_right d hsub

theorem mulDivCeil_mono_right (a : Nat) {b1 b2 : Nat} (d : Nat) (hd : 0 < d) (h : b1 ≤ b2) :
    mulDivCeil a b1 d ≤ mulDivCeil a b2 d := by
  unfold mulDivCeil
  have hmul : a * b1 ≤ a * b2 := Nat.mul_le_mul_left a h
  have hsub : a * b1 + d - 1 ≤ a * b2 + d - 1 := by omega
  exact nat_div_le_div_right d hsub

theorem ceilDiv_mono {x1 x2 : Nat} (d : Nat) (hd : 0 < d) (h : x1 ≤ x2) :
    ceilDiv x1 d ≤ ceilDiv x2 d := by
  unfold ceilDiv
  have hsub : x1 + d - 1 ≤ x2 + d - 1 := by omega
  exact nat_div_le_div_right d hsub

theorem mulDivFloor_anti_denom (a b : Nat) {d1 d2 : Nat} (hd1 : 0 < d1) (h : d1 ≤ d2) :
    mulDivFloor a b d2 ≤ mulDivFloor a b d1 := by
  unfold mulDivFloor
  exact nat_div_le_div_left h hd1

/-! ### Exact multiplication-division adjunctions -/

theorem mulDivFloor_mul_le (a b d : Nat) :
    mulDivFloor a b d * d ≤ a * b := by
  unfold mulDivFloor
  rw [Nat.mul_comm ((a * b) / d) d]
  exact Nat.mul_div_le (a * b) d

theorem le_mulDivCeil_mul (a b d : Nat) (hd : 0 < d) :
    a * b ≤ mulDivCeil a b d * d := by
  rw [mulDivCeil_eq_floor_add_ite a b d hd]
  have hdiv := Nat.div_add_mod (a * b) d
  have hmod := Nat.mod_lt (a * b) hd
  unfold mulDivFloor
  by_cases hr : (a * b) % d = 0
  · simp only [hr, ↓reduceIte, Nat.add_zero]
    rw [Nat.mul_comm ((a * b) / d) d]
    omega
  · simp only [hr, ↓reduceIte]
    rw [Nat.add_mul, Nat.one_mul, Nat.mul_comm ((a * b) / d) d]
    omega

theorem le_ceilDiv_mul (x d : Nat) (hd : 0 < d) :
    x ≤ ceilDiv x d * d := by
  have h := le_mulDivCeil_mul x 1 d hd
  simpa [mulDivCeil, ceilDiv] using h

theorem mulDivFloor_le_of_mul_le {a b c d : Nat} (hd : 0 < d) (h : a * b ≤ c * d) :
    mulDivFloor a b d ≤ c := by
  unfold mulDivFloor
  have h1 : (a * b) / d ≤ (c * d) / d := nat_div_le_div_right d h
  rwa [Nat.mul_div_cancel c hd] at h1

theorem le_mulDivFloor_of_mul_le {a b c d : Nat} (hd : 0 < d) (h : c * d ≤ a * b) :
    c ≤ mulDivFloor a b d := by
  unfold mulDivFloor
  exact (Nat.le_div_iff_mul_le hd).2 h

theorem mulDivCeil_le_of_mul_le {a b c d : Nat} (hd : 0 < d) (h : a * b ≤ c * d) :
    mulDivCeil a b d ≤ c := by
  unfold mulDivCeil
  have h1 : a * b + d - 1 ≤ (d - 1) + d * c := by
    rw [Nat.mul_comm d c]
    omega
  have h2 : (a * b + d - 1) / d ≤ ((d - 1) + d * c) / d := nat_div_le_div_right d h1
  rw [Nat.add_mul_div_left _ _ hd, Nat.div_eq_of_lt (by omega : d - 1 < d), Nat.zero_add] at h2
  exact h2

theorem le_mulDivCeil_of_le_mul {a b c d : Nat} (hd : 0 < d) (h : c * d ≤ a * b) :
    c ≤ mulDivCeil a b d := by
  have h1 : c ≤ mulDivFloor a b d := le_mulDivFloor_of_mul_le hd h
  exact Nat.le_trans h1 (mulDivFloor_le_mulDivCeil a b d hd)

theorem ceilDiv_le_of_le_mul {x c d : Nat} (hd : 0 < d) (h : x ≤ c * d) :
    ceilDiv x d ≤ c := by
  have := mulDivCeil_le_of_mul_le (a := x) (b := 1) (c := c) (d := d) hd (by simpa using h)
  simpa [mulDivCeil, ceilDiv] using this

/-! ### Grid / migration rounding bound: `floor((a + b) / d) - floor(a / d) <= ceil(b / d)` -/

theorem floor_add_sub_floor_le_ceil (a b d : Nat) (hd : 0 < d) :
    (a + b) / d - a / d ≤ (b + d - 1) / d := by
  have hda := Nat.div_add_mod a d
  have hma := Nat.mod_lt a hd
  have hbound : a + b ≤ d * (a / d) + (b + d - 1) := by omega
  have hdiv_le : (a + b) / d ≤ (d * (a / d) + (b + d - 1)) / d :=
    nat_div_le_div_right d hbound
  rw [Nat.mul_add_div hd, Nat.add_comm (a / d)] at hdiv_le
  exact Nat.sub_le_of_le_add hdiv_le

/-- Nested floor-then-grid migration bound matching `AccrualCeiling.sol:54-58`. -/
theorem nested_floor_migration_bound (x y d s : Nat) (hd : 0 < d) (hs : 0 < s) :
    ((x + y) / d) / s - (x / d) / s ≤ ceilDiv y (d * s) := by
  rw [Nat.div_div_eq_div_mul, Nat.div_div_eq_div_mul]
  exact floor_add_sub_floor_le_ceil x y (d * s) (Nat.mul_pos hd hs)

/-! ### Superadditivity of floor division and subadditivity of ceil division -/

theorem add_div_le_div_add (a b d : Nat) (hd : 0 < d) :
    a / d + b / d ≤ (a + b) / d := by
  have ha : (a / d) * d ≤ a := by rw [Nat.mul_comm]; exact Nat.mul_div_le a d
  have hb : (b / d) * d ≤ b := by rw [Nat.mul_comm]; exact Nat.mul_div_le b d
  have hsum : (a / d + b / d) * d ≤ a + b := by rw [Nat.add_mul]; omega
  exact (Nat.le_div_iff_mul_le hd).2 hsum

theorem ceilDiv_add_le_add_ceilDiv (a b d : Nat) (hd : 0 < d) :
    ceilDiv (a + b) d ≤ ceilDiv a d + ceilDiv b d := by
  apply ceilDiv_le_of_le_mul hd
  have ha := le_ceilDiv_mul a d hd
  have hb := le_ceilDiv_mul b d hd
  rw [Nat.add_mul]
  omega

/-- Exact lower bound on the reduction of `ceilDiv` when subtracting `b <= a`:
    `ceilDiv a d - ceilDiv (a - b) d >= b / d`. -/
theorem div_le_ceilDiv_sub_ceilDiv (a b d : Nat) (hd : 0 < d) (hba : b ≤ a) :
    b / d ≤ ceilDiv a d - ceilDiv (a - b) d := by
  have hb : (b / d) * d ≤ b := by rw [Nat.mul_comm]; exact Nat.mul_div_le b d
  have h1 : (a - b) + (b / d) * d ≤ a := by omega
  have h2 : ceilDiv ((a - b) + (b / d) * d) d ≤ ceilDiv a d := ceilDiv_mono d hd h1
  have h3 : ceilDiv ((a - b) + (b / d) * d) d = ceilDiv (a - b) d + b / d := by
    unfold ceilDiv
    have heq : (a - b) + (b / d) * d + d - 1 = ((a - b) + d - 1) + d * (b / d) := by
      rw [Nat.mul_comm (b / d) d]
      omega
    rw [heq, Nat.add_mul_div_left _ _ hd]
  omega

/-! ### Sum over finite lists: `sum (a_i / d) <= (sum a_i) / d` -/

theorem list_sum_div_le_div_sum (xs : List Nat) (d : Nat) (hd : 0 < d) :
    (xs.map (fun x => x / d)).sum ≤ xs.sum / d := by
  induction xs with
  | nil => simp
  | cons x rest ih =>
    simp only [List.map_cons, List.sum_cons]
    have h1 := add_div_le_div_add x rest.sum d hd
    omega

/-! ### Exact transitivity and compounding bounds for `mulUp` (at `PRECISION = 10^27`) -/

theorem le_mulUp_mul (x y d : Nat) (hd : 0 < d) :
    x * y ≤ mulUp x y d * d :=
  le_mulDivCeil_mul x y d hd

theorem mulUp_comp_bound (x f1 f2 p : Nat) (hp : 0 < p) :
    x * (f1 * f2) ≤ mulUp (mulUp x f1 p) f2 p * (p * p) := by
  have h1 : x * f1 ≤ mulUp x f1 p * p := le_mulUp_mul x f1 p hp
  have h2 : mulUp x f1 p * f2 ≤ mulUp (mulUp x f1 p) f2 p * p :=
    le_mulUp_mul (mulUp x f1 p) f2 p hp
  calc
    x * (f1 * f2) = (x * f1) * f2 := by rw [Nat.mul_assoc]
    _ ≤ (mulUp x f1 p * p) * f2 := Nat.mul_le_mul_right f2 h1
    _ = (mulUp x f1 p * f2) * p := by rw [Nat.mul_assoc, Nat.mul_comm p f2, ← Nat.mul_assoc]
    _ ≤ (mulUp (mulUp x f1 p) f2 p * p) * p := Nat.mul_le_mul_right p h2
    _ = mulUp (mulUp x f1 p) f2 p * (p * p) := by rw [Nat.mul_assoc]

theorem mulUp_precision_bound (x f1 f2 : Nat) :
    x * (f1 * f2) ≤ mulUp (mulUp x f1 PRECISION) f2 PRECISION * (PRECISION * PRECISION) :=
  mulUp_comp_bound x f1 f2 PRECISION precision_pos

theorem mulUp_reassoc_bound (x f1 f2 p : Nat) (hp : 0 < p) :
    x * (f1 * f2) ≤ mulUp x (mulUp f1 f2 p) p * (p * p) := by
  have h1 : f1 * f2 ≤ mulUp f1 f2 p * p := le_mulUp_mul f1 f2 p hp
  have h2 : x * mulUp f1 f2 p ≤ mulUp x (mulUp f1 f2 p) p * p :=
    le_mulUp_mul x (mulUp f1 f2 p) p hp
  calc
    x * (f1 * f2) ≤ x * (mulUp f1 f2 p * p) := Nat.mul_le_mul_left x h1
    _ = (x * mulUp f1 f2 p) * p := by rw [Nat.mul_assoc]
    _ ≤ (mulUp x (mulUp f1 f2 p) p * p) * p := Nat.mul_le_mul_right p h2
    _ = mulUp x (mulUp f1 f2 p) p * (p * p) := by rw [Nat.mul_assoc]

/-- If `xLo <= xHi` and `a * p <= f * d` (exact rational upper bound on the factor),
    then one upward `mulUp` step at precision `p` dominates one downward `mulDivFloor` step. -/
theorem mulDivFloor_le_mulUp_of_factor_ge {xLo xHi a d f p : Nat}
    (hd : 0 < d) (hp : 0 < p)
    (hx : xLo ≤ xHi) (hf : a * p ≤ f * d) :
    mulDivFloor xLo a d ≤ mulUp xHi f p := by
  have hmul : mulDivFloor xLo a d * (d * p) ≤ mulUp xHi f p * (d * p) := by
    have hfl : mulDivFloor xLo a d * d ≤ xLo * a := mulDivFloor_mul_le xLo a d
    have hup : xHi * f ≤ mulUp xHi f p * p := le_mulUp_mul xHi f p hp
    calc
      mulDivFloor xLo a d * (d * p) = (mulDivFloor xLo a d * d) * p := by rw [Nat.mul_assoc]
      _ ≤ (xLo * a) * p := Nat.mul_le_mul_right p hfl
      _ = xLo * (a * p) := by rw [Nat.mul_assoc]
      _ ≤ xHi * (f * d) := Nat.mul_le_mul hx hf
      _ = (xHi * f) * d := by rw [Nat.mul_assoc]
      _ ≤ (mulUp xHi f p * p) * d := Nat.mul_le_mul_right d hup
      _ = mulUp xHi f p * (d * p) := by rw [Nat.mul_assoc, Nat.mul_comm p d]
  exact nat_le_of_mul_le_mul_right hmul (Nat.mul_pos hd hp)

/-! ### Exact Mersenne `MULMOD(x, y, B - 1)` reduction (soundness of `tools/run-halmos-symbolic.py`) -/

/-- Exact Mersenne folding identity for any radix `B ≥ 2` (in EVM, `B = 2^256`, `M = 2^256 - 1`):
    `(q * B + r) % (B - 1) = (q + r) % (B - 1)`. -/
theorem mod_mersenne_fold (q r B : Nat) (hB : 2 ≤ B) :
    (q * B + r) % (B - 1) = (q + r) % (B - 1) := by
  have h1 : q * B + r = (q + r) + q * (B - 1) := by
    have : B = (B - 1) + 1 := by omega
    calc
      q * B + r = q * ((B - 1) + 1) + r := by rw [← this]
      _ = q * (B - 1) + q * 1 + r := by rw [Nat.mul_add]
      _ = (q + r) + q * (B - 1) := by rw [Nat.mul_one]; omega
  rw [h1, Nat.add_mul_mod_self_right]

/-- Exact 512-bit to 256-bit Mersenne `MULMOD` soundness theorem:
    for ANY `x y : Nat` and radix `B ≥ 2` (specifically `B = 2^256`),
    `(x * y) % (B - 1) = ((x * y) / B + (x * y) % B) % (B - 1)`.
    This formally validates `mulmod_mersenne_exact` in `tools/run-halmos-symbolic.py`. -/
theorem mulmod_mersenne_exact (x y B : Nat) (hB : 2 ≤ B) :
    (x * y) % (B - 1) = ((x * y) / B + (x * y) % B) % (B - 1) := by
  have hdecomp : x * y = ((x * y) / B) * B + (x * y) % B := by
    have := Nat.div_add_mod (x * y) B
    rw [Nat.mul_comm B ((x * y) / B)] at this
    exact this.symm
  calc
    (x * y) % (B - 1) = (((x * y) / B) * B + (x * y) % B) % (B - 1) :=
      congrArg (· % (B - 1)) hdecomp
    _ = ((x * y) / B + (x * y) % B) % (B - 1) :=
      mod_mersenne_fold ((x * y) / B) ((x * y) % B) B hB

/-- Non-overflowing active-bitwidth fast path for `MULMOD(x, y, B - 1)`:
    when `x * y < B - 1`, `(x * y) % (B - 1) = x * y`. -/
theorem mulmod_mersenne_no_overflow (x y B : Nat) (h : x * y < B - 1) :
    (x * y) % (B - 1) = x * y :=
  Nat.mod_eq_of_lt h

/-- Exact single-subtraction reduction for `MULMOD(x, y, B - 1)` when `x < B` and `y < B`:
    since `x * y ≤ (B - 1) * (B - 1) = (B - 2) * B + 1`, we have `hi ≤ B - 2` and `lo ≤ B - 1`,
    hence `hi + lo < 2 * (B - 1)`, so a single conditional subtraction yields `(x * y) % (B - 1)`
    bit-for-bit (`tools/run-halmos-symbolic.py:410-421`). -/
theorem mulmod_mersenne_single_sub (x y B : Nat) (hB : 2 ≤ B) (hx : x < B) (hy : y < B) :
    let hi := (x * y) / B
    let lo := (x * y) % B
    hi + lo < 2 * (B - 1) ∧
    (x * y) % (B - 1) = if hi + lo ≥ B - 1 then hi + lo - (B - 1) else hi + lo := by
  intro hi lo
  have hBpos : 0 < B := by omega
  have hlo : lo < B := Nat.mod_lt (x * y) hBpos
  have hxy_le : x * y ≤ (B - 1) * (B - 1) := Nat.mul_le_mul (by omega) (by omega)
  have hhi_le : hi ≤ B - 2 := by
    have hbound : (B - 1) * (B - 1) < (B - 1) * B := by
      have hpos : 0 < B - 1 := by omega
      exact Nat.mul_lt_mul_of_pos_left (by omega : B - 1 < B) hpos
    have hlt : x * y < (B - 1) * B := Nat.lt_of_le_of_lt hxy_le hbound
    have hdiv : hi < B - 1 := (Nat.div_lt_iff_lt_mul hBpos).2 hlt
    omega
  have hsum_lt : hi + lo < 2 * (B - 1) := by omega
  constructor
  · exact hsum_lt
  · rw [mulmod_mersenne_exact x y B hB]
    by_cases hge : hi + lo ≥ B - 1
    · rw [if_pos hge]
      have hdecomp : hi + lo = (hi + lo - (B - 1)) + 1 * (B - 1) := by omega
      have hlt2 : hi + lo - (B - 1) < B - 1 := by omega
      rw [hdecomp, Nat.add_mul_mod_self_right, Nat.mod_eq_of_lt hlt2]
      omega
    · rw [if_neg hge]
      exact Nat.mod_eq_of_lt (by omega)

end ForestRoadMath
