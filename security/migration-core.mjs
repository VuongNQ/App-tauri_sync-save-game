// Pure migration policy. Raw Firestore Value envelopes preserve int64, bytes,
// timestamps, geo points, nested maps and arrays without JS number coercion.
export const SOURCE = { project: 'apps-491909', database: 'savegame' };
export const TARGET = { project: 'app-sync-save', database: '(default)' };
export const ROOTS = ['users', 'userProfiles', 'roles', 'adminConfig'];
export const prefix = t => `projects/${t.project}/databases/${t.database}/documents`;
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export function remapFields(fields, remapReferences = true) {
  function value(v) {
    if (remapReferences && v.referenceValue?.startsWith(`${prefix(SOURCE)}/`)) return {referenceValue: prefix(TARGET) + v.referenceValue.slice(prefix(SOURCE).length)};
    if (v.mapValue) return {mapValue: {fields: remapFields(v.mapValue.fields || {}, remapReferences)}};
    if (v.arrayValue) return {arrayValue: {values: (v.arrayValue.values || []).map(value)}};
    return v;
  }
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, value(v)]));
}
export function validateSnapshot(s) {
  if (s.version !== 1 || canonical(s.source) !== canonical(SOURCE) || canonical(s.target) !== canonical(TARGET)) throw Error('Snapshot target mismatch');
  if (!Array.isArray(s.documents) || !Array.isArray(s.users) || !Array.isArray(s.googleIds)) throw Error('Invalid snapshot');
  const paths = new Set();
  const owners = new Set();
  for (const d of s.documents) {
    const parts = d.path?.split('/') || [];
    if (parts.length < 2 || parts.length % 2 || parts.some(x => !x || x === '.' || x === '..') || !ROOTS.includes(parts[0]) || paths.has(d.path) || !d.fields || typeof d.fields !== 'object') throw Error('Invalid or duplicate document path');
    paths.add(d.path);
    if (parts[0] !== 'adminConfig') owners.add(parts[1]);
  }
  if (new Set(s.googleIds).size !== s.googleIds.length || s.googleIds.some(id => !/^\d+$/.test(id)) || canonical([...owners].sort()) !== canonical([...s.googleIds].sort())) throw Error('Snapshot Google owner mismatch');
  const uids = new Set();
  for (const u of s.users) {
    const id = u.providerData?.[0]?.uid;
    if (!u.uid || uids.has(u.uid) || u.providerData?.length !== 1 || u.providerData[0].providerId !== 'google.com' || !owners.delete(id)) throw Error('Snapshot Auth identity mismatch');
    if (Object.keys(u).some(k => !['uid','email','emailVerified','displayName','photoURL','disabled','providerData'].includes(k))) throw Error('Unexpected Auth field');
    uids.add(u.uid);
  }
  if (owners.size) throw Error('Missing Auth users for Firestore owners');
}
export function planDocuments(snapshot, target) {
  validateSnapshot(snapshot);
  const existing = new Map(target.map(d => [d.path, d.fields]));
  const expected = new Set(snapshot.documents.map(d => d.path));
  if (target.some(d => !expected.has(d.path))) throw Error('Destination contains extra documents; use an empty destination');
  return snapshot.documents.flatMap(d => {
    const fields = remapFields(d.fields);
    if (!existing.has(d.path)) return [{path:d.path, fields}];
    if (canonical(remapFields(existing.get(d.path), false)) !== canonical(fields)) throw Error(`Destination differs at ${d.path}; refusing overwrite`);
    return [];
  });
}

export const encodeName = name => name.split('/').map(encodeURIComponent).join('/');
export async function scanDatabase(t, request) {
  const documents = [], ids = new Set();
  async function walk(parent) {
    let pageToken;
    do {
      const result = await request(t, `${encodeName(parent)}:listCollectionIds`, 'POST', {pageSize:100, ...(pageToken ? {pageToken} : {})});
      for (const collection of result.collectionIds || []) {
        if (parent === prefix(t) && !ROOTS.includes(collection)) throw Error(`Unexpected root collection ${collection}; review scope before migration`);
        let token;
        do {
          const query = new URLSearchParams({pageSize:'100',showMissing:'true'});
          if (token) query.set('pageToken',token);
          const page = await request(t, `${encodeName(parent)}/${encodeURIComponent(collection)}?${query}`);
          for (const doc of page.documents || []) {
            const path = doc.name.slice(prefix(t).length + 1);
            if (parent === prefix(t) && collection !== 'adminConfig') ids.add(path.split('/')[1]);
            // Missing ancestors still have subcollections; never create empty parent documents.
            if (doc.createTime) documents.push({path,fields:doc.fields || {}});
            if (documents.length > 15000) throw Error('More than 15000 documents: plan quota across days before migrating');
            await walk(doc.name);
          }
          token = page.nextPageToken;
        } while (token);
      }
      pageToken = result.nextPageToken;
    } while (pageToken);
  }
  await walk(prefix(t));
  return {documents:documents.sort((a,b)=>a.path.localeCompare(b.path)), googleIds:[...ids].sort()};
}

export function importRecord(user, id) {
  const google = user.providerData.find(p => p.providerId === 'google.com' && p.uid === id);
  if (!google) throw Error('Source Google identity mismatch');
  // App authorization lives in roles/<google-id>. Do not import shared-project
  // custom claims, passwords, phone/MFA factors, or unrelated linked providers.
  return Object.fromEntries(Object.entries({uid:user.uid,email:user.email,emailVerified:user.emailVerified,
    displayName:user.displayName,photoURL:user.photoURL,disabled:user.disabled,
    providerData:[Object.fromEntries(Object.entries({providerId:'google.com',uid:google.uid,email:google.email,displayName:google.displayName,photoURL:google.photoURL}).filter(([,v])=>v!==undefined))],
  }).filter(([,v])=>v!==undefined));
}
