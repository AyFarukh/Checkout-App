import {Router} from 'express';
import {JourneySkip,SubscriberJourney} from '../models/SubscriberJourney.js';
import {verifyJourneySignature,journeyConfig,subscriberJourneyService,journeySubscriptionAllowed} from '../services/subscriber-journey.service.js';
// Mounted with express.raw BEFORE the application's JSON parser.
export function createJourneyWebhookRouter(service=subscriberJourneyService,{log=entry=>console.info(JSON.stringify(entry))}={}){const router=Router();router.post('/',async(req,res)=>{
 res.set('Cache-Control','no-store');
 // Log only bounded, allowlisted metadata. Never include bodies, headers or errors.
 const receipt={event:'loop_journey_webhook',signatureVerified:false,storeVerified:false};
 res.once('finish',()=>{try{log({...receipt,httpStatus:res.statusCode});}catch{/* Logging must not change webhook processing. */}});
 if(!journeyConfig().enabled)return res.sendStatus(503);
 const keys=(process.env.LOOP_JOURNEY_WEBHOOK_SECRETS||'').split(',').filter(Boolean);
 if(!verifyJourneySignature(req.body,req.get('X-Loop-Webhook-Signature'),keys))return res.sendStatus(401);
 receipt.signatureVerified=true;
 try{
  const body=JSON.parse(req.body.toString('utf8')),p=body.payload,shop=body.metaData?.myshopifyDomain;
  if(shop!==(process.env.LOOP_ADMIN_SHOP||process.env.LOOP_TEST_SHOP))return res.sendStatus(403);
  receipt.storeVerified=true;
  const entity=body.metaData?.entity;
  // Structural diagnostics only: no raw entity/status values or payload keys.
  receipt.shape={
   entityPresent:entity!==undefined&&entity!==null,
   entityRecognized:['subscription','order'].includes(entity),
   entityRecognizedIgnoringCase:typeof entity==='string'&&['subscription','order'].includes(entity.toLowerCase()),
   payloadKind:Array.isArray(p)?'array':p===null?'null':typeof p,
   payloadIdPresent:p?.id!==undefined,
   payloadSubscriptionIdPresent:p?.subscriptionId!==undefined,
   payloadActive:p?.status==='ACTIVE',
   payloadProcessed:p?.status==='PROCESSED',
   payloadSkipped:p?.status==='SKIPPED',
   payloadHasLineItems:Array.isArray(p?.lineItems),
   payloadHasBillingPolicy:!!p?.billingPolicy&&typeof p.billingPolicy==='object',
   rootIdPresent:body.id!==undefined,
   rootActive:body.status==='ACTIVE'
  };
  // Some Loop deliveries use a different entity label. A complete signed
  // subscription snapshot can identify this event without trusting topic headers.
  // enrollFromEvent still verifies the ID, active status, customer and ownership
  // through Loop's API before persisting anything. Never infer order/skip events.
  const subscriptionSnapshot=p&&typeof p==='object'&&!Array.isArray(p)&&
   p.status==='ACTIVE'&&/^[1-9]\d{0,29}$/.test(String(p.id))&&
   p.subscriptionId===undefined&&Array.isArray(p.lineItems)&&
   p.billingPolicy&&typeof p.billingPolicy==='object'&&!Array.isArray(p.billingPolicy);
  const resolvedEntity=['subscription','order'].includes(entity)?entity:
   subscriptionSnapshot?'subscription':null;
  if(resolvedEntity){receipt.entity=resolvedEntity;receipt.entitySource=resolvedEntity===entity?'signed_entity':'signed_subscription_snapshot';}
  const candidate=String(resolvedEntity==='subscription'?p?.id:p?.subscriptionId);
  if(/^[1-9]\d{0,29}$/.test(candidate)&&journeySubscriptionAllowed(candidate))receipt.subscriptionId=candidate;
  // Derive event type from the signed body. Delivery headers are not signed.
  if(resolvedEntity==='subscription'&&p?.status==='ACTIVE'&&/^[1-9]\d*$/.test(String(p.id))){await service.enrollFromEvent(shop,String(p.id));return res.sendStatus(200);}
  if(resolvedEntity==='order'&&p?.status==='PROCESSED'&&/^[1-9]\d*$/.test(String(p.subscriptionId))&&/^[1-9]\d*$/.test(String(p.id))){await service.enrollFromEvent(shop,String(p.subscriptionId),String(p.id));return res.sendStatus(200);}
  if(resolvedEntity!=='order'||p?.status!=='SKIPPED')return res.sendStatus(202);
  const subscriptionId=String(p.subscriptionId||''),orderId=String(p.id||'');
  if(!/^[1-9]\d*$/.test(subscriptionId)||!/^[1-9]\d*$/.test(orderId))return res.sendStatus(422);
  if(!journeySubscriptionAllowed(subscriptionId))return res.sendStatus(202);
  const occurredAt=new Date(p.skippedAt||p.updatedAt||''),valid=Number.isFinite(occurredAt.getTime())&&occurredAt.getTime()<=Date.now()+60000;
  await JourneySkip.init();
  try{await JourneySkip.create({shop,subscriptionId,key:'skip:'+orderId,...(valid?{occurredAt}:{issue:'JOURNEY_SKIP_REVIEW_REQUIRED'})});}catch(e){if(e.code!==11000)throw e;}
  if(!valid)await SubscriberJourney.updateMany({shop,subscriptionId},{$set:{issue:'JOURNEY_SKIP_REVIEW_REQUIRED'}});
  return res.sendStatus(200);
 }catch{return res.sendStatus(503);}
 });return router;}
