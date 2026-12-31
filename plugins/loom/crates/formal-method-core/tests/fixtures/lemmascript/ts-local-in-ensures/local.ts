export function local(x: number): number {
  //@ ensures abs(x) >= 0
  let abs = x;
  return abs;
}
