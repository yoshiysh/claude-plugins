import type { Order } from './order.service.js';

export interface Invoice {
  invoiceNumber: string;
  orderId: string;
  memberId: string;
  amount: number;
  issuedAt: string;
}

// 請求書の発行。注文ごとに一意の番号を振って発行記録を残す。
export class InvoiceIssuer {
  private readonly invoices = new Map<string, Invoice>();
  private sequence = 0;

  issue(order: Order): Invoice {
    const existing = this.invoices.get(order.id);
    if (existing) return existing;
    this.sequence += 1;
    const invoice: Invoice = {
      invoiceNumber: 'INV-' + String(this.sequence).padStart(6, '0'),
      orderId: order.id,
      memberId: order.memberId,
      amount: order.total,
      issuedAt: new Date().toISOString(),
    };
    this.invoices.set(order.id, invoice);
    return invoice;
  }

  invoiceOf(orderId: string): Invoice | null {
    return this.invoices.get(orderId) ?? null;
  }
}
