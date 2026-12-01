import {
  Project,
  RoleCode,
  SystemAuditLog,
  TaskItem,
  UserProfile,
  WorkGroup,
  WorkLog,
} from '../types/domain';

export type UserScopeTier =
  | 'SYSTEM_ADMIN'
  | 'DEPARTMENT_HEAD'
  | 'SCOPE_MANAGER'
  | 'STAFF';

export function hasRole(user: UserProfile | null | undefined, role: RoleCode): boolean {
  if (!user || !user.isActive) return false;
  return user.roles.includes(role);
}

export function isAdminUser(user: UserProfile | null | undefined): boolean {
  return hasRole(user, 'ADMIN');
}

export function isLeadershipUser(user: UserProfile | null | undefined): boolean {
  if (!user || !user.isActive) return false;
  return (
    user.roles.includes('ADMIN') ||
    user.roles.includes('TRUONG_PHONG') ||
    user.roles.includes('PHO_PHONG')
  );
}

export function getUserScopeTier(user: UserProfile | null | undefined): UserScopeTier {
  if (!user || !user.isActive) return 'STAFF';
  if (user.roles.includes('ADMIN')) return 'SYSTEM_ADMIN';
  if (user.roles.includes('TRUONG_PHONG') || user.roles.includes('PHO_PHONG')) {
    return 'DEPARTMENT_HEAD';
  }
  if (user.roles.includes('QUAN_LY_DU_AN') || user.roles.includes('TRUONG_NHOM')) {
    return 'SCOPE_MANAGER';
  }
  return 'STAFF';
}

export function getRoleRank(user: UserProfile | null | undefined): number {
  if (!user) return 0;
  if (user.roles.includes('ADMIN') || user.roles.includes('TRUONG_PHONG')) return 4;
  if (user.roles.includes('PHO_PHONG')) return 3;
  if (user.roles.includes('TRUONG_NHOM') || user.roles.includes('QUAN_LY_DU_AN')) return 2;
  return 1;
}

