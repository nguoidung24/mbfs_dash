export type RoleCode =
  | 'ADMIN'
  | 'TRUONG_PHONG'
  | 'PHO_PHONG'
  | 'QUAN_LY_DU_AN'
  | 'TRUONG_NHOM'
  | 'CHUYEN_VIEN';

export type ProjectStatus =
  | 'CHUAN_BI'
  | 'DANG_THUC_HIEN'
  | 'TAM_DUNG'
  | 'HOAN_THANH'
  | 'DONG';

export type TaskPriority = 'THAP' | 'TRUNG_BINH' | 'CAO' | 'KHAN_CAP';

export type TaskStatus =
  | 'MOI'
  | 'DANG_THUC_HIEN'
  | 'CHO_XAC_NHAN'
  | 'CHUA_HOAN_THANH'
  | 'HOAN_THANH'
  | 'TAM_HOAN'
  | 'HUY_CHO_XAC_NHAN'
  | 'HUY';

export type EffectiveTaskStatus =
  | 'CHUA_BAT_DAU'
  | 'DANG_THUC_HIEN'
  | 'QUA_HAN'
  | 'CHO_XAC_NHAN'
  | 'CHUA_HOAN_THANH'
  | 'HOAN_THANH'
  | 'TAM_HOAN'
  | 'HUY_CHO_XAC_NHAN'
  | 'HUY';

export type SubmissionStatus = 'CHUA_NOP' | 'DA_NOP';

export type ReviewResult = 'CHO_XAC_NHAN' | 'DA_HOAN_THANH' | 'CHUA_HOAN_THANH';

