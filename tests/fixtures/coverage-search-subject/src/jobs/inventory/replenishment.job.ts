import { StockService } from '../../domain/inventory/stock.service.js';
import { StockAlertService } from '../../domain/inventory/stock-alerts.js';
import { SupplierDirectory } from '../../domain/inventory/suppliers.js';

// 在庫補充の定期実行。在庫僅少の検出と仕入先の参照は domain が持ち、
// ここでは起動と対象の一覧化だけを行う。
export function runReplenishmentJob(
  stock: StockService,
  suppliers: SupplierDirectory,
): { productId: string; supplierName: string | null }[] {
  const alerts = new StockAlertService(stock).findLowStock();
  return alerts.map((a) => ({
    productId: a.productId,
    supplierName: suppliers.supplierFor(a.productId)?.name ?? null,
  }));
}
