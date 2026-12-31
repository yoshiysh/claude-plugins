export function late(x: number): number {
  //@ requires x >= 0
  let y = x;
  //@ ensures \result > x
  return y;
}
