/-
  ForestRoadMath.AxiomCheck
  Mechanically audits the complete axiom footprint of EVERY public theorem across all four
  ForestRoadMath modules. Verified in CI and by `formal/lean/check-provenance.mjs` to allow
  ONLY Lean 4's standard foundational axioms (`propext`, `Classical.choice`, `Quot.sound`)
  and reject `sorryAx` or any custom `axiom`.
-/

import ForestRoadMath

-- MulDiv (41 theorems)
#print axioms ForestRoadMath.nat_le_of_mul_le_mul_right
#print axioms ForestRoadMath.nat_div_le_div_right
#print axioms ForestRoadMath.nat_div_le_div_left
#print axioms ForestRoadMath.precision_pos
#print axioms ForestRoadMath.ceilDiv_eq_floor_add_ite
#print axioms ForestRoadMath.mulDivCeil_eq_ceilDiv
#print axioms ForestRoadMath.mulDivCeil_eq_floor_add_ite
#print axioms ForestRoadMath.mulDivFloor_le_mulDivCeil
#print axioms ForestRoadMath.mulDivCeil_sub_mulDivFloor_le_one
#print axioms ForestRoadMath.mulDivCeil_le_mulDivFloor_add_one
#print axioms ForestRoadMath.ceilDiv_le_div_add_one
#print axioms ForestRoadMath.div_le_ceilDiv
#print axioms ForestRoadMath.mulDivFloor_mono_left
#print axioms ForestRoadMath.mulDivFloor_mono_right
#print axioms ForestRoadMath.mulDivCeil_mono_left
#print axioms ForestRoadMath.mulDivCeil_mono_right
#print axioms ForestRoadMath.ceilDiv_mono
#print axioms ForestRoadMath.mulDivFloor_anti_denom
#print axioms ForestRoadMath.mulDivFloor_mul_le
#print axioms ForestRoadMath.le_mulDivCeil_mul
#print axioms ForestRoadMath.le_ceilDiv_mul
#print axioms ForestRoadMath.mulDivFloor_le_of_mul_le
#print axioms ForestRoadMath.le_mulDivFloor_of_mul_le
#print axioms ForestRoadMath.mulDivCeil_le_of_mul_le
#print axioms ForestRoadMath.le_mulDivCeil_of_le_mul
#print axioms ForestRoadMath.ceilDiv_le_of_le_mul
#print axioms ForestRoadMath.floor_add_sub_floor_le_ceil
#print axioms ForestRoadMath.nested_floor_migration_bound
#print axioms ForestRoadMath.add_div_le_div_add
#print axioms ForestRoadMath.ceilDiv_add_le_add_ceilDiv
#print axioms ForestRoadMath.div_le_ceilDiv_sub_ceilDiv
#print axioms ForestRoadMath.list_sum_div_le_div_sum
#print axioms ForestRoadMath.le_mulUp_mul
#print axioms ForestRoadMath.mulUp_comp_bound
#print axioms ForestRoadMath.mulUp_precision_bound
#print axioms ForestRoadMath.mulUp_reassoc_bound
#print axioms ForestRoadMath.mulDivFloor_le_mulUp_of_factor_ge
#print axioms ForestRoadMath.mod_mersenne_fold
#print axioms ForestRoadMath.mulmod_mersenne_exact
#print axioms ForestRoadMath.mulmod_mersenne_no_overflow
#print axioms ForestRoadMath.mulmod_mersenne_single_sub

-- AccrualCeiling (18 theorems)
#print axioms ForestRoadMath.yearDaysBefore_succ
#print axioms ForestRoadMath.yearDaysBefore_mono
#print axioms ForestRoadMath.yearDaysBefore_diff_ge
#print axioms ForestRoadMath.dayOfYear_lt_yearLen
#print axioms ForestRoadMath.year_le_of_gregorianDay_le
#print axioms ForestRoadMath.us30360_feb_two_day_excess_exact
#print axioms ForestRoadMath.us30360_feb_two_day_excess_attained
#print axioms ForestRoadMath.us30360Seconds_bilinear_two_day_bound
#print axioms ForestRoadMath.accrualIndex_closeSegment_exact
#print axioms ForestRoadMath.powMulUp_sound
#print axioms ForestRoadMath.powMulUp_mono_ceiling
#print axioms ForestRoadMath.migration_first_period_bound
#print axioms ForestRoadMath.single_simple_step_le_factor
#print axioms ForestRoadMath.single_compounded_step_le_factor
#print axioms ForestRoadMath.stepFactor_mul_febFactor_dominates
#print axioms ForestRoadMath.foldActualPik_rational_bound
#print axioms ForestRoadMath.precision_le_stepFactor
#print axioms ForestRoadMath.pik_ceiling_sound

-- VaultFeeHWM (14 theorems)
#print axioms ForestRoadMath.fee_bps_denom_pos
#print axioms ForestRoadMath.fee_zero_at_or_below_hurdle
#print axioms ForestRoadMath.fee_depositor_favorable_bps
#print axioms ForestRoadMath.feeShares_depositor_favorable
#print axioms ForestRoadMath.vaultFee_one_wei_rounding_bound
#print axioms ForestRoadMath.adjustForAssetFlow_deposit_bounds
#print axioms ForestRoadMath.no_spurious_fee_after_deposit
#print axioms ForestRoadMath.adjustForAssetFlow_withdraw_bounds
#print axioms ForestRoadMath.adjustForAssetFlow_withdraw_never_lowers_hwm
#print axioms ForestRoadMath.lossProtectionSync_hurdle_conservation
#print axioms ForestRoadMath.no_double_charge_on_watermarked_gains
#print axioms ForestRoadMath.nonDeposit_op_never_lowers_hwm
#print axioms ForestRoadMath.multi_step_nonDeposit_trace_hwm_monotone
#print axioms ForestRoadMath.deposit_and_sync_dollar_hurdle_step

-- YieldNetworkAccounting (16 theorems)
#print axioms ForestRoadMath.yn_wad_pos
#print axioms ForestRoadMath.yn_share_unit_pos
#print axioms ForestRoadMath.yn_usdc_to_wad_pos
#print axioms ForestRoadMath.yn_denom_pos
#print axioms ForestRoadMath.weightedFloorBpsSec_monotone
#print axioms ForestRoadMath.floorFactorAt_eq_mulDiv
#print axioms ForestRoadMath.floorFactorAt_monotone
#print axioms ForestRoadMath.floorFactorAt_le_max
#print axioms ForestRoadMath.simulate_eq_checkpoint
#print axioms ForestRoadMath.checkpoint_idempotent
#print axioms ForestRoadMath.multi_user_product_identity
#print axioms ForestRoadMath.multi_user_floor_conservation
#print axioms ForestRoadMath.multi_user_reserved_upper_bounds_all_owed
#print axioms ForestRoadMath.escrow_solvency_arbitrary_claim_order
#print axioms ForestRoadMath.full_exit_retire_conserves_shortfall_exact
#print axioms ForestRoadMath.partial_exit_retire_positive_preserves_unpaid_exact
