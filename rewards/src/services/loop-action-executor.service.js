import {readInventoryEvidence,completeOrderContents} from './loop-inventory-events.service.js';
import {subscriberJourneyService} from './subscriber-journey.service.js';
import {subscriptionActionScope as scope} from './loop-action-access.service.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ShopifyOfflineToken } from '../models/ShopifyOfflineToken.js';
import { LoopActionAttempt } from '../models/LoopActionAttempt.js';
import { getCustomerLoopSubscriptions, loopAdminRequest, loopMutationsEnabled } from './loop-subscriptions.service.js';
import { actionRequestHash, reserveLoopAction, claimLoopAction, finishLoopAction } from './loop-action-ledger.service.js';
import { actionError, canonical, normalizeAction, prepareAction, stateHash, verifyAction, frequencyMatches, nextScheduledOrder, addressFixturePlaceholderFields } from './loop-action-contract.service.js';

const keyPattern=/^[a-zA-Z0-9_-]{16,128}$/;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const previewStateHash=state=>createHash('sha256').update(canonical({subscription:stateHash(state.subscription),schedule:state.schedule,history:state.history})).digest('hex');
function secret() {
  const key=process.env.SHOPIFY_API_SECRET||process.env.SHOPIFY_API_SECRET_KEY;
  if(!key) throw actionError('PREVIEW_SIGNING_UNAVAILABLE',503);
  return key;
}
function sign(data) {
  const body=Buffer.from(canonical(data)).toString('base64url');
  return body+'.'+createHmac('sha256',secret()).update(body).digest('base64url');
}
function receipt(token) {
  if(typeof token!=='string'||token.length>2048) throw actionError('INVALID_PREVIEW');
  const [body,mac,...extra]=token.split('.');
  if(!body||!mac||extra.length) throw actionError('INVALID_PREVIEW');
  const expected=createHmac('sha256',secret()).update(body).digest(),given=Buffer.from(mac,'base64url');
  if(given.length!==expected.length||!timingSafeEqual(given,expected)) throw actionError('INVALID_PREVIEW');
  try { return JSON.parse(Buffer.from(body,'base64url').toString()); } catch { throw actionError('INVALID_PREVIEW'); }
}
function request(identity,body) {
  const bound=scope(identity,body?.subscriptionId);
  if(!keyPattern.test(body?.requestKey||'')) throw actionError('INVALID_REQUEST_KEY');
  const action=body?.action,payload=normalizeAction(action,body?.payload);
  return {...bound,action,payload,requestKey:body.requestKey};
}
function storedResult(attempt,replayed=false) {
  const applied=attempt.status==='applied';
  const addressResolved=attempt.status==='rejected'&&['INVALID_TEST_FIXTURE_RECONCILED','UNCHANGED_ADDRESS_RECONCILED'].includes(attempt.errorCode);
  return {ok:applied,applied,verified:applied,replayed,action:attempt.action,requestKey:attempt.requestKey,operationState:attempt.status,retrySafe:attempt.status==='rejected',
    ...(attempt.providerFailureKind?{providerHttpStatus:attempt.providerHttpStatus??null,providerFailureKind:attempt.providerFailureKind}:{}),
    code:applied?'ACTION_APPLIED':attempt.status==='unknown'&&attempt.context?.inventoryEvidence?.reviewRequired?(attempt.context.inventoryEvidence.partial?'ORDER_PARTIAL_BILLING_REVIEW_REQUIRED':'ORDER_INVENTORY_REVIEW_REQUIRED'):attempt.status==='rejected'?(attempt.errorCode||'LOOP_REJECTED'):'ACTION_OUTCOME_UNKNOWN',
    message:applied?'Your change was verified with Loop.':attempt.status==='rejected'&&attempt.errorCode==='ORDER_NOT_PLACED_INVENTORY_CONFIRMED'?'Support confirmed this order was not placed because a product was unavailable. Review your products before trying again.':attempt.status==='rejected'&&attempt.errorCode==='DISCOUNT_TEST_DEFERRED'?'Discount test deferred by the operator after confirming Loop rejection and unchanged discounts. This test has not passed.':addressResolved?'Address test attempt resolved after operator confirmation and an unchanged-address read. No provider rejection or successful address change is claimed.':attempt.status==='rejected'&&attempt.errorCode==='NO_CHANGE'?'Billing and delivery already matched the requested frequency before this attempt and still match. No frequency change is claimed.':attempt.status==='rejected'?'The request was rejected. No verified change was applied.':'The outcome is not confirmed. Do not submit a new request; check this request again.'};
}
export function createLoopActionService({inventoryReader=readInventoryEvidence,installationExists=shop=>ShopifyOfflineToken.exists({shop,uninstalledAt:null,accessToken:{$type:"string",$ne:""}}),verificationDelayMs=300}={}) {
  async function authorized(bound) {
    if(!await installationExists(bound.shop)) throw actionError('STORE_NOT_AUTHORIZED',403);
    const subscriptions=await getCustomerLoopSubscriptions(bound.customerId,{signal:AbortSignal.timeout(10000)});
    if(!subscriptions.some(s=>String(s.id)===bound.subscriptionId)) throw actionError('SUBSCRIPTION_NOT_OWNED',403);
  }
  async function read(bound,action) {
    const response=await loopAdminRequest(`subscription/${bound.subscriptionId}`),subscription=response.data;
    if(!subscription||String(subscription.id)!==bound.subscriptionId) throw actionError('INVALID_LOOP_SUBSCRIPTION',502);
    if(String(subscription.customer?.shopifyId)!==bound.customerId) throw actionError('SUBSCRIPTION_NOT_OWNED',403);
    if(subscription.metaData?.myshopifyDomain && subscription.metaData.myshopifyDomain!==bound.shop) throw actionError('SUBSCRIPTION_NOT_OWNED',403);
    const state={subscription};
    if(['skip','order-now'].includes(action)) {
      const kind=action==='skip'?'schedule':'history';
      const result=await loopAdminRequest(`subscription/${bound.subscriptionId}/order/${kind}`);
      const list=Array.isArray(result.data)?result.data:result.data?.orders;
      if(!Array.isArray(list)) throw actionError('INVALID_LOOP_ORDER_RESPONSE',502);
      // Bounded evidence only: if the relevant event is not present, verification stays unknown.
      if(kind==='history'&&result.pageInfo?.hasNextPage===true)throw actionError('ORDER_HISTORY_INCOMPLETE',502);
      state[kind]=list;
      if(action==='order-now'){
        const scheduled=await loopAdminRequest(`subscription/${bound.subscriptionId}/order/schedule`);
        const orders=Array.isArray(scheduled.data)?scheduled.data:scheduled.data?.orders;
        if(!Array.isArray(orders))throw actionError('INVALID_LOOP_ORDER_RESPONSE',502);
        state.schedule=orders;
      }
    }
    return state;
  }
  async function find(bound) {
    return LoopActionAttempt.findOne({shop:bound.shop,customerId:bound.customerId,requestKey:bound.requestKey}).select('+context');
  }
  async function catalog(identity,body) {
    const bound=scope(identity,body?.subscriptionId);await authorized(bound);
    const oneTime=body?.purchaseType==='one-time';
    const products=[];let cursor='';
    for(let page=0;page<5;page++) {
      const query=new URLSearchParams({type:oneTime?'ALL':'SUBSCRIPTION',pageSize:'100',...(cursor?{afterCursor:cursor}:{})});
      const result=await loopAdminRequest('product?'+query);
      if(!Array.isArray(result.data))throw actionError('INVALID_LOOP_PRODUCT_RESPONSE',502);
      for(const product of result.data)for(const variant of product.productVariants||[])
        if(oneTime||variant.hasSellingPlan)products.push({id:String(variant.shopifyId),title:product.title+' / '+variant.title});
      if(!result.pageInfo?.hasNextPage)break;
      const next=result.pageInfo.nextCursor;if(!next||next===cursor)throw actionError('INVALID_LOOP_PAGINATION',502);cursor=next;
    }
    return {ok:true,products};
  }
  async function validateVariant(identity,bound) {
    if(bound.action==='edit-products'&&bound.payload.variantShopifyId) {
      const result=await catalog(identity,{subscriptionId:bound.subscriptionId,...(bound.payload.operation==='add-once'?{purchaseType:'one-time'}:{})});
      if(!result.products.some(v=>v.id===bound.payload.variantShopifyId))throw actionError('VARIANT_NOT_ELIGIBLE',400);
    }
  }
  async function preview(identity,body) {
    const bound=request(identity,body);await authorized(bound);
    await validateVariant(identity,bound);
    if(bound.action==='skip')await subscriberJourneyService.view(identity,{subscriptionId:bound.subscriptionId});
    if(bound.action==='order-now')await subscriberJourneyService.assertOrderReady(identity,bound.subscriptionId);
    const state=await read(bound,bound.action),plan=prepareAction(bound.action,bound.subscriptionId,bound.payload,state.subscription);
    if(bound.action==='skip')nextScheduledOrder(state.subscription,state.schedule);
    const expiresAt=Date.now()+300000;
    return {ok:true,preview:true,applied:false,action:bound.action,expiresAt,
      previewToken:sign({hash:actionRequestHash(bound),state:previewStateHash(state),requestKey:bound.requestKey,expiresAt}),
      message:'Details verified. Confirm to submit this change.',
      ...(plan.body?.newBillingDateEpoch?{requestedBillingDateEpoch:plan.body.newBillingDateEpoch,billingTimezone:process.env.LOOP_BILLING_TIMEZONE}:{})};
  }
  async function execute(identity,body) {
    let dispatched=false;
    try {
    const bound=request(identity,body);
    if(body.confirm!==true) throw actionError('CONFIRMATION_REQUIRED');
    if(!loopMutationsEnabled()) throw actionError('LOOP_MUTATIONS_DISABLED',503,'Subscription changes are disabled.');
    await authorized(bound);
    const existing=await find(bound);
    if(existing) {
      if(existing.requestHash!==actionRequestHash(bound)) throw actionError('IDEMPOTENCY_KEY_REUSED',409);
      return storedResult(existing,true);
    }
    const token=receipt(body.previewToken);
    if(token.hash!==actionRequestHash(bound)||token.requestKey!==bound.requestKey) throw actionError('INVALID_PREVIEW');
    if(!Number.isFinite(token.expiresAt)||token.expiresAt<Date.now()) throw actionError('PREVIEW_EXPIRED',409);
    const state=await read(bound,bound.action);
    if(token.state!==previewStateHash(state)) throw actionError('STALE_PREVIEW',409,'Subscription details changed. Review them again before confirming.');
    const plan=prepareAction(bound.action,bound.subscriptionId,bound.payload,state.subscription);
    await validateVariant(identity,bound);
    if(bound.action==='skip') {
      const order=nextScheduledOrder(state.subscription,state.schedule);
      plan.scheduleId=String(order.id);
    }
    if(bound.action==='order-now'){
      plan.historyIds=state.history.map(o=>String(o.id));
      const scheduled=nextScheduledOrder(state.subscription,state.schedule);
      plan.scheduledOrder={id:String(scheduled.id),billingDate:scheduled.billingDate??scheduled.scheduledAt};
    }
    const reservation=await reserveLoopAction({...bound,context:{before:state.subscription,plan}});
    if(!reservation.accepted) {
      if(reservation.code==='REQUEST_ALREADY_RESERVED') return storedResult(await find(bound),true);
      throw actionError(reservation.code,409);
    }
    const attempt=await claimLoopAction(reservation.attempt._id);
    if(!attempt) throw actionError('ACTION_CLAIM_FAILED',409);
    attempt.context={before:state.subscription,plan};
    // Recheck after acquiring the durable subscription lock: a parallel operation
    // might have completed between the first read and the reservation.
    try {
      if(bound.action==='order-now')await subscriberJourneyService.assertOrderReady(identity,bound.subscriptionId);
      const fresh=await read(bound,bound.action);
      if(previewStateHash(fresh)!==token.state) {
        await finishLoopAction(attempt._id,'rejected','STALE_PREVIEW');
        throw actionError('STALE_PREVIEW',409);
      }
    } catch(error) {
      await finishLoopAction(attempt._id,'rejected',error.code||'PRE_WRITE_READ_FAILED');
      throw error;
    }
    try {
      dispatched=true;
      await loopAdminRequest(plan.pathname,{...plan,testScope:bound,onAcknowledgement:async receipt=>{
        await LoopActionAttempt.updateOne({_id:attempt._id,status:'in_flight'},{$set:{providerAcknowledgement:receipt}});
      }});
    } catch(error) {
      const status=error.definiteRejection?'rejected':'unknown';
      // Only coarse, allowlisted diagnostics survive. Never store provider
      // messages, headers, tokens, response bodies or address values here.
      const providerHttpStatus=Number.isInteger(error.providerHttpStatus)&&error.providerHttpStatus>=100&&error.providerHttpStatus<=599?error.providerHttpStatus:null;
      const providerFailureKind=['HTTP_ERROR','BUSINESS_REJECTION','UNEXPECTED_RESPONSE'].includes(error.providerFailureKind)?error.providerFailureKind:'TRANSPORT_OR_PRE_DISPATCH';
      await LoopActionAttempt.updateOne({_id:attempt._id,status:'in_flight'},{$set:{providerHttpStatus,providerFailureKind}});
      const final=await finishLoopAction(attempt._id,status,status==='rejected'?'LOOP_REJECTED':'ACTION_OUTCOME_UNKNOWN');
      return storedResult(final||attempt);
    }
    const inventory=bound.action==='order-now'?await inventoryCheck(attempt,bound):null;
    for(let i=0;i<3;i++) {
      if(i) await sleep(verificationDelayMs*i);
      try {
        const after=await read(bound,bound.action);
        const contents=bound.action!=='order-now'||process.env.LOOP_INVENTORY_EVENTS_ENABLED!=='true'||completeOrderContents(state.subscription,after.history,plan);
        if(contents&&!inventory?.partial&&!inventory?.readUnavailable&&verifyAction(bound.action,bound.payload,state.subscription,after,plan)) {
          if(bound.action==='skip')await subscriberJourneyService.recordVerifiedSkip(identity,bound.subscriptionId,plan.scheduleId);
          const final=await finishLoopAction(attempt._id,'applied');
          return storedResult(final||attempt);
        }
      } catch { /* A failed read cannot prove that a dispatched write failed. */ }
    }
    const final=await finishLoopAction(attempt._id,'unknown','ACTION_OUTCOME_UNKNOWN');
    if(final&&inventory)final.context={inventoryEvidence:inventory};
    return storedResult(final||attempt);
    } catch(error) {
      if(!dispatched)error.dispatched=false;
      throw error;
    }
  }
  async function status(identity,body) {
    const bound=scope(identity,body?.subscriptionId);
    if(!keyPattern.test(body?.requestKey||'')) throw actionError('INVALID_REQUEST_KEY');
    await authorized(bound);
    const attempt=await LoopActionAttempt.findOne({...bound,requestKey:body.requestKey}).select('+payload +context');
    if(!attempt) throw actionError('ACTION_NOT_FOUND',404);
    if((attempt.status==='unknown'||(attempt.status==='in_flight'&&Date.now()-new Date(attempt.updatedAt).getTime()>120000)) && attempt.context?.before && attempt.context?.plan) {
      const state=await read(bound,attempt.action);
      // Recover old no-op frequency requests only after the worker has recorded
      // unknown. Never release an in-flight worker or infer a new change.
      if(attempt.status==='unknown'&&attempt.action==='frequency'&&
          frequencyMatches(attempt.context.before,attempt.payload)&&frequencyMatches(state.subscription,attempt.payload)) {
        const final=await finishLoopAction(attempt._id,'rejected','NO_CHANGE');
        return storedResult(final||attempt,true);
      }
      const inventory=attempt.action==='order-now'?await inventoryCheck(attempt,bound):null;
      const contents=attempt.action!=='order-now'||process.env.LOOP_INVENTORY_EVENTS_ENABLED!=='true'||completeOrderContents(attempt.context.before,state.history,attempt.context.plan);
      if(contents&&!inventory?.partial&&!inventory?.readUnavailable&&verifyAction(attempt.action,attempt.payload,attempt.context.before,state,attempt.context.plan)) {
        if(attempt.action==='skip')await subscriberJourneyService.recordVerifiedSkip(identity,bound.subscriptionId,attempt.context.plan.scheduleId);
        const final=await finishLoopAction(attempt._id,'applied');return storedResult(final||attempt,true);
      }
    }
    return storedResult(attempt,true);
  }
  async function inventoryCheck(attempt,bound){
    if(attempt.context?.inventoryEvidence?.partial)return attempt.context.inventoryEvidence;
    if(process.env.LOOP_INVENTORY_EVENTS_ENABLED!=='true')return attempt.context?.inventoryEvidence?.partial?attempt.context.inventoryEvidence:null;
    const now=new Date(),previous=attempt.context?.inventoryEvidence||null;
    // Atomic per-attempt cooldown prevents simultaneous browser polls from scanning repeatedly.
    const claimed=await LoopActionAttempt.updateOne({_id:attempt._id,status:{$in:['in_flight','unknown']},$or:[{'context.inventoryCheckedAt':{$exists:false}},{'context.inventoryCheckedAt':{$lte:new Date(now.getTime()-60000)}}]},{$set:{'context.inventoryCheckedAt':now}});
    if(!claimed.modifiedCount)return attempt.context?.inventoryReadOk?previous:{readUnavailable:true};
    try{
      const evidence=await inventoryReader({...bound,startedAt:attempt.startedAt,completedAt:attempt.completedAt||now,scheduledOrder:attempt.context?.plan?.scheduledOrder,before:attempt.context?.before});
      // Never resolve or unlock from an inventory event: repeated attempts and billing-date changes are not yet uniquely correlated by Loop.
      await LoopActionAttempt.updateOne({_id:attempt._id,status:{$in:['in_flight','unknown']}},{$set:{'context.inventoryEvidence':evidence,'context.inventoryReadCode':null,'context.inventoryReadOk':true}});
      attempt.context={...attempt.context,inventoryEvidence:evidence,inventoryReadOk:true};return evidence;
    }catch(error){
      const code=['INVENTORY_READ_BUSY','INVALID_INVENTORY_EVENT_RESPONSE','INVENTORY_EVENTS_INCOMPLETE'].includes(error.code)?error.code:'INVENTORY_READ_UNAVAILABLE';
      await LoopActionAttempt.updateOne({_id:attempt._id},{$set:{'context.inventoryReadCode':code,'context.inventoryReadOk':false}});return previous||{readUnavailable:true};
    }
  }
  // Operator-only recovery: no HTTP route calls this method and no Loop write is dispatched.
  async function recoverInventoryOrder(identity,body){
    if(process.env.LOOP_OPERATOR_RECOVERY_ENABLED!=='true')throw actionError('OPERATOR_RECOVERY_DISABLED',403);
    const bound=scope(identity,body?.subscriptionId);
    if(bound.subscriptionId!=='42347174')throw actionError('RECOVERY_SUBSCRIPTION_NOT_APPROVED',403);
    if(!keyPattern.test(body?.requestKey||''))throw actionError('INVALID_REQUEST_KEY');
    if(!['confirmWorkerStopped','confirmLoopNoOrder','confirmNoBillingAttempt','confirmNoQueuedOrder'].every(k=>body[k]===true))throw actionError('PROVIDER_CONFIRMATION_REQUIRED');
    if(typeof body.operator!=='string'||!/^[a-zA-Z0-9_.@-]{3,100}$/.test(body.operator))throw actionError('OPERATOR_REQUIRED');
    let evidence;try{evidence=new URL(body.evidenceUrl);}catch{throw actionError('PROVIDER_EVIDENCE_REQUIRED');}
    if(evidence.protocol!=='https:'||evidence.username||evidence.password||evidence.search||evidence.hash||!['freetherootsworkspace.slack.com','help.loopwork.co'].includes(evidence.hostname))throw actionError('PROVIDER_EVIDENCE_REQUIRED');
    await authorized(bound);
    const attempt=await LoopActionAttempt.findOne({...bound,requestKey:body.requestKey}).select('+context');
    if(attempt?.action!=='order-now')throw actionError('INVALID_RECOVERY_ACTION');
    if(attempt.status==='rejected'&&attempt.errorCode==='ORDER_NOT_PLACED_INVENTORY_CONFIRMED')return storedResult(attempt,true);
    if(attempt.status!=='unknown'||!attempt.completedAt||Date.now()-new Date(attempt.completedAt).getTime()<120000||attempt.verifiedAt)throw actionError('RECOVERY_NOT_READY',409);
    if(attempt.context?.inventoryEvidence?.partial)throw actionError('PARTIAL_BILLING_REQUIRES_REVIEW',409);
    const oldIds=attempt.context?.plan?.historyIds;
    if(!Array.isArray(oldIds)||oldIds.some(v=>!/^\d+$/.test(String(v))))throw actionError('ORIGINAL_HISTORY_UNAVAILABLE');
    const state=await read(bound,'order-now');
    const currentIds=state.history.map(o=>String(o.id)).sort();
    if(canonical([...new Set(oldIds.map(String))].sort())!==canonical([...new Set(currentIds)].sort()))throw actionError('ORDER_HISTORY_CHANGED',409);
    if(state.subscription.billingAttemptSuccessCount!==attempt.context.before?.billingAttemptSuccessCount)throw actionError('SUBSCRIPTION_BILLING_CHANGED',409);
    let scheduleReview;
    if(state.subscription.nextBillingDateEpoch!==attempt.context.before?.nextBillingDateEpoch){
      // Explicit recovery for the legacy November 20 test request only. Keep
      // the original snapshot immutable; a changed date is never auto-approved.
      if(body.confirmInventoryDelays!==true)throw actionError('SUBSCRIPTION_BILLING_CHANGED',409);
      if(body.requestKey!=='1f1bdd59-5d83-4ab5-8360-5022c7a13817'||attempt.context.before?.nextBillingDateEpoch!==1796361012)throw actionError('DELAY_RECOVERY_NOT_APPROVED',409);
      if(process.env.LOOP_JOURNEY_AUTOMATION_ENABLED!=='false')throw actionError('RECOVERY_AUTOMATION_MUST_BE_DISABLED',409);
      const expected=body.expectedNextBillingDateEpoch;
      if(!Number.isSafeInteger(expected)||expected<=attempt.context.before.nextBillingDateEpoch||state.subscription.nextBillingDateEpoch!==expected)throw actionError('RECOVERY_SCHEDULE_CHANGED',409);
      const scheduled=(state.schedule||[]).find(o=>String(o.id)===body.expectedScheduledOrderId);
      if(!scheduled||String(scheduled.id)!=='460284930'||scheduled.status!=='UNPROCESSED'||new Date(scheduled.billingDate).getTime()!==expected*1000)throw actionError('RECOVERY_SCHEDULE_CHANGED',409);
      const snapshot=lines=>{
        if(!Array.isArray(lines)||!lines.length)return null;
        const result=lines.map(l=>({id:String(l.id),variantShopifyId:String(l.variantShopifyId),quantity:l.quantity}));
        if(result.some(l=>!/^\d+$/.test(l.id)||!/^\d+$/.test(l.variantShopifyId)||!Number.isSafeInteger(l.quantity)||l.quantity<1)||new Set(result.map(l=>l.id)).size!==result.length)return null;
        return result.sort((a,b)=>a.id.localeCompare(b.id));
      };
      const currentLines=snapshot(state.subscription.lineItems||state.subscription.lines),expectedLines=snapshot(body.expectedLineItems);
      if(!currentLines||!expectedLines||canonical(currentLines)!==canonical(expectedLines))throw actionError('RECOVERY_PRODUCTS_CHANGED',409);
      scheduleReview={reason:'operator_confirmed_inventory_delays',previousNextBillingDateEpoch:attempt.context.before.nextBillingDateEpoch,currentNextBillingDateEpoch:expected,scheduledOrderId:String(scheduled.id),lineItems:currentLines};
    }
    if((state.schedule||[]).some(o=>!['UNPROCESSED','SCHEDULED','SKIPPED'].includes(o.status)))throw actionError('PENDING_ORDER_REQUIRES_REVIEW',409);
    const now=new Date(),resolution={kind:'provider_confirmed_inventory_failure',operator:body.operator,evidenceUrl:evidence.href,confirmedWorkerStopped:true,confirmedNoOrder:true,confirmedNoBillingAttempt:true,confirmedNoQueuedOrder:true,historyUnchangedAt:now,previousStatus:attempt.status,previousErrorCode:attempt.errorCode,...(scheduleReview?{scheduleReview}:{})};
    const final=await LoopActionAttempt.findOneAndUpdate({_id:attempt._id,status:'unknown',updatedAt:attempt.updatedAt,lockKey:`${bound.shop}:${bound.subscriptionId}`,verifiedAt:null},{$set:{status:'rejected',errorCode:'ORDER_NOT_PLACED_INVENTORY_CONFIRMED',completedAt:now,operatorResolution:resolution},$unset:{lockKey:1}},{new:true});
    if(!final)throw actionError('RECOVERY_STATE_CHANGED',409);
    return storedResult(final,true);
  }
  // Operator-only CLI recovery. No HTTP route exposes this method. It does not
  // infer a provider rejection: it records the operator's invalid-fixture
  // resolution after checking the current address against the saved original.
  async function recoverAddressFixture(identity,body,invalidOnly) {
    const resolutionCode=invalidOnly?'INVALID_TEST_FIXTURE_RECONCILED':'UNCHANGED_ADDRESS_RECONCILED';
    if(process.env.NODE_ENV!=='test')throw actionError('LOCAL_TEST_RECOVERY_ONLY',403);
    if(body?.confirmWorkerStopped!==true)throw actionError('CONFIRM_WORKER_STOPPED_REQUIRED');
    const bound=scope(identity,body?.subscriptionId);
    if(!keyPattern.test(body?.requestKey||''))throw actionError('INVALID_REQUEST_KEY');
    await authorized(bound);
    const attempt=await LoopActionAttempt.findOne({...bound,requestKey:body.requestKey}).select('+payload +context');
    if(attempt?.action!=='edit-address')throw actionError('INVALID_RECOVERY_ACTION');
    if(attempt.status==='rejected'&&attempt.errorCode===resolutionCode)return storedResult(attempt,true);
    if(attempt.status!=='unknown'||!attempt.completedAt||Date.now()-new Date(attempt.completedAt).getTime()<120000)
      throw actionError('RECOVERY_NOT_READY',409);
    if(invalidOnly&&!addressFixturePlaceholderFields(attempt.payload).length)throw actionError('INVALID_FIXTURE_EVIDENCE_REQUIRED');
    const original=attempt.context?.before;
    if(String(original?.id)!==bound.subscriptionId||!['firstName','lastName','address1','city','countryCode'].every(k=>typeof original.shippingAddress?.[k]==='string'&&original.shippingAddress[k].trim()))
      throw actionError('ORIGINAL_ADDRESS_UNAVAILABLE');
    const {subscription:current}=await read(bound,'edit-address');
    const keys=['firstName','lastName','company','phone','address1','address2','city','countryCode','provinceCode','zip'];
    if(!current.shippingAddress||!keys.every(k=>String(current.shippingAddress[k]??'').trim()===String(original.shippingAddress[k]??'').trim()))
      throw actionError('ADDRESS_STATE_CHANGED',409);
    const final=await finishLoopAction(attempt._id,'rejected',resolutionCode);
    return storedResult(final||attempt,true);
  }
  const recoverInvalidAddressFixture=(identity,body)=>recoverAddressFixture(identity,body,true);
  const recoverUnchangedAddressFixture=(identity,body)=>recoverAddressFixture(identity,body,false);
  // Explicit local operator resolution based on rejection observed in Loop's
  // own UI. Never infer a definite rejection from HTTP 500 alone.
  async function deferDiscountTest(identity,body) {
    if(process.env.NODE_ENV!=='test')throw actionError('LOCAL_TEST_RECOVERY_ONLY',403);
    if(body?.confirmWorkerStopped!==true||body?.confirmLoopRejected!==true)throw actionError('CONFIRM_DISCOUNT_REJECTION_REQUIRED');
    const bound=scope(identity,body?.subscriptionId);
    if(!keyPattern.test(body?.requestKey||''))throw actionError('INVALID_REQUEST_KEY');
    await authorized(bound);
    const attempt=await LoopActionAttempt.findOne({...bound,requestKey:body.requestKey}).select('+payload +context');
    if(attempt?.action!=='discount')throw actionError('INVALID_RECOVERY_ACTION');
    if(attempt.status==='rejected'&&attempt.errorCode==='DISCOUNT_TEST_DEFERRED')return storedResult(attempt,true);
    if(attempt.status!=='unknown'||!attempt.completedAt||Date.now()-new Date(attempt.completedAt).getTime()<120000)
      throw actionError('RECOVERY_NOT_READY',409);
    if(attempt.providerHttpStatus!==500||attempt.providerFailureKind!=='HTTP_ERROR')throw actionError('DISCOUNT_FAILURE_EVIDENCE_REQUIRED');
    const original=attempt.context?.before;
    if(String(original?.id)!==bound.subscriptionId||!Array.isArray(original.discounts)||typeof attempt.payload?.value!=='string')
      throw actionError('ORIGINAL_DISCOUNTS_UNAVAILABLE');
    const {subscription:current}=await read(bound,'discount');
    if(!Array.isArray(current.discounts))throw actionError('CURRENT_DISCOUNTS_UNAVAILABLE');
    const containsCode=list=>list.some(x=>{const d=x?.node||x;return d&&[d.code,d.discountCode,d.redeemCode,d.title].some(v=>String(v||'').toUpperCase()===attempt.payload.value.toUpperCase());});
    const discountSet=list=>canonical(list.map(canonical).sort());
    if(containsCode(original.discounts)||containsCode(current.discounts)||discountSet(original.discounts)!==discountSet(current.discounts))
      throw actionError('DISCOUNT_STATE_CHANGED',409);
    const now=new Date();
    const final=await LoopActionAttempt.findOneAndUpdate({_id:attempt._id,status:'unknown'},{$set:{status:'rejected',errorCode:'DISCOUNT_TEST_DEFERRED',completedAt:now,operatorResolution:{kind:'discount_test_deferred',confirmedWorkerStopped:true,confirmedLoopRejected:true,discountsUnchangedAt:now}},$unset:{lockKey:1}},{new:true});
    return storedResult(final||await LoopActionAttempt.findById(attempt._id),true);
  }
  return {preview,execute,status,catalog,recoverInventoryOrder,recoverInvalidAddressFixture,recoverUnchangedAddressFixture,deferDiscountTest};
}
export const loopActionService=createLoopActionService();
