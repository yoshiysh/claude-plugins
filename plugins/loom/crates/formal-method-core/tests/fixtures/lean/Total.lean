namespace Loom

/-- `n` 個の席に 1 から順に番号を振ったときの番号の合計。 -/
def total : Nat → Nat
  | 0 => 0
  | n + 1 => total n + (n + 1)

theorem total_closed (n : Nat) : 2 * total n = n * (n + 1) := by
  induction n with
  | zero => rfl
  | succ n ih =>
    simp only [total, Nat.mul_add, ih, Nat.add_mul, Nat.mul_one, Nat.one_mul]
    omega

end Loom
