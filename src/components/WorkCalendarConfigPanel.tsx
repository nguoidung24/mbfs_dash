import React, { useEffect, useMemo, useState } from 'react';
import {
  CalendarCheck2,
  CalendarOff,
  ChevronLeft,
  ChevronRight,
  Plus,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';
import { SystemConfig, UserProfile } from '../types/domain';
import { saveWorkCalendarConfig } from '../lib/firestoreService';
import { canConfigureWorkCalendar, hasRole, isAdminUser } from '../lib/rbac';
import {
  buildMonthCalendarGrid,
  DEFAULT_WORKING_WEEKDAYS,
  evaluateWorkCalendarDay,
  formatDisplayDate,
  getNormalizedWorkingWeekdays,
  getVietnamNowParts,
  WEEKDAY_OPTIONS,
} from '../lib/time';

interface WorkCalendarConfigPanelProps {
  currentUser: UserProfile;
  users: UserProfile[];
  config: SystemConfig | null;
  onNotify: (msg: string) => void;
  onSaved?: () => void;
}

export function WorkCalendarConfigPanel({
  currentUser,
  users,
  config,
  onNotify,
  onSaved,
}: WorkCalendarConfigPanelProps) {
  const canEdit = canConfigureWorkCalendar(currentUser);
  const canTogglePastTaskDates = isAdminUser(currentUser) || hasRole(currentUser, 'TRUONG_PHONG');
  const { dateStr: todayStr } = getVietnamNowParts();
  const [todayYear, todayMonth] = todayStr.split('-').map(Number);

  const [workingWeekdays, setWorkingWeekdays] = useState<number[]>(() =>
    getNormalizedWorkingWeekdays(config)
  );
  const [holidays, setHolidays] = useState<string[]>(() =>
    [...(config?.holidays || [])].sort()
  );
  const [extraWorkingDates, setExtraWorkingDates] = useState<string[]>(() =>
    [...(config?.extraWorkingDates || [])].sort()
  );
  const [allowPastTaskDates, setAllowPastTaskDates] = useState<boolean>(() =>
    Boolean(config?.allowPastTaskDates)
  );
  const [togglingPastDates, setTogglingPastDates] = useState(false);

  const [viewYear, setViewYear] = useState(todayYear);
  const [viewMonth0, setViewMonth0] = useState(todayMonth - 1);
  const [clickMode, setClickMode] = useState<'HOLIDAY' | 'MAKEUP'>('HOLIDAY');
  const [quickDate, setQuickDate] = useState(todayStr);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setWorkingWeekdays(getNormalizedWorkingWeekdays(config));
    setHolidays([...(config?.holidays || [])].sort());
    setExtraWorkingDates([...(config?.extraWorkingDates || [])].sort());
    setAllowPastTaskDates(Boolean(config?.allowPastTaskDates));
  }, [config]);

  const draftConfig: SystemConfig = useMemo(
    () => ({
      lockHour: config?.lockHour ?? 23,
      lockMinute: config?.lockMinute ?? 59,
      reminderHour: config?.reminderHour ?? 17,
      reminderMinute: config?.reminderMinute ?? 30,
      timezone: config?.timezone || 'Asia/Ho_Chi_Minh',
      defaultLabels: config?.defaultLabels || [],
      workingWeekdays,
      holidays,
      extraWorkingDates,
      allowPastTaskDates,
    }),
    [config, workingWeekdays, holidays, extraWorkingDates, allowPastTaskDates]
  );

  const calendarCells = useMemo(
    () => buildMonthCalendarGrid(viewYear, viewMonth0),
    [viewYear, viewMonth0]
  );

  function prevMonth() {
    if (viewMonth0 === 0) {
      setViewYear((y) => y - 1);
      setViewMonth0(11);
    } else {
      setViewMonth0((m) => m - 1);
    }
  }

  function nextMonth() {
    if (viewMonth0 === 11) {
      setViewYear((y) => y + 1);
      setViewMonth0(0);
    } else {
      setViewMonth0((m) => m + 1);
    }
  }

  function toggleWeekday(isoDay: number) {
    if (!canEdit) return;
    setWorkingWeekdays((prev) =>
      prev.includes(isoDay)
        ? prev.filter((d) => d !== isoDay)
        : [...prev, isoDay].sort((a, b) => a - b)
    );
  }

  function resetDefaultMonFri() {
    if (!canEdit) return;
    setWorkingWeekdays([...DEFAULT_WORKING_WEEKDAYS]);
  }

  function toggleDateMark(dateStr: string, mode: 'HOLIDAY' | 'MAKEUP') {
    if (!canEdit || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
    setError('');

    if (mode === 'HOLIDAY') {
      if (holidays.includes(dateStr)) {
        setHolidays((prev) => prev.filter((d) => d !== dateStr));
      } else {
        if (holidays.length >= 120) {
          setError('Tối đa 120 ngày nghỉ riêng trong cấu hình.');
          return;
        }
        setHolidays((prev) => [...prev, dateStr].sort());
        setExtraWorkingDates((prev) => prev.filter((d) => d !== dateStr));
      }
      return;
    }

    // MAKEUP
    if (extraWorkingDates.includes(dateStr)) {
      setExtraWorkingDates((prev) => prev.filter((d) => d !== dateStr));
    } else {
      if (extraWorkingDates.length >= 120) {
        setError('Tối đa 120 ngày làm bù trong cấu hình.');
        return;
      }
      setExtraWorkingDates((prev) => [...prev, dateStr].sort());
      setHolidays((prev) => prev.filter((d) => d !== dateStr));
    }
  }

  async function handleToggleAllowPastTaskDates(nextValue: boolean) {
    if (!canTogglePastTaskDates || togglingPastDates) return;
    setError('');
    setAllowPastTaskDates(nextValue);
    setTogglingPastDates(true);
    try {
      await saveWorkCalendarConfig({
        workingWeekdays,
        holidays,
        extraWorkingDates,
        allowPastTaskDates: nextValue,
        actor: currentUser,
        allUsers: users,
      });
      onNotify(
        nextValue
          ? 'Đã bật "Đồng ý cho tạo việc trong quá khứ".'
          : 'Đã tắt chế độ tạo việc trong quá khứ.'
      );
      onSaved?.();
    } catch (err) {
      setAllowPastTaskDates(!nextValue);
      setError(
        err instanceof Error
          ? err.message
          : 'Không thể cập nhật tùy chọn tạo việc trong quá khứ.'
      );
    } finally {
      setTogglingPastDates(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canEdit) return;
    setError('');
    setSaving(true);
    try {
      await saveWorkCalendarConfig({
        workingWeekdays,
        holidays,
        extraWorkingDates,
        allowPastTaskDates: canTogglePastTaskDates ? allowPastTaskDates : undefined,
        actor: currentUser,
        allUsers: users,
      });
      onNotify('Đã lưu cấu hình ngày làm việc & ngày nghỉ của phòng ban.');
      onSaved?.();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Không thể lưu cấu hình ngày làm việc & ngày nghỉ.'
      );
    } finally {
      setSaving(false);
    }
  }

  const monthStats = useMemo(() => {
    let working = 0;
    let off = 0;
    for (const cell of calendarCells) {
      if (!cell) continue;
      const info = evaluateWorkCalendarDay(cell, draftConfig);
      if (info.isWorkingDay) working += 1;
      else off += 1;
    }
    return { working, off };
  }, [calendarCells, draftConfig]);

  return (
    <form onSubmit={handleSave} className="space-y-5">
      {!canEdit && (
        <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
          Chỉ <strong>Trưởng phòng</strong> và <strong>Quản trị hệ thống</strong> mới có quyền chỉnh sửa ngày làm việc và ngày nghỉ. Bạn đang xem ở chế độ chỉ đọc.
        </div>
      )}

      {error && (
        <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
          {error}
        </div>
      )}

      {/* 0. Policy: Allow past dates when creating/assigning tasks */}
      <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/70 space-y-2">
        <label
          className={`flex items-start gap-3 ${
            canTogglePastTaskDates ? 'cursor-pointer' : 'cursor-not-allowed opacity-75'
          }`}
        >
          <input
            type="checkbox"
            checked={allowPastTaskDates}
            disabled={!canTogglePastTaskDates || togglingPastDates}
            onChange={(e) => handleToggleAllowPastTaskDates(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-700 disabled:cursor-not-allowed"
          />
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-slate-900">
              Đồng ý cho tạo việc trong quá khứ
            </div>
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Mặc định khi Tạo/Giao việc không được chọn ngày trong quá khứ và sang ngày hôm sau không tạo được việc cho ngày hôm trước. Chỉ{' '}
              <strong>Trưởng phòng</strong> hoặc <strong>Quản trị hệ thống</strong> mới có quyền bật/tắt tùy chọn này.
            </p>
          </div>
        </label>
      </div>

      {/* 1. Working weekdays */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-slate-900">
              Ngày làm việc mặc định trong tuần
            </h4>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Mặc định phòng ban làm việc từ Thứ 2 đến Thứ 6; các ngày bỏ chọn là ngày nghỉ tuần.
            </p>
          </div>
          {canEdit && (
            <button
              type="button"
              onClick={resetDefaultMonFri}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              Mặc định T2–T6
            </button>
          )}
        </div>

        <div className="grid grid-cols-4 sm:grid-cols-7 gap-2">
          {WEEKDAY_OPTIONS.map((opt) => {
            const active = workingWeekdays.includes(opt.isoDay);
            return (
              <button
                key={opt.isoDay}
                type="button"
                disabled={!canEdit}
                onClick={() => toggleWeekday(opt.isoDay)}
                className={`px-2.5 py-2 rounded-lg border text-xs font-medium transition-colors text-center ${
                  active
                    ? 'bg-blue-50 border-blue-700 text-blue-900'
                    : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
                } disabled:cursor-not-allowed`}
              >
                <div>{opt.label}</div>
                <div className="text-[10px] font-normal mt-0.5">
                  {active ? 'Làm việc' : 'Nghỉ tuần'}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Interactive Month Calendar for Holidays & Make-up Workdays */}
      <div className="border-t border-slate-200 pt-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div>
            <h4 className="text-xs font-semibold text-slate-900">
              Lịch ngày nghỉ lễ &amp; ngày làm việc bổ sung (Làm bù)
            </h4>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Chọn chế độ bên dưới rồi bấm vào ngày trên lịch để đánh dấu hoặc bỏ đánh dấu.
            </p>
          </div>

          {canEdit && (
            <div className="inline-flex p-1 bg-slate-100 rounded-lg gap-1 self-start">
              <button
                type="button"
                onClick={() => setClickMode('HOLIDAY')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded whitespace-nowrap ${
                  clickMode === 'HOLIDAY'
                    ? 'bg-white text-red-700 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <CalendarOff className="w-3.5 h-3.5" />
                Đánh dấu Ngày nghỉ
              </button>
              <button
                type="button"
                onClick={() => setClickMode('MAKEUP')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded whitespace-nowrap ${
                  clickMode === 'MAKEUP'
                    ? 'bg-white text-emerald-700 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <CalendarCheck2 className="w-3.5 h-3.5" />
                Đánh dấu Làm bù
              </button>
            </div>
          )}
        </div>

        {/* Month Navigation + Legend */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={prevMonth}
              className="p-1.5 rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              aria-label="Tháng trước"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs font-semibold text-slate-900 min-w-[110px] text-center tabular-nums">
              Tháng {String(viewMonth0 + 1).padStart(2, '0')}/{viewYear}
            </span>
            <button
              type="button"
              onClick={nextMonth}
              className="p-1.5 rounded-md border border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              aria-label="Tháng sau"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <div className="text-[11px] text-slate-600 tabular-nums">
            <strong className="text-slate-900">{monthStats.working}</strong> ngày làm việc
            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
            <strong className="text-slate-900">{monthStats.off}</strong> ngày nghỉ
          </div>
        </div>

        {/* 7-column Mon..Sun Calendar */}
        <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
          <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500 text-center">
            {WEEKDAY_OPTIONS.map((w) => (
              <div key={w.isoDay} className="py-2">
                {w.shortLabel}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 divide-x divide-y divide-slate-100">
            {calendarCells.map((dateStr, idx) => {
              if (!dateStr) {
                return <div key={`empty-${idx}`} className="min-h-[52px] bg-slate-50/40" />;
              }
              const info = evaluateWorkCalendarDay(dateStr, draftConfig);
              const dayNum = dateStr.slice(8);
              const isToday = dateStr === todayStr;

              const cellStyle =
                info.type === 'HOLIDAY'
                  ? 'bg-red-50/80 text-red-900 hover:bg-red-100/80'
                  : info.type === 'MAKEUP_WORKDAY'
                  ? 'bg-emerald-50/80 text-emerald-900 hover:bg-emerald-100/80'
                  : info.type === 'WEEKLY_OFF'
                  ? 'bg-slate-50 text-slate-400 hover:bg-slate-100'
                  : 'bg-white text-slate-900 hover:bg-blue-50/50';

              return (
                <button
                  key={dateStr}
                  type="button"
                  disabled={!canEdit}
                  onClick={() => toggleDateMark(dateStr, clickMode)}
                  className={`min-h-[52px] p-1.5 text-left flex flex-col justify-between transition-colors ${cellStyle} disabled:cursor-default`}
                >
                  <div className="flex items-center justify-between w-full">
                    <span
                      className={`text-xs font-mono tabular-nums ${
                        isToday ? 'font-bold text-blue-700 underline underline-offset-2' : 'font-medium'
                      }`}
                    >
                      {dayNum}
                    </span>
                  </div>
                  <div className="text-[10px] leading-tight truncate">
                    {info.type === 'HOLIDAY' && (
                      <span className="font-medium text-red-700">Nghỉ lễ/riêng</span>
                    )}
                    {info.type === 'MAKEUP_WORKDAY' && (
                      <span className="font-medium text-emerald-700">Làm bù</span>
                    )}
                    {info.type === 'WEEKLY_OFF' && <span>Nghỉ tuần</span>}
                    {info.type === 'WORKING_DAY' && (
                      <span className="hidden sm:inline text-slate-400">Làm việc</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Quick add specific date */}
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input
              type="date"
              value={quickDate}
              onChange={(e) => setQuickDate(e.target.value)}
              className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg tabular-nums"
            />
            <button
              type="button"
              onClick={() => toggleDateMark(quickDate, 'HOLIDAY')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              {holidays.includes(quickDate) ? 'Bỏ ngày nghỉ này' : 'Thêm ngày nghỉ'}
            </button>
            <button
              type="button"
              onClick={() => toggleDateMark(quickDate, 'MAKEUP')}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              {extraWorkingDates.includes(quickDate) ? 'Bỏ làm bù ngày này' : 'Thêm ngày làm bù'}
            </button>
          </div>
        )}

        {/* Lists of configured overrides */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
          <div className="border border-slate-200 rounded-lg p-3 space-y-2 bg-slate-50/50">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
              <span>Ngày nghỉ lễ / nghỉ riêng ({holidays.length})</span>
              {canEdit && holidays.length > 0 && (
                <button
                  type="button"
                  onClick={() => setHolidays([])}
                  className="text-[11px] font-medium text-red-700 hover:underline"
                >
                  Xóa hết
                </button>
              )}
            </div>
            {holidays.length === 0 ? (
              <p className="text-[11px] text-slate-500">Chưa đánh dấu ngày nghỉ riêng nào.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                {holidays.map((d) => (
                  <span
                    key={d}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono bg-white border border-red-200 text-red-800 rounded"
                  >
                    {formatDisplayDate(d)}
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => setHolidays((prev) => prev.filter((x) => x !== d))}
                        className="text-red-500 hover:text-red-800"
                        aria-label={`Bỏ ngày nghỉ ${d}`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="border border-slate-200 rounded-lg p-3 space-y-2 bg-slate-50/50">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
              <span>Ngày làm việc bổ sung / làm bù ({extraWorkingDates.length})</span>
              {canEdit && extraWorkingDates.length > 0 && (
                <button
                  type="button"
                  onClick={() => setExtraWorkingDates([])}
                  className="text-[11px] font-medium text-slate-600 hover:underline"
                >
                  Xóa hết
                </button>
              )}
            </div>
            {extraWorkingDates.length === 0 ? (
              <p className="text-[11px] text-slate-500">Chưa có ngày làm bù cuối tuần nào.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                {extraWorkingDates.map((d) => (
                  <span
                    key={d}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono bg-white border border-emerald-200 text-emerald-800 rounded"
                  >
                    {formatDisplayDate(d)}
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() =>
                          setExtraWorkingDates((prev) => prev.filter((x) => x !== d))
                        }
                        className="text-emerald-600 hover:text-emerald-900"
                        aria-label={`Bỏ làm bù ${d}`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {canEdit && (
        <div className="flex justify-end pt-2 border-t border-slate-200">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Đang lưu...' : 'Lưu lịch ngày làm việc & nghỉ'}
          </button>
        </div>
      )}
    </form>
  );
}
