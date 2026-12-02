#!/usr/bin/env node
// Run from a trusted workstation. Never package this tool or keys in the app.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { initializeApp, applicationDefault, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { auditOwners } from './migration-audit.mjs';
import { migrationDiagnostic } from './migration-diagnostics.mjs';
import { SOURCE, TARGET, prefix, canonical, validateSnapshot, planDocuments, encodeName, scanDatabase, importRecord } from './migration-core.mjs';

const {values:args, positionals:[command]} = parseArgs({allowPositionals:true, options:{
  snapshot:{type:'string',default:'.migration/rehearsal.json'},
  'source-key':{type:'string'}, 'target-key':{type:'string'},
  'source-frozen':{type:'boolean',default:false}, write:{type:'boolean',default:false},
}});
if (!['audit','export','auth','data','verify'].includes(command)) throw Error('Usage: node security/migrate-firebase.mjs audit|export|auth|data|verify --snapshot PATH [--source-key PATH] [--target-key PATH] [--source-frozen] [--write]');
if (args.write && !['auth','data'].includes(command)) throw Error('--write is only valid for auth/data');
const apps = new Map();
let context = {stage: 'startup'};
async function connection(t) {
  if (!apps.has(t.project)) {
    const path = args[t === SOURCE ? 'source-key' : 'target-key'];
    let credential;
    if (path) {
      const key = JSON.parse(await readFile(path,'utf8'));
      if (key.project_id !== t.project) throw Error('Service account key belongs to the wrong project');
      credential = cert(key);
    } else credential = applicationDefault();
    apps.set(t.project, initializeApp({projectId:t.project, credential}, t.project));
  }
  return apps.get(t.project);
}
async function request(t, resource, method='GET', body) {
  const app = await connection(t);
  const token = await app.options.credential.getAccessToken();
  const response = await fetch(`https://firestore.googleapis.com/v1/${resource}`, {
    method, headers:{Authorization:`Bearer ${token.access_token}`, 'Content-Type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(60000),
  });
  // Never print response bodies (may contain credentials or private fields).
  if (!response.ok) throw Object.assign(Error(`Firestore ${t.project} HTTP ${response.status}`), {code:`firestore/http-${response.status}`});
  return response.json();
}
const digest = s => createHash('sha256').update(canonical(s)).digest('hex');
async function load() {
  const {sha256,...snapshot} = JSON.parse(await readFile(args.snapshot,'utf8'));
  if (sha256 !== digest(snapshot)) throw Error('Snapshot checksum mismatch');
  validateSnapshot(snapshot);
  return snapshot;
}
async function authPlan(snapshot) {
  const auth = getAuth(await connection(TARGET));
  const missing=[];
  const lookup = async fn => {try {return await fn();} catch(e) {if(e.code==='auth/user-not-found') return null; throw e;}};
  for (const user of snapshot.users) {
    const id = user.providerData[0].uid;
    const byId = await lookup(()=>auth.getUser(user.uid));
    const byGoogle = await lookup(()=>auth.getUserByProviderUid('google.com',id));
    const byEmail = user.email ? await lookup(()=>auth.getUserByEmail(user.email)) : null;
    if ([byId,byGoogle,byEmail].some(u => u && (u.uid !== user.uid || !u.providerData.some(p=>p.providerId==='google.com' && p.uid===id)))) throw Error('Destination Auth collision; refusing overwrite');
    if (byId) {
      if (canonical(importRecord(byId,id)) !== canonical(user)) throw Error('Destination Auth profile differs; refusing overwrite');
    } else missing.push(user);
  }
  return {auth,missing};
}
try {
  if (command === 'export' || command === 'audit') {
    // Fail Auth/ADC setup before spending Firestore read quota on a full scan.
    context = {stage: 'source-auth-preflight', project: SOURCE.project};
    const auth = getAuth(await connection(SOURCE));
    await auth.listUsers(1);
    context = {stage: 'source-firestore-scan', project: SOURCE.project};
    const scanned = await scanDatabase(SOURCE, request);
    if (command === 'audit') {
      context = {stage: 'source-auth-audit', project: SOURCE.project};
      const report = await auditOwners(scanned, auth);
      console.log(JSON.stringify(report,null,2));
      if (!report.readyToExport) process.exitCode=2;
    } else {
      context = {stage: 'source-auth-export', project: SOURCE.project};
      const users=[];
      for (const id of scanned.googleIds) users.push(importRecord(await auth.getUserByProviderUid('google.com',id),id));
      const snapshot={version:1,source:SOURCE,target:TARGET,createdAt:new Date().toISOString(),sourceFrozenAcknowledged:args['source-frozen'],...scanned,users};
      validateSnapshot(snapshot);
      context = {stage: 'snapshot-write', project: SOURCE.project};
      await mkdir(dirname(args.snapshot),{recursive:true,mode:0o700});
      // Exclusive creation prevents accidental replacement of a final backup.
      await writeFile(args.snapshot, JSON.stringify({...snapshot,sha256:digest(snapshot)},null,2)+'\n', {flag:'wx',mode:0o600});
      console.log(JSON.stringify({command,source:SOURCE,target:TARGET,documents:scanned.documents.length,users:users.length,sourceFrozenAcknowledged:args['source-frozen'],snapshot:args.snapshot}));
    }
  } else {
    context = {stage: 'snapshot-read', project: TARGET.project};
    const snapshot = await load();
    if (args.write && (!snapshot.sourceFrozenAcknowledged || !args['source-frozen'])) throw Error('Final writes require a frozen-source snapshot AND --source-frozen; see docs/firebase-migration.md');
    context = {stage: 'target-auth-preflight', project: TARGET.project};
    const {auth,missing} = await authPlan(snapshot);
    if (command === 'auth') {
      context = {stage: 'target-auth-import', project: TARGET.project};
      if (args.write) for (let i=0;i<missing.length;i+=100) {
        const result = await auth.importUsers(missing.slice(i,i+100));
        if (result.failureCount) throw Error('Auth import partially failed; rerun dry-run to inspect remaining accounts');
      }
      console.log(JSON.stringify({command,write:args.write,users:snapshot.users.length,missing:missing.length}));
    } else {
      context = {stage: 'target-firestore-scan', project: TARGET.project};
      const {documents} = await scanDatabase(TARGET, request);
      const pending = planDocuments(snapshot,documents);
      if (command === 'verify' && (pending.length || missing.length)) throw Error('Verification failed: destination documents or accounts are missing');
      if (args.write && missing.length) throw Error('Import Auth before writing Firestore');
      if (args.write) {
        context = {stage: 'target-firestore-import', project: TARGET.project};
        for (const doc of pending) {
          // Create-only precondition also protects against races after preflight.
          await request(TARGET,`${encodeName(prefix(TARGET))}:commit`,'POST',{writes:[{update:{name:`${prefix(TARGET)}/${doc.path}`,fields:doc.fields},currentDocument:{exists:false}}]});
        }
      }
      console.log(JSON.stringify({command,write:args.write,documents:snapshot.documents.length,pending:pending.length,users:snapshot.users.length,verified:command==='verify'}));
    }
  }
} catch(error) {
  const diagnostic = migrationDiagnostic(error, context);
  console.error(`Migration stopped (${diagnostic.code}).`);
  console.error(JSON.stringify(diagnostic));
  process.exitCode=1;
}
