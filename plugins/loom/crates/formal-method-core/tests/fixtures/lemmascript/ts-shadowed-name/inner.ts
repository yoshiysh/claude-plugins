export function inner(x: number): number {
  //@ ensures \result === \result
  if (x > 0) {
    const x = 1;
    return x;
  }
  return x;
}
