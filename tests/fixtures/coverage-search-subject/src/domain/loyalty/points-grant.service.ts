import { PointsBalanceService } from './points-balance.service.js';
import { MembershipRankService } from './membership-rank.js';

// ポイントの付与。購入金額と会員ランクから付与数を決める。
export class PointsGrantService {
  constructor(
    private readonly balance: PointsBalanceService,
    private readonly ranks: MembershipRankService,
  ) {}

  grantRateForRank(rank: string): number {
    switch (rank) {
      case 'gold':
        return 0.05;
      case 'silver':
        return 0.03;
      default:
        return 0.01;
    }
  }

  grantForPurchase(memberId: string, purchaseAmount: number, annualSpend: number): number {
    const rank = this.ranks.rankFor(annualSpend);
    const points = Math.floor(purchaseAmount * this.grantRateForRank(rank));
    if (points > 0) this.balance.grant(memberId, points);
    return points;
  }
}
