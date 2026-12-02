// Classify upstream failures without ever echoing raw SDK responses, tokens,
// account emails, private keys, JSON parse excerpts or credential paths.
export function migrationDiagnostic(error, context = {}) {
  const raw = `${error?.code || ''} ${error?.message || ''}`;
  const code = /^(?:auth|app|firestore)\/[a-z0-9-]{1,60}$|^[A-Z][A-Z0-9_]{0,40}$/.test(error?.code || '')
    ? error.code : 'validation-or-network-error';
  const project = ['apps-491909','app-sync-save'].includes(context.project) ? context.project : 'unknown';
  const stage = /^[a-z-]{1,50}$/.test(context.stage || '') ? context.stage : 'unknown';
  const key = project === 'apps-491909' ? '--source-key' : '--target-key';
  let reason = 'UNCLASSIFIED';
  let hint = 'Check inputs, credential permissions and network connectivity; see docs/firebase-migration.md.';
  if (code === 'ENOENT') {
    reason = 'LOCAL_FILE_MISSING'; hint = stage === 'snapshot-read'
      ? 'Snapshot file is missing. Export must finish successfully before auth/data/verify; check the exact --snapshot filename.'
      : `Check the real local JSON path supplied to ${key} or GOOGLE_APPLICATION_CREDENTIALS.`;
  } else if (code === 'EEXIST') {
    reason = 'SNAPSHOT_EXISTS'; hint = 'Snapshot already exists. Use a new backup filename; do not overwrite a final backup.';
  } else if (/quota[_ -]?project|end.user.credentials|gcloud OAuth client|CREDENTIALS_MISSING/.test(raw)) {
    reason = 'ADC_AUTH_CONFIGURATION'; hint = `Firebase Auth needs additional setup for gcloud user ADC. Prefer a service-account JSON for ${project} via ${key}; see the ADC alternatives in docs/firebase-migration.md.`;
  } else if (/SERVICE_DISABLED|accessNotConfigured|API.+(?:not enabled|has not been used)/i.test(raw)) {
    reason = 'API_DISABLED'; hint = `Inspect Identity Toolkit API enablement and the credential quota/consumer project for ${project}.`;
  } else if (/CONFIGURATION_NOT_FOUND|PROJECT_NOT_FOUND/.test(raw)) {
    reason = 'AUTH_NOT_INITIALIZED'; hint = `Check Firebase Authentication is initialized in ${project}.`;
  } else if (/PERMISSION_DENIED|INSUFFICIENT_PERMISSION|insufficient-permission|http-403/i.test(raw)) {
    reason = 'IAM_DENIED'; hint = `Check the credential principal has the required Auth/Firestore permissions in ${project}.`;
  } else if (code === 'auth/internal-error' || code === 'app/invalid-credential') {
    reason = 'AUTH_CREDENTIAL_OR_SERVICE_ERROR'; hint = `This code alone does not identify the cause. If using gcloud user ADC, retry with a service-account JSON for ${project} via ${key}. Otherwise check Auth initialization, Identity Toolkit API and IAM.`;
  } else if (code === 'auth/user-not-found') {
    reason = 'SOURCE_AUTH_USER_MISSING'; hint = 'A Firestore Google owner has no matching source Auth account. Run audit --source-key SOURCE_JSON to identify missing or mismatched owners; no snapshot was produced. Do not skip accounts.';
  } else if (/checksum|Snapshot target mismatch/.test(raw)) {
    reason = 'SNAPSHOT_INVALID'; hint = 'Snapshot checksum or migration target does not match. Use the original unmodified snapshot.';
  } else if (/source-frozen|frozen-source/.test(raw)) {
    reason = 'SOURCE_FREEZE_REQUIRED'; hint = 'Confirm source writers are stopped and use a final frozen snapshot before --write; see the runbook.';
  } else if (/Destination.*(?:collision|differs|extra|profile)|refusing overwrite/.test(raw)) {
    reason = 'DESTINATION_CONFLICT'; hint = 'Destination data or Auth identity conflicts with the snapshot. Review the destination; no automatic overwrite is allowed.';
  } else if (/Service account key belongs/.test(raw)) {
    reason = 'CREDENTIAL_PROJECT_MISMATCH'; hint = `The JSON key must belong to ${project}.`;
  } else if (error instanceof SyntaxError) {
    reason = 'INVALID_JSON'; hint = 'Check snapshot and credential JSON syntax. Do not share their private contents.';
  }
  return {code, stage, project, reason, hint};
}
