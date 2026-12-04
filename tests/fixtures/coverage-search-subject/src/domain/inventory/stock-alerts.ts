import { StockService } from './stock.service.js';

export interface StockAlert {
  productId: string;
  quantity: number;
  threshold: number;
}

// 在庫僅少の通知。しきい値を下回った商品を検出して知らせる対象にする。
export class StockAlertService {
  private static readonly DEFAULT_THRESHOLD = 5;

  constructor(private readonly stock: StockService) {}

  findLowStock(threshold = StockAlertService.DEFAULT_THRESHOLD): StockAlert[] {
    return this.stock
      .productIds()
      .map((productId) => ({ productId, quantity: this.stock.quantityOf(productId), threshold }))
      .filter((a) => a.quantity <= a.threshold)
      .sort((a, b) => a.quantity - b.quantity);
  }
}
