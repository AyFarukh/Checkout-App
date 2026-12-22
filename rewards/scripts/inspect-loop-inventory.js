import 'dotenv/config';
import {config} from 'dotenv';
import mongoose from 'mongoose';
import {connectDatabase} from '../src/config/db.js';
import {LoopActionAttempt} from '../src/models/LoopActionAttempt.js';
import {loopActionService} from '../src/services/loop-action-executor.service.js';
import {ShopifyOfflineToken} from '../src/models/ShopifyOfflineToken.js';
import {subscriptionActionScope} from '../src/services/loop-action-access.service.js';
import {getCustomerLoopSubscriptions} from '../src/services/loop-subscriptions.service.js';
import {readInventoryEvidence} from '../src/services/loop-inventory-events.service.js';
config({path:process.env.LOOP_TEST_ENV_FILE||'.env.loop-test',override:process.env.NODE_ENV!=='production',quiet:true});
const args=process.argv.slice(2),option=name=>args.find(a=>a.startsWith(name+'='))?.slice(name.length+1);
try{
 const requestKey=option('--request-key'),subscriptionId=option('--subscription-id');
 if(subscriptionId!=='42347174'||!/^[a-zA-Z0-9_-]{16,128}$/.test(requestKey||''))throw Object.assign(new Error(),{code:'AUTHORIZED_REQUEST_REQUIRED'});
 const shop=process.env.LOOP_ADMIN_SHOP||process.env.LOOP_TEST_SHOP;
 await connectDatabase();
 const attempt=await LoopActionAttempt.findOne({shop,subscriptionId,requestKey}).select('+context');
 if(!attempt||attempt.action!=='order-now')throw Object.assign(new Error(),{code:'ORDER_REQUEST_NOT_FOUND'});
 const identity={shop,customerId:attempt.customerId};
 subscriptionActionScope(identity,subscriptionId);
 if(!await ShopifyOfflineToken.exists({shop,uninstalledAt:null,accessToken:{$type:'string',$ne:''}}))throw Object.assign(new Error(),{code:'STORE_NOT_AUTHORIZED'});
 const owned=await getCustomerLoopSubscriptions(identity.customerId);
 if(!owned.some(s=>String(s.id)===subscriptionId))throw Object.assign(new Error(),{code:'SUBSCRIPTION_NOT_OWNED'});
 const current=attempt;
 if(args.includes('--resolve-confirmed-inventory-failure')){
  const result=await loopActionService.recoverInventoryOrder(identity,{subscriptionId,requestKey,operator:option('--operator'),evidenceUrl:option('--evidence-url'),confirmWorkerStopped:args.includes('--confirm-worker-stopped'),confirmLoopNoOrder:args.includes('--confirm-loop-no-order'),confirmNoBillingAttempt:args.includes('--confirm-no-billing-attempt'),confirmNoQueuedOrder:args.includes('--confirm-no-queued-order'),confirmInventoryDelays:args.includes('--confirm-inventory-delays'),expectedNextBillingDateEpoch:Number(option('--expected-next-billing-date')),expectedScheduledOrderId:option('--expected-loop-order-id'),expectedLineItems:option('--expected-line-items')?JSON.parse(option('--expected-line-items')):undefined});
  console.log(JSON.stringify(result,null,2));
 }else{
  const evidence=await readInventoryEvidence({shop,subscriptionId,startedAt:current.startedAt,completedAt:current.completedAt,scheduledOrder:current.context?.plan?.scheduledOrder,before:current.context?.before});
  console.log(JSON.stringify({ok:true,requestKey,operationState:current.status,inventoryEvidence:evidence,automaticResolution:false},null,2));
 }
}catch(error){console.error(JSON.stringify({ok:false,code:/^[A-Z_]+$/.test(error.code||'')?error.code:'INVENTORY_INSPECTION_FAILED'}));process.exitCode=1;}finally{await mongoose.disconnect();}
