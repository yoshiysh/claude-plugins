import { OrderService } from '../domain/orders/order.service.js';
import { CheckoutService } from '../domain/orders/checkout.service.js';
import { OrderHistory } from '../domain/orders/order-history.js';

// 注文の HTTP handler。domain の service への委譲に留める。
export class OrdersController {
  constructor(
    private readonly orders: OrderService,
    private readonly checkoutService: CheckoutService,
    private readonly history: OrderHistory,
  ) {}

  checkout(memberId: string) {
    return this.checkoutService.checkout(memberId);
  }

  getOrder(orderId: string) {
    return this.orders.getOrder(orderId);
  }

  listHistory(memberId: string) {
    return this.history.listFor(memberId);
  }
}
