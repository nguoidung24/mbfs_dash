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
  db,
  getActiveSpaceId,
  getDefaultAdminUid,
  getInternalAuthEmail,
  getSystemConfigDocId,
  googleProvider,
  handleFirestoreError,
  isInternalAuthEmail,
  OperationType,
  provisionerAuth,
} from './firebase';
import {
  buildParticipantIds,
  canCancelTask,
  canConfigureWorkCalendar,
  canManageGroups,
  canManageProjectMembers,
  isUserInGroup,
} from './rbac';
import {
  dateStrToNum,
  DEFAULT_WORKING_WEEKDAYS,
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
  let dec: { name?: string; description?: string } | null = null;
  if (typeof raw.encryptedGroup === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ name?: string; description?: string }>(
      spaceKey,
      raw.encryptedGroup
    );
  }
  return {
    ...(raw as unknown as WorkGroup),
    name: dec?.name ?? (typeof raw.name === 'string' ? raw.name : ''),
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
  let dec: { name?: string; description?: string } | null = null;
  if (typeof raw.encryptedProject === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ name?: string; description?: string }>(
      spaceKey,
      raw.encryptedProject
    );
  }
  return {
    ...(raw as unknown as Project),
    name: dec?.name ?? (typeof raw.name === 'string' ? raw.name : ''),
    description: dec?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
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
    title?: string;
    description?: string;
    submissionNote?: string;
    reviewNote?: string;
  } | null = null;
  if (typeof raw.encryptedTask === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{
      title?: string;
      description?: string;
      submissionNote?: string;
      reviewNote?: string;
    }>(spaceKey, raw.encryptedTask);
  }
  return {
    ...(raw as unknown as TaskItem),
    title: dec?.title ?? (typeof raw.title === 'string' ? raw.title : ''),
    description: dec?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
    submissionNote:
      dec?.submissionNote ?? (typeof raw.submissionNote === 'string' ? raw.submissionNote : ''),
    reviewNote: dec?.reviewNote ?? (typeof raw.reviewNote === 'string' ? raw.reviewNote : ''),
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
  return {
    ...(raw as unknown as TaskSubtask),
    title: dec?.title ?? (typeof raw.title === 'string' ? raw.title : ''),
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
  let dec: { actorName?: string; action?: string; detail?: string } | null = null;
  if (typeof raw.encryptedLog === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ actorName?: string; action?: string; detail?: string }>(
      spaceKey,
      raw.encryptedLog
    );
  }
  return {
    ...(raw as unknown as SystemAuditLog),
    actorName: dec?.actorName ?? (typeof raw.actorName === 'string' ? raw.actorName : ''),
    action: dec?.action ?? (typeof raw.action === 'string' ? raw.action : ''),
    detail: dec?.detail ?? (typeof raw.detail === 'string' ? raw.detail : ''),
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
  let dec: { note?: string } | null = null;
  if (typeof raw.encryptedWorkLog === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ note?: string }>(spaceKey, raw.encryptedWorkLog);
  }
  return {
    ...(raw as unknown as WorkLog),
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
  let dec: { reason?: string } | null = null;
  if (typeof raw.encryptedUnlock === 'string' && spaceKey) {
    dec = await decryptJsonPayload<{ reason?: string }>(spaceKey, raw.encryptedUnlock);
  }
  return {
    ...(raw as unknown as WorkLogUnlock),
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

export function saveSession(session: StoredSession): void {
  sessionStorage.setItem(
    SESSION_STORAGE_KEY,
    JSON.stringify({
      ...session,
      spaceId: session.spaceId || getActiveSpaceId(),
    })
  );
}

export async function logoutSession(): Promise<void> {
  clearSpaceKeyCache();
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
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
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }

    if (!isInternalAuthEmail(firebaseUser.email)) {
      await signOut(auth);
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }

    const spaceId = getActiveSpaceId();
    const bindingSnap = await getDocFromServer(doc(db, 'authBindings', firebaseUser.uid));
    if (!bindingSnap.exists()) {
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
      mustChangePassword: Boolean(rawUser.mustChangePassword),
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
  const internalEmail = getInternalAuthEmail(username);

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
      username === DEFAULT_ADMIN_USERNAME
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
  const cfgId = getSystemConfigDocId();

  if (signedInViaBootstrap) {
    try {
      const userRef = doc(db, 'users', adminUid);
      const existingAdminSnap = await getDocFromServer(userRef);
      const spaceKey = await getOrInitSpaceAesKey(spaceId);

      const existingRaw = existingAdminSnap.exists()
        ? (existingAdminSnap.data() as Record<string, unknown>)
        : null;

      const payload: EncryptedAccountPayload = {
        username: DEFAULT_ADMIN_USERNAME,
        employeeCode:
          existingRaw && typeof existingRaw.employeeCode === 'string' && existingRaw.employeeCode
            ? existingRaw.employeeCode
            : 'AD-01',
        fullName:
          existingRaw && typeof existingRaw.fullName === 'string' && existingRaw.fullName
            ? existingRaw.fullName
            : 'Quản trị hệ thống',
        title:
          existingRaw && typeof existingRaw.title === 'string' && existingRaw.title
            ? existingRaw.title
            : 'Quản trị hệ thống',
        email: existingRaw && typeof existingRaw.email === 'string' ? existingRaw.email : '',
      };
      const encryptedAccount = await encryptAccountData(spaceKey, payload);
      const roles: RoleCode[] =
        existingRaw && Array.isArray(existingRaw.roles) && existingRaw.roles.length > 0
          ? (existingRaw.roles as RoleCode[])
          : ['ADMIN'];
      const groupId =
        existingRaw && typeof existingRaw.groupId === 'string' ? existingRaw.groupId : '';
      const managerId =
        existingRaw && typeof existingRaw.managerId === 'string' ? existingRaw.managerId : '';

      await setDoc(userRef, {
        uid: adminUid,
        authUid,
        encryptedAccount,
        mustChangePassword: true,
        roles,
        groupId,
        managerId,
        isActive: true,
        departmentId: spaceId,
        createdAt: existingRaw?.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      await setDoc(doc(db, 'authBindings', authUid), {
        authUid,
        userId: adminUid,
        departmentId: spaceId,
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      const cfgRef = doc(db, 'systemConfigs', cfgId);
      const cfgSnap = await getDocFromServer(cfgRef);
      if (!cfgSnap.exists()) {
        await setDoc(cfgRef, {
          lockHour: 23,
          lockMinute: 59,
          reminderHour: 17,
          reminderMinute: 30,
          timezone: 'Asia/Ho_Chi_Minh',
          defaultLabels: [
            'Hành chính',
            'Báo cáo định kỳ',
            'Văn bản trình ký',
            'Kiểm tra nội bộ',
            'Khẩn',
          ],
          holidays: [],
          departmentId: spaceId,
          updatedBy: adminUid,
          updatedAt: serverTimestamp(),
        });
      }

      const adminProfile: UserProfile = {
        uid: adminUid,
        authUid,
        encryptedAccount,
        mustChangePassword: true,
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
        mustChangePassword: true,
      };
    } catch (error) {
      await logoutSession();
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

  // Recover binding if admin Auth account existed without authBindings doc
  if (!bindingSnap.exists() && username === DEFAULT_ADMIN_USERNAME) {
    try {
      const adminSnap = await getDocFromServer(doc(db, 'users', adminUid));
      if (adminSnap.exists() && adminSnap.data()?.authUid === authUid) {
        await setDoc(doc(db, 'authBindings', authUid), {
          authUid,
          userId: adminUid,
          departmentId: spaceId,
          isActive: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        bindingSnap = await getDocFromServer(doc(db, 'authBindings', authUid));
      }
    } catch {
      // fall through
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

  const spaceKey = await getSpaceAesKey(spaceId);
  const user = await decodeUserProfileDoc(rawUser, spaceKey, binding.userId);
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

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedLog = await encryptJsonPayload(spaceKey, {
      actorName: cleanActorName,
      action: cleanAction,
      detail: cleanDetail,
    });
    await setDoc(doc(db, 'auditLogs', id), {
      id,
      actorId: params.actor.uid,
      actorName: ENCRYPTED_PLACEHOLDER,
      action: ENCRYPTED_PLACEHOLDER,
      targetType: params.targetType.trim().slice(0, 40) || 'system',
      targetId: params.targetId.trim().slice(0, 128) || id,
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
    title: string;
    description?: string;
    submissionNote?: string;
    reviewNote?: string;
  }
): Promise<{
  title: string;
  description: string;
  submissionNote: string;
  reviewNote: string;
  encryptedTask: string;
}> {
  const cleanTitle = fields.title.trim().slice(0, 200) || 'Công việc';
  const cleanDescription = (fields.description || '').trim().slice(0, 5000);
  const cleanSubmissionNote = (fields.submissionNote || '').trim().slice(0, 1000);
  const cleanReviewNote = (fields.reviewNote || '').trim().slice(0, 1000);
  const encryptedTask = await encryptJsonPayload(spaceKey, {
    title: cleanTitle,
    description: cleanDescription,
    submissionNote: cleanSubmissionNote,
    reviewNote: cleanReviewNote,
  });
  return {
    title: ENCRYPTED_PLACEHOLDER,
    description: '',
    submissionNote: '',
    reviewNote: cleanReviewNote ? ENCRYPTED_PLACEHOLDER : '',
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
}): Promise<{ message: string }> {
  const { input, actor, projects, groups = [], allUsers, existingTaskCount } = params;
  const { dateStr: today } = getVietnamNowParts();
  const cleanTitle = input.title.trim().slice(0, 200);
  if (!cleanTitle) {
    throw new Error('Vui lòng nhập tiêu đề công việc.');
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

  const uniqueInputAssignees = Array.from(new Set(input.assigneeIds.filter(Boolean)));
  const targetAssignees = uniqueInputAssignees.length > 0 ? uniqueInputAssignees : [actor.uid];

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

  if (targetAssignees.length > 1) {
    const parentId = makeId('tsk');
    const parentCode = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
    seq += 1;

    const parentReviewerCandidate = (input.reviewerId || '').trim();
    const parentReviewer = isActiveUid(parentReviewerCandidate)
      ? parentReviewerCandidate
      : actor.uid;
    const parentParticipants = buildParticipantIds({
      creatorId: actor.uid,
      assigneeId: targetAssignees[0],
      reviewerId: parentReviewer,
      groupId: cleanGroupId,
      project: selectedProject,
      allUsers,
    });
    const mergedParticipants = Array.from(
      new Set([...parentParticipants, ...targetAssignees])
    ).slice(0, 50);

    try {
      const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
      const batch = writeBatch(db);
      const parentEncrypted = await buildEncryptedTaskFields(spaceKey, {
        title: cleanTitle,
        description: input.description,
      });
      batch.set(doc(db, 'tasks', parentId), {
        id: parentId,
        code: parentCode,
        ...parentEncrypted,
        projectId: cleanProjectId,
        groupId: cleanGroupId,
        creatorId: actor.uid,
        assigneeId: actor.uid,
        reviewerId: parentReviewer,
        parentTaskId: '',
        priority: input.priority,
        startDate: input.startDate.slice(0, 20),
        dueDate: input.dueDate.slice(0, 20),
        estimatedHours: cleanEstimatedHours,
        labels: input.labels.slice(0, 10),
        status: 'DANG_THUC_HIEN' as TaskStatus,
        submissionStatus: 'CHUA_NOP' as SubmissionStatus,
        reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
        isLocked: false,
        assignmentPeriods: [{ userId: actor.uid, fromDate: (input.startDate || today).slice(0, 20) }],
        participantIds: mergedParticipants,
        departmentId: getActiveSpaceId(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      for (const assigneeId of targetAssignees) {
        const assigneeUser = allUsers.find((u) => u.uid === assigneeId);
        const childId = makeId('tsk');
        const childCode = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
        seq += 1;
        const childGroupId = (cleanGroupId || assigneeUser?.groupId || '').trim().slice(0, 128);
        const childParticipants = buildParticipantIds({
          creatorId: actor.uid,
          assigneeId,
          reviewerId: parentReviewer,
          groupId: childGroupId,
          project: selectedProject,
          allUsers,
        });
        const childEncrypted = await buildEncryptedTaskFields(spaceKey, {
          title: `${cleanTitle} (${assigneeUser?.fullName || 'Nhân sự'})`.slice(0, 200),
          description: input.description,
        });

        batch.set(doc(db, 'tasks', childId), {
          id: childId,
          code: childCode,
          ...childEncrypted,
          projectId: cleanProjectId,
          groupId: childGroupId,
          creatorId: actor.uid,
          assigneeId,
          reviewerId: parentReviewer,
          parentTaskId: parentId,
          priority: input.priority,
          startDate: input.startDate.slice(0, 20),
          dueDate: input.dueDate.slice(0, 20),
          estimatedHours: cleanEstimatedHours,
          labels: input.labels.slice(0, 10),
          status: 'MOI' as TaskStatus,
          submissionStatus: 'CHUA_NOP' as SubmissionStatus,
          reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
          isLocked: false,
          assignmentPeriods: [{ userId: assigneeId, fromDate: (input.startDate || today).slice(0, 20) }],
          participantIds: childParticipants,
          departmentId: getActiveSpaceId(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
      await logSystemAudit({
        actor,
        action: 'Giao việc nhiều người',
        targetType: 'task',
        targetId: parentId,
        detail: `Tạo công việc ${parentCode} và tách thành ${targetAssignees.length} việc con độc lập`,
        allUsers,
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'tasks/batch');
    }
    return {
      message: `Đã giao việc và tự tách thành ${targetAssignees.length} việc con độc lập.`,
    };
  }

  const assigneeId = targetAssignees[0];
  const isSelfCreate = assigneeId === actor.uid;
  const reviewerCandidate = (
    input.reviewerId || (isSelfCreate ? actor.managerId || actor.uid : actor.uid)
  ).trim();
  const reviewerId = isActiveUid(reviewerCandidate) ? reviewerCandidate : actor.uid;

  const taskId = makeId('tsk');
  const code = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
  const participantIds = buildParticipantIds({
    creatorId: actor.uid,
    assigneeId,
    reviewerId,
    groupId: cleanGroupId,
    project: selectedProject,
    allUsers,
  });

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedFields = await buildEncryptedTaskFields(spaceKey, {
      title: cleanTitle,
      description: input.description,
    });
    await setDoc(doc(db, 'tasks', taskId), {
      id: taskId,
      code,
      ...encryptedFields,
      projectId: cleanProjectId,
      groupId: cleanGroupId,
      creatorId: actor.uid,
      assigneeId,
      reviewerId,
      parentTaskId: '',
      priority: input.priority,
      startDate: input.startDate.slice(0, 20),
      dueDate: input.dueDate.slice(0, 20),
      estimatedHours: cleanEstimatedHours,
      labels: input.labels.slice(0, 10),
      status: 'MOI' as TaskStatus,
      submissionStatus: 'CHUA_NOP' as SubmissionStatus,
      reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
      isLocked: false,
      assignmentPeriods: [{ userId: assigneeId, fromDate: (input.startDate || today).slice(0, 20) }],
      participantIds,
      departmentId: getActiveSpaceId(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await logTaskAudit({
      taskId,
      actor,
      action: isSelfCreate ? 'Tự tạo công việc' : 'Giao công việc',
      detail: `Khởi tạo công việc ${code}: "${cleanTitle}"`,
      participantIds,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `tasks/${taskId}`);
  }
  return {
    message: isSelfCreate ? 'Đã tự tạo công việc mới.' : 'Đã giao công việc mới.',
  };
}

export interface UpdateExistingTaskInput {
  title: string;
  description: string;
  projectId: string;
  groupId: string;
  assigneeIds: string[];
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
        title: existingTask.title,
        description: existingTask.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: reason.slice(0, 1000),
      });
      batch.update(doc(db, 'tasks', existingTask.id), {
        ...cancelEncrypted,
        status: 'HUY' as TaskStatus,
        cancelledDate: today,
        isLocked: false,
        updatedAt: serverTimestamp(),
      });
      for (const child of childTasks) {
        if (child.status !== 'HUY' && child.status !== 'HOAN_THANH' && !child.isLocked) {
          const childCancelEncrypted = await buildEncryptedTaskFields(spaceKey, {
            title: child.title,
            description: child.description,
            submissionNote: child.submissionNote,
            reviewNote: reason.slice(0, 1000),
          });
          batch.update(doc(db, 'tasks', child.id), {
            ...childCancelEncrypted,
            status: 'HUY' as TaskStatus,
            cancelledDate: today,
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
        ...existingTask.participantIds,
        ...targetAssignees,
      ]);

      // 1. Update kept active mutable child tasks
      for (const child of keptMutableChildren) {
        const u = allUsers.find((usr) => usr.uid === child.assigneeId);
        const childPart = buildParticipantIds({
          creatorId: child.creatorId,
          assigneeId: child.assigneeId,
          reviewerId: effectiveReviewer,
          groupId: input.groupId || child.groupId,
          project: selectedProject,
          allUsers,
          extraIds: child.assignmentPeriods?.map((p) => p.userId),
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const childEncrypted = await buildEncryptedTaskFields(spaceKey, {
          title: buildTaskTitleForUser(input.title, u?.fullName),
          description: input.description,
          submissionNote: child.submissionNote,
          reviewNote: child.reviewNote,
        });
        batch.update(doc(db, 'tasks', child.id), {
          ...childEncrypted,
          projectId: input.projectId,
          groupId: input.groupId || child.groupId,
          reviewerId: effectiveReviewer,
          priority: input.priority,
          dueDate: input.dueDate,
          estimatedHours: Number(input.estimatedHours) || 0,
          labels: input.labels.slice(0, 10),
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
          reviewerId: effectiveReviewer,
          groupId: removedChild.groupId,
          project: selectedProject,
          allUsers,
          extraIds: closedPeriods.map((p) => p.userId),
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const removedEncrypted = await buildEncryptedTaskFields(spaceKey, {
          title: removedChild.title,
          description: removedChild.description,
          submissionNote: removedChild.submissionNote,
          reviewNote: `Đã điều chỉnh / chuyển người phụ trách ngày ${formatDisplayDate(today)}`,
        });
        batch.update(doc(db, 'tasks', removedChild.id), {
          ...removedEncrypted,
          status: 'HUY' as TaskStatus,
          cancelledDate: today,
          assignmentPeriods: closedPeriods,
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
        const childPart = buildParticipantIds({
          creatorId: actor.uid,
          assigneeId: addedUid,
          reviewerId: effectiveReviewer,
          groupId: input.groupId || u?.groupId || '',
          project: selectedProject,
          allUsers,
        });
        childPart.forEach((id) => allInvolvedIds.add(id));
        const addedEncrypted = await buildEncryptedTaskFields(spaceKey, {
          title: buildTaskTitleForUser(input.title, u?.fullName),
          description: input.description,
        });
        batch.set(doc(db, 'tasks', childId), {
          id: childId,
          code: childCode,
          ...addedEncrypted,
          projectId: input.projectId,
          groupId: input.groupId || u?.groupId || '',
          creatorId: actor.uid,
          assigneeId: addedUid,
          reviewerId: effectiveReviewer,
          parentTaskId: existingTask.id,
          priority: input.priority,
          startDate: today,
          dueDate: newDueDate,
          estimatedHours: Number(input.estimatedHours) || 0,
          labels: input.labels.slice(0, 10),
          status: 'MOI' as TaskStatus,
          submissionStatus: 'CHUA_NOP' as SubmissionStatus,
          reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
          isLocked: false,
          assignmentPeriods: [{ userId: addedUid, fromDate: today }],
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
      const parentEncrypted = await buildEncryptedTaskFields(spaceKey, {
        title: input.title,
        description: input.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: parentReviewNote,
      });

      const parentUpdatePayload: Record<string, unknown> = {
        ...parentEncrypted,
        projectId: input.projectId,
        groupId: input.groupId,
        reviewerId: effectiveReviewer,
        priority: input.priority,
        startDate: input.startDate,
        dueDate: input.dueDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        assignmentPeriods: nextParentPeriods,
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
        parentUpdatePayload.cancelledDate = today;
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
      extraIds: [oldAssigneeId, ...nextPeriods.map((p) => p.userId)],
    });

    try {
      const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
      const encryptedFields = await buildEncryptedTaskFields(spaceKey, {
        title: input.title,
        description: input.description,
        submissionNote: existingTask.submissionNote,
        reviewNote: existingTask.reviewNote,
      });
      await updateDoc(doc(db, 'tasks', existingTask.id), {
        ...encryptedFields,
        projectId: input.projectId,
        groupId: input.groupId,
        assigneeId: targetAssigneeId,
        reviewerId: effectiveReviewer,
        priority: input.priority,
        startDate: input.startDate,
        dueDate: input.dueDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        status:
          isReassigned && existingTask.status === 'CHO_XAC_NHAN'
            ? ('DANG_THUC_HIEN' as TaskStatus)
            : existingTask.status,
        submissionStatus:
          isReassigned && existingTask.status === 'CHO_XAC_NHAN'
            ? ('CHUA_NOP' as SubmissionStatus)
            : existingTask.submissionStatus,
        assignmentPeriods: nextPeriods,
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

  // Sub-case B2: Multiple assignees selected from a single task
  // - If oldAssigneeId is kept: oldAssigneeId continues uninterrupted on existingTask,
  //   and additional assignees receive new linked child tasks starting today.
  // - If oldAssigneeId is NOT kept: existingTask transfers from oldAssigneeId -> targetAssignees[0]
  //   on today, and targetAssignees.slice(1) receive new linked child tasks starting today.
  const primaryNextAssignee = keepsOld ? oldAssigneeId : targetAssignees[0];
  const addedAssignees = keepsOld
    ? targetAssignees.filter((uid) => uid !== oldAssigneeId)
    : targetAssignees.slice(1);
  const linkParentId = existingTask.parentTaskId || existingTask.id;

  const nextPeriods = keepsOld
    ? getInitialTaskPeriods(existingTask, input.startDate || today).slice(-30)
    : buildTransferredPeriods(existingTask, primaryNextAssignee, today);

  const primaryParticipants = buildParticipantIds({
    creatorId: existingTask.creatorId,
    assigneeId: primaryNextAssignee,
    reviewerId: effectiveReviewer,
    groupId: input.groupId,
    project: selectedProject,
    allUsers,
    extraIds: [oldAssigneeId, ...targetAssignees, ...nextPeriods.map((p) => p.userId)],
  });

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const batch = writeBatch(db);
    const primaryEncrypted = await buildEncryptedTaskFields(spaceKey, {
      title: input.title,
      description: input.description,
      submissionNote: existingTask.submissionNote,
      reviewNote: existingTask.reviewNote,
    });
    batch.update(doc(db, 'tasks', existingTask.id), {
      ...primaryEncrypted,
      projectId: input.projectId,
      groupId: input.groupId,
      assigneeId: primaryNextAssignee,
      reviewerId: effectiveReviewer,
      priority: input.priority,
      startDate: input.startDate,
      dueDate: input.dueDate,
      estimatedHours: Number(input.estimatedHours) || 0,
      labels: input.labels.slice(0, 10),
      status:
        !keepsOld && existingTask.status === 'CHO_XAC_NHAN'
          ? ('DANG_THUC_HIEN' as TaskStatus)
          : existingTask.status,
      submissionStatus:
        !keepsOld && existingTask.status === 'CHO_XAC_NHAN'
          ? ('CHUA_NOP' as SubmissionStatus)
          : existingTask.submissionStatus,
      assignmentPeriods: nextPeriods,
      participantIds: primaryParticipants,
      updatedAt: serverTimestamp(),
    });

    for (const addedUid of addedAssignees) {
      const addedUser = allUsers.find((u) => u.uid === addedUid);
      const childId = makeId('tsk');
      const childCode = `${prefix}-${String(seq).padStart(2, '0')}`.slice(0, 32);
      seq += 1;
      const childPart = buildParticipantIds({
        creatorId: actor.uid,
        assigneeId: addedUid,
        reviewerId: effectiveReviewer,
        groupId: input.groupId || addedUser?.groupId || '',
        project: selectedProject,
        allUsers,
      });
      const childEncrypted = await buildEncryptedTaskFields(spaceKey, {
        title: buildTaskTitleForUser(input.title, addedUser?.fullName),
        description: input.description,
      });
      batch.set(doc(db, 'tasks', childId), {
        id: childId,
        code: childCode,
        ...childEncrypted,
        projectId: input.projectId,
        groupId: input.groupId || addedUser?.groupId || '',
        creatorId: actor.uid,
        assigneeId: addedUid,
        reviewerId: effectiveReviewer,
        parentTaskId: linkParentId,
        priority: input.priority,
        startDate: today,
        dueDate: newDueDate,
        estimatedHours: Number(input.estimatedHours) || 0,
        labels: input.labels.slice(0, 10),
        status: 'MOI' as TaskStatus,
        submissionStatus: 'CHUA_NOP' as SubmissionStatus,
        reviewResult: 'CHO_XAC_NHAN' as ReviewResult,
        isLocked: false,
        assignmentPeriods: [{ userId: addedUid, fromDate: today }],
        participantIds: childPart,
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
        ? `${oldName} tiếp tục thực hiện; giao thêm cho ${addedNames} tính từ ${formatDisplayDate(today)}`
        : `${oldName} thống kê đến ${formatDisplayDate(today)}; chuyển sang giao cho ${addedNames} từ ${formatDisplayDate(today)}`,
      participantIds: primaryParticipants,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `tasks/${existingTask.id}`);
  }

  return {
    message: keepsOld
      ? `Đã giao thêm ${addedAssignees.length} người thực hiện tính từ ${formatDisplayDate(today)}.`
      : `Đã chuyển giao công việc cho ${targetAssignees.length} người mới (${oldName} vẫn được thống kê đến ${formatDisplayDate(today)}).`,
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

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    if (isRequestingCancel) {
      const reason = (cancelNote || submissionNote || '').trim();
      if (reason.length < 3) {
        throw new Error('Vui lòng nhập lý do đề nghị hủy bỏ (tối thiểu 3 ký tự).');
      }
      const enc = await buildEncryptedTaskFields(spaceKey, {
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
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
      title: task.title,
      description: task.description,
      submissionNote: nextSubmissionNote,
      reviewNote: task.reviewNote,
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
  if (decision === 'APPROVE') {
    if (task.reviewerId !== actor.uid) {
      throw new Error('Chỉ "Người xác nhận" của công việc mới có thể xác nhận hoàn thành.');
    }
    if (task.isLocked) {
      throw new Error('Công việc này đã được xác nhận hoàn thành và khóa.');
    }
    if (task.status !== 'CHO_XAC_NHAN' || task.submissionStatus !== 'DA_NOP') {
      throw new Error(
        'Công việc phải đi theo các bước: cần nộp kết quả ("Đã nộp - Chờ xác nhận") trước khi xác nhận hoàn thành.'
      );
    }
  }
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    if (decision === 'APPROVE') {
      const nextNote = (note || 'Đã nghiệm thu hoàn thành').slice(0, 1000);
      const enc = await buildEncryptedTaskFields(spaceKey, {
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: nextNote,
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
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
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
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: reason.slice(0, 1000),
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
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: `Từ chối hủy: ${reason}`.slice(0, 1000),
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
        title: task.title,
        description: task.description,
        submissionNote: task.submissionNote,
        reviewNote: cancelNote,
      });
      await updateDoc(doc(db, 'tasks', task.id), {
        ...enc,
        status: 'HUY',
        cancelledDate: cancelDate,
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
  const invalidReviewer = tasks.some((t) => t.reviewerId !== actor.uid);
  if (invalidReviewer) {
    throw new Error('Chỉ "Người xác nhận" của công việc mới có thể xác nhận hoàn thành.');
  }
  const notSubmitted = tasks.some(
    (t) => t.isLocked || t.status !== 'CHO_XAC_NHAN' || t.submissionStatus !== 'DA_NOP'
  );
  if (notSubmitted) {
    throw new Error(
      'Chỉ có thể xác nhận hoàn thành các công việc đã ở bước "Đã nộp - Chờ xác nhận".'
    );
  }
  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const batch = writeBatch(db);
    for (const t of tasks) {
      const enc = await buildEncryptedTaskFields(spaceKey, {
        title: t.title,
        description: t.description,
        submissionNote: t.submissionNote,
        reviewNote: 'Duyệt hoàn thành hàng loạt',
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
  if (task.isLocked) {
    throw new Error('Công việc đã khóa, không thể xóa đầu việc con.');
  }
  try {
    await deleteDoc(doc(db, 'tasks', task.id, 'subtasks', subtaskId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `tasks/${task.id}/subtasks/${subtaskId}`);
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

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedProject = await encryptJsonPayload(spaceKey, {
      name: cleanName,
      description: cleanDesc,
    });
    const batch = writeBatch(db);
    if (existing) {
      batch.update(doc(db, 'projects', id), {
        code: cleanCode,
        name: ENCRYPTED_PLACEHOLDER,
        description: '',
        encryptedProject,
        startDate: input.startDate,
        expectedEndDate: input.expectedEndDate,
        status: input.status,
        pmId: resolvedPmId,
        memberIds,
        labels: input.labels.slice(0, 15),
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
        code: cleanCode,
        name: ENCRYPTED_PLACEHOLDER,
        description: '',
        encryptedProject,
        startDate: input.startDate,
        expectedEndDate: input.expectedEndDate,
        status: input.status,
        pmId: resolvedPmId,
        memberIds,
        labels: input.labels.slice(0, 15),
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

  try {
    const spaceKey = await getOrInitSpaceAesKey(getActiveSpaceId());
    const encryptedWorkLog = await encryptJsonPayload(spaceKey, { note: cleanNote });
    if (existingId) {
      await updateDoc(doc(db, 'workLogs', existingId), {
        taskId: task.id,
        projectId: task.projectId || '',
        hours: cleanHours,
        progressPercent: cleanProgress,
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
        workDate,
        workDateNum: dateStrToNum(workDate),
        hours: cleanHours,
        progressPercent: cleanProgress,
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
    const encryptedUnlock = await encryptJsonPayload(spaceKey, { reason: cleanReason });
    await setDoc(doc(db, 'workLogUnlocks', id), {
      id,
      userId: targetUser.uid,
      workDate,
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
  let provisionedAuthUser: Awaited<ReturnType<typeof createUserWithEmailAndPassword>>['user'] | null =
    null;
  let createdFreshAuthUser = false;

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
      await setDoc(doc(db, 'users', uid), {
        uid,
        authUid: resolvedAuthUid,
        encryptedAccount,
        mustChangePassword: provisionedAuthUser
          ? true
          : Boolean(existingRaw?.mustChangePassword),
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
      action: existing ? 'Cập nhật nhân sự' : 'Tạo nhân sự mới',
      targetType: 'user',
      targetId: uid,
      detail: `${existing ? 'Cập nhật' : 'Tạo mới'} ${input.fullName} (${input.employeeCode}, @${username || 'chưa gắn TK'}) - Vai trò: ${sanitizedRoles.join(', ')}`,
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
      name: cleanName,
      description: cleanDescription,
    });
    await setDoc(doc(db, 'groups', id), {
      id,
      code: cleanCode,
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
      name: cleanName,
      description: cleanDescription,
    });
    await updateDoc(doc(db, 'groups', group.id), {
      code: cleanCode,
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
  const spaceId = getActiveSpaceId();
  const cfgId = getSystemConfigDocId();
  const calendar = sanitizeWorkCalendarPayload({
    workingWeekdays: config.workingWeekdays,
    holidays: config.holidays,
    extraWorkingDates: config.extraWorkingDates,
  });
  try {
    await setDoc(doc(db, 'systemConfigs', cfgId), {
      lockHour: Number(config.lockHour),
      lockMinute: Number(config.lockMinute),
      reminderHour: Number(config.reminderHour),
      reminderMinute: Number(config.reminderMinute),
      timezone: 'Asia/Ho_Chi_Minh',
      defaultLabels: config.defaultLabels.slice(0, 30),
      workingWeekdays: calendar.workingWeekdays,
      holidays: calendar.holidays,
      extraWorkingDates: calendar.extraWorkingDates,
      departmentId: spaceId,
      updatedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });
    await logSystemAudit({
      actor,
      action: 'Cập nhật cấu hình hệ thống',
      targetType: 'systemConfig',
      targetId: cfgId,
      detail: `Giờ khóa ngày: ${config.lockHour}:${String(config.lockMinute).padStart(2, '0')} UTC+7`,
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
    const cfgRef = doc(db, 'systemConfigs', cfgId);
    const snap = await getDocFromServer(cfgRef);
    if (snap.exists()) {
      await updateDoc(cfgRef, {
        workingWeekdays: calendar.workingWeekdays,
        holidays: calendar.holidays,
        extraWorkingDates: calendar.extraWorkingDates,
        updatedBy: actor.uid,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(cfgRef, {
        lockHour: 23,
        lockMinute: 59,
        reminderHour: 17,
        reminderMinute: 30,
        timezone: 'Asia/Ho_Chi_Minh',
        defaultLabels: [
          'Hành chính',
          'Báo cáo định kỳ',
          'Văn bản trình ký',
          'Kiểm tra nội bộ',
          'Khẩn',
        ],
        workingWeekdays: calendar.workingWeekdays,
        holidays: calendar.holidays,
        extraWorkingDates: calendar.extraWorkingDates,
        departmentId: spaceId,
        updatedBy: actor.uid,
        updatedAt: serverTimestamp(),
      });
    }

    const weekdayText =
      calendar.workingWeekdays.length > 0
        ? calendar.workingWeekdays.map((d) => getWeekdayLabelVi(d, true)).join(', ')
        : 'Không có ngày cố định';

    await logSystemAudit({
      actor,
      action: 'Cập nhật lịch ngày làm việc & ngày nghỉ',
      targetType: 'systemConfig',
      targetId: cfgId,
      detail: `Ngày làm việc trong tuần: ${weekdayText} · ${calendar.holidays.length} ngày nghỉ riêng · ${calendar.extraWorkingDates.length} ngày làm bù`,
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

    const bindingAndPrivateOps: Array<(b: WriteBatch) => void> = [];
    const userDeleteOps: Array<(b: WriteBatch) => void> = [];
    for (const uDoc of usersSnap.docs) {
      if (uDoc.id === keptAdminUid) {
        continue;
      }
      const uData = uDoc.data() as Record<string, unknown>;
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
    const spaceKey = await getOrInitSpaceAesKey(spaceId);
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
  workLogs: number;
  unlocks: number;
}> {
  const spaceId = getActiveSpaceId();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);
  const counts = {
    groups: 0,
    projects: 0,
    tasks: 0,
    subtasks: 0,
    workLogs: 0,
    unlocks: 0,
  };

  try {
    const [grpSnap, prjSnap, tskSnap, wlSnap, ulSnap] = await Promise.all([
      getDocs(query(collection(db, 'groups'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'projects'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'tasks'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogs'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogUnlocks'), where('departmentId', '==', spaceId))),
    ]);

    const ops: Array<(b: WriteBatch) => void> = [];
    const subOps: Array<(b: WriteBatch) => void> = [];

    for (const d of grpSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (typeof raw.encryptedGroup === 'string' && raw.name === ENCRYPTED_PLACEHOLDER) continue;
      const dec = await decodeWorkGroupDoc(raw, spaceKey);
      const encryptedGroup = await encryptJsonPayload(spaceKey, {
        name: dec.name.trim().slice(0, 120) || dec.code,
        description: (dec.description || '').trim().slice(0, 500),
      });
      ops.push((b) =>
        b.update(d.ref, {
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
      if (typeof raw.encryptedProject === 'string' && raw.name === ENCRYPTED_PLACEHOLDER) continue;
      const dec = await decodeProjectDoc(raw, spaceKey);
      const encryptedProject = await encryptJsonPayload(spaceKey, {
        name: dec.name.trim().slice(0, 160) || dec.code,
        description: (dec.description || '').trim().slice(0, 2000),
      });
      ops.push((b) =>
        b.update(d.ref, {
          name: ENCRYPTED_PLACEHOLDER,
          description: '',
          encryptedProject,
          updatedAt: serverTimestamp(),
        })
      );
      counts.projects += 1;
    }

    for (const d of tskSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (typeof raw.encryptedTask !== 'string' || raw.title !== ENCRYPTED_PLACEHOLDER) {
        const dec = await decodeTaskDoc(raw, spaceKey);
        const enc = await buildEncryptedTaskFields(spaceKey, {
          title: dec.title,
          description: dec.description,
          submissionNote: dec.submissionNote,
          reviewNote: dec.reviewNote,
        });
        ops.push((b) =>
          b.update(d.ref, {
            ...enc,
            updatedAt: serverTimestamp(),
          })
        );
        counts.tasks += 1;
      }

      const subSnap = await getDocs(collection(db, 'tasks', d.id, 'subtasks'));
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
    }

    for (const d of wlSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (typeof raw.encryptedWorkLog === 'string' && raw.note === ENCRYPTED_PLACEHOLDER) continue;
      const dec = await decodeWorkLogDoc(raw, spaceKey);
      const encryptedWorkLog = await encryptJsonPayload(spaceKey, {
        note: dec.note.trim().slice(0, 1000) || 'Nhật ký làm việc',
      });
      ops.push((b) =>
        b.update(d.ref, {
          note: ENCRYPTED_PLACEHOLDER,
          encryptedWorkLog,
          updatedAt: serverTimestamp(),
        })
      );
      counts.workLogs += 1;
    }

    for (const d of ulSnap.docs) {
      const raw = d.data() as Record<string, unknown>;
      if (typeof raw.encryptedUnlock === 'string' && raw.reason === ENCRYPTED_PLACEHOLDER) continue;
      const dec = await decodeWorkLogUnlockDoc(raw, spaceKey);
      const encryptedUnlock = await encryptJsonPayload(spaceKey, {
        reason: dec.reason.trim().slice(0, 500) || 'Mở khóa log work',
      });
      ops.push((b) =>
        b.update(d.ref, {
          reason: ENCRYPTED_PLACEHOLDER,
          encryptedUnlock,
        })
      );
      counts.unlocks += 1;
    }

    if (ops.length > 0) await runBatchOps(ops);
    if (subOps.length > 0) await runBatchOps(subOps, 8);

    const total =
      counts.groups +
      counts.projects +
      counts.tasks +
      counts.subtasks +
      counts.workLogs +
      counts.unlocks;

    if (total > 0) {
      await logSystemAudit({
        actor,
        action: 'Mã hóa dữ liệu AES-256-GCM',
        targetType: 'system',
        targetId: spaceId,
        detail: `Đã mã hóa bổ sung ${total} bản ghi (${counts.tasks} công việc, ${counts.subtasks} đầu việc con, ${counts.projects} dự án, ${counts.groups} nhóm, ${counts.workLogs} log work, ${counts.unlocks} mở khóa)`,
        allUsers,
      });
    }

    return counts;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${spaceId}/encryptAll`);
  }
}



