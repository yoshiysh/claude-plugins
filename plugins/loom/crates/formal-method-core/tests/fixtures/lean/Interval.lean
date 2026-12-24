namespace Loom

/-- 区間 `[a, b)` に掛かる費用の合計。 -/
def cost (f : Nat → Nat) (a : Nat) : Nat → Nat
  | 0 => 0
  | len + 1 => cost f a len + f (a + len)

theorem cost_append (f : Nat → Nat) (a m n : Nat) :
    cost f a (m + n) = cost f a m + cost f (a + m) n := by
  induction n with
  | zero => rfl
  | succ n ih => rw [← Nat.add_assoc, cost, cost, ih, Nat.add_assoc, Nat.add_assoc]

/-- 隣り合う 2 つの区間の上界を足すと、つないだ区間の上界になる。 -/
theorem bounds_compose (f : Nat → Nat) (a m n x y : Nat)
    (left : cost f a m ≤ x) (right : cost f (a + m) n ≤ y) :
    cost f a (m + n) ≤ x + y := by
  rw [cost_append]
  exact Nat.add_le_add left right

end Loom
