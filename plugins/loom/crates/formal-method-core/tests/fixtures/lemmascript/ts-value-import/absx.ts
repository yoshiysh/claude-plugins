import { abs } from "./math";
export function absx(x: number): number {
  //@ ensures \result >= 0
  return abs(x);
}
