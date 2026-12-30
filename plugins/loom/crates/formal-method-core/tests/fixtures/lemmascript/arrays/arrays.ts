export function pickName(names: string[], flags: boolean[], i: number): string {
  if (0 <= i && i < names.length && i < flags.length && flags[i]) return names[i];
  return "none";
}

export function cell(grid: number[][], row: number, column: number): number {
  return grid[row][column];
}

export function arrays(names: string[], flags: boolean[], grid: number[][]): boolean {
  //@ requires names.length === 2 && names[1] === "b" && flags.length === 2 && flags[1] && !flags[0]
  //@ requires grid.length === 1 && grid[0].length === 2 && grid[0][1] === 7
  //@ ensures \result === true
  //@ ensures exists(k: int, 0 <= k && k < names.length && names[k] === "b")
  return pickName(names, flags, 1) === "b" && pickName(names, flags, 0) === "none" && cell(grid, 0, 1) === 7;
}
