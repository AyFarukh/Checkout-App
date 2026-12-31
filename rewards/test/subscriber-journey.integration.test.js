import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import {createHmac} from 'node:crypto';
import {MongoMemoryServer} from 'mongodb-memory-server';
import {createSubscriberJourneyService} from '../src/services/subscriber-journey.service.js';
import {SubscriberJourney,JourneySkip} from '../src/models/SubscriberJourney.js';
import {LoopActionAttempt} from '../src/models/LoopActionAttempt.js';
import {startLoopFixture} from './support/loop-fixture.js';
import {createJourneyWebhookRouter} from '../src/routes/subscriberJourneyWebhook.js';
let mongo,provider,service,clock,server,base;
const identity={shop:'test.myshopify.com',customerId:'123'},id='42347174';
const paid=(n,date='2026-11-19T10:00:00Z')=>({id:n,shopifyId:100+n,status:'PROCESSED',financialStatus:'paid',shopifyProcessedAt:date});
before(async()=>{mongo=await MongoMemoryServer.create({instance:{args:['--nounixsocket']}});await mongoose.connect(mongo.getUri());provider=await startLoopFixture();service=createSubscriberJourneyService({installationExists:async()=>true,now:()=>clock});const app=express();app.use('/loop',express.raw({type:'application/json'}),createJourneyWebhookRouter(service));server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;});
after(async()=>{if(server)await new Promise(r=>server.close(r));await provider?.close();await mongoose.disconnect();await mongo?.stop();});
beforeEach(async()=>{provider.reset();provider.journeyDiscounts=true;provider.subscription.totalLineItemDiscountedPrice=100;clock=new Date('2026-11-20T12:00:00Z');Object.assign(process.env,{NODE_ENV:'test',LOOP_ALLOW_LOCAL_TEST_API:'true',LOOP_ADMIN_API_URL:provider.url,LOOP_ADMIN_REQUEST_HEADERS_JSON:'{"X-Loop-Token":"fixture-only"}',LOOP_TEST_SHOP:identity.shop,LOOP_TEST_CUSTOMER_ID:'123',LOOP_TEST_SUBSCRIPTION_ID:id,LOOP_TEST_MUTATIONS_ENABLED:'true',LOOP_JOURNEY_ENABLED:'true',LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS:id,LOOP_JOURNEY_AUTOMATION_ENABLED:'true',LOOP_JOURNEY_MANUAL_DISCOUNTS_VERIFIED:'true',LOOP_JOURNEY_WEBHOOK_VERIFIED:'true',LOOP_JOURNEY_WEBHOOK_SECRETS:'fixture-signing-key'});await Promise.all([SubscriberJourney.deleteMany({}),JourneySkip.deleteMany({}),LoopActionAttempt.deleteMany({})]);});
const enroll=async()=>{await service.view(identity,{subscriptionId:id});return SubscriberJourney.findOne({subscriptionId:id});};
for(const [n,percent] of [[1,10],[4,20]])test(`existing ${n}-order subscriber receives additional ${percent}% exactly once`,async()=>{provider.history=Array.from({length:n},(_,i)=>paid(i+1));const row=await enroll();assert.equal(provider.writes.length,0);await assert.rejects(service.assertOrderReady(identity,id),e=>e.code==='JOURNEY_REWARD_PENDING');await Promise.all([service.reconcile(row),service.reconcile(row)]);assert.equal(provider.writes.length,1);assert.equal(provider.subscription.totalLineItemDiscountedPrice,100-percent);await service.assertOrderReady(identity,id);assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,true);await service.reconcile(row);assert.equal(provider.writes.length,1);});
test('journey counts subscription orders, excludes unpaid and rejects truncated history',async()=>{provider.history=[paid(1),{...paid(2),financialStatus:'pending'}];assert.equal((await service.view(identity,{subscriptionId:id})).journey.completedOrders,1);});
test('completed existing subscriber receives no retrospective reward',async()=>{provider.history=Array.from({length:8},(_,i)=>paid(i+1));const row=await enroll();await service.reconcile(row);await service.recordVerifiedSkip(identity,id,55);assert.equal((await service.view(identity,{subscriptionId:id})).journey.status,'COMPLETED');assert.equal(provider.writes.length,0);});
test('inactive and foreign subscriptions cannot enroll or expose progress',async()=>{provider.subscription.status='PAUSED';assert.equal((await service.view(identity,{subscriptionId:id})).journey.enabled,false);assert.equal(await SubscriberJourney.countDocuments(),0);provider.subscription.status='ACTIVE';provider.owned=false;await assert.rejects(service.view(identity,{subscriptionId:id}),e=>e.code==='SUBSCRIPTION_NOT_OWNED');});
test('missing installation and customer spoofing fail closed',async()=>{const denied=createSubscriberJourneyService({installationExists:async()=>false});await assert.rejects(denied.view(identity,{subscriptionId:id}),e=>e.code==='STORE_NOT_AUTHORIZED');await assert.rejects(service.view({...identity,customerId:'456'},{subscriptionId:id}),e=>e.code==='SUBSCRIPTION_NOT_OWNED');});
test('verified skip resets progress, withdraws only managed reward, and permits a fresh cycle',async()=>{provider.history=[paid(1)];const row=await enroll();provider.subscription.discounts=[{title:'EXISTING5',shopifyId:'keep',isActive:true}];await service.reconcile(row);clock=new Date('2026-11-21');await service.recordVerifiedSkip(identity,id,55);await service.recordVerifiedSkip(identity,id,55);assert.equal((await service.view(identity,{subscriptionId:id})).journey.completedOrders,0);await service.reconcile(row);assert.equal(provider.subscription.discounts.length,1);assert.equal(provider.subscription.discounts[0].title,'EXISTING5');provider.history.push(paid(2,'2026-11-22'));await service.reconcile(row);assert.equal(provider.writes.filter(w=>w.method==='POST').length,2);assert.equal((await service.view(identity,{subscriptionId:id})).journey.resetCount,1);});
test('consumed reward removed before normal orders, fifth reward ends permanently',async()=>{provider.history=[paid(1)];let row=await enroll();await service.reconcile(row);provider.subscription.discounts[0].isActive=false;provider.subscription.discounts[0].usageCount=1;provider.subscription.totalLineItemDiscountedPrice=100;provider.history.push(paid(2,'2026-11-21'));await service.reconcile(row);assert.equal(provider.subscription.discounts.length,0);provider.history.push(paid(3,'2026-11-22'),paid(4,'2026-11-23'));await service.reconcile(row);assert.equal(provider.subscription.discounts[0].value,20);provider.subscription.discounts[0].isActive=false;provider.subscription.discounts[0].usageCount=1;provider.subscription.totalLineItemDiscountedPrice=100;provider.history.push(paid(5,'2026-11-24'));await service.reconcile(row);row=await SubscriberJourney.findById(row._id);assert.ok(row.completedAt);clock=new Date('2026-11-25');await service.recordVerifiedSkip(identity,id,56);await service.reconcile(row);assert.equal((await service.view(identity,{subscriptionId:id})).journey.status,'COMPLETED');assert.equal(provider.writes.filter(w=>w.method==='POST').length,2);});
test('ambiguous provider response is verified by reads, never re-dispatched',async()=>{provider.history=[paid(1)];const row=await enroll();provider.ambiguousFailure=true;await assert.rejects(service.reconcile(row));assert.equal(provider.writes.length,1);assert.equal((await LoopActionAttempt.findOne()).status,'unknown');provider.ambiguousFailure=false;await service.reconcile(row);assert.equal((await LoopActionAttempt.findOne()).status,'applied');assert.equal(provider.writes.length,1);});
test('unconfirmed outcome retains shared lock and blocks Order now',async()=>{provider.history=[paid(1)];const row=await enroll();provider.noStateChange=true;await assert.rejects(service.reconcile(row));await assert.rejects(service.reconcile(row));assert.ok((await LoopActionAttempt.findOne()).lockKey);assert.equal(provider.writes.length,1);await assert.rejects(service.assertOrderReady(identity,id));});
for(const flag of ['LOOP_JOURNEY_AUTOMATION_ENABLED','LOOP_JOURNEY_MANUAL_DISCOUNTS_VERIFIED','LOOP_JOURNEY_WEBHOOK_VERIFIED','LOOP_TEST_MUTATIONS_ENABLED'])test(`kill switch ${flag} blocks writes`,async()=>{provider.history=[paid(1)];const row=await enroll();process.env[flag]='false';await service.reconcile(row);assert.equal(provider.writes.length,0);});
test('unrelated discount is never removed as program-owned',async()=>{provider.history=[];provider.subscription.discounts=[{title:'FTR_JOURNEY_10',shopifyId:'manual',isActive:true}];const row=await enroll();await service.reconcile(row);assert.equal(provider.subscription.discounts[0].title,'FTR_JOURNEY_10');assert.equal(provider.writes.length,0);});
test('signed skip webhook deduplicates and never trusts topic or date headers',async()=>{await enroll();const raw=JSON.stringify({metaData:{myshopifyDomain:identity.shop,entity:'order'},payload:{id:55,subscriptionId:id,status:'SKIPPED',updatedAt:new Date(Date.now()-1000).toISOString()}});const signature='v1='+createHmac('sha256','fixture-signing-key').update(raw).digest('hex');const headers={'Content-Type':'application/json','X-Loop-Webhook-Signature':signature,'X-Loop-Webhook-Topic':'not-trusted','X-Loop-Webhook-Created-At':'2099-01-01'};assert.equal((await fetch(base+'/loop',{method:'POST',headers,body:raw})).status,200);assert.equal((await fetch(base+'/loop',{method:'POST',headers,body:raw})).status,200);assert.equal(await JourneySkip.countDocuments(),1);assert.equal((await fetch(base+'/loop',{method:'POST',headers,body:raw+' '})).status,401);});
test('validly signed but timestamp-less skip quarantines progress',async()=>{await enroll();const raw=JSON.stringify({metaData:{myshopifyDomain:identity.shop,entity:'order'},payload:{id:56,subscriptionId:id,status:'SKIPPED'}});await fetch(base+'/loop',{method:'POST',headers:{'Content-Type':'application/json','X-Loop-Webhook-Signature':'v1='+createHmac('sha256','fixture-signing-key').update(raw).digest('hex')},body:raw});await assert.rejects(service.view(identity,{subscriptionId:id}),e=>e.code==='JOURNEY_SKIP_REVIEW_REQUIRED');});

