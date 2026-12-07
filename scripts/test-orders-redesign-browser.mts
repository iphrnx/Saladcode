/** Exercises the real Orders React UI against loopback-only, synthetic API fixtures. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import postcss from 'postcss'
import tailwind from '@tailwindcss/postcss'

const qrMetadata = process.env.TEST_QR_METADATA === '1'
const fixture = `
import {useSyncExternalStore} from 'react';
const cases = ['active','paid','cancelled','refunded'];
const responsive = location.search.includes('responsive');
const inline = location.search.includes('inline');
const checkout = location.search.includes('checkout');
const batchCancel = location.search.includes('cancel-batch');
const addTest = location.search.includes('add-items');
const orders = cases.map((key, index) => ({ id:key, orderNumber:746+index, orderType:'DINE_IN', tableSessionId:key+'-session', checkId:key+'-check', tableId:'table', table:{ name:'Table 4', area:'Main Hall', seats:4 }, itemsTotal:1050, discount:0, tax:52.5, serviceCharge:21, total:1123.5, paymentMethod:'CASH', paymentStatus:index===1 || index===3 ? 'PAID' : 'UNPAID', status:['READY','COMPLETED','CANCELLED','COMPLETED'][index], createdAt:'2026-11-29T06:25:00Z', items:['Half','Full','Quarter'].map((portion, i) => ({id:key+i,name:'Matar Paneer',price:350,quantity:1,portion,status:index===2?'CANCELLED':'SERVED'})) }));
if (responsive) {
  orders[0].status = 'SERVED';
  orders[0].items[0].name = 'Slow cooked extra long Matar Paneer with peppers';
  orders[2].status = 'PENDING_ACTIVATION';
}
if (inline) {
  Object.assign(orders[0],JSON.parse(sessionStorage.getItem('inline-order')||'{"status":"PENDING"}'));
  Object.assign(orders[0].items[0],{kotNumber:1,notes:'No paneer',quantity:2});
  Object.assign(orders[0].items[1],{kotNumber:4,status:'CANCELLED',quantity:3});
  Object.assign(orders[0].items[2],{kotNumber:4,quantity:1});
  orders[2].tableSessionId='active-session';
}
export const tableSessions = Object.fromEntries(cases.map((id,i) => [id+'-session',{ tableId:'table', status:i===0?'ACTIVE':'ENDED', startedAt:'2026-11-29T06:2'+i+':00Z', endedAt:i===0?null:'2026-11-29T06:40:00Z' }]));
export const checks = Object.fromEntries(orders.map((o,i) => [o.checkId,{ status:i===1||i===3?'PAID':'OPEN', invoiceNumber:i===1||i===3?'INV-'+o.orderNumber:null, total:i===2?0:o.total, paid:i===1||i===3?o.total:0, outstanding:i===0?o.total:0, subtotal:i===2?0:1050, tax:i===2?0:52.5, serviceCharge:i===2?0:21, orderCount:i===2?0:1, orderSessionIds:i===2?[]:[o.tableSessionId] }]));
if (responsive) Object.assign(checks['active-check'],{sessionId:'active-session',anchorSessionId:'active-session',allServed:true,unservedOrders:[]});
const permissions=['orders.view','orders.create','orders.cancel','payments.refund','orders.complete','payments.collect'];
if (addTest) {
  Object.assign(orders[0],{tableId:null,status:'SERVED'});
  Object.assign(checks['active-check'],{sessionId:'active-session',anchorSessionId:'active-session',allServed:true,unservedOrders:[]});
  Object.assign(tableSessions['paid-session'],{status:'ACTIVE',endedAt:null});
  Object.assign(orders[1],{status:'SERVED',paymentStatus:'UNPAID'});
  Object.assign(checks['paid-check'],{sessionId:'paid-session',anchorSessionId:'paid-session',status:'OPEN',invoiceNumber:null,paid:0,outstanding:1123.5,allServed:true});
}
const refresh=async()=>{};
const menuItems=[{id:'ice',name:'Ice Cream',available:true,price:100,rating:0,reviewCount:0}];
let rows=orders;
if (batchCancel) {
  rows=[...orders,{...orders[0],id:'batch-second',orderNumber:902,status:'READY'}];
  window.serveCancellationTicket=()=>{
    rows=rows.map(row=>row.id==='active'?{...row,status:'SERVED'}:row);
    listeners.forEach(listener=>listener());
  };
}
const listeners=new Set();
const subscribe=listener=>{listeners.add(listener);return ()=>listeners.delete(listener);};
const getRows=()=>rows;
window.addMixedRefundTicket=()=>{
  rows=[...rows,{...orders[1],id:'cancelled-sibling',orderNumber:825,status:'CANCELLED',paymentStatus:'UNPAID',items:[{...orders[1].items[0],status:'CANCELLED'}]}];
  listeners.forEach(listener=>listener());
};
const updateCheck=(id,patch)=>{
  Object.assign(checks[id],patch); rows=[...rows]; listeners.forEach(listener=>listener());
};
const syncCheckout=state=>{
  if(state.second) {
    tableSessions['paid-session'].status='ACTIVE';
    tableSessions['active-session'].dinerNumber=1;
    tableSessions['paid-session'].dinerNumber=2;
  }
  if(state.third) {
    tableSessions['cancelled-session'].status='ACTIVE';
    tableSessions['cancelled-session'].dinerNumber=3;
  }
  if(state.closed) {
    tableSessions['active-session'].status='ENDED';tableSessions['active-session'].endedAt='2026-11-29T06:45:00Z';
    orders[0].status='COMPLETED';
    Object.assign(checks['active-check'],{status:'PAID',invoiceNumber:'INV-TEST',paid:1300,outstanding:0});
  }
  if(state.ready) checks['active-check'].allServed=true;
  if(state.status) rows=rows.map(row=>row.id==='companion'?{...row,status:state.status,updatedAt:'2026-11-29T06:30:01Z'}:row);
  if(state.addNew) rows=[...rows.filter(o=>o.id!=='view-bill-new'),{...orders[0],id:'view-bill-new',orderNumber:901,status:state.closed?'COMPLETED':'PENDING',updatedAt:'2026-11-29T06:31:01Z'}];
  if(state.extra) {
    tableSessions['active-session'].service={orderCount:4,unservedOrders:[{id:'extra',updatedAt:'2026-11-29T06:32:00Z'}]};
    if(state.extra!=='hidden') rows=[...rows.filter(o=>o.id!=='extra'),{...orders[0],id:'extra',orderNumber:901,status:state.extra,updatedAt:'2026-11-29T06:32:01Z'}];
  }
  rows=[...rows];listeners.forEach(listener=>listener());
};
if(checkout) {
  Object.assign(checks['active-check'],{sessionId:'active-session',anchorSessionId:'active-session',viewBillScopeValid:true,orderCount:2,total:1300,paid:200,outstanding:1100,subtotal:1200,tax:75,serviceCharge:25,allServed:false});
  Object.assign(orders[0],{status:'SERVED',paymentStatus:'PAID'});
  rows=[...orders,{...orders[0],id:'companion',orderNumber:900,status:'READY',paymentStatus:location.search.includes('view-bill')?'UNPAID':orders[0].paymentStatus,updatedAt:'2026-11-29T06:30:00Z'}];
  checks['active-check'].unservedOrders=[{id:'companion',updatedAt:'2026-11-29T06:30:00Z'}];
  tableSessions['active-session'].service={orderCount:3,unservedOrders:[{id:'companion',updatedAt:'2026-11-29T06:30:00Z'}]};
  // The server owns three orders; only two are in this workspace window.
  checks['active-check'].orderCount=3;
  window.checkoutSync=patch=>{
    const state={...JSON.parse(sessionStorage.getItem('checkout-state')||'{}'),...patch};
    sessionStorage.setItem('checkout-state',JSON.stringify(state));syncCheckout(state);
  };
  syncCheckout(JSON.parse(sessionStorage.getItem('checkout-state')||'{}'));
}
const addOrUpdateOrder=(row,_notify,opts)=>{
  if(addTest) {
    const c=checks[row.checkId];
    if (!rows.some(o=>o.id===row.id)) {
      Object.assign(c,{orderCount:c.orderCount+1,total:c.total+row.total,outstanding:c.outstanding+row.total,allServed:false});
      rows=[...rows,row];listeners.forEach(listener=>listener());
    }
    return;
  }
  if(!inline)return;
  rows=rows.map(o=>o.id===row.id&&(opts?.force||!o.updatedAt||row.updatedAt>o.updatedAt)?row:o);
  listeners.forEach(listener=>listener());
};
export const useApp=()=>{
  const current=useSyncExternalStore(subscribe,getRows);
  return { data:{ orders:current, menuItems, tenant:{ id:'fixture',name:'Fixture Cafe',currencySymbol:'₹' }, currentStaff:addTest?{id:'fixture-cashier',role:'Cashier'}:null, tables:[], settings:{timezone:'Asia/Kolkata'}, permissions:inline?(location.search.includes('restricted')?permissions:[...permissions,'orders.prepare','orders.ready','orders.serve']):location.search.includes('restricted')?['orders.view']:permissions }, tableSessions:{...tableSessions}, checks:{...checks}, refresh, syncOrders:()=>{}, addOrUpdateOrder, updateCheck };
};
export const edgeUrl = path => new URL(path,location.href).href;
export const useSearchParams = () => new URLSearchParams(location.search);
window.fixtureRequests=[];
export const edgeFetch = async (path, options) => {
  const url=new URL(path,location.href); const checkId=url.searchParams.get('checkId');
  if (inline && url.pathname==='/api/orders/active') {
    const read=()=>({...orders[0],...JSON.parse(sessionStorage.getItem('inline-order')||'{}')});
    if (options?.method!=='PATCH') {window.fixtureRequests.push({path:url.pathname,method:'GET'});return Response.json(read());}
    const body=JSON.parse(options.body);window.fixtureRequests.push({path:url.pathname,method:'PATCH',body});
    const behavior=await new Promise(resolve=>{window.fixtureRespond=resolve;});
    if(behavior==='fail') return Response.json({error:'Fixture rejected order update'},{status:503});
    const fresh={...read(),status:body.status,updatedAt:new Date().toISOString()};
    sessionStorage.setItem('inline-order',JSON.stringify(fresh));
    if(behavior==='conflict') return Response.json({error:'Order already moved'},{status:409});
    if(behavior==='concurrent') {
      const newer={...fresh,status:'SERVED',updatedAt:new Date(Date.now()+1000).toISOString()};
      sessionStorage.setItem('inline-order',JSON.stringify(newer));addOrUpdateOrder(newer);
    }
    return Response.json(fresh);
  }
  if (options?.method === 'POST') {
    const body=JSON.parse(options.body); window.fixtureRequests.push({path:url.pathname,body});
    if(checkout && url.pathname==='/api/bill/settle-cash') {
      window.checkoutSync({closed:true});
      return Response.json({ok:true,checkId:'active-check',invoiceNumber:'INV-TEST',closedAt:'2026-11-29T06:45:00Z',subtotal:1200,discount:0,tax:75,cgst:37.5,sgst:37.5,serviceCharge:25,roundOff:0,total:1300,paid:1300,orderCount:3,paymentMethod:'CASH'});
    }
    if (url.pathname === '/api/orders') {
      if (addTest) {
        const committed=sessionStorage.getItem('committed-attempt');
        if (!committed) { sessionStorage.setItem('committed-attempt',JSON.stringify(body)); throw new TypeError('Fixture lost response'); }
        if (JSON.stringify(body)!==committed) return Response.json({error:'The retry changed'}, {status:409});
        return Response.json({...orders[0],id:'separate-kot',orderNumber:820,status:'PENDING',tableId:body.tableId,total:100,items:[{...body.items[0],id:'new-line',kotNumber:2,name:'Ice Cream',status:'PENDING',price:100}]});
      }
      return Response.json({...orders[0],id:'new-order',orderNumber:820,status:'PENDING'});
    }
    if (url.pathname === '/api/orders/active/cancel' || (batchCancel && url.pathname === '/api/orders/batch-second/cancel')) {
      const id=url.pathname.split('/')[3];
      return Response.json({order:{...rows.find(o=>o.id===id),status:'CANCELLED',updatedAt:'2026-11-29T06:50:00Z'}});
    }
    if (url.pathname === '/api/bill/refund') {
      const response=await fetch('/fixture-refund', {method:'POST',body:JSON.stringify(body)});
      if (sessionStorage.getItem('drop-refund-'+body.step)) {
        sessionStorage.removeItem('drop-refund-'+body.step); throw new TypeError('Fixture lost response');
      }
      return response;
    }
    return new Response('{}',{status:404});
  }
  if (!checkId || !checks[checkId]) return new Response('{}',{status:404});
  const c=checks[checkId], refund=checkId==='refunded-check'?{status:'CONFIRMED',amount:1123.5,refundNumber:'RF-749'}:checkId==='paid-check'?await (await fetch('/fixture-refund')).json():null;
  if (refund?.status==='PENDING_CONFIRMATION' && location.search.includes('other-operator')) delete refund.attemptKey;
  const order=orders.find(o=>o.checkId===checkId);
  const restaurant={name:'Fixture Cafe',address:'Fixture Lane',currencySymbol:'₹',gstin:'FIXTURE-GSTIN',fssai:'FIXTURE-FSSAI'};
  if (url.searchParams.get('view')==='orders') {
    const sessionId=url.searchParams.get('sessionId');
    window.fixtureRequests.push({path:url.pathname,method:'GET',checkId,sessionId});
    if (order.tableSessionId!==sessionId) return Response.json({}, {status:404});
    const included=rows.filter(o=>o.tableSessionId===sessionId&&o.checkId===checkId&&!['CANCELLED','REJECTED'].includes(o.status));
    return Response.json({checkId,sessionId,restaurant,billNumber:'TEST-REF',invoiceNumber:c.invoiceNumber,invoiceDate:'2026-11-29T06:40:00Z',paymentDate:c.invoiceNumber?'2026-11-29T06:40:00Z':null,orderNumber:order.orderNumber,orderNumbers:included.map(o=>o.orderNumber),orderType:order.orderType,table:order.table,items:included.flatMap(o=>o.items.map(i=>({...i,orderNumber:o.orderNumber,unitPrice:i.price,total:i.price}))),subtotal:c.subtotal,taxableAmount:c.subtotal,discount:0,taxBreakup:{cgstRate:2.5,sgstRate:2.5,cgstAmount:c.tax/2,sgstAmount:c.tax/2,totalTax:c.tax},serviceCharge:c.serviceCharge,grandTotal:c.total,paidTotal:c.paid,outstanding:c.outstanding,paymentStatus:c.status==='PAID'?'PAID':'UNPAID',paymentMethod:c.status==='PAID'?'UPI':null,terms:['Thank you!'],refund});
  }
  if (url.searchParams.get('format') === 'document') return Response.json({restaurant,billNumber:c.invoiceNumber,invoiceNumber:c.invoiceNumber,invoiceDate:'2026-11-29T06:40:00Z',orderNumber:order.orderNumber,orderType:order.orderType,table:order.table,items:order.items.map(i=>({...i,unitPrice:i.price,total:i.price})),subtotal:1050,taxableAmount:1050,discount:0,taxBreakup:{cgstRate:2.5,sgstRate:2.5,cgstAmount:26.25,sgstAmount:26.25,totalTax:52.5},serviceCharge:21,grandTotal:1123.5,paymentStatus:'PAID',paymentMethod:'CASH',terms:['Thank you!'],refund});
  return Response.json({checkId,status:c.status,invoiceNumber:c.invoiceNumber,invoiceDate:'2026-11-29T06:40:00Z',closedAt:'2026-11-29T06:40:00Z', refund, totals:{...c,discount:0},orders:[order],payments:[{status:'SUCCEEDED',amount:checkout&&checkId==='active-check'?c.paid:1123.5,method:'CASH',createdAt:'2026-11-29T06:40:00Z'}]});
};`
const qrTransport = `
export const onForbidden=()=>()=>{};
export const edgeUrl=path=>path;
const handlers = {};
let subscribed;
export const createClient=()=>({channel:()=>({
  on(kind, filter, cb){ handlers[filter.event]=cb; return this; },
  subscribe(cb){ subscribed=cb;queueMicrotask(()=>cb('SUBSCRIBED'));return this; }
}),removeChannel:async()=>{}});
const t0='2026-11-29T06:20:00.000Z', t1='2026-11-29T06:20:01.000Z', t2='2026-11-29T06:20:02.000Z';
const table={id:'table',name:'Table 42',area:'Terrace',seats:7};
const make=(id,num,session,updatedAt,status='PENDING')=>({id,tenantId:'fixture',orderNumber:num,table,tableId:table.id,tableSessionId:session+'-session',
  orderType:'DINE_IN',status,updatedAt,createdAt:t1,items:[],itemsTotal:100,total:100,discount:0,tax:0,paymentStatus:'UNPAID'});
const pos=make('pos',10,'pos',t0), first=make('qr-first',11,'qr',t1), second=make('qr-repeat',12,'qr',t2);
const makeSession=(id,dinerNumber)=>({id:id+'-session',tableId:table.id,status:'ACTIVE',startedAt:t0,endedAt:null,dinerNumber});
const manual=()=>location.search.includes('manual-accept');
let manualStatus=null;
const state=()=>({orders:[pos,...(!manual()?[first]:manualStatus?[{...first,status:manualStatus,updatedAt:manualStatus==='PENDING'?t2:t1}]:[]),...(sessionStorage.getItem('qr-repeat')?[second]:[])],tableSessions:{'pos-session':makeSession('pos',1),'qr-session':makeSession('qr',2)}});
let staleNext=false, failNext=false, holdDelta=false, pendingDelta, pendingBootstrap, bootstrapCount=0;
let settled=false;
const endedState=()=>{
  const rows=state();
  if(settled) rows.tableSessions['qr-session']={...rows.tableSessions['qr-session'],status:'ENDED',endedAt:t2};
  return rows;
};
window.qrSync={
  counts:{delta:0,bootstrap:0},
  cursors:[],
  event(name){handlers[name]({payload:{order:{id:first.id,status:'PENDING',updatedAt:t1}}});},
  holdQR(){manualStatus='PENDING_ACTIVATION';this.event('ACTIVATION_REQUESTED');},
  acceptQR(){manualStatus='PENDING';this.event('ORDER_UPDATED');},
  stale(){staleNext=true;this.event('ORDER_UPDATED');},
  fail(){failNext=true;this.event('ORDER_UPDATED');},
  resume(){sessionStorage.setItem('qr-repeat','1');subscribed('SUBSCRIBED');},
  finishBootstrap(){pendingBootstrap?.();},
  hold(){holdDelta=true;this.event('ORDER_UPDATED');},
  isHolding(){return Boolean(pendingDelta);},
  settle(){settled=true;},
  finishDelta(){pendingDelta?.();pendingDelta=undefined;},
};
let trackerReads=0, releaseTracker;
window.dinerFixture={reads:()=>trackerReads, release:()=>releaseTracker?.()};
export async function edgeFetch(path, options){
  const dinerToken = options?.headers?.['x-session-token'];
  if (path === '/api/bill/check?format=document') {
    if (dinerToken !== 'qr-tracker-fixture' && dinerToken !== 'second-review-fixture') return Response.json({}, {status:403});
    const invoiceNumber = dinerToken === 'qr-tracker-fixture' ? 'FINAL-DINER-ONE' : 'FINAL-DINER-TWO';
    return Response.json({restaurant:{name:'Recovery Cafe'},invoiceNumber,billNumber:invoiceNumber,paymentStatus:'PAID',grandTotal:100,subtotal:100,taxBreakup:{totalTax:0},items:[],terms:[]});
  }
  if (path === '/api/reviews' && options?.method === 'POST') {
    const token = JSON.parse(options.body).tableSessionToken;
    const key = 'fixture-review-count:'+token;
    const count = Number(localStorage.getItem(key) || 0);
    localStorage.setItem(key, String(count+1));
    return Response.json({}, {status:count ? 409 : 201});
  }
  if (path.startsWith('/api/table-session/validate?')) {
    const mode = localStorage.getItem('fixture-menu-mode');
    const token = options?.headers?.['x-session-token'];
    if (mode === 'offline') throw Error('Fixture network unavailable');
    if (mode === 'unavailable') return Response.json({error:'Fixture service unavailable'}, {status:503});
    if (mode === 'paid' && token) return Response.json({code:'SESSION_ENDED',hasOrder:true,orderId:first.id,reviewsEnabled:true}, {status:403});
    return Response.json({tenant:{id:'fixture',name:'Recovery Cafe',currencySymbol:'₹'},table,
      sessionStatus:token?'ACTIVE':'BROWSING',session:token?{id:'qr-session',token}:null,categories:[],menuItems:[]});
  }
  if (path==='/api/orders/qr-first/accept' && options?.method==='POST' && manualStatus==='PENDING_ACTIVATION') {
    window.qrSync.acceptQR();
    return Response.json({ order: {...first,status:'PENDING',updatedAt:t2} });
  }
  if (path==='/api/table-session/orders') {
    if (options?.headers['x-session-token'] !== 'qr-tracker-fixture') return Response.json({}, {status:401});
    const request=++trackerReads;
    if (request===2) await new Promise(resolve=>{releaseTracker=resolve;});
    const status=request===1?'PENDING':request===2?'PREPARING':'SERVED';
    return Response.json({orders:[{...first,status}]});
  }
  if(path==='/api/bootstrap'){
    window.qrSync.counts.bootstrap=++bootstrapCount;
    const rows=bootstrapCount>=3?endedState():bootstrapCount===1&&sessionStorage.getItem('qr-repeat')?state():{orders:[pos],tableSessions:{'pos-session':makeSession('pos',null)}};
    if(bootstrapCount===2)await new Promise(resolve=>{pendingBootstrap=resolve});
    return Response.json({ ...rows, serverTime:t0, snapshotStartedAt:t0, checks:{}, tables:[], menuItems:[], tenant:{id:'fixture',name:'Cafe',currencySymbol:'₹'},
      realtimeTopic:'fixture-topic',settings:{pref_sound_alerts:'false'},permissions:['orders.view','orders.create','orders.prepare','table-sessions.manage'] });
  }
  if(path.startsWith('/api/orders/sync?')){
    window.qrSync.counts.delta++;
    const since=new URL(path,location.origin).searchParams.get('since');
    window.qrSync.cursors.push(since);
    if(failNext){failNext=false;return Response.json({serverTime:t2},{status:503});}
    const rows=endedState();
    if(holdDelta){holdDelta=false;await new Promise(resolve=>{pendingDelta=resolve});}
    const stale=staleNext;
    const orders=stale?[{...first,status:'READY',updatedAt:'2026-11-29T06:19:59.000Z',table:null}]:rows.orders.filter(o=>o.updatedAt>=since);
    staleNext=false;
    return Response.json({...rows,orders,serverTime:stale||since===t2?t2:t1});
  }
  return Response.json({}, {status:404});
}`
const bundled = await build({ stdin: { contents: qrMetadata
  ? `import {useState} from 'react';import {createRoot} from 'react-dom/client';import {OrdersView} from './src/components/views/orders';import {AppDataProvider,useApp} from './src/components/app/data-context';import {DinerOrderTracker} from './src/components/public/diner-order-tracker';import {PublicMenu} from './src/components/public/public-menu';function Test(){const {refresh}=useApp();window.refreshWorkspace=refresh;return <OrdersView/>}function Tracker(){const [key,setKey]=useState(0);window.dinerSignal=()=>setKey(i=>i+1);return <DinerOrderTracker sessionToken="qr-tracker-fixture" refreshKey={key}/>;}createRoot(document.getElementById('root')).render(location.search.includes('view=public-menu')?<PublicMenu/>:location.search.includes('diner-tracker')?<Tracker/>:<AppDataProvider><Test/></AppDataProvider>)`
  : `import {createRoot} from 'react-dom/client';import {Toaster} from 'sonner';import {OrdersView} from './src/components/views/orders';createRoot(document.getElementById('root')).render(<><OrdersView />{location.search.includes('inline') && <Toaster />}</>)`, loader: 'tsx', resolveDir: process.cwd() }, bundle: true, jsx: 'automatic', write: false, define: { 'process.env': '{}' }, plugins: [{ name: 'local-fixtures', setup(plugin) {
  if (qrMetadata) {
    plugin.onResolve({ filter: /^@\/lib\/(?:edge|supabase\/client)$/ }, () => ({ path: 'qr', namespace: 'test' }))
    plugin.onLoad({ filter: /^qr$/, namespace: 'test' }, () => ({ contents: qrTransport }))
    plugin.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'fixture', namespace: 'test' }))
  } else plugin.onResolve({ filter: /^(?:@\/(?:components\/app\/data-context|lib\/edge)|next\/navigation)$/ }, () => ({ path: 'fixture', namespace: 'test' }))
  plugin.onLoad({ filter: /^fixture$/, namespace: 'test' }, () => ({ contents: fixture, resolveDir: process.cwd() }))
} }] })
const css = await postcss([tailwind({ base: process.cwd() })]).process(await readFile('src/app/globals.css', 'utf8'), { from: 'src/app/globals.css' })
let fixtureRefund: { key: string; value: object; confirmed: boolean } | null = null
const server = createServer(async (req, res) => {
  if (req.url === '/fixture-refund') {
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'POST') {
      let payload = ''; for await (const chunk of req) payload += chunk
      const body = JSON.parse(payload)
      if ((fixtureRefund && fixtureRefund.key !== body.attemptKey) || (!fixtureRefund && body.step === 'confirm')) {
        res.statusCode = 409; res.end(JSON.stringify({ error: 'Attempt mismatch' })); return
      }
      if (!fixtureRefund?.confirmed) fixtureRefund = { key: body.attemptKey, confirmed: body.step === 'confirm', value: body.step === 'confirm'
        ? {status:'CONFIRMED',refundNumber:'RF-747',amount:1123.5}
        : {status:'PENDING_CONFIRMATION',attemptKey:body.attemptKey,amount:1123.5} }
    }
    res.end(JSON.stringify(fixtureRefund?.value ?? null)); return
  }
  if (req.url === '/ui.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundled.outputFiles[0].text) }
  else if (req.url === '/ui.css') { res.setHeader('Content-Type', 'text/css'); res.end(css.css) }
  else { res.setHeader('Content-Type', 'text/html'); res.end('<meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/ui.css"><div id="root"></div><script src="/ui.js"></script>') }
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const addr = server.address() as {port: number}
const profile = await mkdtemp(join(tmpdir(), 'saladcode-orders-chrome-'))
const chromeBin = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const chrome = spawn(chromeBin, ['--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...(process.env.CHROME_HEADLESS === '1' ? ['--headless=new'] : []), `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
let chromeError: Error | undefined
let chromeStderr = ''
chrome.on('error', error => { chromeError = error })
chrome.stderr.on('data', chunk => { chromeStderr = (chromeStderr + String(chunk)).slice(-4000) })
const wait = async <T>(observe: () => Promise<T | null | false | undefined>): Promise<T> => {
  for (let n = 0; n < 100; n++) { const seen = await observe(); if (seen) return seen; await new Promise(r => setTimeout(r, 100)) }
  throw new Error('Timed out waiting for browser state')
}
let ws: WebSocket | undefined
try {
  const port = await wait(async () => {
    if (chromeError || chrome.exitCode !== null || chrome.signalCode !== null) {
      throw new Error(`Chrome exited before startup (${chromeError?.message ?? chrome.signalCode ?? chrome.exitCode})`)
    }
    return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]
  }).catch(error => { throw new Error(`Could not start sandboxed Chrome (${chromeBin}): ${error.message}\n${chromeStderr}`) })
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as {type: string; webSocketDebuggerUrl: string}[]
  ws = new WebSocket(targets.find(t => t.type === 'page')!.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => { ws!.onopen = () => resolve(); ws!.onerror = reject })
  let id = 0
  const pending = new Map<number, (r: any) => void>()
  const browserErrors: string[] = []
  ws.onmessage = e => { const msg = JSON.parse(String(e.data)); if (msg.method === 'Runtime.exceptionThrown') browserErrors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text); pending.get(msg.id)?.(msg); pending.delete(msg.id) }
  const cdp = (method: string, params = {}) => new Promise<any>((resolve, reject) => {
    const request = ++id
    const timeout = setTimeout(() => { pending.delete(request); reject(new Error(`Timed out: ${method}`)) }, 5000)
    pending.set(request, msg => { clearTimeout(timeout); if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result) }); ws!.send(JSON.stringify({ id: request, method, params }))
  })
  const js = async (expression: string) => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value }
  await cdp('Runtime.enable')
  if (process.argv.includes('--responsive')) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion', value:'reduce' }] })
    for (const [i, width] of [320, 375, 390, 640, 768, 1024, 1280].entries()) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 })
      await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/?responsive=${i}` })
      await wait(() => js(`location.search === '?responsive=${i}' && document.querySelectorAll('[data-session-card]').length === 4`))
      const result = await js(`(() => {
        const a=document.querySelector('[data-session-card="active-session"]'), row=a.querySelector('[data-order-row]');
        const button=row.querySelector('button[aria-controls]');
        if (button.getAttribute('aria-expanded')!=='true') throw Error('single valid ticket did not open');
        const panel=document.getElementById(button.getAttribute('aria-controls'));
        const hidden=panel.querySelectorAll('li[aria-hidden=true]').length;
        const find=(root,label)=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
        const more=find(panel,'+1 more item'), details=find(panel,'Order details'), pay=find(a,'Complete & Pay');
        const preservedTime=Boolean(button.querySelector('time[datetime][title]'));
        const canvas=document.createElement('canvas'); canvas.width=canvas.height=1;
        const ctx=canvas.getContext('2d',{willReadFrequently:true});
        const contrast=el=>{
          ctx.clearRect(0,0,1,1);ctx.fillStyle='white';ctx.fillRect(0,0,1,1);
          const chain=[];for(let p=el;p;p=p.parentElement)chain.unshift(p);
          for(const p of chain){ctx.fillStyle=getComputedStyle(p).backgroundColor;ctx.fillRect(0,0,1,1)}
          const lum=()=>[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((l,v,j)=>l+v*[.2126,.7152,.0722][j],0);
          const bg=lum();ctx.fillStyle=getComputedStyle(el).color;ctx.fillRect(0,0,1,1);const fg=lum();
          return (Math.max(bg,fg)+.05)/(Math.min(bg,fg)+.05);
        };
        const bothThemes=el=>{const light=contrast(el);document.documentElement.classList.add('dark');const dark=contrast(el);document.documentElement.classList.remove('dark');return Math.min(light,dark)};
        const initial={hidden, accessibleTime:preservedTime, payEnabled:!pay.disabled, payHeight:pay.clientHeight,
          payContrast:bothThemes(pay), duplicateDetails:Boolean(details), moreContrast:contrast(more),
          columns:[...a.querySelector('dl[aria-label="Bill totals"]').children].map(e=>e.getBoundingClientRect().width),
          dueContrast:contrast(a.querySelectorAll('dl[aria-label="Bill totals"] dd')[1])};
        more.click(); return initial;
      })()`)
      assert.deepEqual([result.hidden,result.accessibleTime,result.payEnabled], [1,true,true], `checkout/expansion at ${width}`)
      assert.ok(result.payHeight >= 42, `checkout touch target at ${width}`)
      assert.equal(result.duplicateDetails, false)
      assert.ok(Math.max(...result.columns)-Math.min(...result.columns)<1, `equal bill columns at ${width}`)
      for (const key of ['payContrast','moreContrast','dueContrast']) assert.ok(result[key] >= 4.5, `${key} at ${width}: ${result[key]}`)
      await wait(() => js(`document.querySelector('[data-order-row="active"]').innerText.includes('Show fewer items')`))
      await js(`document.querySelector('[data-order-row="active"] button[aria-controls]').click()`)
      await wait(() => js(`document.querySelector('[data-order-row="active"] button[aria-expanded="false"]') != null`))
      const layout = await js(`(() => {
        const a=document.querySelector('[data-session-card="active-session"]'), btn=a.querySelector('[data-order-row] button[aria-controls]');
        const badge=[...btn.querySelectorAll('span')].find(e=>e.textContent.trim()==='+1' && !e.querySelector('span'));
        const names=[...btn.querySelectorAll('span')].find(e=>e.textContent.includes('Slow cooked') && e.childElementCount===0);
        const stats=[...a.querySelectorAll('div[title]')].filter(e=>/^(\\d+ (Order|Item)|Order Type:|Duration:)/.test(e.title));
        const longStatus=document.querySelector('[data-order-row="cancelled"] button[aria-controls]');
        const bounds=nodes=>nodes.every(e=>e.scrollWidth<=e.clientWidth+1);
        return {overflow: document.documentElement.scrollWidth>innerWidth, layoutFits:bounds([a,btn,longStatus,...stats]),
          longStatus:longStatus.innerText.includes('Awaiting Acceptance'), stats:stats.length,
          thumbnails:[...badge.parentElement.children].slice(0,2).every(e=>Math.abs(e.getBoundingClientRect().width-32)<1),
          preview:names.clientWidth, clamp:getComputedStyle(names).webkitLineClamp,
          sections:document.querySelectorAll('[data-session-card]').length,
          labels:[...document.querySelectorAll('[data-session-card]')].map(c=>c.querySelector('h3')?.textContent.trim()),
          manualEnd:[...a.querySelectorAll('button')].some(e=>/end session/i.test(e.textContent))};
      })()`)
      assert.deepEqual([layout.overflow,layout.layoutFits,layout.longStatus,layout.stats,layout.thumbnails,layout.clamp,layout.sections,layout.manualEnd], [false,true,true,4,true,'2',4,false], `rendered geometry at ${width}`)
      assert.ok(layout.preview >= 90, `item preview at ${width}: ${layout.preview}px`)
      assert.ok(layout.labels.every((label: string) => label === 'Table 4'), `no technical diner suffix at ${width}`)
      for (const dark of [false, true]) {
        await js(`document.documentElement.classList.toggle('dark', ${dark})`)
        const frame = await js(`(() => {
          const cards = [...document.querySelectorAll('[data-session-card]')];
          const paid = document.querySelector('[data-session-card="paid-session"]');
          const badge = [...paid.querySelectorAll('span')].find(e => e.textContent.trim() === 'Session ended' && !e.childElementCount).parentElement;
          const summary = paid.querySelector('[aria-label="Bill totals"]');
          const color = getComputedStyle(badge).backgroundColor;
          const probe = document.createElement('div');
          probe.style.backgroundColor = 'var(--secondary)';
          document.body.append(probe);
          const neutral = color === getComputedStyle(probe).backgroundColor;
          const orange = [35, 50].map(opacity => {
            probe.style.borderTopColor = 'color-mix(in oklab, var(--primary) ' + opacity + '%, transparent)';
            return getComputedStyle(probe).borderTopColor;
          });
          probe.remove();
          return { neutral, noBanner: !paid.innerText.includes('Order Completed'),
            summary: summary.innerText.includes('Paid'),
            frames: cards.every(card => {
              const css = getComputedStyle(card);
              return ['Top','Right','Bottom','Left'].every(side => css['border'+side+'Width'] === '1px' && css['border'+side+'Color'] === css.borderTopColor)
                && orange.includes(css.borderTopColor) && card.scrollWidth <= card.clientWidth + 1;
            }) };
        })()`)
        assert.deepEqual(frame, { neutral: true, noBanner: true, summary: true, frames: true }, `session card at ${width}px (${dark ? 'dark' : 'light'})`)
      }
    }
    console.log('PASS Chromium: seven widths; rendered bill/checkout contrast, long status, time, item overflow, distinct sibling sessions and no manual End Session')
    process.exitCode = 0
  } else {
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true })
  const text = (id: string, selector: string) => js(`document.querySelector('[data-session-card="${id}-session"] ${selector}').innerText`)
  if (!qrMetadata) {
    await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/` })
    await wait(async () => {
      if (browserErrors.length) throw new Error(browserErrors.join('\n'))
      return js(`document.querySelectorAll('[data-session-card]').length===4 && document.body?.innerText.includes('Refund Completed')`)
    })
    assert.match(await text('active', '[aria-label="Bill totals"]'), /^Total\s+₹1,123\.50\s+Due\s+₹1,123\.50\s+(?:Payment status\s+)?Due$/)
    assert.match(await text('paid', '[aria-label="Bill totals"]'), /Paid\s+₹1,123\.50/)
    assert.match(await text('cancelled', '[aria-label="Bill totals"]'), /Due\s+₹0\.00[\s\S]+Cancelled/)
    assert.match(await text('refunded', '[aria-label="Bill totals"]'), /Refunded\s+₹1,123\.50/)
    assert.equal(await js(`document.querySelector('[data-session-card="active-session"] button[disabled]')?.innerText`), 'Complete & Pay')
  }
  const click = async (target: string) => {
    const p = await wait(() => js(`(() => { const el=${target};if(!el)return null;const layer=el.closest('[role=dialog],[role=menu]');if(layer?.getAnimations().some(a=>a.playState==='running'))return null;el.scrollIntoView({block:'center',behavior:'instant'});const b=el.getBoundingClientRect();const x=b.x+b.width/2,y=b.y+b.height/2;return el.contains(document.elementFromPoint(x,y))?{x,y}:null; })()`)).catch(async () => {
      const state = await js(`Array.from(document.querySelectorAll('[role=dialog] button')).map(b=>[b.innerText,b.getAttribute('aria-label'),b.disabled,b.getBoundingClientRect().toJSON()])`)
      throw new Error('Control not clickable: ' + target + '\n' + JSON.stringify(state))
    })
    await cdp('Input.dispatchMouseEvent', { type:'mouseMoved', ...p })
    for (const [type, buttons] of [['mousePressed',1],['mouseReleased',0]]) await cdp('Input.dispatchMouseEvent',{ type,...p,buttons,button:'left',clickCount:1 })
  }
  const textTarget = (selector: string, label: string) => `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(x=>x.textContent.replace(/\\s+/g,' ').trim()===${JSON.stringify(label)})`
  const openMenu = async (key = 'active') => {
    const trigger = `document.querySelector('[data-session-card="${key}-session"] button[aria-label="More session actions"]')`
    await wait(() => js(`!document.querySelector('[role=dialog],[role=menu]') && Boolean(${trigger})`))
    await js(`${trigger}.focus({preventScroll:true})`)
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await wait(() => js(`${trigger}.getAttribute('aria-expanded')==='true' && document.querySelectorAll('[role=menu][data-state=open] [role=menuitem]').length`))
    return js(`Array.from(document.querySelectorAll('[role=menuitem]')).map(e=>[e.innerText,e.hasAttribute('data-disabled')])`)
  }
  const inDialog = (label: string) => wait(async () => {
    if (browserErrors.length) throw new Error(browserErrors.join('\n'))
    return js(`Array.from(document.querySelectorAll('[role=dialog]')).some(el=>el.innerText.includes(${JSON.stringify(label)}))`)
  }).catch(async error => { throw new Error(`Dialog label ${label}: ${await js(`Array.from(document.querySelectorAll('[role=dialog]')).map(e=>e.innerText).join('|')`)}\n${error}`) })
  const closeDialog = async () => {
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await wait(() => js(`!document.querySelector('[role=dialog]')`))
  }
  if (qrMetadata) {
    const scan = `http://127.0.0.1:${addr.port}/?view=public-menu&table=fixture-qr`
    await cdp('Page.navigate', { url:scan })
    await wait(() => js(`document.body?.innerText.includes('Recovery Cafe')`))
    console.log('QR fixture: public menu loaded')
    await js(`localStorage.setItem('restro_session:fixture:table',JSON.stringify({sessionId:'qr-session',sessionToken:'qr-tracker-fixture'}));localStorage.setItem('fixture-menu-mode','offline')`)
    await cdp('Page.reload')
    await wait(() => js(`document.body?.innerText.includes('Fixture network unavailable')`))
    console.log('QR fixture: failed refresh reached error view')
    assert.ok(await js(`localStorage.getItem('restro_session:fixture:table')`))
    await js(`localStorage.setItem('fixture-menu-mode','unavailable')`)
    await click(textTarget('button','Try again'))
    await wait(() => js(`document.body?.innerText.includes('Fixture service unavailable')`))
    console.log('QR fixture: 503 reached error view')
    assert.ok(await js(`localStorage.getItem('restro_session:fixture:table')`))
    await js(`localStorage.removeItem('fixture-menu-mode')`)
    await js(`localStorage.setItem('the-salad-cart-session-qr-tracker-fixture',JSON.stringify([{menuItemId:'fixture-item',name:'Previous diner draft',quantity:1,price:100}]))`)
    await click(textTarget('button','Try again'))
    await wait(() => js(`document.body?.innerText.includes('Recovery Cafe')`))
    await wait(() => js(`Boolean(document.querySelector('button[aria-label="Open cart"]'))`))
    await cdp('Page.navigate', { url:'about:blank' })
    await wait(() => js(`location.href === 'about:blank'`))
    await cdp('Page.navigate', { url:scan })
    await wait(() => js(`document.body?.innerText.includes('Recovery Cafe') && Boolean(document.querySelector('button[aria-label="Open cart"]'))`))
    assert.equal(await js(`JSON.parse(localStorage.getItem('restro_session:fixture:table')).sessionId`), 'qr-session')
    console.log('QR fixture: live session resumed')
    await js(`new BroadcastChannel('the_salad_orders_sync').postMessage({type:'SESSION_ENDED',tableId:'table',sessionId:'other-session'})`)
    await js(`localStorage.setItem('fixture-menu-mode','paid');window.dispatchEvent(new Event('online'))`)
    await wait(() => js(`document.body?.innerText.includes('View Bill') && location.search.includes('review=qr-session')`))
    assert.equal(await js(`localStorage.getItem('restro_session:fixture:table')`), null)
    await js(`localStorage.setItem('fixture-menu-mode','unavailable')`)
    await cdp('Page.reload')
    await wait(() => js(`document.body?.innerText.includes('Could not load the details for this visit.')`))
    assert.equal(await js(`Boolean(document.querySelector('button[aria-label="Open cart"]'))`), false)
    await js(`localStorage.setItem('fixture-menu-mode','paid')`)
    await click(textTarget('button','Try again'))
    await wait(() => js(`document.body?.innerText.includes('View Bill')`))
    const reviewUrl = await js('location.href')
    await click(textTarget('button','Submit Review'))
    await wait(() => js(`document.body?.innerText.includes('Review Submitted!')`))
    await click(textTarget('button','View Bill'))
    await inDialog('FINAL-DINER-ONE')
    await closeDialog()
    await cdp('Page.navigate', { url:'about:blank' })
    await wait(() => js(`location.href === 'about:blank'`))
    await cdp('Page.navigate', { url:reviewUrl })
    await wait(() => js(`document.body?.innerText.includes('Review Submitted!')`))
    assert.equal(await js(`localStorage.getItem('fixture-review-count:qr-tracker-fixture')`), '1')
    await click(textTarget('button','View Bill'))
    await inDialog('FINAL-DINER-ONE')
    await closeDialog()
    const secondReviewUrl = reviewUrl.replace('review=qr-session','review=second-review')
    await js(`localStorage.setItem('restro_ended_review:second-review',JSON.stringify({sessionId:'second-review',token:'second-review-fixture',tenantId:'fixture',tableId:'table'}))`)
    await cdp('Page.navigate', { url:secondReviewUrl })
    await wait(() => js(`Boolean(${textTarget('button','Skip Review')})`))
    await click(textTarget('button','Skip Review'))
    await cdp('Page.reload')
    await wait(() => js(`Boolean(${textTarget('button','View Bill')}) && !(${textTarget('button','Submit Review')})`))
    await click(textTarget('button','View Bill'))
    await inDialog('FINAL-DINER-TWO')
    assert.equal(await js(`localStorage.getItem('fixture-review-count:second-review-fixture')`), null)
    await closeDialog()
    await cdp('Page.navigate', { url:scan })
    await wait(() => js(`document.body?.innerText.includes('Recovery Cafe') && !location.search.includes('review=')`))
    assert.equal(await js(`localStorage.getItem('restro_session:fixture:table')`), null)
    assert.equal(await js(`Boolean(document.querySelector('button[aria-label="Open cart"]'))`), false)
    await js(`localStorage.removeItem('fixture-menu-mode')`)
    console.log('PASS QR recovery: retry, reopened final invoice, one-time review and dismissal, independent invoices, and empty cart on fresh scan')
    await cdp('Page.navigate', { url:`http://127.0.0.1:${addr.port}/?manual-accept` })
    await wait(() => js(`window.qrSync?.counts.delta >= 1 && Boolean(document.querySelector('[data-order-row="pos"]'))`))
    assert.equal(await js(`Boolean(document.querySelector('[data-order-row="qr-first"]'))`), false)
    await js(`window.qrSync.holdQR()`)
    await wait(() => js(`document.querySelector('[data-order-row="qr-first"]')?.textContent.includes('Awaiting Acceptance')`))
    const heldRow = '[data-order-row="qr-first"]'
    if (await js(`document.querySelector('${heldRow} button[aria-controls]')?.getAttribute('aria-expanded') === 'false'`)) {
      await click(`document.querySelector('${heldRow} button[aria-controls]')`)
    }
    await wait(() => js(`Boolean(${textTarget(`${heldRow} button`, 'Reject')})`))
    await click(textTarget(`${heldRow} button`, 'Accept'))
    await wait(() => js(`document.querySelector('[data-order-row="qr-first"] button[aria-controls]')?.textContent.includes('Pending')`))
    await wait(() => js(`Boolean(${textTarget(`${heldRow} button`, 'Start Preparing')})`))
    assert.equal(await js(`document.querySelector('${heldRow} button[aria-controls]')?.getAttribute('aria-expanded')`), 'true')
    assert.equal(await js(`window.qrSync.counts.bootstrap`), 1)
    console.log('PASS already-open Orders: held QR broadcast and acceptance reconcile without reload')
    await cdp('Page.navigate', { url:`http://127.0.0.1:${addr.port}/?qr-metadata` })
    await wait(() => js(`document.querySelector('[data-session-card="qr-session"] h3')?.textContent === 'Table 42 · Diner 2'`))
    assert.equal(await text('pos','h3'), 'Table 42 · Diner 1')
    assert.equal(await text('qr','h3 + p'), 'Terrace · 7 Seats')
    assert.equal(await js(`window.qrSync.counts.bootstrap`), 1)
    assert.equal(await js(`window.qrSync.cursors[0]`), '2026-11-29T06:20:00.000Z')
    await js(`window.refreshWorkspace();void 0`)
    await wait(() => js(`window.qrSync.counts.bootstrap===2`))
    const failedAt = await js(`window.qrSync.cursors.length`)
    await js(`window.qrSync.fail()`)
    await wait(() => js(`window.qrSync.cursors.length > ${failedAt}`))
    assert.equal(await js(`Boolean(document.querySelector('[data-order-row="qr-repeat"]'))`), false)
    await js(`window.qrSync.resume()`)
    await wait(() => js(`Boolean(document.querySelector('[data-session-card="qr-session"] [data-order-row="qr-repeat"]'))`))
    assert.equal(await js(`window.qrSync.cursors[${failedAt}] === window.qrSync.cursors[${failedAt + 1}]`), true)
    await js(`window.qrSync.finishBootstrap()`)
    await wait(() => js(`window.qrSync.counts.delta>=3`))
    assert.equal(await text('qr','h3'), 'Table 42 · Diner 2')
    const deltas = await js(`window.qrSync.counts.delta`)
    await js(`window.qrSync.stale()`)
    await wait(() => js(`window.qrSync.counts.delta>${deltas}`))
    await js(`window.qrSync.event('ORDER_UPDATED')`)
    await wait(() => js(`window.qrSync.cursors.at(-1)==='2026-11-29T06:20:02.000Z'`))
    assert.match(await text('qr','[data-order-row="qr-first"] button[aria-controls]'), /Pending/)
    assert.equal(await text('qr','h3 + p'), 'Terrace · 7 Seats')
    await js(`window.qrSync.hold()`)
    await wait(() => js(`window.qrSync.isHolding()`))
    await js(`window.qrSync.settle();window.refreshWorkspace();void 0`)
    const ended = () => js(`document.querySelector('[data-session-card="qr-session"]')?.innerText.includes('Session ended')`)
    await wait(ended)
    // A delta read before the newer bootstrap must not reopen the session.
    const beforeRetry = await js(`window.qrSync.cursors.length`)
    await js(`window.qrSync.finishDelta()`)
    await wait(async () => {
      assert.equal(await ended(), true)
      return js(`window.qrSync.cursors.length > ${beforeRetry}`)
    })
    assert.equal(await js(`window.qrSync.cursors[${beforeRetry - 1}] === window.qrSync.cursors[${beforeRetry}]`), true)
    await cdp('Page.reload')
    await wait(() => js(`Boolean(document.querySelector('[data-session-card="qr-session"] [data-order-row="qr-repeat"]'))`))
    assert.equal(await text('qr','h3'), 'Table 42 · Diner 2')
    assert.equal(await text('pos','h3'), 'Table 42 · Diner 1')
    console.log('PASS workspace provider: QR metadata on initial delta, reconnect/repeat order, failed cursor retry, stale bootstrap/delta in both directions and independent POS diner')
    await cdp('Page.navigate', { url:`http://127.0.0.1:${addr.port}/?diner-tracker` })
    await wait(() => js(`document.querySelector('[data-order-tracker]')?.ariaLabel === '1 active order'`))
    await click(`document.querySelector('[data-order-tracker]')`)
    const trackerStatus = (status: string) => js(`document.querySelector('[data-order-tracker-panel]')?.innerText.includes(${JSON.stringify(status)})`)
    await wait(() => trackerStatus('Pending'))
    await js(`window.dinerSignal()`)
    await wait(() => js(`window.dinerFixture.reads()===2`))
    await js(`window.dinerSignal()`)
    await wait(() => trackerStatus('Served'))
    await js(`window.dinerFixture.release()`)
    await cdp('Runtime.evaluate', { expression: 'new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))', awaitPromise: true })
    assert.equal(await trackerStatus('Served'), true)
    console.log('PASS QR diner tracker: a delayed Preparing response cannot overwrite Served')
  } else if (process.env.TEST_ADD_ITEMS === '1') {
    await cdp('Page.navigate', {url:`http://127.0.0.1:${addr.port}/?add-items`})
    const add = textTarget('[role=menuitem]', 'Add Items')
    const confirm = textTarget('[role=dialog] button', 'Confirm & Add Items')
    await openMenu()
    assert.equal(await js(`${add}.hasAttribute('data-disabled')`), false)
    await click(add)
    await inDialog('Adding items to this active session as a new order.')
    await js(`document.querySelector('[role=dialog] button[aria-label="Add Ice Cream to cart"]').click()`)
    await click(confirm)
    await inDialog('The addition isn’t confirmed.')
    const original = await js(`JSON.parse(sessionStorage.getItem('committed-attempt'))`)
    assert.equal(original.tableId, 'table')
    assert.equal(original.tableSessionId, 'active-session')
    await cdp('Page.reload')
    await openMenu('paid')
    await click(add)
    await inDialog('No items selected yet')
    await closeDialog()
    await openMenu()
    await click(add)
    await inDialog('The addition isn’t confirmed.')
    await click(confirm)
    await wait(() => js(`Boolean(document.querySelector('[data-order-row="separate-kot"]'))`))
    assert.deepEqual(await js(`window.fixtureRequests.find(r=>r.path==='/api/orders').body`), original)
    assert.ok(await js(`document.querySelector('[data-order-row="active"]') && document.querySelector('[data-session-card="active-session"] dl').innerText.includes('1,223.50')`))
    assert.ok(await js(`${textTarget('[data-session-card="active-session"] button', 'Complete & Pay')}.disabled`))
    await openMenu('cancelled')
    assert.equal(await js(`Boolean(${add})`), false, 'Cancelled sessions must not offer Add Items')
    console.log('PASS Cashier Add Items uses the active table, retries exact payload across reload, isolates carts and closes checkout for the new KOT')
  } else if (process.env.TEST_BATCH_CANCEL === '1') {
    await cdp('Page.navigate', {url:`http://127.0.0.1:${addr.port}/?cancel-batch`})
    await openMenu()
    await click(textTarget('[role=menuitem]', 'Cancel Order'))
    await inDialog('Orders to cancel')
    const choice = (i: number) => `document.querySelectorAll('[role=dialog] input[type=checkbox]')[${i}]?.closest('label')`
    assert.equal(await js(`document.querySelectorAll('[role=dialog] input[type=checkbox]').length`), 2)
    const touchSize = await js(`[${choice(0)}.offsetWidth, ${choice(0)}.offsetHeight]`)
    assert.ok(touchSize.every((size: number) => size >= 44), `Cancellation row touch target: ${touchSize.join('×')}`)
    await click(choice(0))
    await click(choice(1))
    await click(`document.querySelector('[role=dialog] button[aria-pressed="false"]')`)
    await click(textTarget('[role=dialog] button', 'Confirm Cancellation'))
    await wait(() => js(`!document.querySelector('[role=dialog]')`))
    assert.deepEqual(await js(`window.fixtureRequests.map(r=>r.path).filter(p=>p.endsWith('/cancel')).sort()`), ['/api/orders/active/cancel','/api/orders/batch-second/cancel'])
    console.log('PASS multi-ticket cancellation uses only the selected independent session and sends one request per ticket')
    await cdp('Page.reload')
    await openMenu()
    await click(textTarget('[role=menuitem]', 'Cancel Order'))
    const selectOrder = (number: number) => `Array.from(document.querySelectorAll('[role=dialog] label')).find(x=>x.textContent.includes('Order #${number}') && x.querySelector('input[type=checkbox]'))`
    await click(selectOrder(746))
    await js('window.serveCancellationTicket()')
    await wait(() => js(`!${selectOrder(746)}`))
    assert.equal(await js(`Boolean(${selectOrder(902)})`), true, 'Remaining eligible ticket must stay selectable after a live status change')
    await click(selectOrder(902))
    await click(`document.querySelector('[role=dialog] button[aria-pressed="false"]')`)
    await click(textTarget('[role=dialog] button', 'Confirm Cancellation'))
    await wait(() => js(`!document.querySelector('[role=dialog]')`))
    assert.deepEqual(await js(`window.fixtureRequests.map(r=>r.path).filter(p=>p.endsWith('/cancel'))`), ['/api/orders/batch-second/cancel'])
    console.log('PASS cancellation selection reconciles when another client serves the selected ticket')
  } else if (process.env.TEST_VIEW_BILL === '1') {
    await cdp('Page.navigate', {url:`http://127.0.0.1:${addr.port}/?checkout&view-bill`})
    const menu = '[role=menuitem]'
    const billAction = textTarget(menu, 'View Bill')
    const disabled = () => js(`${billAction}?.hasAttribute('data-disabled')`)
    await openMenu()
    assert.equal(await disabled(), true)
    assert.equal(await js(`${textTarget(menu, 'Add Items')}?.classList.contains('text-primary')`), true)
    assert.equal(await js(`Boolean(${textTarget(menu, 'Cancel Order')})`), true)
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('${menu}')).slice(1,3).map(b=>b.textContent.trim())`), ['Add Items','View Bill'])
    await js('window.checkoutSync({status:"SERVED"})')
    await wait(async () => (await disabled()) === false)
    assert.equal(await js(`Boolean(${textTarget(menu, 'Cancel Order')})`), false)
    await click(billAction)
    await inDialog('#900')
    await inDialog('Bill reference')
    await inDialog('₹1,300.00')
    await inDialog('Balance due')
    await inDialog('UNPAID')
    assert.deepEqual(await js(`window.fixtureRequests.filter(r=>r.method==='GET').at(-1)`), {path:'/api/bill/check',method:'GET',checkId:'active-check',sessionId:'active-session'})
    assert.equal(await js(`Boolean(document.querySelector('[role=dialog] button').closest('[role=dialog]').innerText.includes('Collect payment'))`), false)
    await js('window.checkoutSync({addNew:true})')
    await wait(() => js(`!document.querySelector('[role=dialog]')`))
    await openMenu()
    assert.equal(await disabled(), true)
    await js('window.checkoutSync({closed:true,status:"COMPLETED"})')
    await wait(async () => (await disabled()) === false)
    assert.equal(await js(`Boolean(${textTarget(menu, 'Add Items')} || ${textTarget(menu, 'Cancel Order')})`), false)
    await click(billAction)
    await inDialog('INV-TEST')
    await inDialog('Payment date')
    await inDialog('PAID · UPI')
    await closeDialog()
    const refundedMenu = await openMenu('refunded')
    assert.deepEqual(refundedMenu.find(([label]: [string]) => label === 'View Bill'), ['View Bill', false])
    await js(`${billAction}.focus({preventScroll:true})`)
    for (const type of ['keyDown','keyUp']) await cdp('Input.dispatchKeyEvent', { type, key:'Enter', code:'Enter', windowsVirtualKeyCode:13 })
    await inDialog('Refunded separately · RF-749')
    await closeDialog()
    await openMenu('cancelled')
    assert.equal(await disabled(), true)
    assert.equal(await js(`window.fixtureRequests.some(r=>r.method==='POST')`), false)
    console.log('PASS View Bill: live eligibility and invalidation, exact session, read-only unpaid bill, original paid and refunded invoices')
  } else if (process.env.TEST_ORDERS_CHECKOUT === '1') {
    const url = `http://127.0.0.1:${addr.port}/?checkout`
    const card = '[data-session-card="active-session"]'
    const pay = textTarget(`${card} button`, 'Complete & Pay')
    await cdp('Page.navigate', { url })
    await wait(() => js(`${pay}?.disabled`))
    assert.equal(await text('active','h3'), 'Table 4')
    assert.match(await text('active','[aria-label="Bill totals"]'), /₹1,300\.00\s+Due\s+₹1,100\.00/)
    const tab = (label: string) => `Array.from(document.querySelectorAll('[data-orders-tabs] button')).find(b=>b.textContent.startsWith(${JSON.stringify(label)}))`
    await click(tab('Ready'))
    assert.equal(await js(`${tab('Ready')}.lastElementChild.textContent`), '1')
    assert.equal(await js(`document.querySelectorAll('[data-session-card]').length`), 1)
    await click(tab('Served'))
    assert.equal(await js(`${tab('Served')}.lastElementChild.textContent`), '1')
    await js('window.checkoutSync({second:true,status:"SERVED"})')
    await wait(() => js(`${pay} && !${pay}.disabled`))
    assert.equal(await text('active','[data-serve-chip]'), 'Service Complete')
    assert.equal(await text('active','h3'), 'Table 4 · Diner 1')
    await click(tab('All'))
    assert.equal(await text('paid','h3'), 'Table 4 · Diner 2')
    await click(pay)
    await inDialog('₹1,100.00')
    const confirmPayment = `Array.from(document.querySelectorAll('[role=dialog] button')).find(b=>b.textContent.trim().startsWith('Confirm Payment'))`
    await wait(() => js(`${confirmPayment} && !${confirmPayment}.disabled`))
    await js('window.checkoutSync({extra:"hidden"})')
    await wait(() => js(`${confirmPayment}?.disabled`))
    await wait(() => js(`${pay}?.disabled`))
    assert.equal(await text('active','[data-serve-chip]'), 'Service Pending')
    await js('window.checkoutSync({extra:"PENDING"})')
    await wait(() => js(`Boolean(document.querySelector('[data-order-row="extra"]'))`))
    assert.equal(await js(`${pay}.disabled`), true)
    await js('window.checkoutSync({extra:"SERVED"})')
    await wait(async () => (await text('active','[data-serve-chip]')) === 'Service Complete')
    assert.equal(await js(`${confirmPayment}?.disabled`), true, 'Do not confirm against the bill loaded before the new order')
    await click(textTarget('[role=dialog] button','Go Back'))
    await cdp('Page.reload')
    await wait(() => js(`${pay} && !${pay}.disabled`))
    assert.equal(await text('active','h3'), 'Table 4 · Diner 1')
    assert.equal(await text('paid','h3'), 'Table 4 · Diner 2')
    assert.deepEqual(await openMenu(), [['View Order Details',false],['Add Items',false],['View Bill',false],['Print Receipt',true],['Refund Full Invoice',true]])
    await click(textTarget('[role=menuitem]', 'View Order Details'))
    await inDialog('₹1,100.00')
    await click(textTarget('[role=dialog] button','Go to Payment'))
    await inDialog('₹1,100.00')
    await click(textTarget('[role=dialog] button','Exact'))
    await click(`Array.from(document.querySelectorAll('[role=dialog] button')).find(b=>b.textContent.trim().startsWith('Confirm Payment'))`)
    await inDialog('Payment Successful')
    assert.equal(await js(`window.fixtureRequests.filter(r=>r.path==='/api/bill/settle-cash').length`), 1)
    const paid = await js(`window.fixtureRequests.find(r=>r.path==='/api/bill/settle-cash').body`)
    assert.equal(paid.checkId, 'active-check')
    assert.equal(paid.sessionId, 'active-session')
    await cdp('Page.reload')
    await wait(() => js(`document.querySelector('${card} [aria-label="Bill totals"]')?.innerText.includes('Paid') && document.querySelector('${card}')?.innerText.includes('Session ended')`))
    assert.equal(await text('paid','h3'), 'Table 4 · Diner 2')
    await js('window.checkoutSync({third:true})')
    await wait(() => js(`document.querySelector('[data-session-card="cancelled-session"] h3')?.textContent.includes('Diner 3')`))
    assert.equal(await text('paid','h3'), 'Table 4 · Diner 2')
    console.log('PASS diner ranks, delta/refresh, authoritative due, both payment entry points, named cash settlement and closure')
  } else if (process.env.TEST_INLINE_ORDERS === '1') {
    const width = Number(process.env.TEST_ORDERS_WIDTH ?? 375)
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 812, deviceScaleFactor: 1, mobile: width < 768 })
    const base = `http://127.0.0.1:${addr.port}/?inline`
    await cdp('Page.navigate', { url: base })
    const row = '[data-order-row="active"]'
    const button = (label: string) => textTarget(`${row} button`, label)
    const status = (label: string) => js(`document.querySelector('${row} button[aria-expanded="true"]')?.ariaLabel.endsWith(${JSON.stringify(label)}) && !document.querySelector('[role=dialog]')`)
    await wait(() => status('Pending'))
    assert.ok(await js(`${button('Start Preparing')}.getBoundingClientRect().height >= (matchMedia('(pointer:fine)').matches ? 32 : 44)`))
    assert.match(await text('active', '[data-order-row="active"]'), /KOT 1 · Half · No paneer/)
    assert.equal(await js(`document.querySelector('[data-session-card="active-session"] [title="3 Items"]') != null`), true)
    await openMenu()
    await click(textTarget('[role=menuitem]', 'View Order Details'))
    await inDialog('1 Orders / 3 Items')
    await closeDialog()
    await click(`Array.from(document.querySelectorAll('[data-orders-tabs] button')).find(b=>b.textContent.startsWith('Pending'))`)
    await click(button('Start Preparing'))
    await wait(() => js(`${button('Start Preparing')}?.disabled`))
    await js(`${button('Start Preparing')}.click()`)
    assert.equal(await js('window.fixtureRequests.filter(r=>r.method==="PATCH").length'), 1)
    assert.equal(await status('Pending'), true)
    await js(`window.fixtureRespond('ok')`)
    await wait(() => js(`!document.querySelector('${row}')`))
    assert.equal(await js(`Array.from(document.querySelectorAll('[data-orders-tabs] button')).find(b=>b.textContent.startsWith('Pending')).lastElementChild.textContent`), '0')
    await click(`Array.from(document.querySelectorAll('[data-orders-tabs] button')).find(b=>b.textContent.startsWith('All'))`)
    await wait(() => status('Preparing'))
    await wait(() => js(`document.querySelector('[data-serve-chip]')?.textContent.includes('Preparing')`))
    await wait(() => js(`Boolean(document.querySelector('[data-sonner-toast][data-type="success"]'))`))
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-sonner-toast][data-type="success"]')).position`), 'relative')
    await click(button('Mark Ready'))
    await js(`window.fixtureRespond('fail')`)
    await wait(() => js(`${button('Mark Ready')} && !${button('Mark Ready')}.disabled && window.fixtureRequests.some(r=>r.method==='GET')`))
    await wait(() => js(`document.querySelector('[data-sonner-toaster]')?.innerText.includes('your change to the order was not saved')`))
    assert.equal(await status('Preparing'), true)
    await click(button('Mark Ready'))
    await js(`window.fixtureRespond('ok')`)
    await wait(() => status('Ready'))
    await wait(() => js(`document.querySelector('[data-serve-chip]')?.textContent.includes('Ready to Serve')`))
    await click(button('Mark Served'))
    await js(`window.fixtureRespond('ok')`)
    await wait(() => status('Served'))
    assert.equal(await js(`Boolean(${button('Mark Served')})`), false)
    assert.equal(await js(`window.fixtureRequests.every(r=>r.path==='/api/orders/active')`), true)
    assert.equal(await js(`document.querySelector('[data-order-row="cancelled"] button[aria-controls]').ariaLabel.endsWith('Cancelled')`), true)
    await click(`Array.from(document.querySelectorAll('[data-orders-tabs] button')).find(b=>b.textContent.startsWith('Cancelled'))`)
    assert.equal(await js(`document.querySelectorAll('[data-session-card]').length`), 1)
    assert.equal(await status('Served'), true) // whole mixed-status sitting stays expanded
    await cdp('Page.reload')
    await wait(() => status('Served'))
    assert.match(await text('active', '[data-order-row="active"]'), /KOT 1 · Half · No paneer/)
    await js(`sessionStorage.setItem('inline-order','{"status":"PREPARING"}')`)
    await cdp('Page.reload')
    await wait(() => status('Preparing'))
    await click(button('Mark Ready'))
    await js(`window.fixtureRespond('conflict')`)
    await wait(() => status('Ready'))
    await js(`sessionStorage.setItem('inline-order','{"status":"PREPARING"}')`)
    await cdp('Page.reload')
    await wait(() => status('Preparing'))
    await click(button('Mark Ready'))
    await js(`window.fixtureRespond('concurrent')`)
    await wait(() => status('Served'))
    await js(`sessionStorage.setItem('inline-order','{"status":"PENDING"}')`)
    await cdp('Page.navigate', {url:base+'&restricted'})
    await wait(() => status('Pending'))
    assert.equal(await js(`Boolean(${button('Start Preparing')})`), false)
    console.log('PASS inline order flow, same-order-only writes, permissions, duplicate taps, failure, conflict readback, out-of-order confirmation, KOT refresh, counts and details')
  } else {
  assert.deepEqual(await openMenu(), [['View Order Details',false],['Add Items',false],['View Bill',true],['Print Receipt',true],['Cancel Order',false],['Refund Full Invoice',true]])
  await click(textTarget('[role=menuitem]', 'View Order Details'))
  await inDialog('Billing Summary')
  assert.equal(await js(`Array.from(document.querySelectorAll('[role=dialog] button')).every(b=>b.innerText.trim()==='Close')`), true)
  await closeDialog()
  await openMenu()
  await click(textTarget('[role=menuitem]', 'Add Items'))
  await inDialog('Additional Subtotal')
  for (const width of [375, 820, 1280]) {
    await cdp('Emulation.setDeviceMetricsOverride', {width,height:812,deviceScaleFactor:1,mobile:width < 768})
    await wait(() => js(`(() => {
      if (innerWidth !== ${width}) return false;
      const dialog=document.querySelector('[role=dialog]');
      const menu=dialog.querySelector('input[placeholder^="Search dishes"]').getBoundingClientRect();
      const cart=[...dialog.querySelectorAll('h4')].find(h=>h.textContent==='New Items').getBoundingClientRect();
      return dialog.scrollWidth <= dialog.clientWidth + 1 && (${width} < 768 ? cart.top > menu.bottom : cart.left >= menu.right && Math.abs(cart.top-menu.top) < 32);
    })()`))
  }
  await cdp('Emulation.setDeviceMetricsOverride', {width:375,height:812,deviceScaleFactor:1,mobile:true})
  // Seed one cart line through the existing menu control. The following native
  // click still verifies that the confirmation control is reachable on mobile.
  await js(`document.querySelector('[role=dialog] button[aria-label="Add Ice Cream to cart"]').click()`)
  await wait(() => js(`!${textTarget('[role=dialog] button', 'Confirm & Add Items')}?.disabled`))
  await click(textTarget('[role=dialog] button', 'Confirm & Add Items'))
  await wait(() => js(`window.fixtureRequests.some(r=>r.path==='/api/orders')`))
  const orderRequest = await js(`window.fixtureRequests.find(r=>r.path==='/api/orders').body`)
  assert.equal(orderRequest.tableSessionId, 'active-session')
  assert.equal(orderRequest.tableId, 'table')
  assert.ok(orderRequest.idempotencyKey)
  assert.equal(orderRequest.items[0].quantity, 1)
  await wait(() => js(`!document.querySelector('[role=dialog]')`))
  await openMenu()
  await click(textTarget('[role=menuitem]', 'Cancel Order'))
  await inDialog('Cancellation Reason')
  await click(`document.querySelector('[role=dialog] button[aria-pressed="false"]')`)
  await click(textTarget('[role=dialog] button', 'Confirm Cancellation'))
  await wait(() => js(`window.fixtureRequests.some(r=>r.path==='/api/orders/active/cancel') && !document.querySelector('[role=dialog]')`))
  assert.deepEqual(await openMenu('paid'), [['View Order Details',false],['View Bill',false],['Print Receipt',false],['Refund Full Invoice',false]])
  await click(textTarget('[role=menuitem]', 'Print Receipt'))
  await wait(() => js(`document.querySelector('iframe[title="Thermal receipt preview"]')?.srcdoc.includes('INV-747')`))
  assert.equal(await js(`document.querySelector('iframe').srcdoc.includes('FIXTURE-FSSAI') && document.querySelector('iframe').srcdoc.includes('restrofi.in')`), true)
  await closeDialog()
  await openMenu('paid')
  await click(textTarget('[role=menuitem]', 'Refund Full Invoice'))
  await inDialog('Full refundable amount')
  await js(`sessionStorage.setItem('drop-refund-reserve','1')`)
  await click(`document.querySelector('[role=dialog] textarea')`)
  await cdp('Input.insertText', {text:'Fixture return'})
  await click(textTarget('[role=dialog] button', 'Reserve Full Refund'))
  await inDialog('I handed the full cash amount back')
  assert.equal(await js(`window.fixtureRequests.filter(r=>r.path==='/api/bill/refund').length`), 1)
  const original = await js(`window.fixtureRequests.find(r=>r.path==='/api/bill/refund').body.attemptKey`)
  await closeDialog()
  await openMenu('paid')
  await click(textTarget('[role=menuitem]', 'Resume Refund'))
  await inDialog('I handed the full cash amount back')
  await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/?other-operator` })
  await wait(() => js(`Boolean(document.querySelector('[data-session-card="paid-session"] button[aria-label="More session actions"]'))`))
  const otherMenu = await openMenu('paid')
  assert.deepEqual(otherMenu.at(-1), ['Refund Full Invoice', true])
  await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/?resumed` })
  await wait(() => js(`Boolean(document.querySelector('[data-session-card="paid-session"] button[aria-label="More session actions"]'))`))
  await wait(async () => {
    const menu = await openMenu('paid')
    if (menu.at(-1)?.[0]==='Resume Refund') return true
    for (const type of ['keyDown','keyUp']) await cdp('Input.dispatchKeyEvent', {type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27})
    return false
  })
  await click(textTarget('[role=menuitem]', 'Resume Refund'))
  await inDialog('I handed the full cash amount back')
  // A separate authorized client sees the same server ledger, without client storage.
  const observerTarget = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(`http://127.0.0.1:${addr.port}/?other-operator`)}`, {method:'PUT'})).json()
  const observer = new WebSocket(observerTarget.webSocketDebuggerUrl)
  await new Promise<void>((resolve,reject) => { observer.onopen = () => resolve(); observer.onerror = reject })
  let observerId = 0
  const observerJS = (expression: string) => new Promise<unknown>(resolve => {
    observer.onmessage = e => { const r = JSON.parse(String(e.data)); if (r.id === observerId) resolve(r.result?.result?.value) }
    observer.send(JSON.stringify({id:++observerId,method:'Runtime.evaluate',params:{expression,returnByValue:true}}))
  })
  await wait(() => observerJS(`document.querySelector('[data-session-card="paid-session"] [aria-label="Bill totals"]')?.innerText.includes('Paid')`))
  await cdp('Page.bringToFront')
  assert.equal(await js(`Array.from(document.querySelectorAll('[role=dialog] button')).find(x=>x.innerText.includes('Confirm Full Refund')).disabled`), true)
  await click(`document.querySelector('[role=dialog] input[type=checkbox]')`)
  await js(`sessionStorage.setItem('drop-refund-confirm','1')`)
  await click(`Array.from(document.querySelectorAll('[role=dialog] button')).find(x=>x.innerText.includes('Confirm Full Refund'))`)
  await wait(() => js(`document.querySelector('[data-session-card="paid-session"]').innerText.includes('Refund Completed')`))
  const refundWrites = await js(`window.fixtureRequests.filter(r=>r.path==='/api/bill/refund').map(r=>r.body)`)
  assert.equal(refundWrites.length, 1)
  assert.equal(refundWrites[0].step, 'confirm')
  assert.equal(refundWrites[0].attemptKey, original)
  // Foreground reconciliation must advance the observer's previously cached
  // pending state without reopening the card or navigating the page.
  await fetch(`http://127.0.0.1:${port}/json/activate/${observerTarget.id}`)
  await wait(() => observerJS(`document.querySelector('[data-session-card="paid-session"]')?.innerText.includes('Refund Completed')`))
  observer.close()
  await cdp('Page.bringToFront')
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true)
  await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/?restricted` })
  await wait(() => js(`document.querySelectorAll('[data-session-card]').length===4`))
  assert.deepEqual(await openMenu(), [['View Order Details',false],['View Bill',true],['Print Receipt',true]])
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await cdp('Page.navigate', { url: `http://127.0.0.1:${addr.port}/?desktop` })
  await wait(() => js(`document.querySelectorAll('[data-session-card]').length===4 && document.body?.innerText.includes('Refund Completed')`))
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true)
  assert.deepEqual(await openMenu('refunded'), [['View Order Details',false],['View Bill',false],['Print Receipt',false],['Refund Full Invoice',true]])
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await wait(() => js(`!document.querySelector('[role=menu]')`))
  await js('window.addMixedRefundTicket()')
  await openMenu('paid')
  assert.equal(await js(`${textTarget('[role=menuitem]', 'No verified refund for cancelled items')}?.hasAttribute('data-disabled')`), true)
  assert.equal(await js(`Boolean(${textTarget('[role=menuitem]', 'Refund Full Invoice')})`), false)
  console.log('PASS Chromium 375px and 1280px: four states, permission and menu gates, read-only details, named Add Items and cancellation, invoice receipt preview, confirmed refund, no page overflow')
  }
  }
} finally {
  ws?.close(); chrome.kill(); server.close(); await rm(profile, { recursive: true, force: true }).catch(() => {})
}
