import {
  Project,
  RoleCode,
  SystemAuditLog,
  TaskItem,
  UserProfile,
  WorkGroup,
  WorkLog,
} from '../types/domain';
import { auth, DAMA2_SUPER_ADMIN_EMAIL } from './firebase';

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

export function isRootGmailAdmin(user: UserProfile | null | undefined): boolean {
  if (!isAdminUser(user)) return false;
  const authEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  return authEmail === DAMA2_SUPER_ADMIN_EMAIL;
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
  return isLeadershipUser(user);
}

export function canManageGroups(user: UserProfile | null | undefined): boolean {
  return isLeadershipUser(user);
}

export function canViewAdminSection(user: UserProfile | null | undefined): boolean {
  return isLeadershipUser(user);
}

export function canConfigureWorkCalendar(user: UserProfile | null | undefined): boolean {
  return isLeadershipUser(user);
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
  if (isLeadershipUser(actor)) return projects;
  return projects.filter((p) => p.pmId === actor.uid);
}

export function isDirectlyInvolvedInTask(
  actor: UserProfile | null | undefined,
  task: TaskItem
): boolean {
  if (!actor || !actor.isActive) return false;
  if (
    task.creatorId === actor.uid ||
    task.assigneeId === actor.uid ||
    (task.submitterId && task.submitterId === actor.uid) ||
    task.reviewerId === actor.uid
  ) {
    return true;
  }
  if (
    Array.isArray(task.assignmentPeriods) &&
    task.assignmentPeriods.some((p) => p.userId === actor.uid)
  ) {
    return true;
  }
  return false;
}

export function getVisibleProjects(
  actor: UserProfile | null | undefined,
  projects: Project[],
  tasks: TaskItem[] = []
): Project[] {
  if (!actor || !actor.isActive) return [];
  if (isLeadershipUser(actor)) return projects;
  const relatedTaskProjectIds = new Set(
    tasks
      .filter((t) => Boolean(t.projectId) && isDirectlyInvolvedInTask(actor, t))
      .map((t) => t.projectId)
  );
  return projects.filter(
    (p) =>
      p.pmId === actor.uid ||
      p.createdBy === actor.uid ||
      p.memberIds.includes(actor.uid) ||
      relatedTaskProjectIds.has(p.id)
  );
}

export function getManagedGroupIds(
  actor: UserProfile | null | undefined,
  groups: WorkGroup[] = []
): Set<string> {
  const ids = new Set<string>();
  if (!actor || !actor.isActive) return ids;
  if (isLeadershipUser(actor)) {
    for (const g of groups) ids.add(g.id);
    return ids;
  }
  for (const g of groups) {
    if (
      g.leaderId === actor.uid ||
      (actor.groupId === g.id && hasRole(actor, 'TRUONG_NHOM'))
    ) {
      ids.add(g.id);
    }
  }
  return ids;
}

export function getScopedGroups(
  actor: UserProfile | null | undefined,
  groups: WorkGroup[]
): WorkGroup[] {
  if (!actor || !actor.isActive) return [];
  if (isLeadershipUser(actor)) return groups;
  const managedIds = getManagedGroupIds(actor, groups);
  return groups.filter(
    (g) =>
      managedIds.has(g.id) ||
      g.id === actor.groupId ||
      g.leaderId === actor.uid ||
      (Array.isArray(g.memberUids) && g.memberUids.includes(actor.uid))
  );
}

export function getScopedUsers(
  actor: UserProfile | null | undefined,
  allUsers: UserProfile[],
  projects: Project[],
  groups: WorkGroup[] = []
): UserProfile[] {
  if (!actor || !actor.isActive) return [];
  const activeUsers = allUsers.filter((u) => u.isActive);
  if (isLeadershipUser(actor)) return activeUsers;

  const allowedIds = new Set<string>([actor.uid]);
  const managedGroupIds = getManagedGroupIds(actor, groups);
  if (managedGroupIds.size > 0) {
    for (const u of activeUsers) {
      for (const gid of managedGroupIds) {
        if (isUserInGroup(u, gid, groups)) {
          allowedIds.add(u.uid);
          break;
        }
      }
    }
  }
  for (const p of projects) {
    if (p.pmId === actor.uid) {
      allowedIds.add(p.pmId);
      for (const mId of p.memberIds || []) {
        allowedIds.add(mId);
      }
    }
  }
  for (const u of activeUsers) {
    if (u.managerId === actor.uid) {
      allowedIds.add(u.uid);
    }
  }
  return activeUsers.filter((u) => allowedIds.has(u.uid));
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

export function canAssignToOthers(
  actor: UserProfile | null | undefined,
  _projects: Project[] = []
): boolean {
  return isLeadershipUser(actor);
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

export function canSubmitTask(
  actor: UserProfile | null | undefined,
  task: TaskItem
): boolean {
  if (!actor || !actor.isActive || task.isLocked) return false;
  return actor.uid === task.assigneeId;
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

export function isTaskRelatedToUser(
  actor: UserProfile | null | undefined,
  task: TaskItem,
  projects: Project[],
  groups: WorkGroup[] = [],
  allTasks: TaskItem[] = []
): boolean {
  if (!actor || !actor.isActive) return false;
  if (isLeadershipUser(actor)) return true;
  if (isDirectlyInvolvedInTask(actor, task)) return true;

  if (
    task.projectId &&
    projects.some((p) => p.id === task.projectId && p.pmId === actor.uid)
  ) {
    return true;
  }

  if (task.groupId) {
    const managedGroupIds = getManagedGroupIds(actor, groups);
    if (managedGroupIds.has(task.groupId)) {
      return true;
    }
  }

  if (
    allTasks.some(
      (child) =>
        child.parentTaskId === task.id && isDirectlyInvolvedInTask(actor, child)
    )
  ) {
    return true;
  }

  return false;
}

export function getVisibleTasks(
  actor: UserProfile | null | undefined,
  tasks: TaskItem[],
  projects: Project[],
  groups: WorkGroup[] = []
): TaskItem[] {
  if (!actor || !actor.isActive) return [];
  if (isLeadershipUser(actor)) return tasks;
  return tasks.filter((t) => isTaskRelatedToUser(actor, t, projects, groups, tasks));
}

export function getVisibleWorkLogs(
  actor: UserProfile | null | undefined,
  workLogs: WorkLog[],
  visibleTasks: TaskItem[],
  _projects: Project[],
  _groups: WorkGroup[] = []
): WorkLog[] {
  if (!actor || !actor.isActive) return [];
  if (isLeadershipUser(actor)) return workLogs;
  const visibleTaskIds = new Set(visibleTasks.map((t) => t.id));
  return workLogs.filter(
    (w) => w.userId === actor.uid || visibleTaskIds.has(w.taskId)
  );
}

export function getVisibleAuditLogs(
  actor: UserProfile | null | undefined,
  auditLogs: SystemAuditLog[],
  visibleTasks: TaskItem[],
  projects: Project[]
): SystemAuditLog[] {
  if (!actor || !actor.isActive) return [];
  if (isLeadershipUser(actor)) return auditLogs;
  const visibleTaskIds = new Set(visibleTasks.map((t) => t.id));
  const visibleProjectIds = new Set(
    getVisibleProjects(actor, projects, visibleTasks).map((p) => p.id)
  );
  return auditLogs.filter((log) => {
    if (log.actorId === actor.uid) return true;
    if (log.targetType === 'task' && visibleTaskIds.has(log.targetId)) return true;
    if (log.targetType === 'project' && visibleProjectIds.has(log.targetId)) return true;
    return false;
  });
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
