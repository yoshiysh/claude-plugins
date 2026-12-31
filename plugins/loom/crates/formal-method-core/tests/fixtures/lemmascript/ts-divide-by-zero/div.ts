export function div(x: number): number {
  //@ ensures \result === 0
  let y = Math.floor(x / 0);
  return y;
}
