export interface Store {
  id: string;
  name: string;
  prefecture: string;
  city: string;
  address: string;
  openingHours: string;
}

// 店舗の検索。地域で店舗を探し、住所や営業時間を返す。
// 商品の受け渡しではなく、店舗そのものの案内を扱う。
export class StoreLocator {
  private readonly stores = new Map<string, Store>();

  registerStore(store: Store): void {
    this.stores.set(store.id, store);
  }

  searchByArea(prefecture: string, city?: string): Store[] {
    return [...this.stores.values()].filter(
      (s) => s.prefecture === prefecture && (city === undefined || s.city === city),
    );
  }

  storeOf(storeId: string): Store | null {
    return this.stores.get(storeId) ?? null;
  }
}
