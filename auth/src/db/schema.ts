import { sql } from 'drizzle-orm'
import { type CliCredentialScope } from '../packages/authentication/index.js'
import type { AccessReviewReport } from '../packages/authentication/lib/compliance/accessReview.js'
import type { JobRun } from '../packages/jobs/lib/jobsTypes.js'
import type { LineageOp } from '../packages/namespaces/lib/lineage.js'
import type { DesktopSession } from '../packages/desktop-sessions/lib/sessionsTypes.js'
import type { MetaRecord } from '../packages/platform/lib/metaTypes.js'
import type { MetaRevision } from '../packages/platform/lib/metaStore.js'
import type { NotificationUser } from '../packages/notifications/lib/notificationsStore.js'
import type { NotificationPreferences } from '../packages/notifications/lib/notificationsTypes.js'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'


const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' })

export const instancePermissions = pgTable(
  'instance_permissions',
  {
    userKey: text('user_key').notNull(),
    permission: text('permission').notNull(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userKey, t.permission] })],
)

export const instanceTraining = pgTable('instance_training', {
  userKey: text('user_key').primaryKey(),
})

export const namespaces = pgTable(
  'namespaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    basePermission: text('base_permission').notNull(),
    membersCanCreateRepos: boolean('members_can_create_repos').notNull(),
    createdAt: ts('created_at').notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [uniqueIndex('namespaces_name').on(t.name)],
)

/** Append-only successive states of namespace settings (GxP ticket 21). Keyed by stable namespace id. */
export const namespaceSettingsVersions = pgTable(
  'namespace_settings_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull(),
    basePermission: text('base_permission').notNull(),
    membersCanCreateRepos: boolean('members_can_create_repos').notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('namespace_settings_versions_ns_from_idx').on(t.namespaceId, t.validFrom)],
)

export const repositories = pgTable(
  'repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [uniqueIndex('repositories_namespace_name').on(t.namespaceId, t.name)],
)

/** Successive repository settings snapshots (display name + description). */
export const repositorySettingsVersions = pgTable(
  'repository_settings_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('repository_settings_versions_repo_from_idx').on(t.repositoryId, t.validFrom)],
)

