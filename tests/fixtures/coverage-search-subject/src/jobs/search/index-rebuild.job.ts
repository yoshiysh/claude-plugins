import { ProductService } from '../../domain/catalog/product.service.js';
import { SearchService } from '../../domain/search/search.service.js';

// 検索 index の再構築の定期起動。再構築の実体は domain が持ち、
// ここでは起動と件数の記録だけを行う。
export function runIndexRebuildJob(products: ProductService): { indexedCount: number } {
  const indexedCount = new SearchService(products).rebuildIndex();
  console.info('indexed products: ' + indexedCount);
  return { indexedCount };
}
