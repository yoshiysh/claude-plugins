const OFFSET = -5;
const LABEL = "vip";

export function floorHalf(x: number): number {
  return Math.floor(x / 2);
}

export function truncHalf(x: number): number {
  return Math.trunc(x / 2);
}

export function remainder(x: number): number {
  return x % 3;
}

export function subtract(a: number, b: number, c: number): number {
  return a - (b - c) - 1;
}

export function smaller(a: number, b: number): number {
  return Math.min(a, b) * 2 + Math.max(a, b);
}

export function sameLabel(label: string): boolean {
  return label === LABEL && !(label !== "vip");
}

/** node で実行しても true になる。 */
export function arithmetic(): boolean {
  //@ ensures \result === true
  //@ ensures Math.floor(-7 / 2) === -4 && Math.trunc(-7 / 2) === -3 && -7 % 3 === -1
  //@ ensures sameLabel("vip") <==> true
  return floorHalf(-7) === -4 && truncHalf(-7) === -3 && remainder(-7) === -1
    && floorHalf(7) === 3 && truncHalf(7) === 3 && remainder(7) === 1
    && subtract(10, 3, 5) === 11 && smaller(-2, -7) === -16 && -OFFSET === 5
    && sameLabel("vip") && !sameLabel("VIP") && (OFFSET < 0 ? 1 : 2) <= 1;
}
