export function natabs(x: number): number {
  //@ ensures \result >= 0
  let r = (x as any).natAbs;
  return r;
}
