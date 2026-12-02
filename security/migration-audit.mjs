import {SOURCE} from './migration-core.mjs';

// Read-only identity diagnosis. Neither email nor a Firebase UID is accepted as
// proof that it owns a legacy Google-ID namespace. Findings require review.
export async function auditOwners(scanned, auth) {
  const lookup = async fn => {
    try { return await fn(); }
    catch(error) { if (error.code === 'auth/user-not-found') return null; throw error; }
  };
  const accounts=[];
  for (const ownerId of scanned.googleIds) {
    const owned=scanned.documents.filter(d=>{
      const [root,id]=d.path.split('/');
      return ['users','userProfiles','roles'].includes(root) && id===ownerId;
    });
    const row={ownerId,collections:[...new Set(owned.map(d=>d.path.split('/')[0]))].sort(),documents:owned.length,
      games:owned.filter(d=>{const p=d.path.split('/');return p[0]==='users' && p[2]==='games' && p.length===4;}).length};
    const user=await lookup(()=>auth.getUserByProviderUid('google.com',ownerId));
    if (user) {
      row.authStatus='matched-google-provider';row.disabled=!!user.disabled;
    } else {
      row.authStatus='missing-source-auth';
      const byUid=await lookup(()=>auth.getUser(ownerId));
      const email=owned.find(d=>d.path===`userProfiles/${ownerId}`)?.fields.email?.stringValue;
      if (byUid) {
        row.authStatus='owner-is-firebase-uid';
        row.linkedGoogleIds=byUid.providerData.filter(p=>p.providerId==='google.com').map(p=>p.uid);
      } else if (typeof email==='string' && email) {
        const byEmail=await lookup(()=>auth.getUserByEmail(email));
        if (byEmail) {
          row.authStatus='profile-email-account-found';
          row.linkedGoogleIds=byEmail.providerData.filter(p=>p.providerId==='google.com').map(p=>p.uid);
        }
      }
    }
    accounts.push(row);
  }
  const unresolved=accounts.filter(a=>a.authStatus!=='matched-google-provider').length;
  return {command:'audit',source:SOURCE,documents:scanned.documents.length,owners:accounts.length,
    matched:accounts.length-unresolved,unresolved,readyToExport:unresolved===0,accounts};
}
