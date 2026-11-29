# Security Summary

- **Reviewed Files**: 14 core files across database security rules (`firestore.rules`, `firebase-blueprint.json`), cryptographic helpers (`src/lib/cryptoAuth.ts`), data access & RBAC (`src/lib/firestoreService.ts`, `src/lib/rbac.ts`, `src/lib/firebase.ts`), Excel backup (`src/lib/excelBackup.ts`), domain models (`src/types/domain.ts`), and UI views (`src/App.tsx`, `src/components/TaskDetailDrawer.tsx`, `src/components/AdminView.tsx`, `src/components/AuthScreen.tsx`, `src/components/ProjectsView.tsx`, `src/components/WorkLogsView.tsx`).
- **Encryption Upgrade**: Expanded client-side AES-256-GCM encryption (`aes256gcm$...`) beyond account profiles and private PII to also encrypt sensitive operational text across work groups (`encryptedGroup`), projects (`encryptedProject`), tasks (`encryptedTask`), subtasks (`encryptedSubtask`), task comments (`encryptedComment`), task & system audit logs (`encryptedLog`), work logs (`encryptedWorkLog`), and work-log unlock reasons (`encryptedUnlock`), while keeping backward-compatible decoding for legacy plaintext records and adding an Admin one-click migration tool.

### Issues Resolved

| Area | Issue Identified | Resolution Implemented | File(s) |
| :--- | :--- | :--- | :--- |
| Locked Task Reopen | Any active space member could transition a locked task (`isLocked: true`) back to `isLocked: false` via direct Firestore update | Restricted the reopen update branch strictly to `isTaskReviewerOrLeadership(existing())` (leadership or assigned `reviewerId`) and verified encrypted task payload keys | `/firestore.rules` |
| Task Update Authorization | Any space member could update an unlocked task even if they were neither leadership, PM, nor a participant | Added `isTaskParticipantOrManager(existing())` gate on `tasks/{taskId}` updates and barred non-superadmin creation of pre-completed or pre-locked tasks | `/firestore.rules` |
| Subtask Integrity & Lock Guard | Subtask updates allowed changing immutable fields (`id`, `createdBy`, `createdAt`) and editing subtasks under locked tasks | Split `subtasks` rules into `create` (enforcing doc ID, `request.time`, unlocked parent, caller identity on `createdBy`) and `update` (only `isDone` when unlocked, or superadmin encryption migration) | `/firestore.rules` |
| Log & Comment Attribution | `comments`, `tasks/*/auditLogs`, `auditLogs`, and `workLogUnlocks` only checked that `authorId`/`actorId`/`unlockedBy` existed without binding to the caller's `boundUserIdInSpace(...)`, and lacked `allow update: if false` on append-only logs | Enforced caller identity binding (`boundUserIdInSpace(...)`), explicit document-ID matching on `create`, and immutable `allow update: if false` on comments and audit logs | `/firestore.rules` |
| Project Creation Escalation | Any active member (including `CHUYEN_VIEN`) could create projects directly, bypassing UI role checks | Added `isSpaceProjectCreator(spaceId)` restricting project creation to `ADMIN`, `TRUONG_PHONG`, `PHO_PHONG`, and `QUAN_LY_DU_AN`, and enforced `memberId == userId` on project members | `/firestore.rules` |
| WorkLog Update Task Check & Safe Binding | `workLogs` update did not validate existence of updated `taskId`, and multiple rules accessed `authBinding().data.userId` directly | Replaced direct `authBinding().data.userId` reads with null-safe `boundUserIdInSpace(...)`, enforced `exists(/tasks/$(incoming().taskId))` on update, and added Super Admin bypass for encryption migration on historical logs | `/firestore.rules` |
| Excel Import Parsing Hardening | Oversized Excel imports or crafted column headers (`__proto__`, `constructor`, `prototype`) could risk parser resource exhaustion or object-key pollution; imported sheets were stored unencrypted | Added a 15 MB file size limit, stripped prototype-polluting keys via `Object.create(null)` row sanitization, encrypted all imported entities with AES-256-GCM, and decrypted them cleanly on export | `/src/lib/excelBackup.ts` |

### Safeguards Verified

