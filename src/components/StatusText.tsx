import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Ban,
  CheckCircle2,
  Clock,
  Flame,
  Lock,
  PauseCircle,
  Send,
  XCircle,
} from 'lucide-react';
import {
  EFFECTIVE_TASK_STATUS_LABELS,
  EffectiveTaskStatus,
  PRIORITY_LABELS,
  PROJECT_STATUS_LABELS,
  ProjectStatus,
  TASK_STATUS_LABELS,
  TaskItem,
  TaskPriority,
  TaskStatus,
} from '../types/domain';
import { getEffectiveTaskStatus, isTaskOverdue } from '../lib/time';

function mapStoredToEffective(status: TaskStatus): EffectiveTaskStatus {
  if (status === 'MOI') return 'CHUA_BAT_DAU';
  return status;
}

export function TaskStatusLabel({
  task,
  status,
  isOverdue,
}: {
  task?: TaskItem;
  status?: TaskStatus;
  isOverdue?: boolean;
}) {
  const effectiveStatus: EffectiveTaskStatus = task
    ? getEffectiveTaskStatus(task)
    : mapStoredToEffective(status || 'DANG_THUC_HIEN');
  const overdue =
    typeof isOverdue === 'boolean'
      ? isOverdue
      : task
      ? isTaskOverdue(task)
      : false;

  const colorMap: Record<EffectiveTaskStatus, string> = {
    CHUA_BAT_DAU: 'text-slate-600',
    DANG_THUC_HIEN: 'text-blue-700',
    QUA_HAN: 'text-red-600 font-semibold',
    CHO_XAC_NHAN: 'text-amber-700',
    CHUA_HOAN_THANH: 'text-red-700',
    HOAN_THANH: 'text-emerald-700',
    TAM_HOAN: 'text-slate-500',
    HUY_CHO_XAC_NHAN: 'text-orange-700',
    HUY: 'text-slate-400 line-through',
  };

  const labelText =
    EFFECTIVE_TASK_STATUS_LABELS[effectiveStatus] ||
    (status ? TASK_STATUS_LABELS[status] : 'Đang thực hiện');

  const Icon =
    effectiveStatus === 'HOAN_THANH'
      ? CheckCircle2
      : effectiveStatus === 'CHO_XAC_NHAN'
      ? Send
      : effectiveStatus === 'QUA_HAN' || effectiveStatus === 'CHUA_HOAN_THANH'
      ? AlertCircle
      : effectiveStatus === 'TAM_HOAN'
      ? PauseCircle
      : effectiveStatus === 'HUY_CHO_XAC_NHAN'
      ? Ban
      : effectiveStatus === 'HUY'
      ? XCircle
      : Clock;

  const showTrailingOverdue = overdue && effectiveStatus !== 'QUA_HAN';

  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap">
      <Icon className={`w-3.5 h-3.5 shrink-0 ${colorMap[effectiveStatus]}`} />
      <span className={colorMap[effectiveStatus]}>{labelText}</span>
      {showTrailingOverdue && (
        <>
          <span className="text-slate-300" aria-hidden="true">·</span>
          <span className="text-red-600 font-semibold">Quá hạn</span>
        </>
      )}
    </span>
  );
}

export function PriorityLabel({ priority }: { priority: TaskPriority }) {
  const styles: Record<TaskPriority, string> = {
    THAP: 'text-slate-500',
    TRUNG_BINH: 'text-slate-700',
    CAO: 'text-amber-700 font-medium',
    KHAN_CAP: 'text-red-700 font-semibold',
  };

  const Icon =
    priority === 'KHAN_CAP'
      ? Flame
      : priority === 'CAO'
      ? ArrowUp
      : priority === 'THAP'
      ? ArrowDown
      : ArrowRight;

  return (
    <span className={`inline-flex items-center gap-1 text-xs whitespace-nowrap ${styles[priority]}`}>
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{PRIORITY_LABELS[priority]}</span>
    </span>
  );
}

export function ProjectStatusLabel({ status }: { status: ProjectStatus }) {
  const colorMap: Record<ProjectStatus, string> = {
    CHUAN_BI: 'text-slate-600',
    DANG_THUC_HIEN: 'text-blue-700 font-medium',
    TAM_DUNG: 'text-amber-700',
    HOAN_THANH: 'text-emerald-700 font-medium',
    DONG: 'text-slate-500',
  };

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs whitespace-nowrap ${colorMap[status]}`}>
      {status === 'DONG' && <Lock className="w-3 h-3 shrink-0" />}
      <span>{PROJECT_STATUS_LABELS[status]}</span>
    </span>
  );
}
