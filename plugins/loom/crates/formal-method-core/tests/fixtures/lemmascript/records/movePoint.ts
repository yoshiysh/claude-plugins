interface Point {
  x: number;
  y: number;
  visible: boolean;
}

type Path = { points: Point[]; name: string };

export function movePoint(p: Point, dx: number): Point {
  //@ ensures \result.x === p.x + dx && \result.y === p.y
  //@ ensures \result.visible === p.visible
  return { y: p.y, x: p.x + dx, visible: p.visible };
}

export function firstX(path: Path): number {
  //@ requires path.points.length > 0
  //@ ensures \result === path.points[0].x
  return path.points[0].x;
}
