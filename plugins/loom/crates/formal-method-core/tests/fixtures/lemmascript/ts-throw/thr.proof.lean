import «thr.def»
theorem thr_eq (x : Int) : thr x = (pure x : Option Int) := by
  unfold thr
  by_cases h : x > 3 <;> simp [h, assertGadget]
open scoped Std.WP Lean.Order in
theorem thr.spec : method_contract% thr := by
  intro x
  rw [thr_eq]
  exact Std.WP.Triple.pure _ (by simp [Named.mk])
