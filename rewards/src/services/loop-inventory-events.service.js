import mongoose from 'mongoose';
import {loopAdminRequest} from './loop-subscriptions.service.js';

const gateSchema=new mongoose.Schema({shop:{type:String,unique:true,required:true},nextAllowedAt:Date});
const ReadGate=mongoose.models.LoopInventoryReadGate||mongoose.model('LoopInventoryReadGate',gateSchema);
const validId=x=>/^[1-9]\d*$/.test(String(x||''))&&Number.isSafeInteger(Number(x));
const instant=x=>typeof x==='string'&&x.trim()?Date.parse(x):NaN;
export function summarizeInventoryEvents(rows,{subscriptionId,scheduledOrder,before}={}){
 if(!Array.isArray(rows))throw Object.assign(new Error(),{code:'INVALID_INVENTORY_EVENT_RESPONSE'});
 const variants=new Set((before?.lines||before?.lineItems||[]).map(l=>String(l.variantShopifyId)).filter(validId));
 const targetDate=scheduledOrder?.billingDate?instant(scheduledOrder.billingDate):Number(before?.nextBillingDateEpoch)*1000;
 const matched=[];
 for(const event of rows){
  if(String(event?.subscription?.id)!==String(subscriptionId))continue;
  if(!validId(event.order?.id)||!Number.isFinite(targetDate)||instant(event.order.billingDate)!==targetDate)continue;
  if(scheduledOrder?.id&&String(event.order.id)!==String(scheduledOrder.id))continue;
  if(!['DELAYED','SKIPPED','PARTIAL_BILLED','PARTIALLY_BILLED'].includes(event.inventoryAction))continue;
  if(!Array.isArray(event.lineItemList))continue;
  const affected=event.lineItemList.filter(l=>l.isOutOfStock===1&&variants.has(String(l.variantShopifyId))).map(l=>String(l.variantShopifyId));
  const partial=['PARTIAL_BILLED','PARTIALLY_BILLED'].includes(event.inventoryAction);
  if(!partial&&!affected.length)continue;
  matched.push({orderId:String(event.order.id),billingDate:new Date(targetDate).toISOString(),inventoryAction:event.inventoryAction,affectedVariantIds:[...new Set(affected)].sort(),partial,correlation:scheduledOrder?.id?'order_and_date':'date_only'});
 }
 // Not a unique event identity. Repeated attempts can share these fields.
 return matched.length?{reviewRequired:true,partial:matched.some(e=>e.partial),events:matched}:null;
}
export async function reserveInventoryRead(shop,now=new Date()){
 await ReadGate.init();
 try{await ReadGate.create({shop,nextAllowedAt:new Date(0)});}catch(e){if(e.code!==11000)throw e;}
 return !!await ReadGate.findOneAndUpdate({shop,nextAllowedAt:{$lte:now}},{$set:{nextAllowedAt:new Date(now.getTime()+300)}},{new:true});
}
export async function readInventoryEvidence({shop,subscriptionId,startedAt,completedAt,scheduledOrder,before},{provider=loopAdminRequest,reserve=reserveInventoryRead,sleep=ms=>new Promise(r=>setTimeout(r,ms))}={}){
 const start=new Date(startedAt).getTime(),end=new Date(completedAt||startedAt).getTime();
 if(!validId(subscriptionId)||!Number.isFinite(start)||!Number.isFinite(end)||end<start)throw Object.assign(new Error(),{code:'INVALID_INVENTORY_WINDOW'});
 const rows=[],cursors=new Set();let cursor='';
 for(let page=0;page<5;page++){
  if(!await reserve(shop))throw Object.assign(new Error(),{code:'INVENTORY_READ_BUSY'});
  const query=new URLSearchParams({pageSize:'100',createdAtStartEpoch:String(Math.floor(start/1000)-120),createdAtEndEpoch:String(Math.floor(end/1000)+300)});
  if(cursor)query.set('afterCursor',cursor);
  const result=await provider('inventoryAction?'+query);
  if(result?.success!==true||!Array.isArray(result.data)||typeof result.pageInfo?.hasNextPage!=='boolean')throw Object.assign(new Error(),{code:'INVALID_INVENTORY_EVENT_RESPONSE'});
  rows.push(...result.data);
  if(!result.pageInfo.hasNextPage)return summarizeInventoryEvents(rows,{subscriptionId,scheduledOrder,before});
  const next=result.pageInfo.nextCursor;
  if(typeof next!=='string'||!next||cursors.has(next))throw Object.assign(new Error(),{code:'INVENTORY_EVENTS_INCOMPLETE'});
  cursors.add(next);cursor=next;await sleep(300);
 }
 throw Object.assign(new Error(),{code:'INVENTORY_EVENTS_INCOMPLETE'});
}

// An acknowledged/paid order can still be partial. With inventory diagnostics enabled,
// verify the actual billed variant quantities before declaring immediate-order success.
export function completeOrderContents(before,history,plan){
 if(!Array.isArray(history)||!Array.isArray(plan?.historyIds))return false;
 const old=new Set(plan.historyIds.map(String));
 const candidates=history.filter(o=>!old.has(String(o.id))&&o.status==='PROCESSED'&&String(o.financialStatus).toLowerCase()==='paid');
 if(candidates.length!==1)return false;
 const quantities=lines=>{
  if(!Array.isArray(lines)||!lines.length)return null;const map=new Map();
  for(const l of lines){if(l.isOneTimeRemoved===true)continue;if(!validId(l.variantShopifyId)||!Number.isSafeInteger(l.quantity)||l.quantity<1)return null;const key=String(l.variantShopifyId);map.set(key,(map.get(key)||0)+l.quantity);}
  return map.size?map:null;
 };
 const expected=quantities(before?.lineItems||before?.lines),actual=quantities(candidates[0].lines||candidates[0].lineItems);
 return !!expected&&!!actual&&expected.size===actual.size&&[...expected].every(([key,quantity])=>actual.get(key)===quantity);
}