test('new active subscription webhook enrolls server-side without a portal visit',async()=>{provider.history=[paid(1)];const raw=JSON.stringify({metaData:{myshopifyDomain:identity.shop,entity:'subscription'},payload:{id,status:'ACTIVE'}});const signature='v1='+createHmac('sha256','fixture-signing-key').update(raw).digest('hex');assert.equal((await fetch(base+'/loop',{method:'POST',headers:{'Content-Type':'application/json','X-Loop-Webhook-Signature':signature},body:raw})).status,200);assert.equal(await SubscriberJourney.countDocuments(),1);assert.equal(provider.writes.length,0);});
test('additional reward reduces the already discounted price, preserving original benefits',async()=>{provider.history=[paid(1)];provider.subscription.totalLineItemDiscountedPrice=95;provider.subscription.discounts=[{title:'BASE5',shopifyId:'base5',isActive:true}];const row=await enroll();await service.reconcile(row);assert.equal(provider.subscription.totalLineItemDiscountedPrice,85.5);assert.ok(provider.subscription.discounts.find(d=>d.title==='BASE5'));});

test('incomplete paginated history cannot enroll or award a milestone',async()=>{provider.history=[paid(1)];provider.historyTruncated=true;await assert.rejects(service.view(identity,{subscriptionId:id}),e=>e.code==='JOURNEY_HISTORY_INCOMPLETE');assert.equal(await SubscriberJourney.countDocuments(),0);assert.equal(provider.writes.length,0);});
for(const flag of ['journeyWrongLimit','journeyNoPriceChange'])test(`${flag}: apparent code presence cannot claim a verified reward`,async()=>{provider.history=[paid(1)];const row=await enroll();provider[flag]=true;await assert.rejects(service.reconcile(row));assert.equal((await LoopActionAttempt.findOne()).status,'unknown');assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,false);await assert.rejects(service.assertOrderReady(identity,id));assert.equal(provider.writes.length,1);});
test('authenticated skip does not permit charging with its old unclaimed reward',async()=>{provider.history=[paid(1)];const row=await enroll();await service.reconcile(row);clock=new Date('2026-11-21');await service.recordVerifiedSkip(identity,id,55);await assert.rejects(service.assertOrderReady(identity,id),e=>e.code==='JOURNEY_REWARD_PENDING');await service.reconcile(row);await service.assertOrderReady(identity,id);});
test('unsigned or cross-merchant webhook cannot alter progress',async()=>{await enroll();const raw=JSON.stringify({metaData:{myshopifyDomain:'other.myshopify.com',entity:'order'},payload:{id:88,subscriptionId:id,status:'SKIPPED',updatedAt:new Date().toISOString()}}),headers={'Content-Type':'application/json'};assert.equal((await fetch(base+'/loop',{method:'POST',headers,body:raw})).status,401);headers['X-Loop-Webhook-Signature']='v1='+createHmac('sha256','fixture-signing-key').update(raw).digest('hex');assert.equal((await fetch(base+'/loop',{method:'POST',headers,body:raw})).status,403);assert.equal(await JourneySkip.countDocuments(),0);});

