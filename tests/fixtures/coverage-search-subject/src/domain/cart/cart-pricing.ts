export interface PricedLine {
  unitPrice: number;
  quantity: number;
}

export interface CartTotals {
  subtotal: number;
  discount: number;
  shippingFee: number;
  total: number;
}

// カートの金額計算。小計、割引、送料、合計を決める。
export class CartPricing {
  private static readonly FREE_SHIPPING_THRESHOLD = 5000;
  private static readonly SHIPPING_FEE = 550;

  totals(lines: PricedLine[], discount = 0): CartTotals {
    const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
    const afterDiscount = Math.max(0, subtotal - discount);
    const shippingFee =
      afterDiscount === 0 || afterDiscount >= CartPricing.FREE_SHIPPING_THRESHOLD
        ? 0
        : CartPricing.SHIPPING_FEE;
    return { subtotal, discount, shippingFee, total: afterDiscount + shippingFee };
  }
}
