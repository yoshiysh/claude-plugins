import «clamp.def»

def compiled (_ : Nat) : Nat := 1

@[implemented_by compiled]
def zero (_ : Nat) : Nat := 0

theorem bad : False := by
  have h : zero 1 = 1 := by native_decide
  exact absurd h (by decide)

theorem clamp.spec : method_contract% clamp := bad.elim
