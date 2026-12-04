export interface GiftMessage {
  orderId: string;
  senderName: string;
  message: string;
}

// ギフトメッセージの添付。注文に贈り主からの言葉を添える。
// 商品を包む作業とは別で、文面だけを扱う。
export class GiftMessageService {
  private static readonly MAX_LENGTH = 200;
  private readonly messages = new Map<string, GiftMessage>();

  attach(orderId: string, senderName: string, message: string): GiftMessage {
    if (message.length > GiftMessageService.MAX_LENGTH) {
      throw new Error('メッセージが長すぎます');
    }
    const entry: GiftMessage = { orderId, senderName, message };
    this.messages.set(orderId, entry);
    return entry;
  }

  messageOf(orderId: string): GiftMessage | null {
    return this.messages.get(orderId) ?? null;
  }

  detach(orderId: string): void {
    this.messages.delete(orderId);
  }
}
