// 到着目安の計算。在庫の拠点と届け先の地域から、届くまでの日数を出す。
export class DeliveryEstimate {
  private static readonly BASE_DAYS: Record<string, number> = {
    '本州': 2,
    '北海道': 3,
    '四国': 3,
    '九州': 3,
    '沖縄': 4,
    '離島': 5,
  };

  estimateDays(region: string, isReserved = false): number {
    const base = DeliveryEstimate.BASE_DAYS[region] ?? 3;
    return isReserved ? base + 1 : base;
  }

  estimatedArrival(region: string, from = new Date(), isReserved = false): string {
    const arrival = new Date(from);
    arrival.setDate(arrival.getDate() + this.estimateDays(region, isReserved));
    return arrival.toISOString().slice(0, 10);
  }
}
