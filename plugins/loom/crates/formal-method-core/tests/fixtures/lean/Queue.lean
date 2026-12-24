namespace Loom

/-- 待ち行列の状態。`work` は残りの仕事、`retry` は残りの再試行の回数。 -/
structure Queue where
  work : Nat
  retry : Nat

/-- 仕事を 1 つ終えるか、再試行を 1 回使って仕事を 1 つ戻す。 -/
inductive Step : Queue → Queue → Prop
  | finish (w r : Nat) : Step ⟨w + 1, r⟩ ⟨w, r⟩
  | retry (w r : Nat) : Step ⟨w, r + 1⟩ ⟨w + 1, r⟩

/-- `Steps n s t`: `s` から `n` 回の遷移で `t` に着く。 -/
inductive Steps : Nat → Queue → Queue → Prop
  | refl (s : Queue) : Steps 0 s s
  | step {n : Nat} {s t u : Queue} : Step s t → Steps n t u → Steps (n + 1) s u

/-- どの遷移でも 1 以上減るポテンシャル。 -/
def potential (s : Queue) : Nat := s.work + 2 * s.retry

theorem potential_decreases {s t : Queue} (h : Step s t) : potential t < potential s := by
  cases h <;> simp only [potential] <;> omega

theorem steps_bounded {n : Nat} {s t : Queue} (h : Steps n s t) : n ≤ potential s := by
  induction h with
  | refl => exact Nat.zero_le _
  | step h _ ih => exact Nat.lt_of_le_of_lt ih (potential_decreases h)

end Loom
