import { ShippingService } from './shipping.service.js';

export type TrackingStatus = 'arranged' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'unknown';

// 配送状況の追跡。運送会社の状態を、利用者に示す段階へ対応づける。
export class TrackingService {
  constructor(private readonly shipping: ShippingService) {}

  statusOf(orderId: string): TrackingStatus {
    const shipment = this.shipping.shipmentOf(orderId);
    if (!shipment) return 'unknown';
    switch (shipment.status) {
      case 'arranged':
        return 'arranged';
      case 'in_transit':
        return 'in_transit';
      case 'delivered':
        return 'delivered';
    }
  }
}
