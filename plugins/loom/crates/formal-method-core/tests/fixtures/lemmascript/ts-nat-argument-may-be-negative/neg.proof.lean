import «neg.def»
theorem neg_eq : neg (-3) = (pure 0 : Option Int) := by
  unfold neg
  simp [assertGadget, h, Pure.h]
open scoped Std.WP Lean.Order in
theorem neg.spec : method_contract% neg := by
  intro x
  by_cases hx : x = -3
  · subst hx
    rw [neg_eq]
    exact Std.WP.Triple.pure _ (by simp [Named.mk])
  · constructor
    intro hp
    exact absurd (by simpa [Named.mk] using hp) hx