export const namespaceMembers = pgTable(
  'namespace_members',
  {
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    userKey: text('user_key').notNull(),
    role: text('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.namespaceId, t.userKey] }), index('namespace_members_user').on(t.userKey)],
)

export const namespaceGroupMembers = pgTable(
  'namespace_group_members',
  {
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    groupKey: text('group_key').notNull(),
    role: text('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.namespaceId, t.groupKey] }), index('namespace_group_members_group').on(t.groupKey)],
)

/** Append-only successive membership sets for a namespace (GxP ticket 22). */
export const namespaceMembershipVersions = pgTable(
  'namespace_membership_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    /** Snapshot of user + group seats after the change. */
    members: jsonb('members')
      .$type<Array<{ kind: 'user' | 'group'; key: string; role: string }>>()
      .notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('namespace_membership_versions_ns_from_idx').on(t.namespaceId, t.validFrom)],
)

export const repoCollaborators = pgTable(
  'repo_collaborators',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    userKey: text('user_key').notNull(),
    role: text('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.repositoryId, t.userKey] }), index('repo_collaborators_user').on(t.userKey)],
)

export const repoGroupCollaborators = pgTable(
  'repo_group_collaborators',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    groupKey: text('group_key').notNull(),
    role: text('role').notNull(),
  },
  (t) => [primaryKey({ columns: [t.repositoryId, t.groupKey] }), index('repo_group_collaborators_group').on(t.groupKey)],
)

/** Append-only successive collaborator sets for a repository (GxP ticket 23). */
export const repoCollaboratorVersions = pgTable(
  'repo_collaborator_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    collaborators: jsonb('collaborators')
      .$type<Array<{ kind: 'user' | 'group'; key: string; role: string }>>()
      .notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('repo_collaborator_versions_repo_from_idx').on(t.repositoryId, t.validFrom)],
)

/**
 * Non-authoritative lookup index over the signature records in the ledger. Holds no evidence;
 * `rebuildIndex` can recreate every row from the ledger.
 */
export const signatureIndex = pgTable(
  'signature_index',
  {
    signatureId: text('signature_id').primaryKey(),
    ledgerSeq: bigint('ledger_seq', { mode: 'number' }).notNull(),
    repo: text('repo'),
    sourceHead: text('source_head'),
    targetHead: text('target_head'),
    signerKey: text('signer_key').notNull(),
    meaning: text('meaning').notNull(),
    signedAt: ts('signed_at').notNull(),
  },
  (t) => [index('signature_index_repo').on(t.repo), index('signature_index_signer').on(t.signerKey)],
)

/** QMS change-control ids claimed by electronic signatures — never reused. */
export const changeControlClaims = pgTable('change_control_claims', {
  id: text('id').primaryKey(),
  signatureId: text('signature_id').notNull(),
  claimedAt: ts('claimed_at').notNull().defaultNow(),
})

/** Approvers are an orthogonal grant (not a rank): they may sign merges into validated branches. */
export const namespaceApprovers = pgTable(
  'namespace_approvers',
  {
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    userKey: text('user_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.namespaceId, t.userKey] })],
)

export const repoApprovers = pgTable(
  'repo_approvers',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    userKey: text('user_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.repositoryId, t.userKey] })],
)

/** Append-only successive approver sets for a namespace (GxP ticket 124). */
export const namespaceApproverVersions = pgTable(
  'namespace_approver_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    /** Sorted seat keys after the change: user `iss\u001fsub` or group `iss|group_id`. */
    approvers: jsonb('approvers').$type<string[]>().notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('namespace_approver_versions_ns_from_idx').on(t.namespaceId, t.validFrom)],
)

/** Append-only successive approver sets for a repository (GxP ticket 124). */
export const repoApproverVersions = pgTable(
  'repo_approver_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    approvers: jsonb('approvers').$type<string[]>().notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('repo_approver_versions_repo_from_idx').on(t.repositoryId, t.validFrom)],
)

/**
 * Cached IdP group display names. Grant keys are `iss|group_id` on membership tables;
 * this table is presentation + the name-based-fallback warning flag only.
 */
export const groupDisplayNames = pgTable(
  'group_display_names',
  {
    issuer: text('issuer').notNull(),
    groupId: text('group_id').notNull(),
    displayName: text('display_name').notNull(),
    /** False when group_id is a normalized display name used because the IdP gave no object id. */
    idBased: boolean('id_based').notNull().default(true),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.issuer, t.groupId] })],
)

/** Singleton row: last admin validation of IdP group-id availability. */
export const groupBindingStatus = pgTable('group_binding_status', {
  id: text('id').primaryKey(),
  mode: text('mode').notNull(),
  message: text('message').notNull(),
  checkedAt: ts('checked_at').notNull(),
})

export const customNamespaceRoles = pgTable(
  'custom_namespace_roles',
  {
    id: text('id').primaryKey(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    permissions: jsonb('permissions').$type<string[]>().notNull(),
    baseRepositoryRole: text('base_repository_role'),
  },
  (t) => [uniqueIndex('custom_namespace_roles_name').on(t.namespaceId, sql`lower(${t.name})`)],
)

export const customRepoRoles = pgTable(
  'custom_repo_roles',
  {
    id: text('id').primaryKey(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    base: text('base').notNull(),
    permissions: jsonb('permissions').$type<string[]>().notNull(),
  },
  (t) => [uniqueIndex('custom_repo_roles_name').on(t.namespaceId, sql`lower(${t.name})`)],
)

/** Append-only custom-role definitions (GxP ticket 24). Survives live-role delete. */
export const customRoleVersions = pgTable(
  'custom_role_versions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(), // 'namespace' | 'repo'
    roleId: text('role_id').notNull(),
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('custom_role_versions_ns_from_idx').on(t.namespaceId, t.validFrom),
    index('custom_role_versions_role_idx').on(t.namespaceId, t.kind, t.roleId),
  ],
)

export const namespaceTombstones = pgTable(
  'namespace_tombstones',
  {
    name: text('name').primaryKey(),
    deletedAt: ts('deleted_at').notNull(),
  },
)

export const repositoryTombstones = pgTable(
  'repository_tombstones',
  {
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    deletedAt: ts('deleted_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.namespaceId, t.name] })],
)

/** Pending / resolved repository transfers (AuthZ namespace re-point; no oxen move). */
export const repositoryTransfers = pgTable(
  'repository_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    sourceNamespaceId: uuid('source_namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    targetNamespaceId: uuid('target_namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    proposedBy: text('proposed_by').notNull(),
    status: text('status').notNull(),
    createdAt: ts('created_at').notNull(),
    resolvedAt: ts('resolved_at'),
    resolvedBy: text('resolved_by'),
  },
  (t) => [
    uniqueIndex('repository_transfers_one_pending')
      .on(t.repositoryId)
      .where(sql`${t.status} = 'pending'`),
    index('repository_transfers_target_pending_idx')
      .on(t.targetNamespaceId)
      .where(sql`${t.status} = 'pending'`),
    index('repository_transfers_repo_idx').on(t.repositoryId),
  ],
)

export const accessRequests = pgTable(
  'access_requests',
  {
    id: text('id').primaryKey(),
    sub: text('sub').notNull(),
    iss: text('iss').notNull(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    message: text('message').notNull(),
    createdAt: ts('created_at').notNull(),
    status: text('status').notNull(),
    resolvedAt: ts('resolved_at'),
    resolvedBy: text('resolved_by'),
    /** RBAC: requested formal role (nullable when custom-permissions-only). */
    requestedRole: text('requested_role'),
    /** RBAC: requested custom permissions beyond / instead of a role. */
    requestedPermissions: text('requested_permissions').array().notNull().default(sql`'{}'::text[]`),
    requestType: text('request_type'),
    approvalReason: text('approval_reason'),
    grantedRole: text('granted_role'),
    grantedPermissions: text('granted_permissions').array(),
  },
  (t) => [
    uniqueIndex('access_requests_one_pending')
      .on(t.sub, t.iss)
      .where(sql`${t.status} = 'pending'`),
  ],
)

/** A CLI login family: rotating refresh tokens share one 30-day expiry and one revocation. */
export const cliCredentialFamilies = pgTable('cli_credential_families', {
  id: text('id').primaryKey(),
  iss: text('iss').notNull(),
  sub: text('sub').notNull(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  /** Label chosen at device approval (hostname by default). */
  deviceName: text('device_name'),
  scopes: jsonb('scopes').$type<CliCredentialScope[]>(),
  createdAt: ts('created_at').notNull(),
  expiresAt: ts('expires_at').notNull(),
  revokedAt: ts('revoked_at'),
})

/** Hashed CLI access or refresh token. The raw value is returned once and never stored. */
export const cliCredentialTokens = pgTable('cli_credential_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  familyId: text('family_id')
    .notNull()
    .references(() => cliCredentialFamilies.id),
  kind: text('kind').notNull(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
})

/**
 * Cut-offs per principal: `notBefore` ends Sessions, `sessionsNotBefore` ends Sessions issued at or before
 * the cut-off (epoch s). `revokedAt` marks a permanent revocation that also blocks a fresh login.
 */
export const sessionRevocations = pgTable('session_revocations', {
  principalKey: text('principal_key').primaryKey(),
  notBefore: integer('not_before'),
  sessionsNotBefore: integer('sessions_not_before'),
  revokedAt: ts('revoked_at'),
})

/** A security suspension awaiting a second instance admin (24h window). */
export const suspensionRequests = pgTable(
  'suspension_requests',
  {
    id: text('id').primaryKey(),
    principalKey: text('principal_key').notNull(),
    suspendedBy: text('suspended_by').notNull(),
    reason: text('reason').notNull(),
    createdAt: ts('created_at').notNull(),
    expiresAt: ts('expires_at').notNull(),
    confirmedBy: text('confirmed_by'),
    confirmedAt: ts('confirmed_at'),
  },
  (t) => [index('suspension_requests_principal_idx').on(t.principalKey)],
)

/** Consumed back-channel logout `jti` values; replays are rejected until the token expiry. */
export const backChannelLogoutJtis = pgTable(
  'backchannel_logout_jtis',
  {
    jti: text('jti').primaryKey(),
    consumedAt: ts('consumed_at').notNull(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('backchannel_logout_jtis_expiry_idx').on(t.expiresAt)],
)

/** Suspension flag written by a confirmed security suspend. Mice suspension uses `principals.flags`. */
export const principalAccessFlags = pgTable(
  'principal_access_flags',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalKey: text('principal_key').notNull(),
    flag: text('flag').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: ts('created_at').notNull(),
    liftedBy: text('lifted_by'),
    liftedAt: ts('lifted_at'),
    liftReason: text('lift_reason'),
  },
  (t) => [index('principal_access_flags_principal_idx').on(t.principalKey)],
)

/** Identity of record: canonical issuer + IdP `sub`, with a stable internal id other tables can reference. */
export const principals = pgTable(
  'principals',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    iss: text('iss').notNull(),
    sub: text('sub').notNull(),
    createdAt: ts('created_at').notNull(),
    /** Current name from IdP (updated on each login) - Ticket 22 */
    name: text('name'),
    /** Current email from IdP (updated on each login). */
    email: text('email'),
    /** Latest web Session start. */
    lastLoginAt: ts('last_login_at'),
    /** Mice flags such as `suspended`. Independent of IdP status. */
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [uniqueIndex('principals_iss_sub_key').on(t.iss, t.sub)],
)

/** Current formal instance role (RBAC). One active role per principal. */
export const principalRoles = pgTable('principal_roles', {
  principalId: bigint('principal_id', { mode: 'number' })
    .primaryKey()
    .references(() => principals.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),
  grantedAt: ts('granted_at').notNull(),
  grantedBy: bigint('granted_by', { mode: 'number' }).references(() => principals.id),
  grantReason: text('grant_reason'),
  expiresAt: ts('expires_at').notNull(),
})

/** Append-only role change log (RBAC). */
export const principalRoleHistory = pgTable(
  'principal_role_history',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'no action' }),
    role: text('role').notNull(),
    action: text('action').notNull(),
    grantedAt: ts('granted_at').notNull(),
    grantedBy: bigint('granted_by', { mode: 'number' }).references(() => principals.id),
    revokedAt: ts('revoked_at'),
    revokedBy: bigint('revoked_by', { mode: 'number' }).references(() => principals.id),
    grantReason: text('grant_reason'),
    revokeReason: text('revoke_reason'),
    accessRequestId: text('access_request_id'),
  },
  (t) => [index('principal_role_history_principal_idx').on(t.principalId, t.grantedAt)],
)

/** Custom instance permissions beyond the principal's role defaults (RBAC). */
export const principalPermissions = pgTable(
  'principal_permissions',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
    grantedAt: ts('granted_at').notNull(),
    grantedBy: bigint('granted_by', { mode: 'number' }).references(() => principals.id),
    grantReason: text('grant_reason'),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('principal_permissions_principal_perm').on(t.principalId, t.permission),
  ],
)

/** Append-only custom permission change log (RBAC). */
export const principalPermissionHistory = pgTable(
  'principal_permission_history',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'no action' }),
    permission: text('permission').notNull(),
    action: text('action').notNull(),
    grantedAt: ts('granted_at').notNull(),
    grantedBy: bigint('granted_by', { mode: 'number' }).references(() => principals.id),
    revokedAt: ts('revoked_at'),
    revokedBy: bigint('revoked_by', { mode: 'number' }).references(() => principals.id),
    grantReason: text('grant_reason'),
    revokeReason: text('revoke_reason'),
    accessRequestId: text('access_request_id'),
  },
  (t) => [index('principal_permission_history_principal_idx').on(t.principalId, t.grantedAt)],
)