| Safeguard | Mechanism | Scope |
| :--- | :--- | :--- |
| AES-256-GCM Data Encryption | Per-space 256-bit key in `spaceKeys/DAMA2` (`allow list: if false`) encrypts user accounts, private PII, groups, projects, tasks, subtasks, comments, audit logs, work logs, and unlock reasons with placeholder redaction | `src/lib/cryptoAuth.ts`, `src/lib/firestoreService.ts`, `src/lib/excelBackup.ts`, `firestore.rules` |
| Designated Reviewer Approval | Transitioning a task to `HOAN_THANH` requires `existing().status == 'CHO_XAC_NHAN'`, `submissionStatus == 'DA_NOP'`, and caller matching `existing().reviewerId` | `firestore.rules`, `src/lib/rbac.ts` |
| Vietnam UTC+7 WorkLog Lock | Server-side `request.time + duration.time(7,0,0,0)` blocks retroactive or future work-log edits unless an explicit `workLogUnlocks/{uid}_{workDate}` record exists or caller is an Admin | `firestore.rules` |
| Strict Field & Schema Validation | Every collection validates exact allowed keys (`hasOnly`), required keys (`hasAll`), length bounds, enum values, and `^aes256gcm\$` pattern on encrypted payloads | `firestore.rules`, `firebase-blueprint.json` |

---

## PoC Verification

1. **Blocked Uninvolved Member Task Edit & Reopen Bypass (`tasks/{taskId}`)**:
   - **Test Vector**: Authenticated `CHUYEN_VIEN` user (`usr_staff_b`, not in `participantIds`, not `reviewerId`) attempts `updateDoc(doc(db, 'tasks', 'tsk_locked_1'), { isLocked: false, status: 'DANG_THUC_HIEN', submissionStatus: 'CHUA_NOP', reviewResult: 'CHUA_HOAN_THANH', reviewNote: 'Mở lại', updatedAt: serverTimestamp() })`.
   - **Rule Evaluation**: Fails both `isTaskParticipantOrManager(existing())` and `isTaskReviewerOrLeadership(existing())`, returning `PERMISSION_DENIED`.

2. **Blocked Privilege Escalation on Project Creation (`projects/{projectId}`)**:
   - **Test Vector**: Authenticated `CHUYEN_VIEN` user calls `setDoc(doc(db, 'projects', 'prj_rogue'), { ..., createdBy: 'usr_staff_b', pmId: 'usr_staff_b' })`.
   - **Rule Evaluation**: `isSpaceProjectCreator('DAMA2')` checks `activeUserRolesInSpace(uid, 'DAMA2').hasAny(['ADMIN', 'TRUONG_PHONG', 'PHO_PHONG', 'QUAN_LY_DU_AN'])` and evaluates to `false`, blocking the write before creation.

3. **Blocked Subtask Creator Spoofing & Locked Subtask Mutation (`tasks/{taskId}/subtasks/{subtaskId}`)**:
   - **Test Vector A (Immutable Field Tampering)**: Authenticated member updates `subtasks/sub_1` with `{ isDone: true, createdBy: 'usr_admin' }`.
   - **Rule Evaluation A**: Fails `incoming().createdBy == existing().createdBy` and `affectedKeys().hasOnly(['isDone'])`, returning `PERMISSION_DENIED`.
   - **Test Vector B (Locked Parent Task)**: Authenticated member attempts `updateDoc` toggling `isDone` when parent `tasks/{taskId}.isLocked == true`.
   - **Rule Evaluation B**: Fails `get(.../tasks/$(taskId)).data.isLocked == false`, returning `PERMISSION_DENIED`.

4. **Blocked Log/Comment Identity Spoofing & Post-Write Tampering**:
   - **Test Vector**: Authenticated user `usr_staff_b` submits `auditLogs/aud_fake` with `{ id: 'aud_fake', actorId: 'usr_mbfs_admin', ... }` or attempts `updateDoc` on an existing `comments/{commentId}` or `auditLogs/{logId}`.
   - **Rule Evaluation**: `create` fails `incoming().actorId == boundUserIdInSpace(incoming().departmentId)`; `update` is unconditionally denied by `allow update: if false`.

5. **Blocked Malformed Encrypted Payload Injection & Prototype-Polluting Excel Rows**:
   - **Test Vector A**: Client attempts to write `{ encryptedTask: 'plaintext_bypass', ... }` to `tasks/{taskId}`.
   - **Rule Evaluation A**: Fails `isOptionalEncryptedPayload(data, 'encryptedTask', 65536)` (`size() >= 24` and `matches('^aes256gcm\\$.*')`).
   - **Test Vector B**: Crafted Excel workbook containing columns named `__proto__`, `constructor`, or exceeding 15 MB is passed to `importDatabaseFromExcel`.
   - **Client Evaluation B**: `file.size > MAX_EXCEL_FILE_BYTES` rejects oversized workbooks immediately; `sanitizeSheetRow` allocates a null-prototype object and strips `__proto__`, `constructor`, and `prototype` keys.
