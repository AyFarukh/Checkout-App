import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import express from 'express';
import {createJourneyWebhookRouter} from '../src/routes/subscriberJourneyWebhook.js';
const secret='logging-test-secret-only',shop='test.myshopify.com';
let server,url,entries=[],calls=0,fail=false;
const keys=['LOOP_JOURNEY_ENABLED','LOOP_ADMIN_SHOP','LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS','LOOP_JOURNEY_WEBHOOK_SECRETS'];
const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
before(async()=>{
 Object.assign(process.env,{LOOP_JOURNEY_ENABLED:'true',LOOP_ADMIN_SHOP:shop,LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS:'42347174',LOOP_JOURNEY_WEBHOOK_SECRETS:secret});
 const app=express();
 app.use('/hook',express.raw({type:'application/json'}),createJourneyWebhookRouter({enrollFromEvent:async()=>{calls++;if(fail)throw Error('PRIVATE_PROVIDER_ERROR');}},{log:entry=>entries.push(entry)}));
 server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));url=`http://127.0.0.1:${server.address().port}/hook`;
});
after(async()=>{await new Promise(r=>server.close(r));for(const k of keys){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}});
async function send({foreign=false,unsigned=false,broken=false,missingEntity=false}={}){
 const raw=broken?'{private-invalid-json':JSON.stringify({metaData:{entity:missingEntity?undefined:'subscription',myshopifyDomain:foreign?'foreign.myshopify.com':shop},payload:{id:'42347174',status:'ACTIVE',email:'private@example.com',note:'PRIVATE_NOTE'}});
 const headers={'Content-Type':'application/json','X-Loop-Webhook-Topic':'UNTRUSTED_HEADER'};
 if(!unsigned)headers['X-Loop-Webhook-Signature']='v1='+createHmac('sha256',secret).update(raw).digest('hex');
 const response=await fetch(url,{method:'POST',headers,body:raw});await response.text();return response.status;
}
test('accepted delivery records verified signature, store and bounded subscription ID without private data',async()=>{
 entries=[];assert.equal(await send(),200);assert.equal(entries.length,1);const {shape,...receipt}=entries[0];assert.deepEqual(receipt,{event:'loop_journey_webhook',signatureVerified:true,storeVerified:true,entity:'subscription',entitySource:'signed_entity',subscriptionId:'42347174',httpStatus:200});assert.equal(shape.entityRecognized,true);assert.equal(shape.payloadActive,true);assert.equal(calls,1);
});
test('unsigned and cross-store requests cannot produce a verified store receipt or invoke service',async()=>{
 entries=[];const beforeCalls=calls;assert.equal(await send({unsigned:true}),401);assert.equal(await send({foreign:true}),403);assert.equal(calls,beforeCalls);
 assert.deepEqual(entries,[{event:'loop_journey_webhook',signatureVerified:false,storeVerified:false,httpStatus:401},{event:'loop_journey_webhook',signatureVerified:true,storeVerified:false,httpStatus:403}]);
});
test('malformed signed payload and service failure preserve failure status without leaking payload or errors',async()=>{
 entries=[];assert.equal(await send({broken:true}),503);fail=true;try{assert.equal(await send(),503);}finally{fail=false;}
 assert.equal(entries.length,2);assert.ok(entries.every(e=>e.httpStatus===503));assert.doesNotMatch(JSON.stringify(entries),/PRIVATE|private|UNTRUSTED|logging-test-secret/);
});

test('signed unrecognized event logs only structural booleans and stays unprocessed',async()=>{
 entries=[];const beforeCalls=calls;assert.equal(await send({missingEntity:true}),202);assert.equal(calls,beforeCalls);
 assert.equal(entries[0].shape.entityPresent,false);assert.equal(entries[0].shape.payloadActive,true);
 assert.doesNotMatch(JSON.stringify(entries),/private@example|PRIVATE_NOTE|UNTRUSTED_HEADER|logging-test-secret/);
});
