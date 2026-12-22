import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {MongoMemoryServer} from 'mongodb-memory-server';
import {createLoopActionService} from '../src/services/loop-action-executor.service.js';
import {LoopActionAttempt} from '../src/models/LoopActionAttempt.js';
import {reserveLoopAction,actionRequestHash} from '../src/services/loop-action-ledger.service.js';
import {reserveInventoryRead} from '../src/services/loop-inventory-events.service.js';
import {startLoopFixture} from './support/loop-fixture.js';
let mongo,provider,service;
const identity={shop:'test.myshopify.com',customerId:'123'},key='inventory-request-123456789';
const body=()=>({subscriptionId:'42347174',requestKey:key,action:'order-now',payload:{preponeFutureOrder:true},confirm:true});
before(async()=>{mongo=await MongoMemoryServer.create({instance:{args:['--nounixsocket']}});await mongoose.connect(mongo.getUri());provider=await startLoopFixture();Object.assign(process.env,{NODE_ENV:'test',LOOP_ALLOW_LOCAL_TEST_API:'true',LOOP_ADMIN_API_URL:provider.url,LOOP_ADMIN_REQUEST_HEADERS_JSON:'{"X-Loop-Token":"fixture-only"}',LOOP_TEST_SHOP:identity.shop,LOOP_TEST_CUSTOMER_ID:'123',LOOP_TEST_SUBSCRIPTION_ID:'42347174',SHOPIFY_API_SECRET:'fixture-secret',LOOP_TEST_MUTATIONS_ENABLED:'true'});service=createLoopActionService({installationExists:async()=>true,verificationDelayMs:1});});
after(async()=>{await mongoose.disconnect();await provider?.close();await mongo?.stop();});
beforeEach(async()=>{provider.reset();await LoopActionAttempt.deleteMany({});await mongoose.models.LoopInventoryReadGate.deleteMany({});delete process.env.LOOP_INVENTORY_EVENTS_ENABLED;delete process.env.LOOP_OPERATOR_RECOVERY_ENABLED;});
async function unknown(){const b=body(),before=structuredClone(provider.subscription);before.lines=[{variantShopifyId:202}];return LoopActionAttempt.create({...identity,...b,requestHash:actionRequestHash({...identity,...b}),status:'unknown',lockKey:`${identity.shop}:42347174`,completedAt:new Date(Date.now()-180000),startedAt:new Date(Date.now()-185000),context:{before,plan:{historyIds:[],scheduledOrder:{id:'1',billingDate:provider.schedule[0].billingDate}}}});}
const event=action=>({subscription:{id:42347174},order:{id:1,billingDate:provider.schedule[0].billingDate},inventoryAction:action,lineItemList:[{variantShopifyId:202,isOutOfStock:1}]});
const recovery=()=>({...body(),operator:'test-operator',evidenceUrl:'https://freetherootsworkspace.slack.com/archives/support/p123456',confirmWorkerStopped:true,confirmLoopNoOrder:true,confirmNoBillingAttempt:true,confirmNoQueuedOrder:true});
test('order-now stores target schedule and an acknowledgement without provider text',async()=>{const b=body(),p=await service.preview(identity,b);assert.equal((await service.execute(identity,{...b,previewToken:p.previewToken})).verified,true);const row=await LoopActionAttempt.findOne({requestKey:key}).select('+context +providerAcknowledgement');assert.equal(row.context.plan.scheduledOrder.id,'1');assert.equal(row.providerAcknowledgement.httpStatus,200);assert.equal(row.providerAcknowledgement.success,true);assert.deepEqual(Object.keys(row.providerAcknowledgement).sort(),['httpStatus','receivedAt','success']);});
test('inventory evidence gives actionable pending status and preserves the lock through replay',async()=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';await unknown();provider.inventoryEvents=[event('SKIPPED')];const a=await service.status(identity,body());assert.equal(a.code,'ORDER_INVENTORY_REVIEW_REQUIRED');assert.equal(a.retrySafe,false);assert.equal(a.applied,false);assert.equal(provider.inventoryReads.length,1);assert.equal((await service.status(identity,body())).code,a.code);assert.equal(provider.inventoryReads.length,1);assert.equal((await service.execute(identity,body())).code,a.code);assert.ok((await LoopActionAttempt.findOne({requestKey:key})).lockKey);assert.equal(provider.writes.length,0);});
test('partial inventory cannot claim full success from a new paid order',async()=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';await unknown();provider.inventoryEvents=[event('PARTIALLY_BILLED')];provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid'}];const result=await service.status(identity,body());assert.equal(result.code,'ORDER_PARTIAL_BILLING_REVIEW_REQUIRED');assert.equal(result.verified,false);assert.ok((await LoopActionAttempt.findOne({requestKey:key})).lockKey);});
test('unavailable inventory API cannot turn a new paid order into verified success when checks are enabled',async()=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';await unknown();provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid'}];const broken=createLoopActionService({installationExists:async()=>true,inventoryReader:async()=>{throw new Error('secret-message');}});assert.equal((await broken.status(identity,body())).verified,false);const row=await LoopActionAttempt.findOne({requestKey:key}).select('+context');assert.equal(row.context.inventoryReadCode,'INVENTORY_READ_UNAVAILABLE');assert.ok(!JSON.stringify(row.context).includes('secret-message'));});
test('complete history is required for status and recovery',async()=>{await unknown();provider.historyTruncated=true;await assert.rejects(service.status(identity,body()),e=>e.code==='ORDER_HISTORY_INCOMPLETE');process.env.LOOP_OPERATOR_RECOVERY_ENABLED='true';await assert.rejects(service.recoverInventoryOrder(identity,recovery()),e=>e.code==='ORDER_HISTORY_INCOMPLETE');});
test('merchant throttle admits one concurrent read across workers',async()=>{const now=new Date();const results=await Promise.all(Array.from({length:8},()=>reserveInventoryRead('gate.myshopify.com',now)));assert.equal(results.filter(Boolean).length,1);assert.equal(await reserveInventoryRead('gate.myshopify.com',new Date(now.getTime()+299)),false);assert.equal(await reserveInventoryRead('gate.myshopify.com',new Date(now.getTime()+300)),true);});
test('recovery defaults off and each external confirmation is mandatory',async()=>{await unknown();await assert.rejects(service.recoverInventoryOrder(identity,recovery()),e=>e.code==='OPERATOR_RECOVERY_DISABLED');process.env.LOOP_OPERATOR_RECOVERY_ENABLED='true';for(const flag of ['confirmWorkerStopped','confirmLoopNoOrder','confirmNoBillingAttempt','confirmNoQueuedOrder'])await assert.rejects(service.recoverInventoryOrder(identity,{...recovery(),[flag]:false}),e=>e.code==='PROVIDER_CONFIRMATION_REQUIRED');});
for(const kind of ['new-order','schedule-pending','billing-date','billing-count','partial-event','active-worker','recent','foreign-customer','bad-evidence','wrong-action'])test(`recovery refuses ${kind}`,async()=>{const row=await unknown();process.env.LOOP_OPERATOR_RECOVERY_ENABLED='true';let b=recovery();if(kind==='new-order')provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid'}];if(kind==='schedule-pending')provider.schedule[0].status='PROCESSING';if(kind==='billing-date')provider.subscription.nextBillingDateEpoch+=86400;if(kind==='billing-count')provider.subscription.billingAttemptSuccessCount=1;if(kind==='partial-event')await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.inventoryEvidence':{partial:true}}});if(kind==='active-worker')await LoopActionAttempt.updateOne({_id:row._id},{$set:{status:'in_flight'}});if(kind==='recent')await LoopActionAttempt.updateOne({_id:row._id},{$set:{completedAt:new Date()}});if(kind==='foreign-customer')provider.owned=false;if(kind==='bad-evidence')b.evidenceUrl='https://freetherootsworkspace.slack.com/archives/support?token=secret';if(kind==='wrong-action')await LoopActionAttempt.updateOne({_id:row._id},{$set:{action:'discount'}});await assert.rejects(service.recoverInventoryOrder(identity,b));assert.ok((await LoopActionAttempt.findById(row._id)).lockKey);assert.equal(provider.writes.length,0);});
test('confirmed recovery is atomic, durable, audited, replayable and never marks applied',async()=>{const row=await unknown();process.env.LOOP_OPERATOR_RECOVERY_ENABLED='true';const b=recovery();const results=await Promise.allSettled([service.recoverInventoryOrder(identity,b),service.recoverInventoryOrder(identity,b)]);assert.ok(results.some(r=>r.status==='fulfilled'));const result=await service.recoverInventoryOrder(identity,b);assert.equal(result.code,'ORDER_NOT_PLACED_INVENTORY_CONFIRMED');assert.equal(result.verified,false);assert.equal(result.retrySafe,true);const saved=await LoopActionAttempt.findById(row._id).select('+operatorResolution');assert.equal(saved.lockKey,undefined);assert.equal(saved.verifiedAt,null);assert.equal(saved.operatorResolution.confirmedNoBillingAttempt,true);assert.equal(saved.operatorResolution.previousStatus,'unknown');assert.equal((await service.execute(identity,body())).code,result.code);assert.equal(provider.writes.length,0);assert.equal(await LoopActionAttempt.countDocuments(),1);const next=await reserveLoopAction({...identity,...body(),requestKey:'next-request-123456789'});assert.equal(next.accepted,true);});

