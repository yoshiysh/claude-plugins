import { OrderService, type Order } from './order.service.js';

export interface CancellationResult {
  order: Order;
  refundRequired: boolean;
}

// 注文のキャンセル。出荷前であれば取り消しでき、支払い済みなら返金が必要になる。
export class OrderCancellation {
  constructor(private readonly orders: OrderService) {}

  cancel(orderId: string): CancellationResult {
    const order = this.orders.getOrder(orderId);
    if (!order) throw new Error('注文が見つかりません: ' + orderId);
    if (order.status === 'shipped' || order.status === 'delivered') {
      throw new Error('出荷済みの注文は取り消せません');
    }
    const refundRequired = order.status === 'paid';
    const cancelled = this.orders.changeStatus(orderId, 'cancelled');
    return { order: cancelled, refundRequired };
  }
}
