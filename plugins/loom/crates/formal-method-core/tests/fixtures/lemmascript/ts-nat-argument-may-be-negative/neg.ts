export function h(n: number): number {
  //@ type n nat
  //@ ensures \result === n
  return n;
}
export function neg(x: number): number {
  //@ requires x === -3
  //@ ensures \result === 0
  let y = h(x);
  return y;
}
