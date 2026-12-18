// Trạng thái đơn hàng từ Nhanh.vn (Open API v3, /order/list) cho dashboard Pancake POS.
//
// Quy tắc: Pancake POS là gốc (danh sách đơn, doanh số, kênh, Sale). Đội Sale nhập lại
// đơn sang Nhanh để xuất kho và giao hàng, nên trạng thái giao/hoàn chính xác nằm bên Nhanh.
// Mỗi đơn POS được nối với một đơn Nhanh theo số điện thoại khách + mã sản phẩm, rồi lấy
// trạng thái bên Nhanh (quy về mã trạng thái Pancake tương ứng). Đơn chỉ có trên Nhanh
// không được cộng vào dashboard. Việc nối làm ở api/pancake.mjs (attachNhanhStatus).
//
// Biến môi trường: NHANH_APP_ID, NHANH_BUSINESS_ID, NHANH_ACCESS_TOKEN.

const BASE='https://pos.open.nhanh.vn/v3.0';
const TZ_OFFSET='+07:00';
const CHUNK_DAYS=31;
const PAGE_SIZE=100;
const MAX_PAGES_PER_CHUNK=80;

const num=v=>{const n=Number(v??0);return Number.isFinite(n)?n:0};
const str=(v,f='')=>v==null?f:String(v);
export const addDays=(iso,n)=>{const d=new Date(iso+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};

export function nhanhCredentials(){
  const appId=(process.env.NHANH_APP_ID||'').trim();
  const businessId=(process.env.NHANH_BUSINESS_ID||'').trim();
  const accessToken=(process.env.NHANH_ACCESS_TOKEN||'').trim();
  return appId&&businessId&&accessToken?{appId,businessId,accessToken}:null;
}

// Số điện thoại → 9 số cuối, để "0912…", "+84912…", "84912…" so khớp được với nhau.
export function phoneKey(v){
  const d=String(v||'').replace(/\D/g,'');
  return d.length>=9?d.slice(-9):'';
}

// Trạng thái Nhanh → [mã trạng thái Pancake tương đương, tên trạng thái trên Nhanh].
// Mã Pancake: 0 Mới, 17 Chờ xác nhận, 1 Đã xác nhận, 11 Chờ hàng, 8 Đang đóng hàng,
// 9 Chờ chuyển hàng, 2 Đã gửi hàng, 3 Đã nhận, 4 Đang hoàn, 5 Đã hoàn, 15 Hoàn 1 phần, 6 Đã hủy.
export const NHANH_STATUS={
  54:[0,'Đơn mới'],
  55:[17,'Đang xác nhận'],
  57:[17,'Chờ khách xác nhận'],
  56:[1,'Đã xác nhận'],
  73:[1,'Đổi kho xuất hàng'],
  68:[11,'Hết hàng'],
  42:[8,'Đang đóng gói'],
  40:[9,'Đã đóng gói'],
  43:[9,'Chờ thu gom'],
  58:[9,'Hãng vận chuyển hủy đơn'],
  59:[2,'Đang chuyển'],
  60:[3,'Thành công'],
  61:[4,'Thất bại'],
  71:[4,'Đang chuyển hoàn'],
  74:[4,'Xác nhận hoàn'],
  72:[5,'Đã chuyển hoàn'],
  63:[6,'Khách hủy'],
  64:[6,'Hệ thống hủy']
};

// Loại đơn bán dùng để nối: 1 Giao hàng tận nhà, 2 Mua tại quầy, 3 Đặt trước, 12 Đổi sản phẩm.
// Loại 16 (Đơn hoàn một phần) trỏ về đơn gốc: đơn gốc được coi là hoàn 1 phần.
export const NHANH_SALE_TYPES=new Set([1,2,3,12]);
export const NHANH_PARTIAL_RETURN_TYPE=16;

async function call(creds,path,body,deadline){
  const remaining=deadline-Date.now();
  if(remaining<1500)throw new Error('Nhanh time budget exhausted');
  const url=new URL(BASE+path);
  url.searchParams.set('appId',creds.appId);
  url.searchParams.set('businessId',creds.businessId);
  const r=await fetch(url,{
    method:'POST',
    headers:{Authorization:creds.accessToken,'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify(body),
    signal:AbortSignal.timeout(Math.min(15000,remaining))
  });
  const text=await r.text();
  let json=null;try{json=JSON.parse(text)}catch{}
  if(!r.ok||!json||Number(json.code)!==1){
    const msg=json?[json.errorCode,Array.isArray(json.messages)?json.messages.join('; '):json.messages].filter(Boolean).join(' '):text.slice(0,160);
    throw new Error(`Nhanh ${path} ${r.status}: ${msg}`.slice(0,300));
  }
  return json;
}

// Đơn tạo trong [from, to] theo ngày Việt Nam, chia khúc ≤31 ngày như Nhanh yêu cầu.
export async function fetchNhanhOrders(from,to,deadline){
  const creds=nhanhCredentials();
  if(!creds)return {configured:false,rows:[],pages:0,truncated:false};
  const chunks=[];
  for(let start=from;start<=to;start=addDays(start,CHUNK_DAYS)){
    const end=addDays(start,CHUNK_DAYS-1);
    chunks.push({from:start,to:end<to?end:to});
  }
  const results=await Promise.all(chunks.map(async c=>{
    const rows=[];let next=null,pages=0;
    do{
      const body={
        filters:{
          createdAtFrom:Math.floor(Date.parse(c.from+'T00:00:00'+TZ_OFFSET)/1000),
          createdAtTo:Math.floor(Date.parse(c.to+'T23:59:59'+TZ_OFFSET)/1000)
        },
        paginator:{size:PAGE_SIZE},
        dataOptions:{}
      };
      if(next)body.paginator.next=next;
      const res=await call(creds,'/order/list',body,deadline);
      rows.push(...(Array.isArray(res.data)?res.data:[]));
      next=res?.paginator?.next||null;
      pages++;
    }while(next&&pages<MAX_PAGES_PER_CHUNK);
    return {rows,pages,truncated:!!next};
  }));
  const seen=new Set(),rows=[];
  for(const r of results)for(const o of r.rows){
    const id=str(o?.info?.id);
    if(id&&!seen.has(id)){seen.add(id);rows.push(o)}
  }
  return {configured:true,rows,pages:results.reduce((a,r)=>a+r.pages,0),truncated:results.some(r=>r.truncated)};
}

// Đơn Nhanh rút gọn để nối với đơn POS (không giữ tên, địa chỉ khách).
export function nhanhLinkRows(rows,sevenParentCode){
  const partialByOriginal=new Map();
  for(const raw of rows){
    if(num(raw?.info?.type)!==NHANH_PARTIAL_RETURN_TYPE)continue;
    const orig=str(raw?.info?.originalOrderId||raw?.info?.returnFromId);
    if(!orig)continue;
    const amount=(Array.isArray(raw.products)?raw.products:[]).reduce((a,p)=>a+Math.max(0,num(p.totalAmount)),0);
    partialByOriginal.set(orig,(partialByOriginal.get(orig)||0)+amount);
  }
  const out=[];
  for(const raw of rows){
    const info=raw?.info||{};
    const id=str(info.id);
    if(!id||!NHANH_SALE_TYPES.has(num(info.type)))continue;
    const phone=phoneKey(raw?.shippingAddress?.mobile);
    const createdMs=num(info.createdAt)*1000;
    if(!phone||!createdMs)continue;
    const products=Array.isArray(raw.products)?raw.products:[];
    const codes=new Set();
    for(const p of products){
      const c=sevenParentCode(p.parentCode)||sevenParentCode(p.code)||sevenParentCode(p.name);
      if(c)codes.add(c);
    }
    out.push({
      id,phone,createdMs,codes,
      status:num(info.status),
      amount:products.reduce((a,p)=>a+Math.max(0,num(p.totalAmount)),0),
      partialReturnAmount:partialByOriginal.get(id)||0
    });
  }
  return out;
}
