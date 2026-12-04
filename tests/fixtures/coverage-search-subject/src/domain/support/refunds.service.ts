export interface Refund {
  returnId: string;
  amount: number;
  state: 'requested' | 'completed';
}

// 返金の処理。受け付け済みの返品に対して返金額を決め、返金の記録を持つ。
export class RefundService {
  private readonly refunds = new Map<string, Refund>();

  refundFor(returnId: string, amount = 0): Refund {
    const existing = this.refunds.get(returnId);
    if (existing) return existing;
    const refund: Refund = { returnId, amount, state: 'requested' };
    this.refunds.set(returnId, refund);
    return refund;
  }

  complete(returnId: string): Refund {
    const refund = this.refunds.get(returnId);
    if (!refund) throw new Error('返金対象が見つかりません: ' + returnId);
    refund.state = 'completed';
    return refund;
  }
}
