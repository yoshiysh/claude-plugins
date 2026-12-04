export interface PackagingPlan {
  boxSize: 'S' | 'M' | 'L';
  cushioning: boolean;
  fragileLabel: boolean;
}

// 梱包の指定。商品の大きさと壊れやすさから、箱の大きさと緩衝材の要否を決める。
// 商品そのものを包む見た目の指定ではなく、輸送に耐えるための指定を扱う。
export class PackagingPlanner {
  planFor(items: { volumeLiters: number; fragile: boolean }[]): PackagingPlan {
    const totalVolume = items.reduce((sum, i) => sum + i.volumeLiters, 0);
    const boxSize = totalVolume <= 10 ? 'S' : totalVolume <= 30 ? 'M' : 'L';
    const fragileLabel = items.some((i) => i.fragile);
    return { boxSize, cushioning: fragileLabel || boxSize === 'L', fragileLabel };
  }
}