test('an expired reward from the previous cycle is removed before a fresh earned reward',async()=>{provider.history=[paid(1)];const row=await enroll();await service.reconcile(row);provider.subscription.discounts[0].isActive=false;provider.subscription.discounts[0].usageCount=1;provider.subscription.totalLineItemDiscountedPrice=100;provider.history.push(paid(2,'2026-11-21'));clock=new Date('2026-11-22');await service.recordVerifiedSkip(identity,id,57);provider.history.push(paid(3,'2026-11-23'));await service.reconcile(row);assert.equal(provider.subscription.discounts.length,1);assert.equal(provider.subscription.discounts[0].value,10);assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,true);});

test('production journey uses merchant scope and the same verified shared-lock write path',async()=>{const original=globalThis.fetch;globalThis.fetch=(url,options)=>original(String(url).replace('https://api.loopsubscriptions.com/admin/2026-04',provider.url),options);Object.assign(process.env,{NODE_ENV:'production',LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS:'55555',LOOP_ADMIN_SHOP:identity.shop,LOOP_PRODUCTION_MUTATIONS_ENABLED:'true',LOOP_ADMIN_API_URL:'https://api.loopsubscriptions.com/admin/2026-04'});provider.subscription.id=55555;provider.subscription.customer.shopifyId=987;provider.history=[paid(1)];const who={shop:identity.shop,customerId:'987'};try{await service.view(who,{subscriptionId:'55555'});const row=await SubscriberJourney.findOne({subscriptionId:'55555'});await service.reconcile(row);assert.equal(provider.writes.length,1);await service.assertOrderReady(who,'55555');}finally{globalThis.fetch=original;process.env.NODE_ENV='test';}});

