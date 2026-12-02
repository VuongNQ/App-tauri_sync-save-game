import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SOURCE,TARGET,prefix,canonical,remapFields,validateSnapshot,planDocuments} from './migration-core.mjs';
const snapshot = () => ({version:1,source:SOURCE,target:TARGET,googleIds:['123'],users:[{uid:'firebase-123',providerData:[{providerId:'google.com',uid:'123'}]}],documents:[{path:'users/123/games/game-a',fields:{id:{stringValue:'game-a'}}}]});
test('typed fields retain precision, opaque manifest strings, bytes and Drive IDs',()=>{
  const fields={integer:{integerValue:'9223372036854775807'},timestamp:{timestampValue:'2026-12-01T10:00:00.123456789Z'},bytes:{bytesValue:'AAE='},manifest:{stringValue:JSON.stringify({driveFileId:'unchanged',commit_id:'same'})},geo:{geoPointValue:{latitude:10,longitude:20}}};
  assert.deepEqual(remapFields(fields),fields);
});
test('only typed internal references are remapped recursively',()=>{
  const ref=`${prefix(SOURCE)}/users/123/games/a`;
  const fields={map:{mapValue:{fields:{array:{arrayValue:{values:[{referenceValue:ref},{stringValue:ref},{referenceValue:'projects/other/databases/(default)/documents/a/b'}]}}}}}};
  const values=remapFields(fields).map.mapValue.fields.array.arrayValue.values;
  assert.equal(values[0].referenceValue,`${prefix(TARGET)}/users/123/games/a`);
  assert.equal(values[1].stringValue,ref);
  assert.equal(values[2].referenceValue,'projects/other/databases/(default)/documents/a/b');
});
test('missing parent documents do not need to be invented',()=>{
  const s=snapshot();validateSnapshot(s);
  assert.deepEqual(planDocuments(s,[]),s.documents);
});
test('migration is resumable and refuses changed or extra destination data',()=>{
  const s=snapshot();assert.deepEqual(planDocuments(s,structuredClone(s.documents)),[]);
  assert.throws(()=>planDocuments(s,[{path:s.documents[0].path,fields:{changed:{booleanValue:true}}}]),/refusing overwrite/);
  assert.throws(()=>planDocuments(s,[...s.documents,{path:'roles/999',fields:{}}]),/extra/);
});
test('scope, paths, duplicate IDs and identity substitutions fail closed',()=>{
  for (const change of [s=>s.source.database='(default)',s=>s.target.project='apps-491909',s=>s.users[0].providerData[0].uid='999',s=>s.documents.push(s.documents[0]),s=>s.documents[0].path='users/../games/a',s=>s.documents[0].path='unrelated/123',s=>s.users[0].customClaims={admin:true}]) {
    const s=structuredClone(snapshot());change(s);assert.throws(()=>validateSnapshot(s));
  }
});
test('canonical comparison ignores object field order',()=>assert.equal(canonical({b:1,a:{z:2,y:3}}),canonical({a:{y:3,z:2},b:1})));

test('scanner paginates collections/documents and descends into missing ancestors',async()=>{
  const {scanDatabase,encodeName}=await import('./migration-core.mjs');
  const root=prefix(SOURCE), parent=`${root}/users/123`, child=`${parent}/games/a`;
  const requests=[];
  const result=await scanDatabase(SOURCE,async(t,url,method,body)=>{
    assert.equal(t,SOURCE);requests.push({url,method,body});
    if (url===`${encodeName(root)}:listCollectionIds`) return body.pageToken ? {collectionIds:[]} : {collectionIds:['users'],nextPageToken:'roots-2'};
    if (url.startsWith(`${encodeName(root)}/users?`)) return new URLSearchParams(url.split('?')[1]).has('pageToken') ? {documents:[]} : {documents:[{name:parent}],nextPageToken:'users-2'};
    if (url===`${encodeName(parent)}:listCollectionIds`) return {collectionIds:['games']};
    if (url.startsWith(`${encodeName(parent)}/games?`)) return {documents:[{name:child,createTime:'time',fields:{id:{stringValue:'a'}}}]};
    if (url===`${encodeName(child)}:listCollectionIds`) return {};
    throw Error(`Unexpected request ${url}`);
  });
  assert.deepEqual(result,{googleIds:['123'],documents:[{path:'users/123/games/a',fields:{id:{stringValue:'a'}}}]});
  assert.ok(requests.some(r=>r.body?.pageToken==='roots-2'));
  assert.ok(requests.some(r=>r.url.includes('pageToken=users-2')));
  assert.ok(requests.filter(r=>r.method!=='POST').every(r=>r.url.includes('showMissing=true')));
});
test('scanner refuses unrelated roots before reading their data',async()=>{
  const {scanDatabase}=await import('./migration-core.mjs');
  await assert.rejects(()=>scanDatabase(SOURCE,async()=>({collectionIds:['vehicles']})),/Unexpected root/);
});
test('empty nested map and array responses compare consistently',()=>{
  const s=snapshot();s.documents[0].fields={m:{mapValue:{}},a:{arrayValue:{}}};
  const target=[{path:s.documents[0].path,fields:{m:{mapValue:{fields:{}}},a:{arrayValue:{values:[]}}}}];
  assert.deepEqual(planDocuments(s,target),[]);
});
test('Auth export retains Google mapping and omits unrelated shared-project permissions',async()=>{
  const {importRecord}=await import('./migration-core.mjs');
  const source={uid:'old-firebase-uid',email:'test@example.com',disabled:true,customClaims:{admin:true},phoneNumber:'+1234',providerData:[{providerId:'google.com',uid:'123'},{providerId:'facebook.com',uid:'other'}]};
  const record=importRecord(source,'123');
  assert.equal(record.uid,source.uid);assert.equal(record.disabled,true);
  assert.deepEqual(record.providerData,[{providerId:'google.com',uid:'123'}]);
  assert.ok(!('customClaims' in record));assert.ok(!('phoneNumber' in record));
  assert.throws(()=>importRecord(source,'999'),/mismatch/);
});

test('destination references must actually point to target; do not mask stale source references',()=>{
  const s=snapshot();s.documents[0].fields={r:{referenceValue:`${prefix(SOURCE)}/roles/123`}};
  assert.throws(()=>planDocuments(s,structuredClone(s.documents)),/refusing overwrite/);
  assert.deepEqual(planDocuments(s,[{path:s.documents[0].path,fields:{r:{referenceValue:`${prefix(TARGET)}/roles/123`}}}]),[]);
});
