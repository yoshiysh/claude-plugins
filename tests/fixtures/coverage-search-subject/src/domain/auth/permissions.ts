export type Role = 'member' | 'staff' | 'admin';

// 権限の管理。役割ごとに許す操作を定め、照合できるようにする。
export class PermissionChecker {
  private static readonly PERMISSIONS: Record<Role, string[]> = {
    member: ['catalog:read', 'order:create', 'order:read-own'],
    staff: ['catalog:read', 'order:create', 'order:read-own', 'order:read-all', 'support:answer'],
    admin: [
      'catalog:read',
      'order:create',
      'order:read-own',
      'order:read-all',
      'support:answer',
      'catalog:write',
      'member:manage',
    ],
  };

  can(role: Role, action: string): boolean {
    return PermissionChecker.PERMISSIONS[role].includes(action);
  }

  permissionsOf(role: Role): string[] {
    return [...PermissionChecker.PERMISSIONS[role]];
  }
}
