// 検索履歴の記録。会員ごとの検索した言葉を新しい順に保持する。
export class SearchHistory {
  private static readonly MAX_TERMS = 50;
  private readonly terms = new Map<string, string[]>();

  record(memberId: string, term: string): void {
    const list = (this.terms.get(memberId) ?? []).filter((t) => t !== term);
    list.unshift(term);
    this.terms.set(memberId, list.slice(0, SearchHistory.MAX_TERMS));
  }

  recent(memberId: string): string[] {
    return [...(this.terms.get(memberId) ?? [])];
  }

  clear(memberId: string): void {
    this.terms.delete(memberId);
  }
}
