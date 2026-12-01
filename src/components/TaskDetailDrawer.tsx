import React, { useEffect, useState } from 'react';
import { collection, onSnapshot, orderBy, query } from 'firebase/firestore';
import {
  CheckSquare,
  Edit3,
  History,
  Lock,
  Plus,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  Project,
  REVIEW_RESULT_LABELS,
  SUBMISSION_STATUS_LABELS,
  TaskAuditLog,
  TaskItem,
  TaskSubtask,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  addSubtask,
  decodeSubtasks,
  decodeTaskAuditLogs,
  deleteSubtask,
  deleteTaskWithChildren,
  reviewTaskDecision,
  toggleSubtask,
  updateTaskProgressOrSubmit,
} from '../lib/firestoreService';
import {
  canApproveTask,
  canCancelTask,
  canEditTaskMetadata,
  canReviewTask,
  canSubmitTask,
} from '../lib/rbac';
import {
  formatDisplayDate,
  formatTimestamp,
  getTaskEffectiveEndDate,
  getTaskStatusDetail,
} from '../lib/time';
import { PriorityLabel, TaskStatusLabel } from './StatusText';

interface TaskDetailDrawerProps {
  task: TaskItem | null;
  onClose: () => void;
  currentUser: UserProfile;
  users: UserProfile[];
  groups: WorkGroup[];
  projects: Project[];
  allTasks: TaskItem[];
  onOpenEdit: (task: TaskItem) => void;
  onSelectTask: (task: TaskItem) => void;
  onNotify: (msg: string) => void;
}

