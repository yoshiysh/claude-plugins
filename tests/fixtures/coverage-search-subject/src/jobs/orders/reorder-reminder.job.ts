import { OrderService } from '../../domain/orders/order.service.js';
import { OrderHistory } from '../../domain/orders/order-history.js';
import { EmailSender } from '../../infra/email-sender.js';

// 再注文の知らせの定期起動。履歴の参照と送信は各担当が持ち、
// ここでは対象の会員へ知らせる起動だけを行う。定期的に届ける仕組みではなく、
// 過去に買った商品の買い忘れを一度知らせるもの。
export function runReorderReminderJob(
  orders: OrderService,
  email: EmailSender,
  memberIds: string[],
): { notified: number } {
  const history = new OrderHistory(orders);
  let notified = 0;
  for (const memberId of memberIds) {
    if (history.listFor(memberId).length === 0) continue;
    email.send(memberId, '買い忘れはありませんか', '以前購入した商品の再注文ができます。');
    notified += 1;
  }
  return { notified };
}