export interface UserProfile {
  uid: string;
  username?: string;
  authUid?: string;
  encryptedAccount?: string;
  mustChangePassword?: boolean;
  employeeCode: string;
  fullName: string;
  title?: string;
  roles: RoleCode[];
  groupId?: string;
  managerId?: string;
  isActive: boolean;
  departmentId: string;
  email?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface EncryptedAccountPayload {
  username: string;
  employeeCode: string;
  fullName: string;
  title: string;
  email: string;
}

export interface AuthBinding {
  authUid: string;
  userId: string;
  departmentId: string;
  isActive: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WorkGroup {
  id: string;
  code: string;
  name: string;
  description?: string;
  encryptedGroup?: string;
  leaderId: string;
  memberUids: string[];
  departmentId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface Project {
  id: string;
  code: string;
  name: string;
  description?: string;
  encryptedProject?: string;
  startDate?: string;
  expectedEndDate?: string;
  status: ProjectStatus;
  pmId: string;
  memberIds: string[];
  labels?: string[];
  createdBy: string;
  departmentId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TaskAssignmentPeriod {
  userId: string;
  fromDate: string;
  toDate?: string;
}

export interface TaskItem {
  id: string;
  code: string;
  title: string;
  description?: string;
  encryptedTask?: string;
  projectId?: string;
  groupId: string;
  creatorId: string;
  assigneeId: string;
  submitterId?: string;
  reviewerId: string;
  parentTaskId?: string;
  priority: TaskPriority;
  startDate?: string;
  dueDate?: string;
  cancelledDate?: string;
  estimatedHours?: number;
  labels?: string[];
  status: TaskStatus;
  submissionStatus: SubmissionStatus;
  submissionNote?: string;
  reviewResult: ReviewResult;
  reviewNote?: string;
  isLocked: boolean;
  assignmentPeriods?: TaskAssignmentPeriod[];
  participantIds: string[];
  departmentId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface TaskSubtask {
  id: string;
  title: string;
  encryptedSubtask?: string;
  isDone: boolean;
  createdBy: string;
  taskParticipantIds: string[];
  createdAt?: unknown;
}

export interface TaskComment {
  id: string;
  authorId: string;
  authorName: string;
  content: string;
  encryptedComment?: string;
  mentions?: string[];
  taskParticipantIds: string[];
  createdAt?: unknown;
}

export interface TaskAuditLog {
  id: string;
  actorId: string;
  actorName: string;
  action: string;
  detail: string;
  encryptedLog?: string;
  taskParticipantIds: string[];
  createdAt?: unknown;
}

export interface WorkLog {
  id: string;
  userId: string;
  taskId: string;
  projectId?: string;
  workDate: string;
  workDateNum: number;
  hours: number;
  progressPercent?: number;
  note: string;
  encryptedWorkLog?: string;
  viewerIds: string[];
  departmentId: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WorkLogUnlock {
  id: string;
  userId: string;
  workDate: string;
  unlockedBy: string;
  reason: string;
  encryptedUnlock?: string;
  departmentId: string;
  unlockedAt?: unknown;
}

export interface SystemConfig {
  lockHour: number;
  lockMinute: number;
  reminderHour: number;
  reminderMinute: number;
  timezone: string;
  defaultLabels: string[];
  workingWeekdays?: number[];
  holidays?: string[];
  extraWorkingDates?: string[];
  allowPastTaskDates?: boolean;
  encryptedConfig?: string;
  departmentId?: string;
  updatedBy?: string;
  updatedAt?: unknown;
}

export interface SystemAuditLog {
  id: string;
  actorId: string;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
  encryptedLog?: string;
  viewerIds: string[];
  departmentId: string;
  createdAt?: unknown;
}

export const DEPARTMENT_ID = 'DAMA2';
export const DEFAULT_ADMIN_USERNAME = 'mbfs_admin';

export const ROLE_LABELS: Record<RoleCode, string> = {
  ADMIN: 'Quản trị hệ thống',
  TRUONG_PHONG: 'Trưởng phòng',
  PHO_PHONG: 'Phó phòng',
  QUAN_LY_DU_AN: 'Quản lý dự án',
  TRUONG_NHOM: 'Trưởng nhóm',
  CHUYEN_VIEN: 'Chuyên viên',
};

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  CHUAN_BI: 'Chuẩn bị',
  DANG_THUC_HIEN: 'Đang thực hiện',
  TAM_DUNG: 'Tạm dừng',
  HOAN_THANH: 'Đã hoàn thành',
  DONG: 'Đã đóng',
};

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  THAP: 'Thấp',
  TRUNG_BINH: 'Trung bình',
  CAO: 'Cao',
  KHAN_CAP: 'Khẩn cấp',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  MOI: 'Chưa bắt đầu',
  DANG_THUC_HIEN: 'Đang thực hiện',
  CHO_XAC_NHAN: 'Đã nộp - Chờ xác nhận',
  CHUA_HOAN_THANH: 'Chưa hoàn thành',
  HOAN_THANH: 'Hoàn thành',
  TAM_HOAN: 'Tạm hoãn',
  HUY_CHO_XAC_NHAN: 'Huỷ bỏ - Chờ xác nhận',
  HUY: 'Huỷ bỏ',
};

export const EFFECTIVE_TASK_STATUS_LABELS: Record<EffectiveTaskStatus, string> = {
  CHUA_BAT_DAU: 'Chưa bắt đầu',
  DANG_THUC_HIEN: 'Đang thực hiện',
  QUA_HAN: 'Quá hạn',
  CHO_XAC_NHAN: 'Đã nộp - Chờ xác nhận',
  CHUA_HOAN_THANH: 'Chưa hoàn thành',
  HOAN_THANH: 'Hoàn thành',
  TAM_HOAN: 'Tạm hoãn',
  HUY_CHO_XAC_NHAN: 'Huỷ bỏ - Chờ xác nhận',
  HUY: 'Huỷ bỏ',
};

export const SUBMISSION_STATUS_LABELS: Record<SubmissionStatus, string> = {
  CHUA_NOP: 'Chưa nộp kết quả',
  DA_NOP: 'Đã nộp kết quả',
};

export const REVIEW_RESULT_LABELS: Record<ReviewResult, string> = {
  CHO_XAC_NHAN: 'Chờ xác nhận',
  DA_HOAN_THANH: 'Hoàn thành',
  CHUA_HOAN_THANH: 'Chưa hoàn thành',
};

export const KANBAN_COLUMNS: EffectiveTaskStatus[] = [
  'CHUA_BAT_DAU',
  'DANG_THUC_HIEN',
  'QUA_HAN',
  'CHO_XAC_NHAN',
  'CHUA_HOAN_THANH',
  'HOAN_THANH',
  'HUY_CHO_XAC_NHAN',
  'TAM_HOAN',
];
