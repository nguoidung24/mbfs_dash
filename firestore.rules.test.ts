/**
 * Security Rule Verification Suite (Dirty Dozen Adversarial Payloads)
 * Maps each attack vector in security_spec.md to its rule enforcement invariant.
 */

export interface SecurityTestCase {
  id: number;
  name: string;
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  payload: Record<string, unknown>;
  expectedOutcome: 'PERMISSION_DENIED';
  enforcedByRule: string;
}

export const dirtyDozenSecurityCases: SecurityTestCase[] = [
  {
    id: 1,
    name: 'Unauthenticated Write Rejection on users',
    collection: 'users/usr_specialist_1',
    operation: 'create',
    payload: { uid: 'usr_specialist_1', roles: ['ADMIN'], isActive: true, departmentId: 'DAMA2' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'users create requires isSignedIn() and isValidUserProfile()',
  },
  {
    id: 2,
    name: 'Shadow Field Injection on tasks',
    collection: 'tasks/tsk_1',
    operation: 'create',
    payload: { id: 'tsk_1', title: 'Test', ghostAdminOverride: true },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidTask() enforces data.keys().hasOnly(...)',
  },
  {
    id: 3,
    name: 'Unverified Email Spoofing for Super Admin',
    collection: 'spaceKeys/DAMA2',
    operation: 'create',
    payload: { email_verified: false, email: 'message88tn@gmail.com' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isDefaultSpaceSuperAdmin() mandates request.auth.token.email_verified == true for message88tn@gmail.com',
  },
  {
    id: 4,
    name: 'Unauthenticated PII Read on private/info',
    collection: 'users/usr_other/private/info',
    operation: 'get',
    payload: { requester: null },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'private/info allow get requires isSignedIn()',
  },
  {
    id: 5,
    name: 'Invalid Task Status Enum Injection',
    collection: 'tasks/tsk_1',
    operation: 'update',
    payload: { status: 'INVALID_STATUS' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidTask() enforces strict task status enum allowlist',
  },
  {
    id: 6,
    name: 'Oversized Title Poisoning on tasks',
    collection: 'tasks/tsk_1',
    operation: 'update',
    payload: { title: 'x'.repeat(500) },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidTask() enforces title.size() <= 200',
  },
  {
    id: 7,
    name: 'Out-of-Range WorkLog Hours Fraud',
    collection: 'workLogs/wl_fraud',
    operation: 'create',
    payload: { workDate: '2026-01-01', workDateNum: 20260101, hours: 99 },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidWorkLog() enforces hours > 0 && hours <= 24',
  },
  {
    id: 8,
    name: 'Default Admin Account Deletion Attempt',
    collection: 'users/usr_mbfs_admin',
    operation: 'delete',
    payload: {},
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'users allow delete blocks deletion of defaultAdminUid(existing().departmentId)',
  },
  {
    id: 9,
    name: 'Invalid Encrypted Payload Prefix on WorkLogUnlock',
    collection: 'workLogUnlocks/usr_specialist_1_2026-01-01',
    operation: 'create',
    payload: { userId: 'usr_specialist_1', workDate: '1970-01-01', encryptedUnlock: 'plaintext' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isOptionalEncryptedPayload() enforces ^aes256gcm\\$.* format',
  },
  {
    id: 10,
    name: 'Path Variable Poisoning',
    collection: 'tasks/' + 'a'.repeat(500),
    operation: 'create',
    payload: { id: 'a'.repeat(500) },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'isValidId() enforces <= 128 chars and ^[a-zA-Z0-9_\\-]+$',
  },
  {
    id: 11,
    name: 'Client Timestamp Spoofing',
    collection: 'workLogs/wl_spoof',
    operation: 'create',
    payload: { createdAt: '2020-01-01T00:00:00Z' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'incoming().createdAt == request.time',
  },
  {
    id: 12,
    name: 'Cross-Department Query Scraping',
    collection: 'workLogs',
    operation: 'list',
    payload: { departmentId: 'OTHER_DEPT' },
    expectedOutcome: 'PERMISSION_DENIED',
    enforcedByRule: 'allow list enforces isSignedIn() && isListableSpaceId(resource.data.departmentId)',
  },
];
