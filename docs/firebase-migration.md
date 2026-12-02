# Firebase-only migration: apps-491909 → app-sync-save

Scope: Firestore `apps-491909/savegame` → `app-sync-save/(default)` and only
Google-linked Firebase Auth accounts referenced by this app's data. Keep the
existing Google Desktop OAuth client/secret, consent configuration, Drive API,
Drive appDataFolder, save objects, backup objects and local save paths unchanged.
Do not delete the source project, disable its Auth provider, revoke its OAuth
client, or alter its `(default)` database: other apps share this project.

## Prerequisites and release gate

1. Create Firestore **Standard / Native mode**, database **`(default)`**, in
   `app-sync-save`. Select the location deliberately before creation. Keep Spark;
   this tool uses ordinary reads/writes, not managed export/import or Storage.
2. Enable Google sign-in in target Firebase Authentication. Configure acceptance
   of the existing desktop OAuth client from `apps-491909` in the target Google
   provider's external-client configuration where required. Verify the actual
   `accounts:signInWithIdp` exchange using the existing Google access token and
   the **target** Firebase Web API key. Token `aud` and issuer must identify
   `app-sync-save`, with the same Google provider identity. Do not switch the
   Drive OAuth client to work around a failed exchange. Stop and resolve this
   gate before the final migration or production release.
3. Review source composite indexes, field overrides and TTL configuration in
   the console. Recreate required query indexes at the destination and wait
   until ready. The data tool does **not** copy Rules, indexes, IAM, Auth provider
   settings, API-key restrictions or quotas. Do not enable TTL on save data.
4. Keep both installed clients and target clients stopped during final migration.
   Prevent target sign-ins until Auth import completes; bulk import has no
   create-only precondition for accounts. Use the same Google accounts afterward.
5. Trusted workstation: Node 22+, `npm ci --prefix security`. Use explicit
   source and target service-account JSON files **outside the repository**, or
   Application Default Credentials with access to both projects. Source needs
   Firestore read and Auth read; target needs Firestore read/create and Auth
   import/read. Restrict credentials and remove temporary access afterward.
   The tool checks the project ID when explicit key files are supplied. ADC
   identity needs IAM for both projects; setting a project does not grant access.
6. For this Auth migration, prefer explicit service-account keys via
   `--source-key` / `--target-key`. A plain `gcloud auth application-default login`
   can work with Firestore while failing Firebase Auth. Firebase documents
   additional requirements for gcloud user credentials, including a custom
   Desktop OAuth client and an explicit Firebase project ID. The tool already
   sets the project ID; credentials still need to be Auth-compatible. See
   https://firebase.google.com/docs/admin/setup#test_with_gcloud_end_user_credentials.
   Never include credentials in GitHub, snapshots, installers, frontend code
   or screenshots. `firebase login` does not supply Admin SDK credentials.

Do not use a live target sign-in probe with production users before Auth import:
that can create a new Firebase UID and cause a collision. Test with a dedicated
account, remove its target test data/account, then start with an empty target.

## Rehearsal (read-only cloud operations)

From the repository root:

```sh
npm ci --prefix security
node security/migrate-firebase.mjs export --snapshot .migration/rehearsal.json
node security/migrate-firebase.mjs auth --snapshot .migration/rehearsal.json
node security/migrate-firebase.mjs data --snapshot .migration/rehearsal.json
```

Example with separate credentials:

```sh
node security/migrate-firebase.mjs export --snapshot .migration/rehearsal.json --source-key /secure/source.json
node security/migrate-firebase.mjs auth --snapshot .migration/rehearsal.json --target-key /secure/target.json
node security/migrate-firebase.mjs data --snapshot .migration/rehearsal.json --target-key /secure/target.json
```

Snapshots contain private account and game metadata. They are excluded from Git,
created exclusively (never overwrite an existing backup), with restrictive local
file permissions. Retain a secure copy outside the workstation. Export reads
all documents recursively using pagination and `showMissing` so children below
nonexistent parent documents are preserved. Unexpected root collections stop the
operation for scope review. Only users/profiles/roles/adminConfig are accepted.
Google Auth accounts with no app data are intentionally not migrated. A missing
Auth account for an existing Google owner stops export for investigation.

