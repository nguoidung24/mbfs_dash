import {
  collection,
  doc,
  getDocs,
  query,
  serverTimestamp,
  where,
  WriteBatch,
} from 'firebase/firestore';
import {
  Project,
  ReviewResult,
  RoleCode,
  SubmissionStatus,
  TaskItem,
  TaskPriority,
  TaskStatus,
  UserProfile,
  WorkGroup,
} from '../types/domain';
import { encryptJsonPayload } from './cryptoAuth';
import { db, getActiveSpaceId, handleFirestoreError, OperationType } from './firebase';
import {
  buildEncryptedTaskFields,
  decodeTasks,
  decodeUserProfiles,
  ENCRYPTED_PLACEHOLDER,
  encryptAccountData,
  getOrInitSpaceAesKey,
  isValidUsernameFormat,
  logSystemAudit,
  normalizeUsername,
  runBatchOps,
} from './firestoreService';
import { isRootGmailAdmin } from './rbac';
import { dateStrToNum, formatDisplayDate, getVietnamNowParts } from './time';

export const MAX_HTML_IMPORT_BYTES = 15 * 1024 * 1024;
export const SAMPLE_HTML_TEMPLATE_URL = '/assets/aistudio/C_ng_vi_c_aee855e2.html';

export interface ParsedHtmlWorkEntry {
  employeeKey: string;
  employeeName: string;
  employeeRole: string;
  stt: string;
  slotLabel: string;
  workDate: string; // YYYY-MM-DD
  title: string;
  hoursRaw: string;
  parsedHours: number | null;
  resultText: string;
}

export interface ParsedHtmlEmployee {
  employeeKey: string;
  stt: string;
  fullName: string;
  roleTitle: string;
  entryCount: number;
  blankHoursCount: number;
  explicitHoursTotal: number;
  leaveCount: number;
}

export interface ParsedHtmlSchedule {
  fileName: string;
  startDate: string; // YYYY-MM-DD or ''
  dates: string[];
  employees: ParsedHtmlEmployee[];
  entries: ParsedHtmlWorkEntry[];
  skippedLeaveCount: number;
  blankHoursCount: number;
}

export type EmployeeImportResolution =
  | { mode: 'MAP_EXISTING'; targetUid: string }
  | { mode: 'CREATE_PROFILE' }
  | { mode: 'SKIP' };

export type BlankHoursMode = 'NONE' | '4' | '8';

export interface HtmlImportOptions {
  groupByTitle: boolean;
  blankHoursMode: BlankHoursMode;
  defaultTaskStatus: 'HOAN_THANH' | 'DANG_THUC_HIEN';
  defaultGroupId: string;
  defaultProjectId: string;
  employeeResolutions: Record<string, EmployeeImportResolution>;
}

export interface HtmlImportResult {
  createdUsers: number;
  tasksCreated: number;
  tasksUpdated: number;
  skippedLockedTasks: number;
  workLogsCreated: number;
  workLogsUpdated: number;
  skippedEntries: number;
}

