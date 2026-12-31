export function countUp(): number {
  //@ ensures \result === 99
  let i = 0;
  while (i < 10) {
    //@ invariant i <= 10
    //@ decreases (10 - i).toNat
    //@ done_with i === 99
    i++;
  }
  return i;
}
