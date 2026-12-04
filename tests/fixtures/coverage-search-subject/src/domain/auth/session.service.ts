export interface Session {
  token: string;
  memberId: string;
  expiresAt: string;
}

// ログインとセッションの管理。認証が通ればセッションを発行し、
// 有効期限の間だけ有効とする。
export class SessionService {
  private static readonly SESSION_HOURS = 24;
  private readonly sessions = new Map<string, Session>();
  private readonly credentials = new Map<string, string>();
  private sequence = 0;

  registerCredentials(memberId: string, password: string): void {
    this.credentials.set(memberId, password);
  }

  login(memberId: string, password: string): Session | null {
    if (this.credentials.get(memberId) !== password) return null;
    this.sequence += 1;
    const expiresAt = new Date(Date.now() + SessionService.SESSION_HOURS * 3600 * 1000);
    const session: Session = {
      token: 'sess-' + String(this.sequence).padStart(8, '0'),
      memberId,
      expiresAt: expiresAt.toISOString(),
    };
    this.sessions.set(session.token, session);
    return session;
  }

  validate(token: string, now = new Date()): Session | null {
    const session = this.sessions.get(token);
    if (!session) return null;
    if (now > new Date(session.expiresAt)) {
      this.sessions.delete(token);
      return null;
    }
    return session;
  }

  logout(token: string): void {
    this.sessions.delete(token);
  }
}
