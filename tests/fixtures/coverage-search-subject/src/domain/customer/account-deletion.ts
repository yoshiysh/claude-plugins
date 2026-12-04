export interface DeletionCheck {
  canDelete: boolean;
  reasons: string[];
}

// 退会の処理。未完了の注文などがあれば退会できないことを伝え、
// 問題が無ければ退会済みとして記録する。
export class AccountDeletionService {
  private readonly deletedMembers = new Set<string>();

  check(memberId: string, pendingOrderCount: number, pointsBalance: number): DeletionCheck {
    const reasons: string[] = [];
    if (pendingOrderCount > 0) reasons.push('未完了の注文があります');
    if (pointsBalance > 0) reasons.push('ポイントが残っています');
    return { canDelete: reasons.length === 0, reasons };
  }

  deleteAccount(memberId: string, pendingOrderCount: number, pointsBalance: number): DeletionCheck {
    const result = this.check(memberId, pendingOrderCount, pointsBalance);
    if (result.canDelete) this.deletedMembers.add(memberId);
    return result;
  }

  isDeleted(memberId: string): boolean {
    return this.deletedMembers.has(memberId);
  }
}