Raw Firestore typed fields retain int64 strings, bytes and timestamp precision.
Typed document references within the source database are rewritten to the target;
ordinary strings, including serialized v2 manifests and Drive file IDs, remain
unchanged. `createTime` / `updateTime` are generated anew in the target. The app
loads current manifest `updateTime` before conditional publication.

Google provider identity, Firebase UID, profile attributes and disabled status
are retained. Unrelated linked providers, password hashes, phone/MFA factors,
shared-project custom claims and active sessions are **not** copied. This app
uses Google login and `roles/<google-id>` for authorization. Review this scope
before proceeding if authentication requirements have changed.

## Final cutover

1. Exit all games. Finish PC/handheld sync, preserve local backups, then quit
   the app on **every** participating device, including tray/background instances.
2. Back up the live source Rules and IAM policy. Apply the deny-all Rules below
   **only** to `apps-491909/savegame`. Check the deployed database in the console.
   Remove/stop any app-user IAM or Admin SDK writers that bypass Rules. Leave
   `apps-491909/(default)` and project-wide Auth/OAuth settings untouched.
3. Confirm source writes are blocked. `--source-frozen` is an **operator
   acknowledgment**, not automatic verification of deployed Rules/IAM. The tool
   never freezes a database or stops clients itself. Rehearsal without a freeze
   is not a consistent final snapshot; target migration writes require both the
   final snapshot acknowledgment and the command flag.

Source-only deny-all config is `firebase.migration-source.json`:

```sh
npx --prefix security firebase deploy --config firebase.migration-source.json --only firestore:savegame --project apps-491909
```

4. Export a NEW final snapshot and review its counts. Import Auth first, then
   Firestore. Dry-run commands are the same with `--write` omitted.

```sh
node security/migrate-firebase.mjs export --snapshot .migration/final.json --source-frozen
node security/migrate-firebase.mjs auth --snapshot .migration/final.json --source-frozen --write
node security/migrate-firebase.mjs data --snapshot .migration/final.json --source-frozen --write
node security/migrate-firebase.mjs verify --snapshot .migration/final.json
```

Add `--source-key` or `--target-key` as above if using separate credentials.
The tool refuses different existing target documents, extra documents or Auth
identity collisions. Data writes use create-only preconditions. After a partial
failure, rerun the dry run, then the same final command. Matching records are
skipped. Do not create a new snapshot to conceal differences at the destination.
`verify` requires exact expected document contents/count and Google Auth mapping
and selected profile attributes; it does not verify Drive bytes, Rules or live sync.

5. Deploy target Rules explicitly:

```sh
npx --prefix security firebase deploy --only 'firestore:(default)' --project app-sync-save
```

6. Update GitHub repository **variables**:
   - `FIREBASE_PROJECT_ID=app-sync-save`
   - `FIRESTORE_DATABASE_ID=(default)`
   Update **secret** `FIREBASE_WEB_API_KEY` to the target project's key. Keep
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, signing keys and updater identity.
   `GOOGLE_CLOUD_PROJECT_ID` may retain the legacy project value. New builds
   prefer `FIREBASE_PROJECT_ID`; old builds can still use the legacy variable.
   Release validation requires the explicit new variable to prevent accidental
   fallback to the source. Do not publish until data verification and the OAuth
   exchange gate have passed. Changing variables does not update installed apps:
   Firebase settings are compiled into Rust and require a new release.
7. Build a release candidate first. Upgrade **all** devices, reconnect Google,
   and keep auto-sync off until checking the library and last cloud revision.
   Existing source Firebase sessions fail closed and require reconnecting.
   Reauthentication replaces credentials only after account/project validation;
   do not delete app data, DPAPI files, local baselines or saves as a shortcut.
8. Accept on two actual devices: same game/Google IDs, same library/settings/
   playtime/device overrides, correct admin/user permissions, cross-account
   denials, Drive restore with matching SHA-256, PC → handheld → PC, offline
   changes/reconnect, conflict choice and crash recovery. Then enable auto-sync
   and publish through the usual signed release workflow.

## Quotas and rollback

Every read/write (including rehearsal, preflight, retries and verification) counts
against normal quotas. The exporter stops above 15,000 documents per scan; this
is a conservative guard, **not** a complete quota estimator. Inspect actual
remaining source/target quota before each run and spread operations across days
if needed. Do not repeatedly export a large database. Root discovery can incur
additional reads; no snapshot consistency is promised while writers are active.

