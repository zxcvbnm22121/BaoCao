// /api/nhanh: kiểm tra kết nối Nhanh.vn và (khi token có quyền) doanh thu hóa đơn bán lẻ.
// Đơn hàng Nhanh.vn được cộng vào dashboard qua /api/pancake (xem lib/nhanh-orders.mjs).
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
