export interface BrowsingEntry {
  memberId: string;
  productId: string;
  viewedAt: string;
}

// 閲覧履歴の管理。見た商品を新しい順に記録し、重複は最新の記録に寄せる。
export class BrowsingHistoryService {
  private static readonly MAX_ENTRIES = 100;
  private readonly entries = new Map<string, BrowsingEntry[]>();

  record(memberId: string, productId: string): void {
    const list = this.listOf(memberId).filter((e) => e.productId !== productId);
    list.unshift({ memberId, productId, viewedAt: new Date().toISOString() });
    this.entries.set(memberId, list.slice(0, BrowsingHistoryService.MAX_ENTRIES));
  }

  listHistory(memberId: string): BrowsingEntry[] {
    return [...this.listOf(memberId)];
  }

  clear(memberId: string): void {
    this.entries.delete(memberId);
  }

  private listOf(memberId: string): BrowsingEntry[] {
    return this.entries.get(memberId) ?? [];
  }
}
