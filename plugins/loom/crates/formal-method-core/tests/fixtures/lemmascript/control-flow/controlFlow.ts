/** 3 だけを飛ばして数える。 */
export function countSkipping(n: number): number {
  //@ requires n >= 4
  //@ ensures \result === n - 1
  let count = 0;
  for (let i = 0; i < n; i++) {
    //@ invariant 0 <= i && i <= n
    //@ invariant count === (i > 3 ? i - 1 : i)
    //@ decreases (n - i).toNat
    if (i === 3) {
      continue;
    }
    count += 1;
  }
  return count;
}

/** 上から数えて `stop` で止まり、その前に見た個数の 2 倍を返す。 */
export function countDownTo(start: number, stop: number): number {
  //@ requires 0 <= stop && stop <= start
  //@ ensures \result === (start - stop) * 2
  let seen = 0;
  for (let i = start; i >= 0; i -= 1) {
    //@ invariant stop <= i && i <= start
    //@ invariant seen === start - i
    //@ decreases (i + 1).toNat
    //@ done_with seen === start - stop
    if (i === stop) break;
    else if (i > stop) seen++;
    else seen--;
  }
  seen *= 2;
  return seen;
}

/** node で実行しても true になる。 */
export function controlFlow(): boolean {
  //@ ensures \result === true
  const skipped = countSkipping(6);
  const doubled = countDownTo(10, 7);
  return skipped === 5 && doubled === 6;
}
