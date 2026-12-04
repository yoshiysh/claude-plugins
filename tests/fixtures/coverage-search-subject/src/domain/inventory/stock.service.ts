// 在庫数の管理。商品ごとの現在の在庫数を保持し、入庫と出庫で増減する。
export class StockService {
  private readonly quantities = new Map<string, number>();

  quantityOf(productId: string): number {
    return this.quantities.get(productId) ?? 0;
  }

  increase(productId: string, quantity: number): number {
    const next = this.quantityOf(productId) + quantity;
    this.quantities.set(productId, next);
    return next;
  }

  decrease(productId: string, quantity: number): number {
    const current = this.quantityOf(productId);
    if (current < quantity) throw new Error('在庫が不足しています: ' + productId);
    const next = current - quantity;
    this.quantities.set(productId, next);
    return next;
  }

  productIds(): string[] {
    return [...this.quantities.keys()];
  }
}
