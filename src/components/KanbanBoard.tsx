import React, { useMemo, useState } from 'react';
import { AlertCircle, Lock, Search } from 'lucide-react';
import {
  EFFECTIVE_TASK_STATUS_LABELS,
  EffectiveTaskStatus,
  KANBAN_COLUMNS,
  Project,
  TaskItem,
  UserProfile,
} from '../types/domain';
import { reviewTaskDecision, updateTaskProgressOrSubmit } from '../lib/firestoreService';
import { canApproveTask, canCancelTask, canSubmitTask } from '../lib/rbac';
import {
  filterTasksByDateRange,
  formatDisplayDate,
  getEffectiveTaskStatus,
  getTaskStatusDetail,
  isTaskOverdue,
  TaskDateFilterMode,
} from '../lib/time';
import { DateRangeFilterBar } from './DateRangeFilterBar';
import { PriorityLabel } from './StatusText';

interface KanbanBoardProps {
  tasks: TaskItem[];
  users: UserProfile[];
  filterUsers?: UserProfile[];
  projects: Project[];
  currentUser: UserProfile;
  hideFilters?: boolean;
  includeCancelledColumn?: boolean;
  onSelectTask: (task: TaskItem) => void;
  onNotify: (msg: string) => void;
}

const MANUAL_KANBAN_TARGETS: EffectiveTaskStatus[] = [
  'DANG_THUC_HIEN',
  'CHO_XAC_NHAN',
  'CHUA_HOAN_THANH',
  'HOAN_THANH',
  'HUY',
];

