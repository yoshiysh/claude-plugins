export interface CartItem {
  productId: string;
  quantity: number;
}

export interface Cart {
  memberId: string;
  items: CartItem[];
}

// カートの管理。商品の出し入れと個数の変更を扱う。
export class CartService {
  private readonly carts = new Map<string, Cart>();

  addItem(memberId: string, productId: string, quantity: number): Cart {
    const cart = this.cartOf(memberId);
    const existing = cart.items.find((i) => i.productId === productId);
    if (existing) {
      existing.quantity += quantity;
    } else {
      cart.items.push({ productId, quantity });
    }
    return cart;
  }

  removeItem(memberId: string, productId: string): Cart {
    const cart = this.cartOf(memberId);
    cart.items = cart.items.filter((i) => i.productId !== productId);
    return cart;
  }

  changeQuantity(memberId: string, productId: string, quantity: number): Cart {
    if (quantity <= 0) return this.removeItem(memberId, productId);
    const cart = this.cartOf(memberId);
    const item = cart.items.find((i) => i.productId === productId);
    if (item) item.quantity = quantity;
    return cart;
  }

  getCart(memberId: string): Cart {
    return this.cartOf(memberId);
  }

  clear(memberId: string): void {
    this.carts.delete(memberId);
  }

  private cartOf(memberId: string): Cart {
    let cart = this.carts.get(memberId);
    if (!cart) {
      cart = { memberId, items: [] };
      this.carts.set(memberId, cart);
    }
    return cart;
  }
}
