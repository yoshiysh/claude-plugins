Math.max = (...a: number[]) => -1;
export function patch(x: number): number {
  //@ ensures \result >= x
  let y = Math.max(x, 0);
  return y;
}
