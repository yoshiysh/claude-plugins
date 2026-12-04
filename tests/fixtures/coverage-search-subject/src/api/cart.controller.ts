import { CartService } from '../domain/cart/cart.service.js';
import { WishlistService } from '../domain/cart/wishlist.service.js';
import { WishlistToCart } from '../domain/cart/wishlist-to-cart.js';

// カートの HTTP handler。domain の service への委譲に留める。
export class CartController {
  constructor(
    private readonly carts: CartService,
    private readonly wishlist: WishlistService,
    private readonly wishlistToCart: WishlistToCart,
  ) {}

  addItem(memberId: string, productId: string, quantity: number) {
    return this.carts.addItem(memberId, productId, quantity);
  }

  removeItem(memberId: string, productId: string) {
    return this.carts.removeItem(memberId, productId);
  }

  getCart(memberId: string) {
    return this.carts.getCart(memberId);
  }

  saveForLater(memberId: string, productId: string) {
    return this.wishlist.save(memberId, productId);
  }

  moveSavedToCart(memberId: string, productId: string) {
    return this.wishlistToCart.moveToCart(memberId, productId);
  }
}
