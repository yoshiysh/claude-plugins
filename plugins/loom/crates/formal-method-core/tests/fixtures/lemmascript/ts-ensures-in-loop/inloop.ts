export function inloop(x: number): number {
  //@ requires x >= 0
  let i = 0;
  while (i < x) {
    //@ invariant i <= x
    //@ decreases x - i
    //@ ensures \result > x
    i = i + 1;
  }
  return i;
}
