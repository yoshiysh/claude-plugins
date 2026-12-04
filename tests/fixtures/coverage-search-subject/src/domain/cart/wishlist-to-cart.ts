import { CartService, type Cart } from './cart.service.js';
import { WishlistService } from './wishlist.service.js';

// 先送りしていた商品を買い物かごへ移す。移した商品は控えの一覧から外れる。
export class WishlistToCart {
  constructor(
    private readonly wishlist: WishlistService,
    private readonly carts: CartService,
  ) {}

  moveToCart(memberId: string, productId: string): Cart {
    if (!this.wishlist.isSaved(memberId, productId)) {
      throw new Error('控えている商品ではありません: ' + productId);
    }
    const cart = this.carts.addItem(memberId, productId, 1);
    this.wishlist.unsave(memberId, productId);
    return cart;
  }
}
