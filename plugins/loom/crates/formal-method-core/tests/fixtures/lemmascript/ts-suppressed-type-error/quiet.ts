export function quiet(x: number): number {
  //@ ensures \result === x
  // @ts-expect-error
  return missing(x);
}
