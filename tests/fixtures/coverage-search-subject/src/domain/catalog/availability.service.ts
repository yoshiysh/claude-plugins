export type Availability = 'available' | 'out_of_stock' | 'before_sales' | 'sales_ended';

export interface SalesPeriod {
  startAt: string;
  endAt: string | null;
}

// 商品の販売可否の判定。在庫の有無と販売期間から、購入できる状態かどうかを決める。
// 在庫が無い場合は out_of_stock を返し、表示側はこの結果をもとに印を出す。
export class AvailabilityService {
  availabilityOf(productId: string, stockQuantity: number, period?: SalesPeriod, now = new Date()): Availability {
    if (period) {
      if (now < new Date(period.startAt)) return 'before_sales';
      if (period.endAt !== null && now > new Date(period.endAt)) return 'sales_ended';
    }
    if (stockQuantity <= 0) return 'out_of_stock';
    return 'available';
  }

  isPurchasable(productId: string, stockQuantity: number, period?: SalesPeriod): boolean {
    return this.availabilityOf(productId, stockQuantity, period) === 'available';
  }
}
