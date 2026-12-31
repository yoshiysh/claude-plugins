// 境界誤り（> 50）により total === 50 で送料無料にならない
export function calcShipping(total: number): number {
  //@ contract 50 ドル以上は送料無料、50 ドル未満は送料 5 ドル
  //@ requires total >= 0
  //@ ensures total >= 50 ==> \result === 0
  //@ ensures total < 50 ==> \result === 5
  if (total > 50) return 0;
  return 5;
}
