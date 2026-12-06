import {
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updatePassword,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  WriteBatch,
} from 'firebase/firestore';
import {
  AuthBinding,
  DEFAULT_ADMIN_USERNAME,
  EncryptedAccountPayload,
  Project,
  ProjectStatus,
  RoleCode,
  ReviewResult,
  SubmissionStatus,
  SystemAuditLog,
  SystemConfig,
  TaskAssignmentPeriod,
  TaskAuditLog,
  TaskComment,
  TaskItem,
  TaskPriority,
  TaskStatus,
  TaskSubtask,
  UserProfile,
  WorkGroup,
  WorkLog,
  WorkLogUnlock,
} from '../types/domain';
import {
  DEFAULT_ADMIN_BOOTSTRAP_HASH,
  decryptJsonPayload,
  encryptJsonPayload,
  generateSpaceAesKeyBase64,
  importSpaceAesKey,
  validatePasswordStrength,
  verifyPassword,
} from './cryptoAuth';
import {
  auth,
  DAMA2_SUPER_ADMIN_EMAIL,
  db,
  getActiveSpaceId,
  getDefaultAdminUid,
  getInternalAuthEmail,
  getSystemConfigDocId,
  googleProvider,
  handleFirestoreError,
  isInternalAuthEmail,
  maskEmail,
  OperationType,
  provisionerAuth,
} from './firebase';
import {
  buildParticipantIds,
  canApproveTask,
  canAssignToOthers,
  canCancelTask,
  canConfigureWorkCalendar,
  canManageGroups,
  canManageProjectMembers,
  canManageUsers,
  canSubmitTask,
  hasRole,
  isAdminUser,
  isRootGmailAdmin,
  isUserInGroup,
} from './rbac';
import {
  dateStrToNum,
  DEFAULT_WORKING_WEEKDAYS,
  enumerateDateRange,
  formatDisplayDate,
  getDateStrFromTimestamp,
  getVietnamNowParts,
  getWeekdayLabelVi,
} from './time';

const SESSION_STORAGE_KEY = 'dama2_session';
const spaceKeyCache = new Map<string, CryptoKey>();

export interface StoredSession {
  userId: string;
  username: string;
  spaceId?: string;
}

export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidUsernameFormat(username: string): boolean {
  return (
    username.length >= 2 &&
    username.length <= 64 &&
    /^[a-z0-9._-]+$/.test(username)
  );
}

export function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

const VALID_ROLE_CODES: RoleCode[] = [
  'ADMIN',
  'TRUONG_PHONG',
  'PHO_PHONG',
  'QUAN_LY_DU_AN',
  'TRUONG_NHOM',
  'CHUYEN_VIEN',
];

function sanitizeRolesList(roles: unknown): RoleCode[] {
  if (!Array.isArray(roles)) return ['CHUYEN_VIEN'];
  const filtered = Array.from(
    new Set(roles.filter((r): r is RoleCode => VALID_ROLE_CODES.includes(r as RoleCode)))
  ).slice(0, 6);
  return filtered.length > 0 ? filtered : ['CHUYEN_VIEN'];
}

function isFirestoreTimestampValue(value: unknown): value is Timestamp {
  if (value instanceof Timestamp) return true;
  if (typeof value === 'object' && value !== null) {
    const obj = value as { seconds?: unknown; nanoseconds?: unknown };
    return typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number';
  }
  return false;
}

async function upsertAuthBinding(params: {
  authUid: string;
  userId: string;
  departmentId: string;
  isActive: boolean;
}): Promise<void> {
  const bindingRef = doc(db, 'authBindings', params.authUid);
  const bindingSnap = await getDocFromServer(bindingRef);
  if (bindingSnap.exists()) {
    const bData = bindingSnap.data() as Record<string, unknown>;
    await updateDoc(bindingRef, {
      userId: params.userId,
      isActive: params.isActive,
      ...(isFirestoreTimestampValue(bData?.createdAt) ? {} : { createdAt: serverTimestamp() }),
      updatedAt: serverTimestamp(),
    });
  } else {
    await setDoc(bindingRef, {
      authUid: params.authUid,
      userId: params.userId,
      departmentId: params.departmentId,
      isActive: params.isActive,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
}

export function clearSpaceKeyCache(spaceId?: string): void {
  if (spaceId) {
    spaceKeyCache.delete(spaceId);
  } else {
    spaceKeyCache.clear();
  }
}

export async function getSpaceAesKey(
  spaceId: string = getActiveSpaceId()
): Promise<CryptoKey | null> {
  const cached = spaceKeyCache.get(spaceId);
  if (cached) return cached;
  try {
    const snap = await getDocFromServer(doc(db, 'spaceKeys', spaceId));
    if (!snap.exists()) return null;
    const data = snap.data() as { keyBase64?: string };
    if (!data.keyBase64) return null;
    const key = await importSpaceAesKey(data.keyBase64);
    spaceKeyCache.set(spaceId, key);
    return key;
  } catch {
    return null;
  }
}

export async function getOrInitSpaceAesKey(
  spaceId: string = getActiveSpaceId()
): Promise<CryptoKey> {
  const existing = await getSpaceAesKey(spaceId);
  if (existing) return existing;

  const keyBase64 = await generateSpaceAesKeyBase64();
  await setDoc(doc(db, 'spaceKeys', spaceId), {
    spaceId,
    keyBase64,
    alg: 'AES-256-GCM',
    createdAt: serverTimestamp(),
  });
  const key = await importSpaceAesKey(keyBase64);
  spaceKeyCache.set(spaceId, key);
  return key;
}

export async function encryptAccountData(
  key: CryptoKey,
  payload: EncryptedAccountPayload
): Promise<string> {
  return encryptJsonPayload(key, payload);
}

export async function encryptPrivateData(
  key: CryptoKey,
  pii: { email: string }
): Promise<string> {
  return encryptJsonPayload(key, pii);
}

export async function decryptPrivateEmail(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<string> {
  if (typeof raw.encryptedPrivate === 'string' && spaceKey) {
    const dec = await decryptJsonPayload<{ email?: string }>(
      spaceKey,
      raw.encryptedPrivate
    );
    if (dec && typeof dec.email === 'string') {
      return dec.email;
    }
  }
  return typeof raw.email === 'string' ? raw.email : '';
}

export async function decodeUserProfileDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null,
  fallbackDocId?: string
): Promise<UserProfile> {
  let payload: EncryptedAccountPayload | null = null;
  if (typeof raw.encryptedAccount === 'string' && spaceKey) {
    payload = await decryptJsonPayload<EncryptedAccountPayload>(
      spaceKey,
      raw.encryptedAccount
    );
  }
  const uid = String(raw.uid || fallbackDocId || '');
  return {
    uid,
    authUid: typeof raw.authUid === 'string' ? raw.authUid : undefined,
    encryptedAccount:
      typeof raw.encryptedAccount === 'string' ? raw.encryptedAccount : undefined,
    mustChangePassword:
      typeof raw.mustChangePassword === 'boolean' ? raw.mustChangePassword : false,
    username: payload?.username || (typeof raw.username === 'string' ? raw.username : ''),
    employeeCode:
      payload?.employeeCode ||
      (typeof raw.employeeCode === 'string' ? raw.employeeCode : uid.slice(0, 10)),
    fullName:
      payload?.fullName ||
      (typeof raw.fullName === 'string' ? raw.fullName : 'Nhân sự'),
    title: payload?.title ?? (typeof raw.title === 'string' ? raw.title : ''),
    email: payload?.email ?? (typeof raw.email === 'string' ? raw.email : ''),
    roles: Array.isArray(raw.roles) ? (raw.roles as RoleCode[]) : ['CHUYEN_VIEN'],
    groupId: typeof raw.groupId === 'string' ? raw.groupId : '',
    managerId: typeof raw.managerId === 'string' ? raw.managerId : '',
    isActive: typeof raw.isActive === 'boolean' ? raw.isActive : true,
    departmentId:
      typeof raw.departmentId === 'string' ? raw.departmentId : getActiveSpaceId(),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

export const ENCRYPTED_PLACEHOLDER = '[Đã mã hóa]';

export async function decodeUserProfiles(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<UserProfile[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeUserProfileDoc(r, spaceKey)));
}

export async function decodeWorkGroupDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<WorkGroup> {
  let dec: { code?: string; name?: string; description?: string } | null = null;
  if (typeof raw.encryptedGroup === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ code?: string; name?: string; description?: string }>(
      spaceKey,
      raw.encryptedGroup
    );
  }
  const rawCode = typeof raw.code === 'string' && raw.code !== ENCRYPTED_PLACEHOLDER ? raw.code : '';
  const rawName = typeof raw.name === 'string' && raw.name !== ENCRYPTED_PLACEHOLDER ? raw.name : '';
  return {
    ...(raw as unknown as WorkGroup),
    code: dec?.code ?? (rawCode || String(raw.id || '')),
    name: dec?.name ?? (rawName || rawCode || 'Nhóm việc'),
    description: dec?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
  };
}

export async function decodeWorkGroups(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<WorkGroup[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeWorkGroupDoc(r, spaceKey)));
}

export async function decodeProjectDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<Project> {
  let dec: {
    code?: string;
    name?: string;
    description?: string;
    startDate?: string;
    expectedEndDate?: string;
    labels?: string[];
  } | null = null;
  if (typeof raw.encryptedProject === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      code?: string;
      name?: string;
      description?: string;
      startDate?: string;
      expectedEndDate?: string;
      labels?: string[];
    }>(spaceKey, raw.encryptedProject);
  }
  const rawCode = typeof raw.code === 'string' && raw.code !== ENCRYPTED_PLACEHOLDER ? raw.code : '';
  const rawName = typeof raw.name === 'string' && raw.name !== ENCRYPTED_PLACEHOLDER ? raw.name : '';
  return {
    ...(raw as unknown as Project),
    code: dec?.code ?? (rawCode || String(raw.id || '')),
    name: dec?.name ?? (rawName || rawCode || 'Dự án'),
    description: dec?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
    startDate: dec?.startDate ?? (typeof raw.startDate === 'string' ? raw.startDate : ''),
    expectedEndDate:
      dec?.expectedEndDate ?? (typeof raw.expectedEndDate === 'string' ? raw.expectedEndDate : ''),
    labels: Array.isArray(dec?.labels)
      ? dec.labels
      : Array.isArray(raw.labels)
      ? (raw.labels as string[])
      : [],
  };
}

export async function decodeProjects(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<Project[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeProjectDoc(r, spaceKey)));
}

export async function decodeTaskDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<TaskItem> {
  let dec: {
    code?: string;
    title?: string;
    description?: string;
    submissionNote?: string;
    reviewNote?: string;
    startDate?: string;
    dueDate?: string;
    cancelledDate?: string;
    estimatedHours?: number;
    labels?: string[];
    submitterId?: string;
    assignmentPeriods?: TaskAssignmentPeriod[];
  } | null = null;
  if (typeof raw.encryptedTask === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      code?: string;
      title?: string;
      description?: string;
      submissionNote?: string;
      reviewNote?: string;
      startDate?: string;
      dueDate?: string;
      cancelledDate?: string;
      estimatedHours?: number;
      labels?: string[];
      submitterId?: string;
      assignmentPeriods?: TaskAssignmentPeriod[];
    }>(spaceKey, raw.encryptedTask);
  }
  const rawCode = typeof raw.code === 'string' && raw.code !== ENCRYPTED_PLACEHOLDER ? raw.code : '';
  const rawTitle = typeof raw.title === 'string' && raw.title !== ENCRYPTED_PLACEHOLDER ? raw.title : '';
  const rawReviewNote =
    typeof raw.reviewNote === 'string' && raw.reviewNote !== ENCRYPTED_PLACEHOLDER ? raw.reviewNote : '';
  return {
    ...(raw as unknown as TaskItem),
    code: dec?.code ?? (rawCode || String(raw.id || '')),
    title: dec?.title ?? (rawTitle || rawCode || 'Công việc'),
    description: dec?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
    submissionNote:
      dec?.submissionNote ?? (typeof raw.submissionNote === 'string' ? raw.submissionNote : ''),
    reviewNote: dec?.reviewNote ?? rawReviewNote,
    startDate: dec?.startDate ?? (typeof raw.startDate === 'string' ? raw.startDate : ''),
    dueDate: dec?.dueDate ?? (typeof raw.dueDate === 'string' ? raw.dueDate : ''),
    cancelledDate:
      dec?.cancelledDate ?? (typeof raw.cancelledDate === 'string' ? raw.cancelledDate : ''),
    estimatedHours:
      typeof dec?.estimatedHours === 'number'
        ? dec.estimatedHours
        : typeof raw.estimatedHours === 'number'
        ? raw.estimatedHours
        : 0,
    labels: Array.isArray(dec?.labels)
      ? dec.labels
      : Array.isArray(raw.labels)
      ? (raw.labels as string[])
      : [],
    submitterId:
      dec?.submitterId ?? (typeof raw.submitterId === 'string' ? raw.submitterId : ''),
    assignmentPeriods: Array.isArray(dec?.assignmentPeriods)
      ? dec.assignmentPeriods
      : Array.isArray(raw.assignmentPeriods)
      ? (raw.assignmentPeriods as TaskAssignmentPeriod[])
      : undefined,
  };
}

export async function decodeTasks(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<TaskItem[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeTaskDoc(r, spaceKey)));
}

export async function decodeSubtaskDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<TaskSubtask> {
  let dec: { title?: string } | null = null;
  if (typeof raw.encryptedSubtask === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ title?: string }>(spaceKey, raw.encryptedSubtask);
  }
  const rawTitle = typeof raw.title === 'string' && raw.title !== ENCRYPTED_PLACEHOLDER ? raw.title : '';
  return {
    ...(raw as unknown as TaskSubtask),
    title: dec?.title ?? rawTitle,
  };
}

export async function decodeSubtasks(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<TaskSubtask[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeSubtaskDoc(r, spaceKey)));
}

export async function decodeTaskCommentDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<TaskComment> {
  let dec: { authorName?: string; content?: string } | null = null;
  if (typeof raw.encryptedComment === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ authorName?: string; content?: string }>(
      spaceKey,
      raw.encryptedComment
    );
  }
  return {
    ...(raw as unknown as TaskComment),
    authorName: dec?.authorName ?? (typeof raw.authorName === 'string' ? raw.authorName : ''),
    content: dec?.content ?? (typeof raw.content === 'string' ? raw.content : ''),
  };
}

export async function decodeTaskAuditLogDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<TaskAuditLog> {
  let dec: { actorName?: string; action?: string; detail?: string } | null = null;
  if (typeof raw.encryptedLog === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ actorName?: string; action?: string; detail?: string }>(
      spaceKey,
      raw.encryptedLog
    );
  }
  return {
    ...(raw as unknown as TaskAuditLog),
    actorName: dec?.actorName ?? (typeof raw.actorName === 'string' ? raw.actorName : ''),
    action: dec?.action ?? (typeof raw.action === 'string' ? raw.action : ''),
    detail: dec?.detail ?? (typeof raw.detail === 'string' ? raw.detail : ''),
  };
}

export async function decodeTaskAuditLogs(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<TaskAuditLog[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeTaskAuditLogDoc(r, spaceKey)));
}

export async function decodeSystemAuditLogDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<SystemAuditLog> {
  let dec: {
    actorName?: string;
    action?: string;
    detail?: string;
    targetType?: string;
    targetId?: string;
  } | null = null;
  if (typeof raw.encryptedLog === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      actorName?: string;
      action?: string;
      detail?: string;
      targetType?: string;
      targetId?: string;
    }>(spaceKey, raw.encryptedLog);
  }
  return {
    ...(raw as unknown as SystemAuditLog),
    actorName: dec?.actorName ?? (typeof raw.actorName === 'string' ? raw.actorName : ''),
    action: dec?.action ?? (typeof raw.action === 'string' ? raw.action : ''),
    detail: dec?.detail ?? (typeof raw.detail === 'string' ? raw.detail : ''),
    targetType: dec?.targetType ?? (typeof raw.targetType === 'string' ? raw.targetType : ''),
    targetId: dec?.targetId ?? (typeof raw.targetId === 'string' ? raw.targetId : ''),
  };
}

export async function decodeSystemAuditLogs(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<SystemAuditLog[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeSystemAuditLogDoc(r, spaceKey)));
}

export async function decodeWorkLogDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<WorkLog> {
  let dec: {
    workDate?: string;
    workDateNum?: number;
    hours?: number;
    progressPercent?: number;
    note?: string;
  } | null = null;
  if (typeof raw.encryptedWorkLog === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      workDate?: string;
      workDateNum?: number;
      hours?: number;
      progressPercent?: number;
      note?: string;
    }>(spaceKey, raw.encryptedWorkLog);
  }
  const workDate = dec?.workDate ?? (typeof raw.workDate === 'string' ? raw.workDate : '1970-01-01');
  const workDateNum =
    typeof dec?.workDateNum === 'number'
      ? dec.workDateNum
      : typeof raw.workDateNum === 'number'
      ? raw.workDateNum
      : dateStrToNum(workDate);
  return {
    ...(raw as unknown as WorkLog),
    workDate,
    workDateNum,
    hours: typeof dec?.hours === 'number' ? dec.hours : Number(raw.hours) || 0,
    progressPercent:
      typeof dec?.progressPercent === 'number'
        ? dec.progressPercent
        : typeof raw.progressPercent === 'number'
        ? raw.progressPercent
        : 0,
    note: dec?.note ?? (typeof raw.note === 'string' ? raw.note : ''),
  };
}

export async function decodeWorkLogs(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<WorkLog[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeWorkLogDoc(r, spaceKey)));
}

export async function decodeWorkLogUnlockDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<WorkLogUnlock> {
  let dec: { workDate?: string; reason?: string } | null = null;
  if (typeof raw.encryptedUnlock === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ workDate?: string; reason?: string }>(
      spaceKey,
      raw.encryptedUnlock
    );
  }
  return {
    ...(raw as unknown as WorkLogUnlock),
    workDate: dec?.workDate ?? (typeof raw.workDate === 'string' ? raw.workDate : ''),
    reason: dec?.reason ?? (typeof raw.reason === 'string' ? raw.reason : ''),
  };
}

export async function decodeWorkLogUnlocks(
  rawList: Array<Record<string, unknown>>,
  spaceId: string = getActiveSpaceId()
): Promise<WorkLogUnlock[]> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return Promise.all(rawList.map((r) => decodeWorkLogUnlockDoc(r, spaceKey)));
}

export async function decodeSystemConfigDoc(
  raw: Record<string, unknown>,
  spaceKey: CryptoKey | null
): Promise<SystemConfig> {
  let dec: {
    lockHour?: number;
    lockMinute?: number;
    reminderHour?: number;
    reminderMinute?: number;
    timezone?: string;
    defaultLabels?: string[];
    workingWeekdays?: number[];
    holidays?: string[];
    extraWorkingDates?: string[];
    allowPastTaskDates?: boolean;
  } | null = null;
  if (typeof raw.encryptedConfig === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      lockHour?: number;
      lockMinute?: number;
      reminderHour?: number;
      reminderMinute?: number;
      timezone?: string;
      defaultLabels?: string[];
      workingWeekdays?: number[];
      holidays?: string[];
      extraWorkingDates?: string[];
      allowPastTaskDates?: boolean;
    }>(spaceKey, raw.encryptedConfig);
  }
  const rawTimezone =
    typeof raw.timezone === 'string' && raw.timezone !== ENCRYPTED_PLACEHOLDER
      ? raw.timezone
      : 'Asia/Ho_Chi_Minh';
  return {
    ...(raw as unknown as SystemConfig),
    lockHour:
      typeof dec?.lockHour === 'number'
        ? dec.lockHour
        : typeof raw.lockHour === 'number' && typeof raw.encryptedConfig !== 'string'
        ? raw.lockHour
        : 23,
    lockMinute:
      typeof dec?.lockMinute === 'number'
        ? dec.lockMinute
        : typeof raw.lockMinute === 'number' && typeof raw.encryptedConfig !== 'string'
        ? raw.lockMinute
        : 59,
    reminderHour:
      typeof dec?.reminderHour === 'number'
        ? dec.reminderHour
        : typeof raw.reminderHour === 'number' && typeof raw.encryptedConfig !== 'string'
        ? raw.reminderHour
        : 17,
    reminderMinute:
      typeof dec?.reminderMinute === 'number'
        ? dec.reminderMinute
        : typeof raw.reminderMinute === 'number' && typeof raw.encryptedConfig !== 'string'
        ? raw.reminderMinute
        : 30,
    timezone: dec?.timezone ?? rawTimezone,
    defaultLabels: Array.isArray(dec?.defaultLabels)
      ? dec.defaultLabels
      : Array.isArray(raw.defaultLabels)
      ? (raw.defaultLabels as string[])
      : [],
    workingWeekdays: Array.isArray(dec?.workingWeekdays)
      ? dec.workingWeekdays
      : Array.isArray(raw.workingWeekdays)
      ? (raw.workingWeekdays as number[])
      : undefined,
    holidays: Array.isArray(dec?.holidays)
      ? dec.holidays
      : Array.isArray(raw.holidays)
      ? (raw.holidays as string[])
      : [],
    extraWorkingDates: Array.isArray(dec?.extraWorkingDates)
      ? dec.extraWorkingDates
      : Array.isArray(raw.extraWorkingDates)
      ? (raw.extraWorkingDates as string[])
      : [],
    allowPastTaskDates:
      typeof dec?.allowPastTaskDates === 'boolean'
        ? dec.allowPastTaskDates
        : Boolean(raw.allowPastTaskDates),
  };
}

export async function decodeSystemConfig(
  raw: Record<string, unknown>,
  spaceId: string = getActiveSpaceId()
): Promise<SystemConfig> {
  const spaceKey = await getSpaceAesKey(spaceId);
  return decodeSystemConfigDoc(raw, spaceKey);
}

export function saveSession(session: StoredSession): void {
  try {
    sessionStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        ...session,
        spaceId: session.spaceId || getActiveSpaceId(),
      })
    );
  } catch {
    // ignore restricted storage (e.g., strict incognito/iframe)
  }
}

export async function logoutSession(): Promise<void> {
  clearSpaceKeyCache();
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
  try {
    if (auth.currentUser) {
      await signOut(auth);
    }
  } catch {
    // ignore signOut errors
  }
}

export async function runBatchOps(
  ops: Array<(batch: WriteBatch) => void>,
  chunkSize: number = 400
): Promise<void> {
  const safeChunk = Math.max(1, Math.min(400, chunkSize));
  for (let i = 0; i < ops.length; i += safeChunk) {
    const chunk = ops.slice(i, i + safeChunk);
    const batch = writeBatch(db);
    for (const op of chunk) {
      op(batch);
    }
    await batch.commit();
  }
}