test('initial rollout excludes all subscriptions except the authorized test ID',async()=>{provider.subscription.id=55555;assert.equal((await service.view(identity,{subscriptionId:'55555'})).journey.enabled,false);assert.equal((await service.enroll(identity,'55555',{apply:true})).eligible,false);assert.equal(await SubscriberJourney.countDocuments(),0);assert.equal(provider.writes.length,0);});

for(const [count,percent] of [[1,10],[4,20]])test(`Admin MANUAL response verifies ${percent}% reward and preserves unrelated benefits`,async()=>{
 provider.journeyManualResponse=true;provider.history=Array.from({length:count},(_,i)=>paid(i+1));
 provider.subscription.discounts=[{shopifyId:'base-benefit',title:'Base benefit',type:'MANUAL',targetType:'LINE_ITEM',value:{percentage:5},orderLimit:null,usageCount:0,isActive:true}];
 provider.subscription.totalLineItemDiscountedPrice=95;const row=await enroll();await service.reconcile(row);
 assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,true);
 assert.equal(provider.subscription.totalLineItemDiscountedPrice,Math.round(95*(1-percent/100)*100)/100);
 assert.equal(provider.subscription.discounts[0].shopifyId,'base-benefit');
 await service.reconcile(row);assert.equal(provider.writes.length,1);
});

