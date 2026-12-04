// 商品の価格の決定。税と会員ランクによる割引を基礎価格へ適用する。
export class ProductPricing {
  private static readonly TAX_RATE = 0.1;

  // 消費税込みの販売価格を返す。
  priceWithTax(basePrice: number): number {
    return Math.floor(basePrice * (1 + ProductPricing.TAX_RATE));
  }

  // 会員ランクによる割引率。ランクが高いほど割引が大きい。
  discountRateForRank(rank: string): number {
    switch (rank) {
      case 'gold':
        return 0.05;
      case 'silver':
        return 0.03;
      default:
        return 0;
    }
  }

  sellingPrice(basePrice: number, rank: string): number {
    const discounted = basePrice * (1 - this.discountRateForRank(rank));
    return this.priceWithTax(Math.floor(discounted));
  }
}