export async function restoreCurrentSession(): Promise<{
  user: UserProfile;
  mustChangePassword: boolean;
} | null> {
  try {
    await auth.authStateReady();
    const firebaseUser = auth.currentUser;
    if (!firebaseUser) {
      try {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      } catch {
        // ignore
      }
      return null;
    }

    const spaceId = getActiveSpaceId();
    const isInternal = isInternalAuthEmail(firebaseUser.email);
    const emailLower = (firebaseUser.email || '').trim().toLowerCase();

    const bindingSnap = await getDocFromServer(doc(db, 'authBindings', firebaseUser.uid));
    if (!bindingSnap.exists()) {
      if (!isInternal && emailLower === DAMA2_SUPER_ADMIN_EMAIL) {
        return await bootstrapOrRecoverDefaultAdmin({
          authUid: firebaseUser.uid,
          spaceId,
          isFreshBootstrap: false,
          forceMustChangePassword: false,
          customEmail: emailLower,
          customDisplayName: firebaseUser.displayName || 'Quản trị hệ thống',
        });
      }
      await logoutSession();
      return null;
    }

    const binding = bindingSnap.data() as AuthBinding;
    if (!binding.isActive || binding.departmentId !== spaceId) {
      await logoutSession();
      return null;
    }

    const [userSnap, spaceKey] = await Promise.all([
      getDocFromServer(doc(db, 'users', binding.userId)),
      getSpaceAesKey(spaceId),
    ]);

    if (!userSnap.exists()) {
      if (!isInternal && emailLower === DAMA2_SUPER_ADMIN_EMAIL) {
        return await bootstrapOrRecoverDefaultAdmin({
          authUid: firebaseUser.uid,
          spaceId,
          isFreshBootstrap: false,
          forceMustChangePassword: false,
          customEmail: emailLower,
          customDisplayName: firebaseUser.displayName || 'Quản trị hệ thống',
        });
      }
      await logoutSession();
      return null;
    }

    const rawUser = userSnap.data() as Record<string, unknown>;
    if (!rawUser.isActive) {
      await logoutSession();
      return null;
    }

    const user = await decodeUserProfileDoc(rawUser, spaceKey, binding.userId);
    saveSession({
      userId: user.uid,
      username: user.username || '',
      spaceId,
    });

    return {
      user,
      mustChangePassword: isInternal ? Boolean(rawUser.mustChangePassword) : false,
    };
  } catch {
    await logoutSession();
    return null;
  }
}

function getAuthErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    return String((err as { code?: unknown }).code || '');
  }
  return '';
}

async function ensureDefaultSystemConfig(spaceId: string, adminUid: string): Promise<void> {
  const cfgId = getSystemConfigDocId();
  const cfgRef = doc(db, 'systemConfigs', cfgId);
  const cfgSnap = await getDocFromServer(cfgRef);
  if (!cfgSnap.exists()) {
    const spaceKey = await getOrInitSpaceAesKey(spaceId);
    const defaultLabels = [
      'Hành chính',
      'Báo cáo định kỳ',
      'Văn bản trình ký',
      'Kiểm tra nội bộ',
      'Khẩn',
    ];
    const encryptedConfig = await encryptJsonPayload(spaceKey, {
      lockHour: 23,
      lockMinute: 59,
      reminderHour: 17,
      reminderMinute: 30,
      timezone: 'Asia/Ho_Chi_Minh',
      defaultLabels,
      workingWeekdays: DEFAULT_WORKING_WEEKDAYS,
      holidays: [],
      extraWorkingDates: [],
      allowPastTaskDates: false,
    });
    await setDoc(cfgRef, {
      lockHour: 0,
      lockMinute: 0,
      reminderHour: 0,
      reminderMinute: 0,
      timezone: ENCRYPTED_PLACEHOLDER,
      defaultLabels: [],
      workingWeekdays: [],
      holidays: [],
      extraWorkingDates: [],
      encryptedConfig,
      departmentId: spaceId,
      updatedBy: adminUid,
      updatedAt: serverTimestamp(),
    });
  }
}