async function sendSnapshot(payload,entity,{unsigned=false,shop=identity.shop}={}){
 const raw=JSON.stringify({metaData:{myshopifyDomain:shop,entity},payload});
 return fetch(base+'/loop',{method:'POST',headers:{'Content-Type':'application/json','X-Loop-Webhook-Topic':'subscription/updated',...(!unsigned?{'X-Loop-Webhook-Signature':'v1='+createHmac('sha256','fixture-signing-key').update(raw).digest('hex')}: {})},body:raw});
}
const snapshot=()=>({id,status:'ACTIVE',lineItems:[],billingPolicy:{interval:'MONTH',intervalCount:3}});
for(const label of ['provider-specific-label',undefined])test(`signed subscription snapshot handles nonstandard entity ${String(label)} with API verification`,async()=>{
 process.env.LOOP_JOURNEY_AUTOMATION_ENABLED='false';provider.history=[paid(1),paid(2)];
 assert.equal((await sendSnapshot(snapshot(),label)).status,200);
 assert.equal((await sendSnapshot(snapshot(),label)).status,200);
 assert.equal(await SubscriberJourney.countDocuments(),1);assert.equal((await SubscriberJourney.findOne()).seedCount,2);assert.equal(provider.writes.length,0);assert.equal(await JourneySkip.countDocuments(),0);
});
test('snapshot fallback still rejects unsigned, foreign-store and unowned subscriptions',async()=>{
 assert.equal((await sendSnapshot(snapshot(),'other',{unsigned:true})).status,401);
 assert.equal((await sendSnapshot(snapshot(),'other',{shop:'foreign.myshopify.com'})).status,403);
 provider.owned=false;assert.equal((await sendSnapshot(snapshot(),'other')).status,503);
 assert.equal(await SubscriberJourney.countDocuments(),0);assert.equal(provider.writes.length,0);
});
test('topic headers and incomplete snapshots cannot infer a subscription or a skip',async()=>{
 for(const payload of [{id,status:'ACTIVE'},{...snapshot(),billingPolicy:[]},{...snapshot(),lineItems:null},{...snapshot(),subscriptionId:id},{...snapshot(),status:'SKIPPED'}])assert.equal((await sendSnapshot(payload,'other')).status,202);
 assert.equal(await SubscriberJourney.countDocuments(),0);assert.equal(await JourneySkip.countDocuments(),0);assert.equal(provider.writes.length,0);
});