Keep the source frozen and retain its backups for 7–14 days after acceptance.
Before any target writes from real clients, rollback means stopping all clients,
restoring source Rules from the reviewed backup and reinstalling a source build.
After target writes, **do not simply point clients back**: freeze both databases,
back up the target, reconcile newer manifests/game/settings with the source, and
validate file references before reopening source writes. This tool deliberately
has no destructive rollback, source deletion or automatic reverse-copy command.


## Export fails with `auth/internal-error`

This generic SDK error alone does not prove which setting failed. Common causes
include gcloud user ADC restrictions/quota configuration, disabled Identity
Toolkit API, insufficient IAM or uninitialized Firebase Authentication.

For a quick retry, get a service-account JSON belonging to **apps-491909** from
Firebase Console → Project settings → Service accounts → Generate new private key.
Store it outside the repository. Use its **actual local path** (not a sample path):

```sh
node security/migrate-firebase.mjs export --snapshot .migration/rehearsal.json --source-key /actual/path/to/source-service-account.json
```

The source key's `project_id` must be `apps-491909`. A key from `app-sync-save`
is only for subsequent `auth`, `data` and `verify` commands via `--target-key`.
`FIREBASE_WEB_API_KEY` is client configuration and cannot replace an Admin SDK key.
Export has no target writes. Do not freeze the source just to diagnose this error.
If the snapshot already exists, use a new filename; never overwrite a final backup.

The diagnostic now includes safe `stage`, `project`, `reason` and `hint` fields.
It classifies known ADC, API and IAM failures without echoing raw SDK response
bodies, tokens, account emails or private key paths. An unclassified error
remains unclassified rather than being guessed to be ADC. Export checks a
single source Auth page before scanning Firestore so broken credentials fail
before consuming the full database's read quota.

If keys are unavailable, follow Firebase's documented custom Desktop OAuth ADC
setup above using an operator account with access to both projects. Review ADC
quota project configuration as well:
https://cloud.google.com/docs/authentication/troubleshoot-adc.
Changing the gcloud active project or logging into the Firebase CLI alone does
not fix unsupported Auth ADC credentials.


## Export fails with `SOURCE_AUTH_USER_MISSING`

Source Firestore can contain legacy Google-owner namespaces that have no Google
provider record in source Firebase Auth. This can reflect data from before Auth
activation, a deleted account, an incorrect Firebase-UID namespace or stale
profile/role records. A missing user is not a credential error, and a successful
Auth preflight does not prove that every Firestore owner exists in Auth.

Diagnose without writing anything or creating a migration snapshot:

```sh
node security/migrate-firebase.mjs audit --source-key "$SOURCE_KEY"
```

`audit` only accesses the source. It reports each owner ID, owning collections,
document/game counts, and one of these identity findings:

| authStatus | Meaning |
| --- | --- |
| matched-google-provider | Source Auth has the same Google provider ID. |
| missing-source-auth | No matching Google identity, Firebase UID or profile-email account was found. |
| owner-is-firebase-uid | The Firestore owner exists as a Firebase UID, which is not proof of Google ownership. |
| profile-email-account-found | A profile-email account exists, but the legacy Google provider lookup failed. Email is a diagnostic clue only. |

The report omits emails, tokens and document contents. `readyToExport: false`
and exit code 2 mean review is needed. Audit never creates users, renames paths,
remaps providers, deletes records or excludes unmatched owners. IAM/API errors
remain errors rather than being converted into missing-user findings.

Review the reported namespaces before changing anything. For a real legacy user,
verify the Google identity through actual sign-in/Google provider evidence before
restoring an Auth record; do not manufacture provider identities from email.
Stale roles/profiles and mismatched namespaces need their own reviewed repair.
Do not delete game data or use a blanket skip-missing-users switch to get past it.
Keep source and target devices stopped if the final cutover has already begun.

After repair, rerun audit, then export to a new snapshot filename. Only after
export succeeds should `auth`, `data` and `verify` use that same filename. Export
writes its snapshot only after all source owners resolve, so a failed export
normally leaves no snapshot. `ENOENT` at `stage: snapshot-read` is therefore a
consequence of the failed export, not a missing target key. A successful rehearsal
snapshot is still not a final frozen snapshot for `--write`.
