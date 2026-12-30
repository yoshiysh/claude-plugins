export function asrt2(x: number): number {
  //@ ensures \result === x
  let y = x;
  //@ assert false
  return y;
}