const operatorOptions=()=>({operator:'farukh.test',expectedSubtotal:0.95,expectedCompletedOrders:4,expectedPercent:20});
async function setupOperatorTest(n=4){
 provider.subscription.totalLineItemDiscountedPrice=0.95;provider.journeyManualResponse=true;
 provider.subscription.discounts=[{title:'Free shipping',targetType:'SHIPPING_LINE',type:'MANUAL',isActive:true,value:{percentage:100},orderLimit:10,usageCount:4}];
 provider.history=Array.from({length:n},(_,i)=>paid(i+1));await enroll();
 process.env.LOOP_JOURNEY_AUTOMATION_ENABLED='false';process.env.LOOP_JOURNEY_OPERATOR_TEST_ENABLED='true';
 delete process.env.LOOP_JOURNEY_MANUAL_DISCOUNTS_VERIFIED;delete process.env.LOOP_JOURNEY_WEBHOOK_VERIFIED;
}
for(const [n,percent,after] of [[1,10,0.86],[4,20,0.76]])test(`operator prepares ${percent}% with automation off, dry run and replay`,async()=>{
 await setupOperatorTest(n);const options={...operatorOptions(),expectedCompletedOrders:n,expectedPercent:percent};
 const preview=await service.prepareTestReward(identity,id,options);assert.equal(preview.dryRun,true);assert.equal(preview.expectedSubtotalAfter,after);assert.equal(provider.writes.length,0);assert.equal(await LoopActionAttempt.countDocuments(),0);
 const result=await service.prepareTestReward(identity,id,{...options,apply:true,confirmOneOrder:true});assert.equal(result.verified,true);assert.equal(result.subtotal,after);assert.equal(provider.writes.length,1);assert.equal(provider.subscription.discounts[0].title,'Free shipping');
 const replay=await service.prepareTestReward(identity,id,{...options,apply:true,confirmOneOrder:true});assert.equal(replay.replayed,true);assert.equal(provider.writes.length,1);
 const attempt=await LoopActionAttempt.findOne({action:'journey-add'}).select('+context');assert.equal(attempt.context.operatorTest.operator,'farukh.test');assert.equal(attempt.status,'applied');assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,true);await service.assertOrderReady(identity,id);
 assert.equal((await service.processBatch()).disabled,true);assert.equal(process.env.LOOP_JOURNEY_AUTOMATION_ENABLED,'false');
});
for(const [flag,value] of [['LOOP_JOURNEY_OPERATOR_TEST_ENABLED','false'],['LOOP_JOURNEY_AUTOMATION_ENABLED','true'],['LOOP_JOURNEY_AUTOMATION_ENABLED',undefined],['LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS','all'],['LOOP_JOURNEY_ALLOWED_SUBSCRIPTION_IDS','42347174,123'],['LOOP_JOURNEY_PROGRAM','other']])test(`operator rejects gate ${flag}=${value}`,async()=>{
 await setupOperatorTest();if(value===undefined)delete process.env[flag];else process.env[flag]=value;
 try{await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),apply:true,confirmOneOrder:true}));assert.equal(provider.writes.length,0);}finally{if(flag==='LOOP_JOURNEY_PROGRAM')delete process.env[flag];}
});
test('operator rejects unconfirmed writes, other IDs, foreign ownership and wrong progress',async()=>{
 await setupOperatorTest();await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),apply:true}));await assert.rejects(service.prepareTestReward(identity,'123',operatorOptions()));
 provider.owned=false;await assert.rejects(service.prepareTestReward(identity,id,operatorOptions()));provider.owned=true;
 await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),expectedCompletedOrders:1,expectedPercent:10}));assert.equal(provider.writes.length,0);
});
for(const scenario of ['price','multiple_lines','quantity','extra_discount','zero_price','over_budget'])test(`operator rejects changed setup ${scenario}`,async()=>{
 await setupOperatorTest();let options=operatorOptions();
 if(scenario==='price')provider.subscription.totalLineItemDiscountedPrice=0.96;
 if(scenario==='multiple_lines')provider.subscription.lineItems.push({id:8,quantity:1});
 if(scenario==='quantity')provider.subscription.lineItems[0].quantity=2;
 if(scenario==='extra_discount')provider.subscription.discounts.push({title:'MANUAL',targetType:'LINE_ITEM',isActive:true});
 if(scenario==='zero_price')options.expectedSubtotal=0;
 if(scenario==='over_budget')options.expectedSubtotal=2.01;
 await assert.rejects(service.prepareTestReward(identity,id,{...options,apply:true,confirmOneOrder:true}));assert.equal(provider.writes.length,0);
});
test('operator resolves ambiguity by reads without repeating provider mutation',async()=>{
 await setupOperatorTest();provider.ambiguousFailure=true;const options={...operatorOptions(),apply:true,confirmOneOrder:true};
 await assert.rejects(service.prepareTestReward(identity,id,options));assert.equal(provider.writes.length,1);provider.ambiguousFailure=false;
 const result=await service.prepareTestReward(identity,id,options);assert.equal(result.verified,true);assert.equal(provider.writes.length,1);
});
test('concurrent operator requests cannot prepare reward twice',async()=>{
 await setupOperatorTest();const options={...operatorOptions(),apply:true,confirmOneOrder:true};
 const results=await Promise.allSettled([service.prepareTestReward(identity,id,options),service.prepareTestReward(identity,id,options)]);
 assert.ok(results.some(r=>r.status==='fulfilled'));assert.equal(provider.writes.length,1);assert.equal(await LoopActionAttempt.countDocuments(),1);
});
test('operator rejects invalid one-order readback and retains unknown lock',async()=>{
 await setupOperatorTest();provider.journeyWrongLimit=true;const options={...operatorOptions(),apply:true,confirmOneOrder:true};
 await assert.rejects(service.prepareTestReward(identity,id,options));await assert.rejects(service.prepareTestReward(identity,id,options));assert.equal(provider.writes.length,1);assert.equal((await LoopActionAttempt.findOne()).status,'unknown');
});

