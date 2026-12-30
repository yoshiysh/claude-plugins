/** 契約:
 * //@ ensures \result > x
 */
export function jsdoc2(x: number): number {
  let y = x;
  /* //@ ensures \result > x */
  return y;
}
