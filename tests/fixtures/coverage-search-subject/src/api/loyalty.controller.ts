import { PointsBalanceService } from '../domain/loyalty/points-balance.service.js';
import { PointsHistory } from '../domain/loyalty/points-history.js';
import { MembershipRankService } from '../domain/loyalty/membership-rank.js';

// ポイントの HTTP handler。domain の service への委譲に留める。
export class LoyaltyController {
  constructor(
    private readonly balance: PointsBalanceService,
    private readonly history: PointsHistory,
    private readonly ranks: MembershipRankService,
  ) {}

  getBalance(memberId: string) {
    return { memberId, balance: this.balance.balanceOf(memberId) };
  }

  listHistory(memberId: string) {
    return this.history.listFor(memberId);
  }

  getRank(memberId: string, annualSpend: number) {
    return { memberId, rank: this.ranks.rankFor(annualSpend) };
  }
}
