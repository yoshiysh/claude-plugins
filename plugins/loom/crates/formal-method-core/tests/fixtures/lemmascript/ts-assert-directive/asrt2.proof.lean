import «asrt2.def»
theorem asrt2_eq (x : Int) : asrt2 x = (pure x : Option Int) := by
  unfold asrt2
  simp [assertGadget]
open scoped Std.WP Lean.Order in
theorem asrt2.spec : method_contract% asrt2 := by
  intro x
  rw [asrt2_eq]
  exact Std.WP.Triple.pure _ (by simp [Named.mk])
