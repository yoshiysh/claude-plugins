export interface Warehouse {
  id: string;
  name: string;
  region: string;
  priority: number;
}

// 倉庫の管理。拠点の一覧と、出荷元の優先順を保持する。
export class WarehouseRegistry {
  private readonly warehouses = new Map<string, Warehouse>();

  register(warehouse: Warehouse): void {
    this.warehouses.set(warehouse.id, warehouse);
  }

  listWarehouses(): Warehouse[] {
    return [...this.warehouses.values()].sort((a, b) => a.priority - b.priority);
  }

  // 出荷元の第一候補。優先順が最も高い倉庫を返す。
  primaryWarehouse(): Warehouse | null {
    return this.listWarehouses()[0] ?? null;
  }

  warehousesIn(region: string): Warehouse[] {
    return this.listWarehouses().filter((w) => w.region === region);
  }
}
