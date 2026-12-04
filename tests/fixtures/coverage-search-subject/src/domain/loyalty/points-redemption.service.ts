import { PointsBalanceService } from './points-balance.service.js';

// ポイントの利用。注文金額の範囲内で、1 ポイント 1 円として支払いに充てる。
export class PointsRedemptionService {
  private static readonly MAX_RATE = 0.5;

  constructor(private readonly balance: PointsBalanceService) {}

  // 利用できる上限。注文金額の半分までとし、残高を超えない。
  redeemablePoints(memberId: string, orderAmount: number): number {
    const byAmount = Math.floor(orderAmount * PointsRedemptionService.MAX_RATE);
    return Math.min(this.balance.balanceOf(memberId), byAmount);
  }

  redeem(memberId: string, points: number, orderAmount: number): number {
    if (points > this.redeemablePoints(memberId, orderAmount)) {
      throw new Error('利用できるポイントの上限を超えています');
    }
    this.balance.use(memberId, points);
    return points;
  }
}