/** Point-in-time effective permission snapshots (RBAC). */
export const permissionSnapshots = pgTable(
  'permission_snapshots',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'no action' }),
    snapshotAt: ts('snapshot_at').notNull(),
    role: text('role'),
    customPermissions: text('custom_permissions').array().notNull(),
    effectivePermissions: text('effective_permissions').array().notNull(),
    snapshotReason: text('snapshot_reason').notNull(),
  },
  (t) => [index('permission_snapshots_principal_idx').on(t.principalId, t.snapshotAt)],
)

/** Set and lift of a Mice flag, with the reason, the actor, and the time. */
export const principalFlagHistory = pgTable('principal_flag_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  principalId: bigint('principal_id', { mode: 'number' })
    .notNull()
    .references(() => principals.id, { onDelete: 'cascade' }),
  flag: text('flag').notNull(),
  action: text('action').notNull(),
  reason: text('reason').notNull(),
  actorIss: text('actor_iss').notNull(),
  actorSub: text('actor_sub').notNull(),
  at: ts('at').notNull(),
})

/** One stored quarterly access review. A later generate for the same quarter returns this row. */
export const accessReviewReports = pgTable('access_review_reports', {
  quarter: text('quarter').primaryKey(),
  report: jsonb('report').$type<AccessReviewReport>().notNull(),
  createdAt: ts('created_at').notNull(),
})

