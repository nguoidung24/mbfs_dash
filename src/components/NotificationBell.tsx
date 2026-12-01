import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, BellRing, CheckCheck, Send } from 'lucide-react';
import {
  AppNotificationItem,
  BrowserNotificationPermission,
} from '../hooks/useAppNotifications';
import { formatTimestamp } from '../lib/time';

interface NotificationBellProps {
  permission: BrowserNotificationPermission;
  enabled: boolean;
  items: AppNotificationItem[];
  unreadCount: number;
  onRequestPermission: () => Promise<{
    permission: BrowserNotificationPermission;
    message: string;
  }>;
  onToggleEnabled: () => void;
  onSendTest: () => Promise<{
    permission: BrowserNotificationPermission;
    message: string;
  }>;
  onMarkAllRead: () => void;
  onSelectNotification: (item: AppNotificationItem) => void;
  onNotify: (msg: string) => void;
}

export const NotificationBell: React.FC<NotificationBellProps> = ({
  permission,
  enabled,
  items,
  unreadCount,
  onRequestPermission,
  onToggleEnabled,
  onSendTest,
  onMarkAllRead,
  onSelectNotification,
  onNotify,
}) => {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusHint, setStatusHint] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open]);

  async function handleEnableClick() {
    setBusy(true);
    setStatusHint('');
    try {
      const res = await onRequestPermission();
      if (res.permission === 'granted') {
        onNotify(res.message);
      } else {
        setStatusHint(res.message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTestClick() {
    setBusy(true);
    setStatusHint('');
    try {
      const res = await onSendTest();
      if (res.permission === 'granted') {
        onNotify(res.message);
      } else {
        setStatusHint(res.message);
      }
    } finally {
      setBusy(false);
    }
  }

  const isActive = permission === 'granted' && enabled;

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Thông báo ứng dụng"
        title={
          isActive
            ? 'Thông báo đang bật'
            : permission === 'denied'
            ? 'Thông báo đang bị chặn'
            : 'Bật thông báo ứng dụng'
        }
        className="relative min-w-[38px] min-h-[38px] sm:min-w-0 sm:min-h-0 p-2 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors flex items-center justify-center"
      >
        {isActive ? (
          <BellRing className="w-4 h-4 text-blue-700" />
        ) : permission === 'denied' || !enabled ? (
          <BellOff className="w-4 h-4 text-slate-400" />
        ) : (
          <Bell className="w-4 h-4" />
        )}

        {unreadCount > 0 ? (
          <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-red-600 text-white text-[10px] font-semibold flex items-center justify-center tabular-nums">
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        ) : permission === 'default' ? (
          <span
            className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-amber-500"
            aria-hidden="true"
          />
        ) : null}
      </button>

      {open && (
        <div className="fixed sm:absolute left-3 right-3 sm:left-auto sm:right-0 top-16 sm:top-auto sm:mt-2 sm:w-80 bg-white border border-slate-200 rounded-xl shadow-xl z-50 overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-900">
              Thông báo ứng dụng
            </span>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={onMarkAllRead}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700 hover:underline"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                Đánh dấu đã đọc
              </button>
            )}
          </div>

          <div className="px-4 py-3 bg-slate-50 border-b border-slate-100 space-y-2">
            {permission === 'unsupported' && (
              <p className="text-[11px] text-slate-600 leading-relaxed">
                Trình duyệt chưa hỗ trợ thông báo đẩy ở chế độ hiện tại. Trên iPhone/iPad, hãy dùng Safari &rarr; <strong>Thêm vào Màn hình chính</strong> rồi mở ứng dụng từ màn hình chính.
              </p>
            )}

            {permission === 'default' && (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Cho phép thông báo để nhận cảnh báo khi có công việc mới, kết quả duyệt hoặc nhắc Tạo/Giao việc lúc 17:30.
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleEnableClick}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                >
                  <BellRing className="w-3.5 h-3.5" />
                  Bật thông báo trên thiết bị
                </button>
              </div>
            )}

            {permission === 'denied' && (
              <p className="text-[11px] text-red-700 leading-relaxed">
                Thông báo đang bị chặn trong trình duyệt. Hãy bấm biểu tượng ổ khóa trên thanh địa chỉ và chuyển mục <strong>Thông báo</strong> sang <strong>Cho phép</strong>.
              </p>
            )}

            {permission === 'granted' && (
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={onToggleEnabled}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors ${
                    enabled
                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {enabled ? 'Đang bật thông báo đẩy' : 'Đang tạm tắt'}
                </button>
                <button
                  type="button"
                  disabled={busy || !enabled}
                  onClick={handleTestClick}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-blue-700 bg-white border border-blue-200 rounded-md hover:bg-blue-50 disabled:opacity-50"
                >
                  <Send className="w-3 h-3" />
                  Gửi thử
                </button>
              </div>
            )}

            {statusHint && (
              <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 leading-relaxed">
                {statusHint}
              </p>
            )}
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
            {items.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs text-slate-500">
                Chưa có thông báo mới trong phiên làm việc này.
              </div>
            ) : (
              items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    onSelectNotification(item);
                    setOpen(false);
                  }}
                  className={`w-full text-left px-4 py-2.5 hover:bg-slate-50 transition-colors space-y-0.5 ${
                    item.read ? 'bg-white' : 'bg-blue-50/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900 truncate">
                      {item.title}
                    </span>
                    {!item.read && (
                      <span className="w-2 h-2 rounded-full bg-blue-700 shrink-0" />
                    )}
                  </div>
                  <p className="text-xs text-slate-600 line-clamp-2">{item.body}</p>
                  <div className="text-[10px] text-slate-400 tabular-nums">
                    {formatTimestamp(item.createdAt)}
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
