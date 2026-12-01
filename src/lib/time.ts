import { EffectiveTaskStatus, SystemConfig, TaskItem, UserProfile, WorkLogUnlock } from '../types/domain';

const VN_TZ = 'Asia/Ho_Chi_Minh';

export function getVietnamNowParts(): {
  dateStr: string;
  dateNum: number;
  hour: number;
  minute: number;
} {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const dateNum = Number(`${map.year}${map.month}${map.day}`);
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  return { dateStr, dateNum, hour, minute };
}

export function dateStrToNum(dateStr: string): number {
  return Number(dateStr.replace(/-/g, ''));
}

export function formatDisplayDate(dateStr?: string): string {
  if (!dateStr) return '—';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function formatTimestamp(ts: unknown): string {
  if (!ts) return 'Vừa xong';
  let date: Date | null = null;
  if (typeof ts === 'object' && ts !== null && 'toDate' in ts && typeof (ts as { toDate: () => Date }).toDate === 'function') {
    date = (ts as { toDate: () => Date }).toDate();
  } else if (ts instanceof Date) {
    date = ts;
  } else if (typeof ts === 'string' || typeof ts === 'number') {
    date = new Date(ts);
  }
  if (!date || Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: VN_TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function isTaskOverdue(task: TaskItem, todayStr?: string): boolean {
  if (!task.dueDate) return false;
  if (
    task.status === 'HOAN_THANH' ||
    task.status === 'HUY' ||
    task.status === 'HUY_CHO_XAC_NHAN'
  ) {
    return false;
  }
  const today = todayStr || getVietnamNowParts().dateStr;
  return task.dueDate < today;
}

export function getEffectiveTaskStatus(
  task: TaskItem,
  todayStr?: string
): EffectiveTaskStatus {
  if (task.status === 'HOAN_THANH') return 'HOAN_THANH';
  if (task.status === 'HUY') return 'HUY';
  if (task.status === 'HUY_CHO_XAC_NHAN') return 'HUY_CHO_XAC_NHAN';
  if (task.status === 'CHO_XAC_NHAN') return 'CHO_XAC_NHAN';
  if (task.status === 'TAM_HOAN') return 'TAM_HOAN';
  if (task.status === 'CHUA_HOAN_THANH') return 'CHUA_HOAN_THANH';

  const today = todayStr || getVietnamNowParts().dateStr;
  if (task.startDate && today < task.startDate) {
    return 'CHUA_BAT_DAU';
  }
  if (task.dueDate && today > task.dueDate) {
    return 'QUA_HAN';
  }
  return 'DANG_THUC_HIEN';
}

export function getTaskStatusDetail(
  task: TaskItem,
  users: UserProfile[] = [],
  todayStr?: string
): string {
  const today = todayStr || getVietnamNowParts().dateStr;
  const eff = getEffectiveTaskStatus(task, today);
  const reviewerName =
    users.find((u) => u.uid === task.reviewerId)?.fullName || 'người xác nhận';

  switch (eff) {
    case 'CHUA_BAT_DAU':
      return `Bắt đầu từ ${formatDisplayDate(task.startDate)}${
        task.dueDate ? ` · Hạn ${formatDisplayDate(task.dueDate)}` : ''
      }`;
    case 'DANG_THUC_HIEN':
      return `${task.startDate ? formatDisplayDate(task.startDate) : '—'} → ${
        task.dueDate ? formatDisplayDate(task.dueDate) : 'Không giới hạn'
      }`;
    case 'QUA_HAN':
      return `Đã quá hạn hoàn thành (hạn ${formatDisplayDate(task.dueDate)})`;
    case 'CHO_XAC_NHAN': {
      const duePart =
        task.dueDate && today > task.dueDate
          ? ` (quá hạn ${formatDisplayDate(task.dueDate)})`
          : '';
      return `Đã nộp chờ ${reviewerName} xác nhận${duePart}${
        task.submissionNote ? ` — "${task.submissionNote}"` : ''
      }`;
    }
    case 'HOAN_THANH':
      return `Đã xác nhận hoàn thành bởi ${reviewerName}${
        task.reviewNote ? ` — "${task.reviewNote}"` : ''
      }`;
    case 'HUY_CHO_XAC_NHAN':
      return `Đang chờ ${reviewerName} xác nhận hủy bỏ${
        task.reviewNote ? ` — Lý do: "${task.reviewNote}"` : ''
      }`;
    case 'HUY':
      return `Đã hủy bỏ (thống kê đến ${formatDisplayDate(
        getTaskEffectiveEndDate(task)
      )})${task.reviewNote ? ` — "${task.reviewNote}"` : ''}`;
    case 'CHUA_HOAN_THANH':
      return `Yêu cầu làm lại${task.reviewNote ? ` — "${task.reviewNote}"` : ''}${
        task.dueDate && today > task.dueDate ? ' · Quá hạn' : ''
      }`;
    case 'TAM_HOAN':
      return `Đang tạm hoãn${
        task.dueDate ? ` · Hạn ${formatDisplayDate(task.dueDate)}` : ''
      }`;
  }
}

export interface WorkLogDateAccess {
  canEdit: boolean;
  reason: string;
  state: 'OPEN_TODAY' | 'UNLOCKED' | 'LOCKED_PAST' | 'LOCKED_AFTER_HOURS' | 'BLOCKED_FUTURE';
}

export function evaluateWorkLogDateAccess(
  targetUserId: string,
  workDate: string,
  config: SystemConfig | null,
  unlocks: WorkLogUnlock[],
  isAdminUser: boolean
): WorkLogDateAccess {
  const { dateStr: todayStr, hour, minute } = getVietnamNowParts();
  const lockHour = config?.lockHour ?? 23;
  const lockMinute = config?.lockMinute ?? 59;

  if (workDate > todayStr) {
    return {
      canEdit: false,
      state: 'BLOCKED_FUTURE',
      reason: 'Không được phép ghi nhật ký công việc cho ngày tương lai.',
    };
  }

  const hasUnlock = unlocks.some(
    (u) => u.userId === targetUserId && u.workDate === workDate
  );

  if (workDate < todayStr) {
    if (hasUnlock) {
      return {
        canEdit: true,
        state: 'UNLOCKED',
        reason: 'Ngày này đã được cấp trên mở khóa bổ sung.',
      };
    }
    if (isAdminUser) {
      return {
        canEdit: true,
        state: 'UNLOCKED',
        reason: 'Quản trị viên có quyền điều chỉnh dữ liệu.',
      };
    }
    return {
      canEdit: false,
      state: 'LOCKED_PAST',
      reason: `Ngày ${formatDisplayDate(workDate)} đã khóa sau ${String(lockHour).padStart(2, '0')}:${String(lockMinute).padStart(2, '0')}. Cần Admin hoặc Trưởng/Phó phòng mở khóa.`,
    };
  }

  // workDate === todayStr
  const pastLockTime = hour > lockHour || (hour === lockHour && minute > lockMinute);
  if (pastLockTime) {
    if (hasUnlock || isAdminUser) {
      return {
        canEdit: true,
        state: 'UNLOCKED',
        reason: 'Đã mở khóa ghi nhận sau giờ khóa ngày.',
      };
    }
    return {
      canEdit: false,
      state: 'LOCKED_AFTER_HOURS',
      reason: `Đã quá giờ khóa ngày (${String(lockHour).padStart(2, '0')}:${String(lockMinute).padStart(2, '0')} UTC+7).`,
    };
  }

  return {
    canEdit: true,
    state: 'OPEN_TODAY',
    reason: `Đang mở ghi nhận đến ${String(lockHour).padStart(2, '0')}:${String(lockMinute).padStart(2, '0')} giờ Việt Nam.`,
  };
}

export function getMonthDates(year: number, monthIndex0: number): string[] {
  const dates: string[] = [];
  const d = new Date(year, monthIndex0, 1);
  while (d.getMonth() === monthIndex0) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
    d.setDate(d.getDate() + 1);
  }
  return dates;
}

export function getCurrentWeekDates(referenceDateStr?: string): string[] {
  const base = referenceDateStr ? new Date(`${referenceDateStr}T12:00:00`) : new Date();
  const day = base.getDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const monday = new Date(base);
  monday.setDate(base.getDate() + diffToMonday);
  const res: string[] = [];
  for (let i = 0; i < 7; i++) {
    const cur = new Date(monday);
    cur.setDate(monday.getDate() + i);
    const yyyy = cur.getFullYear();
    const mm = String(cur.getMonth() + 1).padStart(2, '0');
    const dd = String(cur.getDate()).padStart(2, '0');
    res.push(`${yyyy}-${mm}-${dd}`);
  }
  return res;
}

export function getDateStrFromTimestamp(ts: unknown): string {
  if (!ts) return '';
  let date: Date | null = null;
  if (
    typeof ts === 'object' &&
    ts !== null &&
    'toDate' in ts &&
    typeof (ts as { toDate: () => Date }).toDate === 'function'
  ) {
    date = (ts as { toDate: () => Date }).toDate();
  } else if (ts instanceof Date) {
    date = ts;
  } else if (typeof ts === 'string' || typeof ts === 'number') {
    date = new Date(ts);
  }
  if (!date || Number.isNaN(date.getTime())) return '';
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(date);
}

export type TaskDateFilterMode = 'DUE_DATE' | 'OVERLAP' | 'START_DATE' | 'CREATED_AT';

export const TASK_DATE_MODE_LABELS: Record<TaskDateFilterMode, string> = {
  DUE_DATE: 'Theo hạn hoàn thành',
  OVERLAP: 'Trong khoảng thực hiện',
  START_DATE: 'Theo ngày bắt đầu',
  CREATED_AT: 'Theo ngày tạo',
};

export function shiftDateStr(dateStr: string, deltaDays: number): string {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + deltaDays);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function getDateRangePresets(): {
  today: { from: string; to: string };
  thisWeek: { from: string; to: string };
  thisMonth: { from: string; to: string };
  last30Days: { from: string; to: string };
} {
  const { dateStr: today } = getVietnamNowParts();
  const weekDates = getCurrentWeekDates(today);
  const [yearStr, monthStr] = today.split('-');
  const monthStart = `${yearStr}-${monthStr}-01`;
  const lastDay = new Date(Number(yearStr), Number(monthStr), 0).getDate();
  const monthEnd = `${yearStr}-${monthStr}-${String(lastDay).padStart(2, '0')}`;

  return {
    today: { from: today, to: today },
    thisWeek: { from: weekDates[0], to: weekDates[6] },
    thisMonth: { from: monthStart, to: monthEnd },
    last30Days: { from: shiftDateStr(today, -29), to: today },
  };
}

export function getTaskEffectiveEndDate(task: TaskItem): string {
  const createdStr = getDateStrFromTimestamp(task.createdAt);
  const plannedEnd = task.dueDate || task.startDate || createdStr;
  if (task.status === 'HUY') {
    return task.cancelledDate || getDateStrFromTimestamp(task.updatedAt) || plannedEnd;
  }
  return plannedEnd;
}

export interface TaskUserInterval {
  fromDate: string;
  toDate: string;
  isActivePeriod: boolean;
}

export function getTaskUserAssignmentIntervals(
  task: TaskItem,
  userId: string
): TaskUserInterval[] {
  const createdStr = getDateStrFromTimestamp(task.createdAt);
  const taskStart = task.startDate || task.dueDate || createdStr;
  const taskEnd = getTaskEffectiveEndDate(task);

  if (task.assignmentPeriods && task.assignmentPeriods.length > 0) {
    const lastPeriodIdx = task.assignmentPeriods.length - 1;
    const matched = task.assignmentPeriods
      .map((p, idx) => ({ p, idx }))
      .filter(({ p }) => p.userId === userId);
    if (matched.length > 0) {
      return matched.map(({ p, idx }) => {
        const from = p.fromDate || taskStart || taskEnd;
        let to = p.toDate || taskEnd || from;
        if (task.status === 'HUY' && taskEnd && to > taskEnd) {
          to = taskEnd;
        }
        if (from && to && to < from) {
          to = from;
        }
        const isActiveAssigneeLastPeriod =
          idx === lastPeriodIdx && task.assigneeId === userId;
        return {
          fromDate: from,
          toDate: to,
          isActivePeriod: !p.toDate || isActiveAssigneeLastPeriod,
        };
      });
    }
    if (task.assigneeId !== userId) {
      return [];
    }
  } else if (task.assigneeId !== userId) {
    return [];
  }

  if (!taskStart && !taskEnd) return [];
  const from = taskStart || taskEnd;
  const to = taskEnd && (!from || taskEnd >= from) ? taskEnd : from;
  return [{ fromDate: from, toDate: to, isActivePeriod: true }];
}

export function doesTaskOverlapUserPeriod(
  task: TaskItem,
  userId: string,
  fromDate: string,
  toDate: string
): { matched: boolean; hasActivePeriod: boolean; intervals: TaskUserInterval[] } {
  const rawFrom = fromDate.trim();
  const rawTo = toDate.trim();
  const hasBoth = Boolean(rawFrom && rawTo);
  const from = hasBoth && rawFrom > rawTo ? rawTo : rawFrom;
  const to = hasBoth && rawFrom > rawTo ? rawFrom : rawTo;

  const intervals = getTaskUserAssignmentIntervals(task, userId);
  if (intervals.length === 0) {
    return { matched: false, hasActivePeriod: false, intervals: [] };
  }

  const overlapping = intervals.filter((iv) => {
    if (from && iv.toDate < from) return false;
    if (to && iv.fromDate > to) return false;
    return true;
  });

  return {
    matched: overlapping.length > 0,
    hasActivePeriod: overlapping.some((iv) => iv.isActivePeriod),
    intervals: overlapping,
  };
}

export function doesTaskCoverUserDay(
  task: TaskItem,
  userId: string,
  dateStr: string
): TaskUserInterval | null {
  if (!dateStr) return null;
  const intervals = getTaskUserAssignmentIntervals(task, userId).filter(
    (iv) => iv.fromDate <= dateStr && iv.toDate >= dateStr
  );
  if (intervals.length === 0) return null;
  return intervals.find((iv) => iv.isActivePeriod) || intervals[0];
}

export function filterTasksByDateRange(
  tasks: TaskItem[],
  fromDate: string,
  toDate: string,
  mode: TaskDateFilterMode = 'DUE_DATE'
): TaskItem[] {
  const rawFrom = fromDate.trim();
  const rawTo = toDate.trim();
  if (!rawFrom && !rawTo) return tasks;

  const hasBoth = Boolean(rawFrom && rawTo);
  const from = hasBoth && rawFrom > rawTo ? rawTo : rawFrom;
  const to = hasBoth && rawFrom > rawTo ? rawFrom : rawTo;

  return tasks.filter((task) => {
    if (mode === 'DUE_DATE') {
      const target = task.dueDate || '';
      if (!target) return false;
      if (from && target < from) return false;
      if (to && target > to) return false;
      return true;
    }

    if (mode === 'START_DATE') {
      const target = task.startDate || '';
      if (!target) return false;
      if (from && target < from) return false;
      if (to && target > to) return false;
      return true;
    }

    if (mode === 'CREATED_AT') {
      const target = getDateStrFromTimestamp(task.createdAt);
      if (!target) return false;
      if (from && target < from) return false;
      if (to && target > to) return false;
      return true;
    }

    // OVERLAP: task interval [start, effectiveEnd] overlaps [from, to]
    const createdStr = getDateStrFromTimestamp(task.createdAt);
    const rawStart = task.startDate || task.dueDate || createdStr;
    const end = getTaskEffectiveEndDate(task) || rawStart;
    const start = rawStart && end && end < rawStart ? end : rawStart;
    if (!start && !end) return false;
    if (from && end < from) return false;
    if (to && start > to) return false;
    return true;
  });
}

// --- Work Calendar (Working Days & Holidays) Helpers ---

// ISO weekday numbers: 1 = Thứ 2 .. 7 = Chủ nhật. Default: Mon-Fri [1,2,3,4,5].
export const DEFAULT_WORKING_WEEKDAYS: number[] = [1, 2, 3, 4, 5];

export const WEEKDAY_OPTIONS: Array<{
  isoDay: number;
  shortLabel: string;
  label: string;
}> = [
  { isoDay: 1, shortLabel: 'T2', label: 'Thứ 2' },
  { isoDay: 2, shortLabel: 'T3', label: 'Thứ 3' },
  { isoDay: 3, shortLabel: 'T4', label: 'Thứ 4' },
  { isoDay: 4, shortLabel: 'T5', label: 'Thứ 5' },
  { isoDay: 5, shortLabel: 'T6', label: 'Thứ 6' },
  { isoDay: 6, shortLabel: 'T7', label: 'Thứ 7' },
  { isoDay: 7, shortLabel: 'CN', label: 'Chủ nhật' },
];

export function getIsoWeekday(dateStr: string): number {
  const dt = new Date(`${dateStr}T12:00:00`);
  if (Number.isNaN(dt.getTime())) return 1;
  const jsDay = dt.getDay(); // 0 = Sun .. 6 = Sat
  return jsDay === 0 ? 7 : jsDay;
}

export function getWeekdayLabelVi(isoWeekday: number, short = false): string {
  const found = WEEKDAY_OPTIONS.find((w) => w.isoDay === isoWeekday);
  if (!found) return '';
  return short ? found.shortLabel : found.label;
}

export function getNormalizedWorkingWeekdays(config?: SystemConfig | null): number[] {
  if (!config || config.workingWeekdays === undefined) {
    return [...DEFAULT_WORKING_WEEKDAYS];
  }
  const clean = Array.from(
    new Set(
      config.workingWeekdays
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    )
  ).sort((a, b) => a - b);
  return clean;
}

export type WorkCalendarDayType =
  | 'WORKING_DAY'
  | 'MAKEUP_WORKDAY'
  | 'WEEKLY_OFF'
  | 'HOLIDAY';

export interface WorkCalendarDayInfo {
  dateStr: string;
  isoWeekday: number;
  weekdayLabel: string;
  shortWeekdayLabel: string;
  isWorkingDay: boolean;
  type: WorkCalendarDayType;
  label: string;
}

export function evaluateWorkCalendarDay(
  dateStr: string,
  config?: SystemConfig | null
): WorkCalendarDayInfo {
  const isoWeekday = getIsoWeekday(dateStr);
  const weekdayLabel = getWeekdayLabelVi(isoWeekday, false);
  const shortWeekdayLabel = getWeekdayLabelVi(isoWeekday, true);
  const holidays = new Set(config?.holidays || []);
  const extraWorking = new Set(config?.extraWorkingDates || []);
  const workingWeekdays = new Set(getNormalizedWorkingWeekdays(config));

  if (holidays.has(dateStr)) {
    return {
      dateStr,
      isoWeekday,
      weekdayLabel,
      shortWeekdayLabel,
      isWorkingDay: false,
      type: 'HOLIDAY',
      label: 'Ngày nghỉ',
    };
  }

  if (extraWorking.has(dateStr)) {
    return {
      dateStr,
      isoWeekday,
      weekdayLabel,
      shortWeekdayLabel,
      isWorkingDay: true,
      type: 'MAKEUP_WORKDAY',
      label: 'Làm bù',
    };
  }

  if (workingWeekdays.has(isoWeekday)) {
    return {
      dateStr,
      isoWeekday,
      weekdayLabel,
      shortWeekdayLabel,
      isWorkingDay: true,
      type: 'WORKING_DAY',
      label: 'Ngày làm việc',
    };
  }

  return {
    dateStr,
    isoWeekday,
    weekdayLabel,
    shortWeekdayLabel,
    isWorkingDay: false,
    type: 'WEEKLY_OFF',
    label: 'Nghỉ tuần',
  };
}

export function enumerateDateRange(
  fromDate: string,
  toDate: string,
  maxDays = 93
): string[] {
  if (!fromDate || !toDate) return [];
  const start = fromDate <= toDate ? fromDate : toDate;
  const end = fromDate <= toDate ? toDate : fromDate;
  const result: string[] = [];
  let cursor = start;
  while (cursor <= end && result.length < maxDays) {
    result.push(cursor);
    cursor = shiftDateStr(cursor, 1);
  }
  return result;
}

export function buildMonthCalendarGrid(
  year: number,
  monthIndex0: number
): Array<string | null> {
  const monthDates = getMonthDates(year, monthIndex0);
  if (monthDates.length === 0) return [];
  const firstIsoWeekday = getIsoWeekday(monthDates[0]); // 1..7
  const cells: Array<string | null> = [];
  for (let i = 1; i < firstIsoWeekday; i++) {
    cells.push(null);
  }
  for (const d of monthDates) {
    cells.push(d);
  }
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }
  return cells;
}