/** Name change history for Principals (Ticket 22, U11). Tracks name over time for audit trail. */
export const principalNameHistory = pgTable(
  'principal_name_history',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'cascade' }),
    /** Name value during this period */
    name: text('name').notNull(),
    /** When this name became valid (inclusive) */
    validFrom: ts('valid_from').notNull(),
    /** When this name stopped being valid (exclusive), NULL = current */
    validTo: ts('valid_to'),
    /** When this history record was created */
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('principal_name_history_principal_idx').on(t.principalId, t.validFrom),
  ],
)

/**
 * Ticket 05: Principal disabled periods tracking
 * 
 * Tracks when principals are disabled in the IdP and when they're re-enabled.
 * Used to determine automatic vs manual restoration of access.
 */
export const principalDisabledPeriods = pgTable(
  'principal_disabled_periods',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id, { onDelete: 'cascade' }),
    /** When the principal was first detected as disabled in IdP */
    disabledAt: ts('disabled_at').notNull(),
    /** When the principal was detected as re-enabled in IdP (null = still disabled) */
    reEnabledAt: ts('re_enabled_at'),
    /** Type of restoration: 'automatic' | 'admin-confirmed' | 'denied' | 'pending' */
    restorationType: text('restoration_type'),
    /** Principal key of admin who confirmed restoration (for admin-confirmed type) */
    confirmedBy: text('confirmed_by'),
    /** Reference to audit event for this restoration */
    auditEventId: text('audit_event_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('principal_disabled_periods_principal_idx').on(t.principalId),
    index('principal_disabled_periods_pending_idx').on(t.restorationType).where(sql`${t.restorationType} = 'pending'`),
  ],
)

/** Server-side web Session, keyed by the SHA-256 of the opaque id held in the `__Host-` cookie. */
export const webSessions = pgTable(
  'web_sessions',
  {
    idHash: text('id_hash').primaryKey(),
    principalId: bigint('principal_id', { mode: 'number' })
      .notNull()
      .references(() => principals.id),
    email: text('email').notNull(),
    emailVerified: boolean('email_verified').notNull(),
    name: text('name').notNull(),
    idToken: text('id_token'),
    groups: jsonb('groups').$type<string[]>().notNull(),
    authTime: integer('auth_time'),
    sessionStart: integer('session_start').notNull(),
    lastActive: integer('last_active').notNull(),
  },
  (t) => [index('web_sessions_principal_idx').on(t.principalId)],
)

/** Single-use OIDC login state (10 min TTL), keyed by the SHA-256 of the opaque login cookie. */
export const loginStates = pgTable('login_states', {
  idHash: text('id_hash').primaryKey(),
  state: text('state').notNull(),
  nonce: text('nonce').notNull(),
  codeVerifier: text('code_verifier').notNull(),
  returnPath: text('return_path'),
  reauth: jsonb('reauth').$type<{ maxAge: number; sub: string; iss: string }>(),
  expiresAt: ts('expires_at').notNull(),
})

