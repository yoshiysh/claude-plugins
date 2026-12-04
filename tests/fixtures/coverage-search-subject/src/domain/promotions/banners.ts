export interface Banner {
  id: string;
  title: string;
  placement: 'top' | 'category' | 'cart';
  startAt: string;
  endAt: string;
}

// バナーの管理。掲示場所と期間を保持し、表示中のバナーを返す。
export class BannerSchedule {
  private readonly banners = new Map<string, Banner>();

  registerBanner(banner: Banner): void {
    this.banners.set(banner.id, banner);
  }

  bannersFor(placement: Banner['placement'], now = new Date()): Banner[] {
    return [...this.banners.values()].filter(
      (b) => b.placement === placement && new Date(b.startAt) <= now && now <= new Date(b.endAt),
    );
  }
}
