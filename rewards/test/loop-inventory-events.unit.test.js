import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeInventoryEvents,readInventoryEvidence,completeOrderContents} from '../src/services/loop-inventory-events.service.js';
const billingDate='2026-11-20T11:30:00.000Z';
const context={shop:'test.myshopify.com',subscriptionId:'42347174',scheduledOrder:{id:'460284930',billingDate},before:{nextBillingDateEpoch:Date.parse(billingDate)/1000,lines:[{variantShopifyId:56487377174900}]},startedAt:new Date('2026-11-20T11:29:59Z'),completedAt:new Date('2026-11-20T11:30:05Z')};
const event=()=>({subscription:{id:42347174},order:{id:460284930,billingDate},inventoryAction:'SKIPPED',lineItemList:[{variantShopifyId:56487377174900,isOutOfStock:1,name:'private-raw-value'}]});
test('documented event yields scoped inventory evidence, never an automatic rejection',()=>{
 const result=summarizeInventoryEvents([event()],context);assert.equal(result.reviewRequired,true);assert.equal(result.partial,false);assert.deepEqual(result.events[0].affectedVariantIds,['56487377174900']);assert.equal(result.events[0].correlation,'order_and_date');assert.ok(!JSON.stringify(result).includes('private-raw-value'));
});
for(const field of ['foreign-subscription','foreign-order','different-date','unknown-variant','boolean-flag','available','unknown-action','missing-date'])test(`inventory evidence excludes ${field}`,()=>{
 const e=event();if(field==='foreign-subscription')e.subscription.id=999;if(field==='foreign-order')e.order.id=999;if(field==='different-date')e.order.billingDate='2026-11-21T11:30:00Z';if(field==='unknown-variant')e.lineItemList[0].variantShopifyId=999;if(field==='boolean-flag')e.lineItemList[0].isOutOfStock=true;if(field==='available')e.lineItemList[0].isOutOfStock=0;if(field==='unknown-action')e.inventoryAction='UNKNOWN';if(field==='missing-date')delete e.order.billingDate;assert.equal(summarizeInventoryEvents([e],context),null);
});
for(const inventoryAction of ['PARTIAL_BILLED','PARTIALLY_BILLED'])test(`${inventoryAction} is a partial-charge review even without an unavailable line`,()=>{const e=event();e.inventoryAction=inventoryAction;e.lineItemList=[];assert.equal(summarizeInventoryEvents([e],context).partial,true);});
test('old requests without a saved schedule have weaker date-only evidence',()=>{const result=summarizeInventoryEvents([event()],{...context,scheduledOrder:undefined});assert.equal(result.events[0].correlation,'date_only');});
test('cursor pagination uses the documented envelope, filters and complete pages',async()=>{
 const calls=[];const result=await readInventoryEvidence(context,{reserve:async()=>true,sleep:async()=>{},provider:async path=>{calls.push(path);return calls.length===1?{success:true,data:[],pageInfo:{hasNextPage:true,nextCursor:'next&cursor'}}:{success:true,data:[event()],pageInfo:{hasNextPage:false}};}});assert.equal(result.reviewRequired,true);assert.equal(calls.length,2);const params=new URL('http://fixture/'+calls[1]).searchParams;assert.equal(params.get('afterCursor'),'next&cursor');assert.equal(params.get('createdAtStartEpoch'),String(Math.floor(context.startedAt/1000)-120));assert.ok(!calls.some(p=>p.includes('inventoryAction=')));
});
for(const mode of ['missing-page-info','cursor-loop','too-many-pages','business-failure'])test(`incomplete event scan stays inconclusive: ${mode}`,async()=>{
 let n=0;await assert.rejects(readInventoryEvidence(context,{reserve:async()=>true,sleep:async()=>{},provider:async()=>({success:mode!=='business-failure',data:[event()],...(mode==='missing-page-info'?{}:{pageInfo:{hasNextPage:true,nextCursor:mode==='cursor-loop'?'same':String(++n)}})})}),e=>['INVALID_INVENTORY_EVENT_RESPONSE','INVENTORY_EVENTS_INCOMPLETE'].includes(e.code));
});
test('merchant read throttle prevents API dispatch',async()=>{let calls=0;await assert.rejects(readInventoryEvidence(context,{reserve:async()=>false,provider:async()=>calls++}),e=>e.code==='INVENTORY_READ_BUSY');assert.equal(calls,0);});

for(const scenario of ['complete','missing-product','wrong-quantity','missing-lines','unknown-shape'])test(`paid order contents: ${scenario}`,()=>{
 const before={lines:[{variantShopifyId:1,quantity:1},{variantShopifyId:2,quantity:2}]};let lines=structuredClone(before.lines);
 if(scenario==='missing-product')lines.pop();if(scenario==='wrong-quantity')lines[1].quantity=1;if(scenario==='missing-lines')lines=undefined;if(scenario==='unknown-shape')lines[0]={id:1,quantity:1};
 assert.equal(completeOrderContents(before,[{id:99,status:'PROCESSED',financialStatus:'paid',lines}],{historyIds:[]}),scenario==='complete');
});
