export interface ProductImage {
  productId: string;
  url: string;
  order: number;
  isPrimary: boolean;
}

// 商品画像の管理。表示順と代表画像を保持する。
export class ProductImageManager {
  private readonly images: ProductImage[] = [];

  addImage(image: ProductImage): ProductImage {
    if (image.isPrimary) {
      for (const other of this.images) {
        if (other.productId === image.productId) other.isPrimary = false;
      }
    }
    this.images.push(image);
    return image;
  }

  imagesOf(productId: string): ProductImage[] {
    return this.images
      .filter((i) => i.productId === productId)
      .sort((a, b) => a.order - b.order);
  }

  primaryImageOf(productId: string): ProductImage | null {
    return this.images.find((i) => i.productId === productId && i.isPrimary) ?? null;
  }

  removeImage(productId: string, url: string): void {
    const index = this.images.findIndex((i) => i.productId === productId && i.url === url);
    if (index >= 0) this.images.splice(index, 1);
  }
}
