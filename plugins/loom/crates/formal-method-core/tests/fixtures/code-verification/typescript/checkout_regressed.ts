export function calcShipping(total: number): number {
  //@ contract 50 ドル以上は送料無料、50 ドル未満は送料 5 ドル
  //@ requires total >= 0
  //@ ensures total >= 50 ==> \result === 0
  //@ ensures total < 50 ==> \result === 5
  if (total >= 50) return 0;
  return 5;
}

// 意図的な CI 回帰: discount === 0 の単体テストは通るが、値引き前金額を渡すため証明は落ちる
export function checkoutShipping(subtotal: number, discount: number): number {
  //@ contract 値引き後金額が 50 ドル以上なら送料無料、50 ドル未満なら送料 5 ドル
  //@ requires subtotal >= 0 && discount >= 0 && discount <= subtotal
  //@ ensures subtotal - discount >= 50 ==> \result === 0
  //@ ensures subtotal - discount < 50 ==> \result === 5
  return calcShipping(subtotal);
}
