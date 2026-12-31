//@ option unread-annotations off
export function off(x: number): number {
  let y = x;
  //@ ensures \result > x
  return y;
}
