import React, { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileCode2,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  Plus,
  Shield,
  ShieldCheck,
  Settings,
  Trash2,
  Unlock,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  Project,
  ROLE_LABELS,
  RoleCode,
  SystemAuditLog,
  SystemConfig,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import {
  exportDatabaseToExcel,
  importDatabaseFromExcel,
  ImportSummary,
} from '../lib/excelBackup';
import {
  BlankHoursMode,
  HtmlImportOptions,
  HtmlImportResult,
  importWorkScheduleFromHtml,
  matchHtmlEmployeesToUsers,
  MAX_HTML_IMPORT_BYTES,
  normalizeVietnameseName,
  ParsedHtmlSchedule,
  parseWorkScheduleHtml,
  SAMPLE_HTML_TEMPLATE_URL,
} from '../lib/htmlWorkImport';
import {
  auth,
  DAMA2_SUPER_ADMIN_EMAIL,
  isInternalAuthEmail,
  maskEmail,
} from '../lib/firebase';
import {
  activateLegacyUserAuthByAdmin,
  createGroupByAdmin,
  deduplicateDuplicateUsersBySuperAdmin,
  deleteGroupByAdmin,
  deleteUserAccountByAdmin,
  encryptAllExistingDataByAdmin,
  fetchUserEmailForAdmin,
  GoogleDbAdminUser,
  saveGroupByAdmin,
  saveSystemConfigByAdmin,
  saveUserByAdmin,
  signInGoogleForDbAdmin,
  signOutGoogleForDbAdmin,
  toggleUserLockByAdmin,
  wipeAllDepartmentData,
} from '../lib/firestoreService';
import {
  canConfigureWorkCalendar,
  canManageGroups,
  canManageUsers,
  isAdminUser,
} from '../lib/rbac';
import { formatDisplayDate, formatTimestamp, getNormalizedWorkingWeekdays } from '../lib/time';
import { WorkCalendarConfigPanel } from './WorkCalendarConfigPanel';

interface AdminViewProps {
  currentUser: UserProfile;
  users: UserProfile[];
  groups: WorkGroup[];
  projects?: Project[];
  config: SystemConfig | null;
  auditLogs: SystemAuditLog[];
  onNotify: (msg: string) => void;
  onCurrentUserUpdated?: (updated: UserProfile) => void;
  onSetSyncSuspended?: (suspended: boolean) => void;
  onRequireRelogin?: (notice: string) => void;
}

export function AdminView({
  currentUser,
  users,
  groups,
  projects = [],
  config,
  auditLogs,
  onNotify,
  onCurrentUserUpdated,
  onSetSyncSuspended,
  onRequireRelogin,
}: AdminViewProps) {
  const [tab, setTab] = useState<'USERS' | 'GROUPS' | 'CONFIG' | 'DATA' | 'AUDIT'>('USERS');
  const isAdmin = canManageUsers(currentUser);
  const canEditGroups = canManageGroups(currentUser);

  // User modal
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserProfile | null>(null);
  const [uUsername, setUUsername] = useState('');
  const [uInitialPassword, setUInitialPassword] = useState('');
  const [uResetPassword, setUResetPassword] = useState('');
  const [uResetPasswordConfirm, setUResetPasswordConfirm] = useState('');
  const [uResetMustChange, setUResetMustChange] = useState(true);
  const [uShowResetPassword, setUShowResetPassword] = useState(false);
  const [uEmail, setUEmail] = useState('');
  const [uName, setUName] = useState('');
  const [uCode, setUCode] = useState('');
  const [uTitle, setUTitle] = useState('');
  const [uRoles, setURoles] = useState<RoleCode[]>(['CHUYEN_VIEN']);
  const [uGroupId, setUGroupId] = useState(groups[0]?.id || '');
  const [uManagerId, setUManagerId] = useState(currentUser.uid);
  const [uActive, setUActive] = useState(true);
  const [userModalError, setUserModalError] = useState('');
  const [savingUser, setSavingUser] = useState(false);

  // Activate Firebase Auth modal (for legacy users without authUid)
  const [activateTargetUser, setActivateTargetUser] = useState<UserProfile | null>(null);
  const [activateUsername, setActivateUsername] = useState('');
  const [activatePassword, setActivatePassword] = useState('');
  const [activateConfirm, setActivateConfirm] = useState('');
  const [activateMustChange, setActivateMustChange] = useState(true);
  const [activateError, setActivateError] = useState('');
  const [activating, setActivating] = useState(false);

  // Group create / edit / delete modal
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<WorkGroup | null>(null);
  const [gCode, setGCode] = useState('');
  const [gName, setGName] = useState('');
  const [gDesc, setGDesc] = useState('');
  const [gLeader, setGLeader] = useState('');
  const [gMemberUids, setGMemberUids] = useState<string[]>([]);
  const [groupModalError, setGroupModalError] = useState('');
  const [savingGroup, setSavingGroup] = useState(false);

  const [deleteGroupTarget, setDeleteGroupTarget] = useState<WorkGroup | null>(null);
  const [deletingGroup, setDeletingGroup] = useState(false);
  const [deleteGroupError, setDeleteGroupError] = useState('');

  const [deleteUserTarget, setDeleteUserTarget] = useState<UserProfile | null>(null);
  const [deletingUser, setDeletingUser] = useState(false);
  const [deleteUserError, setDeleteUserError] = useState('');

  // Config state
  const [lockHour, setLockHour] = useState(String(config?.lockHour ?? 23));
  const [lockMinute, setLockMinute] = useState(String(config?.lockMinute ?? 59));
  const [reminderHour, setReminderHour] = useState(String(config?.reminderHour ?? 17));
  const [reminderMinute, setReminderMinute] = useState(String(config?.reminderMinute ?? 30));

  useEffect(() => {
    setLockHour(String(config?.lockHour ?? 23));
    setLockMinute(String(config?.lockMinute ?? 59));
    setReminderHour(String(config?.reminderHour ?? 17));
    setReminderMinute(String(config?.reminderMinute ?? 30));
  }, [config]);

  // Backup / Import / Wipe state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const htmlFileInputRef = useRef<HTMLInputElement | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [encryptingData, setEncryptingData] = useState(false);
  const [importResult, setImportResult] = useState<ImportSummary | null>(null);
  const [htmlParsed, setHtmlParsed] = useState<ParsedHtmlSchedule | null>(null);
  const [htmlImportOptions, setHtmlImportOptions] = useState<HtmlImportOptions>({
    groupByTitle: true,
    blankHoursMode: 'NONE',
    defaultTaskStatus: 'HOAN_THANH',
    defaultGroupId: '',
    defaultProjectId: '',
    employeeResolutions: {},
  });
  const [importingHtml, setImportingHtml] = useState(false);
  const [htmlImportError, setHtmlImportError] = useState('');
  const [htmlImportResult, setHtmlImportResult] = useState<HtmlImportResult | null>(null);
  const [dataError, setDataError] = useState('');
  const [wipeModalOpen, setWipeModalOpen] = useState(false);
  const [wipeConfirmText, setWipeConfirmText] = useState('');
  const [wiping, setWiping] = useState(false);

  // Google (Gmail) Database Admin access state (ignores internal @dama2.app auth accounts)
  const [dbAuthUser, setDbAuthUser] = useState<GoogleDbAdminUser | null>(() => {
    const u = auth.currentUser;
    if (!u || !u.email || isInternalAuthEmail(u.email)) return null;
    return {
      uid: u.uid,
      email: u.email.trim().toLowerCase(),
      displayName: u.displayName || u.email,
    };
  });
  const [dbAuthLoading, setDbAuthLoading] = useState(false);
  const [dbAuthError, setDbAuthError] = useState('');

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      if (u && u.email && !isInternalAuthEmail(u.email)) {
        setDbAuthUser({
          uid: u.uid,
          email: u.email.trim().toLowerCase(),
          displayName: u.displayName || u.email,
        });
      } else {
        setDbAuthUser(null);
      }
    });
    return () => unsub();
  }, []);

  const isDbAdminUnlocked =
    Boolean(dbAuthUser) && dbAuthUser?.email === DAMA2_SUPER_ADMIN_EMAIL;
  const isRootSystemAdmin = isAdminUser(currentUser) && isDbAdminUnlocked;

  useEffect(() => {
    if (!isRootSystemAdmin && (tab === 'DATA' || tab === 'AUDIT')) {
      setTab('USERS');
    }
  }, [isRootSystemAdmin, tab]);

  const [dedupingUsername, setDedupingUsername] = useState<string | null>(null);
  const [dedupeError, setDedupeError] = useState('');

  const duplicateUsernameGroups = useMemo(() => {
    const grouped = new Map<string, UserProfile[]>();
    for (const u of users) {
      const uname = (u.username || '').trim().toLowerCase();
      if (!uname) continue;
      const list = grouped.get(uname) || [];
      list.push(u);
      grouped.set(uname, list);
    }
    return Array.from(grouped.entries())
      .filter(([, list]) => list.length > 1)
      .map(([username, list]) => ({ username, list }));
  }, [users]);

  const duplicatedUidSet = useMemo(() => {
    const set = new Set<string>();
    for (const grp of duplicateUsernameGroups) {
      for (const u of grp.list) set.add(u.uid);
    }
    return set;
  }, [duplicateUsernameGroups]);

  async function handleDeduplicateUsername(username: string, list: UserProfile[]) {
    setDedupeError('');
    setDedupingUsername(username);
    try {
      const res = await deduplicateDuplicateUsersBySuperAdmin({
        username,
        duplicateUsers: list,
        actor: currentUser,
        allUsers: users,
      });
      if (list.some((u) => u.uid === currentUser.uid)) {
        onCurrentUserUpdated?.(res.survivor);
      }
      onNotify(`Đã gộp và xóa ${res.removedCount} bản ghi trùng của tài khoản @${username}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gộp tài khoản trùng.';
      setDedupeError(msg);
      onNotify(msg);
    } finally {
      setDedupingUsername(null);
    }
  }

  function openCreateUser() {
    setEditingUser(null);
    setUUsername('');
    setUInitialPassword('');
    setUResetPassword('');
    setUResetPasswordConfirm('');
    setUResetMustChange(true);
    setUShowResetPassword(false);
    setUEmail('');
    setUName('');
    setUCode(`NV-${String(users.length + 1).padStart(2, '0')}`);
    setUTitle('Chuyên viên');
    setURoles(['CHUYEN_VIEN']);
    setUGroupId(groups[0]?.id || '');
    setUManagerId('');
    setUActive(true);
    setUserModalError('');
    setUserModalOpen(true);
  }

  async function openEditUser(u: UserProfile) {
    setEditingUser(u);
    const email = await fetchUserEmailForAdmin(u.uid);
    setUUsername(u.username || '');
    setUInitialPassword('');
    setUResetPassword('');
    setUResetPasswordConfirm('');
    setUResetMustChange(u.uid !== currentUser.uid);
    setUShowResetPassword(false);
    setUEmail(email);
    setUName(u.fullName);
    setUCode(u.employeeCode);
    setUTitle(u.title || '');
    setURoles(u.roles);
    setUGroupId(u.groupId || '');
    setUManagerId(u.managerId || '');
    setUActive(u.isActive);
    setUserModalError('');
    setUserModalOpen(true);
  }

  function openActivateModal(u: UserProfile) {
    setActivateTargetUser(u);
    setActivateUsername(u.username || u.employeeCode.toLowerCase().replace(/[^a-z0-9]/g, ''));
    setActivatePassword('');
    setActivateConfirm('');
    setActivateMustChange(true);
    setActivateError('');
  }

  function openCreateGroup() {
    let nextNum = groups.length + 1;
    const existingCodes = new Set(groups.map((g) => g.code.trim().toUpperCase()));
    while (existingCodes.has(`NHOM-${nextNum}`)) {
      nextNum += 1;
    }
    setEditingGroup(null);
    setGCode(`NHOM-${nextNum}`);
    setGName('');
    setGDesc('');
    setGLeader('');
    setGMemberUids([]);
    setGroupModalError('');
    setGroupModalOpen(true);
  }

  function openEditGroup(g: WorkGroup) {
    const activeMembers = users
      .filter((u) => u.isActive && u.groupId === g.id)
      .map((u) => u.uid);
    const leaderIsActive = g.leaderId && users.some((u) => u.uid === g.leaderId && u.isActive);
    const initialMembers = Array.from(
      new Set([...activeMembers, ...(leaderIsActive ? [g.leaderId] : [])])
    );
    setEditingGroup(g);
    setGCode(g.code);
    setGName(g.name);
    setGDesc(g.description || '');
    setGLeader(g.leaderId || '');
    setGMemberUids(initialMembers);
    setGroupModalError('');
    setGroupModalOpen(true);
  }

  function toggleGroupMember(uid: string) {
    setGMemberUids((prev) => {
      if (prev.includes(uid)) {
        if (gLeader === uid) {
          setGLeader('');
        }
        return prev.filter((id) => id !== uid);
      }
      return [...prev, uid];
    });
  }

  function toggleRole(r: RoleCode) {
    setURoles((prev) =>
      prev.includes(r) ? (prev.length > 1 ? prev.filter((x) => x !== r) : prev) : [...prev, r]
    );
  }

  async function handleSaveUser(e: React.FormEvent) {
    e.preventDefault();
    setUserModalError('');
    if (!uName.trim() || !uCode.trim()) {
      setUserModalError('Vui lòng nhập đầy đủ mã nhân viên và họ tên.');
      return;
    }
    const isResettingPassword = Boolean(editingUser?.authUid && (uResetPassword || uResetPasswordConfirm));
    if (isResettingPassword) {
      if (!uResetPassword) {
        setUserModalError('Vui lòng nhập mật khẩu mới để đặt lại.');
        return;
      }
      if (uResetPassword !== uResetPasswordConfirm) {
        setUserModalError('Mật khẩu đặt lại xác nhận không khớp.');
        return;
      }
    }
    setSavingUser(true);
    try {
      await saveUserByAdmin({
        existing: editingUser || undefined,
        input: {
          username: uUsername,
          initialPassword: uInitialPassword,
          resetPassword: editingUser?.authUid && uResetPassword ? uResetPassword : undefined,
          requirePasswordChangeOnReset:
            editingUser?.authUid && uResetPassword ? uResetMustChange : undefined,
          email: uEmail,
          fullName: uName,
          employeeCode: uCode,
          title: uTitle,
          roles: uRoles,
          groupId: uGroupId,
          managerId: uManagerId,
          isActive: uActive,
        },
        actor: currentUser,
        allUsers: users,
      });
      setUserModalOpen(false);
      onNotify(
        editingUser
          ? uResetPassword
            ? 'Đã cập nhật hồ sơ nhân sự và đặt lại mật khẩu mới.'
            : 'Đã cập nhật & mã hóa hồ sơ nhân sự.'
          : 'Đã tạo tài khoản Firebase Auth mới (người dùng sẽ phải đổi mật khẩu ở lần đăng nhập đầu).'
      );
    } catch (err) {
      setUserModalError(err instanceof Error ? err.message : 'Không thể lưu tài khoản nhân sự.');
    } finally {
      setSavingUser(false);
    }
  }

  async function handleActivateLegacyAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!activateTargetUser) return;
    setActivateError('');
    if (activatePassword !== activateConfirm) {
      setActivateError('Mật khẩu xác nhận không khớp.');
      return;
    }
    setActivating(true);
    try {
      await activateLegacyUserAuthByAdmin({
        targetUser: activateTargetUser,
        usernameInput: activateUsername,
        initialPassword: activatePassword,
        requireChangeOnNextLogin: activateMustChange,
        actor: currentUser,
        allUsers: users,
      });
      setActivateTargetUser(null);
      onNotify(`Đã kích hoạt Firebase Auth & mã hóa tài khoản cho ${activateTargetUser.fullName}.`);
    } catch (err) {
      setActivateError(err instanceof Error ? err.message : 'Không thể kích hoạt tài khoản.');
    } finally {
      setActivating(false);
    }
  }

  async function handleToggleLockUser(u: UserProfile) {
    if (!isAdmin || u.uid === currentUser.uid) return;
    try {
      await toggleUserLockByAdmin({
        targetUser: u,
        nextActive: !u.isActive,
        actor: currentUser,
        allUsers: users,
      });
      onNotify(u.isActive ? `Đã khóa tài khoản ${u.fullName}.` : `Đã mở khóa ${u.fullName}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Không thể thay đổi trạng thái khóa tài khoản.');
    }
  }

  async function handleDeleteUser() {
    if (!deleteUserTarget || deletingUser) return;
    setDeletingUser(true);
    setDeleteUserError('');
    try {
      const removedName = deleteUserTarget.fullName;
      await deleteUserAccountByAdmin({
        targetUser: deleteUserTarget,
        actor: currentUser,
        allUsers: users,
      });
      setDeleteUserTarget(null);
      onNotify(`Đã xóa tài khoản ${removedName}.`);
    } catch (err) {
      setDeleteUserError(err instanceof Error ? err.message : 'Không thể xóa tài khoản.');
    } finally {
      setDeletingUser(false);
    }
  }

  async function handleSaveGroup(e: React.FormEvent) {
    e.preventDefault();
    setGroupModalError('');
    const cleanCode = gCode.trim().toUpperCase();
    const cleanName = gName.trim();
    if (!cleanCode || !cleanName) {
      setGroupModalError('Vui lòng nhập đầy đủ mã nhóm và tên nhóm.');
      return;
    }
    const duplicateCode = groups.some(
      (g) => g.code.trim().toUpperCase() === cleanCode && g.id !== editingGroup?.id
    );
    if (duplicateCode) {
      setGroupModalError(`Mã nhóm "${cleanCode}" đã tồn tại. Vui lòng chọn mã khác.`);
      return;
    }

    setSavingGroup(true);
    try {
      if (editingGroup) {
        await saveGroupByAdmin({
          group: editingGroup,
          code: cleanCode,
          name: cleanName,
          description: gDesc,
          leaderId: gLeader,
          memberUids: gMemberUids,
          allUsers: users,
          actor: currentUser,
        });
        onNotify(`Đã cập nhật nhóm việc ${cleanCode}.`);
      } else {
        await createGroupByAdmin({
          code: cleanCode,
          name: cleanName,
          description: gDesc,
          leaderId: gLeader,
          memberUids: gMemberUids,
          allUsers: users,
          actor: currentUser,
        });
        onNotify(`Đã tạo nhóm việc ${cleanCode}.`);
      }
      setGroupModalOpen(false);
      setEditingGroup(null);
    } catch (err) {
      setGroupModalError(err instanceof Error ? err.message : 'Không thể lưu nhóm việc.');
    } finally {
      setSavingGroup(false);
    }
  }

  async function handleDeleteGroup() {
    if (!deleteGroupTarget) return;
    setDeletingGroup(true);
    setDeleteGroupError('');
    try {
      const targetCode = deleteGroupTarget.code;
      await deleteGroupByAdmin({
        group: deleteGroupTarget,
        allUsers: users,
        actor: currentUser,
      });
      setDeleteGroupTarget(null);
      onNotify(`Đã xóa nhóm việc ${targetCode}.`);
    } catch (err) {
      setDeleteGroupError(err instanceof Error ? err.message : 'Không thể xóa nhóm việc.');
    } finally {
      setDeletingGroup(false);
    }
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    const parsedLockHour = Number(lockHour);
    const parsedLockMinute = Number(lockMinute);
    const parsedReminderHour = Number(reminderHour);
    const parsedReminderMinute = Number(reminderMinute);
    await saveSystemConfigByAdmin({
      config: {
        lockHour: Number.isFinite(parsedLockHour) ? Math.min(23, Math.max(0, parsedLockHour)) : 23,
        lockMinute: Number.isFinite(parsedLockMinute) ? Math.min(59, Math.max(0, parsedLockMinute)) : 59,
        reminderHour: Number.isFinite(parsedReminderHour) ? Math.min(23, Math.max(0, parsedReminderHour)) : 17,
        reminderMinute: Number.isFinite(parsedReminderMinute) ? Math.min(59, Math.max(0, parsedReminderMinute)) : 30,
        timezone: 'Asia/Ho_Chi_Minh',
        defaultLabels: config?.defaultLabels || [],
        workingWeekdays: getNormalizedWorkingWeekdays(config),
        holidays: config?.holidays || [],
        extraWorkingDates: config?.extraWorkingDates || [],
        allowPastTaskDates: Boolean(config?.allowPastTaskDates),
      },
      actor: currentUser,
      allUsers: users,
    });
    onNotify('Đã lưu cấu hình phòng ban.');
  }

  async function handleExportExcel() {
    setDataError('');
    setExporting(true);
    try {
      await exportDatabaseToExcel(currentUser);
      onNotify('Đã tải xuống toàn bộ cơ sở dữ liệu dạng Excel (.xlsx).');
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Không thể xuất file Excel.');
    } finally {
      setExporting(false);
    }
  }

  async function handleImportFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setDataError('');
    setImportResult(null);
    setImporting(true);
    try {
      const result = await importDatabaseFromExcel(file, currentUser);
      setImportResult(result);
      onNotify('Đã import dữ liệu từ file Excel thành công.');
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Import file Excel thất bại.');
    } finally {
      setImporting(false);
    }
  }

  const htmlPreviewStats = useMemo(() => {
    if (!htmlParsed) return null;
    const activeEmpKeys = new Set(
      htmlParsed.employees
        .filter((e) => {
          const res = htmlImportOptions.employeeResolutions[e.employeeKey];
          return res && res.mode !== 'SKIP';
        })
        .map((e) => e.employeeKey)
    );
    const activeEntries = htmlParsed.entries.filter((entry) =>
      activeEmpKeys.has(entry.employeeKey)
    );
    const taskKeys = new Set<string>();
    let workLogCount = 0;
    let totalHours = 0;

    activeEntries.forEach((entry, idx) => {
      const resolution = htmlImportOptions.employeeResolutions[entry.employeeKey];
      const assigneeKey =
        resolution?.mode === 'MAP_EXISTING' ? resolution.targetUid : entry.employeeKey;
      const tKey = htmlImportOptions.groupByTitle
        ? `${assigneeKey}|${normalizeVietnameseName(entry.title)}`
        : `${assigneeKey}|${entry.workDate}|${idx}|${normalizeVietnameseName(entry.title)}`;
      taskKeys.add(tKey);

      const resolvedH =
        entry.parsedHours !== null && entry.parsedHours > 0
          ? entry.parsedHours
          : htmlImportOptions.blankHoursMode === '4'
          ? 4
          : htmlImportOptions.blankHoursMode === '8'
          ? 8
          : 0;
      if (resolvedH > 0) {
        workLogCount += 1;
        totalHours += resolvedH;
      }
    });

    const newProfilesCount = htmlParsed.employees.filter(
      (e) => htmlImportOptions.employeeResolutions[e.employeeKey]?.mode === 'CREATE_PROFILE'
    ).length;

    return {
      activeEmployeeCount: activeEmpKeys.size,
      newProfilesCount,
      entryCount: activeEntries.length,
      taskCount: taskKeys.size,
      workLogCount,
      totalHours: Math.round(totalHours * 100) / 100,
    };
  }, [htmlParsed, htmlImportOptions]);

  async function handleHtmlFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setDataError('');
    setHtmlImportError('');
    setHtmlImportResult(null);

    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.html') && !lower.endsWith('.htm')) {
      setDataError('Vui lòng chọn file có định dạng .html hoặc .htm.');
      return;
    }
    if (file.size <= 0 || file.size > MAX_HTML_IMPORT_BYTES) {
      setDataError('Dung lượng file HTML không hợp lệ (tối đa 15MB).');
      return;
    }

    try {
      const text = await file.text();
      const parsed = parseWorkScheduleHtml(text, file.name);
      const matched = matchHtmlEmployeesToUsers(parsed.employees, users);
      setHtmlParsed(parsed);
      setHtmlImportOptions({
        groupByTitle: true,
        blankHoursMode: 'NONE',
        defaultTaskStatus: 'HOAN_THANH',
        defaultGroupId: '',
        defaultProjectId: '',
        employeeResolutions: matched,
      });
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Không thể đọc file HTML.');
    }
  }

  async function handleConfirmHtmlImport() {
    if (!htmlParsed) return;
    setHtmlImportError('');
    setImportingHtml(true);
    try {
      const res = await importWorkScheduleFromHtml({
        parsed: htmlParsed,
        options: htmlImportOptions,
        actor: currentUser,
        groups,
        projects,
      });
      setHtmlImportResult(res);
      setHtmlParsed(null);
      onNotify(
        `Đã import thành công ${res.tasksCreated + res.tasksUpdated} công việc và ${res.workLogsCreated + res.workLogsUpdated} nhật ký giờ từ file HTML.`
      );
    } catch (err) {
      setHtmlImportError(
        err instanceof Error ? err.message : 'Import file HTML thất bại.'
      );
    } finally {
      setImportingHtml(false);
    }
  }

  async function handleWipeAllData(e: React.FormEvent) {
    e.preventDefault();
    if (wipeConfirmText.trim().toUpperCase() !== 'XOA TOAN BO') return;
    setDataError('');
    setWiping(true);
    try {
      const res = await wipeAllDepartmentData(currentUser);
      if (onCurrentUserUpdated) {
        onCurrentUserUpdated(res.normalizedAdmin);
      }
      setWipeModalOpen(false);
      setWipeConfirmText('');
      setImportResult(null);
      onNotify(`Đã xóa ${res.deletedDocs} bản ghi dữ liệu và toàn bộ tài khoản khác, chỉ giữ lại tài khoản Quản trị (@${res.normalizedAdmin.username || 'mbfs_admin'}).`);
    } catch (err) {
      setDataError(err instanceof Error ? err.message : 'Không thể xóa dữ liệu.');
    } finally {
      setWiping(false);
    }
  }

  async function handleEncryptExistingData() {
    setDataError('');
    setEncryptingData(true);
    try {
      const counts = await encryptAllExistingDataByAdmin(currentUser, users);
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
      if (total === 0) {
        onNotify('Toàn bộ dữ liệu hiện có đã được mã hóa AES-256-GCM đầy đủ.');
      } else {
        onNotify(
          `Đã mã hóa AES-256-GCM ${total} bản ghi (${counts.tasks} việc, ${counts.subtasks} đầu việc con, ${counts.comments} bình luận, ${counts.taskAuditLogs} lịch sử việc, ${counts.projects} dự án, ${counts.groups} nhóm, ${counts.workLogs} log work, ${counts.unlocks} mở khóa, ${counts.auditLogs} nhật ký HT, ${counts.configs} cấu hình).`
        );
      }
    } catch (err) {
      setDataError(
        err instanceof Error ? err.message : 'Không thể mã hóa dữ liệu hiện có.'
      );
    } finally {
      setEncryptingData(false);
    }
  }

  async function handleGoogleDbSignIn() {
    setDbAuthError('');
    setDbAuthLoading(true);
    onSetSyncSuspended?.(true);
    try {
      const gUser = await signInGoogleForDbAdmin();
      if (gUser.email === DAMA2_SUPER_ADMIN_EMAIL) {
        onSetSyncSuspended?.(false);
        onNotify(
          `Đã mở khóa quyền quản trị cơ sở dữ liệu DAMA2 cho ${maskEmail(gUser.email)}.`
        );
        return;
      }

      await signOutGoogleForDbAdmin();
      onSetSyncSuspended?.(false);
      onRequireRelogin?.(
        `Tài khoản Google ${maskEmail(gUser.email)} không có quyền Quản trị Cơ sở dữ liệu DAMA2. Vui lòng đăng nhập lại bằng tài khoản nội bộ.`
      );
    } catch (err) {
      onSetSyncSuspended?.(false);
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (rawMsg.includes('popup-closed-by-user')) {
        setDbAuthError('Bạn đã đóng cửa sổ đăng nhập Google trước khi hoàn tất.');
      } else if (rawMsg.includes('unauthorized-domain')) {
        setDbAuthError(
          'Tên miền hiện tại chưa được cấp phép đăng nhập Google trong Firebase Authentication (Authorized domains).'
        );
      } else {
        setDbAuthError(rawMsg || 'Không thể đăng nhập Google để quản trị cơ sở dữ liệu.');
      }
    } finally {
      setDbAuthLoading(false);
    }
  }

  async function handleSignOutGoogleDbAdmin() {
    setDbAuthError('');
    await signOutGoogleForDbAdmin();
    onSetSyncSuspended?.(false);
    onRequireRelogin?.(
      'Đã đăng xuất tài khoản Google quản trị cơ sở dữ liệu. Vui lòng đăng nhập lại tài khoản nội bộ.'
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3">
        <div className="flex sm:inline-flex items-center p-1 bg-slate-100 rounded-lg gap-1 overflow-x-auto no-scrollbar max-w-full">
          <button
            type="button"
            onClick={() => setTab('USERS')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
              tab === 'USERS' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Nhân sự & Tài khoản ({users.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('GROUPS')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
              tab === 'GROUPS' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Shield className="w-3.5 h-3.5" />
            Nhóm việc ({groups.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('CONFIG')}
            className={`inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
              tab === 'CONFIG' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            {canConfigureWorkCalendar(currentUser) ? 'Cấu hình & Lịch làm việc' : 'Cấu hình hệ thống'}
          </button>
          {isRootSystemAdmin && (
            <button
              type="button"
              onClick={() => setTab('DATA')}
              className={`inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                tab === 'DATA' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              <Database className="w-3.5 h-3.5" />
              Sao lưu & Dữ liệu
            </button>
          )}
          {isRootSystemAdmin && (
            <button
              type="button"
              onClick={() => setTab('AUDIT')}
              className={`px-3 py-2 sm:py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                tab === 'AUDIT' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Nhật ký hệ thống ({auditLogs.length})
            </button>
          )}
        </div>

        {isAdmin && tab === 'USERS' && (
          <button
            type="button"
            onClick={openCreateUser}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 sm:py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Tạo tài khoản nhân sự
          </button>
        )}

        {canEditGroups && tab === 'GROUPS' && (
          <button
            type="button"
            onClick={openCreateGroup}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 sm:py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Thêm nhóm việc
          </button>
        )}
      </div>

      {tab === 'USERS' && (
        <div className="space-y-4">
          {isAdmin && duplicateUsernameGroups.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" />
                <div className="space-y-1 text-xs text-amber-900">
                  <div className="font-semibold text-sm">
                    Phát hiện tài khoản trùng tên đăng nhập trong cơ sở dữ liệu
                  </div>
                  <p className="text-amber-800 leading-relaxed">
                    Nguyên nhân thường gặp là do hồ sơ cũ hoặc bản khôi phục Excel dùng mã tài liệu
                    (Document ID) khác với bản ghi chuẩn <span className="font-mono">usr_mbfs_admin</span>,
                    khiến cùng một <span className="font-mono">@username</span> tồn tại 2 bản ghi độc lập.
                  </p>
                </div>
              </div>

              {dedupeError && (
                <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                  {dedupeError}
                </div>
              )}

              <div className="space-y-2">
                {duplicateUsernameGroups.map(({ username, list }) => (
                  <div
                    key={username}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white border border-amber-200 rounded-lg px-3.5 py-2.5"
                  >
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold text-slate-900">
                        <span className="font-mono">@{username}</span> ·{' '}
                        <span className="tabular-nums">{list.length}</span> bản ghi trùng
                      </div>
                      <div className="text-[11px] text-slate-600 font-mono break-all">
                        ID: {list.map((item) => item.uid).join(' · ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={dedupingUsername === username}
                      onClick={() => handleDeduplicateUsername(username, list)}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-amber-700 rounded-lg hover:bg-amber-800 disabled:opacity-60 whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {dedupingUsername === username ? 'Đang gộp...' : 'Gộp & xóa bản trùng'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {/* Mobile User Cards (< md) */}
            <div className="md:hidden divide-y divide-slate-100">
              {users.map((u) => {
                const grp = groups.find((g) => g.id === u.groupId);
                const mgr = users.find((m) => m.uid === u.managerId);
                const isDup = duplicatedUidSet.has(u.uid);
                return (
                  <div key={u.uid} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-mono font-medium text-slate-600">
                            {u.employeeCode}
                          </span>
                          <span className="text-slate-300" aria-hidden="true">·</span>
                          <span className="font-mono text-slate-700 truncate">
                            {u.username ? `@${u.username}` : '—'}
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-slate-900 mt-0.5">
                          {u.fullName}
                        </div>
                        <div className="text-xs text-slate-500">
                          {u.title || '—'} · {grp?.name || 'Chưa phân nhóm'}
                        </div>
                        {isDup && (
                          <div className="text-[11px] font-mono text-amber-700 mt-0.5 break-all">
                            ID: {u.uid}
                          </div>
                        )}
                      </div>
                      <span
                        className={`text-xs whitespace-nowrap shrink-0 ${
                          !u.isActive
                            ? 'text-red-700 font-medium'
                            : u.authUid
                            ? 'text-emerald-700 font-medium'
                            : 'text-amber-700 font-medium'
                        }`}
                      >
                        {!u.isActive
                          ? 'Đã khóa'
                          : u.authUid
                          ? 'Đang hoạt động'
                          : 'Chưa kích hoạt Auth'}
                      </span>
                    </div>

                    <div className="text-xs text-slate-600">
                      <span>{u.roles.map((r) => ROLE_LABELS[r]).join(' · ')}</span>
                      {mgr && (
                        <>
                          <span className="mx-1.5 text-slate-300">·</span>
                          <span>Cấp trên: {mgr.fullName}</span>
                        </>
                      )}
                    </div>

                    {isAdmin && (
                      <div className="flex flex-wrap items-center gap-3 pt-1">
                        <button
                          type="button"
                          onClick={() => openEditUser(u)}
                          className="inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 rounded-lg"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                          Sửa
                        </button>
                        {!u.authUid && (
                          <button
                            type="button"
                            onClick={() => openActivateModal(u)}
                            className="inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 rounded-lg"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            Kích hoạt Auth
                          </button>
                        )}
                        {u.uid !== currentUser.uid && (
                          <button
                            type="button"
                            onClick={() => handleToggleLockUser(u)}
                            className="inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg"
                          >
                            {u.isActive ? (
                              <>
                                <Lock className="w-3.5 h-3.5" />
                                Khóa
                              </>
                            ) : (
                              <>
                                <Unlock className="w-3.5 h-3.5" />
                                Mở
                              </>
                            )}
                          </button>
                        )}
                        {u.uid !== currentUser.uid && u.uid !== 'usr_mbfs_admin' && (
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteUserError('');
                              setDeleteUserTarget(u);
                            }}
                            className="inline-flex items-center gap-1 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 rounded-lg"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            Xóa
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop Table (>= md) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Mã NV</th>
                    <th className="py-2.5 px-4">Tài khoản</th>
                    <th className="py-2.5 px-4">Họ và tên</th>
                    <th className="py-2.5 px-4">Nhóm</th>
                    <th className="py-2.5 px-4">Vai trò RBAC</th>
                    <th className="py-2.5 px-4">Cấp trên trực tiếp</th>
                    <th className="py-2.5 px-4">Trạng thái</th>
                    {isAdmin && <th className="py-2.5 px-4 text-right">Thao tác</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {users.map((u) => {
                    const grp = groups.find((g) => g.id === u.groupId);
                    const mgr = users.find((m) => m.uid === u.managerId);
                    const isDup = duplicatedUidSet.has(u.uid);
                    return (
                      <tr key={u.uid} className="hover:bg-slate-50">
                        <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                          {u.employeeCode}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-xs text-slate-700 whitespace-nowrap">
                          <div>
                            {u.username ? `@${u.username}` : <span className="text-slate-400">—</span>}
                          </div>
                          {isDup && (
                            <div className="text-[11px] text-amber-700">ID: {u.uid}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-slate-900">{u.fullName}</div>
                          <div className="text-xs text-slate-500">{u.title || '—'}</div>
                        </td>
                      <td className="py-2.5 px-4 text-xs text-slate-700 whitespace-nowrap">
                        {grp?.name || '—'}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-700">
                        {u.roles.map((r) => ROLE_LABELS[r]).join(' · ')}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-600 whitespace-nowrap">
                        {mgr?.fullName || '—'}
                      </td>
                      <td className="py-2.5 px-4 text-xs whitespace-nowrap">
                        <span
                          className={
                            !u.isActive
                              ? 'text-red-700 font-medium'
                              : u.authUid
                              ? 'text-emerald-700 font-medium'
                              : 'text-amber-700 font-medium'
                          }
                        >
                          {!u.isActive
                            ? 'Đã khóa'
                            : u.authUid
                            ? 'Đang hoạt động'
                            : 'Chưa kích hoạt Auth'}
                        </span>
                      </td>
                      {isAdmin && (
                        <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-3">
                          <button
                            type="button"
                            onClick={() => openEditUser(u)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            Sửa
                          </button>
                          {!u.authUid && (
                            <button
                              type="button"
                              onClick={() => openActivateModal(u)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 hover:underline"
                            >
                              <KeyRound className="w-3.5 h-3.5" />
                              Kích hoạt Auth
                            </button>
                          )}
                          {u.uid !== currentUser.uid && (
                            <button
                              type="button"
                              onClick={() => handleToggleLockUser(u)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-red-700"
                            >
                              {u.isActive ? (
                                <>
                                  <Lock className="w-3.5 h-3.5" />
                                  Khóa
                                </>
                              ) : (
                                <>
                                  <Unlock className="w-3.5 h-3.5" />
                                  Mở
                                </>
                              )}
                            </button>
                          )}
                          {u.uid !== currentUser.uid && u.uid !== 'usr_mbfs_admin' && (
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteUserError('');
                                setDeleteUserTarget(u);
                              }}
                              className="inline-flex items-center gap-1 text-xs font-medium text-red-700 hover:underline"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Xóa
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </div>
        </div>
      )}

      {tab === 'GROUPS' && (
        <div className="space-y-4">
          {groups.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
              <p className="text-sm text-slate-600">
                Chưa có nhóm việc nào trong phòng ban.
              </p>
              {canEditGroups && (
                <button
                  type="button"
                  onClick={openCreateGroup}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Tạo nhóm việc đầu tiên
                </button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {groups.map((g) => {
                const leader = users.find((u) => u.uid === g.leaderId);
                const members = users.filter((u) => u.groupId === g.id);
                return (
                  <div
                    key={g.id}
                    className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-3"
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-mono text-xs font-semibold text-blue-700">
                            {g.code}
                          </div>
                          <h3 className="text-base font-semibold text-slate-900 mt-0.5 break-words">
                            {g.name}
                          </h3>
                        </div>
                        {canEditGroups && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => openEditGroup(g)}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 border border-blue-200 rounded-lg hover:bg-blue-50 whitespace-nowrap shrink-0"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                              Sửa
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteGroupError('');
                                setDeleteGroupTarget(g);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 border border-red-200 rounded-lg hover:bg-red-50 whitespace-nowrap shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              Xóa
                            </button>
                          </div>
                        )}
                      </div>
                      <p className="text-xs text-slate-600">{g.description || '—'}</p>
                    </div>

                    <div className="pt-3 border-t border-slate-100 space-y-1.5 text-xs text-slate-600">
                      <div className="flex items-center justify-between gap-2">
                        <span>
                          Trưởng nhóm:{' '}
                          <strong className="text-slate-900">{leader?.fullName || '—'}</strong>
                        </span>
                        <span className="tabular-nums font-medium text-slate-700 whitespace-nowrap">
                          {members.length} nhân sự
                        </span>
                      </div>
                      {members.length > 0 && (
                        <div className="text-[11px] text-slate-500 leading-relaxed">
                          Thành viên: {members.map((m) => m.fullName).join(', ')}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'CONFIG' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          <div className="xl:col-span-7 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="border-b border-slate-200 pb-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Cấu hình Ngày làm việc &amp; Ngày nghỉ
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Trưởng phòng và Quản trị hệ thống thiết lập ngày làm việc chuẩn (mặc định Thứ 2 – Thứ 6), ngày nghỉ lễ và ngày làm bù.
              </p>
            </div>
            <WorkCalendarConfigPanel
              currentUser={currentUser}
              users={users}
              config={config}
              onNotify={onNotify}
            />
          </div>

          <form
            onSubmit={handleSaveConfig}
            className="xl:col-span-5 bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div className="border-b border-slate-200 pb-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Giờ nhắc Tạo/Giao việc &amp; Khóa ngày (UTC+7)
              </h3>
              {!isAdmin && (
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Chỉ Quản trị hệ thống được thay đổi giờ khóa ngày và giờ nhắc nhở.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Giờ khóa ngày làm việc
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="0"
                    max="23"
                    disabled={!isAdmin}
                    value={lockHour}
                    onChange={(e) => setLockHour(e.target.value)}
                    className="w-20 px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums disabled:bg-slate-50"
                  />
                  <span>:</span>
                  <input
                    type="number"
                    min="0"
                    max="59"
                    disabled={!isAdmin}
                    value={lockMinute}
                    onChange={(e) => setLockMinute(e.target.value)}
                    className="w-20 px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums disabled:bg-slate-50"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Giờ nhắc Tạo/Giao việc trong ngày
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min="0"
                    max="23"
                    disabled={!isAdmin}
                    value={reminderHour}
                    onChange={(e) => setReminderHour(e.target.value)}
                    className="w-20 px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums disabled:bg-slate-50"
                  />
                  <span>:</span>
                  <input
                    type="number"
                    min="0"
                    max="59"
                    disabled={!isAdmin}
                    value={reminderMinute}
                    onChange={(e) => setReminderMinute(e.target.value)}
                    className="w-20 px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums disabled:bg-slate-50"
                  />
                </div>
              </div>
            </div>

            {isAdmin && (
              <button
                type="submit"
                className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
              >
                Lưu cấu hình giờ khóa &amp; nhắc nhở
              </button>
            )}
          </form>
        </div>
      )}

      {tab === 'DATA' && isRootSystemAdmin && (
        <div className="space-y-4">
          {dataError && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {dataError}
            </div>
          )}

          {/* Google Database Admin Gate (DAMA2 - Optional Verification) */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Xác thực Gmail Quản trị Cơ sở dữ liệu DAMA2 (Tùy chọn)
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed max-w-2xl">
                    Mọi tài khoản đang hoạt động đều có thể sao lưu, import Excel, mã hóa và quản trị dữ liệu trực tiếp. Bạn vẫn có thể liên kết thêm Gmail quản trị ({maskEmail(DAMA2_SUPER_ADMIN_EMAIL)}) khi cần xác thực bổ sung.
                  </p>
                </div>
              </div>

              <div className="px-3.5 py-2 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-0.5 min-w-[220px]">
                <div className="text-slate-500">Cơ sở dữ liệu phòng ban:</div>
                <div className="font-semibold text-slate-900">Phòng Hành chính – Nghiệp vụ (DAMA2)</div>
              </div>
            </div>

            {dbAuthError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 leading-relaxed">
                {dbAuthError}
              </div>
            )}

            {isDbAdminUnlocked && dbAuthUser ? (
              <div className="p-4 rounded-lg bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs text-emerald-950">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div>
                      Đã xác thực bổ sung bằng Gmail:{' '}
                      <strong className="font-semibold">{maskEmail(dbAuthUser.email)}</strong>
                    </div>
                    <div className="text-emerald-800">
                      Bạn đang có đầy đủ quyền xuất/nhập file Excel và quản trị dữ liệu hệ thống DAMA2.
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {isInternalAuthEmail(auth.currentUser?.email) ? (
                    <button
                      type="button"
                      onClick={handleSignOutGoogleDbAdmin}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-lg hover:bg-red-50"
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      Đăng xuất Gmail
                    </button>
                  ) : (
                    <span className="px-2.5 py-1 text-[11px] font-medium text-emerald-800 bg-white border border-emerald-200 rounded-lg">
                      Đang dùng phiên Google chính
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs text-slate-700 max-w-xl">
                  <ShieldCheck className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
                  <div className="space-y-1 leading-relaxed">
                    <div className="font-semibold text-slate-900">
                      Các công cụ sao lưu, import và mã hóa dữ liệu đã sẵn sàng
                    </div>
                    <div>
                      Đăng nhập Google (Gmail {maskEmail(DAMA2_SUPER_ADMIN_EMAIL)}) là tùy chọn xác thực bổ sung và không chặn thao tác bên dưới.
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={dbAuthLoading}
                    onClick={handleGoogleDbSignIn}
                    className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                  >
                    <Mail className="w-4 h-4" />
                    {dbAuthLoading ? 'Đang xác thực Google...' : 'Đăng nhập bằng Google (Gmail)'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {importResult && (
            <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
              <div className="font-semibold">Import Excel hoàn tất:</div>
              <div>
                Nhân sự: <strong className="tabular-nums">{importResult.users}</strong> · Tài khoản Auth mới cấp:{' '}
                <strong className="tabular-nums">{importResult.credentials}</strong> · Nhóm:{' '}
                <strong className="tabular-nums">{importResult.groups}</strong> · Dự án:{' '}
                <strong className="tabular-nums">{importResult.projects}</strong> · Công việc:{' '}
                <strong className="tabular-nums">{importResult.tasks}</strong> · Đầu việc con:{' '}
                <strong className="tabular-nums">{importResult.subtasks}</strong> · Bình luận:{' '}
                <strong className="tabular-nums">{importResult.comments}</strong> · Nhật ký làm việc:{' '}
                <strong className="tabular-nums">{importResult.workLogs}</strong>
                {importResult.skippedLockedTasks > 0 && (
                  <span>
                    {' '}
                    · Bỏ qua {importResult.skippedLockedTasks} công việc đã khóa chỉnh sửa
                  </span>
                )}
                {importResult.skippedUsersNoAuth > 0 && (
                  <span className="text-amber-800">
                    {' '}
                    · Bỏ qua {importResult.skippedUsersNoAuth} nhân sự chưa có mật khẩu khởi tạo (cột initialPassword)
                  </span>
                )}
              </div>
            </div>
          )}

          {htmlImportResult && (
            <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-950 space-y-1">
              <div className="font-semibold">Import bảng công việc HTML hoàn tất:</div>
              <div>
                Nhân sự mới tạo: <strong className="tabular-nums">{htmlImportResult.createdUsers}</strong> ·
                Công việc tạo mới: <strong className="tabular-nums">{htmlImportResult.tasksCreated}</strong> ·
                Công việc cập nhật: <strong className="tabular-nums">{htmlImportResult.tasksUpdated}</strong> ·
                Nhật ký giờ mới: <strong className="tabular-nums">{htmlImportResult.workLogsCreated}</strong> ·
                Nhật ký cập nhật: <strong className="tabular-nums">{htmlImportResult.workLogsUpdated}</strong>
                {htmlImportResult.skippedLockedTasks > 0 && (
                  <span> · Bỏ qua {htmlImportResult.skippedLockedTasks} việc đã khóa</span>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Export Excel */}
            <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                  <Download className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Tải toàn bộ cơ sở dữ liệu (.xlsx)
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Giải mã và xuất toàn bộ bảng nhân sự, nhóm việc, dự án, công việc, đầu việc con, bình luận, nhật ký làm việc, cấu hình và nhật ký hệ thống thành file Excel nhiều sheet.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={exporting}
                onClick={handleExportExcel}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                {exporting ? 'Đang xuất file Excel...' : 'Tải xuống cơ sở dữ liệu Excel'}
              </button>
            </div>

            {/* Import Excel */}
            <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
                  <Upload className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Import cơ sở dữ liệu từ Excel (.xlsx)
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Nạp và tự động mã hóa lại dữ liệu từ file Excel. Với nhân sự mới, điền cột <code className="font-mono bg-slate-100 px-1 rounded">initialPassword</code> ở sheet <code className="font-mono bg-slate-100 px-1 rounded">NhanSu</code> để cấp tài khoản Firebase Auth.
                  </p>
                </div>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.xls"
                onChange={handleImportFileSelected}
                className="hidden"
              />
              <button
                type="button"
                disabled={importing}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                {importing ? 'Đang nạp dữ liệu...' : 'Chọn file Excel (.xlsx) để Import'}
              </button>
            </div>
          </div>

          {/* Import Work Schedule HTML */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3 max-w-2xl">
                <div className="w-9 h-9 rounded-lg bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
                  <FileCode2 className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Import bảng công việc từ file HTML (.html)
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Đọc trực tiếp bảng theo dõi công việc xuất từ Google Sheets dạng HTML (cột <span className="font-medium">STT · CBNV · Vai trò</span> và các cụm ngày <span className="font-medium">Nội dung CV · Thời gian (Giờ) · Kết quả</span>), tự động đối chiếu nhân sự và cho phép xem trước trước khi lưu.
                  </p>
                </div>
              </div>
            </div>

            <input
              ref={htmlFileInputRef}
              type="file"
              accept=".html,.htm"
              onChange={handleHtmlFileSelected}
              className="hidden"
            />
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={importingHtml}
                onClick={() => htmlFileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-indigo-700 rounded-lg hover:bg-indigo-800 disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                Chọn file HTML (.html) để Import
              </button>
              <a
                href={SAMPLE_HTML_TEMPLATE_URL}
                download="Mau_import_cong_viec.html"
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100"
              >
                <Download className="w-4 h-4" />
                Tải file mẫu HTML
              </a>
            </div>
          </div>

          {/* Encrypt Existing Plaintext Data (AES-256-GCM) */}
          <div className="bg-white border border-blue-200 rounded-xl p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">
                  Mã hóa toàn bộ dữ liệu hiện có (AES-256-GCM)
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Quét và mã hóa bổ sung toàn bộ các bản ghi cũ chưa được mã hóa (công việc, đầu việc con, bình luận, lịch sử công việc, dự án, nhóm việc, nhật ký làm việc, lý do mở khóa, nhật ký hệ thống và cấu hình) bằng khóa AES-256-GCM của DAMA2. Dữ liệu mới tạo đã tự động được mã hóa mặc định.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={encryptingData}
              onClick={handleEncryptExistingData}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50"
            >
              <Shield className="w-4 h-4" />
              {encryptingData
                ? 'Đang mã hóa dữ liệu...'
                : 'Mã hóa toàn bộ dữ liệu hiện có (AES-256-GCM)'}
            </button>
          </div>

          {/* Danger Zone: Wipe All Data */}
          <div className="bg-white border border-red-200 rounded-xl p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-red-50 text-red-700 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-red-900">
                  Xóa toàn bộ dữ liệu &amp; tài khoản (chỉ giữ lại tài khoản Quản trị)
                </h3>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Thao tác này sẽ xóa vĩnh viễn toàn bộ dự án, công việc, đầu việc con, bình luận, nhật ký làm việc, nhóm việc, cấu hình và <strong>tất cả các tài khoản nhân sự/lãnh đạo khác</strong> — chỉ giữ lại duy nhất tài khoản Quản trị hệ thống (@{currentUser.username}). Nên tải file Excel sao lưu trước khi xóa.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setWipeConfirmText('');
                setDataError('');
                setWipeModalOpen(true);
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-50"
            >
              <Trash2 className="w-4 h-4" />
              Xóa toàn bộ dữ liệu...
            </button>
          </div>
        </div>
      )}

      {tab === 'AUDIT' && isRootSystemAdmin && (
        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100">
          {auditLogs.length === 0 ? (
            <div className="py-10 px-6 text-center text-sm text-slate-500">
              Chưa có nhật ký hoạt động nào.
            </div>
          ) : (
            auditLogs.map((log) => (
              <div key={log.id} className="px-5 py-3 text-xs space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">
                    {log.actorName} · {log.action}
                  </span>
                  <span className="text-slate-400 tabular-nums">
                    {formatTimestamp(log.createdAt)}
                  </span>
                </div>
                <p className="text-slate-600">{log.detail}</p>
              </div>
            ))
          )}
        </div>
      )}

      {/* Create / Edit User Modal */}
      {userModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-4">
          <div className="bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl w-full max-w-lg max-h-[92vh] flex flex-col pb-safe">
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <h3 className="text-base font-semibold text-slate-900 truncate pr-2">
                {editingUser ? `Cập nhật ${editingUser.fullName}` : 'Tạo tài khoản nhân sự mới'}
              </h3>
              <button
                type="button"
                onClick={() => setUserModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveUser} className="overflow-y-auto px-4 sm:px-6 py-5 space-y-4">
              {userModalError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {userModalError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Mã NV *</label>
                  <input
                    type="text"
                    required
                    value={uCode}
                    onChange={(e) => setUCode(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Họ và tên *
                  </label>
                  <input
                    type="text"
                    required
                    value={uName}
                    onChange={(e) => setUName(e.target.value)}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tên đăng nhập *
                  </label>
                  <input
                    type="text"
                    required={!editingUser || !editingUser.authUid}
                    disabled={Boolean(editingUser?.username && editingUser?.authUid)}
                    value={uUsername}
                    onChange={(e) => setUUsername(e.target.value.toLowerCase())}
                    placeholder="vd: nguyen_an"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>
                {!editingUser || !editingUser.authUid ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Mật khẩu khởi tạo *
                    </label>
                    <input
                      type="password"
                      required
                      value={uInitialPassword}
                      onChange={(e) => setUInitialPassword(e.target.value)}
                      placeholder="Ít nhất 8 ký tự mạnh"
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                    />
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Chức danh
                    </label>
                    <input
                      type="text"
                      value={uTitle}
                      onChange={(e) => setUTitle(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                    />
                  </div>
                )}
              </div>

              {(!editingUser || !editingUser.authUid) ? (
                <p className="text-[11px] text-slate-500 -mt-2">
                  Mật khẩu phải gồm ít nhất 8 ký tự (chữ hoa, chữ thường, số và ký tự đặc biệt). Nhân sự sẽ bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên.
                </p>
              ) : (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                      <KeyRound className="w-3.5 h-3.5 text-blue-600" />
                      Đặt lại mật khẩu
                    </span>
                    <span className="text-[11px] text-slate-500">
                      Để trống nếu giữ nguyên mật khẩu hiện tại
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Mật khẩu mới
                      </label>
                      <div className="relative">
                        <input
                          type={uShowResetPassword ? 'text' : 'password'}
                          autoComplete="new-password"
                          value={uResetPassword}
                          onChange={(e) => setUResetPassword(e.target.value)}
                          placeholder="Để trống nếu không đổi"
                          className="w-full px-3 py-1.5 pr-8 text-sm bg-white border border-slate-300 rounded-lg"
                        />
                        <button
                          type="button"
                          onClick={() => setUShowResetPassword((v) => !v)}
                          aria-label={uShowResetPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                        >
                          {uShowResetPassword ? (
                            <EyeOff className="w-4 h-4" />
                          ) : (
                            <Eye className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">
                        Nhập lại mật khẩu mới
                      </label>
                      <input
                        type={uShowResetPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={uResetPasswordConfirm}
                        onChange={(e) => setUResetPasswordConfirm(e.target.value)}
                        placeholder="Xác nhận mật khẩu mới"
                        disabled={!uResetPassword && !uResetPasswordConfirm}
                        className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                      />
                    </div>
                  </div>
                  {uResetPassword && (
                    <label className="flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={uResetMustChange}
                        onChange={(e) => setUResetMustChange(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600"
                      />
                      <span>Bắt buộc đổi mật khẩu ở lần đăng nhập tiếp theo</span>
                    </label>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Mật khẩu mới cần ít nhất 8 ký tự gồm chữ hoa, chữ thường, số và ký tự đặc biệt.
                  </p>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Email liên hệ (mã hóa AES-256)
                  </label>
                  <input
                    type="email"
                    value={uEmail}
                    onChange={(e) => setUEmail(e.target.value)}
                    placeholder="ten@phongban.vn"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
                {(!editingUser || !editingUser.authUid) && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Chức danh
                    </label>
                    <input
                      type="text"
                      value={uTitle}
                      onChange={(e) => setUTitle(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                    />
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Nhóm việc</label>
                  <select
                    value={uGroupId}
                    onChange={(e) => setUGroupId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg"
                  >
                    <option value="">Chưa phân nhóm</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Cấp trên trực tiếp
                  </label>
                  <select
                    value={uManagerId}
                    onChange={(e) => setUManagerId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg"
                  >
                    <option value="">Không có</option>
                    {users.map((u) => (
                      <option key={u.uid} value={u.uid}>
                        {u.fullName}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Vai trò hệ thống (RBAC - chọn nhiều)
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {(Object.keys(ROLE_LABELS) as RoleCode[]).map((r) => (
                    <label
                      key={r}
                      className="flex items-center gap-2 text-xs text-slate-800 p-2 rounded-lg border border-slate-200 cursor-pointer hover:bg-slate-50"
                    >
                      <input
                        type="checkbox"
                        checked={uRoles.includes(r)}
                        onChange={() => toggleRole(r)}
                      />
                      <span>{ROLE_LABELS[r]}</span>
                    </label>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={editingUser?.uid === currentUser.uid}
                  checked={uActive}
                  onChange={(e) => setUActive(e.target.checked)}
                />
                <span>Tài khoản đang hoạt động (bỏ chọn để khóa)</span>
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setUserModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingUser}
                  className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                >
                  {savingUser ? 'Đang lưu...' : 'Lưu nhân sự'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Activate Firebase Auth Modal (legacy unlinked users only) */}
      {activateTargetUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-slate-900">
                Kích hoạt Firebase Auth · {activateTargetUser.fullName}
              </h3>
              <button
                type="button"
                onClick={() => setActivateTargetUser(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {activateError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                {activateError}
              </div>
            )}

            <form onSubmit={handleActivateLegacyAuthSubmit} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Tên đăng nhập
                </label>
                <input
                  type="text"
                  required
                  disabled={Boolean(activateTargetUser.username)}
                  value={activateUsername}
                  onChange={(e) => setActivateUsername(e.target.value.toLowerCase())}
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Mật khẩu khởi tạo
                </label>
                <input
                  type="password"
                  required
                  value={activatePassword}
                  onChange={(e) => setActivatePassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Tối thiểu 8 ký tự gồm chữ hoa, chữ thường, chữ số và ký tự đặc biệt.
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nhập lại mật khẩu khởi tạo
                </label>
                <input
                  type="password"
                  required
                  value={activateConfirm}
                  onChange={(e) => setActivateConfirm(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={activateMustChange}
                  onChange={(e) => setActivateMustChange(e.target.checked)}
                />
                <span>Bắt buộc đổi mật khẩu ở lần đăng nhập đầu tiên</span>
              </label>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setActivateTargetUser(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={activating}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                >
                  {activating ? 'Đang kích hoạt...' : 'Xác nhận kích hoạt'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Group Create / Edit Modal */}
      {groupModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 shrink-0">
              <h3 className="text-base font-semibold text-slate-900">
                {editingGroup ? `Chỉnh sửa nhóm ${editingGroup.code}` : 'Thêm nhóm việc mới'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setGroupModalOpen(false);
                  setEditingGroup(null);
                  setGroupModalError('');
                }}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveGroup} className="flex-1 overflow-y-auto p-6 space-y-3.5">
              {groupModalError && (
                <div className="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
                  {groupModalError}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Mã nhóm *
                  </label>
                  <input
                    type="text"
                    required
                    value={gCode}
                    onChange={(e) => setGCode(e.target.value.toUpperCase())}
                    placeholder="VD: NHOM-1"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Tên nhóm *
                  </label>
                  <input
                    type="text"
                    required
                    value={gName}
                    onChange={(e) => setGName(e.target.value)}
                    placeholder="VD: Nhóm 1: Hành chính tổng hợp"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Mô tả</label>
                <textarea
                  rows={2}
                  value={gDesc}
                  onChange={(e) => setGDesc(e.target.value)}
                  placeholder="Phạm vi công việc hoặc nhiệm vụ chính của nhóm..."
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Trưởng nhóm
                </label>
                <select
                  value={gLeader}
                  onChange={(e) => {
                    const nextLeader = e.target.value;
                    setGLeader(nextLeader);
                    if (nextLeader) {
                      setGMemberUids((prev) =>
                        prev.includes(nextLeader) ? prev : [...prev, nextLeader]
                      );
                    }
                  }}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg"
                >
                  <option value="">Chưa chỉ định</option>
                  {users
                    .filter((u) => u.isActive)
                    .map((u) => (
                      <option key={u.uid} value={u.uid}>
                        {u.fullName} ({u.employeeCode})
                      </option>
                    ))}
                </select>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-slate-700">
                    Thành viên nhóm
                  </label>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    Đã chọn {gMemberUids.length} nhân sự
                  </span>
                </div>
                <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                  {users.filter((u) => u.isActive).length === 0 ? (
                    <div className="p-3 text-xs text-slate-500 text-center">
                      Chưa có nhân sự đang hoạt động.
                    </div>
                  ) : (
                    users
                      .filter((u) => u.isActive)
                      .map((u) => {
                        const checked = gMemberUids.includes(u.uid);
                        const currentGroup = groups.find((grp) => grp.id === u.groupId);
                        const isLeader = gLeader === u.uid;
                        return (
                          <label
                            key={u.uid}
                            className={`flex items-center justify-between gap-2 px-3 py-2 text-xs cursor-pointer hover:bg-slate-50 ${
                              checked ? 'bg-blue-50/40' : ''
                            }`}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleGroupMember(u.uid)}
                                className="rounded border-slate-300 text-blue-700"
                              />
                              <div className="min-w-0">
                                <span className="font-medium text-slate-900">
                                  {u.fullName}
                                </span>{' '}
                                <span className="font-mono text-[11px] text-slate-500">
                                  ({u.employeeCode})
                                </span>
                                {isLeader && (
                                  <span className="ml-1.5 text-[11px] font-medium text-blue-700">
                                    · Trưởng nhóm
                                  </span>
                                )}
                              </div>
                            </div>
                            <span className="text-[11px] text-slate-500 shrink-0">
                              {currentGroup && currentGroup.id !== editingGroup?.id
                                ? `Đang ở ${currentGroup.code}`
                                : currentGroup
                                  ? currentGroup.code
                                  : 'Chưa phân nhóm'}
                            </span>
                          </label>
                        );
                      })
                  )}
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Nhân sự được chọn sẽ được cập nhật thuộc nhóm này; nhân sự bị bỏ chọn sẽ được gỡ khỏi nhóm.
                </p>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    setGroupModalOpen(false);
                    setEditingGroup(null);
                    setGroupModalError('');
                  }}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg whitespace-nowrap"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingGroup}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
                >
                  {savingGroup ? 'Đang lưu...' : editingGroup ? 'Lưu thay đổi' : 'Tạo nhóm'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Group Confirmation Modal */}
      {deleteGroupTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-700 font-semibold text-base">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                <span>Xác nhận xóa nhóm việc</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!deletingGroup) {
                    setDeleteGroupTarget(null);
                    setDeleteGroupError('');
                  }
                }}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {deleteGroupError && (
              <div className="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
                {deleteGroupError}
              </div>
            )}

            <div className="space-y-2 text-xs text-slate-600 leading-relaxed">
              <p>
                Bạn có chắc chắn muốn xóa nhóm{' '}
                <strong className="text-slate-900 font-mono">{deleteGroupTarget.code}</strong> —{' '}
                <strong className="text-slate-900">{deleteGroupTarget.name}</strong>?
              </p>
              <p>
                {(() => {
                  const affectedCount = users.filter(
                    (u) => u.groupId === deleteGroupTarget.id
                  ).length;
                  return affectedCount > 0
                    ? `Hiện có ${affectedCount} nhân sự thuộc nhóm này; khi xóa, hệ thống sẽ tự động gỡ phân nhóm cho các nhân sự đó và giữ nguyên lịch sử công việc.`
                    : 'Nhóm này hiện chưa có nhân sự nào; lịch sử công việc trước đây vẫn được giữ nguyên.';
                })()}
              </p>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                disabled={deletingGroup}
                onClick={() => {
                  setDeleteGroupTarget(null);
                  setDeleteGroupError('');
                }}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={deletingGroup}
                onClick={handleDeleteGroup}
                className="px-3.5 py-2 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-50 whitespace-nowrap"
              >
                {deletingGroup ? 'Đang xóa...' : 'Xác nhận xóa nhóm'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Wipe All Data Confirmation Modal */}
      {wipeModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-700 font-semibold text-base">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                <span>Xác nhận xóa toàn bộ dữ liệu</span>
              </div>
              <button
                type="button"
                onClick={() => setWipeModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              Toàn bộ dự án, công việc, nhật ký làm việc, nhóm việc, cấu hình và <strong>tất cả tài khoản khác</strong> sẽ bị xóa vĩnh viễn. Chỉ duy nhất 1 tài khoản Quản trị hệ thống (<strong className="font-mono">@{currentUser.username}</strong>) được giữ lại.
            </p>

            <form onSubmit={handleWipeAllData} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Nhập <strong className="font-mono text-red-700">XOA TOAN BO</strong> để xác nhận:
                </label>
                <input
                  type="text"
                  value={wipeConfirmText}
                  onChange={(e) => setWipeConfirmText(e.target.value)}
                  placeholder="XOA TOAN BO"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:outline-none focus:border-red-600"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setWipeModalOpen(false)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={wiping || wipeConfirmText.trim().toUpperCase() !== 'XOA TOAN BO'}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-40"
                >
                  {wiping ? 'Đang xóa dữ liệu...' : 'Xác nhận xóa toàn bộ'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete User Confirmation Modal */}
      {deleteUserTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-700 font-semibold text-base">
                <AlertTriangle className="w-5 h-5 shrink-0" />
                <span>Xác nhận xóa tài khoản nhân sự</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!deletingUser) {
                    setDeleteUserTarget(null);
                    setDeleteUserError('');
                  }
                }}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {deleteUserError && (
              <div className="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg">
                {deleteUserError}
              </div>
            )}

            <p className="text-xs text-slate-600 leading-relaxed">
              Bạn có chắc chắn muốn xóa tài khoản của{' '}
              <strong className="text-slate-900">{deleteUserTarget.fullName}</strong> (
              <span className="font-mono">
                {deleteUserTarget.username ? `@${deleteUserTarget.username}` : deleteUserTarget.employeeCode}
              </span>
              )? Hồ sơ nhân sự, liên kết Auth và thông tin riêng tư của tài khoản này sẽ bị xóa khỏi hệ thống.
            </p>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                disabled={deletingUser}
                onClick={() => {
                  setDeleteUserTarget(null);
                  setDeleteUserError('');
                }}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={deletingUser}
                onClick={handleDeleteUser}
                className="px-3.5 py-2 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-50 whitespace-nowrap"
              >
                {deletingUser ? 'Đang xóa...' : 'Xác nhận xóa tài khoản'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* HTML Work Schedule Import Preview Modal */}
      {htmlParsed && htmlPreviewStats && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/50 p-0 sm:p-4">
          <div className="bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl w-full max-w-4xl max-h-[92vh] flex flex-col pb-safe">
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <div className="min-w-0 pr-2">
                <h3 className="text-base font-semibold text-slate-900 truncate">
                  Xem trước &amp; ánh xạ Import HTML
                </h3>
                <p className="text-xs text-slate-500 truncate mt-0.5">
                  File: {htmlParsed.fileName} · Từ{' '}
                  {formatDisplayDate(htmlParsed.dates[0])} đến{' '}
                  {formatDisplayDate(htmlParsed.dates[htmlParsed.dates.length - 1])} ({htmlParsed.dates.length} ngày)
                </p>
              </div>
              <button
                type="button"
                disabled={importingHtml}
                onClick={() => setHtmlParsed(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-6 overflow-y-auto space-y-5 flex-1">
              {htmlImportError && (
                <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                  {htmlImportError}
                </div>
              )}

              {/* Summary KPIs */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] text-slate-500">Nhân sự import</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums">
                    {htmlPreviewStats.activeEmployeeCount}/{htmlParsed.employees.length}
                  </div>
                  {htmlPreviewStats.newProfilesCount > 0 && (
                    <div className="text-[11px] text-amber-700">
                      +{htmlPreviewStats.newProfilesCount} hồ sơ mới
                    </div>
                  )}
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] text-slate-500">Công việc dự kiến</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums">
                    {htmlPreviewStats.taskCount}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Từ {htmlPreviewStats.entryCount} dòng ngày
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] text-slate-500">Nhật ký giờ dự kiến</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums">
                    {htmlPreviewStats.workLogCount}
                  </div>
                  <div className="text-[11px] text-slate-500 tabular-nums">
                    Tổng {htmlPreviewStats.totalHours} giờ
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
                  <div className="text-[11px] text-slate-500">Mục bỏ qua / trống giờ</div>
                  <div className="text-lg font-semibold text-slate-900 tabular-nums">
                    {htmlParsed.skippedLeaveCount} / {htmlParsed.blankHoursCount}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Nghỉ phép / Chưa điền giờ
                  </div>
                </div>
              </div>

              {/* Import Options */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="text-xs font-semibold text-slate-800">Tùy chọn xử lý dữ liệu</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Khi ô Thời gian (Giờ) để trống
                    </label>
                    <select
                      value={htmlImportOptions.blankHoursMode}
                      onChange={(e) =>
                        setHtmlImportOptions((prev) => ({
                          ...prev,
                          blankHoursMode: e.target.value as BlankHoursMode,
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="NONE">Chỉ tạo Công việc (không ghi Nhật ký giờ)</option>
                      <option value="4">Mặc định 4 giờ / dòng công việc</option>
                      <option value="8">Mặc định 8 giờ / dòng công việc</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Trạng thái công việc khi Import
                    </label>
                    <select
                      value={htmlImportOptions.defaultTaskStatus}
                      onChange={(e) =>
                        setHtmlImportOptions((prev) => ({
                          ...prev,
                          defaultTaskStatus: e.target.value as 'HOAN_THANH' | 'DANG_THUC_HIEN',
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="HOAN_THANH">Đã hoàn thành (dữ liệu tổng kết tháng)</option>
                      <option value="DANG_THUC_HIEN">Đang thực hiện</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Nhóm việc mặc định (nếu nhân sự chưa thuộc nhóm)
                    </label>
                    <select
                      value={htmlImportOptions.defaultGroupId}
                      onChange={(e) =>
                        setHtmlImportOptions((prev) => ({
                          ...prev,
                          defaultGroupId: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="">-- Không gán nhóm mặc định --</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Dự án áp dụng (tùy chọn)
                    </label>
                    <select
                      value={htmlImportOptions.defaultProjectId}
                      onChange={(e) =>
                        setHtmlImportOptions((prev) => ({
                          ...prev,
                          defaultProjectId: e.target.value,
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="">-- Không gắn dự án --</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.code} · {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={htmlImportOptions.groupByTitle}
                    onChange={(e) =>
                      setHtmlImportOptions((prev) => ({
                        ...prev,
                        groupByTitle: e.target.checked,
                      }))
                    }
                    className="rounded border-slate-300"
                  />
                  Gộp các ngày có cùng tên công việc của từng nhân sự thành 1 công việc xuyên suốt
                </label>
              </div>

              {/* Employee Mapping Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    Đối chiếu nhân sự trong file ({htmlParsed.employees.length})
                  </span>
                  <span className="text-[11px] text-slate-500">
                    Hồ sơ tạo mới có thể kích hoạt đăng nhập sau tại tab Nhân sự
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-white border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="text-left px-3 py-2 font-medium">CBNV (trong HTML)</th>
                        <th className="text-left px-3 py-2 font-medium">Vai trò</th>
                        <th className="text-right px-3 py-2 font-medium">Dòng CV</th>
                        <th className="text-right px-3 py-2 font-medium">Giờ ghi nhận</th>
                        <th className="text-left px-3 py-2 font-medium">Ánh xạ tài khoản</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {htmlParsed.employees.map((emp) => {
                        const res = htmlImportOptions.employeeResolutions[emp.employeeKey] || {
                          mode: 'CREATE_PROFILE',
                        };
                        const selectValue =
                          res.mode === 'MAP_EXISTING'
                            ? `MAP:${res.targetUid}`
                            : res.mode;
                        return (
                          <tr key={emp.employeeKey} className="hover:bg-slate-50">
                            <td className="px-3 py-2 font-medium text-slate-900">
                              {emp.fullName}
                            </td>
                            <td className="px-3 py-2 text-slate-600">
                              {emp.roleTitle || '—'}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                              {emp.entryCount}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                              {emp.explicitHoursTotal > 0 ? `${emp.explicitHoursTotal}h` : '—'}
                            </td>
                            <td className="px-3 py-2">
                              <select
                                value={selectValue}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setHtmlImportOptions((prev) => ({
                                    ...prev,
                                    employeeResolutions: {
                                      ...prev.employeeResolutions,
                                      [emp.employeeKey]: val.startsWith('MAP:')
                                        ? { mode: 'MAP_EXISTING', targetUid: val.slice(4) }
                                        : val === 'SKIP'
                                        ? { mode: 'SKIP' }
                                        : { mode: 'CREATE_PROFILE' },
                                    },
                                  }));
                                }}
                                className="w-full max-w-xs px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg"
                              >
                                <option value="CREATE_PROFILE">
                                  + Tạo hồ sơ mới (chưa kích hoạt Auth)
                                </option>
                                <option value="SKIP">-- Bỏ qua nhân sự này --</option>
                                <optgroup label="Khớp vào nhân sự hiện có">
                                  {users.map((u) => (
                                    <option key={u.uid} value={`MAP:${u.uid}`}>
                                      {u.fullName} {u.username ? `(@${u.username})` : ''}
                                    </option>
                                  ))}
                                </optgroup>
                              </select>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-4 border-t border-slate-200 bg-slate-50 rounded-b-xl">
              <div className="text-xs text-slate-600">
                Sẽ import <strong className="tabular-nums">{htmlPreviewStats.taskCount}</strong> công việc và{' '}
                <strong className="tabular-nums">{htmlPreviewStats.workLogCount}</strong> nhật ký giờ (mã hóa AES-256-GCM).
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={importingHtml}
                  onClick={() => setHtmlParsed(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={importingHtml || htmlPreviewStats.entryCount === 0}
                  onClick={handleConfirmHtmlImport}
                  className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-indigo-700 rounded-lg hover:bg-indigo-800 disabled:opacity-50"
                >
                  <Upload className="w-4 h-4" />
                  {importingHtml ? 'Đang import...' : 'Xác nhận Import HTML'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
