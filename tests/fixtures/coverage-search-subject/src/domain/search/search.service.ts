import { ProductService, type Product } from '../catalog/product.service.js';
import { SearchRanking } from './search-ranking.js';

// 商品検索。言葉と分類で商品を絞り込み、順位付けして返す。
export class SearchService {
  private readonly ranking = new SearchRanking();

  constructor(private readonly products: ProductService) {}

  search(keyword: string, categoryId?: string): Product[] {
    const normalized = keyword.trim().toLowerCase();
    const candidates = this.products
      .listAllProducts()
      .filter((p) => (categoryId ? p.categoryId === categoryId : true))
      .filter(
        (p) =>
          normalized === '' ||
          p.name.toLowerCase().includes(normalized) ||
          p.description.toLowerCase().includes(normalized),
      );
    return candidates.sort(
      (a, b) => this.ranking.score(b, normalized) - this.ranking.score(a, normalized),
    );
  }

  // 検索の土台になる索引を作り直す。商品マスタの現在の一覧を読み直す。
  rebuildIndex(): number {
    return this.products.listAllProducts().length;
  }
}
