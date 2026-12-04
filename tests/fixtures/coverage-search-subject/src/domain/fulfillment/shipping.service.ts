export interface Shipment {
  orderId: string;
  carrier: string;
  trackingNumber: string;
  status: 'arranged' | 'in_transit' | 'delivered';
}

// 配送の手配。届け先の地域から運送会社を選び、追跡番号を発行する。
export class ShippingService {
  private readonly shipments = new Map<string, Shipment>();
  private sequence = 0;

  arrange(orderId: string, region: string): Shipment {
    this.sequence += 1;
    const shipment: Shipment = {
      orderId,
      carrier: this.carrierFor(region),
      trackingNumber: 'TRK-' + String(this.sequence).padStart(10, '0'),
      status: 'arranged',
    };
    this.shipments.set(orderId, shipment);
    return shipment;
  }

  shipmentOf(orderId: string): Shipment | null {
    return this.shipments.get(orderId) ?? null;
  }

  private carrierFor(region: string): string {
    return region === '離島' ? '離島便' : '宅配便';
  }
}
