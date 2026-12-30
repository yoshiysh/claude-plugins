const FREE_FROM = 10000;
const LIMIT = 500;

// 会員か、高額の注文は無料。それ以外は 1 割で、上限がある。
export function calcFee(amount: number, member: boolean): number {
  //@ contract 手数料は 0 以上で、上限と金額を超えない
  //@ requires amount >= 0
  //@ ensures \result >= 0 && \result <= LIMIT && \result <= amount
  //@ ensures member ==> \result === 0
  if (member || amount >= FREE_FROM) return 0;
  const fee = Math.floor(amount / 10); // 端数は切り捨てる
  return fee > LIMIT ? LIMIT : fee;
}
