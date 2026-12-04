export interface Bookmark {
  memberId: string;
  productId: string;
  bookmarkedAt: string;
}

// 気になる商品を控えておくための管理。会員ごとに、印を付けた商品を
// 保持し、一覧で見返せるようにする。買い物の途中の控えとは別の置き場。
export class BookmarksService {
  private readonly bookmarks = new Map<string, Bookmark[]>();

  add(memberId: string, productId: string): Bookmark {
    const list = this.listOf(memberId);
    const existing = list.find((b) => b.productId === productId);
    if (existing) return existing;
    const bookmark: Bookmark = { memberId, productId, bookmarkedAt: new Date().toISOString() };
    list.push(bookmark);
    return bookmark;
  }

  remove(memberId: string, productId: string): void {
    const list = this.listOf(memberId);
    const index = list.findIndex((b) => b.productId === productId);
    if (index >= 0) list.splice(index, 1);
  }

  listBookmarks(memberId: string): Bookmark[] {
    return [...this.listOf(memberId)];
  }

  isBookmarked(memberId: string, productId: string): boolean {
    return this.listOf(memberId).some((b) => b.productId === productId);
  }

  private listOf(memberId: string): Bookmark[] {
    let list = this.bookmarks.get(memberId);
    if (!list) {
      list = [];
      this.bookmarks.set(memberId, list);
    }
    return list;
  }
}
