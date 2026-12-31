export function calcShipping(total: number): number {
  //@ contract 50 ドル以上は送料無料、50 ドル未満は送料 5 ドル
  //@ requires total >= 0
  //@ ensures total >= 50 ==> \result === 0
  //@ ensures total < 50 ==> \result === 5
  if (total >= 50) return 0;
  return 5;
}

// 呼び出し元の仕様抜け: クーポン値引き前の subtotal をそのまま calcShipping に渡している
export function checkoutShipping(subtotal: number, discount: number): number {
  return calcShipping(subtotal);
}