export const deviceAuthorizations = pgTable(
  'device_authorizations',
  {
    deviceCodeHash: text('device_code_hash').primaryKey(),
    userCode: text('user_code').notNull(),
    status: text('status').notNull(),
    createdAt: ts('created_at').notNull(),
    expiresAt: ts('expires_at').notNull(),
    scopes: jsonb('scopes').$type<CliCredentialScope[]>(),
    token: text('token'),
    /** Raw refresh token, present only while the device approval is unconsumed. */
    refreshToken: text('refresh_token'),
    userSub: text('user_sub'),
    userIss: text('user_iss'),
    userEmail: text('user_email'),
    userName: text('user_name'),
    /** Device name/identifier from CLI (e.g., "mice-cli v1.2.3") - Ticket 25 */
    deviceName: text('device_name'),
    /** Hashed IP of requesting device (SHA-256(IP + daily_salt)) - Ticket 25 */
    requestHashedIp: text('request_hashed_ip'),
  },
  (t) => [index('device_authorizations_user_code').on(t.userCode)],
)
export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    status: text('status').notNull(),
    pinCommit: text('pin_commit').notNull(),
    createdAt: ts('created_at').notNull(),
    body: jsonb('body').$type<JobRun>().notNull(),
  },
  (t) => [
    index('jobs_repo_created').on(t.repositoryId, t.createdAt),
    index('jobs_status_created').on(t.status, t.createdAt),
    index('jobs_pin_commit').on(t.pinCommit),
  ],
)

/** Provisional job id → result commit id, so an old id stays resolvable after a rekey. */
export const jobAliases = pgTable('job_aliases', {
  alias: text('alias').primaryKey(),
  target: text('target').notNull(),
})

export const lineageOps = pgTable(
  'lineage_ops',
  {
    id: text('id').primaryKey(),
    namespace: text('namespace').notNull(),
    repo: text('repo').notNull(),
    ts: ts('ts').notNull(),
    body: jsonb('body').$type<LineageOp>().notNull(),
  },
  (t) => [index('lineage_ops_repo_ts').on(t.namespace, t.repo, t.ts)],
)

export const desktopSessions = pgTable(
  'desktop_sessions',
  {
    id: text('id').primaryKey(),
    status: text('status').notNull(),
    ownerSub: text('owner_sub').notNull(),
    ownerIss: text('owner_iss').notNull(),
    createdAt: ts('created_at').notNull(),
    body: jsonb('body').$type<DesktopSession>().notNull(),
  },
  (t) => [index('desktop_sessions_status').on(t.status), index('desktop_sessions_owner').on(t.ownerIss, t.ownerSub)],
)

export const favorites = pgTable(
  'favorites',
  {
    userKey: text('user_key').notNull(),
    type: text('type').notNull(),
    id: text('id').notNull(),
    at: ts('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userKey, t.type, t.id] }), index('favorites_target').on(t.type, t.id)],
)

export const announcements = pgTable(
  'announcements',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    severity: text('severity').notNull(),
    active: boolean('active').notNull(),
    expiresAt: ts('expires_at'),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [index('announcements_created').on(t.createdAt)],
)

/** Singleton row: when the directory sync last ran and whether a stale alert is outstanding. */
export const directorySyncState = pgTable(
  'directory_sync_state',
  {
    id: smallint('id').primaryKey().default(1),
    lastAttemptAt: ts('last_attempt_at'),
    lastSuccessAt: ts('last_success_at'),
    staleAlertedAt: ts('stale_alerted_at'),
    watchingSince: ts('watching_since'),
  },
  (t) => [check('directory_sync_state_singleton', sql`${t.id} = 1`)],
)

/** Principals already cut off by a sync, until the IdP shows them enabled again. */
export const directorySyncRevoked = pgTable('directory_sync_revoked', {
  principalKey: text('principal_key').primaryKey(),
  revokedAt: ts('revoked_at').notNull(),
})

/** Own metadata of one entity; the key is the entity reference key. */
export const metaRecords = pgTable('meta_records', {
  key: text('key').primaryKey(),
  body: jsonb('body').$type<MetaRecord>().notNull(),
})

/** Latest revision per entity; survives the record being deleted so revisions never repeat. */
export const metaRevisions = pgTable('meta_revisions', {
  key: text('key').primaryKey(),
  value: integer('value').notNull(),
})

/** Append-only: a revision of an entity exists once and is never updated. */
export const metaHistory = pgTable(
  'meta_history',
  {
    key: text('key').notNull(),
    revision: integer('revision').notNull(),
    body: jsonb('body').$type<MetaRevision>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.key, t.revision] })],
)

/** Last-authentication snapshot of every person the notification fan-out may address, plus their preferences. */
export const notificationUsers = pgTable('notification_users', {
  userKey: text('user_key').primaryKey(),
  identity: jsonb('identity').$type<NotificationUser['identity']>().notNull(),
  rememberedAt: ts('remembered_at').notNull(),
  claimsAt: ts('claims_at').notNull(),
  preferences: jsonb('preferences').$type<NotificationPreferences>(),
})

/** Deleted namespaces and repositories; earlier notifications about them stop being shown. */
export const notificationTombstones = pgTable('notification_tombstones', {
  resource: text('resource').primaryKey(),
  deletedAt: ts('deleted_at').notNull(),
})

/** Position in the audit ledger the notification worker has projected up to. */
export const notificationCursor = pgTable(
  'notification_cursor',
  {
    id: smallint('id').primaryKey().default(1),
    auditSeq: integer('audit_seq').notNull().default(0),
  },
  (t) => [check('notification_cursor_singleton', sql`${t.id} = 1`)],
)

