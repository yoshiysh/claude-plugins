export interface SavedItem {
  memberId: string;
  productId: string;
  savedAt: string;
}

// 購入を先送りする商品の一覧を管理する。買い物かごとは別に保持し、
// 会員ごとに「今は買わないが、後で検討する」商品を控えておくための置き場。
export class WishlistService {
  private readonly saved = new Map<string, SavedItem[]>();

  save(memberId: string, productId: string): SavedItem {
    const list = this.listOf(memberId);
    const existing = list.find((i) => i.productId === productId);
    if (existing) return existing;
    const item: SavedItem = { memberId, productId, savedAt: new Date().toISOString() };
    list.push(item);
    return item;
  }

  unsave(memberId: string, productId: string): void {
    const list = this.listOf(memberId);
    const index = list.findIndex((i) => i.productId === productId);
    if (index >= 0) list.splice(index, 1);
  }

  listSaved(memberId: string): SavedItem[] {
    return [...this.listOf(memberId)];
  }

  isSaved(memberId: string, productId: string): boolean {
    return this.listOf(memberId).some((i) => i.productId === productId);
  }

  private listOf(memberId: string): SavedItem[] {
    let list = this.saved.get(memberId);
    if (!list) {
      list = [];
      this.saved.set(memberId, list);
    }
    return list;
  }
}
