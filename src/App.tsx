import { useEffect, useMemo, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  doc,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import {
  BarChart3,
  Building2,
  CalendarClock,
  CheckCircle2,
  FolderKanban,
  Kanban,
  KeyRound,
  LayoutDashboard,
  ListTodo,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  UserCheck,
  X,
} from 'lucide-react';
import {
  Project,
  ROLE_LABELS,
  SystemAuditLog,
  SystemConfig,
  TaskItem,
  UserProfile,
  WorkGroup,
  WorkLog,
  WorkLogUnlock,
} from './types/domain';
import {
  auth,
  db,
  getActiveSpaceId,
  getSystemConfigDocId,
  handleFirestoreError,
  isInternalAuthEmail,
  OperationType,
} from './lib/firebase';
import {
  decodeProjects,
  decodeSystemAuditLogs,
  decodeSystemConfig,
  decodeTasks,
  decodeUserProfiles,
  decodeWorkGroups,
  decodeWorkLogs,
  decodeWorkLogUnlocks,
  logoutSession,
  restoreCurrentSession,
} from './lib/firestoreService';
import {
  canViewAdminSection,
  getScopedGroups,
  getScopedUsers,
  getVisibleAuditLogs,
  getVisibleProjects,
  getVisibleTasks,
  getVisibleWorkLogs,
  isAdminUser,
} from './lib/rbac';
import { AdminView } from './components/AdminView';
import { AuthScreen, FirstLoginPasswordScreen } from './components/AuthScreen';
import { ChangePasswordModal } from './components/ChangePasswordModal';
import { CreateTaskModal } from './components/CreateTaskModal';
import { DashboardView } from './components/DashboardView';
import { EditTaskModal } from './components/EditTaskModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { KanbanBoard } from './components/KanbanBoard';
import { MyWorkspaceView } from './components/MyWorkspaceView';
import { ProjectsView } from './components/ProjectsView';
import { StaffWorkStatsView } from './components/StaffWorkStatsView';
import { TaskDetailDrawer } from './components/TaskDetailDrawer';
import { TaskListView } from './components/TaskListView';
import { WorkLogsView } from './components/WorkLogsView';
import { NotificationBell } from './components/NotificationBell';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { useAppNotifications } from './hooks/useAppNotifications';

type NavSection =
  | 'DASHBOARD'
  | 'WORKSPACE'
  | 'KANBAN'
  | 'LIST'
  | 'PROJECTS'
  | 'WORKLOGS'
  | 'STAFF_STATS'
  | 'ADMIN';

const SECTION_TITLES: Record<NavSection, string> = {
  DASHBOARD: 'Tổng quan',
  WORKSPACE: 'Không gian của tôi',
  KANBAN: 'Bảng công việc',
  LIST: 'Danh sách công việc',
  PROJECTS: 'Dự án',
  WORKLOGS: 'Nhật ký làm việc',
  STAFF_STATS: 'Thống kê công việc',
  ADMIN: 'Quản trị phòng ban',
};

function AppContent() {
  const [authReady, setAuthReady] = useState(false);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [mustChangePassword, setMustChangePassword] = useState(false);

  const [users, setUsers] = useState<UserProfile[]>([]);
  const [groups, setGroups] = useState<WorkGroup[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [workLogs, setWorkLogs] = useState<WorkLog[]>([]);
  const [unlocks, setUnlocks] = useState<WorkLogUnlock[]>([]);
  const [config, setConfig] = useState<SystemConfig | null>(null);
  const [auditLogs, setAuditLogs] = useState<SystemAuditLog[]>([]);

  const [activeNav, setActiveNav] = useState<NavSection>('DASHBOARD');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('dama2_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const [createTaskProjectId, setCreateTaskProjectId] = useState('');
  const [editingTask, setEditingTask] = useState<TaskItem | null>(null);
  const [changePassOpen, setChangePassOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState('');
  const [syncSuspended, setSyncSuspended] = useState(false);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3500);
  }

  function toggleSidebarCollapsed() {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('dama2_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  useEffect(() => {
    let active = true;
    restoreCurrentSession().then((res) => {
      if (!active) return;
      if (res) {
        setCurrentUser(res.user);
        setMustChangePassword(res.mustChangePassword);
      } else {
        setCurrentUser(null);
        setMustChangePassword(false);
      }
      setAuthReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!authReady) return;
    const unsub = onAuthStateChanged(auth, (fbUser) => {
      if (!fbUser && !syncSuspended && currentUser) {
        setCurrentUser(null);
        setMustChangePassword(false);
        resetLoadedCollections();
      }
    });
    return () => unsub();
  }, [authReady, syncSuspended, currentUser]);

  function handleAuthenticated(res: {
    user: UserProfile;
    mustChangePassword: boolean;
    createdNew?: boolean;
  }) {
    setAuthNotice('');
    setSyncSuspended(false);
    setCurrentUser(res.user);
    setMustChangePassword(res.mustChangePassword);
    setActiveNav('DASHBOARD');
    if (res.createdNew) {
      showToast('Đã tự khởi tạo tài khoản Quản trị hệ thống (@mbfs_admin).');
    }
  }

  function resetLoadedCollections() {
    setUsers([]);
    setGroups([]);
    setProjects([]);
    setTasks([]);
    setWorkLogs([]);
    setUnlocks([]);
    setAuditLogs([]);
    setConfig(null);
    setSelectedTaskId(null);
  }

  async function handleLogout() {
    setSyncSuspended(false);
    await logoutSession();
    setCurrentUser(null);
    setMustChangePassword(false);
    resetLoadedCollections();
    setUserMenuOpen(false);
  }

  async function handleRequireRelogin(notice: string) {
    setSyncSuspended(false);
    await logoutSession();
    setCurrentUser(null);
    setMustChangePassword(false);
    resetLoadedCollections();
    setUserMenuOpen(false);
    setAuthNotice(notice);
  }

  useEffect(() => {
    if (!authReady || !currentUser || mustChangePassword || syncSuspended) return;

    let cancelled = false;
    const spaceId = getActiveSpaceId();
    const cfgDocId = getSystemConfigDocId();

    const unsubUsers = onSnapshot(
      query(collection(db, 'users'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeUserProfiles(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setUsers(decoded);
          const updatedSelf = decoded.find((u) => u.uid === currentUser.uid);
          if (updatedSelf) {
            setCurrentUser(updatedSelf);
          }
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'users')
    );

    const unsubGroups = onSnapshot(
      query(collection(db, 'groups'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeWorkGroups(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setGroups(decoded.sort((a, b) => a.code.localeCompare(b.code)));
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'groups')
    );

    const unsubProjects = onSnapshot(
      query(collection(db, 'projects'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeProjects(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setProjects(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'projects')
    );

    const unsubTasks = onSnapshot(
      query(collection(db, 'tasks'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeTasks(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setTasks(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'tasks')
    );

    const unsubWorkLogs = onSnapshot(
      query(collection(db, 'workLogs'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeWorkLogs(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setWorkLogs(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'workLogs')
    );

    const unsubUnlocks = onSnapshot(
      query(collection(db, 'workLogUnlocks'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeWorkLogUnlocks(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setUnlocks(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'workLogUnlocks')
    );

    const unsubConfig = onSnapshot(
      doc(db, 'systemConfigs', cfgDocId),
      (snap) => {
        if (snap.exists()) {
          decodeSystemConfig(snap.data() as Record<string, unknown>, spaceId).then((decoded) => {
            if (!cancelled) setConfig(decoded);
          });
        }
      },
      (err) => handleFirestoreError(err, OperationType.GET, `systemConfigs/${cfgDocId}`)
    );

    const unsubAudits = onSnapshot(
      query(collection(db, 'auditLogs'), where('departmentId', '==', spaceId)),
      (snap) => {
        decodeSystemAuditLogs(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setAuditLogs(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'auditLogs')
    );

    return () => {
      cancelled = true;
      unsubUsers();
      unsubGroups();
      unsubProjects();
      unsubTasks();
      unsubWorkLogs();
      unsubUnlocks();
      unsubConfig();
      unsubAudits();
    };
  }, [authReady, currentUser?.uid, mustChangePassword, syncSuspended]);

  const visibleProjects = useMemo(
    () => getVisibleProjects(currentUser, projects),
    [currentUser, projects]
  );

  const visibleTasks = useMemo(
    () => getVisibleTasks(currentUser, tasks, projects, groups),
    [currentUser, tasks, projects, groups]
  );

  const visibleWorkLogs = useMemo(
    () => getVisibleWorkLogs(currentUser, workLogs, visibleTasks, projects, groups),
    [currentUser, workLogs, visibleTasks, projects, groups]
  );

  const visibleUnlocks = useMemo(() => {
    if (!currentUser) return [];
    return unlocks;
  }, [currentUser, unlocks]);

  const visibleAuditLogs = useMemo(
    () => getVisibleAuditLogs(currentUser, auditLogs, visibleTasks, projects),
    [currentUser, auditLogs, visibleTasks, projects]
  );

  const scopedUsers = useMemo(
    () => getScopedUsers(currentUser, users, projects, groups),
    [currentUser, users, projects, groups]
  );

  const scopedGroups = useMemo(
    () => getScopedGroups(currentUser, groups),
    [currentUser, groups]
  );

  const selectedTask = useMemo(
    () => visibleTasks.find((t) => t.id === selectedTaskId) || null,
    [visibleTasks, selectedTaskId]
  );

  const notifications = useAppNotifications({
    currentUser: currentUser && !mustChangePassword ? currentUser : null,
    tasks: visibleTasks,
    projects: visibleProjects,
    groups,
    workLogs: visibleWorkLogs,
    config,
  });

  if (!authReady) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-sm text-slate-600">Đang kết nối dữ liệu phòng ban...</div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <AuthScreen
        onAuthenticated={handleAuthenticated}
        notice={authNotice}
      />
    );
  }

  if (mustChangePassword) {
    return (
      <FirstLoginPasswordScreen
        user={currentUser}
        onPasswordChanged={() => {
          setMustChangePassword(false);
          showToast('Đã đổi mật khẩu thành công. Chào mừng bạn vào hệ thống.');
        }}
        onSignOut={handleLogout}
      />
    );
  }

  const visibleNavItems: Array<{
    id: NavSection;
    label: string;
    icon: typeof LayoutDashboard;
    visible: boolean;
  }> = [
    { id: 'DASHBOARD' as NavSection, label: 'Tổng quan', icon: BarChart3, visible: true },
    { id: 'WORKSPACE' as NavSection, label: 'Không gian của tôi', icon: LayoutDashboard, visible: true },
    { id: 'KANBAN' as NavSection, label: 'Bảng công việc', icon: Kanban, visible: true },
    { id: 'LIST' as NavSection, label: 'Danh sách công việc', icon: ListTodo, visible: true },
    { id: 'PROJECTS' as NavSection, label: 'Dự án', icon: FolderKanban, visible: true },
    { id: 'WORKLOGS' as NavSection, label: 'Nhật ký làm việc', icon: CalendarClock, visible: true },
    { id: 'STAFF_STATS' as NavSection, label: 'Thống kê công việc', icon: UserCheck, visible: true },
    {
      id: 'ADMIN' as NavSection,
      label: isAdminUser(currentUser) ? 'Quản trị phòng ban' : 'Cơ cấu & Nhân sự',
      icon: Settings,
      visible: canViewAdminSection(currentUser),
    },
  ].filter((item) => item.visible);

  const activeNavTitle =
    visibleNavItems.find((item) => item.id === activeNav)?.label ||
    SECTION_TITLES[activeNav];

  return (
    <div className="min-h-screen bg-slate-50 flex w-full overflow-x-clip">
      {/* Desktop Left Sidebar */}
      <aside
        className={`hidden lg:flex lg:flex-col lg:fixed lg:inset-y-0 bg-white border-r border-slate-200 z-30 transition-all duration-200 ${
          sidebarCollapsed ? 'lg:w-[72px]' : 'lg:w-64'
        }`}
      >
        <div
          className={`h-14 flex items-center border-b border-slate-200 ${
            sidebarCollapsed ? 'px-2 justify-center' : 'px-4 justify-between gap-2'
          }`}
        >
          {!sidebarCollapsed && (
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-blue-700 text-white flex items-center justify-center shrink-0">
                <Building2 className="w-4 h-4" />
              </div>
              <span className="text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap truncate">
                Quản Trị Công Việc
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            title={sidebarCollapsed ? 'Mở rộng thanh bên' : 'Thu nhỏ thanh bên'}
            aria-label={sidebarCollapsed ? 'Mở rộng thanh bên' : 'Thu nhỏ thanh bên'}
            className="w-8 h-8 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center transition-colors shrink-0"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        <nav
          aria-label="Menu chính"
          className={`flex-1 py-4 space-y-1 overflow-y-auto ${
            sidebarCollapsed ? 'px-2' : 'px-3'
          }`}
        >
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveNav(item.id)}
                title={sidebarCollapsed ? item.label : undefined}
                aria-label={item.label}
                className={`w-full flex items-center py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  sidebarCollapsed ? 'justify-center px-0' : 'gap-2.5 px-3'
                } ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!sidebarCollapsed && <span>{item.label}</span>}
              </button>
            );
          })}
        </nav>

        {sidebarCollapsed ? (
          <div
            className="p-3 border-t border-slate-200 flex items-center justify-center"
            title={`${currentUser.fullName} · ${currentUser.roles.map((r) => ROLE_LABELS[r]).join(' · ')}`}
          >
            <span className="px-1.5 py-1 rounded-md bg-slate-100 text-[11px] font-mono font-semibold text-slate-700 truncate max-w-full">
              {currentUser.employeeCode}
            </span>
          </div>
        ) : (
          <div className="p-4 border-t border-slate-200 text-xs space-y-1">
            <div className="font-semibold text-slate-900 truncate">{currentUser.fullName}</div>
            <div className="text-slate-500 truncate">
              {currentUser.roles.map((r) => ROLE_LABELS[r]).join(' · ')}
            </div>
          </div>
        )}
      </aside>

      {/* Mobile Drawer Sidebar */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-white h-full border-r border-slate-200 flex flex-col z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-lg bg-blue-700 text-white flex items-center justify-center shrink-0">
                  <Building2 className="w-4 h-4" />
                </div>
                <span className="text-sm font-bold tracking-tight text-slate-900 whitespace-nowrap truncate">
                  Quản Trị Công Việc
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-500 hover:text-slate-700"
                aria-label="Đóng menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav aria-label="Menu di động" className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const active = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-blue-50 text-blue-800'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200 text-xs space-y-1">
              <div className="font-semibold text-slate-900 truncate">{currentUser.fullName}</div>
              <div className="text-slate-500 truncate">
                {currentUser.roles.map((r) => ROLE_LABELS[r]).join(' · ')}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Shell */}
      <div
        className={`flex-1 flex flex-col min-w-0 transition-all duration-200 ${
          sidebarCollapsed ? 'lg:pl-[72px]' : 'lg:pl-64'
        }`}
      >
        {/* Top Header */}
        <header className="sticky top-0 z-20 h-14 bg-white/95 backdrop-blur-md border-b border-slate-200 px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden min-w-[44px] min-h-[44px] -ml-1.5 flex items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
              aria-label="Mở menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="hidden sm:inline text-slate-400 whitespace-nowrap truncate max-w-[260px]">
                Phòng Hành chính – Nghiệp vụ (DAMA2)
              </span>
              <span className="hidden sm:inline text-slate-300" aria-hidden="true">
                /
              </span>
              <h1 className="font-semibold text-slate-900 truncate text-sm sm:text-base">
                {activeNavTitle}
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
            <PWAInstallButton compactOnMobile />

            <NotificationBell
              permission={notifications.permission}
              enabled={notifications.enabled}
              items={notifications.items}
              unreadCount={notifications.unreadCount}
              onRequestPermission={notifications.requestPermission}
              onToggleEnabled={notifications.toggleEnabled}
              onSendTest={notifications.sendTestNotification}
              onMarkAllRead={notifications.markAllRead}
              onSelectNotification={(item) => {
                notifications.markRead(item.id);
                if (item.taskId) {
                  setSelectedTaskId(item.taskId);
                }
              }}
              onNotify={showToast}
            />

            <button
              type="button"
              onClick={() => {
                setEditingTask(null);
                setCreateTaskProjectId('');
                setCreateTaskOpen(true);
              }}
              className="inline-flex items-center justify-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 sm:px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              <span className="sm:hidden">Tạo / Giao</span>
              <span className="hidden sm:inline">Tạo / Giao việc</span>
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => setUserMenuOpen((v) => !v)}
                className="min-h-[38px] sm:min-h-0 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
              >
                {currentUser.employeeCode}
              </button>

              {userMenuOpen && (
                <div className="absolute right-0 mt-2 w-60 bg-white border border-slate-200 rounded-xl shadow-lg py-2 z-50">
                  <div className="px-4 py-2 border-b border-slate-100 text-xs">
                    <div className="font-semibold text-slate-900">{currentUser.fullName}</div>
                    <div className="font-mono text-slate-500 mt-0.5 truncate">
                      @{currentUser.username || currentUser.employeeCode}
                    </div>
                  </div>
                  {isInternalAuthEmail(auth.currentUser?.email) && (
                    <button
                      type="button"
                      onClick={() => {
                        setUserMenuOpen(false);
                        setChangePassOpen(true);
                      }}
                      className="w-full flex items-center gap-2 px-4 py-2.5 text-xs text-slate-700 hover:bg-slate-50 text-left"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      Đổi mật khẩu
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full flex items-center gap-2 px-4 py-2.5 text-xs text-red-700 hover:bg-red-50 text-left"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Đăng xuất
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 min-w-0 px-3 pt-4 pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] sm:px-6 sm:pt-6 sm:pb-[calc(6.5rem+env(safe-area-inset-bottom,0px))] lg:pb-8 max-w-[1440px] w-full mx-auto">
          {activeNav === 'DASHBOARD' && (
            <DashboardView
              currentUser={currentUser}
              tasks={visibleTasks}
              projects={visibleProjects}
              scopedUsers={scopedUsers}
              allUsers={users}
              groups={scopedGroups}
              workLogs={visibleWorkLogs}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onNavigateList={() => setActiveNav('LIST')}
              onNavigateAdmin={() => setActiveNav('ADMIN')}
              onNavigateProjects={() => setActiveNav('PROJECTS')}
              onCreateTask={() => {
                setEditingTask(null);
                setCreateTaskProjectId('');
                setCreateTaskOpen(true);
              }}
            />
          )}

          {activeNav === 'WORKSPACE' && (
            <MyWorkspaceView
              currentUser={currentUser}
              tasks={visibleTasks}
              users={users}
              groups={groups}
              projects={visibleProjects}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onCreateTask={() => {
                setEditingTask(null);
                setCreateTaskProjectId('');
                setCreateTaskOpen(true);
              }}
              onNotify={showToast}
            />
          )}

          {activeNav === 'KANBAN' && (
            <KanbanBoard
              tasks={visibleTasks.filter((t) => t.status !== 'HUY')}
              users={users}
              projects={visibleProjects}
              currentUser={currentUser}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onNotify={showToast}
            />
          )}

          {activeNav === 'LIST' && (
            <TaskListView
              tasks={visibleTasks}
              users={users}
              groups={groups}
              projects={visibleProjects}
              filterUsers={scopedUsers}
              filterGroups={scopedGroups}
              hideGroupFilter={false}
              hideAssigneeFilter={false}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onCreateTask={() => {
                setEditingTask(null);
                setCreateTaskProjectId('');
                setCreateTaskOpen(true);
              }}
            />
          )}

          {activeNav === 'PROJECTS' && (
            <ProjectsView
              currentUser={currentUser}
              projects={visibleProjects}
              tasks={visibleTasks}
              users={users}
              groups={groups}
              auditLogs={visibleAuditLogs}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onCreateTaskInProject={(prjId) => {
                setEditingTask(null);
                setCreateTaskProjectId(prjId);
                setCreateTaskOpen(true);
              }}
              onNotify={showToast}
            />
          )}

          {activeNav === 'WORKLOGS' && (
            <WorkLogsView
              currentUser={currentUser}
              users={users}
              tasks={visibleTasks}
              projects={visibleProjects}
              groups={scopedGroups}
              workLogs={visibleWorkLogs}
              unlocks={visibleUnlocks}
              config={config}
              onNotify={showToast}
            />
          )}

          {activeNav === 'STAFF_STATS' && (
            <StaffWorkStatsView
              currentUser={currentUser}
              scopedUsers={scopedUsers}
              allUsers={users}
              tasks={visibleTasks}
              projects={visibleProjects}
              groups={scopedGroups}
              workLogs={visibleWorkLogs}
              config={config}
              onSelectTask={(t) => setSelectedTaskId(t.id)}
              onNotify={showToast}
            />
          )}

          {activeNav === 'ADMIN' && canViewAdminSection(currentUser) && (
            <AdminView
              currentUser={currentUser}
              users={users}
              groups={groups}
              config={config}
              auditLogs={visibleAuditLogs}
              onNotify={showToast}
              onCurrentUserUpdated={(updated) => setCurrentUser(updated)}
              onSetSyncSuspended={setSyncSuspended}
              onRequireRelogin={handleRequireRelogin}
            />
          )}
        </main>
      </div>

      {/* Modals & Drawers */}
      <TaskDetailDrawer
        task={selectedTask}
        onClose={() => setSelectedTaskId(null)}
        currentUser={currentUser}
        users={users}
        groups={groups}
        projects={visibleProjects}
        allTasks={visibleTasks}
        onOpenEdit={(t) => {
          setEditingTask(t);
        }}
        onSelectTask={(t) => setSelectedTaskId(t.id)}
        onNotify={showToast}
      />

      {createTaskOpen && (
        <CreateTaskModal
          isOpen={createTaskOpen}
          onClose={() => {
            setCreateTaskOpen(false);
          }}
          currentUser={currentUser}
          users={users}
          groups={groups}
          projects={visibleProjects}
          defaultProjectId={createTaskProjectId}
          existingTaskCount={tasks.length}
          onSaved={showToast}
        />
      )}

      {editingTask && (
        <EditTaskModal
          task={editingTask}
          allTasks={visibleTasks}
          onClose={() => setEditingTask(null)}
          currentUser={currentUser}
          users={users}
          groups={groups}
          projects={visibleProjects}
          existingTaskCount={tasks.length}
          onSaved={showToast}
        />
      )}

      <ChangePasswordModal
        isOpen={changePassOpen}
        username={currentUser.username || ''}
        onClose={() => setChangePassOpen(false)}
        onSuccess={showToast}
      />

      {/* Mobile Fixed Bottom Horizontal Navigation (< lg) */}
      <nav
        aria-label="Menu ngang"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-30 bg-white/95 backdrop-blur-md border-t border-slate-200 pb-safe"
      >
        <div className="flex items-center h-14 px-1.5 gap-1 overflow-x-auto no-scrollbar">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={(e) => {
                  setActiveNav(item.id);
                  e.currentTarget.scrollIntoView({
                    behavior: 'smooth',
                    block: 'nearest',
                    inline: 'center',
                  });
                }}
                className={`flex flex-col items-center justify-center min-h-[44px] h-11 px-3 gap-0.5 rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-blue-50 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="text-[11px] font-medium leading-none whitespace-nowrap">
                  {item.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {toast && (
        <div className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] lg:bottom-5 left-3 right-3 sm:left-auto sm:right-5 z-50 flex items-center gap-2 px-4 py-2.5 bg-slate-900 text-white text-xs font-medium rounded-lg shadow-lg">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppContent />
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
