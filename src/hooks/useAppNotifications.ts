import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Project,
  SystemConfig,
  TaskItem,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import { canReviewTask } from '../lib/rbac';
import {
  evaluateWorkCalendarDay,
  getDateStrFromTimestamp,
  getVietnamNowParts,
} from '../lib/time';

export type BrowserNotificationPermission =
  | 'default'
  | 'granted'
  | 'denied'
  | 'unsupported';

export interface AppNotificationItem {
  id: string;
  title: string;
  body: string;
  taskId?: string;
  createdAt: number;
  read: boolean;
}

const PREF_KEY = 'dama2_push_notifications_enabled';

function getInitialPermission(): BrowserNotificationPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

async function showSystemNotification(title: string, body: string, tag: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  const options: NotificationOptions = {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
  };

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, options);
        return;
      }
    }
    new Notification(title, options);
  } catch {
    // Ignore notification restrictions in embedded frames or locked browsers
  }
}

export function useAppNotifications(params: {
  currentUser: UserProfile | null;
  tasks: TaskItem[];
  projects: Project[];
  groups: WorkGroup[];
  config: SystemConfig | null;
}) {
  const { currentUser, tasks, projects, groups, config } = params;

  const [permission, setPermission] = useState<BrowserNotificationPermission>(
    getInitialPermission
  );
  const [enabled, setEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PREF_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [items, setItems] = useState<AppNotificationItem[]>([]);

  const initializedUserRef = useRef<string | null>(null);
  const taskSnapshotRef = useRef<
    Map<
      string,
      {
        status: TaskItem['status'];
        assigneeId: string;
        submissionStatus: TaskItem['submissionStatus'];
      }
    >
  >(new Map());

  useEffect(() => {
    setPermission(getInitialPermission());
  }, []);

  const pushNotification = useCallback(
    (payload: { title: string; body: string; taskId?: string; tag: string }) => {
      const entry: AppNotificationItem = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        title: payload.title,
        body: payload.body,
        taskId: payload.taskId,
        createdAt: Date.now(),
        read: false,
      };
      setItems((prev) => [entry, ...prev].slice(0, 25));

      if (enabled && permission === 'granted') {
        void showSystemNotification(payload.title, payload.body, payload.tag);
      }
    },
    [enabled, permission]
  );

  const requestPermission = useCallback(async (): Promise<{
    permission: BrowserNotificationPermission;
    message: string;
  }> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setPermission('unsupported');
      return {
        permission: 'unsupported',
        message:
          'Trình duyệt này chưa hỗ trợ thông báo web. Trên iPhone/iPad, hãy "Thêm vào Màn hình chính" rồi mở ứng dụng từ màn hình chính.',
      };
    }

    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result === 'granted') {
        setEnabled(true);
        try {
          localStorage.setItem(PREF_KEY, '1');
        } catch {
          // ignore
        }
        await showSystemNotification(
          'Đã bật thông báo',
          'Bạn sẽ nhận được thông báo khi có công việc mới, kết quả duyệt hoặc nhắc Tạo/Giao việc lúc 17:30.',
          'dama2-welcome'
        );
        return { permission: result, message: 'Đã bật thông báo trên thiết bị này.' };
      }
      if (result === 'denied') {
        return {
          permission: result,
          message:
            'Quyền thông báo đang bị chặn trong trình duyệt. Vui lòng cho phép Thông báo trong phần cài đặt trang web.',
        };
      }
      return {
        permission: result,
        message: 'Bạn chưa cấp quyền thông báo cho ứng dụng.',
      };
    } catch {
      return {
        permission: getInitialPermission(),
        message:
          'Không thể xin quyền thông báo trong khung xem trước. Hãy mở liên kết ứng dụng trực tiếp trên trình duyệt hoặc cài đặt PWA.',
      };
    }
  }, []);

  const toggleEnabled = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PREF_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const sendTestNotification = useCallback(async () => {
    if (permission !== 'granted') {
      return requestPermission();
    }
    const title = 'Thông báo thử — Quản Trị Công Việc';
    const body = 'Hệ thống thông báo PWA đang hoạt động bình thường trên thiết bị của bạn.';
    pushNotification({
      title,
      body,
      tag: `dama2-test-${Date.now()}`,
    });
    return { permission, message: 'Đã gửi thông báo thử.' };
  }, [permission, pushNotification, requestPermission]);

  const markAllRead = useCallback(() => {
    setItems((prev) => prev.map((it) => ({ ...it, read: true })));
  }, []);

  const markRead = useCallback((id: string) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, read: true } : it)));
  }, []);

  // Watch real-time Firestore task updates
  useEffect(() => {
    if (!currentUser) {
      initializedUserRef.current = null;
      taskSnapshotRef.current.clear();
      setItems([]);
      return;
    }

    if (initializedUserRef.current !== currentUser.uid) {
      if (tasks.length === 0) return;
      const seed = new Map<
        string,
        {
          status: TaskItem['status'];
          assigneeId: string;
          submissionStatus: TaskItem['submissionStatus'];
        }
      >();
      for (const t of tasks) {
        seed.set(t.id, {
          status: t.status,
          assigneeId: t.assigneeId,
          submissionStatus: t.submissionStatus,
        });
      }
      taskSnapshotRef.current = seed;
      initializedUserRef.current = currentUser.uid;
      return;
    }

    const prevMap = taskSnapshotRef.current;
    const nextMap = new Map<
      string,
      {
        status: TaskItem['status'];
        assigneeId: string;
        submissionStatus: TaskItem['submissionStatus'];
      }
    >();

    for (const t of tasks) {
      const prev = prevMap.get(t.id);
      nextMap.set(t.id, {
        status: t.status,
        assigneeId: t.assigneeId,
        submissionStatus: t.submissionStatus,
      });

      if (!prev) {
        if (t.assigneeId === currentUser.uid && t.creatorId !== currentUser.uid && t.status !== 'HUY') {
          pushNotification({
            title: 'Công việc mới được giao',
            body: `${t.code} · ${t.title}`,
            taskId: t.id,
            tag: `task-new-${t.id}`,
          });
        } else if (
          (t.status === 'CHO_XAC_NHAN' || t.status === 'HUY_CHO_XAC_NHAN') &&
          t.assigneeId !== currentUser.uid &&
          canReviewTask(currentUser, t, projects, groups)
        ) {
          pushNotification({
            title:
              t.status === 'HUY_CHO_XAC_NHAN'
                ? 'Có đề nghị hủy bỏ chờ duyệt'
                : 'Có công việc đã nộp chờ xác nhận',
            body: `${t.code} · ${t.title}`,
            taskId: t.id,
            tag: `task-review-${t.id}-${t.status}`,
          });
        }
        continue;
      }

      if (prev.assigneeId !== t.assigneeId && t.assigneeId === currentUser.uid && t.status !== 'HUY') {
        pushNotification({
          title: 'Bạn vừa được chuyển giao công việc',
          body: `${t.code} · ${t.title}`,
          taskId: t.id,
          tag: `task-assign-${t.id}`,
        });
      }

      if (prev.status !== t.status) {
        if (
          (t.status === 'CHO_XAC_NHAN' || t.status === 'HUY_CHO_XAC_NHAN') &&
          t.assigneeId !== currentUser.uid &&
          canReviewTask(currentUser, t, projects, groups)
        ) {
          pushNotification({
            title:
              t.status === 'HUY_CHO_XAC_NHAN'
                ? 'Có đề nghị hủy bỏ chờ duyệt'
                : 'Có công việc đã nộp chờ xác nhận',
            body: `${t.code} · ${t.title}`,
            taskId: t.id,
            tag: `task-review-${t.id}-${t.status}`,
          });
        } else if (t.assigneeId === currentUser.uid) {
          if (t.status === 'HOAN_THANH') {
            pushNotification({
              title: 'Công việc đã được xác nhận hoàn thành',
              body: `${t.code} · ${t.title}`,
              taskId: t.id,
              tag: `task-done-${t.id}`,
            });
          } else if (t.status === 'CHUA_HOAN_THANH' && prev.status === 'CHO_XAC_NHAN') {
            pushNotification({
              title: 'Công việc bị trả lại để chỉnh sửa',
              body: `${t.code} · ${t.title}${t.reviewNote ? ` — "${t.reviewNote}"` : ''}`,
              taskId: t.id,
              tag: `task-reject-${t.id}`,
            });
          } else if (t.status === 'HUY' && prev.status === 'HUY_CHO_XAC_NHAN') {
            pushNotification({
              title: 'Đề nghị hủy công việc đã được duyệt',
              body: `${t.code} · ${t.title}`,
              taskId: t.id,
              tag: `task-cancel-${t.id}`,
            });
          }
        }
      }
    }

    taskSnapshotRef.current = nextMap;
  }, [tasks, currentUser, projects, groups, pushNotification]);

  // Daily 17:30 reminder when account has not created/assigned any task today
  useEffect(() => {
    if (!currentUser) return;

    const checkReminder = () => {
      const { dateStr, hour, minute } = getVietnamNowParts();
      const calDay = evaluateWorkCalendarDay(dateStr, config);
      if (!calDay.isWorkingDay) return;

      const reminderHour = config?.reminderHour ?? 17;
      const reminderMinute = config?.reminderMinute ?? 30;
      const lockHour = config?.lockHour ?? 23;
      const lockMinute = config?.lockMinute ?? 59;

      const nowTotal = hour * 60 + minute;
      const reminderTotal = reminderHour * 60 + reminderMinute;
      const lockTotal = lockHour * 60 + lockMinute;
      if (nowTotal < reminderTotal || nowTotal > lockTotal) return;

      const hasCreatedTaskToday = tasks.some((t) => {
        if (t.creatorId !== currentUser.uid) return false;
        const createdDate = getDateStrFromTimestamp(t.createdAt);
        if (createdDate) return createdDate === dateStr;
        return !t.createdAt;
      });
      if (hasCreatedTaskToday) return;

      const storageKey = `dama2_task_create_reminded_${currentUser.uid}_${dateStr}`;
      try {
        if (localStorage.getItem(storageKey) === '1') return;
        localStorage.setItem(storageKey, '1');
      } catch {
        // ignore
      }

      const reminderLabel = `${String(reminderHour).padStart(2, '0')}:${String(
        reminderMinute
      ).padStart(2, '0')}`;

      pushNotification({
        title: 'Nhắc nhở Tạo/Giao việc hôm nay',
        body: `Đã đến ${reminderLabel} nhưng tài khoản của bạn chưa có Tạo/Giao việc nào trong ngày hôm nay (${dateStr}). Vui lòng Tạo/Giao việc trong ngày.`,
        tag: `task-create-reminder-${dateStr}`,
      });
    };

    const initialTimer = window.setTimeout(checkReminder, 2500);
    const timer = window.setInterval(checkReminder, 30000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
    };
  }, [currentUser, config, tasks, pushNotification]);

  const unreadCount = items.filter((it) => !it.read).length;

  return {
    permission,
    enabled,
    items,
    unreadCount,
    requestPermission,
    toggleEnabled,
    sendTestNotification,
    markAllRead,
    markRead,
  };
}
