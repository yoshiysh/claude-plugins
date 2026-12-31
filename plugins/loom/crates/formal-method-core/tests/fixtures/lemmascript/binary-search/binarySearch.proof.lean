import «binarySearch.def»

set_option velvet.semantics.termination "total"

theorem sortedFrom_step (arr : Array Int) (i : Nat) (h : i + 1 < arr.size)
    (hs : Pure.sortedFrom arr i = true) :
    arr[i]! ≤ arr[i + 1]! ∧ Pure.sortedFrom arr (i + 1) = true := by
  rw [Pure.sortedFrom, if_neg (by omega)] at hs
  simpa using hs

theorem sortedFrom_suffix (arr : Array Int) (i j : Nat) (hij : i ≤ j)
    (hs : Pure.sortedFrom arr i = true) : Pure.sortedFrom arr j = true := by
  induction j, hij using Nat.le_induction with
  | base => exact hs
  | succ n _ ih =>
    by_cases hsz : n + 1 < arr.size
    · exact (sortedFrom_step arr n hsz ih).2
    · rw [Pure.sortedFrom, if_pos (by omega)]

theorem sorted_mono (arr : Array Int) (hs : Pure.sorted arr = true) (i j : Nat)
    (hij : i ≤ j) : j < arr.size → arr[i]! ≤ arr[j]! := by
  induction j, hij using Nat.le_induction with
  | base => intro _; exact le_refl _
  | succ n _ ih =>
    intro hlt
    have h1 : arr[i]! ≤ arr[n]! := ih (by omega)
    have h2 : arr[n]! ≤ arr[n + 1]! :=
      (sortedFrom_step arr n hlt (sortedFrom_suffix arr 0 n (Nat.zero_le n) hs)).1
    exact le_trans h1 h2

prove_correct sortedFrom by
  velvet_vcgen [sortedFrom] with finish

prove_correct sorted by
  velvet_vcgen [sorted] with finish

-- The two interesting VCs are the halving steps: discarding a half is sound only
-- because sortedness is monotone (`sorted_mono`, proved from
-- the adjacent-pair definition compiled out of the TypeScript). The rest is
-- arithmetic and is discharged inside VC generation. In the explicit halving
-- proofs, clear `require_1` before standalone `grind` calls to avoid expanding
-- the recursive sortedness definition.
prove_correct binarySearch by
  velvet_vcgen [binarySearch] with (expose_names; try finish)
  -- arr[mid] < target: nothing at or below mid can be target.
  · intro k hk0 hk
    have h := sorted_mono arr require_1 k.toNat ((lo + hi) / 2).toNat (by clear require_1; grind) (by clear require_1; grind)
    omega
  -- arr[mid] > target: nothing at or above mid can be target.
  · intro k hk hks
    have h := sorted_mono arr require_1 ((lo + hi) / 2).toNat k.toNat (by clear require_1; grind) (by clear require_1; grind)
    omega
