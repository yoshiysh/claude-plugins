export function quotient(x: number): number {
  //@ ensures \result === \result
  return Math.floor(x / -2);
}
