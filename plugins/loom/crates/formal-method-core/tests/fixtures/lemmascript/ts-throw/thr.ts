export function thr(x: number): number {
  //@ ensures \result === x
  if (x > 3) { throw new Error("x"); }
  return x;
}