/** Authentication events audit log (ticket 05). */
export const authEvents = pgTable(
  'auth_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    type: text('type').notNull(),
    principalKey: text('principal_key').notNull(),
    requestId: text('request_id').notNull(),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    hashedIp: text('hashed_ip'),
    timestamp: ts('timestamp').notNull().defaultNow(),
  },
  (t) => [
    index('auth_events_principal_idx').on(t.principalKey, t.timestamp),
    index('auth_events_timestamp_idx').on(t.timestamp),
  ],
)

/** One row per IdP outage. An open incident has no ended_at. */
export const idpOutages = pgTable('idp_outages', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  startedAt: ts('started_at').notNull(),
  endedAt: ts('ended_at'),
  check: text('check').notNull(),
  requestId: text('request_id').notNull(),
  paperProcedure: text('paper_procedure').notNull(),
})

/** One row per audit (immudb) outage. An open incident has no ended_at. */
export const auditOutages = pgTable('audit_outages', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  startedAt: ts('started_at').notNull(),
  endedAt: ts('ended_at'),
  check: text('check').notNull(),
  requestId: text('request_id').notNull(),
  paperProcedure: text('paper_procedure').notNull(),
})

/**
 * Singleton: actions hidden from Auditor list/export views.
 * Events are still written to the ledger; only Auditor display is filtered.
 */
export const auditVisibility = pgTable('audit_visibility', {
  id: text('id').primaryKey(),
  /** Exact action names not shown to Auditors. Empty = show all. */
  hiddenActions: jsonb('hidden_actions').$type<string[]>().notNull(),
  updatedAt: ts('updated_at').notNull(),
})

/** Singleton: GxP restore-test gate (not an audit event — setup/ops state). */
export const restoreTestStatusTable = pgTable('restore_test_status', {
  id: text('id').primaryKey(),
  passed: boolean('passed').notNull(),
  passedAt: ts('passed_at'),
  recordedBy: text('recorded_by'),
})

/**
 * Derived Postgres index over immudb audit events for filtered reads (not evidence).
 * Rebuildable from the ledger; verify schedule detects drift.
 */
export const auditQueryIndex = pgTable(
  'audit_query_index',
  {
    eventId: text('event_id').primaryKey(),
    ledgerSeq: bigint('ledger_seq', { mode: 'number' }).notNull(),
    ts: text('ts').notNull(),
    action: text('action').notNull(),
    actorSub: text('actor_sub').notNull(),
    actorEmail: text('actor_email').notNull(),
    actorName: text('actor_name').notNull(),
    via: text('via').notNull(),
    namespace: text('namespace'),
    repo: text('repo'),
    phase: text('phase'),
    intentId: text('intent_id'),
    event: jsonb('event').notNull(),
  },
  (t) => [
    index('audit_query_index_ts').on(t.ts),
    index('audit_query_index_action').on(t.action),
    index('audit_query_index_namespace').on(t.namespace),
    index('audit_query_index_repo').on(t.repo),
    index('audit_query_index_actor_sub').on(t.actorSub),
    index('audit_query_index_ledger_seq').on(t.ledgerSeq),
  ],
)

/** Position in the audit ledger the query-index projector has reached. */
export const auditQueryIndexCursor = pgTable(
  'audit_query_index_cursor',
  {
    id: smallint('id').primaryKey().default(1),
    auditSeq: integer('audit_seq').notNull().default(0),
    /** ok | drift — drift forces query path back to immudb until rebuilt. */
    status: text('status').notNull().default('ok'),
    checkedAt: ts('checked_at'),
    detail: text('detail'),
  },
  (t) => [check('audit_query_index_cursor_singleton', sql`${t.id} = 1`)],
)

/** IdP baseline validation checks (ticket 14). Stores results of MFA capability checks. */
export const idpBaselineChecks = pgTable(
  'idp_baseline_checks',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** When the check was performed */
    checkedAt: ts('checked_at').notNull().defaultNow(),
    /** Who triggered the check (admin principal key) */
    checkedBy: text('checked_by').notNull(),
    /** Whether IdP provides MFA evidence (acr/amr claims) */
    mfaAvailable: boolean('mfa_available').notNull(),
    /** Claims found in test id_token (acr, amr values) */
    claimsFound: jsonb('claims_found').$type<{ acr?: string; amr: string[]; authTime?: number }>(),
    /** Error message if check failed */
    error: text('error'),
  },
  (t) => [index('idp_baseline_checks_checked_at_idx').on(t.checkedAt)],
)

/** IdP baseline configuration (ticket 23, U20). Stores validated baseline for drift detection. */
export const idpBaseline = pgTable('idp_baseline', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  /** When this baseline was established */
  establishedAt: ts('established_at').notNull().defaultNow(),
  /** Admin who established the baseline */
  establishedBy: text('established_by').notNull(),
  /** MFA claims available in tokens */
  mfaClaimsAvailable: jsonb('mfa_claims_available').$type<{ acr?: string; amr: string[]; authTimeAsserted?: boolean }>().notNull(),
  /** Required OIDC scopes */
  requiredScopes: jsonb('required_scopes').$type<string[]>().notNull(),
  /** Token signature algorithm (e.g., RS256) */
  signatureAlgorithm: text('signature_algorithm').notNull(),
  /** Group claim format (e.g., "array", "overage") */
  groupClaimFormat: text('group_claim_format').notNull(),
  /** OIDC issuer URL */
  issuer: text('issuer').notNull(),
  /** Whether this is the current active baseline */
  isCurrent: boolean('is_current').notNull().default(true),
})

