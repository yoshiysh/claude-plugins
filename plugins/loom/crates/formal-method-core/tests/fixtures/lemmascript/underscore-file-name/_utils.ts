export function clamp(x: number, lo: number, hi: number): number {
  //@ requires lo <= hi
  //@ ensures \result >= lo && \result <= hi
  return Math.max(lo, Math.min(x, hi));
}
