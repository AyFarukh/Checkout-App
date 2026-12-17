import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {subscriberJourneyService} from '../../src/services/subscriber-journey.service.js';
import {SubscriberJourney,JourneySkip} from '../../src/models/SubscriberJourney.js';
import {subscriptionMutationAllowed} from '../../src/services/loop-action-access.service.js';
// Test-only Shopify proxy emulator, real Express routes, Mongo and HTTP Loop fixture.
import express from 'express';
import mongoose from 'mongoose';
import {MongoMemoryServer} from 'mongodb-memory-server';
import {createHmac} from 'node:crypto';
import {resolveSubscriptionThemeAssets} from '../support/subscription-theme-assets.js';
const assets=resolveSubscriptionThemeAssets();
import {startLoopFixture} from '../support/loop-fixture.js';
import {ShopifyOfflineToken} from '../../src/models/ShopifyOfflineToken.js';
import {LoopActionAttempt} from '../../src/models/LoopActionAttempt.js';
import {createSubscriptionActionRouter} from '../../src/routes/subscriptionActions.js';

const mongo=await MongoMemoryServer.create({instance:{args:['--nounixsocket']}});
await mongoose.connect(mongo.getUri());
await ShopifyOfflineToken.create({shop:'test.myshopify.com',accessToken:'fixture-only'});
const provider=await startLoopFixture();
Object.assign(process.env,{NODE_ENV:'test',LOOP_ALLOW_LOCAL_TEST_API:'true',LOOP_ADMIN_API_URL:provider.url,LOOP_ADMIN_REQUEST_HEADERS_JSON:'{"X-Loop-Token":"fixture-only"}',LOOP_TEST_SHOP:'test.myshopify.com',LOOP_TEST_CUSTOMER_ID:'123',LOOP_TEST_SUBSCRIPTION_ID:'42347174',LOOP_BILLING_TIMEZONE:'America/New_York',SHOPIFY_API_SECRET:'fixture-secret',LOOP_TEST_MUTATIONS_ENABLED:'true'});
// The only production-mode network target is this disposable local fixture.
const originalFetch=globalThis.fetch;
globalThis.fetch=(url,options)=>originalFetch(String(url).replace('https://api.loopsubscriptions.com/admin/2026-04',provider.url),options);
let customerId='123';
const app=express();app.use(express.json());
app.get('/health',(_req,res)=>res.json({ok:true}));
app.get('/',(_req,res)=>res.type('html').send('<link rel="stylesheet" href="/dashboard.css"><section class="ftr-sub" id="ftr-subscription-dashboard-test" data-endpoint="/apps/ftr-welcome/subscriptions"><main class="ftr-sub__main"><div class="ftr-sub__loading"></div></main><template data-subscription-recommendations><article class="ftr-sub__rec" data-variants="[{&quot;id&quot;:&quot;202&quot;,&quot;title&quot;:&quot;One-time product&quot;}]"><h3>One-time product</h3><button type="button" data-add-once>Add</button></article></template></section><script src="/dashboard.js"></script>'));
app.get('/dashboard.js',(_req,res)=>res.sendFile(assets.js));
app.get('/dashboard.css',(_req,res)=>res.sendFile(assets.css));
app.get('/apps/ftr-welcome/subscriptions',(_req,res)=>{const allowed=subscriptionMutationAllowed({shop:'test.myshopify.com',customerId},String(provider.subscription.id));res.json({ok:true,mutationsEnabled:allowed,subscriptions:[{...provider.subscription,mutationAllowed:allowed}]});});
app.use('/apps/ftr-welcome/subscriptions',(req,_res,next)=>{
 const url=new URL(req.url,'http://fixture');
 const q={shop:'test.myshopify.com',logged_in_customer_id:customerId,timestamp:String(Math.floor(Date.now()/1000))};
 q.signature=createHmac('sha256','fixture-secret').update(Object.keys(q).sort().map(k=>`${k}=${q[k]}`).join('')).digest('hex');
 req.url=url.pathname+'?'+new URLSearchParams(q);next();
},createSubscriptionActionRouter());
app.post('/__fixture/reset',async(req,res)=>{provider.reset();process.env.LOOP_INVENTORY_EVENTS_ENABLED='false';process.env.LOOP_OPERATOR_RECOVERY_ENABLED='false';process.env.LOOP_JOURNEY_ENABLED='false';await SubscriberJourney.deleteMany({});await JourneySkip.deleteMany({});const production=req.body?.production===true;customerId=production?'987':'123';Object.assign(process.env,{NODE_ENV:production?'production':'test',LOOP_ADMIN_SHOP:'test.myshopify.com',LOOP_PRODUCTION_MUTATIONS_ENABLED:production?'true':'false',LOOP_ADMIN_API_URL:production?'https://api.loopsubscriptions.com/admin/2026-04':provider.url});if(production){provider.subscription.id=55555;provider.subscription.customer.shopifyId=987;}if(req.body?.twoLines)provider.subscription.lineItems.push({id:9,quantity:1,productTitle:'Second product'});await LoopActionAttempt.deleteMany({});res.json({ok:true});});
app.post('/__fixture/journey',async(_req,res)=>{Object.assign(process.env,{LOOP_JOURNEY_ENABLED:'true',LOOP_JOURNEY_AUTOMATION_ENABLED:'true',LOOP_JOURNEY_MANUAL_DISCOUNTS_VERIFIED:'true',LOOP_JOURNEY_WEBHOOK_VERIFIED:'true',LOOP_JOURNEY_WEBHOOK_SECRETS:'fixture-signing-key'});provider.journeyDiscounts=true;provider.subscription.totalLineItemDiscountedPrice=100;provider.history=[{id:1,shopifyId:101,status:'PROCESSED',financialStatus:'paid',shopifyProcessedAt:new Date(Date.now()-86400000).toISOString()}];await subscriberJourneyService.view({shop:'test.myshopify.com',customerId},{subscriptionId:String(provider.subscription.id)});await subscriberJourneyService.processBatch();res.json({ok:true});});
app.post('/__fixture/journey-reconcile',async(_req,res)=>{await subscriberJourneyService.processBatch();res.json({ok:true});});
app.post('/__fixture/inventory',async(req,res)=>{process.env.LOOP_INVENTORY_EVENTS_ENABLED='true';provider.subscription.lineItems[0].variantShopifyId=101;provider.noStateChange=!req.body?.partial;provider.inventoryEvents=[{subscription:{id:42347174},order:{id:1,billingDate:provider.schedule[0].billingDate},inventoryAction:req.body?.partial?'PARTIALLY_BILLED':'SKIPPED',lineItemList:[{variantShopifyId:101,isOutOfStock:1}]}];await mongoose.models.LoopInventoryReadGate.deleteMany({});res.json({ok:true});});
app.post('/__fixture/resolve-inventory',async(_req,res)=>{const row=await LoopActionAttempt.findOne({action:'order-now',status:'unknown'});if(!row)return res.status(409).json({ok:false});await LoopActionAttempt.updateOne({_id:row._id},{$set:{completedAt:new Date(Date.now()-180000)}});try{const {stdout}=await promisify(execFile)(process.execPath,['scripts/inspect-loop-inventory.js','--subscription-id=42347174','--request-key='+row.requestKey,'--resolve-confirmed-inventory-failure','--operator=fixture-operator','--evidence-url=https://freetherootsworkspace.slack.com/archives/support/p123456','--confirm-worker-stopped','--confirm-loop-no-order','--confirm-no-billing-attempt','--confirm-no-queued-order'],{env:{...process.env,LOOP_OPERATOR_RECOVERY_ENABLED:'true',MONGODB_URI:mongo.getUri(),MONGODB_DB_NAME:mongoose.connection.name,LOOP_TEST_ENV_FILE:'/tmp/ftr-nonexistent-test-env'}});res.json(JSON.parse(stdout.slice(stdout.indexOf('{'))));}catch{res.status(409).json({ok:false,code:'FIXTURE_RECOVERY_FAILED'});}});
app.get('/__fixture/state',async(_req,res)=>res.json({writes:provider.writes.length,attempts:await LoopActionAttempt.find({}).select('action status verifiedAt -_id')}));
const server=app.listen(4123,'127.0.0.1');
async function close(){await new Promise(r=>server.close(r));await provider.close();await mongoose.disconnect();await mongo.stop();process.exit(0);}
process.on('SIGTERM',close);process.on('SIGINT',close);