/** IdP drift reports (ticket 23, U20). Daily checks comparing current IdP vs baseline. */
export const idpDriftReports = pgTable(
  'idp_drift_reports',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** When the drift check was performed */
    checkedAt: ts('checked_at').notNull().defaultNow(),
    /** Baseline ID that was compared against */
    baselineId: bigint('baseline_id', { mode: 'number' })
      .notNull()
      .references(() => idpBaseline.id),
    /** Whether critical drift was detected */
    hasCriticalDrift: boolean('has_critical_drift').notNull(),
    /** Whether non-critical drift was detected */
    hasNonCriticalDrift: boolean('has_non_critical_drift').notNull(),
    /** Critical drifts detected (MFA missing, algorithm changed, issuer changed) */
    criticalDrifts: jsonb('critical_drifts').$type<string[]>(),
    /** Non-critical drifts detected (group format changed, scopes expanded) */
    nonCriticalDrifts: jsonb('non_critical_drifts').$type<string[]>(),
    /** Current IdP configuration at time of check */
    currentConfig: jsonb('current_config').$type<{
      mfaClaimsAvailable?: { acr?: string; amr: string[] }
      requiredScopes: string[]
      signatureAlgorithm: string
      groupClaimFormat: string
      issuer: string
    }>().notNull(),
    /** Error message if check failed */
    error: text('error'),
  },
  (t) => [
    index('idp_drift_reports_checked_at_idx').on(t.checkedAt),
    index('idp_drift_reports_critical_idx').on(t.hasCriticalDrift),
  ],
)

/** Daily salt for hashed IP logging (ticket 16, U8). Rotates at midnight UTC for privacy. */
export const ipHashSalt = pgTable(
  'ip_hash_salt',
  {
    /** Date in YYYY-MM-DD format (UTC) */
    date: text('date').primaryKey(),
    /** Random 64-character hex salt for this date */
    salt: text('salt').notNull(),
    /** When this salt was first generated */
    createdAt: ts('created_at').notNull().defaultNow(),
  },
)

/** Device approval tracking for rate limiting (ticket 25, U15). Tracks approvals per Principal. */
export const deviceApprovals = pgTable(
  'device_approvals',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** Principal who approved (iss|sub) */
    principalKey: text('principal_key').notNull(),
    /** When the approval occurred */
    approvedAt: ts('approved_at').notNull().defaultNow(),
    /** User code that was approved */
    userCode: text('user_code').notNull(),
    /** Hashed IP of the approver (for audit) */
    approverHashedIp: text('approver_hashed_ip'),
  },
  (t) => [
    index('device_approvals_principal_time_idx').on(t.principalKey, t.approvedAt),
  ],
)

/** General rate limit tracking (ticket 24, U22). Tracks requests per key (IP or Principal) per endpoint. */
export const rateLimits = pgTable(
  'rate_limits',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** Rate limit key: "ip:<hashed_ip>" or "principal:<iss|sub>" */
    limitKey: text('limit_key').notNull(),
    /** Endpoint being rate-limited (e.g., "login", "device_flow", "refresh", "token_mint") */
    endpoint: text('endpoint').notNull(),
    /** When this request occurred */
    requestedAt: ts('requested_at').notNull().defaultNow(),
  },
  (t) => [
    index('rate_limits_key_endpoint_time_idx').on(t.limitKey, t.endpoint, t.requestedAt),
  ],
)

/** repositories/02 — merge request gate onto validated branches. */
export const mergeRequests = pgTable(
  'merge_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    namespace: text('namespace').notNull(),
    repo: text('repo').notNull(),
    sourceBranch: text('source_branch').notNull(),
    targetBranch: text('target_branch').notNull(),
    expectedSourceHead: text('expected_source_head').notNull(),
    expectedTargetHead: text('expected_target_head').notNull(),
    /** open | stale | merged | rejected | cancelled (legacy: blocked → rejected) */
    status: text('status').notNull(),
    openedBy: text('opened_by').notNull(),
    title: text('title').notNull().default(''),
    description: text('description').notNull().default(''),
    mergeCommitId: text('merge_commit_id'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('merge_requests_repo_status_idx').on(t.repositoryId, t.status),
    index('merge_requests_repo_created_idx').on(t.repositoryId, t.createdAt),
  ],
)

/** repositories/03 — per-commit QC status (branch-invariant). */
export const commitQcStatus = pgTable(
  'commit_qc_status',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    commitId: text('commit_id').notNull(),
    /** unset | valid | invalid (ADR 0009; missing row ≡ unset) */
    status: text('status').notNull(),
    mergeRequestId: uuid('merge_request_id').references(() => mergeRequests.id, {
      onDelete: 'set null',
    }),
    /** Covering e-signature (signed merge or mark-validated blessing). */
    signatureId: text('signature_id'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repositoryId, t.commitId] }),
    index('commit_qc_status_signature_idx').on(t.signatureId),
  ],
)

/** Append-only disposition history (ADR 0009); current status remains on commit_qc_status. */
export const commitQcEvents = pgTable(
  'commit_qc_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    commitId: text('commit_id').notNull(),
    /** valid | invalid */
    status: text('status').notNull(),
    signatureId: text('signature_id').notNull(),
    actorKey: text('actor_key').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [index('commit_qc_events_commit_idx').on(t.repositoryId, t.commitId, t.createdAt)],
)

