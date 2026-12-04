import { ProductService } from '../domain/catalog/product.service.js';
import { CategoryCatalog } from '../domain/catalog/categories.js';
import { AvailabilityService } from '../domain/catalog/availability.service.js';

// 商品・カテゴリの HTTP handler。入力の形を整えて domain へ委ねるだけにする。
export class CatalogController {
  constructor(
    private readonly products: ProductService,
    private readonly categories: CategoryCatalog,
    private readonly availability: AvailabilityService,
  ) {}

  listProducts(categoryId: string) {
    return this.products.listProductsByCategory(categoryId);
  }

  getProduct(productId: string) {
    const product = this.products.getProduct(productId);
    if (!product) return { status: 404, body: { message: '商品が見つかりません' } };
    return { status: 200, body: product };
  }

  listCategories() {
    return this.categories.listCategories();
  }

  getAvailability(productId: string, stockQuantity: number) {
    return this.availability.availabilityOf(productId, stockQuantity);
  }
}
