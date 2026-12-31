export function nospace(x: number): number {
  //@ requires x >= 0
  //@ensures \result > x
  //@	ensures \result > x
  return x;
}
