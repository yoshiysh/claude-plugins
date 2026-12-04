import { ProductService, type Product } from './product.service.js';

// おすすめ商品の選定。閲覧・購入した商品と同じ分類から、まだ見ていない商品を優先する。
export class RecommendationEngine {
  constructor(private readonly products: ProductService) {}

  recommendFor(seenProductIds: string[], limit = 10): Product[] {
    const seen = new Set(seenProductIds);
    const seenCategories = new Set(
      seenProductIds
        .map((id) => this.products.getProduct(id)?.categoryId)
        .filter((c): c is string => c !== undefined),
    );
    return this.products
      .listAllProducts()
      .filter((p) => !seen.has(p.id))
      .sort((a, b) => {
        const aScore = seenCategories.has(a.categoryId) ? 0 : 1;
        const bScore = seenCategories.has(b.categoryId) ? 0 : 1;
        return aScore - bScore;
      })
      .slice(0, limit);
  }
}
