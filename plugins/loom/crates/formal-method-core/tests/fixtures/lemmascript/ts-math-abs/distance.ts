export function distance(a: number, b: number): number {
  //@ ensures \result >= 0
  return Math.abs(a - b);
}
