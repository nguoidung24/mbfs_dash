import { Fragment, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  FileSpreadsheet,
  ListChecks,
  RotateCcw,
  Search,
  Users,
} from 'lucide-react';
import {
  Project,
  ROLE_LABELS,
  SystemConfig,
  TaskItem,
  TaskStatus,
  UserProfile,
  WorkGroup,
  WorkLog,
} from '../types/domain';
import { normalizeVietnameseName } from '../lib/htmlWorkImport';
import { getUserScopeTier } from '../lib/rbac';
import {
  doesTaskOverlapUserPeriod,
  enumerateDateRange,
  evaluateWorkCalendarDay,
  formatDisplayDate,
  getDateRangePresets,
  getDateStrFromTimestamp,
  getTaskEffectiveEndDate,
  getVietnamNowParts,
  shiftDateStr,
  WorkCalendarDayInfo,
} from '../lib/time';

interface RawWorkStatsViewProps {
  currentUser: UserProfile;
  scopedUsers: UserProfile[];
  allUsers: UserProfile[];
  tasks: TaskItem[];
  projects: Project[];
  groups: WorkGroup[];
  workLogs: WorkLog[];
  config: SystemConfig | null;
  onSelectTask: (task: TaskItem) => void;
  onNotify: (msg: string) => void;
}

interface RawCellEntry {
  key: string;
  task: TaskItem | null;
  title: string;
  hours: number | null;
  resultText: string;
  source: 'WORKLOG' | 'TASK';
  status?: TaskStatus;
}

interface EmployeeMatrixRow {
  stt: number;
  user: UserProfile;
  roleTitle: string;
  slotCount: number;
  totalHours: number;
  entryCount: number;
  entriesByDate: Record<string, RawCellEntry[]>;
}

type TableDensity = 'COMPACT' | 'COMFORTABLE' | 'WIDE';

const DENSITY_WIDTHS: Record<
  TableDensity,
  { title: number; hours: number; result: number }
> = {
  COMPACT: { title: 170, hours: 56, result: 150 },
  COMFORTABLE: { title: 210, hours: 64, result: 190 },
  WIDE: { title: 256, hours: 74, result: 240 },
};

const DENSITY_LABELS: Record<TableDensity, string> = {
  COMPACT: 'Gọn',
  COMFORTABLE: 'Vừa',
  WIDE: 'Rộng',
};

function getTaskHourDateStr(t: TaskItem): string {
  return (
    getTaskEffectiveEndDate(t) ||
    t.dueDate ||
    t.startDate ||
    getDateStrFromTimestamp(t.createdAt)
  );
}

function formatHoursCell(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return '';
  const rounded = Math.round(hours * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function roundHours1(val: number): number {
  return Math.round(val * 10) / 10;
}

function parseDatedDescriptionLines(
  description?: string
): Array<{ dateStr: string; text: string }> {
  if (!description) return [];
  const results: Array<{ dateStr: string; text: string }> = [];
  const lines = description.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^\[(\d{1,2})\/(\d{1,2})\/(\d{4})\]\s*(.*)$/);
    if (!match) continue;
    const dd = match[1].padStart(2, '0');
    const mm = match[2].padStart(2, '0');
    const yyyy = match[3];
    const dateStr = `${yyyy}-${mm}-${dd}`;
    results.push({ dateStr, text: match[4].trim() });
  }
  return results;
}

function getLastMonthPreset(todayStr: string): { from: string; to: string } {
  const [yStr, mStr] = todayStr.split('-');
  let year = Number(yStr);
  let month = Number(mStr) - 1;
  if (month <= 0) {
    month = 12;
    year -= 1;
  }
  const lastDay = new Date(year, month, 0).getDate();
  const mm = String(month).padStart(2, '0');
  return {
    from: `${year}-${mm}-01`,
    to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r?\n/g, '<br>');
}

function formatShortDayMonth(dateStr: string): string {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[2])}/${Number(parts[1])}`;
}

function getHtmlStartDateSlash(dateStr: string): string {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${parts[2]}/${parts[1]}/${parts[0]}`;
}

