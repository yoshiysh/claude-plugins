export interface Inquiry {
  id: string;
  memberId: string;
  subject: string;
  body: string;
  state: 'open' | 'answered' | 'closed';
}

// 問い合わせの管理。受け付け、回答、完了の状態を保持する。
export class InquiryDesk {
  private readonly inquiries = new Map<string, Inquiry>();
  private sequence = 0;

  open(memberId: string, subject: string, body: string): Inquiry {
    this.sequence += 1;
    const inquiry: Inquiry = {
      id: 'INQ-' + String(this.sequence).padStart(6, '0'),
      memberId,
      subject,
      body,
      state: 'open',
    };
    this.inquiries.set(inquiry.id, inquiry);
    return inquiry;
  }

  answer(inquiryId: string): Inquiry {
    return this.changeState(inquiryId, 'answered');
  }

  close(inquiryId: string): Inquiry {
    return this.changeState(inquiryId, 'closed');
  }

  listOpen(): Inquiry[] {
    return [...this.inquiries.values()].filter((i) => i.state === 'open');
  }

  private changeState(inquiryId: string, state: Inquiry['state']): Inquiry {
    const inquiry = this.inquiries.get(inquiryId);
    if (!inquiry) throw new Error('問い合わせが見つかりません: ' + inquiryId);
    inquiry.state = state;
    return inquiry;
  }
}
