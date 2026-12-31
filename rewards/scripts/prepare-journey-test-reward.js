import 'dotenv/config';
import mongoose from 'mongoose';
import {connectDatabase} from '../src/config/db.js';
import {SubscriberJourney} from '../src/models/SubscriberJourney.js';
import {subscriberJourneyService,journeyConfig} from '../src/services/subscriber-journey.service.js';
const args=process.argv.slice(2),allowed=new Set(['--subscription-id','--operator','--expected-subtotal','--expected-completed-orders','--expected-percent','--apply','--confirm-one-order','--retry-rejected-request-key']);
const value=name=>args.find(a=>a.startsWith(name+'='))?.slice(name.length+1);
try{
 const names=args.map(a=>a.split('=')[0]);
 if(names.some(n=>!allowed.has(n))||new Set(names).size!==names.length||args.some(a=>['--apply','--confirm-one-order'].includes(a.split('=')[0])&&a.includes('=')))throw Error('INVALID_ARGUMENTS');
 const subscriptionId=value('--subscription-id');
 if(subscriptionId!=='42347174')throw Error('JOURNEY_OPERATOR_TEST_DENIED');
 if(process.env.LOOP_JOURNEY_OPERATOR_TEST_ENABLED!=='true'||process.env.LOOP_JOURNEY_AUTOMATION_ENABLED!=='false')throw Error('JOURNEY_OPERATOR_TEST_DENIED');
 const shop=process.env.LOOP_ADMIN_SHOP||process.env.LOOP_TEST_SHOP;
 await connectDatabase();
 const row=await SubscriberJourney.findOne({shop,subscriptionId,program:journeyConfig().program});
 if(!row)throw Error('JOURNEY_TEST_ENROLLMENT_REVIEW_REQUIRED');
 const result=await subscriberJourneyService.prepareTestReward({shop,customerId:row.customerId},subscriptionId,{
  operator:value('--operator'),retryRejectedRequestKey:value('--retry-rejected-request-key'),expectedSubtotal:Number(value('--expected-subtotal')),
  expectedCompletedOrders:Number(value('--expected-completed-orders')),expectedPercent:Number(value('--expected-percent')),
  apply:args.includes('--apply'),confirmOneOrder:args.includes('--confirm-one-order')
 });
 console.log(JSON.stringify(result,null,2));
}catch(e){const code=e.code||e.message;console.error(JSON.stringify({ok:false,code:/^[A-Z_]+$/.test(code)?code:'JOURNEY_TEST_COMMAND_FAILED',...(e.providerDiagnostics?{provider:e.providerDiagnostics}:{})}));process.exitCode=1;}finally{await mongoose.disconnect();}
