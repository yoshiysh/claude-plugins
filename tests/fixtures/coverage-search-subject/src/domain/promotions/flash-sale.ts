export interface FlashSale {
  productId: string;
  salePrice: number;
  startAt: string;
  endAt: string;
  stockLimit: number;
  sold: number;
}

// 期間限定セールの管理。短い期間と数量の上限を持ち、売れた数を数える。
export class FlashSaleService {
  private readonly sales = new Map<string, FlashSale>();

  startSale(sale: FlashSale): void {
    this.sales.set(sale.productId, sale);
  }

  currentSale(productId: string, now = new Date()): FlashSale | null {
    const sale = this.sales.get(productId);
    if (!sale) return null;
    if (now < new Date(sale.startAt) || now > new Date(sale.endAt)) return null;
    if (sale.sold >= sale.stockLimit) return null;
    return sale;
  }

  recordPurchase(productId: string, quantity: number): void {
    const sale = this.sales.get(productId);
    if (sale) sale.sold += quantity;
  }

  remaining(productId: string): number {
    const sale = this.sales.get(productId);
    return sale ? Math.max(0, sale.stockLimit - sale.sold) : 0;
  }
}