async function bootstrapOrRecoverDefaultAdmin(params: {
  authUid: string;
  spaceId: string;
  isFreshBootstrap: boolean;
  forceMustChangePassword?: boolean;
  customEmail?: string;
  customDisplayName?: string;
}): Promise<{
  user: UserProfile;
  mustChangePassword: boolean;
}> {
  const {
    authUid,
    spaceId,
    isFreshBootstrap,
    forceMustChangePassword,
    customEmail,
    customDisplayName,
  } = params;
  const adminUid = getDefaultAdminUid();
  const userRef = doc(db, 'users', adminUid);

  const existingAdminSnap = await getDocFromServer(userRef);
  const existingRaw = existingAdminSnap.exists()
    ? (existingAdminSnap.data() as Record<string, unknown>)
    : null;

  if (existingRaw && existingRaw.isActive === false) {
    throw new Error('Tài khoản nhân sự hiện đang bị khóa. Vui lòng liên hệ Quản trị viên.');
  }

  let spaceKey = await getSpaceAesKey(spaceId);
  if (
    !spaceKey &&
    existingRaw &&
    typeof existingRaw.encryptedAccount === 'string' &&
    existingRaw.encryptedAccount.startsWith('aes256gcm$')
  ) {
    // Link authUid + authBindings first so spaceKeys can be read/initialized cleanly
    const preservedRoles =
      Array.isArray(existingRaw.roles) && existingRaw.roles.length > 0
        ? Array.from(new Set<RoleCode>(['ADMIN', ...(existingRaw.roles as RoleCode[])]))
        : (['ADMIN'] as RoleCode[]);
    const preservedMustChange =
      forceMustChangePassword !== undefined
        ? forceMustChangePassword
        : typeof existingRaw.mustChangePassword === 'boolean'
        ? existingRaw.mustChangePassword
        : isFreshBootstrap;

    await setDoc(userRef, {
      uid: adminUid,
      authUid,
      encryptedAccount: existingRaw.encryptedAccount,
      mustChangePassword: preservedMustChange,
      roles: preservedRoles,
      groupId: typeof existingRaw.groupId === 'string' ? existingRaw.groupId : '',
      managerId: typeof existingRaw.managerId === 'string' ? existingRaw.managerId : '',
      isActive: true,
      departmentId: spaceId,
      createdAt: isFirestoreTimestampValue(existingRaw.createdAt)
        ? existingRaw.createdAt
        : serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await upsertAuthBinding({
      authUid,
      userId: adminUid,
      departmentId: spaceId,
      isActive: true,
    });

    spaceKey = await getOrInitSpaceAesKey(spaceId);
    const decodedUser = await decodeUserProfileDoc(existingRaw, spaceKey, adminUid);
    if (customEmail && !decodedUser.email) {
      const encryptedPrivate = await encryptPrivateData(spaceKey, { email: customEmail });
      await setDoc(doc(db, 'users', adminUid, 'private', 'info'), {
        uid: adminUid,
        encryptedPrivate,
        updatedAt: serverTimestamp(),
      });
    }
    await ensureDefaultSystemConfig(spaceId, adminUid);
    saveSession({
      userId: adminUid,
      username: decodedUser.username || DEFAULT_ADMIN_USERNAME,
      spaceId,
    });
    return {
      user: {
        ...decodedUser,
        uid: adminUid,
        authUid,
        email: decodedUser.email || customEmail || '',
        mustChangePassword: preservedMustChange,
        roles: preservedRoles,
        isActive: true,
        departmentId: spaceId,
      },
      mustChangePassword: preservedMustChange,
    };
  }

  if (!spaceKey) {
    spaceKey = await getOrInitSpaceAesKey(spaceId);
  }

  const decodedExisting = existingRaw
    ? await decodeUserProfileDoc(existingRaw, spaceKey, adminUid)
    : null;

  const cleanDisplayName = (customDisplayName || '').trim().slice(0, 120);
  const payload: EncryptedAccountPayload = {
    username: decodedExisting?.username || DEFAULT_ADMIN_USERNAME,
    employeeCode: decodedExisting?.employeeCode || 'AD-01',
    fullName:
      decodedExisting?.fullName && decodedExisting.fullName !== 'Nhân sự'
        ? decodedExisting.fullName
        : cleanDisplayName || 'Quản trị hệ thống',
    title: decodedExisting?.title || 'Quản trị hệ thống',
    email: decodedExisting?.email || customEmail || '',
  };
  const encryptedAccount =
    existingRaw &&
    typeof existingRaw.encryptedAccount === 'string' &&
    existingRaw.encryptedAccount.startsWith('aes256gcm$')
      ? existingRaw.encryptedAccount
      : await encryptAccountData(spaceKey, payload);

  const roles: RoleCode[] =
    existingRaw && Array.isArray(existingRaw.roles) && existingRaw.roles.length > 0
      ? Array.from(new Set<RoleCode>(['ADMIN', ...(existingRaw.roles as RoleCode[])]))
      : ['ADMIN'];
  const groupId =
    existingRaw && typeof existingRaw.groupId === 'string' ? existingRaw.groupId : '';
  const managerId =
    existingRaw && typeof existingRaw.managerId === 'string' ? existingRaw.managerId : '';
  const mustChangePassword =
    forceMustChangePassword !== undefined
      ? forceMustChangePassword
      : existingRaw
      ? typeof existingRaw.mustChangePassword === 'boolean'
        ? existingRaw.mustChangePassword
        : isFreshBootstrap
      : true;

  await setDoc(userRef, {
    uid: adminUid,
    authUid,
    encryptedAccount,
    mustChangePassword,
    roles,
    groupId,
    managerId,
    isActive: true,
    departmentId: spaceId,
    createdAt: isFirestoreTimestampValue(existingRaw?.createdAt)
      ? existingRaw.createdAt
      : serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  await upsertAuthBinding({
    authUid,
    userId: adminUid,
    departmentId: spaceId,
    isActive: true,
  });

  if (payload.email) {
    const encryptedPrivate = await encryptPrivateData(spaceKey, { email: payload.email });
    await setDoc(doc(db, 'users', adminUid, 'private', 'info'), {
      uid: adminUid,
      encryptedPrivate,
      updatedAt: serverTimestamp(),
    });
  }

  await ensureDefaultSystemConfig(spaceId, adminUid);

  const adminProfile: UserProfile = {
    uid: adminUid,
    authUid,
    encryptedAccount,
    mustChangePassword,
    username: payload.username,
    employeeCode: payload.employeeCode,
    fullName: payload.fullName,
    title: payload.title,
    email: payload.email,
    roles,
    groupId,
    managerId,
    isActive: true,
    departmentId: spaceId,
  };
  saveSession({ userId: adminUid, username: payload.username, spaceId });
  return {
    user: adminProfile,
    mustChangePassword,
  };
}

export async function loginOrCreateAdminWithGoogle(): Promise<{
  user: UserProfile;
  mustChangePassword: boolean;
  createdNew: boolean;
}> {
  const result = await signInWithPopup(auth, googleProvider);
  const firebaseUser = result.user;
  const email = (firebaseUser.email || '').trim().toLowerCase();
  if (!email) {
    await logoutSession();
    throw new Error('Không lấy được địa chỉ Gmail từ tài khoản Google vừa đăng nhập.');
  }

  const spaceId = getActiveSpaceId();
  const authUid = firebaseUser.uid;
  const adminUid = getDefaultAdminUid();

  try {
    const bindingSnap = await getDocFromServer(doc(db, 'authBindings', authUid));
    if (bindingSnap.exists()) {
      const binding = bindingSnap.data() as AuthBinding;
      if (binding.departmentId !== spaceId) {
        await logoutSession();
        throw new Error('Tài khoản không thuộc cơ sở dữ liệu hiện tại.');
      }
      if (!binding.isActive) {
        await logoutSession();
        throw new Error('Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên.');
      }
      const userSnap = await getDocFromServer(doc(db, 'users', binding.userId));
      if (userSnap.exists()) {
        const rawUser = userSnap.data() as Record<string, unknown>;
        if (!rawUser.isActive) {
          await logoutSession();
          throw new Error('Tài khoản nhân sự hiện đang bị khóa.');
        }
        const spaceKey = await getOrInitSpaceAesKey(spaceId);
        const user = await decodeUserProfileDoc(rawUser, spaceKey, binding.userId);
        await ensureDefaultSystemConfig(spaceId, user.uid);
        saveSession({ userId: user.uid, username: user.username || email, spaceId });
        return { user, mustChangePassword: false, createdNew: false };
      }
    }

    if (email !== DAMA2_SUPER_ADMIN_EMAIL) {
      await logoutSession();
      throw new Error(
        `Gmail ${maskEmail(email)} không phải tài khoản quản trị mặc định (${maskEmail(DAMA2_SUPER_ADMIN_EMAIL)}) nên không thể tự khởi tạo Admin.`
      );
    }

    const existingAdminSnap = await getDocFromServer(doc(db, 'users', adminUid));
    const existed = existingAdminSnap.exists();
    const res = await bootstrapOrRecoverDefaultAdmin({
      authUid,
      spaceId,
      isFreshBootstrap: false,
      forceMustChangePassword: false,
      customEmail: email,
      customDisplayName: firebaseUser.displayName || 'Quản trị hệ thống',
    });
    return {
      ...res,
      createdNew: !existed,
    };
  } catch (error) {
    await logoutSession();
    if (error instanceof Error) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, `users/${adminUid}`);
  }
}

export async function loginWithUsernamePassword(
  usernameInput: string,
  password: string
): Promise<{
  user: UserProfile;
  mustChangePassword: boolean;
}> {
  const username = normalizeUsername(usernameInput);
  if (!isValidUsernameFormat(username) || !password) {
    throw new Error('Tên đăng nhập hoặc mật khẩu không hợp lệ.');
  }

  const spaceId = getActiveSpaceId();
  const defaultInternalEmail = getInternalAuthEmail(username);
  let internalEmail = defaultInternalEmail;
  try {
    const aliasSnap = await getDocFromServer(doc(db, 'authAliases', username));
    if (aliasSnap.exists()) {
      const aliasData = aliasSnap.data() as { authEmail?: unknown };
      if (
        typeof aliasData.authEmail === 'string' &&
        isInternalAuthEmail(aliasData.authEmail)
      ) {
        internalEmail = aliasData.authEmail.trim().toLowerCase();
      }
    }
  } catch {
    // Fallback cleanly to default internal email if alias doc does not exist
  }

  let signedInViaBootstrap = false;
  try {
    await signInWithEmailAndPassword(auth, internalEmail, password);
  } catch (err) {
    const code = getAuthErrorCode(err);
    if (code === 'auth/operation-not-allowed') {
      throw new Error(
        'Phương thức Email/Password chưa được bật trong Firebase Authentication. Vui lòng bật Email/Password tại Firebase Console → Authentication → Sign-in method.'
      );
    }
    if (code === 'auth/too-many-requests') {
      throw new Error(
        'Bạn đã nhập sai mật khẩu quá nhiều lần. Firebase Authentication tạm khóa đăng nhập trong ít phút.'
      );
    }
    if (code === 'auth/user-disabled') {
      throw new Error('Tài khoản xác thực đã bị vô hiệu hóa.');
    }

    if (
      (code === 'auth/user-not-found' ||
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password') &&
      username === DEFAULT_ADMIN_USERNAME &&
      internalEmail === defaultInternalEmail
    ) {
      const matchesBootstrap = await verifyPassword(
        password,
        DEFAULT_ADMIN_BOOTSTRAP_HASH
      );
      if (!matchesBootstrap) {
        throw new Error('Tên đăng nhập hoặc mật khẩu không đúng.');
      }

      try {
        await createUserWithEmailAndPassword(auth, internalEmail, password);
        signedInViaBootstrap = true;
      } catch (createErr) {
        const createCode = getAuthErrorCode(createErr);
        if (createCode === 'auth/operation-not-allowed') {
          throw new Error(
            'Phương thức Email/Password chưa được bật trong Firebase Authentication. Vui lòng bật Email/Password tại Firebase Console → Authentication → Sign-in method.'
          );
        }
        if (createCode === 'auth/email-already-in-use') {
          throw new Error('Tên đăng nhập hoặc mật khẩu không đúng.');
        }
        throw createErr;
      }
    } else {
      throw new Error('Tên đăng nhập hoặc mật khẩu không đúng.');
    }
  }

  const firebaseUser = auth.currentUser;
  if (!firebaseUser) {
    throw new Error('Không thể khởi tạo phiên xác thực Firebase.');
  }

  const authUid = firebaseUser.uid;
  const adminUid = getDefaultAdminUid();

  if (signedInViaBootstrap) {
    try {
      return await bootstrapOrRecoverDefaultAdmin({
        authUid,
        spaceId,
        isFreshBootstrap: true,
      });
    } catch (error) {
      await logoutSession();
      if (error instanceof Error && error.message.includes('đang bị khóa')) {
        throw error;
      }
      handleFirestoreError(error, OperationType.WRITE, `users/${adminUid}`);
    }
  }

  let bindingSnap;
  try {
    bindingSnap = await getDocFromServer(doc(db, 'authBindings', authUid));
  } catch (error) {
    await logoutSession();
    handleFirestoreError(error, OperationType.GET, `authBindings/${authUid}`);
  }

  // Self-heal default admin profile/binding/config if Auth account already exists without Firestore binding
  if (!bindingSnap.exists() && username === DEFAULT_ADMIN_USERNAME) {
    try {
      return await bootstrapOrRecoverDefaultAdmin({
        authUid,
        spaceId,
        isFreshBootstrap: false,
      });
    } catch (error) {
      await logoutSession();
      if (error instanceof Error && error.message.includes('đang bị khóa')) {
        throw error;
      }
      handleFirestoreError(error, OperationType.WRITE, `users/${adminUid}`);
    }
  }

  if (!bindingSnap.exists()) {
    await logoutSession();
    throw new Error(
      'Tài khoản chưa được liên kết với hồ sơ nhân sự trong hệ thống. Vui lòng liên hệ Quản trị hệ thống.'
    );
  }

  const binding = bindingSnap.data() as AuthBinding;
  if (binding.departmentId !== spaceId) {
    await logoutSession();
    throw new Error('Tài khoản không thuộc cơ sở dữ liệu hiện tại.');
  }
  if (!binding.isActive) {
    await logoutSession();
    throw new Error('Tài khoản đang bị tạm khóa. Vui lòng liên hệ Quản trị viên phòng ban.');
  }

  let userSnap;
  try {
    userSnap = await getDocFromServer(doc(db, 'users', binding.userId));
  } catch (error) {
    await logoutSession();
    handleFirestoreError(error, OperationType.GET, `users/${binding.userId}`);
  }

  if (!userSnap.exists()) {
    await logoutSession();
    throw new Error('Không tìm thấy hồ sơ nhân sự cho tài khoản này.');
  }

  const rawUser = userSnap.data() as Record<string, unknown>;
  if (!rawUser.isActive) {
    await logoutSession();
    throw new Error('Tài khoản nhân sự hiện đang bị khóa. Vui lòng liên hệ Quản trị viên.');
  }

  let spaceKey = await getSpaceAesKey(spaceId);
  if (!spaceKey && username === DEFAULT_ADMIN_USERNAME) {
    try {
      spaceKey = await getOrInitSpaceAesKey(spaceId);
    } catch {
      // fall through
    }
  }
  const user = await decodeUserProfileDoc(rawUser, spaceKey, binding.userId);

  if (username === DEFAULT_ADMIN_USERNAME || user.roles.includes('ADMIN')) {
    try {
      await ensureDefaultSystemConfig(spaceId, user.uid);
    } catch {
      // non-fatal if already handled or non-head admin
    }
  }

  saveSession({ userId: user.uid, username: user.username || username, spaceId });

  return {
    user,
    mustChangePassword: Boolean(rawUser.mustChangePassword),
  };
}

export async function changeOwnPassword(params: {
  username?: string;
  currentPassword: string;
  newPassword: string;
}): Promise<void> {
  const firebaseUser = auth.currentUser;
  if (!firebaseUser || !firebaseUser.email || !isInternalAuthEmail(firebaseUser.email)) {
    throw new Error('Không xác định được phiên tài khoản Firebase Auth đang đăng nhập.');
  }
  if (!params.currentPassword) {
    throw new Error('Vui lòng nhập mật khẩu hiện tại.');
  }
  if (params.newPassword === params.currentPassword) {
    throw new Error('Mật khẩu mới phải khác mật khẩu hiện tại.');
  }
  const strengthError = validatePasswordStrength(params.newPassword);
  if (strengthError) {
    throw new Error(strengthError);
  }

  try {
    const credential = EmailAuthProvider.credential(
      firebaseUser.email,
      params.currentPassword
    );
    await reauthenticateWithCredential(firebaseUser, credential);
  } catch (err) {
    const code = getAuthErrorCode(err);
    if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
      throw new Error('Mật khẩu hiện tại không chính xác.');
    }
    if (code === 'auth/too-many-requests') {
      throw new Error('Nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ít phút.');
    }
    throw new Error('Không thể xác thực mật khẩu hiện tại.');
  }

  await updatePassword(firebaseUser, params.newPassword);

  const bindingSnap = await getDocFromServer(doc(db, 'authBindings', firebaseUser.uid));
  if (bindingSnap.exists()) {
    const binding = bindingSnap.data() as AuthBinding;
    const userRef = doc(db, 'users', binding.userId);
    const userSnap = await getDocFromServer(userRef);
    if (userSnap.exists() && userSnap.data()?.mustChangePassword) {
      try {
        await updateDoc(userRef, {
          mustChangePassword: false,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${binding.userId}`);
      }
    }
  }
}

export async function logSystemAudit(params: {
  actor: UserProfile;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
  allUsers: UserProfile[];
}): Promise<void> {
  const id = makeId('aud');
  const viewerIds = Array.from(
    new Set([
      params.actor.uid,
      ...params.allUsers
        .filter(
          (u) =>
            u.roles.includes('ADMIN') ||
            u.roles.includes('TRUONG_PHONG') ||
            u.roles.includes('PHO_PHONG')
        )
        .map((u) => u.uid),
    ])
  ).slice(0, 30);

  const cleanActorName = (params.actor.fullName || 'Nhân sự').trim().slice(0, 120) || 'Nhân sự';
  const cleanAction = params.action.trim().slice(0, 80) || 'Thao tác';
  const cleanDetail = params.detail.trim().slice(0, 1000) || '-';
  const cleanTargetType = params.targetType.trim().slice(0, 40) || 'system';
  const cleanTargetId = params.targetId.trim().slice(0, 128) || id;

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedLog = await encryptJsonPayload(spaceKey, {
      actorName: cleanActorName,
      action: cleanAction,
      detail: cleanDetail,
      targetType: cleanTargetType,
      targetId: cleanTargetId,
    });
    await setDoc(doc(db, 'auditLogs', id), {
      id,
      actorId: params.actor.uid,
      actorName: ENCRYPTED_PLACEHOLDER,
      action: ENCRYPTED_PLACEHOLDER,
      targetType: ENCRYPTED_PLACEHOLDER,
      targetId: ENCRYPTED_PLACEHOLDER,
      detail: ENCRYPTED_PLACEHOLDER,
      encryptedLog,
      viewerIds,
      departmentId: getActiveSpaceId(),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `auditLogs/${id}`);
  }
}

export async function logTaskAudit(params: {
  taskId: string;
  actor: UserProfile;
  action: string;
  detail: string;
  participantIds: string[];
}): Promise<void> {
  const id = makeId('taud');
  const cleanActorName = (params.actor.fullName || 'Nhân sự').trim().slice(0, 120) || 'Nhân sự';
  const cleanAction = params.action.trim().slice(0, 80) || 'Thao tác';
  const cleanDetail = params.detail.trim().slice(0, 1000) || '-';
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedLog = await encryptJsonPayload(spaceKey, {
      actorName: cleanActorName,
      action: cleanAction,
      detail: cleanDetail,
    });
    await setDoc(doc(db, 'tasks', params.taskId, 'auditLogs', id), {
      id,
      actorId: params.actor.uid,
      actorName: ENCRYPTED_PLACEHOLDER,
      action: ENCRYPTED_PLACEHOLDER,
      detail: ENCRYPTED_PLACEHOLDER,
      encryptedLog,
      taskParticipantIds: params.participantIds.slice(0, 50),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `tasks/${params.taskId}/auditLogs/${id}`);
  }
}

function buildTaskTitleForUser(baseTitle: string, fullName?: string): string {
  const clean = baseTitle.trim();
  if (!fullName) return clean.slice(0, 200);
  const suffix = `(${fullName})`;
  if (clean.endsWith(suffix)) return clean.slice(0, 200);
  return `${clean} ${suffix}`.slice(0, 200);
}

function getInitialTaskPeriods(task: TaskItem, fallbackDate: string): TaskAssignmentPeriod[] {
  if (task.assignmentPeriods && task.assignmentPeriods.length > 0) {
    return task.assignmentPeriods.map((p) => ({ ...p }));
  }
  const baseStart = task.startDate || getDateStrFromTimestamp(task.createdAt) || fallbackDate;
  return [{ userId: task.assigneeId, fromDate: baseStart }];
}

function buildTransferredPeriods(
  task: TaskItem,
  nextAssigneeId: string,
  transferDate: string
): TaskAssignmentPeriod[] {
  const periods = getInitialTaskPeriods(task, transferDate).map((p) => {
    if (!p.toDate) {
      return {
        ...p,
        toDate: transferDate >= p.fromDate ? transferDate : p.fromDate,
      };
    }
    return p;
  });
  periods.push({
    userId: nextAssigneeId,
    fromDate: transferDate,
  });
  return periods.slice(-30);
}

export interface CreateNewTasksInput {
  title: string;
  description: string;
  projectId: string;
  groupId: string;
  assigneeIds: string[];
  submitterId?: string;
  reviewerId: string;
  priority: TaskPriority;
  startDate: string;
  dueDate: string;
  estimatedHours: number;
  labels: string[];
}

export async function buildEncryptedTaskFields(
  spaceKey: CryptoKey,
  fields: {
    code?: string;
    title: string;
    description?: string;
    submissionNote?: string;
    reviewNote?: string;
    startDate?: string;
    dueDate?: string;
    cancelledDate?: string;
    estimatedHours?: number;
    labels?: string[];
    submitterId?: string;
    assignmentPeriods?: TaskAssignmentPeriod[];
  }
): Promise<{
  code: string;
  title: string;
  description: string;
  submissionNote: string;
  reviewNote: string;
  startDate: string;
  dueDate: string;
  cancelledDate: string;
  estimatedHours: number;
  labels: string[];
  assignmentPeriods: TaskAssignmentPeriod[];
  encryptedTask: string;
}> {
  const cleanCode = (fields.code || 'TSK').trim().slice(0, 32) || 'TSK';
  const cleanTitle = fields.title.trim().slice(0, 200) || 'Công việc';
  const cleanDescription = (fields.description || '').trim().slice(0, 5000);
  const cleanSubmissionNote = (fields.submissionNote || '').trim().slice(0, 1000);
  const cleanReviewNote = (fields.reviewNote || '').trim().slice(0, 1000);
  const cleanStartDate = (fields.startDate || '').trim().slice(0, 20);
  const cleanDueDate = (fields.dueDate || '').trim().slice(0, 20);
  const cleanCancelledDate = (fields.cancelledDate || '').trim().slice(0, 20);
  const cleanEstimatedHours = Math.min(10000, Math.max(0, Number(fields.estimatedHours) || 0));
  const cleanLabels = (fields.labels || []).slice(0, 10);
  const cleanSubmitterId = (fields.submitterId || '').trim().slice(0, 128);
  const cleanPeriods = (fields.assignmentPeriods || []).slice(-30);

  const encryptedTask = await encryptJsonPayload(spaceKey, {
    code: cleanCode,
    title: cleanTitle,
    description: cleanDescription,
    submissionNote: cleanSubmissionNote,
    reviewNote: cleanReviewNote,
    startDate: cleanStartDate,
    dueDate: cleanDueDate,
    cancelledDate: cleanCancelledDate,
    estimatedHours: cleanEstimatedHours,
    labels: cleanLabels,
    submitterId: cleanSubmitterId,
    assignmentPeriods: cleanPeriods,
  });
  return {
    code: ENCRYPTED_PLACEHOLDER,
    title: ENCRYPTED_PLACEHOLDER,
    description: '',
    submissionNote: '',
    reviewNote: cleanReviewNote ? ENCRYPTED_PLACEHOLDER : '',
    startDate: '',
    dueDate: '',
    cancelledDate: '',
    estimatedHours: 0,
    labels: [],
    assignmentPeriods: [],
    encryptedTask,
  };
}

export async function createNewTasks(params: {
  input: CreateNewTasksInput;
  actor: UserProfile;
  projects: Project[];
  groups?: WorkGroup[];
  allUsers: UserProfile[];
  existingTaskCount: number;
  config?: SystemConfig | null;
}): Promise<{ message: string }> {
  const { input, actor, projects, groups = [], allUsers, existingTaskCount, config } = params;
  const { dateStr: today } = getVietnamNowParts();
  const cleanTitle = input.title.trim().slice(0, 200);
  if (!cleanTitle) {
    throw new Error('Vui lòng nhập tiêu đề công việc.');
  }

  let resolvedConfig = config ?? null;
  if (!resolvedConfig) {
    try {
      const spaceId = getActiveSpaceId();
      const cfgSnap = await getDocFromServer(doc(db, 'systemConfigs', getSystemConfigDocId()));
      if (cfgSnap.exists()) {
        const key = await getSpaceAesKey(spaceId);
        resolvedConfig = await decodeSystemConfigDoc(cfgSnap.data() as Record<string, unknown>, key);
      }
    } catch {
      resolvedConfig = null;
    }
  }

  const allowPastTaskDates = Boolean(resolvedConfig?.allowPastTaskDates);
  const cleanStartDate = (input.startDate || '').trim().slice(0, 20);
  const cleanDueDate = (input.dueDate || '').trim().slice(0, 20);
  if (!allowPastTaskDates) {
    if ((cleanStartDate && cleanStartDate < today) || (cleanDueDate && cleanDueDate < today)) {
      throw new Error(
        'Không được chọn ngày trong quá khứ khi Tạo/Giao việc. Chỉ Trưởng phòng hoặc Quản trị hệ thống mới có thể bật "Đồng ý cho tạo việc trong quá khứ" trong mục Cấu hình & Lịch làm việc.'
      );
    }
  }
  if (cleanStartDate && cleanDueDate && cleanDueDate < cleanStartDate) {
    throw new Error('Hạn hoàn thành không được nhỏ hơn ngày bắt đầu.');
  }

  const cleanProjectId = (input.projectId || '').trim().slice(0, 128);
  const selectedProject = cleanProjectId
    ? projects.find((p) => p.id === cleanProjectId) || null
    : null;
  if (cleanProjectId && !selectedProject) {
    throw new Error('Dự án được chọn không còn tồn tại hoặc bạn không có quyền truy cập.');
  }
  const cleanGroupId = (input.groupId || '').trim().slice(0, 128);
  const cleanEstimatedHours = Math.min(10000, Math.max(0, Number(input.estimatedHours) || 0));

  const isActiveUid = (uid: string | undefined): uid is string =>
    Boolean(uid && allUsers.some((u) => u.uid === uid && u.isActive));

  const canAssignOthers = canAssignToOthers(actor, projects);
  const uniqueInputAssignees = Array.from(new Set(input.assigneeIds.filter(Boolean)));
  const targetAssignees = uniqueInputAssignees.length > 0 ? uniqueInputAssignees : [actor.uid];
  if (!canAssignOthers && targetAssignees.some((uid) => uid !== actor.uid)) {
    throw new Error(
      'Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền giao việc cho người khác. Bạn chỉ có thể tạo việc cho bản thân.'
    );
  }

  if (cleanGroupId) {
    const invalidAssignee = targetAssignees.find((uid) => {
      const u = allUsers.find((usr) => usr.uid === uid);
      return !isUserInGroup(u, cleanGroupId, groups);
    });
    if (invalidAssignee) {
      throw new Error(
        'Công việc đã phân cho nhóm phụ trách chỉ được giao cho nhân sự thuộc nhóm đó.'
      );
    }
  }

  const rawPrefix = selectedProject
    ? selectedProject.code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 24)
    : 'TX';
  const prefix = rawPrefix || 'TX';
  let seq = Math.max(0, existingTaskCount) + 1;

  const selectedGroup = cleanGroupId ? groups.find((g) => g.id === cleanGroupId) || null : null;
  const requiresSubmitter = targetAssignees.length > 1;
  const submitterCandidate = (input.submitterId || '').trim();
  const defaultSubmitter =
    selectedGroup &&
    isActiveUid(selectedGroup.leaderId) &&
    targetAssignees.includes(selectedGroup.leaderId)
      ? selectedGroup.leaderId
      : targetAssignees[0];
  const designatedSubmitterId = requiresSubmitter
    ? isActiveUid(submitterCandidate) && targetAssignees.includes(submitterCandidate)
      ? submitterCandidate
      : defaultSubmitter
    : '';

  const isMultiDay = Boolean(cleanStartDate && cleanDueDate && cleanDueDate > cleanStartDate);
  const daySlots: Array<{ startDate: string; dueDate: string }> = isMultiDay
    ? (() => {
        const expanded = enumerateDateRange(cleanStartDate, cleanDueDate, 92);
        if (expanded.length > 90) {
          throw new Error(
            'Khoảng thời gian tạo việc nhiều ngày tối đa 90 ngày mỗi lần. Vui lòng thu gọn khoảng ngày.'
          );
        }
        return expanded.map((d) => ({ startDate: d, dueDate: d }));
      })()
    : [{ startDate: cleanStartDate, dueDate: cleanDueDate }];

  const totalTasksToCreate = daySlots.length * targetAssignees.length;
  const finalReviewerCandidate = (input.reviewerId || '').trim();
  const isSingleAssigneeSelfCreate =
    targetAssignees.length === 1 && targetAssignees[0] === actor.uid;
  const singleAssigneeReviewerCandidate = (
    input.reviewerId ||
    (isSingleAssigneeSelfCreate ? actor.managerId || actor.uid : actor.uid)
  ).trim();
  const finalMultiReviewerId = isActiveUid(finalReviewerCandidate)
    ? finalReviewerCandidate
    : actor.uid;
  const singleAssigneeReviewerId = isActiveUid(singleAssigneeReviewerCandidate)
    ? singleAssigneeReviewerCandidate
    : actor.uid;

  const createdMeta: Array<{
    id: string;
    code: string;
    participantIds: string[];
    assigneeName: string;
    dateLabel: string;
  }> = [];

  try {
    const spaceId = getActiveSpaceId();
    const spaceKey = await getOrInitSpaceAesKey(spaceId);
    const usedIds = new Set<string>();
    const taskPayloads: Array<{ taskId: string; data: Record<string, unknown> }> = [];

    for (const daySlot of daySlots) {
      for (const assigneeId of targetAssignees) {
        const assigneeUser = allUsers.find((u) => u.uid === assigneeId);
        let taskId = makeId('tsk');
        while (usedIds.has(taskId)) {
          taskId = makeId('tsk');
        }
        usedIds.add(taskId);

        const code = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
        seq += 1;

        const taskGroupId =
          targetAssignees.length > 1
            ? (cleanGroupId || assigneeUser?.groupId || '').trim().slice(0, 128)
            : cleanGroupId;
        const taskReviewerId =
          targetAssignees.length > 1
            ? assigneeId === designatedSubmitterId
              ? finalMultiReviewerId
              : designatedSubmitterId
            : singleAssigneeReviewerId;

        const participantIds = buildParticipantIds({
          creatorId: actor.uid,
          assigneeId,
          reviewerId: taskReviewerId,
          groupId: taskGroupId,
          project: selectedProject,
          allUsers,
        });

        const assignmentStart = (daySlot.startDate || daySlot.dueDate || today).slice(0, 20);
        const encryptedFields = await buildEncryptedTaskFields(spaceKey, {
          code,
          title: cleanTitle,
          description: input.description,
          startDate: daySlot.startDate,
          dueDate: daySlot.dueDate,
          estimatedHours: cleanEstimatedHours,
          labels: input.labels.slice(0, 10),
          submitterId: '',
          assignmentPeriods: [{ userId: assigneeId, fromDate: assignmentStart }],
        });

        taskPayloads.push({
          taskId,
          data: {
            id: taskId,
            ...encryptedFields,
            projectId: cleanProjectId,
            groupId: taskGroupId,
            creatorId: actor.uid,
            assigneeId,
            reviewerId: taskReviewerId,
            parentTaskId: '',
            priority: input.priority,
            status: 'MOI' as TaskStatus,
            submissionStatus: 'CHUA_NOP' as SubmissionStatus,
            reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
            isLocked: false,
            participantIds,
            departmentId: spaceId,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });

        createdMeta.push({
          id: taskId,
          code,
          participantIds,
          assigneeName: assigneeUser?.fullName || assigneeId,
          dateLabel: daySlot.startDate ? formatDisplayDate(daySlot.startDate) : '',
        });
      }
    }

    if (taskPayloads.length === 1) {
      const single = taskPayloads[0];
      await setDoc(doc(db, 'tasks', single.taskId), single.data);
      await logTaskAudit({
        taskId: single.taskId,
        actor,
        action: isSingleAssigneeSelfCreate ? 'Tự tạo công việc' : 'Giao công việc',
        detail: `Khởi tạo công việc ${createdMeta[0].code}: "${cleanTitle}"`,
        participantIds: createdMeta[0].participantIds,
      });
    } else {
      await runBatchOps(
        taskPayloads.map((item) => (batch) => {
          batch.set(doc(db, 'tasks', item.taskId), item.data);
        }),
        400
      );

      const cleanActorName = (actor.fullName || 'Nhân sự').trim().slice(0, 120) || 'Nhân sự';
      const actionLabel =
        targetAssignees.length === 1 && isSingleAssigneeSelfCreate
          ? 'Tự tạo công việc'
          : 'Giao công việc';
      const auditOps = await Promise.all(
        createdMeta.map(async (item) => {
          const auditId = makeId('taud');
          const detailParts = [
            `Khởi tạo công việc ${item.code}: "${cleanTitle}"`,
            item.dateLabel ? `ngày ${item.dateLabel}` : '',
            targetAssignees.length > 1 ? `(${item.assigneeName})` : '',
          ].filter(Boolean);
          const encryptedLog = await encryptJsonPayload(spaceKey, {
            actorName: cleanActorName,
            action: actionLabel,
            detail: detailParts.join(' '),
          });
          return (batch: WriteBatch) => {
            batch.set(doc(db, 'tasks', item.id, 'auditLogs', auditId), {
              id: auditId,
              actorId: actor.uid,
              actorName: ENCRYPTED_PLACEHOLDER,
              action: ENCRYPTED_PLACEHOLDER,
              detail: ENCRYPTED_PLACEHOLDER,
              encryptedLog,
              taskParticipantIds: item.participantIds.slice(0, 50),
              createdAt: serverTimestamp(),
            });
          };
        })
      );
      await runBatchOps(auditOps, 400);

      const systemDetail = isMultiDay
        ? `Tạo ${createdMeta.length} công việc độc lập theo từng ngày (${daySlots.length} ngày, ${formatDisplayDate(cleanStartDate)} – ${formatDisplayDate(cleanDueDate)}, ${cleanEstimatedHours} giờ/ngày) cho "${cleanTitle}"`
        : `Tạo ${targetAssignees.length} công việc độc lập "${cleanTitle}" (${createdMeta
            .map((m) => m.code)
            .join(', ')})`;

      await logSystemAudit({
        actor,
        action: isMultiDay ? 'Tạo việc nhiều ngày' : 'Giao việc nhiều người',
        targetType: 'task',
        targetId: createdMeta[0].id,
        detail: systemDetail,
        allUsers,
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      totalTasksToCreate > 1 ? OperationType.WRITE : OperationType.CREATE,
      totalTasksToCreate > 1 ? 'tasks/batch' : `tasks/${createdMeta[0]?.id || 'new'}`
    );
  }

  if (isMultiDay && targetAssignees.length > 1) {
    return {
      message: `Đã tạo ${createdMeta.length} công việc độc lập (${daySlots.length} ngày × ${targetAssignees.length} người thực hiện, ${cleanEstimatedHours} giờ/ngày).`,
    };
  }
  if (isMultiDay) {
    return {
      message: `Đã tạo ${createdMeta.length} công việc độc lập cho ${daySlots.length} ngày (${formatDisplayDate(cleanStartDate)} – ${formatDisplayDate(cleanDueDate)}, ${cleanEstimatedHours} giờ/ngày).`,
    };
  }
  if (targetAssignees.length > 1) {
    return {
      message: `Đã giao việc và tạo ${targetAssignees.length} công việc độc lập cho từng người thực hiện.`,
    };
  }
  return {
    message: isSingleAssigneeSelfCreate ? 'Đã tự tạo công việc mới.' : 'Đã giao công việc mới.',
  };
}

export interface UpdateExistingTaskInput {
  title: string;
  description: string;
  projectId: string;
  groupId: string;
  assigneeIds: string[];
  submitterId?: string;
  reviewerId: string;
  priority: TaskPriority;
  startDate: string;
  dueDate: string;
  estimatedHours: number;
  labels: string[];
  cancelTask?: boolean;
  cancelReason?: string;
}

function getTimestampSeconds(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'object' && ts !== null) {
    if ('seconds' in ts && typeof (ts as { seconds: unknown }).seconds === 'number') {
      return (ts as { seconds: number }).seconds;
    }
    if ('toDate' in ts && typeof (ts as { toDate: () => Date }).toDate === 'function') {
      return Math.floor((ts as { toDate: () => Date }).toDate().getTime() / 1000);
    }
  }
  return 0;
}

export function isCoordinatorParentTask(
  task: TaskItem,
  childTasks: TaskItem[]
): boolean {
  if (childTasks.length === 0) return false;
  if (childTasks.some((c) => c.assigneeId === task.assigneeId)) return true;
  if (task.assigneeId === task.creatorId) {
    const parentSec = getTimestampSeconds(task.createdAt);
    if (
      parentSec > 0 &&
      childTasks.some((c) => Math.abs(getTimestampSeconds(c.createdAt) - parentSec) <= 5)
    ) {
      return true;
    }
    if (
      task.status === 'DANG_THUC_HIEN' &&
      task.submissionStatus === 'CHUA_NOP' &&
      childTasks.length >= 2 &&
      childTasks.every((c) => c.title.includes('(') && c.title.endsWith(')'))
    ) {
      return true;
    }
  }
  return false;
}

function closeOpenTaskPeriods(
  task: TaskItem,
  endDate: string
): TaskAssignmentPeriod[] {
  return getInitialTaskPeriods(task, endDate)
    .map((p) => {
      if (!p.toDate) {
        return {
          ...p,
          toDate: endDate >= p.fromDate ? endDate : p.fromDate,
        };
      }
      return p;
    })
    .slice(-30);
}

export async function updateExistingTask(params: {
  existingTask: TaskItem;
  childTasks?: TaskItem[];
  input: UpdateExistingTaskInput;
  actor: UserProfile;
  projects: Project[];
  groups?: WorkGroup[];
  allUsers: UserProfile[];
  existingTaskCount?: number;
}): Promise<{ message: string }> {
  const {
    existingTask,
    childTasks = [],
    input,
    actor,
    projects,
    groups = [],
    allUsers,
    existingTaskCount = 0,
  } = params;
  const { dateStr: today } = getVietnamNowParts();
  const selectedProject = input.projectId
    ? projects.find((p) => p.id === input.projectId) || null
    : null;

  if (input.cancelTask) {
    if (!canCancelTask(actor, existingTask, projects, groups)) {
      throw new Error('Chỉ người tạo, người duyệt hoặc cấp quản lý có quyền hủy công việc.');
    }
    const reason = (input.cancelReason || '').trim() || 'Đã hủy công việc khi chỉnh sửa';
    try {
      const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
      const batch = writeBatch(db);
      const cancelEncrypted = await buildEncryptedTaskFields(spaceKey, {
        code: existingTask.code,
        title: existingTask.title,
        description: existingTask.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: reason.slice(0, 1000),
        startDate: existingTask.startDate,
        dueDate: existingTask.dueDate,
        cancelledDate: today,
        estimatedHours: existingTask.estimatedHours,
        labels: existingTask.labels,
        submitterId: existingTask.submitterId,
        assignmentPeriods: existingTask.assignmentPeriods,
      });
      batch.update(doc(db, 'tasks', existingTask.id), {
        ...cancelEncrypted,
        status: 'HUY' as TaskStatus,
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      for (const child of childTasks) {
        if (child.status !== 'HUY' && child.status !== 'HOAN_THANH' && !child.isLocked) {
          const childCancelEncrypted = await buildEncryptedTaskFields(spaceKey, {
            code: child.code,
            title: child.title,
            description: child.description,
            submissionNote: child.submissionNote,
            reviewNote: reason.slice(0, 1000),
            startDate: child.startDate,
            dueDate: child.dueDate,
            cancelledDate: today,
            estimatedHours: child.estimatedHours,
            labels: child.labels,
            submitterId: child.submitterId,
            assignmentPeriods: child.assignmentPeriods,
          });
          batch.update(doc(db, 'tasks', child.id), {
            ...childCancelEncrypted,
            status: 'HUY' as TaskStatus,
            isLocked: false,
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
      await logTaskAudit({
        taskId: existingTask.id,
        actor,
        action: 'Hủy công việc',
        detail: `Hủy công việc (tính thống kê đến ${formatDisplayDate(today)}): ${reason}`,
        participantIds: existingTask.participantIds,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${existingTask.id}`);
    }
    return {
      message: `Đã hủy công việc (vẫn thống kê tính việc đến ${formatDisplayDate(today)}).`,
    };
  }

  const effectiveReviewer = input.reviewerId || existingTask.reviewerId;
  const targetAssignees = Array.from(
    new Set(
      (input.assigneeIds && input.assigneeIds.length > 0
        ? input.assigneeIds
        : [existingTask.assigneeId]
      ).filter(Boolean)
    )
  );

  const canAssignOthers = canAssignToOthers(actor, projects);
  if (!canAssignOthers) {
    const existingAssigneeSet = new Set([
      existingTask.assigneeId,
      ...childTasks.filter((c) => c.status !== 'HUY').map((c) => c.assigneeId),
    ]);
    const hasAssigneeModification =
      targetAssignees.some((uid) => !existingAssigneeSet.has(uid)) ||
      Array.from(existingAssigneeSet).some((uid) => !targetAssignees.includes(uid));
    if (hasAssigneeModification) {
      throw new Error(
        'Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền giao việc hoặc chuyển giao cho người khác.'
      );
    }
    if ((input.groupId || '').trim() !== (existingTask.groupId || '').trim()) {
      throw new Error(
        'Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền đổi nhóm phụ trách.'
      );
    }
  }

  if (input.groupId) {
    const invalidAssignee = targetAssignees.find((uid) => {
      const u = allUsers.find((usr) => usr.uid === uid);
      return !isUserInGroup(u, input.groupId, groups);
    });
    if (invalidAssignee) {
      throw new Error(
        'Công việc đã phân cho nhóm phụ trách chỉ được giao cho nhân sự thuộc nhóm đó.'
      );
    }
  }

  const rawPrefix = selectedProject
    ? selectedProject.code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 24)
    : 'TX';
  const prefix = rawPrefix || 'TX';
  let seq = Math.max(existingTaskCount, 0) + 1;
  const newDueDate =
    input.dueDate && input.dueDate >= today ? input.dueDate : input.dueDate || today;

  const isActiveUid = (uid: string | undefined): uid is string =>
    Boolean(uid && allUsers.some((u) => u.uid === uid && u.isActive));
  const selectedGroup = input.groupId ? groups.find((g) => g.id === input.groupId) || null : null;
  const requiresSubmitter = targetAssignees.length > 1;
  const submitterCandidate = (input.submitterId ?? existingTask.submitterId ?? '').trim();
  const defaultSubmitter =
    selectedGroup &&
    isActiveUid(selectedGroup.leaderId) &&
    targetAssignees.includes(selectedGroup.leaderId)
      ? selectedGroup.leaderId
      : targetAssignees[0];
  const effectiveSubmitterId = requiresSubmitter
    ? isActiveUid(submitterCandidate) && targetAssignees.includes(submitterCandidate)
      ? submitterCandidate
      : defaultSubmitter
    : '';
  const resolveTaskReviewer = (assigneeUid: string): string => {
    if (
      requiresSubmitter &&
      effectiveSubmitterId &&
      assigneeUid !== effectiveSubmitterId
    ) {
      return effectiveSubmitterId;
    }
    return effectiveReviewer;
  };

  // Case A: Task already has linked child tasks
  if (childTasks.length > 0) {
    const coordinatorParent = isCoordinatorParentTask(existingTask, childTasks);
    const activeChildren = childTasks.filter((c) => c.status !== 'HUY');
    const lockedChildren = activeChildren.filter(
      (c) => c.status === 'HOAN_THANH' || c.isLocked
    );
    const mutableChildren = activeChildren.filter(
      (c) => c.status !== 'HOAN_THANH' && !c.isLocked
    );

    const activeChildByAssignee = new Map<string, TaskItem>();
    for (const child of activeChildren) {
      if (!activeChildByAssignee.has(child.assigneeId)) {
        activeChildByAssignee.set(child.assigneeId, child);
      }
    }

    const parentIsWorker = !coordinatorParent && existingTask.status !== 'HUY';
    const existingWorkerOnParent = parentIsWorker ? existingTask.assigneeId : '';
    const keepParentWorker =
      parentIsWorker && targetAssignees.includes(existingWorkerOnParent);

    const existingActiveAssignees = new Set<string>(
      activeChildren.map((c) => c.assigneeId)
    );
    if (parentIsWorker) {
      existingActiveAssignees.add(existingTask.assigneeId);
    }

    const addedAssignees = targetAssignees.filter(
      (uid) => !existingActiveAssignees.has(uid)
    );
    const removedMutableChildren = mutableChildren.filter(
      (c) => !targetAssignees.includes(c.assigneeId)
    );
    const keptMutableChildren = mutableChildren.filter((c) =>
      targetAssignees.includes(c.assigneeId)
    );

    const transferParentWorkerTo =
      parentIsWorker && !keepParentWorker && addedAssignees.length > 0
        ? addedAssignees[0]
        : '';
    const extraAddedAssignees = transferParentWorkerTo
      ? addedAssignees.slice(1)
      : addedAssignees;

    try {
      const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
      const batch = writeBatch(db);
      const allInvolvedIds = new Set<string>([
        existingTask.creatorId,
        effectiveReviewer,
        ...(effectiveSubmitterId ? [effectiveSubmitterId] : []),
        ...existingTask.participantIds,
        ...targetAssignees,
      ]);

      // 1. Update kept active mutable child tasks
      for (const child of keptMutableChildren) {
        const u = allUsers.find((usr) => usr.uid === child.assigneeId);
        const childReviewer = resolveTaskReviewer(child.assigneeId);
        const childPart = buildParticipantIds({
          creatorId: child.creatorId,
          assigneeId: child.assigneeId,
          reviewerId: childReviewer,
          groupId: input.groupId || child.groupId,
          project: selectedProject,
          allUsers,
          extraIds: child.assignmentPeriods?.map((p) => p.userId) || [],
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const childEncrypted = await buildEncryptedTaskFields(spaceKey, {
          code: child.code,
          title: buildTaskTitleForUser(input.title, u?.fullName),
          description: input.description,
          submissionNote: child.submissionNote,
          reviewNote: child.reviewNote,
          startDate: child.startDate,
          dueDate: input.dueDate,
          cancelledDate: child.cancelledDate,
          estimatedHours: Number(input.estimatedHours) || 0,
          labels: input.labels.slice(0, 10),
          submitterId: '',
          assignmentPeriods: child.assignmentPeriods,
        });
        batch.update(doc(db, 'tasks', child.id), {
          ...childEncrypted,
          projectId: input.projectId,
          groupId: input.groupId || child.groupId,
          reviewerId: childReviewer,
          priority: input.priority,
          participantIds: childPart,
          updatedAt: serverTimestamp(),
        });
      }

      // 2. End removed mutable child tasks on today (preserve stats up to today)
      for (const removedChild of removedMutableChildren) {
        const closedPeriods = closeOpenTaskPeriods(removedChild, today);
        const childPart = buildParticipantIds({
          creatorId: removedChild.creatorId,
          assigneeId: removedChild.assigneeId,
          reviewerId: removedChild.reviewerId || effectiveReviewer,
          groupId: removedChild.groupId,
          project: selectedProject,
          allUsers,
          extraIds: closedPeriods.map((p) => p.userId),
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const removedEncrypted = await buildEncryptedTaskFields(spaceKey, {
          code: removedChild.code,
          title: removedChild.title,
          description: removedChild.description,
          submissionNote: removedChild.submissionNote,
          reviewNote: `Đã điều chỉnh / chuyển người phụ trách ngày ${formatDisplayDate(today)}`,
          startDate: removedChild.startDate,
          dueDate: removedChild.dueDate,
          cancelledDate: today,
          estimatedHours: removedChild.estimatedHours,
          labels: removedChild.labels,
          submitterId: '',
          assignmentPeriods: closedPeriods,
        });
        batch.update(doc(db, 'tasks', removedChild.id), {
          ...removedEncrypted,
          status: 'HUY' as TaskStatus,
          isLocked: false,
          participantIds: childPart,
          updatedAt: serverTimestamp(),
        });
      }

      // 3. Create child tasks for newly added assignees starting today
      for (const addedUid of extraAddedAssignees) {
        const u = allUsers.find((usr) => usr.uid === addedUid);
        const childId = makeId('tsk');
        const childCode = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
        seq += 1;
        const childReviewer = resolveTaskReviewer(addedUid);
        const childPart = buildParticipantIds({
          creatorId: actor.uid,
          assigneeId: addedUid,
          reviewerId: childReviewer,
          groupId: input.groupId || u?.groupId || '',
          project: selectedProject,
          allUsers,
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const addedEncrypted = await buildEncryptedTaskFields(spaceKey, {
          code: childCode,
          title: buildTaskTitleForUser(input.title, u?.fullName),
          description: input.description,
          startDate: today,
          dueDate: newDueDate,
          estimatedHours: Number(input.estimatedHours) || 0,
          labels: input.labels.slice(0, 10),
          submitterId: '',
          assignmentPeriods: [{ userId: addedUid, fromDate: today }],
        });
        batch.set(doc(db, 'tasks', childId), {
          id: childId,
          ...addedEncrypted,
          projectId: input.projectId,
          groupId: input.groupId || u?.groupId || '',
          creatorId: actor.uid,
          assigneeId: addedUid,
          reviewerId: childReviewer,
          parentTaskId: existingTask.id,
          priority: input.priority,
          status: 'MOI' as TaskStatus,
          submissionStatus: 'CHUA_NOP' as SubmissionStatus,
          reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
          isLocked: false,
          participantIds: childPart,
          departmentId: getActiveSpaceId(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      // 4. Update parent / main task
      for (const lc of lockedChildren) {
        lc.participantIds.forEach((id) => allInvolvedIds.add(id));
      }
      const nextParentPeriods = transferParentWorkerTo
        ? buildTransferredPeriods(existingTask, transferParentWorkerTo, today)
        : parentIsWorker && !keepParentWorker
        ? closeOpenTaskPeriods(existingTask, today)
        : getInitialTaskPeriods(existingTask, input.startDate || today).slice(-30);

      const parentParticipants = buildParticipantIds({
        creatorId: existingTask.creatorId,
        assigneeId: transferParentWorkerTo || existingTask.assigneeId,
        reviewerId: effectiveReviewer,
        groupId: input.groupId,
        project: selectedProject,
        allUsers,
        extraIds: [
          ...Array.from(allInvolvedIds),
          ...nextParentPeriods.map((p) => p.userId),
        ],
      });

      const parentReviewNote =
        !transferParentWorkerTo && parentIsWorker && !keepParentWorker
          ? `Đã điều chỉnh / chuyển người phụ trách ngày ${formatDisplayDate(today)}`
          : existingTask.reviewNote;
      const parentCancelledDate =
        !transferParentWorkerTo && parentIsWorker && !keepParentWorker
          ? today
          : existingTask.cancelledDate;
      const parentEncrypted = await buildEncryptedTaskFields(spaceKey, {
        code: existingTask.code,
        title: input.title,
        description: input.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: parentReviewNote,
        startDate: input.startDate,
        dueDate: input.dueDate,
        cancelledDate: parentCancelledDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        submitterId: effectiveSubmitterId,
        assignmentPeriods: nextParentPeriods,
      });

      const parentUpdatePayload: Record<string, unknown> = {
        ...parentEncrypted,
        projectId: input.projectId,
        groupId: input.groupId,
        reviewerId: effectiveReviewer,
        priority: input.priority,
        participantIds: parentParticipants,
        updatedAt: serverTimestamp(),
      };

      if (transferParentWorkerTo) {
        parentUpdatePayload.assigneeId = transferParentWorkerTo;
        if (existingTask.status === 'CHO_XAC_NHAN') {
          parentUpdatePayload.status = 'DANG_THUC_HIEN';
          parentUpdatePayload.submissionStatus = 'CHUA_NOP';
        }
      } else if (parentIsWorker && !keepParentWorker) {
        parentUpdatePayload.status = 'HUY';
      }

      batch.update(doc(db, 'tasks', existingTask.id), parentUpdatePayload);
      await batch.commit();

      const removedNames = [
        ...(parentIsWorker && !keepParentWorker
          ? [allUsers.find((u) => u.uid === existingTask.assigneeId)?.fullName || existingTask.assigneeId]
          : []),
        ...removedMutableChildren.map(
          (c) => allUsers.find((u) => u.uid === c.assigneeId)?.fullName || c.assigneeId
        ),
      ];
      const addedNames = addedAssignees.map(
        (uid) => allUsers.find((u) => u.uid === uid)?.fullName || uid
      );

      await logTaskAudit({
        taskId: existingTask.id,
        actor,
        action:
          addedNames.length > 0 || removedNames.length > 0
            ? 'Điều chỉnh người thực hiện'
            : 'Cập nhật công việc',
        detail:
          addedNames.length > 0 || removedNames.length > 0
            ? `Cập nhật "${input.title.trim()}"${
                addedNames.length > 0
                  ? ` · Giao thêm từ ${formatDisplayDate(today)}: ${addedNames.join(', ')}`
                  : ''
              }${
                removedNames.length > 0
                  ? ` · Kết thúc giai đoạn đến ${formatDisplayDate(today)}: ${removedNames.join(', ')}`
                  : ''
              }`
            : `Cập nhật thông tin công việc "${input.title.trim()}"`,
        participantIds: parentParticipants,
      });

      if (addedNames.length > 0 || removedNames.length > 0) {
        return {
          message: `Đã cập nhật công việc và điều chỉnh nhân sự (thống kê tính từ ${formatDisplayDate(today)}).`,
        };
      }
      return { message: 'Đã cập nhật thông tin công việc.' };
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${existingTask.id}`);
    }
  }

  // Case B: Single existing task (no child tasks yet)
  const oldAssigneeId = existingTask.assigneeId;
  const oldName = allUsers.find((u) => u.uid === oldAssigneeId)?.fullName || oldAssigneeId;
  const keepsOld = targetAssignees.includes(oldAssigneeId);

  // Sub-case B1: Single assignee (same or 1-to-1 transfer)
  if (targetAssignees.length === 1) {
    const targetAssigneeId = targetAssignees[0];
    const isReassigned = targetAssigneeId !== oldAssigneeId;
    const nextPeriods = isReassigned
      ? buildTransferredPeriods(existingTask, targetAssigneeId, today)
      : getInitialTaskPeriods(existingTask, input.startDate || today).slice(-30);

    const participantIds = buildParticipantIds({
      creatorId: existingTask.creatorId,
      assigneeId: targetAssigneeId,
      reviewerId: effectiveReviewer,
      groupId: input.groupId,
      project: selectedProject,
      allUsers,
      extraIds: [
        oldAssigneeId,
        ...(effectiveSubmitterId ? [effectiveSubmitterId] : []),
        ...nextPeriods.map((p) => p.userId),
      ],
    });

    try {
      const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
      const encryptedFields = await buildEncryptedTaskFields(spaceKey, {
        code: existingTask.code,
        title: input.title,
        description: input.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: existingTask.reviewNote,
        startDate: input.startDate,
        dueDate: input.dueDate,
        cancelledDate: existingTask.cancelledDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        submitterId: effectiveSubmitterId,
        assignmentPeriods: nextPeriods,
      });
      await updateDoc(doc(db, 'tasks', existingTask.id), {
        ...encryptedFields,
        projectId: input.projectId,
        groupId: input.groupId,
        assigneeId: targetAssigneeId,
        reviewerId: effectiveReviewer,
        priority: input.priority,
        status:
          isReassigned && existingTask.status === 'CHO_XAC_NHAN'
            ? ('DANG_THUC_HIEN' as TaskStatus)
            : existingTask.status,
        submissionStatus:
          isReassigned && existingTask.status === 'CHO_XAC_NHAN'
            ? ('CHUA_NOP' as SubmissionStatus)
            : existingTask.submissionStatus,
        participantIds,
        updatedAt: serverTimestamp(),
      });

      const newName = allUsers.find((u) => u.uid === targetAssigneeId)?.fullName || targetAssigneeId;
      await logTaskAudit({
        taskId: existingTask.id,
        actor,
        action: isReassigned ? 'Chuyển giao người thực hiện' : 'Cập nhật công việc',
        detail: isReassigned
          ? `Chuyển từ ${oldName} sang ${newName} (${oldName} vẫn tính thống kê đến ${formatDisplayDate(today)}; ${newName} từ ${formatDisplayDate(today)})`
          : `Cập nhật thông tin công việc "${input.title.trim()}"`,
        participantIds,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `tasks/${existingTask.id}`);
    }

    if (isReassigned) {
      return {
        message: `Đã đổi người thực hiện (${oldName} vẫn được thống kê đến ${formatDisplayDate(today)}).`,
      };
    }
    return { message: 'Đã cập nhật thông tin công việc.' };
  }

  // Sub-case B2: Multiple assignees selected from a single task -> each gets an independent task
  const primaryNextAssignee = keepsOld ? oldAssigneeId : targetAssignees[0];
  const addedAssignees = keepsOld
    ? targetAssignees.filter((uid) => uid !== oldAssigneeId)
    : targetAssignees.slice(1);
  const primaryReviewer = resolveTaskReviewer(primaryNextAssignee);

  const nextPeriods = keepsOld
    ? getInitialTaskPeriods(existingTask, input.startDate || today).slice(-30)
    : buildTransferredPeriods(existingTask, primaryNextAssignee, today);

  const primaryParticipants = buildParticipantIds({
    creatorId: existingTask.creatorId,
    assigneeId: primaryNextAssignee,
    reviewerId: primaryReviewer,
    groupId: input.groupId,
    project: selectedProject,
    allUsers,
    extraIds: [
      oldAssigneeId,
      ...nextPeriods.map((p) => p.userId),
    ],
  });

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const batch = writeBatch(db);
    const cleanEditedTitle = input.title.trim().slice(0, 200);
    const primaryEncrypted = await buildEncryptedTaskFields(spaceKey, {
      code: existingTask.code,
      title: cleanEditedTitle,
      description: input.description,
      submissionNote: existingTask.submissionNote,
      reviewNote: existingTask.reviewNote,
      startDate: input.startDate,
      dueDate: input.dueDate,
      cancelledDate: existingTask.cancelledDate,
      estimatedHours: Number(input.estimatedHours) || 0,
      labels: input.labels.slice(0, 10),
      submitterId: '',
      assignmentPeriods: nextPeriods,
    });
    batch.update(doc(db, 'tasks', existingTask.id), {
      ...primaryEncrypted,
      projectId: input.projectId,
      groupId: input.groupId,
      assigneeId: primaryNextAssignee,
      reviewerId: primaryReviewer,
      priority: input.priority,
      status:
        !keepsOld && existingTask.status === 'CHO_XAC_NHAN'
          ? ('DANG_THUC_HIEN' as TaskStatus)
          : existingTask.status,
      submissionStatus:
        !keepsOld && existingTask.status === 'CHO_XAC_NHAN'
          ? ('CHUA_NOP' as SubmissionStatus)
          : existingTask.submissionStatus,
      participantIds: primaryParticipants,
      updatedAt: serverTimestamp(),
    });

    for (const addedUid of addedAssignees) {
      const addedUser = allUsers.find((u) => u.uid === addedUid);
      const newTaskId = makeId('tsk');
      const newTaskCode = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
      seq += 1;
      const addedReviewer = resolveTaskReviewer(addedUid);
      const addedPart = buildParticipantIds({
        creatorId: actor.uid,
        assigneeId: addedUid,
        reviewerId: addedReviewer,
        groupId: input.groupId || addedUser?.groupId || '',
        project: selectedProject,
        allUsers,
      });
      const addedEncrypted = await buildEncryptedTaskFields(spaceKey, {
        code: newTaskCode,
        title: cleanEditedTitle,
        description: input.description,
        startDate: today,
        dueDate: newDueDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        submitterId: '',
        assignmentPeriods: [{ userId: addedUid, fromDate: today }],
      });
      batch.set(doc(db, 'tasks', newTaskId), {
        id: newTaskId,
        ...addedEncrypted,
        projectId: input.projectId,
        groupId: input.groupId || addedUser?.groupId || '',
        creatorId: actor.uid,
        assigneeId: addedUid,
        reviewerId: addedReviewer,
        parentTaskId: '',
        priority: input.priority,
        status: 'MOI' as TaskStatus,
        submissionStatus: 'CHUA_NOP' as SubmissionStatus,
        reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
        isLocked: false,
        participantIds: addedPart,
        departmentId: getActiveSpaceId(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();

    const addedNames = (keepsOld ? addedAssignees : targetAssignees)
      .map((uid) => allUsers.find((u) => u.uid === uid)?.fullName || uid)
      .join(', ');

    await logTaskAudit({
      taskId: existingTask.id,
      actor,
      action: keepsOld ? 'Giao thêm người thực hiện' : 'Chuyển giao cho nhiều người',
      detail: keepsOld
        ? `${oldName} tiếp tục thực hiện; tạo việc độc lập cho ${addedNames} tính từ ${formatDisplayDate(today)}`
        : `${oldName} thống kê đến ${formatDisplayDate(today)}; chuyển sang giao việc độc lập cho ${addedNames} từ ${formatDisplayDate(today)}`,
      participantIds: primaryParticipants,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${existingTask.id}`);
  }

  return {
    message: keepsOld
      ? `Đã tạo thêm ${addedAssignees.length} công việc độc lập tính từ ${formatDisplayDate(today)}.`
      : `Đã chuyển giao công việc cho ${targetAssignees.length} người (${oldName} vẫn được thống kê đến ${formatDisplayDate(today)}).`,
  };
}

export async function updateTaskProgressOrSubmit(params: {
  task: TaskItem;
  actor: UserProfile;
  nextStatus: 'MOI' | 'DANG_THUC_HIEN' | 'CHO_XAC_NHAN' | 'TAM_HOAN' | 'HUY_CHO_XAC_NHAN';
  submissionNote?: string;
  cancelNote?: string;
}): Promise<void> {
  const { task, actor, nextStatus, submissionNote, cancelNote } = params;
  const isSubmitting = nextStatus === 'CHO_XAC_NHAN';
  const isRequestingCancel = nextStatus === 'HUY_CHO_XAC_NHAN';

  if (isSubmitting && !canSubmitTask(actor, task)) {
    throw new Error(
      'Chỉ người thực hiện công việc mới có thể nộp kết quả.'
    );
  }

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    if (isRequestingCancel) {
      const reason = (cancelNote || submissionNote || '').trim();
      if (reason.length < 3) {
        throw new Error('Vui lòng nhập lý do đề nghị hủy bỏ (tối thiểu 3 ký tự).');
      }
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: task.cancelledDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'HUY_CHO_XAC_NHAN',
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: 'Đề nghị hủy bỏ',
        detail: `Đề nghị hủy bỏ công việc — Lý do: ${reason}`,
        participantIds: task.participantIds,
      });
      return;
    }

    const nextSubmissionNote = isSubmitting
      ? (submissionNote || 'Đã hoàn thành và nộp kết quả').slice(0, 1000)
      : task.submissionNote || '';
    const enc = await buildEncryptedTaskFields(spaceKey, {
      code: task.code,
      title: task.title,
      description: task.description,
      submissionNote: nextSubmissionNote,
      reviewNote: task.reviewNote,
      startDate: task.startDate,
      dueDate: task.dueDate,
      cancelledDate: task.cancelledDate,
      estimatedHours: task.estimatedHours,
      labels: task.labels,
      submitterId: task.submitterId,
      assignmentPeriods: task.assignmentPeriods,
    });
    await updateDoc(doc(db, 'tasks', task.id), {
      ...enc,
      status: nextStatus,
      submissionStatus: isSubmitting ? 'DA_NOP' : task.submissionStatus,
      updatedAt: serverTimestamp(),
    });
    await logTaskAudit({
      taskId: task.id,
      actor,
      action: isSubmitting ? 'Nộp kết quả' : 'Cập nhật trạng thái',
      detail: isSubmitting
        ? `Nộp kết quả công việc: ${submissionNote || 'Chờ xác nhận'}`
        : `Chuyển trạng thái sang ${nextStatus}`,
      participantIds: task.participantIds,
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes('Vui lòng nhập lý do')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
  }
}

export async function reviewTaskDecision(params: {
  task: TaskItem;
  actor: UserProfile;
  decision: 'APPROVE' | 'REJECT' | 'CANCEL' | 'REJECT_CANCEL' | 'REOPEN';
  note?: string;
}): Promise<void> {
  const { task, actor, decision, note } = params;
  if (decision === 'APPROVE' || decision === 'REJECT') {
    if (task.isLocked) {
      throw new Error('Công việc này đã được xác nhận hoàn thành và khóa.');
    }
    if (task.status !== 'CHO_XAC_NHAN' || task.submissionStatus !== 'DA_NOP') {
      throw new Error(
        decision === 'APPROVE'
          ? 'Công việc phải đi theo các bước: cần nộp kết quả ("Đã nộp - Chờ xác nhận") trước khi xác nhận hoàn thành.'
          : 'Chỉ có thể trả lại công việc sau khi đã được nộp kết quả ("Đã nộp - Chờ xác nhận").'
      );
    }
    if (!canApproveTask(actor, task)) {
      throw new Error(
        'Chỉ người được giao xác nhận hoàn thành công việc mới có quyền xác nhận hoàn thành hoặc trả lại.'
      );
    }
  }
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    if (decision === 'APPROVE') {
      const nextNote = (note || 'Đã nghiệm thu hoàn thành').slice(0, 1000);
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: nextNote,
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: task.cancelledDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'HOAN_THANH',
        submissionStatus: 'DA_NOP',
        reviewResult: 'DA_HOAN_THANH',
        isLocked: true,
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: 'Xác nhận hoàn thành',
        detail: note?.trim()
          ? `Xác nhận hoàn thành: ${note.trim()}`
          : 'Xác nhận hoàn thành và khóa công việc',
        participantIds: task.participantIds,
      });
    } else if (decision === 'REJECT') {
      const reason = (note || '').trim();
      if (reason.length < 3) {
        throw new Error('Vui lòng nhập lý do chưa hoàn thành (tối thiểu 3 ký tự).');
      }
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: task.cancelledDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'CHUA_HOAN_THANH',
        submissionStatus: 'CHUA_NOP',
        reviewResult: 'CHUA_HOAN_THANH',
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: 'Yêu cầu làm lại',
        detail: `Chưa hoàn thành — Lý do: ${reason}`,
        participantIds: task.participantIds,
      });
    } else if (decision === 'REOPEN') {
      const reason = (note || '').trim();
      if (reason.length < 3) {
        throw new Error('Vui lòng nhập lý do mở lại công việc (tối thiểu 3 ký tự).');
      }
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: task.cancelledDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'DANG_THUC_HIEN',
        submissionStatus: 'CHUA_NOP',
        reviewResult: 'CHUA_HOAN_THANH',
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: 'Mở lại công việc',
        detail: `Mở lại công việc đã khóa — Lý do: ${reason}`,
        participantIds: task.participantIds,
      });
    } else if (decision === 'REJECT_CANCEL') {
      const reason = (note || '').trim();
      if (reason.length < 3) {
        throw new Error('Vui lòng nhập lý do từ chối hủy (tối thiểu 3 ký tự).');
      }
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: `Từ chối hủy: ${reason}`.slice(0, 1000),
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: task.cancelledDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'DANG_THUC_HIEN',
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: 'Từ chối yêu cầu hủy',
        detail: `Tiếp tục thực hiện — Lý do từ chối hủy: ${reason}`,
        participantIds: task.participantIds,
      });
    } else if (decision === 'CANCEL') {
      const { dateStr: cancelDate } = getVietnamNowParts();
      const cancelNote = (
        note?.trim() ||
        (task.status === 'HUY_CHO_XAC_NHAN' ? task.reviewNote : '') ||
        'Đã hủy công việc'
      ).slice(0, 1000);
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: task.code,
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: cancelNote,
        startDate: task.startDate,
        dueDate: task.dueDate,
        cancelledDate: cancelDate,
        estimatedHours: task.estimatedHours,
        labels: task.labels,
        submitterId: task.submitterId,
        assignmentPeriods: task.assignmentPeriods,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'HUY',
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      await logTaskAudit({
        taskId: task.id,
        actor,
        action: task.status === 'HUY_CHO_XAC_NHAN' ? 'Xác nhận hủy bỏ' : 'Hủy công việc',
        detail: `${cancelNote} (tính thống kê đến ${formatDisplayDate(cancelDate)})`,
        participantIds: task.participantIds,
      });
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('Vui lòng nhập lý do')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}`);
  }
}

export async function batchApproveTasks(tasks: TaskItem[], actor: UserProfile): Promise<void> {
  if (tasks.length === 0) return;
  const notSubmitted = tasks.some(
    (t) => t.isLocked || t.status !== 'CHO_XAC_NHAN' || t.submissionStatus !== 'DA_NOP'
  );
  if (notSubmitted) {
    throw new Error(
      'Chỉ có thể xác nhận hoàn thành các công việc đã ở bước "Đã nộp - Chờ xác nhận".'
    );
  }
  if (tasks.some((t) => !canApproveTask(actor, t))) {
    throw new Error(
      'Chỉ người được giao xác nhận hoàn thành mới có quyền duyệt hoàn thành.'
    );
  }
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const batch = writeBatch(db);
    for (const t of tasks) {
      const enc = await buildEncryptedTaskFields(spaceKey, {
        code: t.code,
        title: t.title,
        description: t.description,
        submissionNote: t.submissionNote,
        reviewNote: 'Duyệt hoàn thành hàng loạt',
        startDate: t.startDate,
        dueDate: t.dueDate,
        cancelledDate: t.cancelledDate,
        estimatedHours: t.estimatedHours,
        labels: t.labels,
        submitterId: t.submitterId,
        assignmentPeriods: t.assignmentPeriods,
      });
      batch.update(doc(db, 'tasks', t.id), {
        ...enc,
        status: 'HOAN_THANH',
        submissionStatus: 'DA_NOP',
        reviewResult: 'DA_HOAN_THANH',
        isLocked: true,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, 'tasks/batchApprove');
  }
}

export async function addSubtask(
  task: TaskItem,
  title: string,
  actor: UserProfile
): Promise<void> {
  const id = makeId('sub');
  const cleanTitle = title.trim().slice(0, 200);
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedSubtask = await encryptJsonPayload(spaceKey, { title: cleanTitle });
    await setDoc(doc(db, 'tasks', task.id, 'subtasks', id), {
      id,
      title: ENCRYPTED_PLACEHOLDER,
      encryptedSubtask,
      isDone: false,
      createdBy: actor.uid,
      taskParticipantIds: task.participantIds.slice(0, 50),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `tasks/${task.id}/subtasks/${id}`);
  }
}

export async function toggleSubtask(
  task: TaskItem,
  subtaskId: string,
  isDone: boolean
): Promise<void> {
  try {
    await updateDoc(doc(db, 'tasks', task.id, 'subtasks', subtaskId), {
      isDone,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${task.id}/subtasks/${subtaskId}`);
  }
}

export async function deleteSubtask(
  task: TaskItem,
  subtaskId: string
): Promise<void> {
  try {
    await deleteDoc(doc(db, 'tasks', task.id, 'subtasks', subtaskId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tasks/${task.id}/subtasks/${subtaskId}`);
  }
}

export async function deleteTaskWithChildren(params: {
  task: TaskItem;
  childTasks: TaskItem[];
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { task, childTasks, actor, allUsers } = params;
  try {
    const [subSnap, cmtSnap, audSnap] = await Promise.all([
      getDocs(collection(db, 'tasks', task.id, 'subtasks')),
      getDocs(collection(db, 'tasks', task.id, 'comments')),
      getDocs(collection(db, 'tasks', task.id, 'auditLogs')),
    ]);
    const subDeleteOps: Array<(b: WriteBatch) => void> = [];
    for (const s of subSnap.docs) subDeleteOps.push((b) => b.delete(s.ref));
    for (const c of cmtSnap.docs) subDeleteOps.push((b) => b.delete(c.ref));
    for (const a of audSnap.docs) subDeleteOps.push((b) => b.delete(a.ref));
    if (subDeleteOps.length > 0) {
      await runBatchOps(subDeleteOps, 50);
    }

    if (childTasks.length > 0) {
      const unlinkOps = childTasks.map(
        (child) => (b: WriteBatch) =>
          b.update(doc(db, 'tasks', child.id), {
            parentTaskId: '',
            updatedAt: serverTimestamp(),
          })
      );
      await runBatchOps(unlinkOps, 50);
    }

    await deleteDoc(doc(db, 'tasks', task.id));

    await logSystemAudit({
      actor,
      action: 'Xóa công việc',
      targetType: 'task',
      targetId: task.id,
      detail: `Xóa vĩnh viễn công việc ${task.code}: "${task.title}"`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tasks/${task.id}`);
  }
}

export async function addTaskComment(
  task: TaskItem,
  content: string,
  mentions: string[],
  actor: UserProfile
): Promise<void> {
  const id = makeId('cmt');
  const cleanAuthor = (actor.fullName || 'Nhân sự').trim().slice(0, 120) || 'Nhân sự';
  const cleanContent = content.trim().slice(0, 2000);
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedComment = await encryptJsonPayload(spaceKey, {
      authorName: cleanAuthor,
      content: cleanContent,
    });
    await setDoc(doc(db, 'tasks', task.id, 'comments', id), {
      id,
      authorId: actor.uid,
      authorName: ENCRYPTED_PLACEHOLDER,
      content: ENCRYPTED_PLACEHOLDER,
      encryptedComment,
      mentions: mentions.slice(0, 20),
      taskParticipantIds: task.participantIds.slice(0, 50),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `tasks/${task.id}/comments/${id}`);
  }
}

export async function saveProject(params: {
  existing?: Project;
  input: {
    code: string;
    name: string;
    description: string;
    startDate: string;
    expectedEndDate: string;
    status: ProjectStatus;
    pmId: string;
    memberIds: string[];
    labels: string[];
  };
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { existing, input, actor, allUsers } = params;
  const id = existing ? existing.id : makeId('prj');
  const validUidSet = new Set(allUsers.filter((u) => u.isActive).map((u) => u.uid));
  const canEditMembers = !existing || canManageProjectMembers(actor);

  const resolvedPmId = canEditMembers
    ? validUidSet.has(input.pmId)
      ? input.pmId
      : actor.uid
    : existing.pmId;

  // Strictly keep only PM + explicitly selected active members (never auto-add unrelated leadership)
  const memberIds = canEditMembers
    ? Array.from(
        new Set(
          [resolvedPmId, ...input.memberIds].filter(
            (uid) => Boolean(uid) && (validUidSet.has(uid) || uid === resolvedPmId)
          )
        )
      ).slice(0, 50)
    : existing.memberIds;

  const cleanCode = input.code.trim().toUpperCase().slice(0, 32);
  const cleanName = input.name.trim().slice(0, 160);
  const cleanDesc = input.description.trim().slice(0, 2000);
  const cleanStartDate = (input.startDate || '').slice(0, 20);
  const cleanExpectedEndDate = (input.expectedEndDate || '').slice(0, 20);
  const cleanLabels = input.labels.slice(0, 15);

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedProject = await encryptJsonPayload(spaceKey, {
      code: cleanCode,
      name: cleanName,
      description: cleanDesc,
      startDate: cleanStartDate,
      expectedEndDate: cleanExpectedEndDate,
      labels: cleanLabels,
    });
    const batch = writeBatch(db);
    if (existing) {
      batch.update(doc(db, 'projects', id), {
        code: ENCRYPTED_PLACEHOLDER,
        name: ENCRYPTED_PLACEHOLDER,
        description: '',
        encryptedProject,
        startDate: '',
        expectedEndDate: '',
        status: input.status,
        pmId: resolvedPmId,
        memberIds,
        labels: [],
        updatedAt: serverTimestamp(),
      });

      if (canEditMembers) {
        const existingMembersSnap = await getDocs(collection(db, 'projects', id, 'members'));
        const nextMemberSet = new Set(memberIds);
        for (const mDoc of existingMembersSnap.docs) {
          if (!nextMemberSet.has(mDoc.id)) {
            batch.delete(mDoc.ref);
          }
        }
        for (const uid of memberIds) {
          batch.set(doc(db, 'projects', id, 'members', uid), {
            userId: uid,
            projectRole: uid === resolvedPmId ? 'QUAN_LY_DU_AN' : 'THANH_VIEN',
            joinedAt: serverTimestamp(),
          });
        }
      }
    } else {
      batch.set(doc(db, 'projects', id), {
        id,
        code: ENCRYPTED_PLACEHOLDER,
        name: ENCRYPTED_PLACEHOLDER,
        description: '',
        encryptedProject,
        startDate: '',
        expectedEndDate: '',
        status: input.status,
        pmId: resolvedPmId,
        memberIds,
        labels: [],
        createdBy: actor.uid,
        departmentId: getActiveSpaceId(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      for (const uid of memberIds) {
        batch.set(doc(db, 'projects', id, 'members', uid), {
          userId: uid,
          projectRole: uid === resolvedPmId ? 'QUAN_LY_DU_AN' : 'THANH_VIEN',
          joinedAt: serverTimestamp(),
        });
      }
    }

    await batch.commit();
    await logSystemAudit({
      actor,
      action: existing ? 'Cập nhật dự án' : 'Tạo dự án',
      targetType: 'project',
      targetId: id,
      detail: `${existing ? 'Cập nhật' : 'Tạo mới'} dự án ${cleanCode} - ${cleanName} (${memberIds.length} thành viên)`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `projects/${id}`);
  }
}

export async function deleteProjectWithMembers(params: {
  project: Project;
  tasks: TaskItem[];
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { project, tasks, actor, allUsers } = params;
  try {
    const membersSnap = await getDocs(collection(db, 'projects', project.id, 'members'));
    const memberDeleteOps = membersSnap.docs.map((m) => (b: WriteBatch) => b.delete(m.ref));
    if (memberDeleteOps.length > 0) {
      await runBatchOps(memberDeleteOps, 50);
    }

    const linkedTasks = tasks.filter((t) => t.projectId === project.id);
    if (linkedTasks.length > 0) {
      const unlinkOps = linkedTasks.map(
        (t) => (b: WriteBatch) =>
          b.update(doc(db, 'tasks', t.id), {
            projectId: '',
            updatedAt: serverTimestamp(),
          })
      );
      await runBatchOps(unlinkOps, 50);
    }

    await deleteDoc(doc(db, 'projects', project.id));

    await logSystemAudit({
      actor,
      action: 'Xóa dự án',
      targetType: 'project',
      targetId: project.id,
      detail: `Xóa vĩnh viễn dự án ${project.code} - ${project.name}`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `projects/${project.id}`);
  }
}

export async function addProjectMember(params: {
  project: Project;
  memberUid: string;
  projectRole?: 'QUAN_LY_DU_AN' | 'THANH_VIEN';
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { project, memberUid, projectRole = 'THANH_VIEN', actor, allUsers } = params;
  if (!canManageProjectMembers(actor)) {
    throw new Error('Chỉ Trưởng phòng hoặc Quản trị viên mới có quyền thêm thành viên dự án.');
  }
  const targetUser = allUsers.find((u) => u.uid === memberUid && u.isActive);
  if (!targetUser) {
    throw new Error('Không tìm thấy nhân sự hợp lệ để thêm vào dự án.');
  }
  if (project.memberIds.includes(memberUid)) {
    throw new Error('Nhân sự này đã là thành viên của dự án.');
  }
  if (project.memberIds.length >= 50) {
    throw new Error('Dự án đã đạt tối đa 50 thành viên.');
  }

  const nextMemberIds = Array.from(new Set([...project.memberIds, memberUid])).slice(0, 50);
  const nextPmId = projectRole === 'QUAN_LY_DU_AN' ? memberUid : project.pmId;

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'projects', project.id), {
      memberIds: nextMemberIds,
      pmId: nextPmId,
      updatedAt: serverTimestamp(),
    });
    if (projectRole === 'QUAN_LY_DU_AN' && project.pmId && project.pmId !== memberUid) {
      batch.set(doc(db, 'projects', project.id, 'members', project.pmId), {
        userId: project.pmId,
        projectRole: 'THANH_VIEN',
        joinedAt: serverTimestamp(),
      });
    }
    batch.set(doc(db, 'projects', project.id, 'members', memberUid), {
      userId: memberUid,
      projectRole,
      joinedAt: serverTimestamp(),
    });
    await batch.commit();

    await logSystemAudit({
      actor,
      action: 'Thêm thành viên dự án',
      targetType: 'project',
      targetId: project.id,
      detail: `Thêm ${targetUser.fullName} (${targetUser.employeeCode}) vào dự án ${project.code} với vai trò ${projectRole === 'QUAN_LY_DU_AN' ? 'Quản lý dự án (PM)' : 'Thành viên'}`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `projects/${project.id}/members/${memberUid}`);
  }
}

export async function updateProjectMember(params: {
  project: Project;
  currentMemberUid: string;
  nextMemberUid: string;
  nextRole: 'QUAN_LY_DU_AN' | 'THANH_VIEN';
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { project, currentMemberUid, nextMemberUid, nextRole, actor, allUsers } = params;
  if (!canManageProjectMembers(actor)) {
    throw new Error('Chỉ Trưởng phòng hoặc Quản trị viên mới có quyền sửa thành viên dự án.');
  }

  const nextUser = allUsers.find((u) => u.uid === nextMemberUid && u.isActive);
  if (!nextUser) {
    throw new Error('Nhân sự được chọn không hợp lệ hoặc đã ngừng hoạt động.');
  }

  const isReplacingUser = currentMemberUid !== nextMemberUid;
  if (isReplacingUser && project.memberIds.includes(nextMemberUid)) {
    throw new Error('Nhân sự thay thế đã có mặt trong danh sách thành viên dự án.');
  }

  const wasPm = currentMemberUid === project.pmId;
  if (wasPm && nextRole !== 'QUAN_LY_DU_AN') {
    throw new Error(
      'Dự án luôn cần một Quản lý dự án (PM). Để hạ vai trò người này, hãy chọn một thành viên khác làm PM hoặc thay thế bằng nhân sự khác.'
    );
  }

  const nextMemberIds = isReplacingUser
    ? project.memberIds.map((uid) => (uid === currentMemberUid ? nextMemberUid : uid))
    : project.memberIds;

  const nextPmId = nextRole === 'QUAN_LY_DU_AN' ? nextMemberUid : project.pmId;

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'projects', project.id), {
      memberIds: nextMemberIds,
      pmId: nextPmId,
      updatedAt: serverTimestamp(),
    });

    if (isReplacingUser) {
      batch.delete(doc(db, 'projects', project.id, 'members', currentMemberUid));
    }

    if (nextRole === 'QUAN_LY_DU_AN' && project.pmId && project.pmId !== currentMemberUid) {
      batch.set(doc(db, 'projects', project.id, 'members', project.pmId), {
        userId: project.pmId,
        projectRole: 'THANH_VIEN',
        joinedAt: serverTimestamp(),
      });
    }

    batch.set(doc(db, 'projects', project.id, 'members', nextMemberUid), {
      userId: nextMemberUid,
      projectRole: nextRole,
      joinedAt: serverTimestamp(),
    });

    await batch.commit();

    const prevUser = allUsers.find((u) => u.uid === currentMemberUid);
    const roleLabel = nextRole === 'QUAN_LY_DU_AN' ? 'Quản lý dự án (PM)' : 'Thành viên';
    const detailText = isReplacingUser
      ? `Thay thế ${prevUser?.fullName || currentMemberUid} bằng ${nextUser.fullName} (${nextUser.employeeCode}) với vai trò ${roleLabel} trong dự án ${project.code}`
      : `Cập nhật vai trò của ${nextUser.fullName} (${nextUser.employeeCode}) thành ${roleLabel} trong dự án ${project.code}`;

    await logSystemAudit({
      actor,
      action: 'Sửa thành viên dự án',
      targetType: 'project',
      targetId: project.id,
      detail: detailText,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `projects/${project.id}/members/${nextMemberUid}`);
  }
}

export async function removeProjectMember(params: {
  project: Project;
  memberUid: string;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { project, memberUid, actor, allUsers } = params;
  if (!canManageProjectMembers(actor)) {
    throw new Error('Chỉ Trưởng phòng hoặc Quản trị viên mới có quyền xóa thành viên dự án.');
  }
  if (memberUid === project.pmId) {
    throw new Error(
      'Không thể xóa Quản lý dự án (PM). Hãy chọn một thành viên khác làm PM bằng nút Sửa trước khi xóa.'
    );
  }
  const nextMemberIds = project.memberIds.filter((uid) => uid !== memberUid);
  if (nextMemberIds.length === 0) {
    throw new Error('Dự án phải có ít nhất 1 thành viên.');
  }

  const targetUser = allUsers.find((u) => u.uid === memberUid);

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'projects', project.id), {
      memberIds: nextMemberIds,
      updatedAt: serverTimestamp(),
    });
    batch.delete(doc(db, 'projects', project.id, 'members', memberUid));
    await batch.commit();

    await logSystemAudit({
      actor,
      action: 'Xóa thành viên dự án',
      targetType: 'project',
      targetId: project.id,
      detail: `Xóa ${targetUser ? `${targetUser.fullName} (${targetUser.employeeCode})` : memberUid} khỏi dự án ${project.code}`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `projects/${project.id}/members/${memberUid}`);
  }
}

export async function saveWorkLog(params: {
  userId: string;
  task: TaskItem;
  workDate: string;
  hours: number;
  progressPercent: number;
  note: string;
  allUsers: UserProfile[];
  existingId?: string;
}): Promise<void> {
  const { userId, task, workDate, hours, progressPercent, note, allUsers, existingId } = params;
  const id = existingId || makeId('wl');
  const viewerIds = Array.from(
    new Set([
      userId,
      task.reviewerId,
      ...allUsers
        .filter(
          (u) =>
            u.roles.includes('ADMIN') ||
            u.roles.includes('TRUONG_PHONG') ||
            u.roles.includes('PHO_PHONG') ||
            (u.roles.includes('TRUONG_NHOM') && u.groupId === task.groupId)
        )
        .map((u) => u.uid),
    ])
  ).slice(0, 30);

  const cleanNote = note.trim().slice(0, 1000) || 'Nhật ký làm việc';
  const cleanHours = Math.min(24, Math.max(0.25, Number(hours) || 0.25));
  const cleanProgress = Math.min(100, Math.max(0, Number(progressPercent) || 0));
  const cleanWorkDate = workDate.slice(0, 10);
  const cleanWorkDateNum = dateStrToNum(cleanWorkDate);

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedWorkLog = await encryptJsonPayload(spaceKey, {
      workDate: cleanWorkDate,
      workDateNum: cleanWorkDateNum,
      hours: cleanHours,
      progressPercent: cleanProgress,
      note: cleanNote,
    });
    if (existingId) {
      await updateDoc(doc(db, 'workLogs', existingId), {
        taskId: task.id,
        projectId: task.projectId || '',
        workDate: '1970-01-01',
        workDateNum: 19700101,
        hours: 1,
        progressPercent: 0,
        note: ENCRYPTED_PLACEHOLDER,
        encryptedWorkLog,
        viewerIds,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(doc(db, 'workLogs', id), {
        id,
        userId,
        taskId: task.id,
        projectId: task.projectId || '',
        workDate: '1970-01-01',
        workDateNum: 19700101,
        hours: 1,
        progressPercent: 0,
        note: ENCRYPTED_PLACEHOLDER,
        encryptedWorkLog,
        viewerIds,
        departmentId: getActiveSpaceId(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workLogs/${id}`);
  }
}

export async function unlockWorkLogDate(params: {
  targetUser: UserProfile;
  workDate: string;
  reason: string;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { targetUser, workDate, reason, actor, allUsers } = params;
  const id = `${targetUser.uid}_${workDate}`;
  const cleanReason = reason.trim().slice(0, 500) || 'Mở khóa log work';
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedUnlock = await encryptJsonPayload(spaceKey, {
      workDate,
      reason: cleanReason,
    });
    await setDoc(doc(db, 'workLogUnlocks', id), {
      id,
      userId: targetUser.uid,
      workDate: '1970-01-01',
      unlockedBy: actor.uid,
      reason: ENCRYPTED_PLACEHOLDER,
      encryptedUnlock,
      departmentId: getActiveSpaceId(),
      unlockedAt: serverTimestamp(),
    });
    await logSystemAudit({
      actor,
      action: 'Mở khóa log work',
      targetType: 'workLogUnlock',
      targetId: id,
      detail: `Mở khóa ngày ${workDate} cho ${targetUser.fullName}. Lý do: ${cleanReason}`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `workLogUnlocks/${id}`);
  }
}

export async function saveUserByAdmin(params: {
  existing?: UserProfile;
  input: {
    username: string;
    initialPassword?: string;
    resetPassword?: string;
    requirePasswordChangeOnReset?: boolean;
    email: string;
    fullName: string;
    employeeCode: string;
    title: string;
    roles: RoleCode[];
    groupId: string;
    managerId: string;
    isActive: boolean;
  };
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { existing, input, actor, allUsers } = params;
  if (!canManageUsers(actor)) {
    throw new Error('Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền quản lý nhân sự.');
  }
  const uid = existing ? existing.uid : makeId('usr');
  const username = normalizeUsername(existing?.username || input.username);
  const emailLower = input.email.trim().toLowerCase();

  if (username && !isValidUsernameFormat(username)) {
    throw new Error(
      'Tên đăng nhập chỉ được chứa chữ thường (a-z), số (0-9), dấu chấm (.), gạch dưới (_) hoặc gạch ngang (-), độ dài 2–64 ký tự.'
    );
  }

  const spaceId = getActiveSpaceId();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);

  const duplicateUser = allUsers.find(
    (u) => u.uid !== uid && normalizeUsername(u.username || '') === username && username !== ''
  );
  if (duplicateUser) {
    throw new Error(`Tên đăng nhập "${username}" đã tồn tại. Vui lòng chọn tên khác.`);
  }

  const needsAuthProvision = !existing || !existing.authUid;
  const resetPwd = input.resetPassword || '';
  const hasPasswordReset = Boolean(!needsAuthProvision && existing && existing.authUid && resetPwd.length > 0);
  let provisionedAuthUser: Awaited<ReturnType<typeof createUserWithEmailAndPassword>>['user'] | null =
    null;
  let createdFreshAuthUser = false;
  let resetAliasEmail: string | null = null;
  let oldAuthUidToDeactivate = '';
  let didSelfPasswordUpdate = false;

  if (needsAuthProvision) {
    if (!username) {
      throw new Error('Vui lòng nhập tên đăng nhập cho tài khoản.');
    }
    const pwd = input.initialPassword || '';
    const strengthErr = validatePasswordStrength(pwd);
    if (strengthErr) {
      throw new Error(`Mật khẩu khởi tạo không đạt yêu cầu: ${strengthErr}`);
    }

    const internalEmail = getInternalAuthEmail(username);
    try {
      const cred = await createUserWithEmailAndPassword(
        provisionerAuth,
        internalEmail,
        pwd
      );
      provisionedAuthUser = cred.user;
      createdFreshAuthUser = true;
    } catch (err) {
      const code = getAuthErrorCode(err);
      if (code === 'auth/email-already-in-use') {
        try {
          const cred = await signInWithEmailAndPassword(
            provisionerAuth,
            internalEmail,
            pwd
          );
          const existingBinding = await getDocFromServer(doc(db, 'authBindings', cred.user.uid));
          if (existingBinding.exists() && existingBinding.data()?.userId !== uid) {
            throw new Error(
              `Tên đăng nhập "${username}" đang được liên kết với một tài khoản nhân sự khác.`
            );
          }
          provisionedAuthUser = cred.user;
        } catch (recoverErr) {
          if (
            recoverErr instanceof Error &&
            recoverErr.message.includes('đang được liên kết')
          ) {
            throw recoverErr;
          }
          throw new Error(
            `Tên đăng nhập "${username}" đã tồn tại trên Firebase Auth (có thể từ trước khi xóa dữ liệu). Hãy nhập đúng mật khẩu cũ của tài khoản đó để khôi phục liên kết, hoặc chọn tên đăng nhập khác.`
          );
        }
      } else if (code === 'auth/operation-not-allowed') {
        throw new Error(
          'Phương thức Email/Password chưa được bật trong Firebase Authentication.'
        );
      } else {
        throw new Error(
          err instanceof Error ? err.message : 'Không thể khởi tạo tài khoản Firebase Auth.'
        );
      }
    }
  } else if (hasPasswordReset && existing) {
    if (!username) {
      throw new Error('Tài khoản chưa có tên đăng nhập nên không thể đặt lại mật khẩu.');
    }
    const strengthErr = validatePasswordStrength(resetPwd);
    if (strengthErr) {
      throw new Error(`Mật khẩu đặt lại không đạt yêu cầu: ${strengthErr}`);
    }

    const isSelfInternalAuthReset = Boolean(
      existing.uid === actor.uid &&
        auth.currentUser &&
        isInternalAuthEmail(auth.currentUser.email) &&
        auth.currentUser.uid === existing.authUid
    );

    if (isSelfInternalAuthReset && auth.currentUser) {
      try {
        await updatePassword(auth.currentUser, resetPwd);
        didSelfPasswordUpdate = true;
      } catch (err) {
        const code = getAuthErrorCode(err);
        if (code === 'auth/requires-recent-login') {
          throw new Error(
            'Phiên đăng nhập hiện tại đã quá lâu để tự đổi mật khẩu trực tiếp. Vui lòng dùng mục "Đổi mật khẩu" trên menu tài khoản hoặc đăng nhập lại.'
          );
        }
        throw new Error(
          err instanceof Error ? err.message : 'Không thể đặt lại mật khẩu cho tài khoản hiện tại.'
        );
      }
    } else {
      const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const aliasEmail = `${username}+r${suffix}@dama2.app`;
      try {
        const cred = await createUserWithEmailAndPassword(
          provisionerAuth,
          aliasEmail,
          resetPwd
        );
        provisionedAuthUser = cred.user;
        createdFreshAuthUser = true;
        resetAliasEmail = aliasEmail;
        if (
          existing.authUid &&
          existing.authUid !== cred.user.uid &&
          existing.authUid !== auth.currentUser?.uid
        ) {
          oldAuthUidToDeactivate = existing.authUid;
        }
      } catch (err) {
        const code = getAuthErrorCode(err);
        if (code === 'auth/operation-not-allowed') {
          throw new Error(
            'Phương thức Email/Password chưa được bật trong Firebase Authentication.'
          );
        }
        throw new Error(
          err instanceof Error ? err.message : 'Không thể tạo thông tin đăng nhập mới khi đặt lại mật khẩu.'
        );
      }
    }
  }

  const sanitizedRoles = sanitizeRolesList(input.roles);
  const sanitizedGroupId = (input.groupId || '').trim().slice(0, 64);
  const sanitizedManagerId = (input.managerId || '').trim().slice(0, 128);
  const resolvedAuthUid = provisionedAuthUser?.uid || existing?.authUid || '';
  const payload: EncryptedAccountPayload = {
    username,
    employeeCode: input.employeeCode.trim().slice(0, 32),
    fullName: input.fullName.trim().slice(0, 120),
    title: input.title.trim().slice(0, 120),
    email: emailLower,
  };
  const encryptedAccount = await encryptAccountData(spaceKey, payload);
  const resolvedActive = existing && existing.uid === actor.uid ? true : input.isActive;
  let currentStep = 'user_doc';

  try {
    if (existing) {
      const existingSnap = await getDocFromServer(doc(db, 'users', uid));
      const existingRaw = existingSnap.exists() ? existingSnap.data() : null;
      const nextMustChangePassword = hasPasswordReset
        ? typeof input.requirePasswordChangeOnReset === 'boolean'
          ? input.requirePasswordChangeOnReset
          : !didSelfPasswordUpdate
        : provisionedAuthUser
        ? true
        : Boolean(existingRaw?.mustChangePassword);

      await setDoc(doc(db, 'users', uid), {
        uid,
        authUid: resolvedAuthUid,
        encryptedAccount,
        mustChangePassword: nextMustChangePassword,
        roles: sanitizedRoles,
        groupId: sanitizedGroupId,
        managerId: sanitizedManagerId,
        isActive: resolvedActive,
        departmentId: spaceId,
        createdAt: isFirestoreTimestampValue(existingRaw?.createdAt)
          ? existingRaw.createdAt
          : serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (resolvedAuthUid) {
        currentStep = 'auth_binding';
        const isDuplicateSharingActorAuth =
          Boolean(actor.authUid) && resolvedAuthUid === actor.authUid && uid !== actor.uid;
        if (!isDuplicateSharingActorAuth) {
          await upsertAuthBinding({
            authUid: resolvedAuthUid,
            userId: uid,
            departmentId: spaceId,
            isActive: resolvedActive,
          });
        }
      }

      if (resetAliasEmail && username) {
        currentStep = 'auth_alias';
        await setDoc(doc(db, 'authAliases', username), {
          username,
          authEmail: resetAliasEmail,
          departmentId: spaceId,
          updatedAt: serverTimestamp(),
        });
      }

      if (oldAuthUidToDeactivate) {
        currentStep = 'deactivate_old_auth_binding';
        try {
          const oldBindingSnap = await getDocFromServer(
            doc(db, 'authBindings', oldAuthUidToDeactivate)
          );
          if (oldBindingSnap.exists() && oldBindingSnap.data()?.userId === uid) {
            await upsertAuthBinding({
              authUid: oldAuthUidToDeactivate,
              userId: uid,
              departmentId: spaceId,
              isActive: false,
            });
          }
        } catch {
          // non-fatal if old binding does not exist
        }
      }
    } else {
      await setDoc(doc(db, 'users', uid), {
        uid,
        authUid: resolvedAuthUid,
        encryptedAccount,
        mustChangePassword: true,
        roles: sanitizedRoles,
        groupId: sanitizedGroupId,
        managerId: sanitizedManagerId,
        isActive: resolvedActive,
        departmentId: spaceId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      currentStep = 'auth_binding';
      await upsertAuthBinding({
        authUid: resolvedAuthUid,
        userId: uid,
        departmentId: spaceId,
        isActive: resolvedActive,
      });
    }

    if (emailLower) {
      currentStep = 'private_info';
      const encryptedPrivate = await encryptPrivateData(spaceKey, { email: emailLower });
      await setDoc(doc(db, 'users', uid, 'private', 'info'), {
        uid,
        encryptedPrivate,
        updatedAt: serverTimestamp(),
      });
    }

    currentStep = 'audit_log';
    await logSystemAudit({
      actor,
      action: existing
        ? hasPasswordReset
          ? 'Cập nhật nhân sự & đặt lại mật khẩu'
          : 'Cập nhật nhân sự'
        : 'Tạo nhân sự mới',
      targetType: 'user',
      targetId: uid,
      detail: `${existing ? 'Cập nhật' : 'Tạo mới'} ${input.fullName} (${input.employeeCode}, @${username || 'chưa gắn TK'}) - Vai trò: ${sanitizedRoles.join(', ')}${hasPasswordReset ? ' · Đã đặt lại mật khẩu' : ''}`,
      allUsers,
    });
  } catch (error) {
    if (provisionedAuthUser && createdFreshAuthUser) {
      try {
        await deleteUser(provisionedAuthUser);
      } catch {
        // ignore rollback error
      }
    }
    console.error(`saveUserByAdmin failed at step=${currentStep} for users/${uid}:`, error);
    handleFirestoreError(error, OperationType.WRITE, `users/${uid}`);
  } finally {
    try {
      await signOut(provisionerAuth);
    } catch {
      // ignore
    }
  }
}

export async function toggleUserLockByAdmin(params: {
  targetUser: UserProfile;
  nextActive: boolean;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { targetUser, nextActive, actor, allUsers } = params;
  if (!canManageUsers(actor)) {
    throw new Error('Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền khóa/mở khóa tài khoản.');
  }
  if (!targetUser.authUid || !targetUser.encryptedAccount) {
    throw new Error(
      'Tài khoản cũ chưa kích hoạt Firebase Auth & mã hóa dữ liệu. Vui lòng bấm "Kích hoạt Auth" hoặc "Sửa" cho nhân sự này trước.'
    );
  }
  const spaceId = getActiveSpaceId();
  try {
    const userRef = doc(db, 'users', targetUser.uid);
    const userSnap = await getDocFromServer(userRef);
    const raw = userSnap.exists() ? (userSnap.data() as Record<string, unknown>) : null;
    await setDoc(userRef, {
      uid: targetUser.uid,
      authUid: targetUser.authUid,
      encryptedAccount:
        (raw && typeof raw.encryptedAccount === 'string' && raw.encryptedAccount) ||
        targetUser.encryptedAccount,
      mustChangePassword: Boolean(raw?.mustChangePassword),
      roles: sanitizeRolesList(raw?.roles ?? targetUser.roles),
      groupId: (typeof raw?.groupId === 'string' ? raw.groupId : targetUser.groupId || '').trim().slice(0, 64),
      managerId: (typeof raw?.managerId === 'string' ? raw.managerId : targetUser.managerId || '').trim().slice(0, 128),
      isActive: nextActive,
      departmentId: spaceId,
      createdAt: isFirestoreTimestampValue(raw?.createdAt) ? raw.createdAt : serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const isDuplicateSharingActorAuth =
      Boolean(actor.authUid) &&
      targetUser.authUid === actor.authUid &&
      targetUser.uid !== actor.uid;
    if (!isDuplicateSharingActorAuth) {
      await upsertAuthBinding({
        authUid: targetUser.authUid,
        userId: targetUser.uid,
        departmentId: spaceId,
        isActive: nextActive,
      });
    }

    await logSystemAudit({
      actor,
      action: nextActive ? 'Mở khóa tài khoản' : 'Khóa tài khoản',
      targetType: 'user',
      targetId: targetUser.uid,
      detail: `${nextActive ? 'Mở khóa' : 'Khóa'} tài khoản ${targetUser.fullName} (@${targetUser.username || targetUser.employeeCode})`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `users/${targetUser.uid}`);
  }
}

export async function activateLegacyUserAuthByAdmin(params: {
  targetUser: UserProfile;
  usernameInput?: string;
  initialPassword: string;
  requireChangeOnNextLogin: boolean;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const {
    targetUser,
    usernameInput,
    initialPassword,
    requireChangeOnNextLogin,
    actor,
    allUsers,
  } = params;

  if (!canManageUsers(actor)) {
    throw new Error('Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền kích hoạt tài khoản.');
  }

  if (targetUser.authUid) {
    throw new Error('Nhân sự này đã được kích hoạt tài khoản Firebase Auth.');
  }

  const username = normalizeUsername(targetUser.username || usernameInput || '');
  if (!isValidUsernameFormat(username)) {
    throw new Error(
      'Tên đăng nhập không hợp lệ (2–64 ký tự gồm a-z, 0-9, dấu chấm, gạch dưới hoặc gạch ngang).'
    );
  }
  const strengthError = validatePasswordStrength(initialPassword);
  if (strengthError) {
    throw new Error(strengthError);
  }

  const spaceId = getActiveSpaceId();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);
  const internalEmail = getInternalAuthEmail(username);

  let provisionedUser: Awaited<ReturnType<typeof createUserWithEmailAndPassword>>['user'] | null =
    null;
  try {
    const cred = await createUserWithEmailAndPassword(
      provisionerAuth,
      internalEmail,
      initialPassword
    );
    provisionedUser = cred.user;

    const existingSnap = await getDocFromServer(doc(db, 'users', targetUser.uid));
    const existingRaw = existingSnap.exists() ? existingSnap.data() : null;
    const email = await fetchUserEmailForAdmin(targetUser.uid);

    const encryptedAccount = await encryptAccountData(spaceKey, {
      username,
      employeeCode: (targetUser.employeeCode || 'NV').trim().slice(0, 32),
      fullName: (targetUser.fullName || 'Nhân sự').trim().slice(0, 120),
      title: (targetUser.title || '').trim().slice(0, 120),
      email,
    });

    await setDoc(doc(db, 'users', targetUser.uid), {
      uid: targetUser.uid,
      authUid: provisionedUser.uid,
      encryptedAccount,
      mustChangePassword: requireChangeOnNextLogin,
      roles: sanitizeRolesList(targetUser.roles),
      groupId: (targetUser.groupId || '').trim().slice(0, 64),
      managerId: (targetUser.managerId || '').trim().slice(0, 128),
      isActive: targetUser.isActive,
      departmentId: spaceId,
      createdAt: isFirestoreTimestampValue(existingRaw?.createdAt)
        ? existingRaw.createdAt
        : serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await upsertAuthBinding({
      authUid: provisionedUser.uid,
      userId: targetUser.uid,
      departmentId: spaceId,
      isActive: targetUser.isActive,
    });

    if (email) {
      const encryptedPrivate = await encryptPrivateData(spaceKey, { email });
      await setDoc(doc(db, 'users', targetUser.uid, 'private', 'info'), {
        uid: targetUser.uid,
        encryptedPrivate,
        updatedAt: serverTimestamp(),
      });
    }

    await logSystemAudit({
      actor,
      action: 'Kích hoạt Firebase Auth',
      targetType: 'user',
      targetId: targetUser.uid,
      detail: `Kích hoạt đăng nhập Firebase Auth & mã hóa hồ sơ cho ${targetUser.fullName} (@${username})`,
      allUsers,
    });
  } catch (error) {
    if (provisionedUser) {
      try {
        await deleteUser(provisionedUser);
      } catch {
        // ignore
      }
    }
    const code = getAuthErrorCode(error);
    if (code === 'auth/email-already-in-use') {
      throw new Error(`Tên đăng nhập "${username}" đã tồn tại trên Firebase Auth.`);
    }
    if (code === 'auth/operation-not-allowed') {
      throw new Error(
        'Phương thức Email/Password chưa được bật trong Firebase Authentication.'
      );
    }
    handleFirestoreError(error, OperationType.WRITE, `users/${targetUser.uid}`);
  } finally {
    try {
      await signOut(provisionerAuth);
    } catch {
      // ignore
    }
  }
}

export async function createGroupByAdmin(params: {
  code: string;
  name: string;
  description: string;
  leaderId: string;
  memberUids?: string[];
  allUsers: UserProfile[];
  actor: UserProfile;
}): Promise<void> {
  const { code, name, description, leaderId, memberUids, allUsers, actor } = params;
  if (!canManageGroups(actor)) {
    throw new Error('Chỉ Quản trị hệ thống hoặc Trưởng phòng mới có quyền tạo nhóm việc.');
  }
  const cleanCode = code.trim().toUpperCase().slice(0, 32);
  const cleanName = name.trim().slice(0, 120);
  if (!cleanCode || !cleanName) {
    throw new Error('Vui lòng nhập đầy đủ mã nhóm và tên nhóm.');
  }

  const id = makeId('grp');
  const activeUidSet = new Set(allUsers.filter((u) => u.isActive).map((u) => u.uid));
  const cleanMemberUids = Array.from(
    new Set([
      ...(memberUids || []).filter((uid) => activeUidSet.has(uid)),
      ...(leaderId && activeUidSet.has(leaderId) ? [leaderId] : []),
    ])
  ).slice(0, 50);

  const cleanDescription = description.trim().slice(0, 500);
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedGroup = await encryptJsonPayload(spaceKey, {
      code: cleanCode,
      name: cleanName,
      description: cleanDescription,
    });
    await setDoc(doc(db, 'groups', id), {
      id,
      code: ENCRYPTED_PLACEHOLDER,
      name: ENCRYPTED_PLACEHOLDER,
      description: '',
      encryptedGroup,
      leaderId: leaderId || '',
      memberUids: cleanMemberUids,
      departmentId: getActiveSpaceId(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `groups/${id}`);
  }

  if (cleanMemberUids.length > 0) {
    for (const uid of cleanMemberUids) {
      try {
        await updateDoc(doc(db, 'users', uid), {
          groupId: id,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        try {
          await deleteDoc(doc(db, 'groups', id));
        } catch {
          // ignore cleanup failure
        }
        handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
      }
    }
  }

  await logSystemAudit({
    actor,
    action: 'Tạo nhóm việc',
    targetType: 'group',
    targetId: id,
    detail: `Tạo nhóm ${cleanCode}: ${cleanName} (${cleanMemberUids.length} thành viên)`,
    allUsers,
  });
}

export async function saveGroupByAdmin(params: {
  group: WorkGroup;
  code?: string;
  name: string;
  description: string;
  leaderId: string;
  memberUids?: string[];
  allUsers: UserProfile[];
  actor: UserProfile;
}): Promise<void> {
  const { group, code, name, description, leaderId, memberUids, allUsers, actor } = params;
  if (!canManageGroups(actor)) {
    throw new Error('Chỉ Quản trị hệ thống hoặc Trưởng phòng mới có quyền sửa nhóm việc.');
  }
  const cleanCode = (code ?? group.code).trim().toUpperCase().slice(0, 32);
  const cleanName = name.trim().slice(0, 120);
  if (!cleanCode || !cleanName) {
    throw new Error('Vui lòng nhập đầy đủ mã nhóm và tên nhóm.');
  }

  const activeUidSet = new Set(allUsers.filter((u) => u.isActive).map((u) => u.uid));
  const baseMembers =
    memberUids !== undefined
      ? memberUids.filter((uid) => activeUidSet.has(uid))
      : allUsers.filter((u) => u.groupId === group.id && u.isActive).map((u) => u.uid);

  const cleanMemberUids = Array.from(
    new Set([
      ...baseMembers,
      ...(leaderId && activeUidSet.has(leaderId) ? [leaderId] : []),
    ])
  ).slice(0, 50);

  const nextMemberSet = new Set(cleanMemberUids);

  const cleanDescription = description.trim().slice(0, 500);
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedGroup = await encryptJsonPayload(spaceKey, {
      code: cleanCode,
      name: cleanName,
      description: cleanDescription,
    });
    await updateDoc(doc(db, 'groups', group.id), {
      code: ENCRYPTED_PLACEHOLDER,
      name: ENCRYPTED_PLACEHOLDER,
      description: '',
      encryptedGroup,
      leaderId: leaderId || '',
      memberUids: cleanMemberUids,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `groups/${group.id}`);
  }

  for (const u of allUsers) {
    if (nextMemberSet.has(u.uid) && u.groupId !== group.id) {
      try {
        await updateDoc(doc(db, 'users', u.uid), {
          groupId: group.id,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${u.uid}`);
      }
    } else if (!nextMemberSet.has(u.uid) && u.groupId === group.id) {
      try {
        await updateDoc(doc(db, 'users', u.uid), {
          groupId: '',
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${u.uid}`);
      }
    }
  }

  await logSystemAudit({
    actor,
    action: 'Cập nhật nhóm việc',
    targetType: 'group',
    targetId: group.id,
    detail: `Cập nhật nhóm ${cleanCode}: ${cleanName} (${cleanMemberUids.length} thành viên)`,
    allUsers,
  });
}

export async function deleteUserAccountByAdmin(params: {
  targetUser: UserProfile;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { targetUser, actor, allUsers } = params;
  if (!canManageUsers(actor)) {
    throw new Error('Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền xóa tài khoản.');
  }
  const defaultAdminUid = getDefaultAdminUid();
  if (targetUser.uid === defaultAdminUid) {
    throw new Error('Không thể xóa tài khoản Quản trị viên gốc của hệ thống.');
  }
  if (targetUser.uid === actor.uid) {
    throw new Error('Không thể tự xóa tài khoản đang đăng nhập.');
  }

  try {
    if (targetUser.authUid && targetUser.authUid !== actor.authUid) {
      const bindingRef = doc(db, 'authBindings', targetUser.authUid);
      const bindingSnap = await getDocFromServer(bindingRef);
      if (bindingSnap.exists() && bindingSnap.data()?.userId === targetUser.uid) {
        await deleteDoc(bindingRef);
      }
    }

    const normalizedTargetUsername = normalizeUsername(targetUser.username || '');
    if (normalizedTargetUsername && isValidUsernameFormat(normalizedTargetUsername)) {
      try {
        const aliasRef = doc(db, 'authAliases', normalizedTargetUsername);
        const aliasSnap = await getDocFromServer(aliasRef);
        if (aliasSnap.exists()) {
          await deleteDoc(aliasRef);
        }
      } catch {
        // ignore missing authAliases doc
      }
    }

    const privRef = doc(db, 'users', targetUser.uid, 'private', 'info');
    const privSnap = await getDocFromServer(privRef);
    if (privSnap.exists()) {
      await deleteDoc(privRef);
    }

    await deleteDoc(doc(db, 'users', targetUser.uid));

    await logSystemAudit({
      actor,
      action: 'Xóa tài khoản nhân sự',
      targetType: 'user',
      targetId: targetUser.uid,
      detail: `Đã xóa tài khoản ${targetUser.fullName} (@${targetUser.username || targetUser.employeeCode})`,
      allUsers: allUsers.filter((u) => u.uid !== targetUser.uid),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/${targetUser.uid}`);
  }
}

export async function deleteGroupByAdmin(params: {
  group: WorkGroup;
  allUsers: UserProfile[];
  actor: UserProfile;
}): Promise<void> {
  const { group, allUsers, actor } = params;
  if (!canManageGroups(actor)) {
    throw new Error('Chỉ Quản trị hệ thống hoặc Trưởng phòng mới có quyền xóa nhóm việc.');
  }

  const affectedUsers = allUsers.filter((u) => u.groupId === group.id);
  for (const u of affectedUsers) {
    try {
      await updateDoc(doc(db, 'users', u.uid), {
        groupId: '',
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${u.uid}`);
    }
  }

  try {
    await deleteDoc(doc(db, 'groups', group.id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `groups/${group.id}`);
  }

  await logSystemAudit({
    actor,
    action: 'Xóa nhóm việc',
    targetType: 'group',
    targetId: group.id,
    detail: `Xóa nhóm ${group.code}: ${group.name}${
      affectedUsers.length > 0 ? ` (gỡ nhóm cho ${affectedUsers.length} nhân sự)` : ''
    }`,
    allUsers,
  });
}

function sanitizeWorkCalendarPayload(input: {
  workingWeekdays?: number[];
  holidays?: string[];
  extraWorkingDates?: string[];
}): {
  workingWeekdays: number[];
  holidays: string[];
  extraWorkingDates: string[];
} {
  const workingWeekdays = Array.from(
    new Set(
      (input.workingWeekdays !== undefined
        ? input.workingWeekdays
        : DEFAULT_WORKING_WEEKDAYS
      )
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    )
  ).sort((a, b) => a - b);

  const isIsoDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const holidays = Array.from(
    new Set((input.holidays || []).map((d) => d.trim()).filter(isIsoDate))
  )
    .sort()
    .slice(0, 120);
  const holidaySet = new Set(holidays);
  const extraWorkingDates = Array.from(
    new Set(
      (input.extraWorkingDates || [])
        .map((d) => d.trim())
        .filter((d) => isIsoDate(d) && !holidaySet.has(d))
    )
  )
    .sort()
    .slice(0, 120);

  return { workingWeekdays, holidays, extraWorkingDates };
}

export async function saveSystemConfigByAdmin(params: {
  config: SystemConfig;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { config, actor, allUsers } = params;
  if (!canManageUsers(actor)) {
    throw new Error('Chỉ Trưởng phòng, Phó phòng hoặc Quản trị hệ thống mới có quyền thay đổi cấu hình hệ thống.');
  }
  const spaceId = getActiveSpaceId();
  const cfgId = getSystemConfigDocId();
  const calendar = sanitizeWorkCalendarPayload({
    workingWeekdays: config.workingWeekdays,
    holidays: config.holidays,
    extraWorkingDates: config.extraWorkingDates,
  });
  const lockHour = Number(config.lockHour);
  const lockMinute = Number(config.lockMinute);
  const reminderHour = Number(config.reminderHour);
  const reminderMinute = Number(config.reminderMinute);
  const defaultLabels = config.defaultLabels.slice(0, 30);

  try {
    const spaceKey = await getOrInitSpaceAesKey(spaceId);
    const encryptedConfig = await encryptJsonPayload(spaceKey, {
      lockHour,
      lockMinute,
      reminderHour,
      reminderMinute,
      timezone: 'Asia/Ho_Chi_Minh',
      defaultLabels,
      workingWeekdays: calendar.workingWeekdays,
      holidays: calendar.holidays,
      extraWorkingDates: calendar.extraWorkingDates,
      allowPastTaskDates: Boolean(config.allowPastTaskDates),
    });
    await setDoc(doc(db, 'systemConfigs', cfgId), {
      lockHour: 0,
      lockMinute: 0,
      reminderHour: 0,
      reminderMinute: 0,
      timezone: ENCRYPTED_PLACEHOLDER,
      defaultLabels: [],
      workingWeekdays: [],
      holidays: [],
      extraWorkingDates: [],
      encryptedConfig,
      departmentId: spaceId,
      updatedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });
    await logSystemAudit({
      actor,
      action: 'Cập nhật cấu hình hệ thống',
      targetType: 'systemConfig',
      targetId: cfgId,
      detail: `Giờ khóa ngày: ${lockHour}:${String(lockMinute).padStart(2, '0')} UTC+7`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `systemConfigs/${cfgId}`);
  }
}

export async function saveWorkCalendarConfig(params: {
  workingWeekdays: number[];
  holidays: string[];
  extraWorkingDates: string[];
  allowPastTaskDates?: boolean;
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<void> {
  const { actor, allUsers } = params;
  if (!canConfigureWorkCalendar(actor)) {
    throw new Error('Chỉ Trưởng phòng hoặc Quản trị hệ thống mới có quyền cấu hình ngày làm việc & ngày nghỉ.');
  }

  const spaceId = getActiveSpaceId();
  const cfgId = getSystemConfigDocId();
  const calendar = sanitizeWorkCalendarPayload({
    workingWeekdays: params.workingWeekdays,
    holidays: params.holidays,
    extraWorkingDates: params.extraWorkingDates,
  });

  try {
    const spaceKey = await getOrInitSpaceAesKey(spaceId);
    const cfgRef = doc(db, 'systemConfigs', cfgId);
    const snap = await getDocFromServer(cfgRef);
    const existingCfg = snap.exists()
      ? await decodeSystemConfigDoc(snap.data() as Record<string, unknown>, spaceKey)
      : null;

    const existingAllowPast = Boolean(existingCfg?.allowPastTaskDates);
    const requestedAllowPast =
      typeof params.allowPastTaskDates === 'boolean'
        ? params.allowPastTaskDates
        : existingAllowPast;
    if (
      typeof params.allowPastTaskDates === 'boolean' &&
      params.allowPastTaskDates !== existingAllowPast &&
      !isAdminUser(actor) &&
      !hasRole(actor, 'TRUONG_PHONG')
    ) {
      throw new Error(
        'Chỉ Trưởng phòng hoặc Quản trị hệ thống mới được thay đổi quyền "Đồng ý cho tạo việc trong quá khứ".'
      );
    }

    const lockHour = existingCfg?.lockHour ?? 23;
    const lockMinute = existingCfg?.lockMinute ?? 59;
    const reminderHour = existingCfg?.reminderHour ?? 17;
    const reminderMinute = existingCfg?.reminderMinute ?? 30;
    const timezone = existingCfg?.timezone || 'Asia/Ho_Chi_Minh';
    const defaultLabels =
      existingCfg?.defaultLabels && existingCfg.defaultLabels.length > 0
        ? existingCfg.defaultLabels
        : ['Hành chính', 'Báo cáo định kỳ', 'Văn bản trình ký', 'Kiểm tra nội bộ', 'Khẩn'];

    const encryptedConfig = await encryptJsonPayload(spaceKey, {
      lockHour,
      lockMinute,
      reminderHour,
      reminderMinute,
      timezone,
      defaultLabels: defaultLabels.slice(0, 30),
      workingWeekdays: calendar.workingWeekdays,
      holidays: calendar.holidays,
      extraWorkingDates: calendar.extraWorkingDates,
      allowPastTaskDates: requestedAllowPast,
    });

    await setDoc(cfgRef, {
      lockHour: 0,
      lockMinute: 0,
      reminderHour: 0,
      reminderMinute: 0,
      timezone: ENCRYPTED_PLACEHOLDER,
      defaultLabels: [],
      workingWeekdays: [],
      holidays: [],
      extraWorkingDates: [],
      encryptedConfig,
      departmentId: spaceId,
      updatedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });

    const weekdayText =
      calendar.workingWeekdays.length > 0
        ? calendar.workingWeekdays.map((d) => getWeekdayLabelVi(d, true)).join(', ')
        : 'Không có ngày cố định';

    await logSystemAudit({
      actor,
      action: 'Cập nhật lịch ngày làm việc & ngày nghỉ',
      targetType: 'systemConfig',
      targetId: cfgId,
      detail: `Ngày làm việc trong tuần: ${weekdayText} · ${calendar.holidays.length} ngày nghỉ riêng · ${calendar.extraWorkingDates.length} ngày làm bù · Tạo việc quá khứ: ${requestedAllowPast ? 'Cho phép' : 'Không cho phép'}`,
      allUsers,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `systemConfigs/${cfgId}`);
  }
}

export async function wipeAllDepartmentData(actor: UserProfile): Promise<{
  deletedDocs: number;
  normalizedAdmin: UserProfile;
}> {
  if (!isRootGmailAdmin(actor)) {
    throw new Error(
      'Chỉ tài khoản Quản trị hệ thống gốc (đăng nhập bằng Gmail) mới có quyền xóa toàn bộ dữ liệu.'
    );
  }
  let deletedDocs = 0;
  const spaceId = getActiveSpaceId();
  const cfgId = getSystemConfigDocId();
  const defaultAdminUid = getDefaultAdminUid();
  let currentStep = 'init';

  try {
    // 1. Delete tasks and their subcollections (subtasks, comments, auditLogs)
    currentStep = 'tasks';
    const tasksSnap = await getDocs(
      query(collection(db, 'tasks'), where('departmentId', '==', spaceId))
    );
    const subDeleteOps: Array<(b: WriteBatch) => void> = [];
    const taskDeleteOps: Array<(b: WriteBatch) => void> = [];

    for (const taskDoc of tasksSnap.docs) {
      const [subSnap, cmtSnap, audSnap] = await Promise.all([
        getDocs(collection(db, 'tasks', taskDoc.id, 'subtasks')),
        getDocs(collection(db, 'tasks', taskDoc.id, 'comments')),
        getDocs(collection(db, 'tasks', taskDoc.id, 'auditLogs')),
      ]);
      for (const s of subSnap.docs) {
        subDeleteOps.push((b) => b.delete(s.ref));
        deletedDocs += 1;
      }
      for (const c of cmtSnap.docs) {
        subDeleteOps.push((b) => b.delete(c.ref));
        deletedDocs += 1;
      }
      for (const a of audSnap.docs) {
        subDeleteOps.push((b) => b.delete(a.ref));
        deletedDocs += 1;
      }
      taskDeleteOps.push((b) => b.delete(taskDoc.ref));
      deletedDocs += 1;
    }

    // Subcollection rules call get(tasks/{taskId}); keep batch <= 8 to stay well under Firestore's per-batch get/exists limit
    if (subDeleteOps.length > 0) await runBatchOps(subDeleteOps, 8);
    if (taskDeleteOps.length > 0) await runBatchOps(taskDeleteOps);

    // 2. Delete workLogs & workLogUnlocks
    currentStep = 'workLogs';
    const [wlSnap, ulSnap] = await Promise.all([
      getDocs(query(collection(db, 'workLogs'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogUnlocks'), where('departmentId', '==', spaceId))),
    ]);
    const wlOps: Array<(b: WriteBatch) => void> = [];
    for (const d of wlSnap.docs) {
      wlOps.push((b) => b.delete(d.ref));
      deletedDocs += 1;
    }
    for (const d of ulSnap.docs) {
      wlOps.push((b) => b.delete(d.ref));
      deletedDocs += 1;
    }
    if (wlOps.length > 0) await runBatchOps(wlOps);

    // 3. Delete projects & project members
    currentStep = 'projects';
    const prjSnap = await getDocs(
      query(collection(db, 'projects'), where('departmentId', '==', spaceId))
    );
    const prjMemberOps: Array<(b: WriteBatch) => void> = [];
    const prjDeleteOps: Array<(b: WriteBatch) => void> = [];
    for (const pDoc of prjSnap.docs) {
      const mSnap = await getDocs(collection(db, 'projects', pDoc.id, 'members'));
      for (const m of mSnap.docs) {
        prjMemberOps.push((b) => b.delete(m.ref));
        deletedDocs += 1;
      }
      prjDeleteOps.push((b) => b.delete(pDoc.ref));
      deletedDocs += 1;
    }
    if (prjMemberOps.length > 0) await runBatchOps(prjMemberOps, 8);
    if (prjDeleteOps.length > 0) await runBatchOps(prjDeleteOps);

    // 4. Delete groups, system auditLogs, and systemConfigs
    currentStep = 'groups_configs';
    const [grpSnap, audSnap, cfgSnap] = await Promise.all([
      getDocs(query(collection(db, 'groups'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'auditLogs'), where('departmentId', '==', spaceId))),
      getDoc(doc(db, 'systemConfigs', cfgId)),
    ]);
    const miscOps: Array<(b: WriteBatch) => void> = [];
    for (const d of grpSnap.docs) {
      miscOps.push((b) => b.delete(d.ref));
      deletedDocs += 1;
    }
    for (const d of audSnap.docs) {
      miscOps.push((b) => b.delete(d.ref));
      deletedDocs += 1;
    }
    if (cfgSnap.exists()) {
      miscOps.push((b) => b.delete(cfgSnap.ref));
      deletedDocs += 1;
    }
    if (miscOps.length > 0) await runBatchOps(miscOps);

    // 5. Delete ALL non-admin user accounts, private info & authBindings
    currentStep = 'users_cleanup';
    const usersSnap = await getDocs(
      query(collection(db, 'users'), where('departmentId', '==', spaceId))
    );
    const keptAdminUid = usersSnap.docs.some((d) => d.id === defaultAdminUid)
      ? defaultAdminUid
      : actor.uid;
    const protectedAuthUids = new Set<string>();
    for (const uDoc of usersSnap.docs) {
      if (uDoc.id === keptAdminUid) {
        const uData = uDoc.data() as Record<string, unknown>;
        if (typeof uData.authUid === 'string' && uData.authUid) {
          protectedAuthUids.add(uData.authUid);
        }
      }
    }
    if (keptAdminUid === actor.uid && actor.authUid) {
      protectedAuthUids.add(actor.authUid);
    }

    const spaceKeyForWipe = await getSpaceAesKey(spaceId);
    const bindingAndPrivateOps: Array<(b: WriteBatch) => void> = [];
    const userDeleteOps: Array<(b: WriteBatch) => void> = [];
    for (const uDoc of usersSnap.docs) {
      if (uDoc.id === keptAdminUid) {
        continue;
      }
      const uData = uDoc.data() as Record<string, unknown>;
      try {
        const decodedU = await decodeUserProfileDoc(uData, spaceKeyForWipe, uDoc.id);
        const uname = normalizeUsername(decodedU.username || '');
        if (uname && isValidUsernameFormat(uname)) {
          const aliasRef = doc(db, 'authAliases', uname);
          const aliasSnap = await getDocFromServer(aliasRef);
          if (aliasSnap.exists()) {
            bindingAndPrivateOps.push((b) => b.delete(aliasRef));
            deletedDocs += 1;
          }
        }
      } catch {
        // ignore alias cleanup error
      }
      if (
        typeof uData.authUid === 'string' &&
        uData.authUid &&
        !protectedAuthUids.has(uData.authUid)
      ) {
        const bUid = uData.authUid;
        try {
          const bSnap = await getDocFromServer(doc(db, 'authBindings', bUid));
          if (
            bSnap.exists() &&
            bSnap.data()?.userId === uDoc.id &&
            bSnap.data()?.userId !== keptAdminUid &&
            bSnap.data()?.userId !== defaultAdminUid
          ) {
            bindingAndPrivateOps.push((b) => b.delete(doc(db, 'authBindings', bUid)));
            deletedDocs += 1;
          }
        } catch {
          // ignore unowned or missing authBindings
        }
      }
      try {
        const privRef = doc(db, 'users', uDoc.id, 'private', 'info');
        const privSnap = await getDocFromServer(privRef);
        if (privSnap.exists()) {
          bindingAndPrivateOps.push((b) => b.delete(privRef));
          deletedDocs += 1;
        }
      } catch {
        // ignore missing private/info
      }
      userDeleteOps.push((b) => b.delete(uDoc.ref));
      deletedDocs += 1;
    }
    if (bindingAndPrivateOps.length > 0) await runBatchOps(bindingAndPrivateOps, 8);
    if (userDeleteOps.length > 0) await runBatchOps(userDeleteOps);

    // 6. Normalize the sole kept Admin account as pure ADMIN (encrypted) & ensure binding
    currentStep = 'normalize_admin';
    const spaceKey = spaceKeyForWipe || (await getOrInitSpaceAesKey(spaceId));
    const actorSnap = await getDocFromServer(doc(db, 'users', keptAdminUid));
    const actorRaw = actorSnap.exists() ? (actorSnap.data() as Record<string, unknown>) : null;
    const decodedKeptAdmin = actorRaw ? await decodeUserProfileDoc(actorRaw, spaceKey) : null;
    const isActorTheKeptAdmin = actor.uid === keptAdminUid;

    const resolvedAuthUid =
      (actorRaw && typeof actorRaw.authUid === 'string' && actorRaw.authUid) ||
      (isActorTheKeptAdmin ? actor.authUid : '') ||
      auth.currentUser?.uid ||
      keptAdminUid;
    const normalizedRoles: RoleCode[] = ['ADMIN'];
    const adminPayload: EncryptedAccountPayload = {
      username:
        decodedKeptAdmin?.username ||
        (isActorTheKeptAdmin ? actor.username : '') ||
        DEFAULT_ADMIN_USERNAME,
      employeeCode:
        decodedKeptAdmin?.employeeCode ||
        (isActorTheKeptAdmin ? actor.employeeCode : '') ||
        'AD-01',
      fullName:
        decodedKeptAdmin?.fullName ||
        (isActorTheKeptAdmin ? actor.fullName : '') ||
        'Quản trị hệ thống',
      title: 'Quản trị hệ thống',
      email: decodedKeptAdmin?.email || (isActorTheKeptAdmin ? actor.email : '') || '',
    };
    const encryptedAccount = await encryptAccountData(spaceKey, adminPayload);

    await setDoc(doc(db, 'users', keptAdminUid), {
      uid: keptAdminUid,
      authUid: resolvedAuthUid,
      encryptedAccount,
      mustChangePassword: Boolean(actorRaw?.mustChangePassword),
      roles: normalizedRoles,
      groupId: '',
      managerId: '',
      isActive: true,
      departmentId: spaceId,
      createdAt: isFirestoreTimestampValue(actorRaw?.createdAt)
        ? actorRaw.createdAt
        : serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (
      resolvedAuthUid &&
      resolvedAuthUid !== keptAdminUid &&
      resolvedAuthUid !== auth.currentUser?.uid
    ) {
      await upsertAuthBinding({
        authUid: resolvedAuthUid,
        userId: keptAdminUid,
        departmentId: spaceId,
        isActive: true,
      });
    }

    const keptPrivRef = doc(db, 'users', keptAdminUid, 'private', 'info');
    if (adminPayload.email) {
      const encryptedPrivate = await encryptPrivateData(spaceKey, { email: adminPayload.email });
      await setDoc(keptPrivRef, {
        uid: keptAdminUid,
        encryptedPrivate,
        updatedAt: serverTimestamp(),
      });
    } else {
      const keptPrivSnap = await getDocFromServer(keptPrivRef);
      if (keptPrivSnap.exists()) {
        await deleteDoc(keptPrivRef);
      }
    }

    const normalizedAdmin: UserProfile = {
      uid: keptAdminUid,
      authUid: resolvedAuthUid,
      encryptedAccount,
      mustChangePassword: Boolean(actorRaw?.mustChangePassword),
      username: adminPayload.username,
      employeeCode: adminPayload.employeeCode,
      fullName: adminPayload.fullName,
      title: adminPayload.title,
      email: adminPayload.email,
      roles: normalizedRoles,
      groupId: '',
      managerId: '',
      isActive: true,
      departmentId: spaceId,
    };

    currentStep = 'audit_log';
    await logSystemAudit({
      actor: normalizedAdmin,
      action: 'Xóa toàn bộ dữ liệu',
      targetType: 'system',
      targetId: spaceId,
      detail: `Đã xóa toàn bộ ${deletedDocs} bản ghi dữ liệu và tất cả tài khoản khác, chỉ giữ lại duy nhất tài khoản Quản trị hệ thống (@${adminPayload.username})`,
      allUsers: [normalizedAdmin],
    });

    return { deletedDocs, normalizedAdmin };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${spaceId}/wipeAll/${currentStep}`);
  }
}

export async function fetchUserEmailForAdmin(userId: string): Promise<string> {
  try {
    const [snap, spaceKey] = await Promise.all([
      getDoc(doc(db, 'users', userId, 'private', 'info')),
      getSpaceAesKey(getActiveSpaceId()),
    ]);
    if (snap.exists()) {
      return decryptPrivateEmail(snap.data() as Record<string, unknown>, spaceKey);
    }
    return '';
  } catch {
    return '';
  }
}

export function getTodayWorkDateVN(): { dateStr: string; dateNum: number } {
  const { dateStr, dateNum } = getVietnamNowParts();
  return { dateStr, dateNum };
}

export interface GoogleDbAdminUser {
  uid: string;
  email: string;
  displayName: string;
}

export async function signInGoogleForDbAdmin(): Promise<GoogleDbAdminUser> {
  const result = await signInWithPopup(auth, googleProvider);
  const email = (result.user.email || '').trim().toLowerCase();
  if (!email) {
    await signOut(auth);
    throw new Error('Không lấy được địa chỉ Gmail từ tài khoản Google vừa đăng nhập.');
  }
  return {
    uid: result.user.uid,
    email,
    displayName: result.user.displayName || email,
  };
}

export async function signOutGoogleForDbAdmin(): Promise<void> {
  await logoutSession();
}

export async function deduplicateDuplicateUsersBySuperAdmin(params: {
  username: string;
  duplicateUsers: UserProfile[];
  actor: UserProfile;
  allUsers: UserProfile[];
}): Promise<{ survivor: UserProfile; removedCount: number }> {
  const { username, duplicateUsers, actor, allUsers } = params;
  if (duplicateUsers.length < 2) {
    throw new Error('Không có bản ghi trùng lặp để xử lý.');
  }

  const spaceId = getActiveSpaceId();
  const defaultAdminUid = getDefaultAdminUid();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);

  // Keep canonical usr_mbfs_admin when present (required by firestore.rules),
  // otherwise keep current actor or first user with authUid.
  const survivorBase =
    duplicateUsers.find((u) => u.uid === defaultAdminUid) ||
    duplicateUsers.find((u) => u.uid === actor.uid) ||
    duplicateUsers.find((u) => Boolean(u.authUid)) ||
    duplicateUsers[0];

  const duplicates = duplicateUsers.filter((u) => u.uid !== survivorBase.uid);
  const richerSource =
    duplicateUsers.find((u) => u.uid === actor.uid) ||
    duplicateUsers.find((u) => u.uid !== survivorBase.uid && (u.roles.length > survivorBase.roles.length || Boolean(u.groupId))) ||
    survivorBase;

  const mergedRoles = Array.from(
    new Set<RoleCode>([...survivorBase.roles, ...duplicateUsers.flatMap((u) => u.roles)])
  );
  const resolvedAuthUid =
    survivorBase.authUid || duplicateUsers.find((u) => Boolean(u.authUid))?.authUid || '';
  const mergedGroupId = survivorBase.groupId || richerSource.groupId || '';
  const mergedManagerIdRaw = survivorBase.managerId || richerSource.managerId || '';
  const mergedManagerId = duplicates.some((d) => d.uid === mergedManagerIdRaw)
    ? survivorBase.uid
    : mergedManagerIdRaw;
  const mergedEmail =
    survivorBase.email ||
    duplicateUsers.find((u) => Boolean(u.email))?.email ||
    (await fetchUserEmailForAdmin(richerSource.uid)) ||
    '';

  const payload: EncryptedAccountPayload = {
    username: normalizeUsername(survivorBase.username || username),
    employeeCode: survivorBase.employeeCode || richerSource.employeeCode || 'AD-01',
    fullName: survivorBase.fullName || richerSource.fullName || 'Nhân sự',
    title: survivorBase.title || richerSource.title || '',
    email: mergedEmail,
  };
  const encryptedAccount = await encryptAccountData(spaceKey, payload);

  try {
    const survivorRef = doc(db, 'users', survivorBase.uid);
    const survivorSnap = await getDocFromServer(survivorRef);
    const survivorRaw = survivorSnap.exists()
      ? (survivorSnap.data() as Record<string, unknown>)
      : null;

    await setDoc(survivorRef, {
      uid: survivorBase.uid,
      authUid: resolvedAuthUid,
      encryptedAccount,
      mustChangePassword: Boolean(survivorRaw?.mustChangePassword),
      roles: mergedRoles,
      groupId: mergedGroupId,
      managerId: mergedManagerId,
      isActive: true,
      departmentId: spaceId,
      createdAt: survivorRaw?.createdAt || serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    if (resolvedAuthUid) {
      const bindingRef = doc(db, 'authBindings', resolvedAuthUid);
      const bindingSnap = await getDocFromServer(bindingRef);
      if (bindingSnap.exists()) {
        const bData = bindingSnap.data() as AuthBinding;
        if (bData.userId !== survivorBase.uid) {
          await deleteDoc(bindingRef);
          await setDoc(bindingRef, {
            authUid: resolvedAuthUid,
            userId: survivorBase.uid,
            departmentId: spaceId,
            isActive: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } else {
        await setDoc(bindingRef, {
          authUid: resolvedAuthUid,
          userId: survivorBase.uid,
          departmentId: spaceId,
          isActive: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    }

    if (mergedEmail) {
      const encryptedPrivate = await encryptPrivateData(spaceKey, { email: mergedEmail });
      await setDoc(doc(db, 'users', survivorBase.uid, 'private', 'info'), {
        uid: survivorBase.uid,
        encryptedPrivate,
        updatedAt: serverTimestamp(),
      });
    }

    let removedCount = 0;
    for (const dup of duplicates) {
      if (dup.authUid && dup.authUid !== resolvedAuthUid) {
        const dupBindingRef = doc(db, 'authBindings', dup.authUid);
        const dupBindingSnap = await getDocFromServer(dupBindingRef);
        if (dupBindingSnap.exists() && dupBindingSnap.data()?.userId === dup.uid) {
          await deleteDoc(dupBindingRef);
        }
      }
      const privRef = doc(db, 'users', dup.uid, 'private', 'info');
      const privSnap = await getDocFromServer(privRef);
      if (privSnap.exists()) {
        await deleteDoc(privRef);
      }
      await deleteDoc(doc(db, 'users', dup.uid));
      removedCount += 1;
    }

    const survivor: UserProfile = {
      ...survivorBase,
      authUid: resolvedAuthUid,
      encryptedAccount,
      username: payload.username,
      employeeCode: payload.employeeCode,
      fullName: payload.fullName,
      title: payload.title,
      email: payload.email,
      roles: mergedRoles,
      groupId: mergedGroupId,
      managerId: mergedManagerId,
      isActive: true,
      departmentId: spaceId,
    };

    const nextAllUsers = [
      survivor,
      ...allUsers.filter((u) => !duplicateUsers.some((d) => d.uid === u.uid)),
    ];

    await logSystemAudit({
      actor: survivor,
      action: 'Gộp tài khoản trùng lặp',
      targetType: 'user',
      targetId: survivor.uid,
      detail: `Đã gộp & xóa ${removedCount} bản ghi trùng của tài khoản @${payload.username} (giữ lại ID chuẩn ${survivor.uid})`,
      allUsers: nextAllUsers,
    });

    return { survivor, removedCount };
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `users/deduplicate/${username}`);
  }
}

export async function encryptAllExistingDataByAdmin(
  actor: UserProfile,
  allUsers: UserProfile[]
): Promise<{
  groups: number;
  projects: number;
  tasks: number;
  subtasks: number;
  comments: number;
  taskAuditLogs: number;
  workLogs: number;
  unlocks: number;
  auditLogs: number;
  configs: number;
}> {
  if (!isRootGmailAdmin(actor)) {
    throw new Error(
      'Chỉ tài khoản Quản trị hệ thống gốc (đăng nhập bằng Gmail) mới có quyền mã hóa lại toàn bộ dữ liệu.'
    );
  }
  const spaceId = getActiveSpaceId();
  const cfgId = getSystemConfigDocId();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);
  const counts = {
    groups: 0,
    projects: 0,
    tasks: 0,
    subtasks: 0,
    comments: 0,
    taskAuditLogs: 0,
    workLogs: 0,
    unlocks: 0,
    auditLogs: 0,
    configs: 0,
  };

  try {
    const [grpSnap, prjSnap, tskSnap, wlSnap, ulSnap, audSnap, cfgSnap] = await Promise.all([
      getDocs(query(collection(db, 'groups'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'projects'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'tasks'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogs'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogUnlocks'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'auditLogs'), where('departmentId', '==', spaceId))),
      getDoc(doc(db, 'systemConfigs', cfgId)),
    ]);

    const ops: Array<(b: WriteBatch) => void> = [];
    const subOps: Array<(b: WriteBatch) => void> = [];

    for (const d of grpSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedGroup === 'string' &&
        raw.code === ENCRYPTED_PLACEHOLDER &&
        raw.name === ENCRYPTED_PLACEHOLDER
      ) {
        continue;
      }
      const dec = await decodeWorkGroupDoc(raw, spaceKey);
      const encryptedGroup = await encryptJsonPayload(spaceKey, {
        code: (dec.code || d.id).trim().slice(0, 32),
        name: dec.name.trim().slice(0, 120) || dec.code,
        description: (dec.description || '').trim().slice(0, 500),
      });
      ops.push((b) =>
        b.update(d.ref, {
          code: ENCRYPTED_PLACEHOLDER,
          name: ENCRYPTED_PLACEHOLDER,
          description: '',
          encryptedGroup,
          updatedAt: serverTimestamp(),
        })
      );
      counts.groups += 1;
    }

    for (const d of prjSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedProject === 'string' &&
        raw.code === ENCRYPTED_PLACEHOLDER &&
        raw.name === ENCRYPTED_PLACEHOLDER &&
        raw.startDate === '' &&
        raw.expectedEndDate === ''
      ) {
        continue;
      }
      const dec = await decodeProjectDoc(raw, spaceKey);
      const encryptedProject = await encryptJsonPayload(spaceKey, {
        code: (dec.code || d.id).trim().slice(0, 32),
        name: dec.name.trim().slice(0, 160) || dec.code,
        description: (dec.description || '').trim().slice(0, 2000),
        startDate: (dec.startDate || '').slice(0, 20),
        expectedEndDate: (dec.expectedEndDate || '').slice(0, 20),
        labels: (dec.labels || []).slice(0, 15),
      });
      ops.push((b) =>
        b.update(d.ref, {
          code: ENCRYPTED_PLACEHOLDER,
          name: ENCRYPTED_PLACEHOLDER,
          description: '',
          startDate: '',
          expectedEndDate: '',
          labels: [],
          encryptedProject,
          updatedAt: serverTimestamp(),
        })
      );
      counts.projects += 1;
    }

    for (const d of tskSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedTask !== 'string' ||
        raw.code !== ENCRYPTED_PLACEHOLDER ||
        raw.title !== ENCRYPTED_PLACEHOLDER ||
        raw.dueDate !== ''
      ) {
        const dec = await decodeTaskDoc(raw, spaceKey);
        const enc = await buildEncryptedTaskFields(spaceKey, {
          code: dec.code,
          title: dec.title,
          description: dec.description,
          submissionNote: dec.submissionNote,
          reviewNote: dec.reviewNote,
          startDate: dec.startDate,
          dueDate: dec.dueDate,
          cancelledDate: dec.cancelledDate,
          estimatedHours: dec.estimatedHours,
          labels: dec.labels,
          submitterId: dec.submitterId,
          assignmentPeriods: dec.assignmentPeriods,
        });
        ops.push((b) =>
          b.update(d.ref, {
            ...enc,
            updatedAt: serverTimestamp(),
          })
        );
        counts.tasks += 1;
      }

      const [subSnap, cmtSnap, taudSnap] = await Promise.all([
        getDocs(collection(db, 'tasks', d.id, 'subtasks')),
        getDocs(collection(db, 'tasks', d.id, 'comments')),
        getDocs(collection(db, 'tasks', d.id, 'auditLogs')),
      ]);

      for (const sd of subSnap.docs) {
        const sRaw = sd.data() as Record<string, unknown>;
        if (typeof sRaw.encryptedSubtask === 'string' && sRaw.title === ENCRYPTED_PLACEHOLDER) {
          continue;
        }
        const sDec = await decodeSubtaskDoc(sRaw, spaceKey);
        const encryptedSubtask = await encryptJsonPayload(spaceKey, {
          title: sDec.title.trim().slice(0, 200) || 'Đầu việc con',
        });
        subOps.push((b) =>
          b.update(sd.ref, {
            title: ENCRYPTED_PLACEHOLDER,
            encryptedSubtask,
          })
        );
        counts.subtasks += 1;
      }

      for (const cd of cmtSnap.docs) {
        const cRaw = cd.data() as Record<string, unknown>;
        if (
          typeof cRaw.encryptedComment === 'string' &&
          cRaw.authorName === ENCRYPTED_PLACEHOLDER &&
          cRaw.content === ENCRYPTED_PLACEHOLDER
        ) {
          continue;
        }
        const cDec = await decodeTaskCommentDoc(cRaw, spaceKey);
        const encryptedComment = await encryptJsonPayload(spaceKey, {
          authorName: cDec.authorName.trim().slice(0, 120) || 'Nhân sự',
          content: cDec.content.trim().slice(0, 2000) || '-',
        });
        subOps.push((b) =>
          b.update(cd.ref, {
            authorName: ENCRYPTED_PLACEHOLDER,
            content: ENCRYPTED_PLACEHOLDER,
            encryptedComment,
          })
        );
        counts.comments += 1;
      }

      for (const td of taudSnap.docs) {
        const tRaw = td.data() as Record<string, unknown>;
        if (
          typeof tRaw.encryptedLog === 'string' &&
          tRaw.actorName === ENCRYPTED_PLACEHOLDER &&
          tRaw.action === ENCRYPTED_PLACEHOLDER &&
          tRaw.detail === ENCRYPTED_PLACEHOLDER
        ) {
          continue;
        }
        const tDec = await decodeTaskAuditLogDoc(tRaw, spaceKey);
        const encryptedLog = await encryptJsonPayload(spaceKey, {
          actorName: tDec.actorName.trim().slice(0, 120) || 'Nhân sự',
          action: tDec.action.trim().slice(0, 80) || 'Thao tác',
          detail: tDec.detail.trim().slice(0, 1000) || '-',
        });
        subOps.push((b) =>
          b.update(td.ref, {
            actorName: ENCRYPTED_PLACEHOLDER,
            action: ENCRYPTED_PLACEHOLDER,
            detail: ENCRYPTED_PLACEHOLDER,
            encryptedLog,
          })
        );
        counts.taskAuditLogs += 1;
      }
    }

    for (const d of wlSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedWorkLog === 'string' &&
        raw.note === ENCRYPTED_PLACEHOLDER &&
        raw.workDate === '1970-01-01'
      ) {
        continue;
      }
      const dec = await decodeWorkLogDoc(raw, spaceKey);
      const encryptedWorkLog = await encryptJsonPayload(spaceKey, {
        workDate: dec.workDate,
        workDateNum: dec.workDateNum || dateStrToNum(dec.workDate),
        hours: Math.min(24, Math.max(0.25, Number(dec.hours) || 1)),
        progressPercent: Math.min(100, Math.max(0, Number(dec.progressPercent) || 0)),
        note: dec.note.trim().slice(0, 1000) || 'Nhật ký làm việc',
      });
      ops.push((b) =>
        b.update(d.ref, {
          workDate: '1970-01-01',
          workDateNum: 19700101,
          hours: 1,
          progressPercent: 0,
          note: ENCRYPTED_PLACEHOLDER,
          encryptedWorkLog,
          updatedAt: serverTimestamp(),
        })
      );
      counts.workLogs += 1;
    }

    for (const d of ulSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedUnlock === 'string' &&
        raw.reason === ENCRYPTED_PLACEHOLDER &&
        raw.workDate === '1970-01-01'
      ) {
        continue;
      }
      const dec = await decodeWorkLogUnlockDoc(raw, spaceKey);
      const encryptedUnlock = await encryptJsonPayload(spaceKey, {
        workDate: dec.workDate,
        reason: dec.reason.trim().slice(0, 500) || 'Mở khóa log work',
      });
      ops.push((b) =>
        b.update(d.ref, {
          workDate: '1970-01-01',
          reason: ENCRYPTED_PLACEHOLDER,
          encryptedUnlock,
        })
      );
      counts.unlocks += 1;
    }

    for (const d of audSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (
        typeof raw.encryptedLog === 'string' &&
        raw.actorName === ENCRYPTED_PLACEHOLDER &&
        raw.action === ENCRYPTED_PLACEHOLDER &&
        raw.targetType === ENCRYPTED_PLACEHOLDER &&
        raw.targetId === ENCRYPTED_PLACEHOLDER &&
        raw.detail === ENCRYPTED_PLACEHOLDER
      ) {
        continue;
      }
      const dec = await decodeSystemAuditLogDoc(raw, spaceKey);
      const encryptedLog = await encryptJsonPayload(spaceKey, {
        actorName: dec.actorName.trim().slice(0, 120) || 'Nhân sự',
        action: dec.action.trim().slice(0, 80) || 'Thao tác',
        detail: dec.detail.trim().slice(0, 1000) || '-',
        targetType: dec.targetType.trim().slice(0, 40) || 'system',
        targetId: dec.targetId.trim().slice(0, 128) || d.id,
      });
      ops.push((b) =>
        b.update(d.ref, {
          actorName: ENCRYPTED_PLACEHOLDER,
          action: ENCRYPTED_PLACEHOLDER,
          targetType: ENCRYPTED_PLACEHOLDER,
          targetId: ENCRYPTED_PLACEHOLDER,
          detail: ENCRYPTED_PLACEHOLDER,
          encryptedLog,
        })
      );
      counts.auditLogs += 1;
    }

    if (cfgSnap.exists()) {
      const cRaw = cfgSnap.data() as Record<string, unknown>;
      if (typeof cRaw.encryptedConfig !== 'string' || cRaw.timezone !== ENCRYPTED_PLACEHOLDER) {
        const cDec = await decodeSystemConfigDoc(cRaw, spaceKey);
        const encryptedConfig = await encryptJsonPayload(spaceKey, {
          lockHour: cDec.lockHour,
          lockMinute: cDec.lockMinute,
          reminderHour: cDec.reminderHour,
          reminderMinute: cDec.reminderMinute,
          timezone: cDec.timezone || 'Asia/Ho_Chi_Minh',
          defaultLabels: (cDec.defaultLabels || []).slice(0, 30),
          workingWeekdays: cDec.workingWeekdays ?? DEFAULT_WORKING_WEEKDAYS,
          holidays: (cDec.holidays || []).slice(0, 120),
          extraWorkingDates: (cDec.extraWorkingDates || []).slice(0, 120),
        });
        ops.push((b) =>
          b.update(cfgSnap.ref, {
            lockHour: 0,
            lockMinute: 0,
            reminderHour: 0,
            reminderMinute: 0,
            timezone: ENCRYPTED_PLACEHOLDER,
            defaultLabels: [],
            workingWeekdays: [],
            holidays: [],
            extraWorkingDates: [],
            encryptedConfig,
            updatedBy: actor.uid,
            updatedAt: serverTimestamp(),
          })
        );
        counts.configs += 1;
      }
    }

    if (ops.length > 0) await runBatchOps(ops);
    if (subOps.length > 0) await runBatchOps(subOps, 50);

    const total =
      counts.groups +
      counts.projects +
      counts.tasks +
      counts.subtasks +
      counts.comments +
      counts.taskAuditLogs +
      counts.workLogs +
      counts.unlocks +
      counts.auditLogs +
      counts.configs;

    if (total > 0) {
      await logSystemAudit({
        actor,
        action: 'Mã hóa dữ liệu AES-256-GCM',
        targetType: 'system',
        targetId: spaceId,
        detail: `Đã mã hóa bổ sung ${total} bản ghi (${counts.tasks} công việc, ${counts.subtasks} đầu việc con, ${counts.comments} bình luận, ${counts.projects} dự án, ${counts.groups} nhóm, ${counts.workLogs} log work, ${counts.unlocks} mở khóa, ${counts.auditLogs + counts.taskAuditLogs} nhật ký, ${counts.configs} cấu hình)`,
        allUsers,
      });
    }

    return counts;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${spaceId}/encryptAll`);
  }
}



