// /api/nhanh: doanh thu showroom từ Nhanh.vn (hóa đơn bán lẻ, Open API v3).
//
//   GET  /api/nhanh           Kiểm tra đã cấu hình biến môi trường chưa. Không trả số liệu.
//   GET  /api/nhanh?check=1   Gọi thử Nhanh.vn (danh sách kho, hóa đơn bán lẻ hôm nay, đơn hàng),
//                             chỉ trả ok / mã lỗi, không trả số liệu kinh doanh.
//   POST /api/nhanh {from,to} Header X-Dashboard-Password. Trả số liệu tổng hợp cho dashboard:
//                             tổng, theo showroom (kho), theo nhân viên bán, theo ngày.
//
// Biến môi trường (Vercel > Settings > Environment Variables, Production):
//   NHANH_APP_ID, NHANH_BUSINESS_ID, NHANH_ACCESS_TOKEN  Thông tin app trên open.nhanh.vn
//   DASHBOARD_PASSWORD                                   Mật khẩu dashboard (dùng chung với /api/pancake)
//   ALLOWED_ORIGIN                                       Tuỳ chọn, mặc định GitHub Pages của dashboard

const APP_ID=(process.env.NHANH_APP_ID||'').trim();
const BUSINESS_ID=(process.env.NHANH_BUSINESS_ID||'').trim();
const ACCESS_TOKEN=(process.env.NHANH_ACCESS_TOKEN||'').trim();
const DASHBOARD_PASSWORD=(process.env.DASHBOARD_PASSWORD||'').trim();
const ALLOWED_ORIGIN=(process.env.ALLOWED_ORIGIN||'https://zxcvbnm22121.github.io').replace(/\/$/,'');

const BASE='https://pos.open.nhanh.vn/v3.0';
const TZ='Asia/Ho_Chi_Minh';
const CHUNK_DAYS=30;        // Nhanh chỉ cho lấy hóa đơn trong khoảng tối đa 31 ngày mỗi lần
const MAX_RANGE_DAYS=93;    // Tối đa 3 tháng mỗi lần xem
const PAGE_SIZE=100;
const MAX_PAGES=300;