test('operator accepts live Admin lines array for dry run, apply and replay',async()=>{
 await setupOperatorTest();provider.subscription.lines=[{id:101645853,variantShopifyId:58084601561460,quantity:1}];delete provider.subscription.lineItems;
 const options={...operatorOptions(),apply:true,confirmOneOrder:true};
 assert.equal((await service.prepareTestReward(identity,id,operatorOptions())).expectedSubtotalAfter,0.76);
 assert.equal(provider.writes.length,0);assert.equal((await service.prepareTestReward(identity,id,options)).verified,true);
 assert.equal((await service.prepareTestReward(identity,id,options)).replayed,true);assert.equal(provider.writes.length,1);
});
for(const scenario of ['quantity','multiple','malformed','conflicting_aliases','missing'])test(`Admin lines validation rejects ${scenario}`,async()=>{
 await setupOperatorTest();provider.subscription.lines=[{id:7,quantity:1}];
 if(scenario!=='conflicting_aliases')delete provider.subscription.lineItems;
 if(scenario==='quantity')provider.subscription.lines[0].quantity=2;
 if(scenario==='multiple')provider.subscription.lines.push({id:8,quantity:1});
 if(scenario==='malformed'){provider.subscription.lines={};provider.subscription.lineItems=[{id:7,quantity:1}];}
 if(scenario==='conflicting_aliases')provider.subscription.lines=[{id:8,quantity:1}];
 if(scenario==='missing')delete provider.subscription.lines;
 await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),apply:true,confirmOneOrder:true}),e=>e.code==='JOURNEY_TEST_PRODUCTS_CHANGED');assert.equal(provider.writes.length,0);
});

