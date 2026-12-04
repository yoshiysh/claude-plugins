export interface Category {
  id: string;
  name: string;
  parentId: string | null;
}

// カテゴリの管理。親子関係を持つ分類の一覧を保持する。
export class CategoryCatalog {
  private readonly categories = new Map<string, Category>();

  addCategory(category: Category): Category {
    if (category.parentId !== null && !this.categories.has(category.parentId)) {
      throw new Error('親カテゴリが見つかりません: ' + category.parentId);
    }
    this.categories.set(category.id, category);
    return category;
  }

  listCategories(): Category[] {
    return [...this.categories.values()];
  }

  childrenOf(categoryId: string): Category[] {
    return [...this.categories.values()].filter((c) => c.parentId === categoryId);
  }

  // 対象カテゴリとその子孫の ID を全て返す。
  subtreeIds(categoryId: string): string[] {
    const ids = [categoryId];
    for (const child of this.childrenOf(categoryId)) {
      ids.push(...this.subtreeIds(child.id));
    }
    return ids;
  }
}
