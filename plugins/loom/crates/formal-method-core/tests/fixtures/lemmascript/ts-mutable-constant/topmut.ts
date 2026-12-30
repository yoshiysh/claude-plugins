const box: number[] = [5];
box[0] = 9;
export function topmut(x: number): number {
  //@ ensures \result === 5
  let y = box[0];
  return y;
}
