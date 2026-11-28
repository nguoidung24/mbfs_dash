import { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  ListChecks,
  RotateCcw,
  Settings2,
  Users,
  X,
} from 'lucide-react';
import {
  Project,
  ROLE_LABELS,
  SystemConfig,
  TaskItem,
  UserProfile,
  WorkGroup,
  WorkLog,
} from '../types/domain';
import { canConfigureWorkCalendar, getUserScopeTier } from '../lib/rbac';
import {
  buildMonthCalendarGrid,
  DEFAULT_WORKING_WEEKDAYS,
  doesTaskCoverUserDay,
  doesTaskOverlapUserPeriod,
  enumerateDateRange,
  evaluateWorkCalendarDay,
  formatDisplayDate,
  getDateRangePresets,
  getNormalizedWorkingWeekdays,
  getTaskEffectiveEndDate,
  getTaskStatusDetail,
  getVietnamNowParts,
  getWeekdayLabelVi,
  isTaskOverdue,
  TaskUserInterval,
  WEEKDAY_OPTIONS,
} from '../lib/time';
import { PriorityLabel, TaskStatusLabel } from './StatusText';
import { WorkCalendarConfigPanel } from './WorkCalendarConfigPanel';

interface StaffWorkStatsViewProps {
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

interface StaffSummaryRow {
  user: UserProfile;
  groupName: string;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  pendingReviewTasks: number;
  overdueTasks: number;
  cancelledTasks: number;
  transferredTasks: number;
  totalHours: number;
  workedDaysCount: number;
  workedOnWorkingDays: number;
  workedOnOffDays: number;
  distinctLoggedTasksCount: number;
}

export function StaffWorkStatsView({
  currentUser,
  scopedUsers,
  allUsers,
  tasks,
  projects,
  groups,
  workLogs,
  config,
  onSelectTask,
  onNotify,
}: StaffWorkStatsViewProps) {
  const { dateStr: todayStr } = getVietnamNowParts();
  const presets = getDateRangePresets();
  const tier = getUserScopeTier(currentUser);
  const canConfigCalendar = canConfigureWorkCalendar(currentUser);

  const [fromDate, setFromDate] = useState(presets.thisMonth.from);
  const [toDate, setToDate] = useState(presets.thisMonth.to);
  const [groupId, setGroupId] = useState('ALL');
  const [projectId, setProjectId] = useState('ALL');
  const [staffFilterId, setStaffFilterId] = useState('ALL');

  const [selectedStaffId, setSelectedStaffId] = useState<string>(currentUser.uid);
  const [selectedDayStr, setSelectedDayStr] = useState<string>(todayStr);
  const [dayViewMode, setDayViewMode] = useState<'LIST' | 'CALENDAR'>('LIST');
  const [calendarModalOpen, setCalendarModalOpen] = useState(false);

  const normalizedFrom = fromDate && toDate && fromDate > toDate ? toDate : fromDate;
  const normalizedTo = fromDate && toDate && fromDate > toDate ? fromDate : toDate;

  const showGroupFilter =
    tier === 'SYSTEM_ADMIN' ||
    tier === 'DEPARTMENT_HEAD' ||
    (tier === 'SCOPE_MANAGER' && groups.length > 0);
  const showStaffFilter = tier !== 'STAFF' && scopedUsers.length > 1;

  // Normalized active working weekdays label
  const activeWeekdays = useMemo(
    () => getNormalizedWorkingWeekdays(config),
    [config]
  );

  const workingWeekdayRuleLabel = useMemo(() => {
    if (
      activeWeekdays.length === DEFAULT_WORKING_WEEKDAYS.length &&
      activeWeekdays.every((d, i) => d === DEFAULT_WORKING_WEEKDAYS[i])
    ) {
      return 'Thứ 2 – Thứ 6 (mặc định)';
    }
    if (activeWeekdays.length === 0) return 'Chưa chọn ngày cố định';
    return activeWeekdays.map((d) => getWeekdayLabelVi(d, true)).join(', ');
  }, [activeWeekdays]);

  // Enumerated date range & calendar classification
  const rangeDates = useMemo(
    () => enumerateDateRange(normalizedFrom, normalizedTo, 93),
    [normalizedFrom, normalizedTo]
  );

  const rangeDayInfos = useMemo(
    () => rangeDates.map((d) => evaluateWorkCalendarDay(d, config)),
    [rangeDates, config]
  );

  const rangeDayInfoMap = useMemo(() => {
    const map = new Map<string, ReturnType<typeof evaluateWorkCalendarDay>>();
    for (const info of rangeDayInfos) {
      map.set(info.dateStr, info);
    }
    return map;
  }, [rangeDayInfos]);

  const calendarSummary = useMemo(() => {
    let workingDays = 0;
    let elapsedWorkingDays = 0;
    let holidaysCount = 0;
    let makeupCount = 0;
    let weeklyOffCount = 0;
    for (const info of rangeDayInfos) {
      if (info.isWorkingDay) {
        workingDays += 1;
        if (info.dateStr <= todayStr) elapsedWorkingDays += 1;
      }
      if (info.type === 'HOLIDAY') holidaysCount += 1;
      else if (info.type === 'MAKEUP_WORKDAY') makeupCount += 1;
      else if (info.type === 'WEEKLY_OFF') weeklyOffCount += 1;
    }
    return {
      totalDays: rangeDayInfos.length,
      workingDays,
      elapsedWorkingDays,
      holidaysCount,
      makeupCount,
      weeklyOffCount,
      expectedHoursPerStaff: elapsedWorkingDays * 8,
    };
  }, [rangeDayInfos, todayStr]);

  // Filtered staff list in scope
  const filteredStaff = useMemo(() => {
    return scopedUsers.filter((u) => {
      if (groupId !== 'ALL' && u.groupId !== groupId) return false;
      if (staffFilterId !== 'ALL' && u.uid !== staffFilterId) return false;
      return true;
    });
  }, [scopedUsers, groupId, staffFilterId]);

  // Keep selectedStaffId valid inside filteredStaff
  useEffect(() => {
    if (filteredStaff.length === 0) return;
    if (!filteredStaff.some((u) => u.uid === selectedStaffId)) {
      const self = filteredStaff.find((u) => u.uid === currentUser.uid);
      setSelectedStaffId(self ? self.uid : filteredStaff[0].uid);
    }
  }, [filteredStaff, selectedStaffId, currentUser.uid]);

  // Keep selectedDayStr inside rangeDates
  useEffect(() => {
    if (rangeDates.length === 0) return;
    if (!rangeDates.includes(selectedDayStr)) {
      if (rangeDates.includes(todayStr)) {
        setSelectedDayStr(todayStr);
      } else {
        setSelectedDayStr(rangeDates[rangeDates.length - 1]);
      }
    }
  }, [rangeDates, selectedDayStr, todayStr]);

  // WorkLogs filtered by date range & project filter
  const periodWorkLogs = useMemo(() => {
    return workLogs.filter((w) => {
      if (normalizedFrom && w.workDate < normalizedFrom) return false;
      if (normalizedTo && w.workDate > normalizedTo) return false;
      if (projectId === 'REGULAR' && w.projectId) return false;
      if (projectId !== 'ALL' && projectId !== 'REGULAR' && w.projectId !== projectId) {
        return false;
      }
      return true;
    });
  }, [workLogs, normalizedFrom, normalizedTo, projectId]);

  // Tasks filtered by project filter (includes HUY tasks because they count up to cancelledDate)
  const projectFilteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (projectId === 'REGULAR' && t.projectId) return false;
      if (projectId !== 'ALL' && projectId !== 'REGULAR' && t.projectId !== projectId) {
        return false;
      }
      return true;
    });
  }, [tasks, projectId]);

  // Per-staff statistics
  const staffSummaryRows: StaffSummaryRow[] = useMemo(() => {
    return filteredStaff.map((u) => {
      const grp = groups.find((g) => g.id === u.groupId);
      const uLogs = periodWorkLogs.filter((w) => w.userId === u.uid);
      const uLoggedTaskIds = new Set(uLogs.map((w) => w.taskId));
      const uWorkedDates = new Set(uLogs.filter((w) => Number(w.hours) > 0).map((w) => w.workDate));

      let workedOnWorkingDays = 0;
      let workedOnOffDays = 0;
      for (const wd of uWorkedDates) {
        const info = rangeDayInfoMap.get(wd) || evaluateWorkCalendarDay(wd, config);
        if (info.isWorkingDay) workedOnWorkingDays += 1;
        else workedOnOffDays += 1;
      }

      let totalTasks = 0;
      let completedTasks = 0;
      let inProgressTasks = 0;
      let pendingReviewTasks = 0;
      let overdueTasks = 0;
      let cancelledTasks = 0;
      let transferredTasks = 0;

      for (const t of projectFilteredTasks) {
        const overlap = doesTaskOverlapUserPeriod(t, u.uid, normalizedFrom, normalizedTo);
        const loggedByU = uLoggedTaskIds.has(t.id);
        if (!overlap.matched && !loggedByU) continue;

        totalTasks += 1;
        if (overlap.matched && !overlap.hasActivePeriod) {
          transferredTasks += 1;
          continue;
        }
        if (t.status === 'HUY') {
          cancelledTasks += 1;
          continue;
        }
        if (t.status === 'HOAN_THANH') {
          completedTasks += 1;
        } else if (t.status === 'CHO_XAC_NHAN' || t.status === 'HUY_CHO_XAC_NHAN') {
          pendingReviewTasks += 1;
        } else if (
          t.status === 'MOI' ||
          t.status === 'DANG_THUC_HIEN' ||
          t.status === 'CHUA_HOAN_THANH'
        ) {
          inProgressTasks += 1;
        }
        if (isTaskOverdue(t)) {
          overdueTasks += 1;
        }
      }

      const totalHours = uLogs.reduce((acc, w) => acc + (Number(w.hours) || 0), 0);

      return {
        user: u,
        groupName: grp?.name || '—',
        totalTasks,
        completedTasks,
        inProgressTasks,
        pendingReviewTasks,
        overdueTasks,
        cancelledTasks,
        transferredTasks,
        totalHours,
        workedDaysCount: uWorkedDates.size,
        workedOnWorkingDays,
        workedOnOffDays,
        distinctLoggedTasksCount: uLoggedTaskIds.size,
      };
    });
  }, [
    filteredStaff,
    groups,
    periodWorkLogs,
    projectFilteredTasks,
    normalizedFrom,
    normalizedTo,
    rangeDayInfoMap,
    config,
  ]);

  // Aggregate KPI totals across filtered staff
  const overallTotals = useMemo(() => {
    const filteredUidSet = new Set(filteredStaff.map((u) => u.uid));
    const totalHours = staffSummaryRows.reduce((s, r) => s + r.totalHours, 0);
    const staffWithLogs = staffSummaryRows.filter((r) => r.totalHours > 0).length;

    const scopedPeriodTasks = projectFilteredTasks.filter((t) => {
      const anyOverlap = filteredStaff.some(
        (u) => doesTaskOverlapUserPeriod(t, u.uid, normalizedFrom, normalizedTo).matched
      );
      if (anyOverlap) return true;
      return periodWorkLogs.some((w) => w.taskId === t.id && filteredUidSet.has(w.userId));
    });

    return {
      totalHours,
      staffCount: filteredStaff.length,
      staffWithLogs,
      totalTasks: scopedPeriodTasks.length,
      completedTasks: scopedPeriodTasks.filter((t) => t.status === 'HOAN_THANH').length,
      cancelledTasks: scopedPeriodTasks.filter((t) => t.status === 'HUY').length,
      overdueTasks: scopedPeriodTasks.filter((t) => isTaskOverdue(t)).length,
    };
  }, [
    filteredStaff,
    staffSummaryRows,
    projectFilteredTasks,
    normalizedFrom,
    normalizedTo,
    periodWorkLogs,
  ]);

  const selectedStaff = useMemo(
    () =>
      filteredStaff.find((u) => u.uid === selectedStaffId) ||
      filteredStaff[0] ||
      currentUser,
    [filteredStaff, selectedStaffId, currentUser]
  );

  const selectedStaffSummary = useMemo(
    () =>
      staffSummaryRows.find((r) => r.user.uid === selectedStaff.uid) || null,
    [staffSummaryRows, selectedStaff.uid]
  );

  const selectedStaffLogs = useMemo(
    () => periodWorkLogs.filter((w) => w.userId === selectedStaff.uid),
    [periodWorkLogs, selectedStaff.uid]
  );

  // Day-by-day schedule & logged hours for selectedStaff
  const selectedStaffDailyRows = useMemo(() => {
    const logsByDate = new Map<string, WorkLog[]>();
    for (const w of selectedStaffLogs) {
      const list = logsByDate.get(w.workDate) || [];
      list.push(w);
      logsByDate.set(w.workDate, list);
    }

    return rangeDayInfos.map((cal) => {
      const logs = logsByDate.get(cal.dateStr) || [];
      const totalHours = logs.reduce((s, l) => s + (Number(l.hours) || 0), 0);

      // Group hours per task within the day
      const byTask = new Map<
        string,
        { taskId: string; task: TaskItem | undefined; hours: number; entries: number }
      >();
      for (const log of logs) {
        const cur = byTask.get(log.taskId);
        const task = tasks.find((t) => t.id === log.taskId);
        if (cur) {
          cur.hours += Number(log.hours) || 0;
          cur.entries += 1;
        } else {
          byTask.set(log.taskId, {
            taskId: log.taskId,
            task,
            hours: Number(log.hours) || 0,
            entries: 1,
          });
        }
      }

      const taskBreakdown = Array.from(byTask.values()).sort(
        (a, b) => b.hours - a.hours
      );

      return {
        cal,
        logs,
        totalHours,
        taskBreakdown,
      };
    });
  }, [rangeDayInfos, selectedStaffLogs, tasks]);

  // Visual calendar month grids when dayViewMode === 'CALENDAR'
  const calendarMonthBlocks = useMemo(() => {
    if (rangeDates.length === 0) return [];
    const rangeSet = new Set(rangeDates);
    const monthsSeen = new Set<string>();
    const blocks: Array<{
      key: string;
      label: string;
      cells: Array<{ dateStr: string; inRange: boolean } | null>;
    }> = [];

    for (const d of rangeDates) {
      const ym = d.slice(0, 7);
      if (monthsSeen.has(ym)) continue;
      monthsSeen.add(ym);
      const [y, m] = ym.split('-').map(Number);
      const rawCells = buildMonthCalendarGrid(y, m - 1);
      blocks.push({
        key: ym,
        label: `Tháng ${String(m).padStart(2, '0')}/${y}`,
        cells: rawCells.map((cell) =>
          cell ? { dateStr: cell, inRange: rangeSet.has(cell) } : null
        ),
      });
    }
    return blocks;
  }, [rangeDates]);

  const dailyRowMap = useMemo(() => {
    const map = new Map<string, (typeof selectedStaffDailyRows)[number]>();
    for (const row of selectedStaffDailyRows) {
      map.set(row.cal.dateStr, row);
    }
    return map;
  }, [selectedStaffDailyRows]);

  // Selected day drill-down details
  const selectedDayInfo = useMemo(
    () => evaluateWorkCalendarDay(selectedDayStr, config),
    [selectedDayStr, config]
  );

  const selectedDayLogs = useMemo(
    () =>
      selectedStaffLogs
        .filter((w) => w.workDate === selectedDayStr)
        .sort((a, b) => (Number(b.hours) || 0) - (Number(a.hours) || 0)),
    [selectedStaffLogs, selectedDayStr]
  );

  const selectedDayTotalHours = useMemo(
    () => selectedDayLogs.reduce((acc, w) => acc + (Number(w.hours) || 0), 0),
    [selectedDayLogs]
  );

  const selectedDayTaskAggregates = useMemo(() => {
    const map = new Map<
      string,
      {
        taskId: string;
        task: TaskItem | undefined;
        project: Project | undefined;
        totalHours: number;
        maxProgress: number | undefined;
        notes: Array<{ id: string; hours: number; progressPercent?: number; note: string }>;
      }
    >();

    for (const log of selectedDayLogs) {
      const task = tasks.find((t) => t.id === log.taskId);
      const proj = task?.projectId
        ? projects.find((p) => p.id === task.projectId)
        : undefined;
      const hrs = Number(log.hours) || 0;
      const cur = map.get(log.taskId);
      if (cur) {
        cur.totalHours += hrs;
        if (typeof log.progressPercent === 'number') {
          cur.maxProgress =
            cur.maxProgress === undefined
              ? log.progressPercent
              : Math.max(cur.maxProgress, log.progressPercent);
        }
        cur.notes.push({
          id: log.id,
          hours: hrs,
          progressPercent: log.progressPercent,
          note: log.note,
        });
      } else {
        map.set(log.taskId, {
          taskId: log.taskId,
          task,
          project: proj,
          totalHours: hrs,
          maxProgress:
            typeof log.progressPercent === 'number'
              ? log.progressPercent
              : undefined,
          notes: [
            {
              id: log.id,
              hours: hrs,
              progressPercent: log.progressPercent,
              note: log.note,
            },
          ],
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => b.totalHours - a.totalHours);
  }, [selectedDayLogs, tasks, projects]);

  const selectedDayScheduledTasks = useMemo(() => {
    const results: Array<{ task: TaskItem; interval: TaskUserInterval }> = [];
    for (const t of projectFilteredTasks) {
      const iv = doesTaskCoverUserDay(t, selectedStaff.uid, selectedDayStr);
      if (iv) {
        results.push({ task: t, interval: iv });
      }
    }
    return results;
  }, [projectFilteredTasks, selectedStaff.uid, selectedDayStr]);

  const isThisWeek =
    normalizedFrom === presets.thisWeek.from && normalizedTo === presets.thisWeek.to;
  const isThisMonth =
    normalizedFrom === presets.thisMonth.from && normalizedTo === presets.thisMonth.to;
  const isLast30 =
    normalizedFrom === presets.last30Days.from && normalizedTo === presets.last30Days.to;

  function resetFilters() {
    setFromDate(presets.thisMonth.from);
    setToDate(presets.thisMonth.to);
    setGroupId('ALL');
    setProjectId('ALL');
    setStaffFilterId('ALL');
  }

  return (
    <div className="space-y-5 w-full min-w-0">
      {/* Header & Work Calendar Rule Banner */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-700">
            Báo cáo nhân sự &amp; Chấm công việc theo ngày
          </div>
          <h2 className="text-base sm:text-lg font-semibold text-slate-900">
            Thống kê chi tiết công việc, ngày làm việc &amp; giờ làm từng việc
          </h2>
          <p className="text-xs text-slate-500">
            Quy định lịch tuần: <strong className="text-slate-700">{workingWeekdayRuleLabel}</strong>
            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
            <span className="tabular-nums">{config?.holidays?.length ?? 0}</span> ngày nghỉ riêng
            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
            <span className="tabular-nums">{config?.extraWorkingDates?.length ?? 0}</span> ngày làm bù
          </p>
        </div>

        {canConfigCalendar && (
          <button
            type="button"
            onClick={() => setCalendarModalOpen(true)}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-medium text-blue-800 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 whitespace-nowrap shrink-0 self-start lg:self-auto"
          >
            <Settings2 className="w-4 h-4 shrink-0" />
            Cấu hình ngày làm việc &amp; nghỉ
          </button>
        )}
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
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="w-full sm:w-auto px-2 py-1.5 text-xs bg-white border border-slate-300 rounded-lg tabular-nums"
                />
              </div>
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-slate-500 whitespace-nowrap shrink-0">Đến</span>
                <input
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
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Ngày làm việc trong kỳ</span>
            <Calendar className="w-4 h-4 text-blue-700 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {calendarSummary.workingDays} ngày
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            Đã qua {calendarSummary.elapsedWorkingDays} ngày ({calendarSummary.expectedHoursPerStaff}h chuẩn) · {calendarSummary.weeklyOffCount + calendarSummary.holidaysCount} ngày nghỉ
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Nhân sự trong phạm vi</span>
            <Users className="w-4 h-4 text-slate-600 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {overallTotals.staffCount} người
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            {overallTotals.staffWithLogs} nhân sự có ghi nhận giờ trong kỳ
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Tổng thời gian đã ghi</span>
            <Clock className="w-4 h-4 text-emerald-700 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {overallTotals.totalHours.toFixed(1)} giờ
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            TB{' '}
            {overallTotals.staffCount > 0
              ? (overallTotals.totalHours / overallTotals.staffCount).toFixed(1)
              : '0.0'}
            h / nhân sự trong kỳ
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-1">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Công việc trong kỳ</span>
            <ListChecks className="w-4 h-4 text-amber-600 shrink-0" />
          </div>
          <div className="text-xl sm:text-2xl font-semibold text-slate-900 tabular-nums">
            {overallTotals.totalTasks} việc
          </div>
          <div className="text-[11px] text-slate-500 tabular-nums">
            <span className="text-emerald-700 font-medium">
              {overallTotals.completedTasks} xong
            </span>
            {overallTotals.cancelledTasks > 0 && (
              <>
                <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                <span>{overallTotals.cancelledTasks} đã hủy</span>
              </>
            )}
            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
            <span className={overallTotals.overdueTasks > 0 ? 'text-red-700 font-medium' : ''}>
              {overallTotals.overdueTasks} quá hạn
            </span>
          </div>
        </div>
      </div>

      {/* Section 1: Staff Summary Table / Cards */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              1. Tổng hợp công việc &amp; ngày công theo nhân sự
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Chọn một nhân sự bên dưới để xem chi tiết từng ngày làm việc và từng đầu việc + thời gian trong ngày.
            </p>
          </div>
          <span className="text-xs text-slate-500 tabular-nums">
            {formatDisplayDate(normalizedFrom)} – {formatDisplayDate(normalizedTo)}
          </span>
        </div>

        {staffSummaryRows.length === 0 ? (
          <div className="py-10 px-6 text-center text-sm text-slate-500">
            Không có nhân sự nào phù hợp với bộ lọc hiện tại.
          </div>
        ) : (
          <>
            {/* Mobile Cards (< md) */}
            <div className="md:hidden divide-y divide-slate-100">
              {staffSummaryRows.map((row) => {
                const isSelected = row.user.uid === selectedStaff.uid;
                const pct =
                  calendarSummary.expectedHoursPerStaff > 0
                    ? Math.min(
                        100,
                        Math.round(
                          (row.totalHours / calendarSummary.expectedHoursPerStaff) * 100
                        )
                      )
                    : 0;
                return (
                  <button
                    key={row.user.uid}
                    type="button"
                    onClick={() => setSelectedStaffId(row.user.uid)}
                    className={`w-full text-left p-4 space-y-2.5 transition-colors ${
                      isSelected ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 truncate">
                          {row.user.fullName}
                        </div>
                        <div className="text-xs text-slate-500 truncate">
                          <span className="font-mono">{row.user.employeeCode}</span>
                          <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                          <span>{row.groupName}</span>
                        </div>
                      </div>
                      <span className="text-sm font-semibold text-blue-800 tabular-nums whitespace-nowrap shrink-0">
                        {row.totalHours.toFixed(1)}h
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 text-xs pt-1">
                      <div>
                        <div className="text-[11px] text-slate-500">Công việc</div>
                        <div className="font-semibold text-slate-900 tabular-nums">
                          {row.totalTasks} ({row.completedTasks} xong)
                        </div>
                        {(row.cancelledTasks > 0 || row.transferredTasks > 0) && (
                          <div className="text-[10px] text-slate-500 tabular-nums">
                            {[
                              row.cancelledTasks > 0 ? `${row.cancelledTasks} hủy` : '',
                              row.transferredTasks > 0 ? `${row.transferredTasks} chuyển` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        )}
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">Ngày đã ghi</div>
                        <div className="font-semibold text-slate-900 tabular-nums">
                          {row.workedOnWorkingDays}/{calendarSummary.elapsedWorkingDays} ngày
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-slate-500">Quá hạn</div>
                        <div
                          className={`font-semibold tabular-nums ${
                            row.overdueTasks > 0 ? 'text-red-700' : 'text-slate-700'
                          }`}
                        >
                          {row.overdueTasks}
                        </div>
                      </div>
                    </div>

                    <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-700 rounded-full"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Desktop Table (>= md) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                    <th className="py-2.5 px-4">Nhân sự</th>
                    <th className="py-2.5 px-4 text-right">Tổng việc</th>
                    <th className="py-2.5 px-4 text-right">Hoàn thành</th>
                    <th className="py-2.5 px-4 text-right">Đang làm</th>
                    <th className="py-2.5 px-4 text-right">Chờ duyệt</th>
                    <th className="py-2.5 px-4 text-right">Quá hạn</th>
                    <th className="py-2.5 px-4 text-right">Ngày có giờ công</th>
                    <th className="py-2.5 px-4 text-right">Tổng giờ làm</th>
                    <th className="py-2.5 px-4 text-right">Chi tiết</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {staffSummaryRows.map((row) => {
                    const isSelected = row.user.uid === selectedStaff.uid;
                    const expected = calendarSummary.expectedHoursPerStaff;
                    const pct =
                      expected > 0
                        ? Math.min(100, Math.round((row.totalHours / expected) * 100))
                        : 0;
                    return (
                      <tr
                        key={row.user.uid}
                        onClick={() => setSelectedStaffId(row.user.uid)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900">{row.user.fullName}</div>
                          <div className="text-xs text-slate-500">
                            <span className="font-mono">{row.user.employeeCode}</span>
                            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                            <span>{row.groupName}</span>
                            <span className="mx-1.5 text-slate-300" aria-hidden="true">·</span>
                            <span>{row.user.roles.map((r) => ROLE_LABELS[r]).join(', ')}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right tabular-nums">
                          <div className="font-semibold text-slate-900">{row.totalTasks}</div>
                          {(row.cancelledTasks > 0 || row.transferredTasks > 0) && (
                            <div className="text-[11px] text-slate-500 whitespace-nowrap">
                              {[
                                row.cancelledTasks > 0 ? `${row.cancelledTasks} hủy` : '',
                                row.transferredTasks > 0 ? `${row.transferredTasks} chuyển` : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right text-emerald-700 font-medium tabular-nums">
                          {row.completedTasks}
                        </td>
                        <td className="py-3 px-4 text-right text-blue-700 tabular-nums">
                          {row.inProgressTasks}
                        </td>
                        <td className="py-3 px-4 text-right text-amber-700 tabular-nums">
                          {row.pendingReviewTasks}
                        </td>
                        <td
                          className={`py-3 px-4 text-right font-medium tabular-nums ${
                            row.overdueTasks > 0 ? 'text-red-700' : 'text-slate-400'
                          }`}
                        >
                          {row.overdueTasks}
                        </td>
                        <td className="py-3 px-4 text-right tabular-nums">
                          <div className="font-medium text-slate-900">
                            {row.workedOnWorkingDays} / {calendarSummary.elapsedWorkingDays} ngày
                          </div>
                          {row.workedOnOffDays > 0 && (
                            <div className="text-[11px] text-blue-700">
                              +{row.workedOnOffDays} ngày nghỉ
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right tabular-nums">
                          <div className="font-semibold text-slate-900">
                            {row.totalHours.toFixed(1)}h
                            {expected > 0 && (
                              <span className="text-xs font-normal text-slate-400">
                                {' '}
                                / {expected}h
                              </span>
                            )}
                          </div>
                          <div className="mt-1 h-1.5 w-24 ml-auto bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-blue-700 rounded-full"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <span
                            className={`text-xs font-medium ${
                              isSelected ? 'text-blue-800' : 'text-slate-500'
                            }`}
                          >
                            {isSelected ? 'Đang xem' : 'Xem chi tiết'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Section 2: Selected Staff Workdays & Per-Day Task + Hours Drill-Down */}
      <div className="space-y-4">
        {/* Selected Staff Header Strip */}
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="text-xs text-slate-500">
              2. Chi tiết ngày làm việc &amp; thời gian từng việc của nhân sự
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold text-slate-900 truncate">
                {selectedStaff.fullName}
              </h3>
              <span className="text-xs font-mono text-slate-500">
                {selectedStaff.employeeCode}
              </span>
              {selectedStaffSummary && (
                <span className="text-xs text-slate-500 tabular-nums">
                  · {selectedStaffSummary.workedDaysCount} ngày có nhật ký ·{' '}
                  <strong className="text-slate-900">
                    {selectedStaffSummary.totalHours.toFixed(1)} giờ
                  </strong>{' '}
                  trên {selectedStaffSummary.distinctLoggedTasksCount} công việc
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {filteredStaff.length > 1 && (
              <select
                aria-label="Chọn nhân sự xem chi tiết"
                value={selectedStaff.uid}
                onChange={(e) => setSelectedStaffId(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg"
              >
                {filteredStaff.map((u) => (
                  <option key={u.uid} value={u.uid}>
                    {u.fullName} ({u.employeeCode})
                  </option>
                ))}
              </select>
            )}

            <div className="inline-flex p-1 bg-slate-100 rounded-lg gap-1">
              <button
                type="button"
                onClick={() => setDayViewMode('LIST')}
                className={`px-2.5 py-1 text-xs font-medium rounded whitespace-nowrap ${
                  dayViewMode === 'LIST'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                Danh sách ngày
              </button>
              <button
                type="button"
                onClick={() => setDayViewMode('CALENDAR')}
                className={`px-2.5 py-1 text-xs font-medium rounded whitespace-nowrap ${
                  dayViewMode === 'CALENDAR'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                Lịch trực quan
              </button>
            </div>
          </div>
        </div>

        {/* Split: Workday Schedule (Left 7 cols) + Selected Day Tasks & Time (Right 5 cols) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Staff's days in range */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-900">
                Ngày làm việc trong kỳ ({rangeDates.length} ngày)
              </span>
              <span className="text-xs text-slate-500">
                Bấm vào một ngày để xem việc &amp; giờ làm
              </span>
            </div>

            {dayViewMode === 'LIST' ? (
              <div className="divide-y divide-slate-100 max-h-[640px] overflow-y-auto">
                {selectedStaffDailyRows.map(({ cal, totalHours, taskBreakdown }) => {
                  const isSelectedDay = cal.dateStr === selectedDayStr;
                  const isFuture = cal.dateStr > todayStr;
                  const isToday = cal.dateStr === todayStr;

                  const dayTypeClass =
                    cal.type === 'HOLIDAY'
                      ? 'text-red-700'
                      : cal.type === 'MAKEUP_WORKDAY'
                      ? 'text-emerald-700 font-medium'
                      : cal.type === 'WEEKLY_OFF'
                      ? 'text-slate-400'
                      : 'text-slate-600';

                  return (
                    <button
                      key={cal.dateStr}
                      type="button"
                      onClick={() => setSelectedDayStr(cal.dateStr)}
                      className={`w-full text-left px-4 sm:px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors ${
                        isSelectedDay
                          ? 'bg-blue-50/75'
                          : !cal.isWorkingDay
                          ? 'bg-slate-50/60 hover:bg-slate-100/70'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-mono font-semibold text-slate-900 tabular-nums">
                            {formatDisplayDate(cal.dateStr)}
                          </span>
                          <span className="text-slate-500">{cal.weekdayLabel}</span>
                          <span className="text-slate-300" aria-hidden="true">·</span>
                          <span className={dayTypeClass}>{cal.label}</span>
                          {isToday && (
                            <>
                              <span className="text-slate-300" aria-hidden="true">·</span>
                              <span className="text-blue-700 font-semibold">Hôm nay</span>
                            </>
                          )}
                        </div>

                        {taskBreakdown.length > 0 ? (
                          <div className="text-xs text-slate-600 truncate">
                            {taskBreakdown
                              .map(
                                (tb) =>
                                  `${tb.task?.code || 'CV'} (${tb.hours.toFixed(1)}h)`
                              )
                              .join(' · ')}
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-400">
                            {!cal.isWorkingDay
                              ? 'Ngày nghỉ theo cấu hình'
                              : isFuture
                              ? 'Chưa tới ngày làm việc'
                              : 'Chưa có nhật ký công việc'}
                          </div>
                        )}
                      </div>

                      <div className="flex sm:flex-col items-center sm:items-end justify-between gap-1 shrink-0">
                        <span
                          className={`text-sm font-semibold tabular-nums ${
                            totalHours >= 8
                              ? 'text-emerald-700'
                              : totalHours > 0
                              ? 'text-blue-800'
                              : cal.isWorkingDay && !isFuture
                              ? 'text-amber-700'
                              : 'text-slate-400'
                          }`}
                        >
                          {totalHours.toFixed(1)}h
                          {cal.isWorkingDay && (
                            <span className="text-[11px] font-normal text-slate-400">
                              {' '}
                              / 8.0h
                            </span>
                          )}
                        </span>
                        <span className="text-[11px] text-slate-500 tabular-nums">
                          {taskBreakdown.length > 0
                            ? `${taskBreakdown.length} việc`
                            : '0 việc'}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="p-4 space-y-5">
                {calendarMonthBlocks.map((block) => (
                  <div key={block.key} className="space-y-2">
                    <div className="text-xs font-semibold text-slate-800">{block.label}</div>
                    <div className="border border-slate-200 rounded-xl overflow-hidden">
                      <div className="grid grid-cols-7 border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500 text-center">
                        {WEEKDAY_OPTIONS.map((w) => (
                          <div key={w.isoDay} className="py-1.5">
                            {w.shortLabel}
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-7 divide-x divide-y divide-slate-100">
                        {block.cells.map((cell, idx) => {
                          if (!cell) {
                            return (
                              <div
                                key={`empty-${block.key}-${idx}`}
                                className="min-h-[64px] bg-slate-50/40"
                              />
                            );
                          }
                          const row = dailyRowMap.get(cell.dateStr);
                          const cal = row?.cal || evaluateWorkCalendarDay(cell.dateStr, config);
                          const hrs = row?.totalHours ?? 0;
                          const taskCount = row?.taskBreakdown.length ?? 0;
                          const isSelected = cell.dateStr === selectedDayStr;

                          return (
                            <button
                              key={cell.dateStr}
                              type="button"
                              disabled={!cell.inRange}
                              onClick={() => setSelectedDayStr(cell.dateStr)}
                              className={`min-h-[64px] p-1.5 text-left flex flex-col justify-between transition-colors ${
                                !cell.inRange
                                  ? 'bg-slate-50/60 opacity-40 cursor-default'
                                  : isSelected
                                  ? 'bg-blue-50 ring-1 ring-inset ring-blue-700'
                                  : cal.type === 'HOLIDAY'
                                  ? 'bg-red-50/60 hover:bg-red-50'
                                  : !cal.isWorkingDay
                                  ? 'bg-slate-50/80 hover:bg-slate-100/70'
                                  : 'bg-white hover:bg-slate-50'
                              }`}
                            >
                              <div className="flex items-center justify-between text-[11px] font-mono">
                                <span
                                  className={
                                    cell.dateStr === todayStr
                                      ? 'font-bold text-blue-700 underline'
                                      : 'text-slate-600'
                                  }
                                >
                                  {cell.dateStr.slice(8)}
                                </span>
                                {cal.type === 'MAKEUP_WORKDAY' && (
                                  <span className="text-[9px] font-sans text-emerald-700 font-medium">
                                    Bù
                                  </span>
                                )}
                                {cal.type === 'HOLIDAY' && (
                                  <span className="text-[9px] font-sans text-red-700 font-medium">
                                    Nghỉ
                                  </span>
                                )}
                              </div>

                              {cell.inRange && (
                                <div>
                                  <div
                                    className={`text-xs font-semibold tabular-nums ${
                                      hrs >= 8
                                        ? 'text-emerald-700'
                                        : hrs > 0
                                        ? 'text-blue-800'
                                        : 'text-slate-400'
                                    }`}
                                  >
                                    {hrs.toFixed(1)}h
                                  </div>
                                  <div className="hidden sm:block text-[10px] text-slate-500 tabular-nums truncate">
                                    {taskCount > 0 ? `${taskCount} việc` : cal.isWorkingDay ? '—' : cal.label}
                                  </div>
                                </div>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Right: Tasks + Hours Detail in Selected Day */}
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden lg:sticky lg:top-20">
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 flex items-start justify-between gap-3">
              <div>
                <div className="text-xs text-slate-500">
                  Việc &amp; thời gian trong ngày của {selectedStaff.fullName}
                </div>
                <div className="flex flex-wrap items-center gap-2 mt-0.5">
                  <span className="text-sm font-semibold text-slate-900 tabular-nums">
                    {selectedDayInfo.weekdayLabel}, {formatDisplayDate(selectedDayStr)}
                  </span>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span
                    className={`text-xs font-medium ${
                      selectedDayInfo.type === 'HOLIDAY'
                        ? 'text-red-700'
                        : selectedDayInfo.type === 'MAKEUP_WORKDAY'
                        ? 'text-emerald-700'
                        : selectedDayInfo.isWorkingDay
                        ? 'text-blue-700'
                        : 'text-slate-500'
                    }`}
                  >
                    {selectedDayInfo.label}
                  </span>
                </div>
              </div>

              <div className="text-right shrink-0">
                <div className="text-[11px] text-slate-500">Tổng giờ ngày</div>
                <div className="text-lg font-semibold text-slate-900 tabular-nums">
                  {selectedDayTotalHours.toFixed(1)}
                  <span className="text-xs font-normal text-slate-400">
                    {selectedDayInfo.isWorkingDay ? ' / 8.0h' : 'h'}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-5">
              {/* Part A: Logged Work Hours by Task */}
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
                  <span>
                    Thời gian đã thực hiện theo từng công việc ({selectedDayTaskAggregates.length})
                  </span>
                  <span className="text-slate-500 font-normal tabular-nums">
                    {selectedDayLogs.length} lượt ghi nhận
                  </span>
                </div>

                {selectedDayTaskAggregates.length === 0 ? (
                  <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
                    {!selectedDayInfo.isWorkingDay
                      ? `${formatDisplayDate(selectedDayStr)} là ${selectedDayInfo.label.toLowerCase()} theo cấu hình phòng ban. Nhân sự không ghi nhận giờ làm trong ngày này.`
                      : selectedDayStr > todayStr
                      ? `Ngày ${formatDisplayDate(selectedDayStr)} chưa tới.`
                      : `${selectedStaff.fullName} chưa ghi nhận nhật ký làm việc trong ngày ${formatDisplayDate(selectedDayStr)}.`}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {selectedDayTaskAggregates.map((item) => {
                      const sharePct =
                        selectedDayTotalHours > 0
                          ? Math.round((item.totalHours / selectedDayTotalHours) * 100)
                          : 0;
                      return (
                        <div
                          key={item.taskId}
                          className="border border-slate-200 rounded-lg p-3.5 space-y-2 bg-white"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                                <span className="font-mono font-semibold text-blue-700">
                                  {item.task?.code || 'TASK'}
                                </span>
                                <span className="text-slate-300" aria-hidden="true">·</span>
                                <span className="text-slate-500 truncate">
                                  {item.project
                                    ? `[${item.project.code}] ${item.project.name}`
                                    : 'Việc thường xuyên'}
                                </span>
                              </div>
                              {item.task ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectTask(item.task!)}
                                  className="text-sm font-medium text-slate-900 hover:text-blue-700 text-left inline-flex items-start gap-1 group"
                                >
                                  <span>{item.task.title}</span>
                                  <ExternalLink className="w-3.5 h-3.5 mt-1 text-slate-400 group-hover:text-blue-700 shrink-0" />
                                </button>
                              ) : (
                                <div className="text-sm font-medium text-slate-900">
                                  Công việc không còn trong phạm vi hiển thị
                                </div>
                              )}
                            </div>

                            <div className="text-right shrink-0">
                              <div className="text-sm font-semibold text-blue-800 tabular-nums">
                                {item.totalHours.toFixed(1)} giờ
                              </div>
                              <div className="text-[11px] text-slate-500 tabular-nums">
                                {sharePct}% thời gian ngày
                              </div>
                            </div>
                          </div>

                          {/* Share bar */}
                          <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className="h-full bg-blue-700 rounded-full"
                              style={{ width: `${sharePct}%` }}
                            />
                          </div>

                          {/* Notes per log entry */}
                          <div className="space-y-1.5 pt-1">
                            {item.notes.map((n) => (
                              <div
                                key={n.id}
                                className="text-xs text-slate-600 bg-slate-50 rounded px-2.5 py-1.5 space-y-0.5"
                              >
                                <div className="flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                                  <span>Thời lượng: {n.hours.toFixed(1)}h</span>
                                  {typeof n.progressPercent === 'number' && (
                                    <span>Tiến độ báo cáo: {n.progressPercent}%</span>
                                  )}
                                </div>
                                <p className="text-slate-700 leading-relaxed">{n.note}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Part B: Tasks scheduled/due on this day */}
              <div className="border-t border-slate-200 pt-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
                  <span>
                    Công việc được giao có lịch trong ngày ({selectedDayScheduledTasks.length})
                  </span>
                </div>

                {selectedDayScheduledTasks.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Không có đầu việc nào có khoảng thực hiện hoặc hạn hoàn thành trùng ngày {formatDisplayDate(selectedDayStr)}.
                  </p>
                ) : (
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
                    {selectedDayScheduledTasks.map(({ task: t, interval }) => {
                      const loggedHoursForTaskOnDay = selectedDayLogs
                        .filter((w) => w.taskId === t.id)
                        .reduce((s, w) => s + (Number(w.hours) || 0), 0);
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => onSelectTask(t)}
                          className="w-full text-left px-3 py-2.5 hover:bg-slate-50 flex items-start justify-between gap-2"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="font-mono font-semibold text-blue-700">
                                {t.code}
                              </span>
                              <span className="text-slate-300" aria-hidden="true">·</span>
                              <TaskStatusLabel task={t} />
                              <span className="text-slate-300" aria-hidden="true">·</span>
                              <PriorityLabel priority={t.priority} />
                            </div>
                            <div className="text-xs font-medium text-slate-900 truncate">
                              {t.title}
                            </div>
                            <div className="text-[11px] text-slate-500 tabular-nums">
                              {!interval.isActivePeriod ? (
                                <>
                                  Phụ trách {formatDisplayDate(interval.fromDate)} →{' '}
                                  {formatDisplayDate(interval.toDate)} (Đã chuyển giao)
                                </>
                              ) : (
                                getTaskStatusDetail(t, allUsers, todayStr)
                              )}
                            </div>
                          </div>
                          <div className="text-right shrink-0 text-xs tabular-nums">
                            {loggedHoursForTaskOnDay > 0 ? (
                              <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {loggedHoursForTaskOnDay.toFixed(1)}h
                              </span>
                            ) : (
                              <span className="text-slate-400">0.0h</span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Modal: Work Calendar Configuration (Admin & Truong Phong) */}
      {calendarModalOpen && canConfigCalendar && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-4">
          <div className="bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl w-full max-w-2xl max-h-[92vh] flex flex-col pb-safe">
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <div className="flex items-center gap-2 min-w-0">
                <CalendarClock className="w-4 h-4 text-blue-700 shrink-0" />
                <h3 className="text-base font-semibold text-slate-900 truncate">
                  Cấu hình ngày làm việc &amp; ngày nghỉ phòng ban
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setCalendarModalOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700"
                aria-label="Đóng"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="overflow-y-auto px-4 sm:px-6 py-5">
              <WorkCalendarConfigPanel
                currentUser={currentUser}
                users={allUsers}
                config={config}
                onNotify={onNotify}
                onSaved={() => setCalendarModalOpen(false)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
