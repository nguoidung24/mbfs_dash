import React, { useMemo, useState } from 'react';
import { PlusCircle, UserPlus, X } from 'lucide-react';
import {
  PRIORITY_LABELS,
  Project,
  SystemConfig,
  TaskPriority,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import {
  canAssignToOthers,
  getAssignableUsers,
  isUserInGroup,
} from '../lib/rbac';
import { createNewTasks } from '../lib/firestoreService';
import { enumerateDateRange, formatDisplayDate, getVietnamNowParts } from '../lib/time';

interface CreateTaskModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: UserProfile;
  users: UserProfile[];
  groups: WorkGroup[];
  projects: Project[];
  config?: SystemConfig | null;
  defaultProjectId?: string;
  existingTaskCount: number;
  onSaved: (msg: string) => void;
}

export function CreateTaskModal({
  isOpen,
  onClose,
  currentUser,
  users,
  groups,
  projects,
  config = null,
  defaultProjectId = '',
  existingTaskCount,
  onSaved,
}: CreateTaskModalProps) {
  const { dateStr: today } = getVietnamNowParts();
  const allowPastDates = Boolean(config?.allowPastTaskDates);
  const canAssign = canAssignToOthers(currentUser, projects);

  const initialGroupId = currentUser.groupId || '';
  const initialProjectObj = defaultProjectId
    ? projects.find((p) => p.id === defaultProjectId) || null
    : null;
  const initialMode: 'ASSIGN' | 'SELF' = canAssign ? 'ASSIGN' : 'SELF';

  const [mode, setMode] = useState<'ASSIGN' | 'SELF'>(initialMode);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [groupId, setGroupId] = useState(initialGroupId);
  const [assigneeIds, setAssigneeIds] = useState<string[]>(() => {
    if (initialMode === 'SELF') return [currentUser.uid];
    if (initialGroupId) {
      return getAssignableUsers(
        currentUser,
        users,
        initialProjectObj,
        projects,
        groups,
        initialGroupId
      ).map((u) => u.uid);
    }
    return [];
  });
  const [reviewerId, setReviewerId] = useState(
    initialMode === 'SELF' ? currentUser.managerId || currentUser.uid : currentUser.uid
  );
  const [submitterId, setSubmitterId] = useState(() => {
    const initialGroup = initialGroupId ? groups.find((g) => g.id === initialGroupId) : null;
    if (initialGroup?.leaderId && users.some((u) => u.uid === initialGroup.leaderId && u.isActive)) {
      return initialGroup.leaderId;
    }
    return '';
  });
  const [priority, setPriority] = useState<TaskPriority>('TRUNG_BINH');
  const [startDate, setStartDate] = useState(today);
  const [dueDate, setDueDate] = useState(today);
  const [estimatedHours, setEstimatedHours] = useState('4');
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

  const assignableUsers = useMemo(
    () => getAssignableUsers(currentUser, users, selectedProject, projects, groups, groupId),
    [currentUser, users, selectedProject, projects, groups, groupId]
  );

  const potentialReviewers = useMemo(
    () => users.filter((u) => u.isActive),
    [users]
  );

  const showSubmitterSelect = mode === 'ASSIGN' && assigneeIds.length > 1;

  const submitterOptions = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const uid of assigneeIds) {
      const u = users.find((x) => x.uid === uid && x.isActive);
      if (u) map.set(u.uid, u);
    }
    return Array.from(map.values());
  }, [assigneeIds, users]);

  const effectiveSubmitterId = useMemo(() => {
    if (!showSubmitterSelect) return '';
    if (submitterId && submitterOptions.some((u) => u.uid === submitterId)) {
      return submitterId;
    }
    if (
      selectedGroup?.leaderId &&
      submitterOptions.some((u) => u.uid === selectedGroup.leaderId)
    ) {
      return selectedGroup.leaderId;
    }
    return submitterOptions[0]?.uid || '';
  }, [showSubmitterSelect, submitterId, submitterOptions, selectedGroup]);

  const multiDayInfo = useMemo(() => {
    if (!startDate || !dueDate || dueDate <= startDate) {
      return { dayCount: 1, exceedsLimit: false };
    }
    const dates = enumerateDateRange(startDate, dueDate, 92);
    return {
      dayCount: dates.length,
      exceedsLimit: dates.length > 90,
    };
  }, [startDate, dueDate]);

  if (!isOpen) return null;

  const isAssigneeListLocked = Boolean(groupId);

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
    if (mode === 'ASSIGN' && groupId) {
      setAssigneeIds(nextAssignable.map((u) => u.uid));
      return;
    }
    const allowedSet = new Set(nextAssignable.map((u) => u.uid));
    setAssigneeIds((prev) => prev.filter((id) => allowedSet.has(id)));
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
    if (mode === 'SELF') return;
    if (nextGroupId) {
      const nextIds = nextAssignable.map((u) => u.uid);
      setAssigneeIds(nextIds);
      const nextGroup = groups.find((g) => g.id === nextGroupId);
      if (nextGroup?.leaderId && users.some((u) => u.uid === nextGroup.leaderId && u.isActive)) {
        setSubmitterId(nextGroup.leaderId);
      } else {
        setSubmitterId(nextIds[0] || '');
      }
    } else {
      setAssigneeIds([]);
      setSubmitterId('');
    }
  }

  function toggleAssignee(uid: string) {
    if (isAssigneeListLocked) return;
    setAssigneeIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (!title.trim()) {
      setError('Vui lòng nhập tiêu đề công việc.');
      return;
    }

    const effectiveMode: 'ASSIGN' | 'SELF' = canAssign ? mode : 'SELF';
    const finalAssignees = effectiveMode === 'SELF' ? [currentUser.uid] : assigneeIds;
    const finalGroupId = effectiveMode === 'SELF' ? currentUser.groupId || '' : groupId;
    if (finalAssignees.length === 0) {
      setError('Vui lòng chọn ít nhất một người thực hiện.');
      return;
    }

    if (finalGroupId) {
      const hasOutsider = finalAssignees.some((uid) => {
        const u = users.find((usr) => usr.uid === uid);
        return !isUserInGroup(u, finalGroupId, groups);
      });
      if (hasOutsider) {
        setError(
          'Công việc đã phân cho nhóm phụ trách chỉ được giao cho nhân sự thuộc nhóm đó.'
        );
        return;
      }
    }

    const { dateStr: currentToday } = getVietnamNowParts();
    if (!allowPastDates) {
      if ((startDate && startDate < currentToday) || (dueDate && dueDate < currentToday)) {
        setError(
          'Không được chọn ngày trong quá khứ khi Tạo/Giao việc. Chỉ Trưởng phòng hoặc Quản trị hệ thống mới có thể bật "Đồng ý cho tạo việc trong quá khứ" trong mục Cấu hình & Lịch làm việc.'
        );
        return;
      }
    }
    if (startDate && dueDate && dueDate < startDate) {
      setError('Hạn hoàn thành không được nhỏ hơn ngày bắt đầu.');
      return;
    }
    if (multiDayInfo.exceedsLimit) {
      setError(
        'Khoảng thời gian tạo việc nhiều ngày tối đa 90 ngày mỗi lần. Vui lòng thu gọn khoảng ngày.'
      );
      return;
    }

    setSaving(true);
    try {
      const result = await createNewTasks({
        input: {
          title,
          description,
          projectId,
          groupId: finalGroupId,
          assigneeIds: finalAssignees,
          submitterId: showSubmitterSelect ? effectiveSubmitterId : '',
          reviewerId:
            reviewerId ||
            (mode === 'SELF' ? currentUser.managerId || currentUser.uid : currentUser.uid),
          priority,
          startDate,
          dueDate,
          estimatedHours: Number(estimatedHours) || 0,
          labels: [],
        },
        actor: currentUser,
        projects,
        groups,
        allUsers: users,
        existingTaskCount,
        config,
      });
      onSaved(result.message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể tạo công việc.');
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
              {canAssign ? 'Tạo / Giao việc mới' : 'Tạo việc mới'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {canAssign
                ? 'Khởi tạo công việc mới để giao cho nhân sự phụ trách hoặc tự tạo việc cá nhân'
                : 'Khởi tạo công việc mới cho bản thân'}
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
          {canAssign && (
            <div className="inline-flex p-1 bg-slate-100 rounded-lg gap-1">
              <button
                type="button"
                onClick={() => {
                  setMode('ASSIGN');
                  setReviewerId(currentUser.uid);
                  if (groupId) {
                    setAssigneeIds(assignableUsers.map((u) => u.uid));
                  } else {
                    setAssigneeIds([]);
                  }
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'ASSIGN'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <UserPlus className="w-3.5 h-3.5" />
                Giao việc
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('SELF');
                  setAssigneeIds([currentUser.uid]);
                  setReviewerId(currentUser.managerId || currentUser.uid);
                  setGroupId(currentUser.groupId || '');
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'SELF'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <PlusCircle className="w-3.5 h-3.5" />
                Tự tạo cho tôi
              </button>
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
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Ví dụ: Tổng hợp báo cáo công tác hành chính tháng 11"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700 focus:ring-1 focus:ring-blue-700"
            />
          </div>

          <div className={mode === 'ASSIGN' ? 'grid grid-cols-1 sm:grid-cols-2 gap-4' : ''}>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Thuộc dự án
              </label>
              <select
                value={projectId}
                onChange={(e) => handleProjectChange(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
              >
                <option value="">Việc thường xuyên / ngoài dự án</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code} — {p.name}
                  </option>
                ))}
              </select>
            </div>

            {mode === 'ASSIGN' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Phụ trách công việc
                </label>
                <select
                  value={groupId}
                  onChange={(e) => handleGroupChange(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
                >
                  <option value="">Không phân nhóm</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {mode === 'ASSIGN' ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs font-medium text-slate-700">
                  Người thực hiện <span className="text-red-600">*</span>
                  {selectedGroup ? (
                    <span className="ml-1.5 font-normal text-slate-500">
                      — Mặc định toàn bộ nhóm {selectedGroup.name} ({assignableUsers.length} người, không cho sửa)
                    </span>
                  ) : (
                    <span className="ml-1.5 font-normal text-slate-500">
                      — Không phân nhóm (chọn một hoặc nhiều người)
                    </span>
                  )}
                </label>
                {assigneeIds.length > 1 && (
                  <span className="text-xs text-blue-700 font-medium tabular-nums">
                    Hệ thống sẽ tạo {assigneeIds.length} công việc độc lập cho từng người thực hiện
                  </span>
                )}
              </div>

              <div className="max-h-44 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                {assignableUsers.length === 0 ? (
                  <div className="px-3 py-4 text-xs text-slate-500 text-center">
                    {selectedGroup
                      ? `Nhóm "${selectedGroup.name}" hiện chưa có nhân sự phù hợp để thực hiện công việc này.`
                      : 'Không có nhân sự phù hợp để phân công.'}
                  </div>
                ) : (
                  assignableUsers.map((u) => {
                    const checked = assigneeIds.includes(u.uid);
                    return (
                      <label
                        key={u.uid}
                        className={`flex items-center justify-between px-3 py-2 text-sm ${
                          isAssigneeListLocked
                            ? 'bg-slate-50/80 cursor-not-allowed'
                            : 'hover:bg-slate-50 cursor-pointer'
                        }`}
                      >
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isAssigneeListLocked}
                            onChange={() => toggleAssignee(u.uid)}
                            className="rounded border-slate-300 text-blue-700 focus:ring-blue-700 disabled:opacity-70 disabled:cursor-not-allowed"
                          />
                          <span className="text-slate-900 font-medium">{u.fullName}</span>
                          <span className="text-xs text-slate-500">
                            {u.employeeCode} · {u.title || 'Chuyên viên'}
                          </span>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
              Người thực hiện: <strong className="text-slate-900">{currentUser.fullName}</strong>
              <span className="mx-2 text-slate-300">·</span>
              Người xác nhận:{' '}
              <strong className="text-slate-900">
                {users.find(
                  (u) => u.uid === (reviewerId || currentUser.managerId || currentUser.uid)
                )?.fullName || currentUser.fullName}
              </strong>
            </div>
          )}

          {showSubmitterSelect && (
            <div className="p-3.5 rounded-lg bg-blue-50/70 border border-blue-200 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs font-semibold text-slate-800">
                  Người phụ trách nộp kết quả <span className="text-red-600">*</span>
                </label>
                <span className="text-[11px] text-blue-800">
                  Thành viên khác nộp cho người này xác nhận; người này nộp cho Người xác nhận
                </span>
              </div>
              <select
                value={effectiveSubmitterId}
                onChange={(e) => setSubmitterId(e.target.value)}
                required
                className="w-full px-3 py-2 text-sm bg-white border border-blue-300 rounded-lg focus:outline-none focus:border-blue-700"
              >
                {submitterOptions.length === 0 ? (
                  <option value="">Chọn người thực hiện trước</option>
                ) : (
                  submitterOptions.map((u) => (
                    <option key={u.uid} value={u.uid}>
                      {u.fullName} ({u.employeeCode} · {u.title || 'Chuyên viên'})
                      {selectedGroup?.leaderId === u.uid ? ' — Trưởng nhóm' : ''}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Người xác nhận
              </label>
              <select
                value={reviewerId}
                onChange={(e) => setReviewerId(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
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
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700"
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
                Giờ công việc
              </label>
              <input
                type="number"
                min="0"
                max="1000"
                step="0.5"
                value={estimatedHours}
                onChange={(e) => setEstimatedHours(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums focus:outline-none focus:border-blue-700"
              />
            </div>
          </div>

          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Ngày bắt đầu
                </label>
                <input
                  type="date"
                  min={allowPastDates ? undefined : today}
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums focus:outline-none focus:border-blue-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Hạn hoàn thành
                </label>
                <input
                  type="date"
                  min={allowPastDates ? undefined : today}
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums focus:outline-none focus:border-blue-700"
                />
              </div>
            </div>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              {allowPastDates
                ? 'Chế độ "Đồng ý cho tạo việc trong quá khứ" đang được bật — cho phép chọn ngày trước hôm nay.'
                : `Chỉ được chọn từ hôm nay (${formatDisplayDate(today)}) trở đi. Khi sang ngày mới sẽ không tạo được việc cho ngày hôm trước trừ khi Trưởng phòng hoặc Quản trị hệ thống bật "Đồng ý cho tạo việc trong quá khứ" trong Cấu hình & Lịch làm việc.`}
            </p>
            {multiDayInfo.dayCount > 1 && (
              <div
                className={`p-3 rounded-lg border text-xs leading-relaxed ${
                  multiDayInfo.exceedsLimit
                    ? 'bg-red-50 border-red-200 text-red-700'
                    : 'bg-blue-50/70 border-blue-200 text-blue-900'
                }`}
              >
                {multiDayInfo.exceedsLimit ? (
                  'Khoảng ngày vượt quá giới hạn tối đa 90 ngày mỗi lần tạo. Vui lòng chọn khoảng thời gian ngắn hơn.'
                ) : (
                  <>
                    Khoảng thời gian kéo dài{' '}
                    <strong className="tabular-nums">{multiDayInfo.dayCount} ngày</strong> (
                    {formatDisplayDate(startDate)} – {formatDisplayDate(dueDate)}): hệ thống sẽ tạo{' '}
                    <strong className="tabular-nums">
                      {multiDayInfo.dayCount *
                        Math.max(1, mode === 'SELF' ? 1 : assigneeIds.length)}{' '}
                      công việc độc lập
                    </strong>{' '}
                    (mỗi ngày 1 công việc riêng với{' '}
                    <strong className="tabular-nums">{Number(estimatedHours) || 0} giờ</strong>
                    {mode === 'ASSIGN' && assigneeIds.length > 1
                      ? ` cho mỗi người trong ${assigneeIds.length} nhân sự`
                      : ''}
                    ).
                  </>
                )}
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Mô tả chi tiết yêu cầu
            </label>
            <textarea
              rows={3}
              maxLength={5000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Nội dung hướng dẫn, tiêu chuẩn đầu ra, tài liệu liên quan..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-700 focus:ring-1 focus:ring-blue-700"
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-4 border-t border-slate-200">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50"
            >
              Hủy
            </button>
            <button
              type="submit"
              disabled={saving || multiDayInfo.exceedsLimit}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap"
            >
              {saving
                ? 'Đang tạo...'
                : multiDayInfo.dayCount > 1 && !multiDayInfo.exceedsLimit
                ? mode === 'SELF'
                  ? `Tạo ${multiDayInfo.dayCount} việc (${multiDayInfo.dayCount} ngày)`
                  : `Giao ${
                      multiDayInfo.dayCount * Math.max(1, assigneeIds.length)
                    } việc (${multiDayInfo.dayCount} ngày)`
                : mode === 'SELF'
                ? 'Tạo việc của tôi'
                : assigneeIds.length > 1
                ? `Giao việc (${assigneeIds.length} nhân sự)`
                : 'Xác nhận giao việc'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
