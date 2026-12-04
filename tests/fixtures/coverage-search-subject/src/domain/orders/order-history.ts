import { OrderService, type Order, type OrderLine } from './order.service.js';

// 注文履歴の参照。過去の注文の一覧と、再注文のための明細の取り出しを扱う。
export class OrderHistory {
  constructor(private readonly orders: OrderService) {}

  listFor(memberId: string): Order[] {
    return this.orders.listOrdersOf(memberId);
  }

  // 過去の注文から、もう一度買うための明細を返す。
  reorderLines(orderId: string): OrderLine[] {
    const order = this.orders.getOrder(orderId);
    if (!order) throw new Error('注文が見つかりません: ' + orderId);
    return order.lines.map((l) => ({ ...l }));
  }

  totalSpentBy(memberId: string): number {
    return this.listFor(memberId)
      .filter((o) => o.status !== 'cancelled')
      .reduce((sum, o) => sum + o.total, 0);
  }
}
