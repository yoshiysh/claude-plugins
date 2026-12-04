export interface PaymentMethod {
  id: string;
  memberId: string;
  kind: 'card' | 'bank_transfer' | 'convenience_store';
  label: string;
  isDefault: boolean;
}

// 支払い方法の管理。登録済みの支払い手段と、既定の手段を保持する。
// 実際の決済の実行は基盤側の接続が担い、ここでは登録の管理だけを行う。
export class PaymentMethodRegistry {
  private readonly methods = new Map<string, PaymentMethod[]>();

  register(method: PaymentMethod): PaymentMethod {
    const list = this.listOf(method.memberId);
    if (method.isDefault) {
      for (const other of list) other.isDefault = false;
    }
    list.push(method);
    this.methods.set(method.memberId, list);
    return method;
  }

  listMethods(memberId: string): PaymentMethod[] {
    return [...this.listOf(memberId)];
  }

  defaultMethod(memberId: string): PaymentMethod | null {
    return this.listOf(memberId).find((m) => m.isDefault) ?? this.listOf(memberId)[0] ?? null;
  }

  remove(memberId: string, methodId: string): void {
    const list = this.listOf(memberId).filter((m) => m.id !== methodId);
    this.methods.set(memberId, list);
  }

  private listOf(memberId: string): PaymentMethod[] {
    return this.methods.get(memberId) ?? [];
  }
}
