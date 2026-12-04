export interface Coupon {
  code: string;
  kind: 'rate' | 'fixed';
  value: number;
  minSubtotal: number;
  expiresAt: string;
}

export interface CouponResult {
  applied: boolean;
  discount: number;
  reason?: string;
}

// クーポンの適用。条件を満たす場合だけ割引額を決める。
export class CouponBook {
  private readonly coupons = new Map<string, Coupon>();

  registerCoupon(coupon: Coupon): void {
    this.coupons.set(coupon.code, coupon);
  }

  apply(code: string, subtotal: number, now = new Date()): CouponResult {
    const coupon = this.coupons.get(code);
    if (!coupon) return { applied: false, discount: 0, reason: 'クーポンが見つかりません' };
    if (now > new Date(coupon.expiresAt)) {
      return { applied: false, discount: 0, reason: '有効期限が切れています' };
    }
    if (subtotal < coupon.minSubtotal) {
      return { applied: false, discount: 0, reason: '対象金額に届いていません' };
    }
    const discount =
      coupon.kind === 'rate' ? Math.floor(subtotal * coupon.value) : coupon.value;
    return { applied: true, discount: Math.min(discount, subtotal) };
  }
}
