import type { Product } from '../catalog/product.service.js';

// 検索結果の順位付け。名前の一致を説明文の一致より重く見る。
export class SearchRanking {
  score(product: Product, normalizedKeyword: string): number {
    if (normalizedKeyword === '') return 0;
    let score = 0;
    if (product.name.toLowerCase().includes(normalizedKeyword)) score += 10;
    if (product.description.toLowerCase().includes(normalizedKeyword)) score += 3;
    return score;
  }
}
