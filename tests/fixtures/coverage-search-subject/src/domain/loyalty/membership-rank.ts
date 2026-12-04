export type MembershipRank = 'standard' | 'silver' | 'gold';

// 会員ランクの管理。年間購入金額のしきい値でランクを決める。
export class MembershipRankService {
  private static readonly SILVER_THRESHOLD = 100000;
  private static readonly GOLD_THRESHOLD = 300000;

  rankFor(annualSpend: number): MembershipRank {
    if (annualSpend >= MembershipRankService.GOLD_THRESHOLD) return 'gold';
    if (annualSpend >= MembershipRankService.SILVER_THRESHOLD) return 'silver';
    return 'standard';
  }

  nextRankThreshold(annualSpend: number): number | null {
    const rank = this.rankFor(annualSpend);
    if (rank === 'standard') return MembershipRankService.SILVER_THRESHOLD;
    if (rank === 'silver') return MembershipRankService.GOLD_THRESHOLD;
    return null;
  }
}
