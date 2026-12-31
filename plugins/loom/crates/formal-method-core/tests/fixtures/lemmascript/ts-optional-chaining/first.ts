export function first(a: number[]): number {
  //@ ensures \result === a[0]
  return a?.[0];
}