/**
 * repositories/01 — which branches are validated (signed-MR tip write gate).
 * Default branch is seeded at repository create; Owner mark adds others;
 * signed unmark (#119) sets `validated` false (row kept so lazy seed does not revive it).
 */
export const validatedBranches = pgTable(
  'validated_branches',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    /** False after signed unmark (#119); true when in the validated set. */
    validated: boolean('validated').notNull().default(true),
    markedAt: ts('marked_at').notNull().defaultNow(),
    /** Null for create-time default seed; Principal key for Owner mark. */
    markedBy: text('marked_by'),
    reason: text('reason'),
    changeControlId: text('change_control_id'),
  },
  (t) => [primaryKey({ columns: [t.repositoryId, t.branch] })],
)

/**
 * BFF-authoritative commit identity for empty-tip bootstrap commits.
 * oxen-server still writes Oxen/oxen@oxen.ai (and its init message) into the
 * blob; the proxy rewrites author/email/message from this table for every
 * attributed tip.
 */
export const commitAttributions = pgTable('commit_attributions', {
  commitId: text('commit_id').primaryKey(),
  /** Canonical `iss|sub`. */
  author: text('author').notNull(),
  email: text('email').notNull(),
  name: text('name'),
  /** Display commit message (oxen hardcodes its own on empty-tip init). */
  message: text('message'),
  createdAt: ts('created_at').notNull().defaultNow(),
})

/**
 * Instance defaults for chunked-upload admission (#183).
 * Runtime source of truth; env seeds this row once on first read.
 * null size fields = unlimited; 0 = hard refuse; concurrent always set.
 */
export const uploadTransferLimits = pgTable('upload_transfer_limits', {
  id: text('id').primaryKey(),
  nsStorageQuotaBytes: bigint('ns_storage_quota_bytes', { mode: 'number' }),
  repoStorageQuotaBytes: bigint('repo_storage_quota_bytes', { mode: 'number' }),
  nsMaxConcurrentUploads: integer('ns_max_concurrent_uploads').notNull(),
  repoMaxConcurrentUploads: integer('repo_max_concurrent_uploads').notNull(),
  nsMaxUploadBytes: bigint('ns_max_upload_bytes', { mode: 'number' }),
  repoMaxUploadBytes: bigint('repo_max_upload_bytes', { mode: 'number' }),
  /** Zip unpack caps (#174) — always positive; seeded from TRANSFER_ZIP_* once. */
  zipMaxUncompressedBytes: bigint('zip_max_uncompressed_bytes', { mode: 'number' }).notNull(),
  zipMaxRatio: integer('zip_max_ratio').notNull(),
  zipMaxEntries: integer('zip_max_entries').notNull(),
  zipMaxDepth: integer('zip_max_depth').notNull(),
  updatedAt: ts('updated_at').notNull(),
})

/**
 * Chunked-upload stored-bytes quota (#183 / Q13).
 * Reserve at create; commit on complete; release/abandon otherwise.
 * Sum of reserved + committed counts against the namespace limit.
 */
export const uploadQuotaReservations = pgTable(
  'upload_quota_reservations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    namespaceId: uuid('namespace_id')
      .notNull()
      .references(() => namespaces.id, { onDelete: 'cascade' }),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    uploadId: text('upload_id').notNull(),
    reservedBytes: bigint('reserved_bytes', { mode: 'number' }).notNull(),
    committedBytes: bigint('committed_bytes', { mode: 'number' }),
    state: text('state').notNull(),
    intentId: text('intent_id'),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [
    uniqueIndex('upload_quota_reservations_repo_upload').on(t.repositoryId, t.uploadId),
    index('upload_quota_reservations_ns_reserved_idx')
      .on(t.namespaceId)
      .where(sql`${t.state} = 'reserved'`),
    index('upload_quota_reservations_ns_committed_idx')
      .on(t.namespaceId)
      .where(sql`${t.state} = 'committed'`),
    index('upload_quota_reservations_expires_reserved_idx')
      .on(t.expiresAt)
      .where(sql`${t.state} = 'reserved'`),
  ],
)

/** Ticket 17: Session seal key ring for emergency rotation (U7, U16) */
export const sealKeys = pgTable(
  'seal_keys',
  {
    id: text('id').primaryKey(),
    /** Base64-encoded key material (32 bytes for AES-256-GCM) */
    keyMaterial: text('key_material').notNull(),
    /** Epoch seconds when this key becomes valid */
    validFrom: integer('valid_from').notNull(),
    /** Epoch seconds when this key expires (null = current primary key) */
    validUntil: integer('valid_until'),
    /** Epoch seconds when key was revoked (emergency rotation) */
    revokedAt: integer('revoked_at'),
    /** Type of rotation: 'normal' (30-day schedule) or 'emergency' (compromised key) */
    rotationType: text('rotation_type').notNull(),
    createdAt: ts('created_at').notNull(),
  },
  (t) => [
    index('seal_keys_valid_from_idx').on(t.validFrom),
    index('seal_keys_valid_until_idx').on(t.validUntil),
  ],
)
