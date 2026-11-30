# Mice

Mice is a platform around a self-hosted oxen-server: identity, authorization, audit, versioned jobs, desktop sessions and workspaces.

## Language

### Identity

**Principal**:
The authenticated identity behind a request, keyed by IdP `iss`+`sub`. The IdP guarantees that key is one unique human. Arrives as a Session or a CLI credential.
_Avoid_: Account, caller

**Instance admin**:
A Principal appointed to administer the Mice instance. At least two remain; deletion cannot go below that.
_Avoid_: Owner, superuser, bootstrap admin

**User**:
A human with a profile in Mice. A User is one kind of Principal holder; use Principal when the authentication mechanism matters.
_Avoid_: Member (that is a namespace role)

**Session**:
The sealed browser cookie issued after SSO login.
_Avoid_: Login token, desktop session (see Desktop Session)

**CLI credential**:
A short-lived `mice_cli_*` access token from `mice login`, stored in the OS keychain and refreshed for up to 30 days.
_Avoid_: PAT, personal access token, API key

**BFF**:
The `auth/` service in front of oxen-server that authenticates, authorizes, audits and proxies every request.
_Avoid_: Gateway, auth server

**Author injection**:
The BFF writing the Principal's `iss`+`sub` as a commit's author and the Principal's email at that moment as the commit's email.
_Avoid_: Author override

### Audit

**Audit module**:
The module with `append`, `read range` and `verify` over immudb. Tamper evidence is immudb's verified reads and proofs; there is no hash chain of our own (ADR 0005).
_Avoid_: Chain, ledger, audit store

**Intent event**:
The audit event appended before a mutation reaches oxen or is applied. If it cannot be stored the mutation is refused with 503.
_Avoid_: Pre-log, attempt

**Outcome event**:
The audit event appended after a mutation, carrying the result status and `intent_id` of its Intent event. An Intent event with no Outcome event means the mutation may have started and never completed.
_Avoid_: Result log, completion

**Audit trail**:
The append-only sequence of Intent and Outcome events in immudb: who did what, when, with what reason and result. It does not store successive entity states.
_Avoid_: Entity version history, change log (alone)

**Entity version history**:
Append-only successive states of a mutable domain entity (revision or valid-from / valid-to), so a prior state can be reconstructed without reading the Audit trail. Every modification of an entity appends a new version; prior versions are never edited or deleted.
_Avoid_: Audit trail, audit event, History page (oxen commits)

### Compute and data

**Workspace**:
A Mice-owned overlay working tree over a shared checkout, mounted by jobs and desktop sessions.
_Avoid_: Oxen workspace, working copy

**Staging**:
Oxen's own server-side staging area, not used by Mice workspaces.
_Avoid_: Workspace

**Desktop Session**:
A dedicated Linux desktop instance a user connects to over RDP.
_Avoid_: Session (alone), VM

**Main database**:
The containerised PostgreSQL that domain stores reach directly through Drizzle, locally, in CI and in production. There is no generic backend seam and no in-memory or file adapter (ADR 0004).
_Avoid_: Persistence seam, JSON store

**Notification service**:
Novu, which owns notification state. The notification worker projects audit events into it.
_Avoid_: Notification store

**Job**:
A container run against a pinned Oxen commit, with lineage and an optional result commit.
_Avoid_: Task, run

**Pin**:
The commit or content hash a Job or Desktop Session is tied to.
_Avoid_: Snapshot, version lock

**Repository transfer**:
Moving a repository to another existing namespace by re-pointing AuthZ `namespaceId` on the stable repository id. Source namespace Owner proposes (one-shot when also dest Owner); otherwise dest Owner accepts. Collaborators and repo-scoped Approvers are kept only if they already hold a dest membership seat. Physical oxen keys do not move.
_Avoid_: Oxen transfer, copy+delete move

### Validated branches and QC

**Validated branch**:
A branch whose tip may change only through a signed merge (or registry mark/unmark); tip ancestry must have no Unset commits.
_Avoid_: Protected branch, sealed branch, release branch

**Commit QC disposition**:
The branch-invariant quality state of a commit: Unset, Valid, or Invalid. Changed only by a signed disposition map; orthogonal to whether a branch is validated.
_Avoid_: QC Passed, QC Failed, QC Marked, approval status, CI status

**Unset**:
No Approver-or-eligible disposition has been recorded for the commit yet. Forbidden on validated tip ancestry; allowed indefinitely on non-validated branches.
_Avoid_: None, unmarked, pending

**Valid**:
A signed disposition that the commit is acceptable for regulated use. Must not be set by an author or co-author of that commit, except the empty-tip bootstrap at repository create (creator’s create e-signature Valids the file-less tip when the branch is marked validated).
_Avoid_: QC Passed, approved, passed

**Invalid**:
A signed disposition that the commit is not acceptable. Authors may Invalid their own commits; Pins and Jobs may still use Invalid commits.
_Avoid_: QC Failed, rejected, revoked (signature revoke is not a product feature; supersede with a disposition map)

**Disposition map**:
The set of commit→Valid|Invalid assignments bound into one e-signature for a merge complete, mark-validated, or ad-hoc disposition ceremony.
_Avoid_: Approval list, QC batch, verdict sheet

**Approver**:
A Principal granted the orthogonal Approver seat for a namespace or repository; required to complete merges into validated branches and to fill Unset commits when marking a branch validated.
_Avoid_: Reviewer, maintainer (alone), QA role
