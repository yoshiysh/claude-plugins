export interface Product {
  id: string;
  name: string;
  description: string;
  categoryId: string;
  basePrice: number;
  salesStartAt: string;
  salesEndAt: string | null;
}

// 商品マスタの管理。登録・変更・参照の実体はここに置く。
export class ProductService {
  private readonly products = new Map<string, Product>();

  registerProduct(product: Product): Product {
    if (this.products.has(product.id)) {
      throw new Error('同じ ID の商品が既にあります: ' + product.id);
    }
    this.products.set(product.id, product);
    return product;
  }

  updateProduct(product: Product): Product {
    if (!this.products.has(product.id)) {
      throw new Error('商品が見つかりません: ' + product.id);
    }
    this.products.set(product.id, product);
    return product;
  }

  getProduct(productId: string): Product | null {
    return this.products.get(productId) ?? null;
  }

  listProductsByCategory(categoryId: string): Product[] {
    return [...this.products.values()].filter((p) => p.categoryId === categoryId);
  }

  listAllProducts(): Product[] {
    return [...this.products.values()];
  }
}
