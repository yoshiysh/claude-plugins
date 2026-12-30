export function abs(x: number): number {
  //@ ensures \result >= 0
  return x < 0 ? -x : x;
}