const dateKey=(d=new Date())=>new Intl.DateTimeFormat('en-CA',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'}).format(d);
const num=v=>{const n=Number(v??0);return Number.isFinite(n)?n:0};
const str=(v,f='')=>v==null?f:String(v);
const validDay=s=>/^\d{4}-\d{2}-\d{2}$/.test(String(s||''))&&Number.isFinite(Date.parse(s+'T00:00:00Z'));
const addDays=(iso,n)=>{const d=new Date(iso+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
const dayDiff=(a,b)=>Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/86400000);

function missingEnv(){
  const out=[];
  if(!APP_ID)out.push('NHANH_APP_ID');
  if(!BUSINESS_ID)out.push('NHANH_BUSINESS_ID');
  if(!ACCESS_TOKEN)out.push('NHANH_ACCESS_TOKEN');
  return out;
}

function secureEqual(a,b){
  const x=new TextEncoder().encode(String(a||'')),y=new TextEncoder().encode(String(b||''));
  if(x.length!==y.length)return false;
  let diff=0;for(let i=0;i<x.length;i++)diff|=x[i]^y[i];
  return diff===0;
}

class NhanhError extends Error{
  constructor(path,status,json){
    const msg=Array.isArray(json?.messages)?json.messages.join('; '):str(json?.messages||json?.message||'');
    super(`Nhanh ${path}${status?` HTTP ${status}`:''}${json?.errorCode?` [${json.errorCode}]`:''}${msg?`: ${msg}`:''}`.slice(0,400));
    this.path=path;
    this.status=status||null;
    this.errorCode=json?.errorCode??null;
    this.nhanhMessage=msg.slice(0,300);
  }
  toPublic(){return {path:this.path,status:this.status,errorCode:this.errorCode,message:this.nhanhMessage||this.message}}
}

async function api(path,body={}){
  const url=new URL(BASE+path);
  url.searchParams.set('appId',APP_ID);
  url.searchParams.set('businessId',BUSINESS_ID);
  const r=await fetch(url,{
    method:'POST',
    headers:{Authorization:ACCESS_TOKEN,'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify(body),
    signal:AbortSignal.timeout(20000)
  });
  const text=await r.text();
  let json=null;try{json=JSON.parse(text)}catch{}
  if(!r.ok)throw new NhanhError(path,r.status,json||{messages:text.slice(0,200)});
  if(!json||Number(json.code)!==1)throw new NhanhError(path,0,json||{messages:text.slice(0,200)});
  return json;
}

async function fetchDepots(){
  const rows=[];
  let next=null,guard=0;
  do{
    const body={filters:{ids:[]},paginator:{size:PAGE_SIZE}};
    if(next)body.paginator.next=next;
    const res=await api('/business/depot',body);
    rows.push(...(Array.isArray(res.data)?res.data:[]));
    next=res?.paginator?.next||null;
  }while(next&&++guard<50);
  const seen=new Set();
  return rows
    .filter(x=>x&&x.id!=null&&!seen.has(String(x.id))&&seen.add(String(x.id)))
    .map(x=>({id:String(x.id),code:str(x.code),name:str(x.name,'Kho '+x.id)}));
}

function normalizeBill(raw){
  const payment=raw.payment||{},products=Array.isArray(raw.products)?raw.products:[];
  const amount=num(payment.amount),discount=num(payment.discount);
  return {
    id:String(raw.id),
    depotId:String(raw.depotId??''),
    date:str(raw.date).slice(0,10),
    saleName:str(raw.sale?.name,'Chưa gán').trim()||'Chưa gán',
    amount,
    discount,
    productQty:products.reduce((a,p)=>a+num(p.quantity),0),
    returnAmount:num(payment.returnAmount),
    cash:num(payment.cash?.amount),
    transfer:num(payment.transfer?.amount),
    credit:num(payment.credit?.amount),
    installment:num(payment.installment?.amount)
  };
}

async function fetchRetailBills(fromDate,toDate,{maxPages=MAX_PAGES}={}){
  const rows=[];
  let next=null,pages=0;
  do{
    const body={filters:{fromDate,toDate},paginator:{size:PAGE_SIZE},dataOptions:{}};
    if(next)body.paginator.next=next;
    const res=await api('/bill/retail',body);
    const data=Array.isArray(res.data)?res.data:[];
    rows.push(...data.map(normalizeBill));
    next=res?.paginator?.next||null;
    pages++;
  }while(next&&pages<maxPages);
  return {rows,pages,truncated:!!next};
}

function chunkRange(from,to){
  const out=[];
  for(let start=from;start<=to;start=addDays(start,CHUNK_DAYS)){
    const end=addDays(start,CHUNK_DAYS-1);
    out.push({from:start,to:end<to?end:to});
  }
  return out;
}

function aggregate(bills,depots,from,to,extra={}){
  const depotName=new Map(depots.map(d=>[d.id,d]));
  const seen=new Set(),list=[];
  for(const b of bills){if(!seen.has(b.id)){seen.add(b.id);list.push(b)}}

  const sum=(arr,k)=>arr.reduce((a,x)=>a+num(x[k]),0);
  const revenue=sum(list,'amount');
  const group=(keyFn,labelFn)=>{
    const m=new Map();
    for(const b of list){
      const k=keyFn(b);
      const g=m.get(k)||{key:k,...labelFn(b),bills:0,revenue:0,qty:0,discount:0};
      g.bills++;g.revenue+=b.amount;g.qty+=b.productQty;g.discount+=b.discount;
      m.set(k,g);
    }
    return [...m.values()].map(g=>({...g,aov:g.bills?g.revenue/g.bills:0,share:revenue?g.revenue/revenue:0}));
  };

  const byDepot=group(b=>b.depotId||'?',b=>{
    const d=depotName.get(b.depotId);
    return {name:d?.name||(b.depotId?'Kho '+b.depotId:'Không rõ kho'),code:d?.code||''};
  }).sort((a,b)=>b.revenue-a.revenue);
  const bySale=group(b=>b.saleName,b=>({name:b.saleName})).sort((a,b)=>b.revenue-a.revenue);
  const byDay=group(b=>b.date||'?',b=>({date:b.date||'?'})).sort((a,b)=>String(a.key).localeCompare(String(b.key)));

  return {
    meta:{source:'NHANH',from,to,lastUpdated:new Date().toISOString(),bills:list.length,depots:depots.length,...extra},
    summary:{
      revenue,
      bills:list.length,
      aov:list.length?revenue/list.length:0,
      qty:sum(list,'productQty'),
      discount:sum(list,'discount'),
      returnAmount:sum(list,'returnAmount'),
      cash:sum(list,'cash'),
      transfer:sum(list,'transfer'),
      credit:sum(list,'credit'),
      installment:sum(list,'installment')
    },
    byDepot,
    bySale,
    byDay
  };
}

let depotCache={at:0,rows:null};
async function depotsCached(){
  if(depotCache.rows&&Date.now()-depotCache.at<10*60*1000)return depotCache.rows;
  const rows=await fetchDepots();
  depotCache={at:Date.now(),rows};
  return rows;
}

const rangeCache=new Map();
async function loadRange(from,to){
  const today=dateKey(),key=from+'|'+to,hit=rangeCache.get(key);
  const maxAge=to<today?5*60*1000:30*1000;
  if(hit&&Date.now()-hit.at<maxAge)return {...hit.payload,meta:{...hit.payload.meta,cached:true}};

  const [depotRes,...chunkRes]=await Promise.allSettled([
    depotsCached(),
    ...chunkRange(from,to).map(c=>fetchRetailBills(c.from,c.to))
  ]);
  const failed=chunkRes.find(r=>r.status==='rejected');
  if(failed)throw failed.reason;
  const bills=chunkRes.flatMap(r=>r.value.rows);
  const truncated=chunkRes.some(r=>r.value.truncated);
  const depots=depotRes.status==='fulfilled'?depotRes.value:[];
  const extra={truncated};
  if(depotRes.status==='rejected'){
    extra.depotWarning='Không đọc được danh sách kho, đang hiện mã kho';
    console.warn('[nhanh] depot list failed:',depotRes.reason?.message||depotRes.reason);
  }
  const payload=aggregate(bills,depots,from,to,extra);
  rangeCache.set(key,{at:Date.now(),payload});
  if(rangeCache.size>40)rangeCache.delete(rangeCache.keys().next().value);
  return payload;
}

let checkCache={at:0,result:null};
async function runCheck(){
  if(checkCache.result&&Date.now()-checkCache.at<60*1000)return checkCache.result;
  const today=dateKey();
  const [depot,retail,order]=await Promise.allSettled([
    fetchDepots(),
    fetchRetailBills(today,today,{maxPages:1}),
    api('/order/list',{paginator:{size:1}})
  ]);
  const view=r=>r.status==='fulfilled'?{ok:true}:{ok:false,error:r.reason instanceof NhanhError?r.reason.toPublic():{message:String(r.reason?.message||r.reason).slice(0,300)}};
  const result={checkedAt:new Date().toISOString(),depot:view(depot),retail:view(retail),order:view(order)};
  checkCache={at:Date.now(),result};
  return result;
}

// ---------- Tạm thời: khảo sát đơn hàng Nhanh.vn để đấu nối vào dashboard ----------
// GET /api/nhanh?inspect=1 chỉ ghi số đếm tổng hợp vào runtime log của Vercel
// (không có SĐT, tên khách, số tiền từng đơn) và trả về {logged:true}.
const getPath=(o,path)=>String(path).split('|').map(p=>p.split('.').reduce((a,k)=>a&&typeof a==='object'?a[k]:undefined,o)).find(v=>v!==undefined&&v!==null&&v!=='');
const phoneKey=v=>{const d=String(v||'').replace(/\D/g,'');return d.length>=9?d.slice(-9):''};
function countBy(list,fn,top=20){
  const m=new Map();
  for(const x of list){const k=String(fn(x)??'∅');m.set(k,(m.get(k)||0)+1)}
  return Object.fromEntries([...m.entries()].sort((a,b)=>b[1]-a[1]).slice(0,top));
}
async function fetchNhanhOrdersWindow(fromTs,toTs,maxPages=15){
  const rows=[];let next=null,pages=0;
  do{
    const body={filters:{createdAtFrom:fromTs,createdAtTo:toTs},paginator:{size:100},dataOptions:{marketing:1}};
    if(next)body.paginator.next=next;
    const res=await api('/order/list',body);
    rows.push(...(Array.isArray(res.data)?res.data:[]));
    next=res?.paginator?.next||null;pages++;
  }while(next&&pages<maxPages);
  return {rows,pages,truncated:!!next};
}
async function fetchPancakeWindow(fromDay,toDay){
  const key=(process.env.PANCAKE_API_KEY||'').trim();
  if(!key)return {error:'no PANCAKE_API_KEY'};
  let shop=(process.env.PANCAKE_SHOP_ID||'').trim();
  if(!shop){
    const r=await fetch(`https://pos.pages.fm/api/v1/shops?api_key=${encodeURIComponent(key)}`,{signal:AbortSignal.timeout(15000)});
    const j=await r.json();const shops=Array.isArray(j.shops)?j.shops:Array.isArray(j.data)?j.data:[];
    shop=String(shops[0]?.id||'');
  }
  const rows=[];
  for(let page=1;page<=10;page++){
    const url=new URL(`https://pos.pages.fm/api/v1/shops/${encodeURIComponent(shop)}/orders`);
    url.searchParams.set('api_key',key);
    url.searchParams.set('updateStatus','inserted_at');
    url.searchParams.set('startDateTime',String(Math.floor(Date.parse(fromDay+'T00:00:00+07:00')/1000)));
    url.searchParams.set('endDateTime',String(Math.floor(Date.parse(toDay+'T23:59:59+07:00')/1000)));
    url.searchParams.set('page_number',String(page));
    url.searchParams.set('page_size','500');
    const r=await fetch(url,{signal:AbortSignal.timeout(15000)});
    const j=await r.json();
    const data=Array.isArray(j.data)?j.data:[];
    rows.push(...data);
    const total=Number(getPath(j,'total_pages|pagination.total_pages'))||0;
    if(!data.length||(total&&page>=total))break;
  }
  return {rows};
}
let inspectAt=0;
async function runInspect(){
  if(Date.now()-inspectAt<60000)return {skipped:'rate'};
  inspectAt=Date.now();
  const today=dateKey(),from=addDays(today,-2);
  const fromTs=Math.floor(Date.parse(from+'T00:00:00+07:00')/1000),toTs=Math.floor(Date.now()/1000);
  const [nh,pc]=await Promise.allSettled([fetchNhanhOrdersWindow(fromTs,toTs),fetchPancakeWindow(addDays(today,-9),today)]);
  const out={window:`${from}..${today}`};
  if(nh.status==='rejected'){out.nhanhError=String(nh.reason?.message||nh.reason);console.log('[nhanh-inspect]',JSON.stringify(out));return out}
  const orders=nh.value.rows;
  const P=o=>Array.isArray(o.products)?o.products:[];
  out.nhanh={
    count:orders.length,pages:nh.value.pages,truncated:nh.value.truncated,
    topKeys:{info:Object.keys(orders[0]?.info||{}),channel:Object.keys(orders[0]?.channel||{}),payment:Object.keys(orders[0]?.payment||{}),carrier:Object.keys(orders[0]?.carrier||{}),product:Object.keys(P(orders[0]||{})[0]||{})},
    saleChannel:countBy(orders,o=>o.channel?.saleChannel),
    type:countBy(orders,o=>o.info?.type),
    status:countBy(orders,o=>o.info?.status),
    depotId:countBy(orders,o=>o.info?.depotId),
    trafficSource:countBy(orders,o=>o.channel?.trafficSource,25),
    hasPageId:orders.filter(o=>o.channel?.pageId).length,
    pageIdSample:countBy(orders.filter(o=>o.channel?.pageId),o=>o.channel.pageId,10),
    hasAppOrderId:orders.filter(o=>o.channel?.appOrderId).length,
    appOrderIdShape:countBy(orders.filter(o=>o.channel?.appOrderId),o=>String(o.channel.appOrderId).replace(/\d/g,'9').slice(0,16),8),
    shopName:countBy(orders,o=>o.channel?.shopName,10),
    domain:countBy(orders,o=>o.channel?.domain,10),
    utmSource:countBy(orders,o=>o.channel?.marketting?.utmSource??o.channel?.marketing?.utmSource,10),
    saleName:countBy(orders,o=>o.info?.saleName,15),
    createdByName:countBy(orders,o=>o.info?.createdByName,15),
    tags:countBy(orders.flatMap(o=>Array.isArray(o.info?.tags)?o.info.tags:[]),t=>t?.name,15),
    productCodeShape:countBy(orders.flatMap(P),p=>String(p.code||'').replace(/\d/g,'9').slice(0,14),10),
    productLines:orders.flatMap(P).length,
    sums:{
      productsTotalAmount:Math.round(orders.reduce((a,o)=>a+P(o).reduce((b,p)=>b+num(p.totalAmount),0),0)),
      productsPriceQty:Math.round(orders.reduce((a,o)=>a+P(o).reduce((b,p)=>b+num(p.price)*num(p.quantity),0),0)),
      orderDiscount:Math.round(orders.reduce((a,o)=>a+num(o.payment?.discount?.amount),0)),
      codAmount:Math.round(orders.reduce((a,o)=>a+num(o.payment?.codAmount),0)),
      transfer:Math.round(orders.reduce((a,o)=>a+num(o.payment?.transfer?.amount),0)),
      deposit:Math.round(orders.reduce((a,o)=>a+num(o.payment?.deposit?.amount),0)),
      customerShipFee:Math.round(orders.reduce((a,o)=>a+num(o.carrier?.customerShipFee),0))
    }
  };
  if(pc.status==='fulfilled'&&pc.value.rows){
    const praw=pc.value.rows;
    const phones=new Set(praw.map(r=>phoneKey(getPath(r,'bill_phone_number|shipping_address.phone_number|customer.phone_numbers.0|phone_number'))).filter(Boolean));
    const ids=new Set(praw.flatMap(r=>[getPath(r,'id'),getPath(r,'display_id'),getPath(r,'system_id')]).filter(Boolean).map(String));
    const codeRe=/[A-Z]\d{6}[A-Z]{1,3}/g;
    const pByPhone=new Map();
    for(const r of praw){
      const k=phoneKey(getPath(r,'bill_phone_number|shipping_address.phone_number|customer.phone_numbers.0|phone_number'));if(!k)continue;
      const codes=new Set(JSON.stringify(r.items||r.variations||r.order_items||[]).toUpperCase().match(codeRe)||[]);
      const created=String(getPath(r,'inserted_at|created_at')||'');
      const net=num(getPath(r,'total_price_after_sub_discount|total_price'));
      (pByPhone.get(k)||pByPhone.set(k,[]).get(k)).push({codes,created,net,gross:num(getPath(r,'total_price')),ship:num(getPath(r,'shipping_fee')),seller:String(getPath(r,'assigning_seller.name|seller.name|creator.name')||'')});
    }
    const nOrderNet=o=>(Array.isArray(o.products)?o.products:[]).reduce((a,p)=>a+num(p.totalAmount),0);
    const cls=orders.map(o=>{
      const k=phoneKey(o.shippingAddress?.mobile);const cand=k?pByPhone.get(k)||[]:[];
      const nCodes=new Set((Array.isArray(o.products)?o.products:[]).flatMap(p=>String(p.code||p.parentCode||'').toUpperCase().match(codeRe)||[]));
      const codeHit=cand.some(c=>[...nCodes].some(x=>c.codes.has(x)));
      const amtHit=cand.some(c=>c.net>0&&Math.abs(c.net-nOrderNet(o))<=Math.max(1000,c.net*0.02));
      return {o,phone:!!cand.length,codeHit,amtHit,noPhone:!k};
    });
    const un=cls.filter(c=>!c.phone);
    const near=(a,b)=>b>0&&Math.abs(a-b)<=Math.max(1000,b*0.01);
    const pairs=cls.filter(c=>c.phone).map(c=>{const k=phoneKey(c.o.shippingAddress?.mobile);const cands=pByPhone.get(k)||[];return {o:c.o,p:cands}});
    const formulas={
      productsTotal:o=>nOrderNet(o),
      productsTotalPlusShip:o=>nOrderNet(o)+num(o.carrier?.customerShipFee),
      paid:o=>num(o.payment?.codAmount)+num(o.payment?.transfer?.amount)+num(o.payment?.deposit?.amount)+num(o.payment?.credit?.amount)+num(o.payment?.usedPoints?.amount),
      priceQtyMinusDisc:o=>(Array.isArray(o.products)?o.products:[]).reduce((a,p)=>a+num(p.price)*num(p.quantity)-num(p.discountAmount),0)-num(o.payment?.discount?.amount)
    };
    const fit={};
    for(const [name,f] of Object.entries(formulas)){
      fit[name]={vsNet:pairs.filter(x=>x.p.some(c=>near(f(x.o),c.net))).length,vsGross:pairs.filter(x=>x.p.some(c=>near(f(x.o),c.gross))).length};
    }
    console.log('[nhanh-inspect:8]',JSON.stringify({pairs:pairs.length,fit,pancakeShipSum:Math.round(praw.reduce((a,r)=>a+num(getPath(r,'shipping_fee')),0))}));
    console.log('[nhanh-inspect:9]',JSON.stringify({pancakeSellers:countBy(praw,r=>getPath(r,'assigning_seller.name|seller.name|creator.name'),20),pancakeStatusByCode:countBy(praw,r=>getPath(r,'status'),20)}));
    out.match={phone:cls.filter(c=>c.phone).length,phoneAndCode:cls.filter(c=>c.codeHit).length,phoneAndAmount:cls.filter(c=>c.amtHit).length,phoneOnlyNoCodeNoAmt:cls.filter(c=>c.phone&&!c.codeHit&&!c.amtHit).length,nhanhNoPhone:cls.filter(c=>c.noPhone).length,
      unmatched:un.length,
      unmatchedBySource:countBy(un,c=>c.o.channel?.trafficSource),
      unmatchedBySale:countBy(un,c=>c.o.info?.saleName),
      unmatchedByType:countBy(un,c=>c.o.info?.type),
      unmatchedByStatus:countBy(un,c=>c.o.info?.status),
      unmatchedNet:Math.round(un.reduce((a,c)=>a+nOrderNet(c.o),0)),
      matchedNet:Math.round(cls.filter(c=>c.phone).reduce((a,c)=>a+nOrderNet(c.o),0)),
      matchedBySource:countBy(cls.filter(c=>c.phone),c=>c.o.channel?.trafficSource)};
    const byPhone=orders.filter(o=>phones.has(phoneKey(o.shippingAddress?.mobile)));
    const byAppId=orders.filter(o=>o.channel?.appOrderId&&ids.has(String(o.channel.appOrderId)));
    out.pancake={count:praw.length,withPhone:phones.size,
      sourceNames:countBy(praw,r=>getPath(r,'order_sources_name|order_source_name'),15),
      partnerFields:countBy(praw,r=>Object.keys(r).filter(k=>/nhanh|partner|third|external|sync/i.test(k)).join(',')||'none',5)};
    out.overlap={nhanhPhoneInPancake:byPhone.length,bySaleChannel:countBy(byPhone,o=>o.channel?.saleChannel),nhanhAppOrderIdIsPancakeId:byAppId.length};
  }else out.pancakeError=String(pc.reason?.message||pc.value?.error||pc.reason);
  const {topKeys,...nhRest}=out.nhanh||{};
  const {saleName,createdByName,tags,productCodeShape,sums,shopName,domain,utmSource,...nhCore}=nhRest;
  console.log('[nhanh-inspect:1]',JSON.stringify({window:out.window,...nhCore}));
  console.log('[nhanh-inspect:2]',JSON.stringify({saleName,createdByName,tags,shopName,domain,utmSource}));
  console.log('[nhanh-inspect:3]',JSON.stringify({productCodeShape,sums}));
  console.log('[nhanh-inspect:4]',JSON.stringify({pancake:out.pancake,overlap:out.overlap,pancakeError:out.pancakeError}));
  if(out.match){const {unmatchedBySource,unmatchedBySale,unmatchedByType,unmatchedByStatus,matchedBySource,...m}=out.match;
    console.log('[nhanh-inspect:5]',JSON.stringify(m));
    console.log('[nhanh-inspect:6]',JSON.stringify({unmatchedBySource,unmatchedByType,unmatchedByStatus}));
    console.log('[nhanh-inspect:7]',JSON.stringify({unmatchedBySale,matchedBySource}));}
  return {logged:true,count:orders.length};
}

function cors(req,res){
  const origin=req.headers.origin||'';
  res.setHeader('Access-Control-Allow-Origin',origin===ALLOWED_ORIGIN?origin:ALLOWED_ORIGIN);
  res.setHeader('Vary','Origin');
  res.setHeader('Access-Control-Allow-Headers','Content-Type,X-Dashboard-Password');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  res.setHeader('Cache-Control','no-store');
}

async function readBody(req){
  if(req.body&&typeof req.body==='object')return req.body;
  if(typeof req.body==='string')return JSON.parse(req.body||'{}');
  const chunks=[];
  for await(const c of req)chunks.push(c);
  const text=Buffer.concat(chunks).toString('utf8');
  return text?JSON.parse(text):{};
}

export default async function handler(req,res){
  cors(req,res);
  if(req.method==='OPTIONS')return res.status(204).end();
  const missing=missingEnv();

  if(req.method==='GET'||req.method==='HEAD'){
    if(req.query?.inspect!==undefined&&!missing.length){
      try{const r=await runInspect();return res.status(200).json({logged:!!r.logged,count:r.count??null,skipped:r.skipped||null})}
      catch(e){console.error('[nhanh-inspect] failed',e?.message||e);return res.status(200).json({logged:false,error:'inspect failed'})}
    }
    const out={ok:!missing.length,service:'nhanh',configured:!missing.length,missing};
    if(req.query?.check!==undefined&&!missing.length){
      out.checks=await runCheck();
      out.ok=out.checks.depot.ok&&out.checks.retail.ok;
    }
    return res.status(200).json(out);
  }
  if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});

  let body;
  try{body=await readBody(req)}catch{return res.status(400).json({error:'Dữ liệu gửi lên không hợp lệ'})}
  const supplied=req.headers['x-dashboard-password']||body?.password||'';
  if(!supplied)return res.status(401).json({error:'Cần mật khẩu dashboard'});
  if(!DASHBOARD_PASSWORD)return res.status(503).json({error:'Chưa cấu hình DASHBOARD_PASSWORD trên Vercel'});
  if(!secureEqual(supplied,DASHBOARD_PASSWORD))return res.status(401).json({error:'Sai mật khẩu dashboard'});
  if(missing.length)return res.status(503).json({error:'Chưa cấu hình Nhanh.vn trên Vercel',missing});

  const today=dateKey();
  const from=String(body?.from||today).trim(),to=String(body?.to||today).trim();
  if(!validDay(from)||!validDay(to)||from>to)return res.status(400).json({error:'Khoảng ngày không hợp lệ'});
  if(dayDiff(from,to)+1>MAX_RANGE_DAYS)return res.status(400).json({error:`Chỉ xem tối đa ${MAX_RANGE_DAYS} ngày mỗi lần`});

  const startedAt=Date.now();
  try{
    const payload=await loadRange(from,to);
    console.log(`[nhanh] ${from}→${to} bills=${payload.meta.bills} ${payload.meta.cached?'cache ':''}${Date.now()-startedAt}ms`);
    return res.status(200).json(payload);
  }catch(e){
    console.error(`[nhanh] ${from}→${to} failed after ${Date.now()-startedAt}ms:`,e?.message||e);
    const detail=e instanceof NhanhError?e.toPublic():null;
    return res.status(502).json({error:'Không tải được dữ liệu Nhanh.vn lúc này',detail});
  }
}
