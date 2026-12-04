export type PointsLedgerKind = 'grant' | 'use' | 'expiration';

export interface PointsLedgerEntry {
  memberId: string;
  delta: number;
  kind: PointsLedgerKind;
  at: string;
}

// ポイント残高の管理。付与・利用・消滅の出入りを台帳に記録し、残高を導く。
export class PointsBalanceService {
  private readonly ledger: PointsLedgerEntry[] = [];

  balanceOf(memberId: string): number {
    return this.ledger
      .filter((e) => e.memberId === memberId)
      .reduce((sum, e) => sum + e.delta, 0);
  }

  grant(memberId: string, points: number): void {
    this.append(memberId, points, 'grant');
  }

  use(memberId: string, points: number): void {
    if (this.balanceOf(memberId) < points) {
      throw new Error('ポイント残高が不足しています');
    }
    this.append(memberId, -points, 'use');
  }

  deduct(memberId: string, points: number, kind: PointsLedgerKind): void {
    this.append(memberId, -points, kind);
  }

  entriesOf(memberId: string): PointsLedgerEntry[] {
    return this.ledger.filter((e) => e.memberId === memberId);
  }

  private append(memberId: string, delta: number, kind: PointsLedgerKind): void {
    this.ledger.push({ memberId, delta, kind, at: new Date().toISOString() });
  }
}
