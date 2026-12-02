import {test} from 'node:test';
import assert from 'node:assert/strict';
import {auditOwners} from './migration-audit.mjs';
const missing=()=>{throw Object.assign(Error('missing'),{code:'auth/user-not-found'});};
const scanned=()=>({googleIds:['123'],documents:[{path:'users/123/games/a',fields:{}},{path:'roles/123',fields:{}},{path:'userProfiles/123',fields:{email:{stringValue:'private@example.com'}}}]});
test('matched Google owner is ready and audit never calls a mutation API',async()=>{
  const auth={getUserByProviderUid:async(provider,id)=>{assert.equal(provider,'google.com');assert.equal(id,'123');return {disabled:false};}};
  const report=await auditOwners(scanned(),auth);
  assert.equal(report.readyToExport,true);assert.equal(report.accounts[0].games,1);assert.equal(report.accounts[0].documents,3);
  assert.doesNotMatch(JSON.stringify(report),/private@example.com/);
});
test('missing source Auth owner is identified without fabricating or deleting a user',async()=>{
  const report=await auditOwners(scanned(),{getUserByProviderUid:missing,getUser:missing,getUserByEmail:missing});
  assert.equal(report.readyToExport,false);assert.equal(report.accounts[0].ownerId,'123');assert.equal(report.accounts[0].authStatus,'missing-source-auth');
});
test('Firebase UID path is reported rather than automatically remapped',async()=>{
  const report=await auditOwners(scanned(),{getUserByProviderUid:missing,getUser:async()=>({providerData:[{providerId:'google.com',uid:'456'}]})});
  assert.equal(report.readyToExport,false);assert.equal(report.accounts[0].authStatus,'owner-is-firebase-uid');assert.deepEqual(report.accounts[0].linkedGoogleIds,['456']);
});
test('email lookup is diagnostic only and cannot establish namespace ownership',async()=>{
  const report=await auditOwners(scanned(),{getUserByProviderUid:missing,getUser:missing,getUserByEmail:async email=>{assert.equal(email,'private@example.com');return {providerData:[{providerId:'google.com',uid:'456'}]};}});
  assert.equal(report.readyToExport,false);assert.equal(report.accounts[0].authStatus,'profile-email-account-found');assert.doesNotMatch(JSON.stringify(report),/private@example.com/);
});
test('IAM and API errors are propagated instead of misreported as missing users',async()=>{
  await assert.rejects(()=>auditOwners(scanned(),{getUserByProviderUid:()=>{throw Object.assign(Error('denied'),{code:'auth/insufficient-permission'});}}),{code:'auth/insufficient-permission'});
});
test('audit reports all unmatched owners, including roles-only namespaces',async()=>{
  const data=scanned();data.googleIds.push('456');data.documents.push({path:'roles/456',fields:{}});
  const report=await auditOwners(data,{getUserByProviderUid:missing,getUser:missing,getUserByEmail:missing});
  assert.equal(report.unresolved,2);assert.deepEqual(report.accounts[1].collections,['roles']);assert.equal(report.accounts[1].games,0);
});