export function normalizeVietnameseName(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function stripVietnameseAccents(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function makeStableHtmlId(prefix: string, seed: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${prefix}_${h1.toString(36)}_${h2.toString(36)}`.slice(0, 64);
}

function extractCellText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push((node.textContent || '').replace(/\u00a0/g, ' '));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const elem = node as Element;
    const tag = elem.tagName.toUpperCase();
    if (tag === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlock = tag === 'P' || tag === 'DIV' || tag === 'LI';
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }
    for (let i = 0; i < elem.childNodes.length; i++) {
      walk(elem.childNodes[i]);
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
      parts.push('\n');
    }
  };
  walk(el);
  return parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1 && arr[idx - 1].length > 0))
    .join('\n')
    .trim();
}

function isLeaveMarker(text: string): boolean {
  const norm = normalizeVietnameseName(text);
  return /^(nghỉ(\s*(phép|ốm|lễ|việc|bù|thai\s*sản|không\s*lương|hưởng\s*lương|nửa\s*ngày))?|off)$/i.test(
    norm
  );
}

export function parseWorkHoursCell(raw: string): number | null {
  const cleaned = normalizeVietnameseName(raw);
  if (!cleaned) return null;
  if (/^(sáng|buổi\s*sáng|chiều|buổi\s*chiều|nửa\s*ngày)$/.test(cleaned)) {
    return 4;
  }
  if (/^(cả\s*ngày|1\s*ngày|nguyên\s*ngày)$/.test(cleaned)) {
    return 8;
  }
  const hmMatch = cleaned.match(/^(\d{1,2})\s*(?:h|giờ)\s*(\d{1,2})\s*(?:p|phút|m)?$/i);
  if (hmMatch) {
    const h = Number(hmMatch[1]);
    const m = Number(hmMatch[2]);
    const val = h + m / 60;
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.min(24, Math.round(val * 100) / 100);
  }
  const numMatch = cleaned
    .replace(',', '.')
    .match(/^(\d+(?:\.\d+)?)\s*(h|giờ|g|hrs?|tiếng)?$/i);
  if (!numMatch) return null;
  const val = Number(numMatch[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  return Math.min(24, Math.round(val * 100) / 100);
}

function buildTableGrid(table: HTMLTableElement): string[][] {
  const grid: string[][] = [];
  const rows = Array.from(table.querySelectorAll('tr'));
  let targetRowIdx = 0;

  for (const tr of rows) {
    if (tr.querySelector('.freezebar-horizontal-handle')) continue;
    const rawCells = Array.from(tr.children).filter((child) => {
      const tag = child.tagName.toUpperCase();
      if (tag !== 'TD' && tag !== 'TH') return false;
      if (child.classList.contains('freezebar-cell')) return false;
      return true;
    });
    if (rawCells.length === 0) continue;

    if (!grid[targetRowIdx]) grid[targetRowIdx] = [];
    let colIdx = 0;

    for (const cell of rawCells) {
      while (grid[targetRowIdx][colIdx] !== undefined) {
        colIdx += 1;
      }
      const rowspan = Math.max(1, Number(cell.getAttribute('rowspan')) || 1);
      const colspan = Math.max(1, Number(cell.getAttribute('colspan')) || 1);
      const text = extractCellText(cell);

      for (let r = 0; r < rowspan; r++) {
        const destRow = targetRowIdx + r;
        if (!grid[destRow]) grid[destRow] = [];
        for (let c = 0; c < colspan; c++) {
          if (grid[destRow][colIdx + c] === undefined) {
            grid[destRow][colIdx + c] = text;
          }
        }
      }
      colIdx += colspan;
    }
    targetRowIdx += 1;
  }
  return grid;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function toIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseRawDateToken(
  raw: string
): { a: number; b: number; year: number | null; isIso?: boolean } | null {
  const s = raw.trim();
  if (!s) return null;
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    return {
      a: Number(isoMatch[3]),
      b: Number(isoMatch[2]),
      year: Number(isoMatch[1]),
      isIso: true,
    };
  }
  const slashMatch = s.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/);
  if (slashMatch) {
    let year: number | null = null;
    if (slashMatch[3]) {
      const y = Number(slashMatch[3]);
      year = y < 100 ? 2000 + y : y;
    }
    return {
      a: Number(slashMatch[1]),
      b: Number(slashMatch[2]),
      year,
    };
  }
  return null;
}

function resolveScheduleDates(
  rawColumnDateHeaders: string[],
  startDateRaw: string
): { startDateIso: string; resolvedColumnDates: string[] } {
  const fallbackYear = Number(getVietnamNowParts().dateStr.slice(0, 4)) || new Date().getFullYear();

  const firstColToken = rawColumnDateHeaders
    .map((h) => parseRawDateToken(h))
    .find((t) => t !== null);

  let anchorYear = fallbackYear;
  let startDateIso = '';

  const startToken = parseRawDateToken(startDateRaw);
  if (startToken && startToken.year) {
    let day = startToken.a;
    let month = startToken.b;
    if (!startToken.isIso) {
      if (startToken.a <= 12 && startToken.b > 12) {
        // MM/DD/YYYY (e.g. 11/23/2026)
        month = startToken.a;
        day = startToken.b;
      } else if (startToken.a <= 12 && startToken.b <= 12 && firstColToken && !firstColToken.isIso) {
        // Disambiguate MM/DD vs DD/MM using first column D/M
        if (startToken.b === firstColToken.a && startToken.a === firstColToken.b) {
          month = startToken.a;
          day = startToken.b;
        }
      }
    }
    if (isValidCalendarDate(startToken.year, month, day)) {
      anchorYear = startToken.year;
      startDateIso = toIsoDate(startToken.year, month, day);
    }
  }

  let runningYear = anchorYear;
  let prevMonth: number | null = null;

  const resolvedColumnDates = rawColumnDateHeaders.map((raw) => {
    const tok = parseRawDateToken(raw);
    if (!tok) return '';

    if (tok.isIso && tok.year) {
      if (isValidCalendarDate(tok.year, tok.b, tok.a)) {
        runningYear = tok.year;
        prevMonth = tok.b;
        return toIsoDate(tok.year, tok.b, tok.a);
      }
      return '';
    }

    const day = tok.a;
    const month = tok.b;
    let year = tok.year ?? runningYear;
    if (!tok.year && prevMonth !== null && prevMonth === 12 && month === 1) {
      year += 1;
    }
    if (!isValidCalendarDate(year, month, day)) return '';
    runningYear = year;
    prevMonth = month;
    return toIsoDate(year, month, day);
  });

  if (!startDateIso) {
    startDateIso = resolvedColumnDates.find(Boolean) || '';
  }

  return { startDateIso, resolvedColumnDates };
}

interface DaySlotColumn {
  contentCol: number;
  hoursCol: number;
  resultCol: number;
}

export function parseWorkScheduleHtml(
  htmlContent: string,
  fileName = 'cong_viec.html'
): ParsedHtmlSchedule {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlContent, 'text/html');
  const waffleTables = Array.from(doc.querySelectorAll('table.waffle')) as HTMLTableElement[];
  const allTables =
    waffleTables.length > 0
      ? waffleTables
      : (Array.from(doc.querySelectorAll('table')) as HTMLTableElement[]);

  if (allTables.length === 0) {
    throw new Error('Không tìm thấy bảng dữ liệu hợp lệ trong file HTML.');
  }

  const allEntries: ParsedHtmlWorkEntry[] = [];
  const empMap = new Map<string, ParsedHtmlEmployee>();
  const allDatesSet = new Set<string>();
  let detectedStartDate = '';
  let skippedLeaveCount = 0;
  let blankHoursCount = 0;

  for (const table of allTables) {
    const grid = buildTableGrid(table);
    if (grid.length < 3) continue;

    // Find sub-header row containing "Nội dung CV"
    let subHeaderRowIdx = -1;
    let daySlots: DaySlotColumn[] = [];
    for (let r = 0; r < Math.min(grid.length, 25); r++) {
      const row = grid[r] || [];
      const slots: DaySlotColumn[] = [];
      for (let c = 0; c < row.length; c++) {
        const cell = normalizeVietnameseName(row[c] || '');
        if (/^nội\s*dung(\s*cv|\s*công\s*việc)?$/.test(cell)) {
          const next1 = normalizeVietnameseName(row[c + 1] || '');
          const next2 = normalizeVietnameseName(row[c + 2] || '');
          const hoursCol = /thời\s*gian|giờ/.test(next1) ? c + 1 : c + 1;
          const resultCol = /kết\s*quả/.test(next2) ? c + 2 : c + 2;
          slots.push({ contentCol: c, hoursCol, resultCol });
        }
      }
      if (slots.length > 0) {
        subHeaderRowIdx = r;
        daySlots = slots;
        break;
      }
    }

    if (subHeaderRowIdx === -1 || daySlots.length === 0) continue;

    // Locate employee info columns (STT, CBNV, Vai trò, slot label)
    let sttCol = -1;
    let nameCol = -1;
    let roleCol = -1;
    let startDateRaw = '';

    for (let r = 0; r <= subHeaderRowIdx; r++) {
      const row = grid[r] || [];
      for (let c = 0; c < daySlots[0].contentCol; c++) {
        const cellNorm = normalizeVietnameseName(row[c] || '');
        if (!cellNorm) continue;
        if (cellNorm === 'stt') sttCol = c;
        if (/^(cbnv|họ\s*(và\s*)?tên|nhân\s*(sự|viên))$/.test(cellNorm)) nameCol = c;
        if (/^(vai\s*trò|chức\s*(vụ|danh))$/.test(cellNorm)) roleCol = c;
        if (/ngày\s*bắt\s*đầu/.test(cellNorm)) {
          for (let k = c + 1; k < row.length; k++) {
            const candidate = (row[k] || '').trim();
            if (candidate && parseRawDateToken(candidate)) {
              startDateRaw = candidate;
              break;
            }
          }
        }
      }
    }

    if (nameCol === -1) {
      // Fallback: pick column before roleCol or first slot if formatted slightly differently
      nameCol = sttCol >= 0 ? sttCol + 1 : 2;
    }
    const slotLabelCol =
      daySlots[0].contentCol > (roleCol >= 0 ? roleCol : nameCol) + 1
        ? daySlots[0].contentCol - 1
        : (roleCol >= 0 ? roleCol : nameCol) + 1;

    // Find raw date header for each daySlot in rows above subHeaderRowIdx
    const rawColDateHeaders = daySlots.map((slot) => {
      for (let r = subHeaderRowIdx - 1; r >= 0; r--) {
        const val = (grid[r]?.[slot.contentCol] || '').trim();
        if (val && parseRawDateToken(val)) return val;
      }
      return '';
    });

    const { startDateIso, resolvedColumnDates } = resolveScheduleDates(
      rawColDateHeaders,
      startDateRaw
    );
    if (!detectedStartDate && startDateIso) {
      detectedStartDate = startDateIso;
    }

    for (const d of resolvedColumnDates) {
      if (d) allDatesSet.add(d);
    }

    // Parse data rows
    let activeStt = '';
    let activeName = '';
    let activeRole = '';

    for (let r = subHeaderRowIdx + 1; r < grid.length; r++) {
      const row = grid[r] || [];
      const rowStt = sttCol >= 0 ? (row[sttCol] || '').trim() : '';
      const rowName = (row[nameCol] || '').trim();
      const rowRole = roleCol >= 0 ? (row[roleCol] || '').trim() : '';
      const rowSlot = slotLabelCol < daySlots[0].contentCol ? (row[slotLabelCol] || '').trim() : '';

      const hasAnyDayContent = daySlots.some(
        (s) =>
          (row[s.contentCol] || '').trim().length > 0 ||
          (row[s.resultCol] || '').trim().length > 0
      );

      if (rowName) {
        activeName = rowName;
        activeStt = rowStt;
        activeRole = rowRole;
      } else if (!rowSlot && !hasAnyDayContent) {
        // Empty trailing padding row
        continue;
      }

      if (!activeName) continue;

      const employeeKey = normalizeVietnameseName(activeName);
      if (!empMap.has(employeeKey)) {
        empMap.set(employeeKey, {
          employeeKey,
          stt: activeStt,
          fullName: activeName,
          roleTitle: activeRole,
          entryCount: 0,
          blankHoursCount: 0,
          explicitHoursTotal: 0,
          leaveCount: 0,
        });
      }
      const empSummary = empMap.get(employeeKey)!;

      for (let slotIdx = 0; slotIdx < daySlots.length; slotIdx++) {
        const slot = daySlots[slotIdx];
        const workDate = resolvedColumnDates[slotIdx];
        if (!workDate) continue;

        const rawTitle = (row[slot.contentCol] || '').replace(/\s+/g, ' ').trim();
        if (!rawTitle) continue;

        if (isLeaveMarker(rawTitle)) {
          skippedLeaveCount += 1;
          empSummary.leaveCount += 1;
          continue;
        }

        const hoursRaw = (row[slot.hoursCol] || '').trim();
        const parsedHours = parseWorkHoursCell(hoursRaw);
        const resultText = (row[slot.resultCol] || '').trim();

        empSummary.entryCount += 1;
        if (parsedHours === null) {
          empSummary.blankHoursCount += 1;
          blankHoursCount += 1;
        } else {
          empSummary.explicitHoursTotal = Math.round((empSummary.explicitHoursTotal + parsedHours) * 100) / 100;
        }

        allEntries.push({
          employeeKey,
          employeeName: activeName,
          employeeRole: activeRole,
          stt: activeStt,
          slotLabel: rowSlot,
          workDate,
          title: rawTitle.slice(0, 200),
          hoursRaw,
          parsedHours,
          resultText,
        });
      }
    }
  }

  if (allEntries.length === 0) {
    throw new Error(
      'Không đọc được dữ liệu công việc nào từ file HTML. Vui lòng kiểm tra file đúng theo mẫu bảng công việc.'
    );
  }

  const dates = Array.from(allDatesSet).sort();

  return {
    fileName,
    startDate: detectedStartDate || dates[0] || '',
    dates,
    employees: Array.from(empMap.values()),
    entries: allEntries,
    skippedLeaveCount,
    blankHoursCount,
  };
}

export function matchHtmlEmployeesToUsers(
  employees: ParsedHtmlEmployee[],
  users: UserProfile[]
): Record<string, EmployeeImportResolution> {
  const byExactName = new Map<string, UserProfile>();
  const byNoAccentName = new Map<string, UserProfile>();

  for (const u of users) {
    const exact = normalizeVietnameseName(u.fullName || '');
    if (exact && !byExactName.has(exact)) {
      byExactName.set(exact, u);
    }
    const noAcc = normalizeVietnameseName(stripVietnameseAccents(u.fullName || ''));
    if (noAcc && !byNoAccentName.has(noAcc)) {
      byNoAccentName.set(noAcc, u);
    }
  }

  const res: Record<string, EmployeeImportResolution> = {};
  for (const emp of employees) {
    const exact = normalizeVietnameseName(emp.fullName);
    const noAcc = normalizeVietnameseName(stripVietnameseAccents(emp.fullName));
    const matched = byExactName.get(exact) || byNoAccentName.get(noAcc);
    if (matched) {
      res[emp.employeeKey] = { mode: 'MAP_EXISTING', targetUid: matched.uid };
    } else {
      res[emp.employeeKey] = { mode: 'CREATE_PROFILE' };
    }
  }
  return res;
}

function buildGeneratedUsername(fullName: string, taken: Set<string>): string {
  const tokens = stripVietnameseAccents(fullName)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let base =
    tokens.length >= 2
      ? `${tokens[tokens.length - 1]}.${tokens.slice(0, -1).map((t) => t[0]).join('')}`
      : tokens[0] || 'nhansu';
  base = normalizeUsername(base).slice(0, 28);
  if (!isValidUsernameFormat(base)) {
    base = 'nhansu';
  }
  let candidate = base;
  let suffix = 2;
  while (taken.has(candidate)) {
    candidate = `${base.slice(0, 24)}${suffix}`;
    suffix += 1;
  }
  taken.add(candidate);
  return candidate;
}

export async function importWorkScheduleFromHtml(params: {
  parsed: ParsedHtmlSchedule;
  options: HtmlImportOptions;
  actor: UserProfile;
  groups: WorkGroup[];
  projects: Project[];
}): Promise<HtmlImportResult> {
  const { parsed, options, actor, groups, projects } = params;
  if (!isRootGmailAdmin(actor)) {
    throw new Error(
      'Chỉ tài khoản Quản trị hệ thống gốc (đăng nhập bằng Gmail) mới có quyền import dữ liệu bảng công việc.'
    );
  }
  const spaceId = getActiveSpaceId();
  const spaceKey = await getOrInitSpaceAesKey(spaceId);
  const { dateNum: todayNum } = getVietnamNowParts();

  const result: HtmlImportResult = {
    createdUsers: 0,
    tasksCreated: 0,
    tasksUpdated: 0,
    skippedLockedTasks: 0,
    workLogsCreated: 0,
    workLogsUpdated: 0,
    skippedEntries: 0,
  };

  try {
    const [existingUsersSnap, existingTasksSnap, existingWlSnap, existingUlSnap] = await Promise.all([
      getDocs(query(collection(db, 'users'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'tasks'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogs'), where('departmentId', '==', spaceId))),
      getDocs(query(collection(db, 'workLogUnlocks'), where('departmentId', '==', spaceId))),
    ]);

    const existingUsersRawMap = new Map(
      existingUsersSnap.docs.map((d) => [d.id, d.data() as Record<string, unknown>])
    );
    const decodedUsers = await decodeUserProfiles(
      existingUsersSnap.docs.map((d) => d.data() as Record<string, unknown>),
      spaceId
    );
    const usersById = new Map(decodedUsers.map((u) => [u.uid, u]));
    const takenUsernames = new Set(
      decodedUsers.map((u) => normalizeUsername(u.username || '')).filter(Boolean)
    );

    const decodedExistingTasks = await decodeTasks(
      existingTasksSnap.docs.map((d) => d.data() as Record<string, unknown>),
      spaceId
    );
    const existingTasksMap = new Map<string, TaskItem>(
      decodedExistingTasks.map((t) => [t.id, t])
    );
    const existingWlIds = new Set(existingWlSnap.docs.map((d) => d.id));
    const existingUlIds = new Set(existingUlSnap.docs.map((d) => d.id));

    const adminAndManagerUids = decodedUsers
      .filter(
        (u) =>
          u.isActive &&
          (u.roles.includes('ADMIN') ||
            u.roles.includes('TRUONG_PHONG') ||
            u.roles.includes('PHO_PHONG'))
      )
      .map((u) => u.uid);

    // 1. Resolve or create UserProfiles for employees in HTML
    const employeeToUser = new Map<string, UserProfile>();
    const userOps: Array<(b: WriteBatch) => void> = [];

    for (const emp of parsed.employees) {
      const resolution = options.employeeResolutions[emp.employeeKey] || { mode: 'SKIP' };
      if (resolution.mode === 'SKIP') continue;

      if (resolution.mode === 'MAP_EXISTING') {
        const existingUser = usersById.get(resolution.targetUid);
        if (existingUser) {
          employeeToUser.set(emp.employeeKey, existingUser);
        }
        continue;
      }

      // CREATE_PROFILE (unlinked profile authUid: '', admin can activate Firebase Auth anytime)
      const uid = makeStableHtmlId('usr_html', `${spaceId}|${emp.employeeKey}`);
      const alreadyUser = usersById.get(uid);
      if (alreadyUser) {
        employeeToUser.set(emp.employeeKey, alreadyUser);
        continue;
      }

      const username = buildGeneratedUsername(emp.fullName, takenUsernames);
      const slug = stripVietnameseAccents(emp.fullName)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 18);
      const employeeCode = `NV_${slug || uid.slice(-6)}`.slice(0, 32);
      const title = emp.roleTitle.trim().slice(0, 120);
      const roles: RoleCode[] = ['CHUYEN_VIEN'];
      const groupId = options.defaultGroupId.trim().slice(0, 64);

      const encryptedAccount = await encryptAccountData(spaceKey, {
        username,
        employeeCode,
        fullName: emp.fullName.trim().slice(0, 120) || employeeCode,
        title,
        email: '',
      });

      const rawExisting = existingUsersRawMap.get(uid);
      userOps.push((b) =>
        b.set(doc(db, 'users', uid), {
          uid,
          authUid: '',
          encryptedAccount,
          mustChangePassword: false,
          roles,
          groupId,
          managerId: actor.uid,
          isActive: true,
          departmentId: spaceId,
          createdAt: rawExisting?.createdAt || serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      const newProfile: UserProfile = {
        uid,
        authUid: '',
        encryptedAccount,
        mustChangePassword: false,
        username,
        employeeCode,
        fullName: emp.fullName.trim().slice(0, 120) || employeeCode,
        title,
        email: '',
        roles,
        groupId,
        managerId: actor.uid,
        isActive: true,
        departmentId: spaceId,
      };
      usersById.set(uid, newProfile);
      employeeToUser.set(emp.employeeKey, newProfile);
      result.createdUsers += 1;
    }

    if (userOps.length > 0) {
      await runBatchOps(userOps);
    }

    // 2. Build grouped or per-day tasks + workLogs
    const selectedProject = projects.find((p) => p.id === options.defaultProjectId) || null;
    const defaultGroup = groups.find((g) => g.id === options.defaultGroupId) || null;

    interface TaskBucket {
      seed: string;
      assignee: UserProfile;
      title: string;
      entries: ParsedHtmlWorkEntry[];
    }

    const buckets = new Map<string, TaskBucket>();

    for (let i = 0; i < parsed.entries.length; i++) {
      const entry = parsed.entries[i];
      const assignee = employeeToUser.get(entry.employeeKey);
      if (!assignee) {
        result.skippedEntries += 1;
        continue;
      }

      const key = options.groupByTitle
        ? `${assignee.uid}|${normalizeVietnameseName(entry.title)}`
        : `${assignee.uid}|${entry.workDate}|${i}|${normalizeVietnameseName(entry.title)}`;

      if (!buckets.has(key)) {
        buckets.set(key, {
          seed: `${spaceId}|${key}`,
          assignee,
          title: entry.title,
          entries: [],
        });
      }
      buckets.get(key)!.entries.push(entry);
    }

    const resolveEntryHours = (entry: ParsedHtmlWorkEntry): number | null => {
      if (entry.parsedHours !== null && entry.parsedHours > 0) return entry.parsedHours;
      if (options.blankHoursMode === '4') return 4;
      if (options.blankHoursMode === '8') return 8;
      return null;
    };

    const taskOps: Array<(b: WriteBatch) => void> = [];
    const wlOps: Array<(b: WriteBatch) => void> = [];
    const ulOps: Array<(b: WriteBatch) => void> = [];
    const unlockedKeys = new Set<string>(existingUlIds);

    let seq = 1;
    const isCompleted = options.defaultTaskStatus === 'HOAN_THANH';
    const monthTag = (parsed.startDate || '').slice(2, 7).replace('-', '') || 'HTML';

    for (const bucket of buckets.values()) {
      const taskId = makeStableHtmlId('tsk_html', bucket.seed);
      const existingTask = existingTasksMap.get(taskId);
      const sortedEntries = [...bucket.entries].sort((a, b) =>
        a.workDate.localeCompare(b.workDate)
      );
      const startDate = sortedEntries[0].workDate;
      const dueDate = sortedEntries[sortedEntries.length - 1].workDate;

      const entryHoursList = sortedEntries.map((e) => ({
        entry: e,
        hours: resolveEntryHours(e),
      }));

      const totalHours = Math.min(
        10000,
        Math.round(
          entryHoursList.reduce((sum, item) => sum + (item.hours || 0), 0) * 100
        ) / 100
      );

      const resultsFormatted = sortedEntries
        .map((e) => {
          if (!e.resultText) return '';
          return sortedEntries.length > 1
            ? `[${formatDisplayDate(e.workDate)}] ${e.resultText}`
            : e.resultText;
        })
        .filter(Boolean)
        .join('\n');

      const latestResult =
        [...sortedEntries].reverse().find((e) => e.resultText)?.resultText || '';

      const assignee = bucket.assignee;
      const taskGroupId = (assignee.groupId || defaultGroup?.id || '').trim().slice(0, 128);
      const groupObj = groups.find((g) => g.id === taskGroupId);
      const reviewerId =
        (assignee.managerId && usersById.has(assignee.managerId) ? assignee.managerId : '') ||
        actor.uid;

      const participantIds = Array.from(
        new Set([
          existingTask?.creatorId || actor.uid,
          assignee.uid,
          reviewerId,
          actor.uid,
          ...(groupObj?.leaderId ? [groupObj.leaderId] : []),
          ...(selectedProject?.pmId ? [selectedProject.pmId] : []),
          ...adminAndManagerUids,
        ])
      ).slice(0, 50);

      const code = existingTask?.code || `HT${monthTag}-${String(seq).padStart(3, '0')}`.slice(0, 32);
      seq += 1;

      const status: TaskStatus = isCompleted ? 'HOAN_THANH' : 'DANG_THUC_HIEN';
      const submissionStatus: SubmissionStatus = isCompleted ? 'DA_NOP' : 'CHUA_NOP';
      const reviewResult: ReviewResult = isCompleted ? 'DA_HOAN_THANH' : 'CHO_XAC_NHAN';
      const priority: TaskPriority = 'TRUNG_BINH';

      if (existingTask?.isLocked) {
        result.skippedLockedTasks += 1;
      } else {
        const encryptedFields = await buildEncryptedTaskFields(spaceKey, {
          code,
          title: bucket.title,
          description: resultsFormatted.slice(0, 5000),
          submissionNote: latestResult.slice(0, 1000),
          reviewNote: isCompleted ? 'Import từ bảng công việc HTML' : '',
          startDate,
          dueDate,
          estimatedHours: totalHours,
          labels: ['Import HTML'],
          submitterId: isCompleted ? assignee.uid : '',
          assignmentPeriods: [
            {
              userId: assignee.uid,
              fromDate: startDate,
            },
          ],
        });

        if (existingTask) {
          taskOps.push((b) =>
            b.update(doc(db, 'tasks', taskId), {
              ...encryptedFields,
              projectId: selectedProject?.id || existingTask.projectId || '',
              groupId: taskGroupId,
              assigneeId: assignee.uid,
              reviewerId,
              parentTaskId: existingTask.parentTaskId || '',
              priority,
              status,
              submissionStatus,
              reviewResult,
              isLocked: false,
              participantIds,
              updatedAt: serverTimestamp(),
            })
          );
          result.tasksUpdated += 1;
        } else {
          taskOps.push((b) =>
            b.set(doc(db, 'tasks', taskId), {
              id: taskId,
              ...encryptedFields,
              projectId: selectedProject?.id || '',
              groupId: taskGroupId,
              creatorId: actor.uid,
              assigneeId: assignee.uid,
              reviewerId,
              parentTaskId: '',
              priority,
              status,
              submissionStatus,
              reviewResult,
              isLocked: false,
              participantIds,
              departmentId: spaceId,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          );
          result.tasksCreated += 1;
        }
      }

      // Create/update WorkLogs for entries with hours > 0
      const viewerIds = Array.from(
        new Set([
          assignee.uid,
          reviewerId,
          actor.uid,
          ...(groupObj?.leaderId ? [groupObj.leaderId] : []),
          ...adminAndManagerUids,
        ])
      ).slice(0, 30);

      for (let idx = 0; idx < entryHoursList.length; idx++) {
        const { entry, hours } = entryHoursList[idx];
        if (hours === null || hours <= 0) continue;

        const workDate = entry.workDate;
        const workDateNum = dateStrToNum(workDate);
        if (workDateNum < 20200101 || workDateNum > 21001231) continue;

        const wlId = makeStableHtmlId(
          'wl_html',
          `${spaceId}|${assignee.uid}|${workDate}|${taskId}|${idx}`
        );
        const cleanHours = Math.min(24, Math.max(0.25, hours));
        const progressPercent = isCompleted ? 100 : 50;
        const note = (entry.resultText || entry.title).trim().slice(0, 1000) || 'Nhật ký làm việc';

        if (workDateNum < todayNum) {
          const unlockKey = `${assignee.uid}_${workDate}`.slice(0, 128);
          if (!unlockedKeys.has(unlockKey)) {
            const encryptedUnlock = await encryptJsonPayload(spaceKey, {
              workDate,
              reason: 'Import nhật ký công việc từ file HTML',
            });
            ulOps.push((b) =>
              b.set(doc(db, 'workLogUnlocks', unlockKey), {
                id: unlockKey,
                userId: assignee.uid,
                workDate: '1970-01-01',
                unlockedBy: actor.uid,
                reason: ENCRYPTED_PLACEHOLDER,
                encryptedUnlock,
                departmentId: spaceId,
                unlockedAt: serverTimestamp(),
              })
            );
            unlockedKeys.add(unlockKey);
          }
        }

        const encryptedWorkLog = await encryptJsonPayload(spaceKey, {
          workDate,
          workDateNum,
          hours: cleanHours,
          progressPercent,
          note,
        });

        if (existingWlIds.has(wlId)) {
          wlOps.push((b) =>
            b.update(doc(db, 'workLogs', wlId), {
              taskId,
              projectId: selectedProject?.id || '',
              workDate: '1970-01-01',
              workDateNum: 19700101,
              hours: 1,
              progressPercent: 0,
              note: ENCRYPTED_PLACEHOLDER,
              encryptedWorkLog,
              viewerIds,
              updatedAt: serverTimestamp(),
            })
          );
          result.workLogsUpdated += 1;
        } else {
          wlOps.push((b) =>
            b.set(doc(db, 'workLogs', wlId), {
              id: wlId,
              userId: assignee.uid,
              taskId,
              projectId: selectedProject?.id || '',
              workDate: '1970-01-01',
              workDateNum: 19700101,
              hours: 1,
              progressPercent: 0,
              note: ENCRYPTED_PLACEHOLDER,
              encryptedWorkLog,
              viewerIds,
              departmentId: spaceId,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          );
          result.workLogsCreated += 1;
        }
      }
    }

    if (taskOps.length > 0) await runBatchOps(taskOps);
    if (ulOps.length > 0) await runBatchOps(ulOps);
    if (wlOps.length > 0) await runBatchOps(wlOps);

    await logSystemAudit({
      actor,
      action: 'Import công việc từ file HTML',
      targetType: 'system',
      targetId: spaceId,
      detail: `Import từ ${parsed.fileName}: +${result.createdUsers} nhân sự, ${result.tasksCreated} công việc mới (${result.tasksUpdated} cập nhật), ${result.workLogsCreated} nhật ký giờ mới (${result.workLogsUpdated} cập nhật).`,
      allUsers: Array.from(usersById.values()),
    });

    return result;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'htmlWorkImport');
  }
}
