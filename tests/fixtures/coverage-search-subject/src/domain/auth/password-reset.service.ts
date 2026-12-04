export interface ResetToken {
  memberId: string;
  token: string;
  expiresAt: string;
  used: boolean;
}

// パスワードの再設定。期限つきの合言葉を発行し、一度だけ使えるようにする。
export class PasswordResetService {
  private static readonly TOKEN_HOURS = 1;
  private readonly tokens = new Map<string, ResetToken>();
  private readonly passwords = new Map<string, string>();
  private sequence = 0;

  requestReset(memberId: string): ResetToken {
    this.sequence += 1;
    const expiresAt = new Date(Date.now() + PasswordResetService.TOKEN_HOURS * 3600 * 1000);
    const entry: ResetToken = {
      memberId,
      token: 'reset-' + String(this.sequence).padStart(8, '0'),
      expiresAt: expiresAt.toISOString(),
      used: false,
    };
    this.tokens.set(entry.token, entry);
    return entry;
  }

  resetPassword(token: string, newPassword: string, now = new Date()): boolean {
    const entry = this.tokens.get(token);
    if (!entry || entry.used) return false;
    if (now > new Date(entry.expiresAt)) return false;
    entry.used = true;
    this.passwords.set(entry.memberId, newPassword);
    return true;
  }

  passwordOf(memberId: string): string | null {
    return this.passwords.get(memberId) ?? null;
  }
}
