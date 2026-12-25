# 0015: Rehearse migrations before publishing the Worker

## Context

The original story has the account UUID. A database still checking `entities.user_id` against accounts accepted writes to the original story and rejected them in additional stories, while whiteboards worked. Tests on a fresh database and the latest Drizzle timestamp alone did not detect this partial installation.

## Decision

Serialize production releases in GitHub Actions, including manual dispatches. Only the trusted `main` release gets database credentials, in the step between build and publish. Keep the SQL files and Drizzle ledger as the migration format. Require a contiguous, checksum-verified history, not just the highest timestamp. Preserve the reconciled historical order and the original first-file checksum.

Verify the production project, branch and database against an independently configured target, then compare the public schema to a clean replay of the applied prefix even on releases without migrations. For pending SQL, require a successful rehearsal on a temporary data branch, a verified recovery snapshot of the parent, and the same transactional checks on production. Never promote the copy: writes arriving after the fork belong to production. Verify the target schema, the old rows and the ledger before committing. A retry after a successful commit must not reapply SQL.

## Consequences

Automated changes must coexist with the previous Worker. Breaking changes and intentional transformations of existing fields need a separately reviewed rollout. Full-table comparisons are acceptable at the current data size; reassess them before significantly larger datasets. Deployment and database commit cannot be atomic together. Prefer a compatible schema and retry over an automatic database restore that would discard newer writes. See [DEPLOY.md](../../DEPLOY.md#migrations) for operator steps and limitations.
