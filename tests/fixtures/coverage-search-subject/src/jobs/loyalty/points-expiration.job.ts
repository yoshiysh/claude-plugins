import { PointsBalanceService } from '../../domain/loyalty/points-balance.service.js';
import { PointsExpirationService, type ExpirationLot } from '../../domain/loyalty/points-expiration.service.js';

// ポイント失効の定期起動。対象の抽出と消滅の実体は domain が持ち、
// ここでは起動と結果の記録だけを行う。
export function runPointsExpirationJob(lots: ExpirationLot[]): { expiredTotal: number } {
  const service = new PointsExpirationService(new PointsBalanceService());
  const expiredTotal = service.expireDuePoints(lots);
  console.info('expired points total: ' + expiredTotal);
  return { expiredTotal };
}
