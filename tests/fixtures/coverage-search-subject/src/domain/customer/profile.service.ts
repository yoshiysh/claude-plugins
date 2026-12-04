export interface MemberProfile {
  memberId: string;
  name: string;
  email: string;
  phone: string;
}

// 会員情報の管理。氏名や連絡先の参照と変更を扱う。
export class ProfileService {
  private readonly profiles = new Map<string, MemberProfile>();

  registerProfile(profile: MemberProfile): MemberProfile {
    this.profiles.set(profile.memberId, profile);
    return profile;
  }

  getProfile(memberId: string): MemberProfile | null {
    return this.profiles.get(memberId) ?? null;
  }

  updateProfile(memberId: string, patch: Partial<Omit<MemberProfile, 'memberId'>>): MemberProfile {
    const profile = this.profiles.get(memberId);
    if (!profile) throw new Error('会員が見つかりません: ' + memberId);
    Object.assign(profile, patch);
    return profile;
  }
}
