export interface WarrantyCoverage {
  productId: string;
  coveredUntil: string;
  coversDefects: boolean;
}

// 保証の管理。商品ごとの保証期間と、対象になる不具合の範囲を定める。
export class WarrantyService {
  private static readonly DEFAULT_WARRANTY_MONTHS = 12;
  private readonly coverages = new Map<string, WarrantyCoverage>();

  registerCoverage(productId: string, purchasedAt: string): WarrantyCoverage {
    const until = new Date(purchasedAt);
    until.setMonth(until.getMonth() + WarrantyService.DEFAULT_WARRANTY_MONTHS);
    const coverage: WarrantyCoverage = {
      productId,
      coveredUntil: until.toISOString(),
      coversDefects: true,
    };
    this.coverages.set(productId, coverage);
    return coverage;
  }

  isCovered(productId: string, now = new Date()): boolean {
    const coverage = this.coverages.get(productId);
    if (!coverage) return false;
    return now <= new Date(coverage.coveredUntil);
  }
}
