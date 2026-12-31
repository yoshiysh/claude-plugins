const box: number[] = [5];
export function poke(): void { box[0] = 9; }
export function vermut(x: number): number {
  //@ verify
  //@ ensures \result === 5
  let y = box[0];
  return y;
}
