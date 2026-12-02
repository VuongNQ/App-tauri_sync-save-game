import {test} from 'node:test';
import assert from 'node:assert/strict';
import {migrationDiagnostic as diagnose} from './migration-diagnostics.mjs';
const context={stage:'source-auth-export',project:'apps-491909'};
test('recognizes gcloud ADC Auth restrictions without printing upstream response',()=>{
  const d=diagnose({code:'auth/internal-error',message:'Raw server response: end user credentials require a quota project; Bearer SECRET-TOKEN email=secret@example.com'},context);
  assert.equal(d.reason,'ADC_AUTH_CONFIGURATION');assert.match(d.hint,/--source-key/);
  assert.doesNotMatch(JSON.stringify(d),/SECRET-TOKEN|secret@example.com|Raw server response/);
});
test('unknown internal error is not asserted to be ADC',()=>{
  const d=diagnose({code:'auth/internal-error',message:'an internal server error occurred'},context);
  assert.equal(d.reason,'AUTH_CREDENTIAL_OR_SERVICE_ERROR');assert.match(d.hint,/does not identify/);
});
test('classifies disabled API, IAM and uninitialized Auth separately',()=>{
  for(const [message,reason] of [['SERVICE_DISABLED','API_DISABLED'],['PERMISSION_DENIED','IAM_DENIED'],['CONFIGURATION_NOT_FOUND','AUTH_NOT_INITIALIZED']]) assert.equal(diagnose({code:'auth/internal-error',message},context).reason,reason);
});
test('missing files and existing snapshots give local guidance',()=>{
  assert.equal(diagnose({code:'ENOENT',message:'missing /private/key.json'},context).reason,'LOCAL_FILE_MISSING');
  const d=diagnose({code:'EEXIST',message:'/private/final.json'},context);
  assert.equal(d.reason,'SNAPSHOT_EXISTS');assert.doesNotMatch(JSON.stringify(d),/\/private/);
});
test('JSON parsing excerpts and unexpected error codes are never echoed',()=>{
  const error=new SyntaxError('Unexpected token private_key=SECRET');error.code='Bearer SECRET';
  const d=diagnose(error,context);assert.equal(d.reason,'INVALID_JSON');assert.doesNotMatch(JSON.stringify(d),/SECRET|private_key/);
});
test('target errors recommend target credentials and preserve the safe stage',()=>{
  const d=diagnose({code:'app/invalid-credential'},{stage:'target-auth-preflight',project:'app-sync-save'});
  assert.equal(d.stage,'target-auth-preflight');assert.match(d.hint,/--target-key/);
});
test('migration validation errors keep actionable summaries without data excerpts',()=>{
  assert.equal(diagnose(Error('Snapshot checksum mismatch'),context).reason,'SNAPSHOT_INVALID');
  assert.equal(diagnose(Error('Destination differs at secret/path; refusing overwrite'),context).reason,'DESTINATION_CONFLICT');
  assert.equal(diagnose(Error('Final writes require a frozen-source snapshot'),context).reason,'SOURCE_FREEZE_REQUIRED');
});
