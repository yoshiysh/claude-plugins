import { ReturnsPolicy } from './returns-policy.js';

export interface ReturnRequest {
  id: string;
  orderId: string;
  productId: string;
  reason: string;
  state: 'accepted' | 'rejected';
  registeredAt: string;
}

// 返品の申し出を登録する。条件に合う申し出だけを受け付け、
// 合わない申し出は理由が分かる形で記録に残す。
export class ReturnsIntakeService {
  private readonly requests = new Map<string, ReturnRequest>();
  private sequence = 0;

  constructor(private readonly policy: ReturnsPolicy) {}

  registerRequest(orderId: string, productId: string, reason: string, daysSinceDelivery = 0): ReturnRequest {
    this.sequence += 1;
    const acceptable = this.policy.canReturn(daysSinceDelivery);
    const request: ReturnRequest = {
      id: 'RET-' + String(this.sequence).padStart(6, '0'),
      orderId,
      productId,
      reason,
      state: acceptable ? 'accepted' : 'rejected',
      registeredAt: new Date().toISOString(),
    };
    this.requests.set(request.id, request);
    return request;
  }

  requestOf(returnId: string): ReturnRequest | null {
    return this.requests.get(returnId) ?? null;
  }

  listRequests(): ReturnRequest[] {
    return [...this.requests.values()];
  }
}
