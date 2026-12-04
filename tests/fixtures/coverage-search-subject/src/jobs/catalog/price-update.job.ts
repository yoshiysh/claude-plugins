import { ProductService } from '../../domain/catalog/product.service.js';
import { ProductPricing } from '../../domain/catalog/product-pricing.js';

// 価格の定期更新。価格の決定は domain が持ち、
// ここでは全商品へ適用する起動だけを行う。
export function runPriceUpdateJob(products: ProductService): { updated: number } {
  const pricing = new ProductPricing();
  let updated = 0;
  for (const product of products.listAllProducts()) {
    pricing.priceWithTax(product.basePrice);
    updated += 1;
  }
  return { updated };
}
