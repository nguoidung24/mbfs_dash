import React, { useMemo, useState } from 'react';
import { AlertTriangle, Ban, Lock, X } from 'lucide-react';
import {
  PRIORITY_LABELS,
  Project,
  TaskItem,
  TaskPriority,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import {
  canAssignToOthers,
  canCancelTask,
  getAssignableUsers,
  isUserInGroup,
} from '../lib/rbac';
import {
  isCoordinatorParentTask,
  updateExistingTask,
} from '../lib/firestoreService';
import { formatDisplayDate, getVietnamNowParts } from '../lib/time';

interface EditTaskModalProps {
  task: TaskItem;
  allTasks: TaskItem[];
  onClose: () => void;
  currentUser: UserProfile;
  users: UserProfile[];
  groups: WorkGroup[];
  projects: Project[];
  existingTaskCount: number;
  onSaved: (msg: string) => void;
}

export function EditTaskModal({
  task,
  allTasks,
  onClose,
  currentUser,
  users,
  groups,
  projects,
  existingTaskCount,
  onSaved,
}: EditTaskModalProps) {
  const { dateStr: today } = getVietnamNowParts();
  const canAssign = canAssignToOthers(currentUser, projects);

  const childTasks = useMemo(
    () => allTasks.filter((t) => t.parentTaskId === task.id),
    [allTasks, task.id]
  );
  const isParentTask = childTasks.length > 0;
  const coordinatorParent = useMemo(
    () => isCoordinatorParentTask(task, childTasks),
    [task, childTasks]
  );
  const activeChildTasks = useMemo(
    () => childTasks.filter((c) => c.status !== 'HUY'),
    [childTasks]
  );

  const lockedAssigneeIds = useMemo(() => {
    const locked = new Set<string>();
    for (const c of activeChildTasks) {
      if (c.status === 'HOAN_THANH' || c.isLocked) {
        locked.add(c.assigneeId);
      }
    }
    if (
      isParentTask &&
      !coordinatorParent &&
      (task.status === 'HOAN_THANH' || task.isLocked)
    ) {
      locked.add(task.assigneeId);
    }
    return locked;
  }, [activeChildTasks, coordinatorParent, isParentTask, task.assigneeId, task.isLocked, task.status]);

  const initialAssigneeIds = useMemo(() => {
    if (!isParentTask) return [task.assigneeId];
    const list: string[] = [];
    if (!coordinatorParent && task.status !== 'HUY') {
      list.push(task.assigneeId);
    }
    for (const c of activeChildTasks) {
      if (!list.includes(c.assigneeId)) {
        list.push(c.assigneeId);
      }
    }
    return list.length > 0 ? list : [task.assigneeId];
  }, [activeChildTasks, coordinatorParent, isParentTask, task.assigneeId, task.status]);

  const [title, setTitle] = useState(task.title || '');
  const [description, setDescription] = useState(task.description || '');
  const [projectId, setProjectId] = useState(task.projectId || '');
  const [groupId, setGroupId] = useState(task.groupId || '');
  const [assigneeIds, setAssigneeIds] = useState<string[]>(initialAssigneeIds);
  const [reviewerId, setReviewerId] = useState(task.reviewerId || currentUser.uid);
  const [priority, setPriority] = useState<TaskPriority>(task.priority || 'TRUNG_BINH');
  const [startDate, setStartDate] = useState(task.startDate || today);
  const [dueDate, setDueDate] = useState(task.dueDate || today);
  const [estimatedHours, setEstimatedHours] = useState(String(task.estimatedHours ?? 0));
  const [attachmentInput, setAttachmentInput] = useState('');
  const [attachments, setAttachments] = useState<string[]>(task.attachments || []);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const selectedProject = useMemo(
    () => (projectId ? projects.find((p) => p.id === projectId) || null : null),
    [projectId, projects]
  );

  const selectedGroup = useMemo(
    () => (groupId ? groups.find((g) => g.id === groupId) || null : null),
    [groupId, groups]
  );

  const assignableUsers = useMemo(() => {
    const base = getAssignableUsers(
      currentUser,
      users,
      selectedProject,
      projects,
      groups,
      groupId
    );
    const extras: UserProfile[] = [];
    for (const uid of initialAssigneeIds) {
      const u = users.find((x) => x.uid === uid);
      if (
        u &&
        (!groupId || isUserInGroup(u, groupId, groups)) &&
        !base.some((b) => b.uid === u.uid) &&
        !extras.some((e) => e.uid === u.uid)
      ) {
        extras.push(u);
      }
    }
    return [...extras, ...base];
  }, [currentUser, users, selectedProject, projects, groups, groupId, initialAssigneeIds]);

  const potentialReviewers = useMemo(
    () =>
      users.filter(
        (u) =>
          u.isActive &&
          (u.uid === task.reviewerId ||
            u.uid === currentUser.uid ||
            u.roles.includes('ADMIN') ||
            u.roles.includes('TRUONG_PHONG') ||
            u.roles.includes('PHO_PHONG') ||
            u.roles.includes('TRUONG_NHOM') ||
            u.roles.includes('QUAN_LY_DU_AN'))
      ),
    [users, currentUser.uid, task.reviewerId]
  );

  const isCancelled = task.status === 'HUY';
  const isPendingCancel = task.status === 'HUY_CHO_XAC_NHAN';
  const isLockedOrCancelled = Boolean(task.isLocked || isCancelled);
  const canChangeAssignees = Boolean(!isLockedOrCancelled && canAssign);
  const canCancelCurrentTask = Boolean(
    !task.isLocked &&
      !isCancelled &&
      canCancelTask(currentUser, task, projects, groups)
  );

  const initialSet = useMemo(() => new Set(initialAssigneeIds), [initialAssigneeIds]);
  const selectedSet = useMemo(() => new Set(assigneeIds), [assigneeIds]);
  const addedUids = useMemo(
    () => assigneeIds.filter((uid) => !initialSet.has(uid)),
    [assigneeIds, initialSet]
  );
  const removedUids = useMemo(
    () => initialAssigneeIds.filter((uid) => !selectedSet.has(uid)),
    [initialAssigneeIds, selectedSet]
  );
  const keptUids = useMemo(
    () => initialAssigneeIds.filter((uid) => selectedSet.has(uid)),
    [initialAssigneeIds, selectedSet]
  );
  const hasAssigneeChanges = addedUids.length > 0 || removedUids.length > 0;

  function formatUserNames(uids: string[]): string {
    return uids
      .map((uid) => users.find((u) => u.uid === uid)?.fullName || uid)
      .join(', ');
  }

  function handleProjectChange(nextProjectId: string) {
    setProjectId(nextProjectId);
    const nextProject = nextProjectId ? projects.find((p) => p.id === nextProjectId) || null : null;
    const nextAssignable = getAssignableUsers(
      currentUser,
      users,
      nextProject,
      projects,
      groups,
      groupId
    );
    const allowedSet = new Set(nextAssignable.map((u) => u.uid));
    setAssigneeIds((prev) => {
      const next = prev.filter((id) => allowedSet.has(id) || lockedAssigneeIds.has(id));
      if (next.length > 0) return next;
      return nextAssignable[0] ? [nextAssignable[0].uid] : prev;
    });
  }

  function handleGroupChange(nextGroupId: string) {
    setGroupId(nextGroupId);
    const nextAssignable = getAssignableUsers(
      currentUser,
      users,
      selectedProject,
      projects,
      groups,
      nextGroupId
    );
    if (nextGroupId) {
      const nextIds = Array.from(
        new Set([
          ...Array.from(lockedAssigneeIds),
          ...nextAssignable.map((u) => u.uid),
        ])
      );
      setAssigneeIds(nextIds);
    } else {
      const allowedSet = new Set(nextAssignable.map((u) => u.uid));
      setAssigneeIds((prev) => {
        const filtered = prev.filter((id) => allowedSet.has(id) || lockedAssigneeIds.has(id));
        return filtered.length > 0 ? filtered : initialAssigneeIds;
      });
    }
  }

  function toggleAssignee(uid: string) {
    if (!canChangeAssignees || lockedAssigneeIds.has(uid)) return;
    setAssigneeIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  }

  function addAttachment() {
    const val = attachmentInput.trim();
    if (!val || attachments.length >= 10) return;
    setAttachments((prev) => [...prev, val]);
    setAttachmentInput('');
  }

  async function handleConfirmCancel() {
    if (!canCancelCurrentTask) return;
    setError('');
    setSaving(true);
    try {
      const result = await updateExistingTask({
        existingTask: task,
        childTasks,
        input: {
          title: title || task.title,
          description: description || task.description || '',
          projectId,
          groupId,
          assigneeIds: initialAssigneeIds,
          reviewerId: reviewerId || task.reviewerId,
          priority,
          startDate,
          dueDate,
          estimatedHours: Number(estimatedHours) || 0,
          labels: task.labels || [],
          attachments,
          cancelTask: true,
          cancelReason: cancelReason.trim(),
        },
        actor: currentUser,
        projects,
        groups,
        allUsers: users,
        existingTaskCount,
      });
      onSaved(result.message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể hủy công việc.');
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isLockedOrCancelled) return;
    setError('');

    if (!title.trim()) {
      setError('Vui lòng nhập tiêu đề công việc.');
      return;
    }

    if (assigneeIds.length === 0) {
      setError('Vui lòng chọn ít nhất một người thực hiện.');
      return;
    }

    if (groupId) {
      const hasOutsider = assigneeIds.some((uid) => {
        if (lockedAssigneeIds.has(uid)) return false;
        const targetUser = users.find((u) => u.uid === uid);
        return !isUserInGroup(targetUser, groupId, groups);
      });
      if (hasOutsider) {
        setError(
          'Công việc đã phân cho nhóm phụ trách chỉ được chọn nhân sự thuộc nhóm đó.'
        );
        return;
      }
    }

    setSaving(true);
    try {
      const result = await updateExistingTask({
        existingTask: task,
        childTasks,
        input: {
          title,
          description,
          projectId,
          groupId,
          assigneeIds,
          reviewerId: reviewerId || task.reviewerId,
          priority,
          startDate,
          dueDate,
          estimatedHours: Number(estimatedHours) || 0,
          labels: task.labels || [],
          attachments,
        },
        actor: currentUser,
        projects,
        groups,
        allUsers: users,
        existingTaskCount,
      });
      onSaved(result.message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể cập nhật công việc.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-4">
      <div className="bg-white border border-slate-200 rounded-t-2xl sm:rounded-xl w-full max-w-2xl max-h-[92vh] flex flex-col pb-safe">
        <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Chỉnh sửa công việc {task.code}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Cập nhật nội dung, giao thêm người, đổi sang người khác hoặc hủy công việc hiện tại
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
            aria-label="Đóng"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="overflow-y-auto px-4 sm:px-6 py-5 space-y-5">
          {isCancelled && (
            <div className="p-3 rounded-lg bg-slate-100 border border-slate-300 text-xs text-slate-700 flex items-start gap-2">
              <Ban className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
              <div>
                Công việc này đã chuyển sang trạng thái <strong>Huỷ bỏ</strong>
                {task.cancelledDate
                  ? ` (vẫn thống kê tính việc đến hết ngày ${formatDisplayDate(task.cancelledDate)})`
                  : ''}
                .
              </div>
            </div>
          )}

          {isPendingCancel && (
            <div className="p-3 rounded-lg bg-orange-50 border border-orange-200 text-xs text-orange-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-orange-700 shrink-0 mt-0.5" />
              <div>
                Công việc đang ở trạng thái <strong>Huỷ bỏ - Chờ xác nhận</strong>
                {task.reviewNote ? ` (Lý do: "${task.reviewNote}")` : ''}. Người duyệt có thể xác nhận hủy bỏ bên dưới hoặc vào chi tiết công việc để từ chối hủy.
              </div>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Tiêu đề công việc <span className="text-red-600">*</span>
            </label>
            <input
              type="text"
              required
              disabled={isLockedOrCancelled}
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700 focus:ring-1 focus:ring-blue-700"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Thuộc dự án
              </label>
              <select
                value={projectId}
                disabled={isLockedOrCancelled}
                onChange={(e) => handleProjectChange(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700"
              >
                <option value="">Việc thường xuyên / ngoài dự án</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} — {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Nhóm phụ trách
              </label>
              <select
                value={groupId}
                disabled={isLockedOrCancelled || !canAssign}
                onChange={(e) => handleGroupChange(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700"
              >
                <option value="">Không phân nhóm</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="block text-xs font-medium text-slate-700">
                Người thực hiện — đã chọn {assigneeIds.length} người
                {selectedGroup && (
                  <span className="ml-1.5 font-normal text-slate-500">
                    (chỉ hiển thị nhân sự thuộc nhóm {selectedGroup.name})
                  </span>
                )}
              </label>
              {canChangeAssignees && (
                <span className="text-[11px] text-slate-500">
                  Chọn thêm để giao thêm người, hoặc bỏ chọn người cũ để chuyển giao
                </span>
              )}
            </div>

            <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
              {assignableUsers.length === 0 ? (
                <div className="px-3 py-4 text-xs text-slate-500 text-center">
                  Không có nhân sự phù hợp trong nhóm/dự án đã chọn.
                </div>
              ) : (
                assignableUsers.map((u) => {
                  const checked = assigneeIds.includes(u.uid);
                  const isCurrentlyAssigned = initialSet.has(u.uid);
                  const isLockedMember = lockedAssigneeIds.has(u.uid);
                  const checkboxDisabled = !canChangeAssignees || isLockedMember;
                  return (
                    <label
                      key={u.uid}
                      className={`flex items-center justify-between px-3 py-2 text-sm ${
                        checkboxDisabled
                          ? 'bg-slate-50/80 cursor-not-allowed'
                          : 'hover:bg-slate-50 cursor-pointer'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={checkboxDisabled}
                          onChange={() => toggleAssignee(u.uid)}
                          className="rounded border-slate-300 text-blue-700 focus:ring-blue-700 disabled:opacity-70"
                        />
                        <span className="text-slate-900 font-medium truncate">
                          {u.fullName}
                        </span>
                        <span className="text-xs text-slate-500 truncate">
                          {u.employeeCode} · {u.title || 'Chuyên viên'}
                        </span>
                      </div>
                      <span className="text-[11px] text-slate-500 shrink-0 ml-2 inline-flex items-center gap-1">
                        {isLockedMember ? (
                          <>
                            <Lock className="w-3 h-3" />
                            Đã hoàn thành
                          </>
                        ) : isCurrentlyAssigned ? (
                          'Đang phụ trách'
                        ) : null}
                      </span>
                    </label>
                  );
                })
              )}
            </div>

            {hasAssigneeChanges && !isLockedOrCancelled && (
              <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900 space-y-1">
                {keptUids.length > 0 && (
                  <div>
                    <strong>Tiếp tục thực hiện:</strong> {formatUserNames(keptUids)} vẫn giữ tiến độ công việc hiện tại.
                  </div>
                )}
                {removedUids.length > 0 && (
                  <div>
                    <strong>Kết thúc / chuyển giao:</strong> {formatUserNames(removedUids)} vẫn được thống kê tính việc đến hết hôm nay (
                    <span className="tabular-nums font-medium">{formatDisplayDate(today)}</span>).
                  </div>
                )}
                {addedUids.length > 0 && (
                  <div>
                    <strong>Giao thêm / nhận việc mới:</strong> {formatUserNames(addedUids)} bắt đầu thực hiện và tính thống kê từ ngày{' '}
                    <span className="tabular-nums font-medium">{formatDisplayDate(today)}</span>.
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Người xác nhận
              </label>
              <select
                value={reviewerId}
                onChange={(e) => setReviewerId(e.target.value)}
                disabled={isLockedOrCancelled || !canAssign}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700"
              >
                {potentialReviewers.map((u) => (
                  <option key={u.uid} value={u.uid}>
                    {u.fullName}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Mức ưu tiên
              </label>
              <select
                value={priority}
                disabled={isLockedOrCancelled}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700"
              >
                {(Object.keys(PRIORITY_LABELS) as TaskPriority[]).map((key) => (
                  <option key={key} value={key}>
                    {PRIORITY_LABELS[key]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Ước lượng (giờ)
              </label>
              <input
                type="number"
                min="0"
                max="1000"
                step="0.5"
                disabled={isLockedOrCancelled}
                value={estimatedHours}
                onChange={(e) => setEstimatedHours(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 tabular-nums focus:outline-none focus:border-blue-700"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Ngày bắt đầu
              </label>
              <input
                type="date"
                disabled={isLockedOrCancelled}
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 tabular-nums focus:outline-none focus:border-blue-700"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Hạn hoàn thành
              </label>
              <input
                type="date"
                disabled={isLockedOrCancelled}
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 tabular-nums focus:outline-none focus:border-blue-700"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Mô tả chi tiết yêu cầu
            </label>
            <textarea
              rows={3}
              maxLength={5000}
              disabled={isLockedOrCancelled}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Nội dung hướng dẫn, tiêu chuẩn đầu ra, tài liệu liên quan..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700 focus:ring-1 focus:ring-blue-700"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Tài liệu / Đường dẫn đính kèm (tối đa 10)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                disabled={isLockedOrCancelled}
                value={attachmentInput}
                onChange={(e) => setAttachmentInput(e.target.value)}
                placeholder="Tên văn bản hoặc liên kết tài liệu nội bộ..."
                className="flex-1 px-3 py-1.5 text-sm border border-slate-300 rounded-lg disabled:bg-slate-100 focus:outline-none focus:border-blue-700"
              />
              <button
                type="button"
                disabled={isLockedOrCancelled}
                onClick={addAttachment}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap disabled:opacity-50"
              >
                Thêm tệp
              </button>
            </div>
            {attachments.length > 0 && (
              <div className="mt-2 space-y-1">
                {attachments.map((att, idx) => (
                  <div
                    key={`${att}-${idx}`}
                    className="flex items-center justify-between text-xs text-slate-600 bg-slate-50 px-2.5 py-1 rounded border border-slate-200"
                  >
                    <span className="truncate">{att}</span>
                    {!isLockedOrCancelled && (
                      <button
                        type="button"
                        onClick={() => setAttachments((p) => p.filter((_, i) => i !== idx))}
                        className="text-red-600 hover:underline ml-2 shrink-0"
                      >
                        Xóa
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {canCancelCurrentTask && showCancelConfirm && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 space-y-2.5">
              <div className="flex items-start gap-2 text-xs text-red-900">
                <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                <div>
                  Việc sẽ chuyển sang trạng thái <strong>Đã hủy</strong> và vẫn được tính thống kê đến hết ngày hôm nay (
                  <span className="tabular-nums font-semibold">{formatDisplayDate(today)}</span>).
                  {activeChildTasks.filter((c) => c.status !== 'HOAN_THANH').length > 0 &&
                    ' Các việc con chưa hoàn thành cũng sẽ được hủy theo.'}
                </div>
              </div>
              <input
                type="text"
                maxLength={300}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Nhập lý do hủy công việc (tùy chọn)..."
                className="w-full px-3 py-1.5 text-sm bg-white border border-red-200 rounded-lg focus:outline-none focus:border-red-600"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setShowCancelConfirm(false)}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  Quay lại
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleConfirmCancel}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-red-700 rounded-lg hover:bg-red-800 disabled:opacity-50"
                >
                  {saving ? 'Đang hủy...' : 'Xác nhận hủy việc'}
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-slate-200">
            <div>
              {canCancelCurrentTask && !showCancelConfirm && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setShowCancelConfirm(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-50"
                >
                  <Ban className="w-3.5 h-3.5" />
                  {isPendingCancel ? 'Xác nhận hủy bỏ' : 'Hủy công việc này'}
                </button>
              )}
            </div>

            <div className="flex items-center gap-3 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
              >
                Đóng
              </button>
              {!isLockedOrCancelled && (
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50"
                >
                  {saving ? 'Đang lưu...' : 'Lưu thay đổi'}
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
