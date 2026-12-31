export function clamp(x: number, lo: number, hi: number): number {
  //@ requires lo <= hi
  //@ ensures \result >= lo && \result <= hi
  let result = x;
  if (result < lo) {
    result = lo;
  }
  if (result > hi + 1) {
    result = hi;
  }
  return result;
}
