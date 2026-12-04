export interface Supplier {
  id: string;
  name: string;
  leadTimeDays: number;
}

// 仕入先の管理。商品と仕入先の対応と、納品までの日数を保持する。
export class SupplierDirectory {
  private readonly suppliers = new Map<string, Supplier>();
  private readonly productSupplier = new Map<string, string>();

  registerSupplier(supplier: Supplier): void {
    this.suppliers.set(supplier.id, supplier);
  }

  assign(productId: string, supplierId: string): void {
    if (!this.suppliers.has(supplierId)) {
      throw new Error('仕入先が見つかりません: ' + supplierId);
    }
    this.productSupplier.set(productId, supplierId);
  }

  supplierFor(productId: string): Supplier | null {
    const id = this.productSupplier.get(productId);
    return id ? (this.suppliers.get(id) ?? null) : null;
  }

  listSuppliers(): Supplier[] {
    return [...this.suppliers.values()];
  }
}