export function RawWorkStatsView({
  currentUser,
  scopedUsers,
  allUsers: _allUsers,
  tasks,
  projects,
  groups,
  workLogs,
  config,
  onSelectTask,
  onNotify,
}: RawWorkStatsViewProps) {
  const { dateStr: todayStr } = getVietnamNowParts();
  const presets = getDateRangePresets();
  const lastMonthPreset = useMemo(() => getLastMonthPreset(todayStr), [todayStr]);
  const tier = getUserScopeTier(currentUser);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);

  const [fromDate, setFromDate] = useState(presets.last30Days.from);
  const [toDate, setToDate] = useState(presets.last30Days.to);
  const [groupId, setGroupId] = useState('ALL');
  const [projectId, setProjectId] = useState('ALL');
  const [staffFilterId, setStaffFilterId] = useState('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [onlyActiveDates, setOnlyActiveDates] = useState(true);
  const [onlyStaffWithEntries, setOnlyStaffWithEntries] = useState(false);
  const [fixedFiveSlots, setFixedFiveSlots] = useState(false);
  const [density, setDensity] = useState<TableDensity>('COMFORTABLE');
  const [hoveredEntryKey, setHoveredEntryKey] = useState<string | null>(null);

  const normalizedFrom = fromDate && toDate && fromDate > toDate ? toDate : fromDate;
  const normalizedTo = fromDate && toDate && fromDate > toDate ? fromDate : toDate;

  const showGroupFilter =
    tier === 'SYSTEM_ADMIN' ||
    tier === 'DEPARTMENT_HEAD' ||
    (tier === 'SCOPE_MANAGER' && groups.length > 0);
  const showStaffFilter = tier !== 'STAFF' && scopedUsers.length > 1;

  const rangeDates = useMemo(
    () => enumerateDateRange(normalizedFrom, normalizedTo, 62),
    [normalizedFrom, normalizedTo]
  );

  const rangeDateSet = useMemo(() => new Set(rangeDates), [rangeDates]);

  const filteredStaff = useMemo(() => {
    return scopedUsers.filter((u) => {
      if (groupId !== 'ALL' && u.groupId !== groupId) return false;
      if (staffFilterId !== 'ALL' && u.uid !== staffFilterId) return false;
      return true;
    });
  }, [scopedUsers, groupId, staffFilterId]);

  const taskById = useMemo(() => {
    const map = new Map<string, TaskItem>();
    for (const t of tasks) {
      map.set(t.id, t);
    }
    return map;
  }, [tasks]);

  const projectFilteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (t.status === 'HUY') return false;
      if (projectId === 'REGULAR' && t.projectId) return false;
      if (projectId !== 'ALL' && projectId !== 'REGULAR' && t.projectId !== projectId) {
        return false;
      }
      return true;
    });
  }, [tasks, projectId]);

  // Track which (userId, taskId) pairs already have explicit WorkLog entries
  const userTaskHasWorkLogs = useMemo(() => {
    const set = new Set<string>();
    for (const wl of workLogs) {
      if (!wl.userId || !wl.taskId) continue;
      set.add(`${wl.userId}|${wl.taskId}`);
    }
    return set;
  }, [workLogs]);

  // Build raw entries map: userId -> dateStr -> RawCellEntry[]
  const rawEntriesByUserDate = useMemo(() => {
    const q = normalizeVietnameseName(searchTerm);
    const map = new Map<string, Map<string, RawCellEntry[]>>();

    const pushEntry = (userId: string, dateStr: string, entry: RawCellEntry) => {
      if (!rangeDateSet.has(dateStr)) return;
      if (q) {
        const userObj = filteredStaff.find((u) => u.uid === userId);
        const matchesUser =
          userObj &&
          (normalizeVietnameseName(userObj.fullName).includes(q) ||
            normalizeVietnameseName(userObj.employeeCode).includes(q) ||
            normalizeVietnameseName(userObj.title || '').includes(q));
        const matchesEntry =
          normalizeVietnameseName(entry.title).includes(q) ||
          normalizeVietnameseName(entry.resultText).includes(q) ||
          (entry.task && normalizeVietnameseName(entry.task.code).includes(q));
        if (!matchesUser && !matchesEntry) return;
      }
      let userMap = map.get(userId);
      if (!userMap) {
        userMap = new Map<string, RawCellEntry[]>();
        map.set(userId, userMap);
      }
      const list = userMap.get(dateStr) || [];
      list.push(entry);
      userMap.set(dateStr, list);
    };

    const allowedUserIds = new Set(filteredStaff.map((u) => u.uid));

    // 1. Add WorkLog entries (exact daily breakdown)
    for (const wl of workLogs) {
      if (!allowedUserIds.has(wl.userId)) continue;
      if (!rangeDateSet.has(wl.workDate)) continue;

      const linkedTask = taskById.get(wl.taskId) || null;
      if (linkedTask && linkedTask.status === 'HUY') continue;

      const effectiveProjectId = wl.projectId || linkedTask?.projectId || '';
      if (projectId === 'REGULAR' && effectiveProjectId) continue;
      if (projectId !== 'ALL' && projectId !== 'REGULAR' && effectiveProjectId !== projectId) {
        continue;
      }

      const title = (linkedTask?.title || wl.note || 'Nhật ký công việc').trim();
      const noteNorm = normalizeVietnameseName(wl.note || '');
      const titleNorm = normalizeVietnameseName(title);
      const resultText =
        wl.note && noteNorm !== titleNorm
          ? wl.note.trim()
          : (linkedTask?.submissionNote || '').trim();
      const hoursVal = Number(wl.hours);

      pushEntry(wl.userId, wl.workDate, {
        key: `wl_${wl.id}`,
        task: linkedTask,
        title,
        hours: Number.isFinite(hoursVal) && hoursVal > 0 ? hoursVal : null,
        resultText,
        source: 'WORKLOG',
        status: linkedTask?.status,
      });
    }

    // 2. Add TaskItem entries for tasks without WorkLogs for that user
    for (const u of filteredStaff) {
      for (const t of projectFilteredTasks) {
        if (userTaskHasWorkLogs.has(`${u.uid}|${t.id}`)) continue;

        const overlap = doesTaskOverlapUserPeriod(t, u.uid, normalizedFrom, normalizedTo);
        if (!overlap.matched || !overlap.hasActivePeriod) continue;

        const taskHours = Number(t.estimatedHours);
        const validTaskHours =
          Number.isFinite(taskHours) && taskHours > 0 ? taskHours : null;

        // Check if grouped HTML import stored dated result lines [DD/MM/YYYY] ...
        const datedLines = parseDatedDescriptionLines(t.description);
        if (datedLines.length > 0) {
          datedLines.forEach((dl, idx) => {
            const isLast = idx === datedLines.length - 1;
            pushEntry(u.uid, dl.dateStr, {
              key: `tsk_${t.id}_${dl.dateStr}_${idx}`,
              task: t,
              title: t.title,
              hours: isLast ? validTaskHours : null,
              resultText: dl.text,
              source: 'TASK',
              status: t.status,
            });
          });
          continue;
        }

        const targetDate = getTaskHourDateStr(t);
        if (!targetDate || !rangeDateSet.has(targetDate)) continue;

        const resultText = (t.submissionNote || t.description || '').trim();
        pushEntry(u.uid, targetDate, {
          key: `tsk_${t.id}_${targetDate}`,
          task: t,
          title: t.title,
          hours: validTaskHours,
          resultText,
          source: 'TASK',
          status: t.status,
        });
      }
    }

    return map;
  }, [
    searchTerm,
    rangeDateSet,
    filteredStaff,
    workLogs,
    taskById,
    projectId,
    projectFilteredTasks,
    userTaskHasWorkLogs,
    normalizedFrom,
    normalizedTo,
  ]);

  // Determine which dates to display as column groups
  const visibleDateInfos: WorkCalendarDayInfo[] = useMemo(() => {
    const activeSet = new Set<string>();
    for (const userMap of rawEntriesByUserDate.values()) {
      for (const [d, entries] of userMap.entries()) {
        if (entries.length > 0) activeSet.add(d);
      }
    }
    const candidateDates =
      onlyActiveDates && activeSet.size > 0
        ? rangeDates.filter((d) => activeSet.has(d))
        : rangeDates;

    return candidateDates.map((d) => evaluateWorkCalendarDay(d, config));
  }, [rawEntriesByUserDate, onlyActiveDates, rangeDates, config]);

  // Build rows per employee dynamically (unless fixedFiveSlots is opted in)
  const employeeRows: EmployeeMatrixRow[] = useMemo(() => {
    const minSlots = fixedFiveSlots ? 5 : 1;
    const q = normalizeVietnameseName(searchTerm);

    const rows: EmployeeMatrixRow[] = [];
    let sttCounter = 1;

    for (const u of filteredStaff) {
      const userMap = rawEntriesByUserDate.get(u.uid);
      const entriesByDate: Record<string, RawCellEntry[]> = {};
      let maxSlotsInDay = minSlots;
      let totalHours = 0;
      let entryCount = 0;

      for (const dayInfo of visibleDateInfos) {
        const list = userMap?.get(dayInfo.dateStr) || [];
        entriesByDate[dayInfo.dateStr] = list;
        if (list.length > maxSlotsInDay) {
          maxSlotsInDay = list.length;
        }
        for (const item of list) {
          entryCount += 1;
          if (item.hours && item.hours > 0) {
            totalHours += item.hours;
          }
        }
      }

      if (onlyStaffWithEntries && entryCount === 0) continue;
      if (q) {
        const matchesUser =
          normalizeVietnameseName(u.fullName).includes(q) ||
          normalizeVietnameseName(u.employeeCode).includes(q) ||
          normalizeVietnameseName(u.title || '').includes(q);
        if (!matchesUser && entryCount === 0) continue;
      }

      const roleTitle =
        (u.title || '').trim() ||
        u.roles.map((r) => ROLE_LABELS[r]).join(', ');

      rows.push({
        stt: sttCounter++,
        user: u,
        roleTitle,
        slotCount: maxSlotsInDay,
        totalHours: roundHours1(totalHours),
        entryCount,
        entriesByDate,
      });
    }

    return rows;
  }, [
    filteredStaff,
    rawEntriesByUserDate,
    visibleDateInfos,
    fixedFiveSlots,
    onlyStaffWithEntries,
    searchTerm,
  ]);

  // Per-day totals for footer
  const dayTotalsMap = useMemo(() => {
    const map = new Map<string, { hours: number; entries: number }>();
    for (const dInfo of visibleDateInfos) {
      let hours = 0;
      let entries = 0;
      for (const row of employeeRows) {
        const list = row.entriesByDate[dInfo.dateStr] || [];
        for (const item of list) {
          entries += 1;
          if (item.hours && item.hours > 0) {
            hours += item.hours;
          }
        }
      }
      map.set(dInfo.dateStr, { hours: roundHours1(hours), entries });
    }
    return map;
  }, [visibleDateInfos, employeeRows]);

  const summaryTotals = useMemo(() => {
    const totalHours = roundHours1(
      employeeRows.reduce((s, r) => s + r.totalHours, 0)
    );
    const totalEntries = employeeRows.reduce((s, r) => s + r.entryCount, 0);
    const staffWithEntries = employeeRows.filter((r) => r.entryCount > 0).length;
    const daysWithEntries = visibleDateInfos.filter(
      (d) => (dayTotalsMap.get(d.dateStr)?.entries || 0) > 0
    ).length;

    return {
      totalHours,
      totalEntries,
      staffCount: employeeRows.length,
      staffWithEntries,
      displayedDays: visibleDateInfos.length,
      daysWithEntries,
    };
  }, [employeeRows, visibleDateInfos, dayTotalsMap]);

  const isTodayPreset =
    normalizedFrom === presets.today.from && normalizedTo === presets.today.to;
  const isThisWeek =
    normalizedFrom === presets.thisWeek.from && normalizedTo === presets.thisWeek.to;
  const isThisMonth =
    normalizedFrom === presets.thisMonth.from && normalizedTo === presets.thisMonth.to;
  const isLastMonth =
    normalizedFrom === lastMonthPreset.from && normalizedTo === lastMonthPreset.to;
  const isLast30 =
    normalizedFrom === presets.last30Days.from && normalizedTo === presets.last30Days.to;

  function resetFilters() {
    setFromDate(presets.last30Days.from);
    setToDate(presets.last30Days.to);
    setGroupId('ALL');
    setProjectId('ALL');
    setStaffFilterId('ALL');
    setSearchTerm('');
    setOnlyActiveDates(true);
    setOnlyStaffWithEntries(false);
    setFixedFiveSlots(false);
  }

  function scrollTableHorizontally(direction: 'LEFT' | 'RIGHT') {
    const el = tableScrollRef.current;
    if (!el) return;
    const step = direction === 'LEFT' ? -420 : 420;
    el.scrollBy({ left: step, behavior: 'smooth' });
  }

  function handleExportHtml() {
    if (visibleDateInfos.length === 0 || employeeRows.length === 0) {
      onNotify('Không có dữ liệu phù hợp để xuất file HTML.');
      return;
    }

    const startAnchor = visibleDateInfos[0]?.dateStr || normalizedFrom;
    const dateHeaderCells = visibleDateInfos
      .map((d) => `<td class="h-date" colspan="3">${escapeHtmlText(formatShortDayMonth(d.dateStr))}</td>`)
      .join('');

    const weekdayHeaderCells = visibleDateInfos
      .map((d) => `<td class="h-wk" colspan="3">${escapeHtmlText(d.weekdayLabel)}</td>`)
      .join('');

    const subHeaderCells = visibleDateInfos
      .map(
        () =>
          `<td class="sub">Nội dung CV</td><td class="sub">Thời gian (Giờ)</td><td class="sub">Kết quả</td>`
      )
      .join('');

    const bodyRowsHtml = employeeRows
      .map((emp) => {
        const exportSlotCount = Math.max(fixedFiveSlots ? 5 : 1, emp.slotCount);
        const rowsForEmp: string[] = [];
        for (let slotIdx = 0; slotIdx < exportSlotCount; slotIdx++) {
          const idCells =
            slotIdx === 0
              ? `<td class="id-cell center" rowspan="${exportSlotCount}">${emp.stt}</td>` +
                `<td class="id-cell" rowspan="${exportSlotCount}">${escapeHtmlText(emp.user.fullName)}</td>` +
                `<td class="id-cell" rowspan="${exportSlotCount}">${escapeHtmlText(emp.roleTitle)}</td>`
              : '';
          const slotCell = `<td class="slot-cell">Công việc ${slotIdx + 1}</td>`;

          const dayCells = visibleDateInfos
            .map((d) => {
              const entry = emp.entriesByDate[d.dateStr]?.[slotIdx];
              const titleHtml = entry ? escapeHtmlText(entry.title) : '';
              const hoursHtml = entry ? escapeHtmlText(formatHoursCell(entry.hours)) : '';
              const resultHtml = entry ? escapeHtmlText(entry.resultText) : '';
              return (
                `<td>${titleHtml}</td>` +
                `<td class="num">${hoursHtml}</td>` +
                `<td>${resultHtml}</td>`
              );
            })
            .join('');

          rowsForEmp.push(`<tr>${idCells}${slotCell}${dayCells}</tr>`);
        }
        return rowsForEmp.join('\n');
      })
      .join('\n');

    const htmlOut = `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<title>Thống kê việc thô (${escapeHtmlText(formatDisplayDate(normalizedFrom))} - ${escapeHtmlText(formatDisplayDate(normalizedTo))})</title>
<style>
  body { font-family: "Times New Roman", serif; margin: 16px; background: #fff; color: #0f172a; }
  table.waffle { border-collapse: collapse; font-size: 12pt; width: max-content; }
  table.waffle td, table.waffle th { border: 1px solid #cbd5e1; padding: 5px 8px; vertical-align: top; }
  .h-start-lbl { background: #f8fafc; font-weight: bold; text-align: center; }
  .h-start-val { background: #f8fafc; font-weight: bold; color: #1d4ed8; text-align: center; }
  .h-head { background: #f1f5f9; font-weight: bold; text-align: center; vertical-align: middle; }
  .h-date { background: #f8fafc; font-weight: bold; text-align: center; }
  .h-wk { background: #f1f5f9; font-weight: bold; text-align: center; }
  .sub { background: #f8fafc; font-weight: bold; text-align: left; }
  .id-cell { background: #fff; text-align: left; vertical-align: middle; }
  .id-cell.center { text-align: center; }
  .slot-cell { background: #fff; white-space: nowrap; }
  .num { text-align: right; white-space: nowrap; }
</style>
</head>
<body>
<table class="waffle" cellspacing="0" cellpadding="0">
  <thead>
    <tr>
      <td></td>
      <td class="h-start-lbl">Ngày bắt đầu</td>
      <td class="h-start-val">${escapeHtmlText(getHtmlStartDateSlash(startAnchor))}</td>
      <td></td>
      ${dateHeaderCells}
    </tr>
    <tr>
      <td class="h-head">STT</td>
      <td class="h-head">CBNV</td>
      <td class="h-head">Vai trò</td>
      <td class="h-head">Đầu việc</td>
      ${weekdayHeaderCells}
    </tr>
    <tr>
      <td></td>
      <td></td>
      <td></td>
      <td></td>
      ${subHeaderCells}
    </tr>
  </thead>
  <tbody>
    ${bodyRowsHtml}
  </tbody>
</table>
</body>
</html>`;

    const blob = new Blob(['\ufeff' + htmlOut], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Thong_ke_viec_tho_${normalizedFrom}_${normalizedTo}.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    onNotify('Đã xuất file .html theo mẫu bảng thô.');
  }

  const startAnchorDate = visibleDateInfos[0]?.dateStr || normalizedFrom;
  const colSpec = DENSITY_WIDTHS[density];
  const totalTableWidth =
    46 +
    204 +
    44 +
    visibleDateInfos.length * (colSpec.title + colSpec.hours + colSpec.result);

  return (
    <div className="space-y-4 w-full min-w-0">
      {/* Header Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-700">
            Bảng tổng hợp dạng thô theo ngày
          </div>
          <h2 className="text-base sm:text-lg font-semibold text-slate-900">
            Thống kê việc (Thô)
          </h2>
          <p className="text-xs text-slate-500">
            Hiển thị theo cấu trúc ngày của file .html (Nội dung công việc, Giờ và Kết quả theo từng CBNV), co giãn dòng linh hoạt theo số việc thực tế. Nhấp vào ô việc để mở chi tiết.
          </p>
        </div>

        <button
          type="button"
          onClick={handleExportHtml}
          disabled={employeeRows.length === 0 || visibleDateInfos.length === 0}
          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 self-start lg:self-auto"
        >
          <Download className="w-4 h-4 shrink-0" />
          Xuất file .html
        </button>
      </div>

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          {/* Date presets + date pickers */}
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2.5 text-xs">
            <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto no-scrollbar max-w-full">
              <button
                type="button"
                onClick={() => {
                  setFromDate(presets.today.from);
                  setToDate(presets.today.to);
                }}
                className={`px-2.5 py-1.5 sm:py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  isTodayPreset ? 'bg-white text-blue-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Hôm nay
              </button>
              <button
                type="button"
                onClick={() => {
                  setFromDate(presets.thisWeek.from);
                  setToDate(presets.thisWeek.to);
                }}
                className={`px-2.5 py-1.5 sm:py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  isThisWeek ? 'bg-white text-blue-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Tuần này
              </button>
              <button
                type="button"
                onClick={() => {
                  setFromDate(presets.thisMonth.from);
                  setToDate(presets.thisMonth.to);
                }}
                className={`px-2.5 py-1.5 sm:py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  isThisMonth ? 'bg-white text-blue-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Tháng này
              </button>
              <button
                type="button"
                onClick={() => {
                  setFromDate(lastMonthPreset.from);
                  setToDate(lastMonthPreset.to);
                }}
                className={`px-2.5 py-1.5 sm:py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  isLastMonth ? 'bg-white text-blue-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Tháng trước
              </button>
              <button
                type="button"
                onClick={() => {
                  setFromDate(presets.last30Days.from);
                  setToDate(presets.last30Days.to);
                }}
                className={`px-2.5 py-1.5 sm:py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                  isLast30 ? 'bg-white text-blue-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                30 ngày qua
              </button>
            </div>

            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-slate-500 whitespace-nowrap shrink-0">Từ</span>
                <input
                  aria-label="Từ ngày"
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="w-full sm:w-auto px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg tabular-nums"
                />
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-slate-500 whitespace-nowrap shrink-0">Đến</span>
                <input
                  aria-label="Đến ngày"
                  type="date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="w-full sm:w-auto px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg tabular-nums"
                />
              </div>
            </div>
          </div>

          {/* Scope Dropdowns */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {showGroupFilter && (
              <select
                aria-label="Lọc nhóm việc"
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg min-w-0 max-w-full"
              >
                <option value="ALL">Tất cả nhóm việc</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            )}

            <select
              aria-label="Lọc dự án"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
              className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg min-w-0 max-w-full"
            >
              <option value="ALL">Tất cả dự án &amp; việc thường xuyên</option>
              <option value="REGULAR">Chỉ việc thường xuyên</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  [{p.code}] {p.name}
                </option>
              ))}
            </select>

            {showStaffFilter && (
              <select
                aria-label="Lọc nhân sự"
                value={staffFilterId}
                onChange={(e) => setStaffFilterId(e.target.value)}
                className="px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg min-w-0 max-w-full"
              >
                <option value="ALL">Tất cả nhân sự ({scopedUsers.length})</option>
                {scopedUsers.map((u) => (
                  <option key={u.uid} value={u.uid}>
                    {u.fullName} ({u.employeeCode})
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={resetFilters}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Đặt lại
            </button>
          </div>
        </div>

        {/* Search + Table Display Toggles */}
        <div className="pt-2.5 border-t border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
          <div className="relative w-full lg:max-w-sm">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Tìm CBNV, nội dung công việc, kết quả..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
            />
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyActiveDates}
                onChange={(e) => setOnlyActiveDates(e.target.checked)}
                className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <span>Chỉ hiện ngày có việc</span>
            </label>

            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyStaffWithEntries}
                onChange={(e) => setOnlyStaffWithEntries(e.target.checked)}
                className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <span>Ẩn nhân sự chưa có việc</span>
            </label>

            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={fixedFiveSlots}
                onChange={(e) => setFixedFiveSlots(e.target.checked)}
                className="rounded border-slate-300 text-blue-700 focus:ring-blue-600"
              />
              <span>Đủ 5 dòng/người</span>
            </label>
          </div>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Ngày hiển thị</span>
            <Calendar className="w-4 h-4 text-blue-700 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {summaryTotals.displayedDays} ngày
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            {summaryTotals.daysWithEntries} ngày có phát sinh việc · Tối đa 62 ngày
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Nhân sự trên bảng</span>
            <Users className="w-4 h-4 text-slate-600 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {summaryTotals.staffCount} người
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            {summaryTotals.staffWithEntries} CBNV có công việc trong kỳ
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Tổng thời gian</span>
            <Clock className="w-4 h-4 text-emerald-700 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {summaryTotals.totalHours.toFixed(1)} giờ
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            {summaryTotals.staffWithEntries > 0
              ? `TB ${(summaryTotals.totalHours / summaryTotals.staffWithEntries).toFixed(1)}h / người có việc`
              : 'Chưa có giờ ghi nhận trong kỳ'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Tổng lượt công việc</span>
            <ListChecks className="w-4 h-4 text-amber-600 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {summaryTotals.totalEntries} mục
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            Kỳ {formatDisplayDate(normalizedFrom)} – {formatDisplayDate(normalizedTo)}
          </div>
        </div>
      </div>

      {/* Raw Spreadsheet Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 sm:px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <FileSpreadsheet className="w-4 h-4 text-blue-700 shrink-0" />
            <h3 className="text-sm font-semibold text-slate-900">
              Bảng chi tiết công việc theo ngày
            </h3>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span className="text-slate-500 tabular-nums">
              Từ {formatDisplayDate(startAnchorDate)} ({visibleDateInfos.length} ngày)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {/* Column Width Density */}
            <div
              className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-lg"
              role="group"
              aria-label="Độ rộng cột ngày"
            >
              {(['COMPACT', 'COMFORTABLE', 'WIDE'] as TableDensity[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setDensity(mode)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    density === mode
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {DENSITY_LABELS[mode]}
                </button>
              ))}
            </div>

            {/* Smooth Horizontal Scroll Controls */}
            {visibleDateInfos.length > 1 && (
              <div className="hidden sm:inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => scrollTableHorizontally('LEFT')}
                  title="Cuộn sang trái"
                  aria-label="Cuộn bảng sang trái"
                  className="p-1.5 text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => scrollTableHorizontally('RIGHT')}
                  title="Cuộn sang phải"
                  aria-label="Cuộn bảng sang phải"
                  className="p-1.5 text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </div>

        {employeeRows.length === 0 || visibleDateInfos.length === 0 ? (
          <div className="py-12 px-6 text-center space-y-3">
            <p className="text-sm text-slate-600">
              Không có dữ liệu công việc nào khớp với bộ lọc hiện tại.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setFromDate(shiftDateStr(todayStr, -29));
                  setToDate(todayStr);
                  setOnlyActiveDates(false);
                  setOnlyStaffWithEntries(false);
                }}
                className="px-3.5 py-2 text-xs font-medium text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100"
              >
                Hiện toàn bộ ngày trong 30 ngày qua
              </button>
              <button
                type="button"
                onClick={resetFilters}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200"
              >
                Đặt lại bộ lọc
              </button>
            </div>
          </div>
        ) : (
          <div ref={tableScrollRef} className="overflow-auto max-h-[72vh] relative">
            <table
              className="border-separate border-spacing-0 table-fixed text-xs"
              style={{ width: `${totalTableWidth}px` }}
            >
              <colgroup>
                <col style={{ width: '46px' }} />
                <col style={{ width: '204px' }} />
                <col style={{ width: '44px' }} />
                {visibleDateInfos.map((dayInfo) => (
                  <Fragment key={`cg_${dayInfo.dateStr}`}>
                    <col style={{ width: `${colSpec.title}px` }} />
                    <col style={{ width: `${colSpec.hours}px` }} />
                    <col style={{ width: `${colSpec.result}px` }} />
                  </Fragment>
                ))}
              </colgroup>

              <thead className="sticky top-0 z-20 bg-white">
                {/* Row 1: Date & Weekday Header */}
                <tr>
                  <th className="border-b border-r border-slate-200 bg-slate-50 px-2 py-2.5 text-center font-semibold text-slate-600 md:sticky md:left-0 md:z-30">
                    STT
                  </th>
                  <th className="border-b border-r border-slate-200 bg-slate-50 px-3 py-2.5 text-left font-semibold text-slate-900 md:sticky md:left-[46px] md:z-30">
                    CBNV &amp; Vai trò
                  </th>
                  <th className="border-b border-r border-slate-300 bg-slate-50 px-2 py-2.5 text-center font-semibold text-slate-600 md:sticky md:left-[250px] md:z-30 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.08)]">
                    Mục
                  </th>

                  {visibleDateInfos.map((dayInfo) => {
                    const isOff = !dayInfo.isWorkingDay;
                    const isHoliday = dayInfo.type === 'HOLIDAY';
                    return (
                      <th
                        key={`d_head_${dayInfo.dateStr}`}
                        colSpan={3}
                        className={`border-b border-r border-slate-300 px-3 py-2 text-left ${
                          isOff ? 'bg-slate-100' : 'bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-slate-900 tabular-nums">
                              {formatShortDayMonth(dayInfo.dateStr)}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span
                              className={`font-medium ${
                                isHoliday
                                  ? 'text-red-700'
                                  : isOff
                                  ? 'text-slate-500'
                                  : 'text-slate-600'
                              }`}
                            >
                              {dayInfo.weekdayLabel}
                            </span>
                          </div>
                          {isOff && (
                            <span className="text-[11px] font-normal text-slate-500">
                              {dayInfo.label}
                            </span>
                          )}
                        </div>
                      </th>
                    );
                  })}
                </tr>

                {/* Row 2: Sub-headers (Nội dung công việc | Giờ | Kết quả) */}
                <tr>
                  <th className="border-b border-r border-slate-200 bg-white px-2 py-2 md:sticky md:left-0 md:z-30" />
                  <th className="border-b border-r border-slate-200 bg-white px-3 py-2 text-left text-[11px] font-medium text-slate-500 tabular-nums md:sticky md:left-[46px] md:z-30">
                    Tổng: <span className="font-semibold text-slate-900">{summaryTotals.totalHours.toFixed(1)}h</span>
                    <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                    <span>{summaryTotals.totalEntries} việc</span>
                  </th>
                  <th className="border-b border-r border-slate-300 bg-white px-2 py-2 text-center text-[11px] font-medium text-slate-400 md:sticky md:left-[250px] md:z-30 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.08)]">
                    #
                  </th>

                  {visibleDateInfos.map((dayInfo) => {
                    const isOff = !dayInfo.isWorkingDay;
                    const subBg = isOff ? 'bg-slate-50' : 'bg-white';
                    return (
                      <Fragment key={`sub_wrap_${dayInfo.dateStr}`}>
                        <th
                          className={`border-b border-r border-slate-200 ${subBg} px-3 py-2 text-left text-[11px] font-medium text-slate-600`}
                        >
                          Nội dung công việc
                        </th>
                        <th
                          className={`border-b border-r border-slate-200 ${subBg} px-2 py-2 text-right text-[11px] font-medium text-slate-600`}
                        >
                          Giờ
                        </th>
                        <th
                          className={`border-b border-r border-slate-300 ${subBg} px-3 py-2 text-left text-[11px] font-medium text-slate-600`}
                        >
                          Kết quả
                        </th>
                      </Fragment>
                    );
                  })}
                </tr>
              </thead>

              <tbody>
                {employeeRows.map((emp, empIdx) => {
                  const baseRowBg = empIdx % 2 === 0 ? 'bg-white' : 'bg-slate-50/60';
                  const stickyBg = empIdx % 2 === 0 ? 'bg-white' : 'bg-slate-50';
                  const slotIndices = Array.from(
                    { length: emp.slotCount },
                    (_, i) => i
                  );

                  return slotIndices.map((slotIdx) => {
                    const isFirstSlot = slotIdx === 0;
                    const isLastSlot = slotIdx === emp.slotCount - 1;
                    const bottomBorderClass = isLastSlot
                      ? 'border-b border-slate-300'
                      : 'border-b border-slate-200';

                    return (
                      <tr key={`${emp.user.uid}_slot_${slotIdx}`}>
                        {isFirstSlot && (
                          <>
                            <td
                              rowSpan={emp.slotCount}
                              className={`border-b border-r border-slate-200 border-b-slate-300 ${stickyBg} px-2 py-2.5 text-center font-medium text-slate-500 tabular-nums align-top md:sticky md:left-0 md:z-10`}
                            >
                              {emp.stt}
                            </td>
                            <td
                              rowSpan={emp.slotCount}
                              className={`border-b border-r border-slate-200 border-b-slate-300 ${stickyBg} px-3 py-2.5 align-top md:sticky md:left-[46px] md:z-10`}
                            >
                              <div className="font-semibold text-slate-900 leading-snug">
                                {emp.user.fullName}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                                {emp.roleTitle || '—'}
                              </div>
                              <div className="text-[11px] text-slate-500 tabular-nums mt-1">
                                <span
                                  className={
                                    emp.totalHours > 0
                                      ? 'font-medium text-blue-800'
                                      : 'text-slate-400'
                                  }
                                >
                                  {emp.totalHours.toFixed(1)}h
                                </span>
                                <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                <span>{emp.entryCount} mục</span>
                              </div>
                            </td>
                          </>
                        )}

                        <td
                          className={`${bottomBorderClass} border-r border-slate-300 ${stickyBg} px-2 py-2 text-center text-[11px] font-mono text-slate-400 tabular-nums align-top md:sticky md:left-[250px] md:z-10 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.08)]`}
                        >
                          {slotIdx + 1}
                        </td>

                        {visibleDateInfos.map((dayInfo) => {
                          const entry = emp.entriesByDate[dayInfo.dateStr]?.[slotIdx];
                          const hrsText = entry ? formatHoursCell(entry.hours) : '';
                          const isClickable = Boolean(entry?.task);
                          const isOff = !dayInfo.isWorkingDay;
                          const isHovered = Boolean(entry && hoveredEntryKey === entry.key);
                          const cellBg = isHovered
                            ? 'bg-blue-50/70'
                            : isOff && !entry
                            ? 'bg-slate-50/70'
                            : baseRowBg;
                          const interactiveClass = isClickable
                            ? 'cursor-pointer transition-colors'
                            : '';

                          const handleCellClick = () => {
                            if (entry?.task) onSelectTask(entry.task);
                          };
                          const handleMouseEnter = () => {
                            if (entry?.task) setHoveredEntryKey(entry.key);
                          };
                          const handleMouseLeave = () => {
                            if (entry?.task) {
                              setHoveredEntryKey((cur) =>
                                cur === entry.key ? null : cur
                              );
                            }
                          };
                          const cellTitle = entry?.task
                            ? `[${entry.task.code}] ${entry.title} — Nhấp để xem chi tiết`
                            : undefined;

                          return (
                            <Fragment key={`${emp.user.uid}_${slotIdx}_${dayInfo.dateStr}`}>
                              <td
                                onClick={handleCellClick}
                                onMouseEnter={handleMouseEnter}
                                onMouseLeave={handleMouseLeave}
                                title={cellTitle}
                                className={`${bottomBorderClass} border-r border-slate-200 ${cellBg} ${interactiveClass} px-3 py-2 text-slate-900 leading-relaxed whitespace-pre-wrap break-words align-top`}
                              >
                                {entry ? (
                                  <span className="font-medium">{entry.title}</span>
                                ) : null}
                              </td>
                              <td
                                onClick={handleCellClick}
                                onMouseEnter={handleMouseEnter}
                                onMouseLeave={handleMouseLeave}
                                title={cellTitle}
                                className={`${bottomBorderClass} border-r border-slate-200 ${cellBg} ${interactiveClass} px-2 py-2 text-right tabular-nums whitespace-nowrap align-top`}
                              >
                                {hrsText ? (
                                  <span className="font-semibold text-slate-900">
                                    {hrsText}
                                  </span>
                                ) : entry ? (
                                  <span className="text-slate-300">—</span>
                                ) : null}
                              </td>
                              <td
                                onClick={handleCellClick}
                                onMouseEnter={handleMouseEnter}
                                onMouseLeave={handleMouseLeave}
                                title={cellTitle}
                                className={`${bottomBorderClass} border-r border-slate-300 ${cellBg} ${interactiveClass} px-3 py-2 text-slate-600 leading-relaxed whitespace-pre-wrap break-words align-top`}
                              >
                                {entry ? entry.resultText : ''}
                              </td>
                            </Fragment>
                          );
                        })}
                      </tr>
                    );
                  });
                })}
              </tbody>

              <tfoot>
                <tr className="bg-slate-50 font-semibold text-slate-900">
                  <td
                    colSpan={2}
                    className="border-b border-r border-slate-200 bg-slate-50 px-3 py-2.5 text-left md:sticky md:left-0 md:z-10"
                  >
                    Tổng theo ngày
                  </td>
                  <td className="border-b border-r border-slate-300 bg-slate-50 px-2 py-2.5 text-center text-blue-800 tabular-nums md:sticky md:left-[250px] md:z-10 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.08)]">
                    {summaryTotals.totalEntries}
                  </td>
                  {visibleDateInfos.map((dayInfo) => {
                    const tot = dayTotalsMap.get(dayInfo.dateStr) || {
                      hours: 0,
                      entries: 0,
                    };
                    return (
                      <Fragment key={`foot_${dayInfo.dateStr}`}>
                        <td className="border-b border-r border-slate-200 bg-slate-50 px-3 py-2.5 text-left text-slate-500 font-medium tabular-nums">
                          {tot.entries > 0 ? `${tot.entries} mục` : '—'}
                        </td>
                        <td className="border-b border-r border-slate-200 bg-slate-50 px-2 py-2.5 text-right text-blue-800 tabular-nums whitespace-nowrap">
                          {tot.hours > 0 ? `${tot.hours}h` : '—'}
                        </td>
                        <td className="border-b border-r border-slate-300 bg-slate-50 px-3 py-2.5" />
                      </Fragment>
                    );
                  })}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
