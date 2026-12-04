import { ReturnsIntakeService } from '../domain/support/returns-intake.service.js';
import { RefundService } from '../domain/support/refunds.service.js';
import { InquiryDesk } from '../domain/support/inquiries.js';

// 返品・問い合わせの HTTP handler。domain の service への委譲に留める。
export class SupportController {
  constructor(
    private readonly returnsIntake: ReturnsIntakeService,
    private readonly refunds: RefundService,
    private readonly inquiries: InquiryDesk,
  ) {}

  requestReturn(orderId: string, productId: string, reason: string) {
    return this.returnsIntake.registerRequest(orderId, productId, reason);
  }

  requestRefund(returnId: string) {
    return this.refunds.refundFor(returnId);
  }

  openInquiry(memberId: string, subject: string, body: string) {
    return this.inquiries.open(memberId, subject, body);
  }
}
