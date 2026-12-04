import { StockService } from './stock.service.js';

export interface Reservation {
  orderId: string;
  productId: string;
  quantity: number;
  state: 'reserved' | 'committed' | 'released';
}

// 注文に対して在庫を確保する。確保した分は他の注文に回らないよう、
// 在庫数とは別に確保済みの記録を持つ。出荷で確定し、取り消しで解放する。
export class ReservationService {
  private readonly reservations: Reservation[] = [];

  constructor(private readonly stock: StockService) {}

  reserve(orderId: string, lines: { productId: string; quantity: number }[]): boolean {
    for (const line of lines) {
      if (this.availableQuantity(line.productId) < line.quantity) return false;
    }
    for (const line of lines) {
      this.reservations.push({ orderId, ...line, state: 'reserved' });
    }
    return true;
  }

  commit(orderId: string): void {
    for (const r of this.reservationsOf(orderId)) {
      if (r.state !== 'reserved') continue;
      this.stock.decrease(r.productId, r.quantity);
      r.state = 'committed';
    }
  }

  release(orderId: string): void {
    for (const r of this.reservationsOf(orderId)) {
      if (r.state === 'reserved') r.state = 'released';
    }
  }

  // 確保に回せる数 = 在庫数 - 確保済み（未確定）の数。
  availableQuantity(productId: string): number {
    const held = this.reservations
      .filter((r) => r.productId === productId && r.state === 'reserved')
      .reduce((sum, r) => sum + r.quantity, 0);
    return this.stock.quantityOf(productId) - held;
  }

  private reservationsOf(orderId: string): Reservation[] {
    return this.reservations.filter((r) => r.orderId === orderId);
  }
}