async function rejectOperatorReward(){
 await setupOperatorTest();provider.businessFailure=true;provider.businessFailureCode='DISCOUNT_VALIDATION_FAILED';
 await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),apply:true,confirmOneOrder:true}),e=>e.code==='LOOP_REJECTED'&&e.providerDiagnostics.code==='DISCOUNT_VALIDATION_FAILED');
 provider.businessFailure=false;return LoopActionAttempt.findOne({action:'journey-add'}).select('+payload +context');
}
test('definite provider rejection is reported accurately with safe diagnostics and no discount',async()=>{
 const rejected=await rejectOperatorReward();assert.equal(rejected.status,'rejected');assert.equal(rejected.errorCode,'LOOP_REJECTED');assert.equal(rejected.lockKey,undefined);assert.equal(rejected.providerHttpStatus,200);
 assert.equal(rejected.context.providerFailure.code,'DISCOUNT_VALIDATION_FAILED');assert.doesNotMatch(JSON.stringify(rejected.context),/PRIVATE|customer@example/);assert.equal(provider.subscription.totalLineItemDiscountedPrice,0.95);
});
test('explicit retry of confirmed rejection retains original row, creates one linked receipt and unlocks reward',async()=>{
 const rejected=await rejectOperatorReward(),originalHash=rejected.requestHash;
 const options={...operatorOptions(),retryRejectedRequestKey:rejected.requestKey};
 assert.equal((await service.prepareTestReward(identity,id,options)).dryRun,true);assert.equal(provider.writes.length,1);
 const result=await service.prepareTestReward(identity,id,{...options,apply:true,confirmOneOrder:true});assert.equal(result.verified,true);assert.equal(provider.writes.length,2);
 const original=await LoopActionAttempt.findById(rejected._id);assert.equal(original.status,'rejected');assert.equal(original.requestHash,originalHash);
 const retry=await LoopActionAttempt.findOne({'context.journeyRootRequestKey':rejected.requestKey}).select('+context');assert.equal(retry.status,'applied');assert.equal(retry.context.retryOfRequestKey,rejected.requestKey);
 assert.equal((await service.view(identity,{subscriptionId:id})).journey.nextReward.applied,true);await service.assertOrderReady(identity,id);
 assert.equal((await service.prepareTestReward(identity,id,{...options,apply:true,confirmOneOrder:true})).replayed,true);assert.equal(provider.writes.length,2);assert.equal(await LoopActionAttempt.countDocuments(),2);
});
for(const status of ['unknown','in_flight','reserved','applied'])test(`operator retry refuses ${status} parent`,async()=>{
 const rejected=await rejectOperatorReward();await LoopActionAttempt.updateOne({_id:rejected._id},{$set:{status}});
 await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),retryRejectedRequestKey:rejected.requestKey,apply:true,confirmOneOrder:true}),e=>e.code==='JOURNEY_TEST_RETRY_DENIED');assert.equal(provider.writes.length,1);
});
test('wrong rejection key and active extra discounts cannot authorize retry',async()=>{
 const rejected=await rejectOperatorReward();await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),retryRejectedRequestKey:'journey_'+'f'.repeat(64),apply:true,confirmOneOrder:true}));
 provider.subscription.discounts.push({title:'unrelated20',targetType:'LINE_ITEM',isActive:true});await assert.rejects(service.prepareTestReward(identity,id,{...operatorOptions(),retryRejectedRequestKey:rejected.requestKey,apply:true,confirmOneOrder:true}));assert.equal(provider.writes.length,1);
});
test('rejected retry stays blocked and never creates an unbounded retry chain',async()=>{
 const rejected=await rejectOperatorReward();provider.businessFailure=true;
 const options={...operatorOptions(),retryRejectedRequestKey:rejected.requestKey,apply:true,confirmOneOrder:true};
 await assert.rejects(service.prepareTestReward(identity,id,options),e=>e.code==='LOOP_REJECTED');await assert.rejects(service.prepareTestReward(identity,id,options),e=>e.code==='JOURNEY_TEST_EXISTING_ATTEMPT_REVIEW_REQUIRED');assert.equal(provider.writes.length,2);
});
test('ambiguous retry is resolved only by reads with original rejection preserved',async()=>{
 const rejected=await rejectOperatorReward();provider.ambiguousFailure=true;
 const options={...operatorOptions(),retryRejectedRequestKey:rejected.requestKey,apply:true,confirmOneOrder:true};await assert.rejects(service.prepareTestReward(identity,id,options),e=>e.code==='JOURNEY_OUTCOME_UNKNOWN');provider.ambiguousFailure=false;
 assert.equal((await service.prepareTestReward(identity,id,options)).verified,true);assert.equal(provider.writes.length,2);assert.equal((await LoopActionAttempt.findById(rejected._id)).status,'rejected');
});
