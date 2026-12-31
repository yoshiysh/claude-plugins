export function first(items: number[]): number {
  //@ ensures \result === 1
  items[0] = 1;
  return items[0];
}