test('switching off event scans does not discard known partial billing evidence',async()=>{const row=await unknown();await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.inventoryEvidence':{reviewRequired:true,partial:true}}});provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid'}];assert.equal((await service.status(identity,body())).code,'ORDER_PARTIAL_BILLING_REVIEW_REQUIRED');assert.ok((await LoopActionAttempt.findById(row._id)).lockKey);});

test('paid history without inventory events still needs every billed line, then verifies without another write',async()=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';const row=await unknown();await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.before.lineItems':[{variantShopifyId:202,quantity:1}]}});provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid',lines:[{variantShopifyId:202,quantity:0}]}];assert.equal((await service.status(identity,body())).applied,false);provider.history[0].lines[0].quantity=1;assert.equal((await service.status(identity,body())).applied,true);assert.equal(provider.writes.length,0);});

test('a missing later inventory event never erases recorded partial billing',async()=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';const row=await unknown();await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.inventoryEvidence':{reviewRequired:true,partial:true},'context.inventoryCheckedAt':new Date(0)}});provider.inventoryEvents=[];provider.history=[{id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid'}];assert.equal((await service.status(identity,body())).code,'ORDER_PARTIAL_BILLING_REVIEW_REQUIRED');assert.equal(provider.inventoryReads.length,0);assert.ok((await LoopActionAttempt.findById(row._id)).lockKey);});

const legacyKey='1f1bdd59-5d83-4ab5-8360-5022c7a13817';
const approvedLines=[{id:101645853,variantShopifyId:39387852046397,quantity:1},{id:108005146,variantShopifyId:14921940697133,quantity:1}];
async function delayedUnknown(){
 const row=await unknown();
 await LoopActionAttempt.updateOne({_id:row._id},{$set:{requestKey:legacyKey,requestHash:actionRequestHash({...identity,...body(),requestKey:legacyKey}),'context.before.nextBillingDateEpoch':1796361012}});
 provider.subscription.nextBillingDateEpoch=1798089012;
 provider.subscription.lineItems=structuredClone(approvedLines);
 provider.schedule=[{id:460284930,status:'UNPROCESSED',billingDate:'2026-12-24T05:10:12.000Z'}];
 process.env.LOOP_OPERATOR_RECOVERY_ENABLED='true';process.env.LOOP_JOURNEY_AUTOMATION_ENABLED='false';
 return row;
}
const delayedRecovery=()=>({...recovery(),requestKey:legacyKey,confirmInventoryDelays:true,expectedNextBillingDateEpoch:1798089012,expectedScheduledOrderId:'460284930',expectedLineItems:structuredClone(approvedLines)});
for(const kind of ['confirmation','wrong-request','original-date','automation-on','automation-unset','date-mismatch','order-mismatch','scheduled-date','products-changed','products-missing','new-order','billing-count','partial','processing','history-truncated','no-queue-confirmation'])test(`legacy delayed recovery refuses ${kind}`,async()=>{
 const row=await delayedUnknown(),b=delayedRecovery();
 if(kind==='confirmation')b.confirmInventoryDelays=false;
 if(kind==='wrong-request'){b.requestKey=key;await LoopActionAttempt.updateOne({_id:row._id},{$set:{requestKey:key}});}
 if(kind==='original-date')await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.before.nextBillingDateEpoch':1796361013}});
 if(kind==='automation-on')process.env.LOOP_JOURNEY_AUTOMATION_ENABLED='true';
 if(kind==='automation-unset')delete process.env.LOOP_JOURNEY_AUTOMATION_ENABLED;
 if(kind==='date-mismatch')provider.subscription.nextBillingDateEpoch++;
 if(kind==='order-mismatch')b.expectedScheduledOrderId='460284931';
 if(kind==='scheduled-date')provider.schedule[0].billingDate='2026-12-25T05:10:12.000Z';
 if(kind==='products-changed')provider.subscription.lineItems[1].variantShopifyId++;
 if(kind==='products-missing')delete b.expectedLineItems;
 if(kind==='new-order')provider.history=[{id:99,status:'PROCESSED',financialStatus:'paid',shopifyId:100}];
 if(kind==='billing-count')provider.subscription.billingAttemptSuccessCount=1;
 if(kind==='partial')await LoopActionAttempt.updateOne({_id:row._id},{$set:{'context.inventoryEvidence':{partial:true}}});
 if(kind==='processing')provider.schedule[0].status='PROCESSING';
 if(kind==='history-truncated')provider.historyTruncated=true;
 if(kind==='no-queue-confirmation')b.confirmNoQueuedOrder=false;
 await assert.rejects(service.recoverInventoryOrder(identity,b));
 assert.ok((await LoopActionAttempt.findById(row._id)).lockKey);assert.equal(provider.writes.length,0);
 delete process.env.LOOP_JOURNEY_AUTOMATION_ENABLED;
});
test('legacy delay recovery retains the original snapshot, audits the reviewed schedule and never changes Loop',async()=>{
 const row=await delayedUnknown(),b=delayedRecovery();
 const original=await LoopActionAttempt.findById(row._id).select('+context'),before=structuredClone(original.context);
 const results=await Promise.allSettled([service.recoverInventoryOrder(identity,b),service.recoverInventoryOrder(identity,b)]);
 assert.ok(results.some(r=>r.status==='fulfilled'));
 const saved=await LoopActionAttempt.findById(row._id).select('+context +operatorResolution');
 assert.equal(saved.status,'rejected');assert.equal(saved.lockKey,undefined);assert.equal(saved.verifiedAt,null);
 assert.deepEqual(saved.context,before);
 assert.equal(saved.operatorResolution.scheduleReview.previousNextBillingDateEpoch,1796361012);
 assert.equal(saved.operatorResolution.scheduleReview.currentNextBillingDateEpoch,1798089012);
 assert.equal(saved.operatorResolution.scheduleReview.scheduledOrderId,'460284930');
 assert.deepEqual(saved.operatorResolution.scheduleReview.lineItems,approvedLines.map(l=>({...l,id:String(l.id),variantShopifyId:String(l.variantShopifyId)})));
 const replay=await service.execute(identity,{...body(),requestKey:legacyKey});
 assert.equal(replay.code,'ORDER_NOT_PLACED_INVENTORY_CONFIRMED');assert.equal(replay.applied,false);assert.equal(replay.retrySafe,true);
 assert.equal((await service.recoverInventoryOrder(identity,b)).code,replay.code);
 assert.equal(provider.subscription.nextBillingDateEpoch,1798089012);assert.deepEqual(provider.subscription.lineItems,approvedLines);
 assert.equal(provider.writes.length,0);assert.equal(await LoopActionAttempt.countDocuments(),1);
 delete process.env.LOOP_JOURNEY_AUTOMATION_ENABLED;
});
