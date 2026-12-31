import http from 'node:http';
export function baseSubscription() {
 const date=new Date(Date.now()+10*86400000);date.setUTCHours(14,0,0,0);
 return {id:42347174,status:'ACTIVE',nextBillingDateEpoch:Math.floor(date.getTime()/1000),customer:{shopifyId:123},billingPolicy:{interval:'MONTH',intervalCount:1},deliveryPolicy:{interval:'MONTH',intervalCount:1},lineItems:[{id:7,quantity:1,productTitle:'Test product'}],shippingAddress:{firstName:'Test',lastName:'User',address1:'1 Test Road',city:'Boston',countryCode:'US',provinceCode:'MA',zip:'02108'},orderNote:'',discounts:[]};
}
export const actionCases=[['skip',{}],['reschedule',{date:new Date(Date.now()+20*86400000).toISOString().slice(0,10)}],['delay',{days:7}],['order-now',{preponeFutureOrder:true}],['frequency',{interval:'WEEK',intervalCount:2}],['pause',{confirmPause:true}],['cancel',{confirmCancellation:true}],['edit-products',{lineId:'7',quantity:2}],['edit-address',{...baseSubscription().shippingAddress,address1:'2 Test Road'}],['discount',{value:'TEST10'}],['order-note',{value:'Leave at the door'}]];
export async function startLoopFixture() {
 const fixture={reset(){this.subscription=baseSubscription();this.writes=[];this.history=[];this.schedule=[{id:1,status:'UNPROCESSED',billingDate:new Date(this.subscription.nextBillingDateEpoch*1000).toISOString()}];this.journeyManualResponse=false;this.inventoryEvents=[];this.inventoryReads=[];this.inventoryPageInfo={hasNextPage:false,nextCursor:null};this.journeyDiscounts=false;this.historyTruncated=false;this.journeyWrongLimit=false;this.journeyNoPriceChange=false;this.owned=true;this.noStateChange=false;this.businessFailure=false;this.businessFailureCode=null;this.ambiguousFailure=false;this.writeDelay=0;this.omitSkipped=false;}};
 fixture.reset();
 const server=http.createServer(async(req,res)=>{
  if(req.headers['x-loop-token']!=='fixture-only'){res.writeHead(401);return res.end('{"success":false}');}
  let raw='';for await(const chunk of req)raw+=chunk;
  const path=new URL(req.url,'http://fixture').pathname;
  let data;
  if(req.method==='GET'){
   if(path.endsWith('/inventoryAction')){fixture.inventoryReads.push(req.url);data=fixture.inventoryEvents;}
   else if(path.endsWith('/product'))data=[{title:'Test catalog',productVariants:[{shopifyId:101,title:'New product',hasSellingPlan:true},{shopifyId:202,title:'One-time product',hasSellingPlan:false}]}];
   else if(path.includes('/customer/'))data=fixture.owned?[fixture.subscription]:[];
   else if(path.endsWith('/order/history'))data=fixture.history;
   else if(path.endsWith('/order/schedule'))data=fixture.omitSkipped?fixture.schedule.filter(o=>o.status!=='SKIPPED'):fixture.schedule;
   else data=fixture.subscription;
  }else{
   const b=raw?JSON.parse(raw):{};fixture.writes.push({path,method:req.method,body:b});
   if(fixture.writeDelay)await new Promise(r=>setTimeout(r,fixture.writeDelay));
   if(!fixture.noStateChange&&!fixture.businessFailure){
    const s=fixture.subscription;
    if(path.endsWith('/skipNext')){s.nextBillingDateEpoch+=30*86400;fixture.schedule[0].status='SKIPPED';}
    else if(path.endsWith('/reschedule'))s.nextBillingDateEpoch=b.newBillingDateEpoch;
    else if(path.endsWith('/placeOrder')){fixture.history.push({id:99,shopifyId:100,status:'PROCESSED',financialStatus:'paid',shopifyProcessedAt:new Date().toISOString()});if(fixture.journeyDiscounts){for(const d of s.discounts){if(d.isActive){d.isActive=false;d.usageCount=1;}}s.totalLineItemDiscountedPrice=100;}}
    else if(path.endsWith('/frequency')){s.billingPolicy=b.billingPolicy;s.deliveryPolicy=b.deliveryPolicy;}
    else if(path.endsWith('/pause'))s.status='PAUSED';
    else if(path.endsWith('/cancel'))s.status='CANCELLED';
    else if(path.endsWith('/line/7/update'))s.lineItems[0].quantity=b.quantity;
    else if(path.endsWith('/line/7/swap'))s.lineItems[0]={...s.lineItems[0],variantShopifyId:b.variantShopifyId,quantity:b.quantity};
    else if(path.endsWith('/line/7')&&req.method==='DELETE')s.lineItems=s.lineItems.filter(l=>l.id!==7);
    else if(path.endsWith('/line/once')&&req.method==='POST')s.lineItems.push({id:8,variantShopifyId:b.variantShopifyId,quantity:b.quantity,isOneTimeAdded:true});
    else if(path.endsWith('/line')&&req.method==='POST')s.lineItems.push({id:8,variantShopifyId:b.variantShopifyId,quantity:b.quantity});
    else if(path.endsWith('/address'))s.shippingAddress=b;
    else if(req.method==='DELETE'&&path.includes('/discount/')){const removed=s.discounts.find(d=>String(d.shopifyId)===decodeURIComponent(path.split('/').pop()));s.discounts=s.discounts.filter(d=>d!==removed);if(removed?.isActive&&fixture.journeyDiscounts)s.totalLineItemDiscountedPrice=Math.round(s.totalLineItemDiscountedPrice/(1-(removed.value?.percentage??removed.value)/100)*100)/100;}
    else if(path.endsWith('/discount')){if(fixture.journeyDiscounts){const percent=b.manualDiscount?.value??(b.discountCode==='FTR_JOURNEY_20'?20:10);s.discounts.push({shopifyId:String(900+s.discounts.length),title:b.manualDiscount?.title||b.discountCode,type:'PERCENTAGE',value:percent,orderLimit:fixture.journeyWrongLimit?null:1,usageCount:0,isActive:true});if(fixture.journeyManualResponse){const d=s.discounts.at(-1);d.type='MANUAL';d.targetType='LINE_ITEM';d.value={percentage:percent};}if(!fixture.journeyNoPriceChange)s.totalLineItemDiscountedPrice=Math.round(s.totalLineItemDiscountedPrice*(1-percent/100)*100)/100;}else s.discounts.push({node:{code:b.discountCode}});}
    else if(path.endsWith('/note')){if(Object.hasOwn(s,'orderNote'))s.orderNote=b.note;else s.note=b.note;}
    else {res.writeHead(404);return res.end('{"success":false}');}
   }
   if(fixture.ambiguousFailure){res.writeHead(500);return res.end('{"success":false}');}
  }
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify({success:req.method==='GET'||!fixture.businessFailure,data:data??null,...(fixture.businessFailure&&req.method!=='GET'?{code:fixture.businessFailureCode,message:'PRIVATE customer@example.com provider detail'}:{}),...(path.endsWith('/inventoryAction')?{pageInfo:fixture.inventoryPageInfo}:{}),...(path.endsWith('/order/history')&&fixture.historyTruncated?{pageInfo:{hasNextPage:true}}:{})}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));fixture.url=`http://127.0.0.1:${server.address().port}/admin/2026-04`;
 fixture.close=()=>new Promise(r=>server.close(r));return fixture;
}
