export function loopForever(): number {
  //@ ensures \result === 99
  let i = 0;
  while (i < 10) {
    //@ invariant i === 0
    //@ decreases (10 - i).toNat
    i = 0;
  }
  return i;
}
