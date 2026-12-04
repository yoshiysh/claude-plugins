// 返品の条件の定義。返品できる期間と対象外の条件を定める。
export class ReturnsPolicy {
  private static readonly RETURN_WINDOW_DAYS = 30;

  // 届いてからの日数が条件の範囲内かどうか。
  canReturn(daysSinceDelivery: number, opened = false, isPerishable = false): boolean {
    if (daysSinceDelivery > ReturnsPolicy.RETURN_WINDOW_DAYS) return false;
    if (isPerishable && opened) return false;
    return true;
  }

  returnWindowDays(): number {
    return ReturnsPolicy.RETURN_WINDOW_DAYS;
  }
}