export function KanbanBoard({
  tasks,
  users,
  filterUsers,
  projects,
  currentUser,
  hideFilters = false,
  includeCancelledColumn = false,
  onSelectTask,
  onNotify,
}: KanbanBoardProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<EffectiveTaskStatus | null>(null);
  const [errorBanner, setErrorBanner] = useState('');

  // Modal prompt when dragging into CHO_XAC_NHAN, CHUA_HOAN_THANH, or HUY
  const [pendingTransition, setPendingTransition] = useState<{
    task: TaskItem;
    targetStatus: 'CHO_XAC_NHAN' | 'CHUA_HOAN_THANH' | 'HUY';
  } | null>(null);
  const [transitionNote, setTransitionNote] = useState('');
  const [search, setSearch] = useState('');
  const [assigneeId, setAssigneeId] = useState('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [dateMode, setDateMode] = useState<TaskDateFilterMode>('DUE_DATE');

  const filteredTasks = useMemo(() => {
    if (hideFilters) return tasks;
    const q = search.trim().toLowerCase();
    const byDate = filterTasksByDateRange(tasks, fromDate, toDate, dateMode);
    return byDate.filter((t) => {
      if (q && !t.title.toLowerCase().includes(q) && !t.code.toLowerCase().includes(q)) {
        return false;
      }
      if (assigneeId !== 'ALL' && t.assigneeId !== assigneeId) return false;
      return true;
    });
  }, [hideFilters, tasks, search, assigneeId, fromDate, toDate, dateMode]);

  const columns = useMemo<EffectiveTaskStatus[]>(() => {
    if (includeCancelledColumn && !KANBAN_COLUMNS.includes('HUY')) {
      return [...KANBAN_COLUMNS, 'HUY'];
    }
    return KANBAN_COLUMNS;
  }, [includeCancelledColumn]);

  async function attemptMove(task: TaskItem, targetStatus: EffectiveTaskStatus) {
    setErrorBanner('');
    const currentEffective = getEffectiveTaskStatus(task);
    if (currentEffective === targetStatus) return;

    if (task.isLocked) {
      setErrorBanner(
        `Công việc ${task.code} đã hoàn thành và bị khóa. Chỉ cấp trên mới có thể mở lại từ màn hình chi tiết.`
      );
      return;
    }

    if (task.status === 'HUY') {
      setErrorBanner(`Công việc ${task.code} đã chuyển sang trạng thái Huỷ bỏ.`);
      return;
    }

    if (targetStatus === 'CHUA_BAT_DAU' || targetStatus === 'QUA_HAN') {
      setErrorBanner(
        `Trạng thái "${EFFECTIVE_TASK_STATUS_LABELS[targetStatus]}" được hệ thống tự động tính theo ngày bắt đầu và hạn hoàn thành. Để xử lý công việc, hãy chuyển sang "Đang thực hiện" hoặc cập nhật thời hạn.`
      );
      return;
    }

    if (targetStatus === 'HOAN_THANH') {
      if (task.status !== 'CHO_XAC_NHAN' || task.submissionStatus !== 'DA_NOP') {
        setErrorBanner(
          'Công việc phải đi theo các bước: cần nộp kết quả ("Đã nộp - Chờ xác nhận") trước khi xác nhận hoàn thành.'
        );
        return;
      }
      if (!canApproveTask(currentUser, task)) {
        const reviewerName = users.find((u) => u.uid === task.reviewerId)?.fullName || 'người xác nhận';
        setErrorBanner(
          `Chỉ người có quyền xác nhận (${reviewerName}) mới có thể xác nhận hoàn thành công việc này.`
        );
        return;
      }
      await reviewTaskDecision({
        task,
        actor: currentUser,
        decision: 'APPROVE',
      });
      onNotify(`Đã xác nhận hoàn thành ${task.code}.`);
      return;
    }

    if (targetStatus === 'CHUA_HOAN_THANH') {
      if (task.status !== 'CHO_XAC_NHAN' || task.submissionStatus !== 'DA_NOP') {
        setErrorBanner('Chỉ có thể trả lại công việc sau khi đã được nộp kết quả ("Đã nộp - Chờ xác nhận").');
        return;
      }
      if (!canApproveTask(currentUser, task)) {
        const reviewerName = users.find((u) => u.uid === task.reviewerId)?.fullName || 'người xác nhận';
        setErrorBanner(
          `Chỉ người có quyền xác nhận (${reviewerName}) mới có thể trả lại công việc này.`
        );
        return;
      }
      setPendingTransition({ task, targetStatus });
      setTransitionNote('');
      return;
    }

    if (targetStatus === 'CHO_XAC_NHAN') {
      if (!canSubmitTask(currentUser, task)) {
        const assigneeName =
          users.find((u) => u.uid === task.assigneeId)?.fullName || 'người thực hiện';
        setErrorBanner(
          `Chỉ người thực hiện (${assigneeName}) mới có thể nộp kết quả công việc này.`
        );
        return;
      }
      setPendingTransition({ task, targetStatus });
      setTransitionNote('');
      return;
    }

    if (targetStatus === 'HUY') {
      if (!canCancelTask(currentUser, task, projects)) {
        setErrorBanner(`Bạn không có quyền hủy bỏ công việc ${task.code}.`);
        return;
      }
      setPendingTransition({ task, targetStatus });
      setTransitionNote('');
      return;
    }

    // DANG_THUC_HIEN
    if (targetStatus !== 'DANG_THUC_HIEN') return;

    await updateTaskProgressOrSubmit({
      task,
      actor: currentUser,
      nextStatus: targetStatus,
    });
    onNotify(`Đã chuyển ${task.code} sang "${EFFECTIVE_TASK_STATUS_LABELS[targetStatus]}".`);
  }

  async function submitTransitionPrompt(e: React.FormEvent) {
    e.preventDefault();
    if (!pendingTransition) return;
    const { task, targetStatus } = pendingTransition;
    try {
      if (targetStatus === 'CHUA_HOAN_THANH') {
        if (transitionNote.trim().length < 3) {
          setErrorBanner('Bắt buộc nhập lý do chưa hoàn thành (tối thiểu 3 ký tự).');
          return;
        }
        await reviewTaskDecision({
          task,
          actor: currentUser,
          decision: 'REJECT',
          note: transitionNote.trim(),
        });
        onNotify(`Đã trả lại ${task.code} (Chưa hoàn thành).`);
      } else if (targetStatus === 'HUY') {
        await reviewTaskDecision({
          task,
          actor: currentUser,
          decision: 'CANCEL',
          note: transitionNote.trim() || 'Đã hủy công việc',
        });
        onNotify(`Đã hủy bỏ công việc ${task.code}.`);
      } else if (targetStatus === 'CHO_XAC_NHAN') {
        await updateTaskProgressOrSubmit({
          task,
          actor: currentUser,
          nextStatus: 'CHO_XAC_NHAN',
          submissionNote: transitionNote.trim() || 'Đã hoàn thành và nộp kết quả',
        });
        onNotify(`Đã nộp kết quả ${task.code} chờ xác nhận.`);
      }
      setPendingTransition(null);
      setTransitionNote('');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Không thể chuyển trạng thái.');
    }
  }

  return (
    <div className="space-y-4">
      {errorBanner && (
        <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-800">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner('')}
            className="text-red-700 font-medium hover:underline shrink-0"
          >
            Đóng
          </button>
        </div>
      )}

      {!hideFilters && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[240px]">
              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Tìm mã hoặc tiêu đề..."
                  className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
                />
              </div>

              <select
                aria-label="Lọc theo người thực hiện"
                value={assigneeId}
                onChange={(e) => setAssigneeId(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
              >
                <option value="ALL">Tất cả nhân sự</option>
                {(filterUsers ?? users).map((u) => (
                  <option key={u.uid} value={u.uid}>
                    {u.fullName}
                  </option>
                ))}
              </select>
            </div>

            <span className="text-xs text-slate-500 tabular-nums">
              Hiển thị {filteredTasks.length} / {tasks.length} công việc
            </span>
          </div>

          <div className="pt-2 border-t border-slate-100">
            <DateRangeFilterBar
              fromDate={fromDate}
              toDate={toDate}
              dateMode={dateMode}
              onFromDateChange={setFromDate}
              onToDateChange={setToDate}
              onDateModeChange={setDateMode}
              onReset={() => {
                setFromDate('');
                setToDate('');
              }}
            />
          </div>
        </div>
      )}

      <div className="flex gap-3 sm:gap-4 overflow-x-auto snap-x snap-mandatory pb-4 items-start -mx-3 px-3 sm:mx-0 sm:px-0">
        {columns.map((colStatus) => {
          const colTasks = filteredTasks.filter(
            (t) => getEffectiveTaskStatus(t) === colStatus
          );
          const isDragOver = dragOverCol === colStatus;

          return (
            <div
              key={colStatus}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOverCol(colStatus);
              }}
              onDragLeave={() => setDragOverCol(null)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOverCol(null);
                const taskId = e.dataTransfer.getData('text/plain') || draggingId;
                setDraggingId(null);
                const found = tasks.find((t) => t.id === taskId);
                if (found) attemptMove(found, colStatus);
              }}
              className={`w-[84vw] max-w-[320px] sm:w-[280px] shrink-0 snap-center rounded-xl border transition-colors ${
                isDragOver
                  ? 'bg-blue-50/60 border-blue-400'
                  : 'bg-slate-100/70 border-slate-200'
              }`}
            >
              <div className="flex items-center justify-between px-3.5 py-3 border-b border-slate-200/80">
                <span className="text-xs font-semibold text-slate-800">
                  {EFFECTIVE_TASK_STATUS_LABELS[colStatus]}
                </span>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {colTasks.length}
                </span>
              </div>

              <div className="p-2.5 space-y-2.5 min-h-[200px]">
                {colTasks.map((task) => {
                  const assignee = users.find((u) => u.uid === task.assigneeId);
                  const project = task.projectId
                    ? projects.find((p) => p.id === task.projectId)
                    : null;
                  const overdue = isTaskOverdue(task);
                  const effectiveStatus = getEffectiveTaskStatus(task);
                  const statusDetail = getTaskStatusDetail(task, users);

                  return (
                    <div
                      key={task.id}
                      draggable={!task.isLocked && task.status !== 'HUY'}
                      onDragStart={(e) => {
                        setDraggingId(task.id);
                        e.dataTransfer.setData('text/plain', task.id);
                      }}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDragOverCol(null);
                      }}
                      onClick={() => onSelectTask(task)}
                      className={`bg-white border border-slate-200 rounded-lg p-3 space-y-2.5 cursor-pointer hover:border-blue-300 transition-colors ${
                        draggingId === task.id ? 'opacity-50' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                        <span className="font-mono font-medium text-blue-700">
                          {task.code}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {task.isLocked && <Lock className="w-3 h-3 text-emerald-700" />}
                          {overdue && <span className="text-red-600 font-semibold">Quá hạn</span>}
                        </div>
                      </div>

                      <div className="text-sm font-medium text-slate-900 leading-snug line-clamp-2">
                        {task.title}
                      </div>

                      <div className="text-xs text-slate-500 truncate">
                        {project ? project.name : 'Việc thường xuyên'}
                      </div>

                      <div className="text-[11px] text-slate-600 line-clamp-2 leading-snug">
                        {statusDetail}
                      </div>

                      <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs">
                        <PriorityLabel priority={task.priority} />
                        <span className="text-slate-600 truncate max-w-[130px]">
                          {assignee?.fullName || '—'}
                        </span>
                      </div>

                      {task.dueDate && (
                        <div
                          className={`text-[11px] tabular-nums ${
                            overdue ? 'text-red-600 font-medium' : 'text-slate-400'
                          }`}
                        >
                          Hạn: {formatDisplayDate(task.dueDate)}
                        </div>
                      )}

                      {/* Mobile / Touch Quick Move Selector */}
                      {!task.isLocked && task.status !== 'HUY' && (
                        <div
                          className="pt-1 md:hidden"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <select
                            aria-label={`Chuyển trạng thái ${task.code}`}
                            value={effectiveStatus}
                            onChange={(e) =>
                              attemptMove(task, e.target.value as EffectiveTaskStatus)
                            }
                            className="w-full min-h-[40px] px-2.5 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg"
                          >
                            {(effectiveStatus === 'CHUA_BAT_DAU' ||
                              effectiveStatus === 'QUA_HAN' ||
                              effectiveStatus === 'TAM_HOAN' ||
                              effectiveStatus === 'HUY_CHO_XAC_NHAN') && (
                              <option value={effectiveStatus} disabled>
                                Hiện tại: {EFFECTIVE_TASK_STATUS_LABELS[effectiveStatus]}
                              </option>
                            )}
                            {MANUAL_KANBAN_TARGETS.filter((st) => {
                              if (st === 'HOAN_THANH' || st === 'CHUA_HOAN_THANH') {
                                return canApproveTask(currentUser, task);
                              }
                              if (st === 'CHO_XAC_NHAN') {
                                return canSubmitTask(currentUser, task);
                              }
                              if (st === 'HUY') {
                                return canCancelTask(currentUser, task, projects);
                              }
                              return true;
                            }).map((st) => (
                              <option key={st} value={st}>
                                Chuyển: {EFFECTIVE_TASK_STATUS_LABELS[st]}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Modal prompt for note when dropping to CHO_XAC_NHAN, CHUA_HOAN_THANH, or HUY */}
      {pendingTransition && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="bg-white border border-slate-200 rounded-xl w-full max-w-md p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-900">
              {pendingTransition.targetStatus === 'CHO_XAC_NHAN'
                ? `Nộp kết quả công việc ${pendingTransition.task.code}`
                : pendingTransition.targetStatus === 'HUY'
                ? `Huỷ bỏ công việc ${pendingTransition.task.code}`
                : `Trả lại công việc ${pendingTransition.task.code} (Chưa hoàn thành)`}
            </h3>
            <form onSubmit={submitTransitionPrompt} className="space-y-3">
              <textarea
                rows={3}
                required={pendingTransition.targetStatus === 'CHUA_HOAN_THANH'}
                value={transitionNote}
                onChange={(e) => setTransitionNote(e.target.value)}
                placeholder={
                  pendingTransition.targetStatus === 'CHO_XAC_NHAN'
                    ? 'Nhập tóm tắt kết quả thực hiện...'
                    : pendingTransition.targetStatus === 'HUY'
                    ? 'Nhập lý do hủy bỏ (không bắt buộc)...'
                    : 'Bắt buộc nhập lý do chưa hoàn thành...'
                }
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPendingTransition(null)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                >
                  Xác nhận
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
