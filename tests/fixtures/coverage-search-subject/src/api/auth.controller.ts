import { SessionService } from '../domain/auth/session.service.js';
import { PasswordResetService } from '../domain/auth/password-reset.service.js';

// ログインの HTTP handler。domain の service への委譲に留める。
export class AuthController {
  constructor(
    private readonly sessions: SessionService,
    private readonly passwordReset: PasswordResetService,
  ) {}

  login(memberId: string, password: string) {
    const session = this.sessions.login(memberId, password);
    if (!session) return { status: 401, body: { message: '認証できませんでした' } };
    return { status: 200, body: { token: session.token } };
  }

  logout(token: string) {
    this.sessions.logout(token);
    return { status: 204, body: null };
  }

  requestPasswordReset(memberId: string) {
    this.passwordReset.requestReset(memberId);
    return { status: 202, body: { message: '再設定の案内を送りました' } };
  }
}
