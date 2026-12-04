import { PointsBalanceService } from './points-balance.service.js';

export interface ExpirationLot {
  memberId: string;
  points: number;
  expiresAt: string;
}

// 有効期限を過ぎたポイントの消滅処理。期限の到来した分を残高から差し引く。
// 定期実行からは expireDuePoints だけが呼ばれ、対象の抽出もここで行う。
export class PointsExpirationService {
  constructor(private readonly balance: PointsBalanceService) {}

  // 期限切れが近い順に対象を並べて返す。
  findDuePoints(lots: ExpirationLot[], now = new Date()): ExpirationLot[] {
    return lots
      .filter((lot) => lot.points > 0 && new Date(lot.expiresAt) <= now)
      .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1));
  }

  // 期限を過ぎた分を消滅させ、消滅した合計を返す。
  expireDuePoints(lots: ExpirationLot[], now = new Date()): number {
    let expiredTotal = 0;
    for (const lot of this.findDuePoints(lots, now)) {
      this.balance.deduct(lot.memberId, lot.points, 'expiration');
      expiredTotal += lot.points;
    }
    return expiredTotal;
  }
}
