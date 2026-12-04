export interface OrderLine {
  productId: string;
  unitPrice: number;
  quantity: number;
}

export type OrderStatus = 'placed' | 'paid' | 'shipped' | 'delivered' | 'cancelled';

export interface Order {
  id: string;
  memberId: string;
  lines: OrderLine[];
  total: number;
  status: OrderStatus;
  placedAt: string;
}

// 注文の管理。注文の作成と状態の遷移を扱う。
export class OrderService {
  private readonly orders = new Map<string, Order>();
  private sequence = 0;

  placeOrder(memberId: string, lines: OrderLine[], total: number): Order {
    this.sequence += 1;
    const order: Order = {
      id: 'ORD-' + String(this.sequence).padStart(6, '0'),
      memberId,
      lines,
      total,
      status: 'placed',
      placedAt: new Date().toISOString(),
    };
    this.orders.set(order.id, order);
    return order;
  }

  getOrder(orderId: string): Order | null {
    return this.orders.get(orderId) ?? null;
  }

  listOrdersOf(memberId: string): Order[] {
    return [...this.orders.values()]
      .filter((o) => o.memberId === memberId)
      .sort((a, b) => (a.placedAt < b.placedAt ? 1 : -1));
  }

  changeStatus(orderId: string, status: OrderStatus): Order {
    const order = this.orders.get(orderId);
    if (!order) throw new Error('注文が見つかりません: ' + orderId);
    order.status = status;
    return order;
  }
}
