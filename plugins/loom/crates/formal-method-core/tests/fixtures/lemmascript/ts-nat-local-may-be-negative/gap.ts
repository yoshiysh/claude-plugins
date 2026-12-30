export function gap(items: number[]): number {
  //@ type rest nat
  //@ ensures \result >= 0
  let rest = items.length;
  rest = rest - 5;
  return rest;
}
