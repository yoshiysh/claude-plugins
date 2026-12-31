import «arrays.def»

set_option velvet.semantics.termination "total"

theorem second_is_b (names : Array String) (size : names.size = 2) (second : names[1]! = "b") :
    ∃ k : Int, (0 ≤ k ∧ k < names.size) ∧ names[k.toNat]! = "b" :=
  ⟨1, by omega, second⟩

prove_correct arrays by
  velvet_vcgen [arrays] with finish [Pure.arrays, Pure.pickName, Pure.cell, second_is_b]
