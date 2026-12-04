export interface EmailMessage {
  to: string;
  subject: string;
  body: string;
}

// メールの送信。雛形に値を埋めて送る窓口。
export class EmailSender {
  private readonly sent: EmailMessage[] = [];

  send(to: string, subject: string, body: string): EmailMessage {
    const message: EmailMessage = { to, subject, body };
    this.sent.push(message);
    return message;
  }

  sentMessages(): EmailMessage[] {
    return [...this.sent];
  }
}
