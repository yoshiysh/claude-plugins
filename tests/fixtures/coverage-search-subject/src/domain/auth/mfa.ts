// 多要素認証。合言葉とは別の、時刻に基づく確認コードの発行と照合を担う。
// コードは短い有効時間だけ有効で、一度使うと失効する。
export class MfaService {
  private static readonly CODE_TTL_SECONDS = 300;
  private readonly codes = new Map<string, { code: string; expiresAt: number }>();

  issueCode(memberId: string, now = Date.now()): string {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    this.codes.set(memberId, {
      code,
      expiresAt: now + MfaService.CODE_TTL_SECONDS * 1000,
    });
    return code;
  }

  verify(memberId: string, code: string, now = Date.now()): boolean {
    const entry = this.codes.get(memberId);
    if (!entry) return false;
    if (now > entry.expiresAt) {
      this.codes.delete(memberId);
      return false;
    }
    if (entry.code !== code) return false;
    this.codes.delete(memberId);
    return true;
  }
}
