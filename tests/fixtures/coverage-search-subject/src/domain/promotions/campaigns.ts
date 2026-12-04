export interface Campaign {
  id: string;
  name: string;
  startAt: string;
  endAt: string;
  targetCategoryId: string | null;
}

// キャンペーンの管理。実施期間と対象の分類を保持する。
export class CampaignCalendar {
  private readonly campaigns = new Map<string, Campaign>();

  registerCampaign(campaign: Campaign): void {
    this.campaigns.set(campaign.id, campaign);
  }

  activeCampaigns(now = new Date()): Campaign[] {
    return [...this.campaigns.values()].filter(
      (c) => new Date(c.startAt) <= now && now <= new Date(c.endAt),
    );
  }

  campaignFor(categoryId: string, now = new Date()): Campaign | null {
    return (
      this.activeCampaigns(now).find(
        (c) => c.targetCategoryId === null || c.targetCategoryId === categoryId,
      ) ?? null
    );
  }
}
