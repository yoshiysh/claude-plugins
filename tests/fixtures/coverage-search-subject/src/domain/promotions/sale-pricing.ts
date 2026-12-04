// セール価格の決定。キャンペーンの割引率を基礎価格へ適用する。
export class SalePricing {
  salePrice(basePrice: number, discountRate: number): number {
    if (discountRate < 0 || discountRate > 0.9) {
      throw new Error('割引率の範囲外です: ' + discountRate);
    }
    // 1 円未満は切り捨て、最低価格は 1 円とする。
    return Math.max(1, Math.floor(basePrice * (1 - discountRate)));
  }

  isOnSale(basePrice: number, currentPrice: number): boolean {
    return currentPrice < basePrice;
  }
}
