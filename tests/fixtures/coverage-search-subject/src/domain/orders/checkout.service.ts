import { CartService } from '../cart/cart.service.js';
import { OrderService, type Order } from './order.service.js';

export interface StockReserver {
  reserve(orderId: string, lines: { productId: string; quantity: number }[]): boolean;
}

export interface PaymentCharger {
  charge(memberId: string, amount: number): boolean;
}

// 購入手続き。在庫の確保、支払い、注文の成立を一続きで行う。
export class CheckoutService {
  constructor(
    private readonly carts: CartService,
    private readonly orders: OrderService,
    private readonly stock: StockReserver,
    private readonly payments: PaymentCharger,
    private readonly priceOf: (productId: string) => number,
  ) {}

  checkout(memberId: string): Order {
    const cart = this.carts.getCart(memberId);
    if (cart.items.length === 0) throw new Error('買い物かごが空です');
    const lines = cart.items.map((i) => ({
      productId: i.productId,
      unitPrice: this.priceOf(i.productId),
      quantity: i.quantity,
    }));
    const total = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
    const order = this.orders.placeOrder(memberId, lines, total);
    if (!this.stock.reserve(order.id, lines)) {
      this.orders.changeStatus(order.id, 'cancelled');
      throw new Error('在庫を確保できませんでした');
    }
    if (!this.payments.charge(memberId, total)) {
      this.orders.changeStatus(order.id, 'cancelled');
      throw new Error('支払いが完了しませんでした');
    }
    this.orders.changeStatus(order.id, 'paid');
    this.carts.clear(memberId);
    return order;
  }
}
