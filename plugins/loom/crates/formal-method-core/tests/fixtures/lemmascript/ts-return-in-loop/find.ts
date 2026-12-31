export function find(items: number[]): number {
  //@ ensures \result >= 0
  let i = 0;
  while (i < items.length) {
    //@ invariant i >= 0
    //@ decreases items.length - i
    if (items[i] === 0) { return i; }
    i = i + 1;
  }
  return 0;
}
