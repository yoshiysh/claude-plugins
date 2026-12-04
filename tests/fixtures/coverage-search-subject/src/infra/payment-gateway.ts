export interface ChargeResult {
  transactionId: string;
  status: 'succeeded' | 'failed';
}

// 決済サービスとの接続。外部の決済へ請求と返金を依頼する窓口。
// 業務側はこの窓口だけを知り、決済事業者の都合はここに閉じる。
export class PaymentGateway {
  private sequence = 0;

  charge(memberId: string, amount: number): ChargeResult {
    this.sequence += 1;
    return { transactionId: 'txn-' + String(this.sequence).padStart(8, '0'), status: 'succeeded' };
  }

  refund(transactionId: string): ChargeResult {
    return { transactionId, status: 'succeeded' };
  }
}
