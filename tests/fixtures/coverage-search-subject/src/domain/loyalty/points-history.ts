import { PointsBalanceService, type PointsLedgerEntry } from './points-balance.service.js';

// ポイント履歴の参照。台帳の出入りを新しい順に返す。
export class PointsHistory {
  constructor(private readonly balance: PointsBalanceService) {}

  listFor(memberId: string): PointsLedgerEntry[] {
    return this.balance
      .entriesOf(memberId)
      .slice()
      .sort((a, b) => (a.at < b.at ? 1 : -1));
  }
}