export function TaskDetailDrawer({
  task,
  onClose,
  currentUser,
  users,
  groups,
  projects,
  allTasks,
  onOpenEdit,
  onSelectTask,
  onNotify,
}: TaskDetailDrawerProps) {
  const [subtasks, setSubtasks] = useState<TaskSubtask[]>([]);
  const [auditLogs, setAuditLogs] = useState<TaskAuditLog[]>([]);
  const [activeTab, setActiveTab] = useState<'DETAILS' | 'HISTORY'>('DETAILS');

  const [newSubtask, setNewSubtask] = useState('');

  const [submitNote, setSubmitNote] = useState('');
  const [showSubmitBox, setShowSubmitBox] = useState(false);
  const [showCancelRequestBox, setShowCancelRequestBox] = useState(false);
  const [cancelRequestNote, setCancelRequestNote] = useState('');

  const [reviewAction, setReviewAction] = useState<'REJECT' | 'REOPEN' | 'REJECT_CANCEL' | null>(
    null
  );
  const [reviewNote, setReviewNote] = useState('');
  const [confirmDeleteTask, setConfirmDeleteTask] = useState(false);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!task) return;
    setActionError('');
    setShowSubmitBox(false);
    setShowCancelRequestBox(false);
    setCancelRequestNote('');
    setReviewAction(null);
    setReviewNote('');
    setConfirmDeleteTask(false);
    setSubmitNote('');

    let cancelled = false;
    const spaceId = task.departmentId;

    const subQ = query(
      collection(db, 'tasks', task.id, 'subtasks'),
      orderBy('createdAt', 'asc')
    );
    const unsubSub = onSnapshot(
      subQ,
      (snap) => {
        decodeSubtasks(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setSubtasks(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `tasks/${task.id}/subtasks`)
    );

    const audQ = query(
      collection(db, 'tasks', task.id, 'auditLogs'),
      orderBy('createdAt', 'desc')
    );
    const unsubAud = onSnapshot(
      audQ,
      (snap) => {
        decodeTaskAuditLogs(
          snap.docs.map((d) => d.data() as Record<string, unknown>),
          spaceId
        ).then((decoded) => {
          if (cancelled) return;
          setAuditLogs(decoded);
        });
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `tasks/${task.id}/auditLogs`)
    );

    return () => {
      cancelled = true;
      unsubSub();
      unsubAud();
    };
  }, [task?.id]);

  if (!task) return null;

  const creator = users.find((u) => u.uid === task.creatorId);
  const assignee = users.find((u) => u.uid === task.assigneeId);
  const submitter = task.submitterId ? users.find((u) => u.uid === task.submitterId) : null;
  const reviewer = users.find((u) => u.uid === task.reviewerId);
  const project = task.projectId ? projects.find((p) => p.id === task.projectId) : null;
  const group = groups.find((g) => g.id === task.groupId);
  const childTasks = allTasks.filter((t) => t.parentTaskId === task.id);
  const parentTask = task.parentTaskId
    ? allTasks.find((t) => t.id === task.parentTaskId) || null
    : null;

  const statusDetail = getTaskStatusDetail(task, users);
  const isAssignee = task.assigneeId === currentUser.uid;
  const canSubmit = canSubmitTask(currentUser, task);
  const canReview = canReviewTask(currentUser, task, projects, groups);
  const canApprove = canApproveTask(currentUser, task);
  const canEdit = canEditTaskMetadata(currentUser, task, projects, groups);
  const canCancel = canCancelTask(currentUser, task, projects, groups);
  const canReopen = task.isLocked;

  async function handleSubmitResult(e: React.FormEvent) {
    e.preventDefault();
    if (!task) return;
    setBusy(true);
    setActionError('');
    try {
      await updateTaskProgressOrSubmit({
        task,
        actor: currentUser,
        nextStatus: 'CHO_XAC_NHAN',
        submissionNote: submitNote.trim() || 'Đã hoàn thành và nộp kết quả',
      });
      setShowSubmitBox(false);
      setSubmitNote('');
      onNotify('Đã nộp kết quả chờ cấp trên xác nhận.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể nộp kết quả.');
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove() {
    if (!task) return;
    setBusy(true);
    setActionError('');
    try {
      await reviewTaskDecision({
        task,
        actor: currentUser,
        decision: 'APPROVE',
      });
      onNotify('Đã xác nhận hoàn thành và khóa công việc.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể xác nhận.');
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmReviewNote(e: React.FormEvent) {
    e.preventDefault();
    if (!task || !reviewAction) return;
    if (reviewNote.trim().length < 3) {
      setActionError('Bắt buộc nhập lý do tối thiểu 3 ký tự.');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      await reviewTaskDecision({
        task,
        actor: currentUser,
        decision: reviewAction,
        note: reviewNote.trim(),
      });
      setReviewAction(null);
      setReviewNote('');
      onNotify(
        reviewAction === 'REJECT'
          ? 'Đã trả lại công việc (Chưa hoàn thành).'
          : reviewAction === 'REJECT_CANCEL'
          ? 'Đã từ chối đề nghị hủy và tiếp tục thực hiện.'
          : 'Đã mở lại công việc.'
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Thao tác thất bại.');
    } finally {
      setBusy(false);
    }
  }

  async function handleRequestCancel(e: React.FormEvent) {
    e.preventDefault();
    if (!task) return;
    if (cancelRequestNote.trim().length < 3) {
      setActionError('Vui lòng nhập lý do đề nghị hủy bỏ (tối thiểu 3 ký tự).');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      await updateTaskProgressOrSubmit({
        task,
        actor: currentUser,
        nextStatus: 'HUY_CHO_XAC_NHAN',
        cancelNote: cancelRequestNote.trim(),
      });
      setShowCancelRequestBox(false);
      setCancelRequestNote('');
      onNotify('Đã gửi đề nghị hủy bỏ (Huỷ bỏ - Chờ xác nhận).');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể gửi đề nghị hủy.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelTask() {
    if (!task) return;
    setBusy(true);
    setActionError('');
    try {
      const wasPendingCancel = task.status === 'HUY_CHO_XAC_NHAN';
      await reviewTaskDecision({
        task,
        actor: currentUser,
        decision: 'CANCEL',
        note: wasPendingCancel ? task.reviewNote : 'Hủy công việc theo yêu cầu quản lý',
      });
      onNotify(wasPendingCancel ? 'Đã xác nhận hủy bỏ công việc.' : 'Đã hủy công việc.');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể hủy công việc.');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddSubtask(e: React.FormEvent) {
    e.preventDefault();
    if (!task || !newSubtask.trim() || task.isLocked) return;
    await addSubtask(task, newSubtask, currentUser);
    setNewSubtask('');
  }

  async function handleDeleteSubtask(subtaskId: string) {
    if (!task || busy) return;
    setActionError('');
    try {
      await deleteSubtask(task, subtaskId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể xóa đầu việc con.');
    }
  }

  async function handleDeleteTask() {
    if (!task || busy) return;
    setBusy(true);
    setActionError('');
    try {
      await deleteTaskWithChildren({
        task,
        childTasks,
        actor: currentUser,
        allUsers: users,
      });
      setConfirmDeleteTask(false);
      onNotify(`Đã xóa công việc ${task.code}.`);
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Không thể xóa công việc.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/30">
      <div className="w-full max-w-2xl bg-white border-l border-slate-200 h-full flex flex-col">
        {/* Top bar */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 sm:py-4 border-b border-slate-200 gap-3 sm:gap-4">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-mono text-xs font-semibold text-blue-700 shrink-0">
              {task.code}
            </span>
            <span className="text-slate-300" aria-hidden="true">/</span>
            <span className="text-xs text-slate-500 truncate">
              {project ? `${project.code} · ${project.name}` : 'Việc thường xuyên ngoài dự án'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {canEdit && !task.isLocked && (
              <button
                type="button"
                onClick={() => onOpenEdit(task)}
                className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50"
              >
                <Edit3 className="w-3.5 h-3.5" />
                Sửa việc
              </button>
            )}
            {confirmDeleteTask ? (
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmDeleteTask(false)}
                  className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleDeleteTask}
                  className="min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50"
                >
                  {busy ? 'Đang xóa...' : 'Xác nhận xóa'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmDeleteTask(true)}
                className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 py-1.5 text-xs font-medium text-red-700 border border-red-200 bg-red-50 rounded-lg hover:bg-red-100"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Xóa việc
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
              aria-label="Đóng chi tiết"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 pb-safe space-y-6">
          {/* Title + Status */}
          <div className="space-y-3">
            {parentTask && (
              <button
                type="button"
                onClick={() => onSelectTask(parentTask)}
                className="text-xs text-blue-700 hover:underline font-medium"
              >
                ← Việc cha: {parentTask.code} — {parentTask.title}
              </button>
            )}
            <h2 className="text-lg font-semibold text-slate-900 leading-snug">
              {task.title}
            </h2>
            <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
              <TaskStatusLabel task={task} />
              <span className="text-slate-300" aria-hidden="true">·</span>
              <PriorityLabel priority={task.priority} />
              {task.status === 'HUY' && (
                <>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span className="text-slate-600 tabular-nums">
                    Tính thống kê đến {formatDisplayDate(getTaskEffectiveEndDate(task))}
                  </span>
                </>
              )}
              {task.isLocked && (
                <>
                  <span className="text-slate-300" aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                    <Lock className="w-3.5 h-3.5" />
                    Đã khóa chỉnh sửa
                  </span>
                </>
              )}
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">{statusDetail}</p>
          </div>

          {/* Two-Layer Status & Actions */}
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-4">
            <div className="pb-3 border-b border-slate-200 flex flex-wrap items-start justify-between gap-2 text-xs">
              <div className="space-y-1">
                <div className="text-slate-500">Trạng thái hiện tại & chi tiết</div>
                <div className="flex flex-wrap items-center gap-2">
                  <TaskStatusLabel task={task} />
                  <span className="text-slate-600">· {statusDetail}</span>
                </div>
              </div>
            </div>

            {task.status === 'HUY_CHO_XAC_NHAN' && (
              <div className="p-3 rounded-lg bg-orange-50 border border-orange-200 text-xs text-orange-900 space-y-1">
                <div className="font-semibold">Đang chờ xác nhận hủy bỏ</div>
                <p>
                  Công việc đang chờ {reviewer?.fullName || 'người xác nhận'} phê duyệt hủy bỏ hoặc từ chối để tiếp tục thực hiện.
                  {task.reviewNote ? ` Lý do: "${task.reviewNote}"` : ''}
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <div className="text-slate-500">Bước 1 · Trạng thái nộp kết quả</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {SUBMISSION_STATUS_LABELS[task.submissionStatus]}
                </div>
                {task.submissionNote && (
                  <p className="text-slate-600 mt-1 leading-relaxed">{task.submissionNote}</p>
                )}
              </div>
              <div>
                <div className="text-slate-500">Bước 2 · Kết quả xác nhận</div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {task.status === 'HUY_CHO_XAC_NHAN'
                    ? 'Huỷ bỏ - Chờ xác nhận'
                    : task.status === 'HUY'
                    ? 'Huỷ bỏ'
                    : REVIEW_RESULT_LABELS[task.reviewResult]}
                </div>
                {task.reviewNote && (
                  <p className="text-slate-600 mt-1 leading-relaxed">{task.reviewNote}</p>
                )}
              </div>
            </div>

            {actionError && (
              <div className="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
                {actionError}
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200">
              {!task.isLocked &&
                canSubmit &&
                task.status !== 'CHO_XAC_NHAN' &&
                task.status !== 'HUY' &&
                task.status !== 'HUY_CHO_XAC_NHAN' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setShowCancelRequestBox(false);
                      setShowSubmitBox((v) => !v);
                    }}
                    className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Nộp kết quả
                  </button>
                )}

              {!task.isLocked &&
                isAssignee &&
                !canSubmit &&
                task.submitterId &&
                task.status !== 'CHO_XAC_NHAN' &&
                task.status !== 'HUY' &&
                task.status !== 'HUY_CHO_XAC_NHAN' && (
                  <span className="text-[11px] text-slate-500">
                    Chỉ người phụ trách nộp ({submitter?.fullName || 'được chỉ định'}) mới có thể nộp công việc này
                  </span>
                )}

              {!task.isLocked && canReview && task.status === 'HUY_CHO_XAC_NHAN' && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleCancelTask}
                    className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 whitespace-nowrap"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    Xác nhận hủy bỏ
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setReviewAction('REJECT_CANCEL')}
                    className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Từ chối hủy (Tiếp tục)
                  </button>
                </>
              )}

              {canApprove && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleApprove}
                  className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 whitespace-nowrap"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Xác nhận hoàn thành
                </button>
              )}

              {canApprove && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setReviewAction('REJECT')}
                  className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-lg hover:bg-red-50 whitespace-nowrap"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  Trả lại (Chưa hoàn thành)
                </button>
              )}

              {!task.isLocked &&
                task.status === 'CHO_XAC_NHAN' &&
                task.submissionStatus === 'DA_NOP' &&
                canReview &&
                !canApprove && (
                  <span className="text-[11px] text-slate-500">
                    Chỉ người xác nhận ({reviewer?.fullName || '—'}) mới có quyền xác nhận hoàn thành
                  </span>
                )}

              {canReopen && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setReviewAction('REOPEN')}
                  className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-amber-800 bg-white border border-amber-300 rounded-lg hover:bg-amber-50 whitespace-nowrap"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Mở lại công việc
                </button>
              )}

              {!task.isLocked &&
                isAssignee &&
                !canCancel &&
                task.status !== 'HUY' &&
                task.status !== 'HUY_CHO_XAC_NHAN' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setShowSubmitBox(false);
                      setShowCancelRequestBox((v) => !v);
                    }}
                    className="min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-orange-700 bg-white border border-orange-200 rounded-lg hover:bg-orange-50 whitespace-nowrap ml-auto"
                  >
                    Đề nghị hủy bỏ
                  </button>
                )}

              {!task.isLocked &&
                canCancel &&
                task.status !== 'HUY' &&
                task.status !== 'HUY_CHO_XAC_NHAN' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleCancelTask}
                    className="min-h-[38px] sm:min-h-0 px-3 py-2 sm:py-1.5 text-xs font-medium text-slate-600 hover:text-red-700 whitespace-nowrap ml-auto"
                  >
                    Hủy công việc
                  </button>
                )}
            </div>

            {showSubmitBox && (
              <form onSubmit={handleSubmitResult} className="pt-3 border-t border-slate-200 space-y-2.5">
                <label className="block text-xs font-medium text-slate-700">
                  Ghi chú kết quả nộp cho người xác nhận
                </label>
                <textarea
                  rows={2}
                  value={submitNote}
                  onChange={(e) => setSubmitNote(e.target.value)}
                  placeholder="Tóm tắt kết quả công việc, số hiệu văn bản hoặc ghi chú bàn giao..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowSubmitBox(false)}
                    className="px-3 py-1.5 text-xs text-slate-600 hover:text-slate-900"
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800"
                  >
                    Xác nhận nộp kết quả
                  </button>
                </div>
              </form>
            )}

            {showCancelRequestBox && (
              <form onSubmit={handleRequestCancel} className="pt-3 border-t border-slate-200 space-y-2.5">
                <label className="block text-xs font-medium text-slate-700">
                  Lý do đề nghị hủy bỏ công việc (bắt buộc):
                </label>
                <textarea
                  rows={2}
                  required
                  value={cancelRequestNote}
                  onChange={(e) => setCancelRequestNote(e.target.value)}
                  placeholder="Nêu rõ lý do cần hủy bỏ để người xác nhận xem xét..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-orange-600"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowCancelRequestBox(false);
                      setCancelRequestNote('');
                    }}
                    className="px-3 py-1.5 text-xs text-slate-600 hover:text-slate-900"
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-orange-700 rounded-lg hover:bg-orange-800"
                  >
                    Gửi đề nghị hủy bỏ
                  </button>
                </div>
              </form>
            )}

            {reviewAction && (
              <form onSubmit={handleConfirmReviewNote} className="pt-3 border-t border-slate-200 space-y-2.5">
                <label className="block text-xs font-medium text-slate-700">
                  {reviewAction === 'REJECT'
                    ? 'Lý do chưa hoàn thành / yêu cầu chỉnh sửa (bắt buộc):'
                    : reviewAction === 'REJECT_CANCEL'
                    ? 'Lý do từ chối hủy và yêu cầu tiếp tục thực hiện (bắt buộc):'
                    : 'Lý do mở lại công việc đã khóa (bắt buộc):'}
                </label>
                <textarea
                  rows={2}
                  required
                  value={reviewNote}
                  onChange={(e) => setReviewNote(e.target.value)}
                  placeholder="Nhập nhận xét cụ thể..."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setReviewAction(null);
                      setReviewNote('');
                    }}
                    className="px-3 py-1.5 text-xs text-slate-600 hover:text-slate-900"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800"
                  >
                    {reviewAction === 'REJECT'
                      ? 'Trả lại để làm tiếp'
                      : reviewAction === 'REJECT_CANCEL'
                      ? 'Xác nhận từ chối hủy'
                      : 'Xác nhận mở lại'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Sub-tabs */}
          <div className="flex items-center gap-4 border-b border-slate-200 text-xs font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('DETAILS')}
              className={`pb-2.5 border-b-2 transition-colors ${
                activeTab === 'DETAILS'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              Thông tin chi tiết
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('HISTORY')}
              className={`inline-flex items-center gap-1.5 pb-2.5 border-b-2 transition-colors ${
                activeTab === 'HISTORY'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-500 hover:text-slate-900'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              Lịch sử thay đổi ({auditLogs.length})
            </button>
          </div>

          {activeTab === 'DETAILS' ? (
            <div className="space-y-6">
              {/* Metadata Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-xs">
                <div>
                  <div className="text-slate-500">Người thực hiện</div>
                  <div className="font-medium text-slate-900 mt-0.5">
                    {assignee?.fullName || '—'}
                  </div>
                </div>
                {task.submitterId && (
                  <div>
                    <div className="text-slate-500">Người phụ trách nộp</div>
                    <div className="font-medium text-blue-700 mt-0.5">
                      {submitter?.fullName || '—'}
                    </div>
                  </div>
                )}
                <div>
                  <div className="text-slate-500">Người giao việc</div>
                  <div className="font-medium text-slate-900 mt-0.5">
                    {creator?.fullName || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Người xác nhận</div>
                  <div className="font-medium text-slate-900 mt-0.5">
                    {reviewer?.fullName || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Nhóm phụ trách</div>
                  <div className="font-medium text-slate-900 mt-0.5">
                    {group?.name || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Ngày bắt đầu · Hạn hoàn thành</div>
                  <div className="font-medium text-slate-900 mt-0.5 tabular-nums">
                    {formatDisplayDate(task.startDate)} → {formatDisplayDate(task.dueDate)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Ước lượng</div>
                  <div className="font-medium text-slate-900 mt-0.5 tabular-nums">
                    {task.estimatedHours ?? 0} giờ
                  </div>
                </div>
              </div>

              {task.assignmentPeriods && task.assignmentPeriods.length > 1 && (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-slate-700">
                    Lịch sử phụ trách công việc ({task.assignmentPeriods.length} giai đoạn)
                  </h3>
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {task.assignmentPeriods.map((period, idx) => {
                      const u = users.find((x) => x.uid === period.userId);
                      const isCurrent = !period.toDate;
                      return (
                        <div
                          key={`${period.userId}-${period.fromDate}-${idx}`}
                          className="flex items-center justify-between px-3 py-2 text-xs"
                        >
                          <span className="font-medium text-slate-900">
                            {u?.fullName || period.userId}
                          </span>
                          <span className="text-slate-600 tabular-nums">
                            {formatDisplayDate(period.fromDate)} →{' '}
                            {isCurrent ? 'Hiện tại' : formatDisplayDate(period.toDate)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Description */}
              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold text-slate-700">Mô tả công việc</h3>
                <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-line">
                  {task.description || 'Chưa có mô tả chi tiết.'}
                </p>
              </div>

              {/* Linked Split Child Tasks (when assigned to multiple people) */}
              {childTasks.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold text-slate-700">
                    Các việc con tách theo người thực hiện ({childTasks.length})
                  </h3>
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                    {childTasks.map((ct) => {
                      const u = users.find((x) => x.uid === ct.assigneeId);
                      return (
                        <button
                          key={ct.id}
                          type="button"
                          onClick={() => onSelectTask(ct)}
                          className="w-full flex items-center justify-between px-3 py-2 text-xs hover:bg-slate-50 text-left"
                        >
                          <div className="min-w-0">
                            <span className="font-mono text-blue-700 mr-2">{ct.code}</span>
                            <span className="font-medium text-slate-900">{u?.fullName}</span>
                          </div>
                          <TaskStatusLabel task={ct} />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Subtasks Checklist */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold text-slate-700">
                  Đầu việc con ({subtasks.filter((s) => s.isDone).length}/{subtasks.length})
                </h3>
                <div className="space-y-1.5">
                  {subtasks.map((sub) => (
                    <div
                      key={sub.id}
                      className="flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200 hover:bg-slate-50"
                    >
                      <button
                        type="button"
                        disabled={task.isLocked}
                        onClick={() => toggleSubtask(task, sub.id, !sub.isDone)}
                        className="flex-1 flex items-center gap-2.5 text-left text-sm disabled:opacity-70 min-w-0"
                      >
                        {sub.isDone ? (
                          <CheckSquare className="w-4 h-4 text-emerald-600 shrink-0" />
                        ) : (
                          <Square className="w-4 h-4 text-slate-400 shrink-0" />
                        )}
                        <span
                          className={
                            sub.isDone ? 'line-through text-slate-400 break-words' : 'text-slate-800 break-words'
                          }
                        >
                          {sub.title}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteSubtask(sub.id)}
                        aria-label={`Xóa đầu việc con ${sub.title}`}
                        title="Xóa đầu việc con"
                        className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
                {!task.isLocked && (
                  <form onSubmit={handleAddSubtask} className="flex gap-2">
                    <input
                      type="text"
                      value={newSubtask}
                      onChange={(e) => setNewSubtask(e.target.value)}
                      placeholder="Thêm đầu việc con..."
                      className="flex-1 px-3 py-1.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Thêm
                    </button>
                  </form>
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {auditLogs.length === 0 ? (
                <p className="text-xs text-slate-500">Chưa có lịch sử ghi nhận.</p>
              ) : (
                auditLogs.map((log) => (
                  <div
                    key={log.id}
                    className="p-3 rounded-lg border border-slate-200 text-xs space-y-1"
                  >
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
        </div>
      </div>
    </div>
  );
}