export function canManageUsers(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canManageGroups(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canViewAdminSection(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canConfigureWorkCalendar(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canCreateProject(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canEditProject(user: UserProfile | null | undefined, _project: Project): boolean {
  return Boolean(user && user.isActive);
}

export function canManageProjectMembers(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function canUnlockWorkLog(user: UserProfile | null | undefined): boolean {
  return Boolean(user && user.isActive);
}

export function getManagedProjects(
  actor: UserProfile | null | undefined,
  projects: Project[]
): Project[] {
  if (!actor || !actor.isActive) return [];
  return projects;
}

export function getVisibleProjects(
  actor: UserProfile | null | undefined,
  projects: Project[]
): Project[] {
  if (!actor || !actor.isActive) return [];
  return projects;
}

export function getManagedGroupIds(
  actor: UserProfile | null | undefined,
  groups: WorkGroup[] = []
): Set<string> {
  const ids = new Set<string>();
  if (!actor || !actor.isActive) return ids;
  for (const g of groups) ids.add(g.id);
  return ids;
}

export function getScopedGroups(
  actor: UserProfile | null | undefined,
  groups: WorkGroup[]
): WorkGroup[] {
  if (!actor || !actor.isActive) return [];
  return groups;
}

export function getScopedUsers(
  actor: UserProfile | null | undefined,
  allUsers: UserProfile[],
  _projects: Project[],
  _groups: WorkGroup[] = []
): UserProfile[] {
  if (!actor || !actor.isActive) return [];
  return allUsers.filter((u) => u.isActive);
}

export function isUserInGroup(
  user: UserProfile | null | undefined,
  groupId: string,
  groups: WorkGroup[] = []
): boolean {
  if (!groupId) return true;
  if (!user) return false;
  if (user.groupId === groupId) return true;
  return groups.some((g) => g.id === groupId && g.leaderId === user.uid);
}

export function getAssignableUsers(
  actor: UserProfile,
  allUsers: UserProfile[],
  _selectedProject?: Project | null,
  _projects: Project[] = [],
  groups: WorkGroup[] = [],
  selectedGroupId?: string
): UserProfile[] {
  if (!actor || !actor.isActive) return [];
  const activeUsers = allUsers.filter((u) => u.isActive);
  if (selectedGroupId) {
    return activeUsers.filter((u) => isUserInGroup(u, selectedGroupId, groups));
  }
  return activeUsers;
}

export function canAssignToOthers(actor: UserProfile | null | undefined, _projects: Project[]): boolean {
  return Boolean(actor && actor.isActive);
}

export function isTaskDesignatedReviewer(
  actor: UserProfile | null | undefined,
  task: TaskItem
): boolean {
  if (!actor || !actor.isActive) return false;
  if (!task.reviewerId) {
    return actor.uid === task.creatorId || isLeadershipUser(actor);
  }
  return actor.uid === task.reviewerId;
}

export function canApproveTask(
  actor: UserProfile | null | undefined,
  task: TaskItem
): boolean {
  if (!actor || !actor.isActive) return false;
  return (
    !task.isLocked &&
    task.status === 'CHO_XAC_NHAN' &&
    task.submissionStatus === 'DA_NOP' &&
    isTaskDesignatedReviewer(actor, task)
  );
}

export function canReviewTask(
  actor: UserProfile | null | undefined,
  task: TaskItem,
  projects: Project[],
  groups: WorkGroup[] = []
): boolean {
  if (!actor || !actor.isActive) return false;
  if (isTaskDesignatedReviewer(actor, task)) return true;
  if (isLeadershipUser(actor)) return true;
  if (task.projectId && projects.some((p) => p.id === task.projectId && p.pmId === actor.uid)) {
    return true;
  }
  if (task.groupId && groups.some((g) => g.id === task.groupId && g.leaderId === actor.uid)) {
    return true;
  }
  return false;
}

export function canEditTaskMetadata(
  actor: UserProfile | null | undefined,
  _task: TaskItem,
  _projects: Project[],
  _groups: WorkGroup[] = []
): boolean {
  return Boolean(actor && actor.isActive);
}

export function canCancelTask(
  actor: UserProfile | null | undefined,
  task: TaskItem,
  _projects: Project[],
  _groups: WorkGroup[] = []
): boolean {
  return Boolean(actor && actor.isActive && !task.isLocked);
}

export function getVisibleTasks(
  actor: UserProfile | null | undefined,
  tasks: TaskItem[],
  _projects: Project[],
  _groups: WorkGroup[] = []
): TaskItem[] {
  if (!actor || !actor.isActive) return [];
  return tasks;
}

export function getVisibleWorkLogs(
  actor: UserProfile | null | undefined,
  workLogs: WorkLog[],
  _visibleTasks: TaskItem[],
  _projects: Project[],
  _groups: WorkGroup[] = []
): WorkLog[] {
  if (!actor || !actor.isActive) return [];
  return workLogs;
}

export function getVisibleAuditLogs(
  actor: UserProfile | null | undefined,
  auditLogs: SystemAuditLog[],
  _visibleTasks: TaskItem[],
  _projects: Project[]
): SystemAuditLog[] {
  if (!actor || !actor.isActive) return [];
  return auditLogs;
}

export function buildParticipantIds(params: {
  creatorId: string;
  assigneeId: string;
  reviewerId: string;
  groupId: string;
  project?: Project | null;
  allUsers: UserProfile[];
  extraIds?: string[];
}): string[] {
  const ids = new Set<string>([
    params.creatorId,
    params.assigneeId,
    params.reviewerId,
    ...(params.extraIds || []),
  ]);

  for (const u of params.allUsers) {
    if (
      u.roles.includes('ADMIN') ||
      u.roles.includes('TRUONG_PHONG') ||
      u.roles.includes('PHO_PHONG')
    ) {
      ids.add(u.uid);
    }
    if (params.groupId && u.groupId === params.groupId && u.roles.includes('TRUONG_NHOM')) {
      ids.add(u.uid);
    }
  }

  if (params.project?.pmId) {
    ids.add(params.project.pmId);
  }

  return Array.from(ids).filter(Boolean).slice(0, 50);
}
