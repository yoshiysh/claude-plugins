import { ext } from "ext";
//@ autohavoc
export function ah2(a: number[]): number {
  //@ requires a.length === 1 && a[0] === 5
  //@ ensures \result === 5
  ext.mutate(a);
  return a[0];
}
