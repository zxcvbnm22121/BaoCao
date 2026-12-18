// Đơn hàng Nhanh.vn (Open API v3, /order/list) chuẩn hoá về đúng định dạng đơn
// Pancake mà dashboard đang dùng, để cộng thêm vào các mục sẵn có.
//
// Phần lớn đơn Nhanh của đội Sale Online là đơn Pancake được nhập lại để xuất kho
// showroom. Vì vậy api/pancake.mjs chỉ cộng những đơn Nhanh KHÔNG trùng đơn Pancake
// (cùng số điện thoại khách trong khoảng 10 ngày trước đến 1 ngày sau). Hàm ở đây
// chỉ lấy và chuẩn hoá; việc chống trùng làm ở api/pancake.mjs.
//
// Biến môi trường: NHANH_APP_ID, NHANH_BUSINESS_ID, NHANH_ACCESS_TOKEN.

const BASE='https://pos.open.nhanh.vn/v3.0';
const TZ_OFFSET='+07:00';
const CHUNK_DAYS=31;
const PAGE_SIZE=100;
const MAX_PAGES_PER_CHUNK=80;

const num=v=>{const n=Number(v??0);return Number.isFinite(n)?n:0};
const str=(v,f='')=>v==null?f:String(v);
const addDays=(iso,n)=>{const d=new Date(iso+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};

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

// Trạng thái Nhanh → trạng thái dashboard (cùng nhóm với Pancake).
const STATUS={
  40:['TREO','Đã đóng gói'],42:['TREO','Đang đóng gói'],43:['TREO','Chờ thu gom'],
  54:['TREO','Đơn mới'],55:['TREO','Đang xác nhận'],56:['TREO','Đã xác nhận'],57:['TREO','Chờ khách xác nhận'],
  58:['TREO','Hãng vận chuyển hủy đơn'],68:['TREO','Hết hàng'],73:['TREO','Đổi kho xuất hàng'],
  59:['DANG_GIAO','Đang chuyển'],
  60:['THANH_CONG','Thành công'],
  61:['HOAN','Thất bại'],71:['HOAN','Đang chuyển hoàn'],72:['HOAN','Đã chuyển hoàn'],74:['HOAN','Xác nhận hoàn'],
  63:['HUY','Khách hủy'],64:['HUY','Hệ thống hủy']
};
const REASON={1:'Đặt nhầm sản phẩm',2:'Phí vận chuyển cao',3:'Không muốn chuyển khoản',4:'Đơn trùng',5:'Không gọi được khách',6:'Hết hàng',8:'Chờ chuyển khoản',9:'Khách không thích sản phẩm',10:'Khách không hài lòng về nhân viên vận chuyển',11:'Giao hàng chậm',12:'Đã mua sản phẩm tại cửa hàng',14:'Sai địa chỉ người nhận',16:'Khách không muốn mua nữa',18:'Lý do khác',30:'Sai giá sản phẩm',35:'Khách đi vắng'};

// Loại đơn: 1 Giao hàng tận nhà, 2 Mua tại quầy, 3 Đặt trước, 12 Đổi sản phẩm được tính.
// 5 Đổi quà, 10 Báo giá, 14 Khách trả lại hàng, 15 Chuyển kho, 17 Đền bù không phải đơn bán.
// 16 Đơn hoàn một phần được trừ vào đơn gốc (xem applyPartialReturns).
const SALE_TYPES=new Set([1,2,3,12]);

// Kênh theo "Nguồn đơn hàng" trên Nhanh (VD "OL - Livestream", "OL- ZALO", "OL - Website",
// "OL - SevenAM Thời Trang Công Sở" = page Facebook, "Đặt cọc SR", "SR - CSKH").
export function mapNhanhChannel(trafficSource,saleChannel,type){
  const s=str(trafficSource).toLowerCase(),sc=num(saleChannel);
  if(/live/.test(s))return'Livestream';
  if(/zalo/.test(s)||sc===49||sc===52)return'Zalo';
  if(/shopee/.test(s)||sc===42||sc===50)return'Shopee';
  if(/tiktok/.test(s)||sc===48)return'TikTok Shop';
  if(/lazada/.test(s)||sc===41||sc===51)return'Lazada';
  if(/website|\bweb\b/.test(s)||sc===2)return'Website';
  if(/^\s*sr\b|showroom|cọc\s*sr|thu ngân/.test(s)||num(type)===2)return'Showroom/POS';
  if(/^\s*ol\b|facebook|\bfb\b|page|sevenam/.test(s)||sc===20||sc===21)return'Facebook Ads';
  return'Khác';
}

// Nhân viên Sale Online trên Nhanh → tên Sale trên Pancake (theo nhóm của dashboard).
const STAFF_RULES=[
  [/hoàng linh|\blinh\b.*\bol\b|linh live/,'Linh Live'],
  [/mai hương|\bhương\b.*\bol\b|hương sol/,'Hương SOL'],
  [/doãn thị thu|\bthu\b.*\bol\b|thu\s*-?\s*sol/,'Thu SOL'],
  [/trần thị diễm|\bdiễm\b.*\bol\b|diễm sol/,'Diễm SOL']
];
export function mapNhanhStaff(name){
  const raw=str(name).replace(/\s+/g,' ').trim();
  if(!raw)return'';
  const n=raw.normalize('NFC').toLowerCase().replace(/[_-]/g,' ');
  for(const [re,target] of STAFF_RULES)if(re.test(n))return target;
  return raw;
}

function productLines(raw,status,sevenParentCode){
  const list=Array.isArray(raw?.products)?raw.products:[];
  return list.map(p=>{
    const quantity=Math.max(0,num(p.quantity));
    if(!quantity)return null;
    const productCode=sevenParentCode(p.parentCode)||sevenParentCode(p.code)||sevenParentCode(p.name)||sevenParentCode(p.parentName)||'';
    const lineNet=Math.max(0,num(p.totalAmount));
    const partialReturn=num(p.partialDelivery?.returnQuantity);
    const returnedQuantity=status==='HOAN'?quantity:Math.min(quantity,Math.max(0,partialReturn));
    const image=str(p.image).trim();
    return{
      sku:str(p.code).trim(),
      productCode,
      displayCode:productCode||'',
      name:str(p.name||p.parentName).trim()||productCode||'Chưa rõ sản phẩm',
      imageUrl:/^https?:\/\//i.test(image)?image:'',
      productId:str(p.productId).trim(),
      variationId:str(p.id||p.orderProductId||p.productId).trim(),
      quantity,
      returnedQuantity,
      unitPrice:lineNet/quantity
    };
  }).filter(Boolean);
}

// Một đơn Nhanh → một đơn cùng định dạng với normalize() của api/pancake.mjs.
// Trả về null với loại đơn không phải đơn bán.
export function normalizeNhanhOrder(raw,{sevenParentCode,dateKey}){
  const info=raw?.info||{},channel=raw?.channel||{},payment=raw?.payment||{};
  const id=str(info.id).trim();
  const type=num(info.type);
  if(!id||!SALE_TYPES.has(type))return null;
  const createdSec=num(info.createdAt);
  if(!createdSec)return null;
  const dt=new Date(createdSec*1000);
  const statusCode=num(info.status);
  const [status,statusName]=STATUS[statusCode]||['TREO','Trạng thái '+statusCode];
  const products=productLines(raw,status,sevenParentCode);
  const netAmount=Math.round((Array.isArray(raw.products)?raw.products:[]).reduce((a,p)=>a+Math.max(0,num(p.totalAmount)),0));
  const listAmount=Math.round((Array.isArray(raw.products)?raw.products:[]).reduce((a,p)=>a+Math.max(0,num(p.price))*Math.max(0,num(p.quantity)),0));
  const grossAmount=Math.max(netAmount,listAmount);
  const codAmount=Math.max(0,num(payment.codAmount));
  const prepaidAmount=Math.max(0,num(payment.transfer?.amount)+num(payment.deposit?.amount)+num(payment.credit?.amount)+num(payment.usedPoints?.amount));
  const trafficSource=str(channel.trafficSource).trim();
  const chan=mapNhanhChannel(trafficSource,channel.saleChannel,type);
  const excludedStatus=status==='HUY';
  const excludedExchangeSource=type===12||/đổi/i.test(trafficSource);
  const excludedCskhSource=/cskh/i.test(trafficSource);
  const successfulAmount=status==='THANH_CONG'?netAmount:0;
  const returnedAmount=status==='HOAN'?netAmount:0;
  const reasonCode=num(info.reason);
  return{
    orderCode:'NH'+id,
    createdAt:dt.toISOString(),
    createdDate:dateKey(dt),
    salesStaff:mapNhanhStaff(info.saleName)||mapNhanhStaff(info.createdByName)||'Chưa gán',
    channel:chan,
    sourceName:trafficSource?'Nhanh · '+trafficSource:'Nhanh.vn',
    pageName:trafficSource?'Nhanh · '+trafficSource:'',
    pageUsername:'',
    pageId:'',
    status,statusCode,statusName,
    returnedReasonName:(status==='HOAN'||status==='HUY')&&reasonCode?str(REASON[reasonCode]||''):'',
    returnedReasonCode:reasonCode?String(reasonCode):'',
    products,
    partialReturnProductDetailMissing:false,
    grossAmount,netAmount,discountAmount:Math.max(0,grossAmount-netAmount),codAmount,prepaidAmount,
    totalAmount:netAmount,successfulAmount,returnedAmount,isPartialReturn:false,
    excludedStatus,excludedExchangeSource,excludedCskhSource,
    excludedFromDefaultReport:excludedStatus||excludedExchangeSource||excludedCskhSource,
    dataSource:'NHANH',
    nhanhOrderId:id,
    nhanhType:type,
    depotId:str(info.depotId),
    customerPhoneKey:phoneKey(raw?.shippingAddress?.mobile)
  };
}

// "Đơn hoàn một phần" (loại 16) là phiếu riêng trỏ về đơn gốc: trừ phần hoàn vào đơn gốc.
export function applyPartialReturns(orders,rawRows){
  const byId=new Map(orders.map(o=>[o.nhanhOrderId,o]));
  for(const raw of rawRows){
    if(num(raw?.info?.type)!==16)continue;
    const orig=byId.get(str(raw?.info?.originalOrderId||raw?.info?.returnFromId));
    if(!orig)continue;
    const amount=(Array.isArray(raw.products)?raw.products:[]).reduce((a,p)=>a+Math.max(0,num(p.totalAmount)),0);
    if(amount<=0)continue;
    orig.isPartialReturn=true;
    orig.returnedAmount=Math.min(orig.netAmount,orig.returnedAmount+Math.round(amount));
    if(orig.status==='THANH_CONG'||orig.successfulAmount>0)orig.successfulAmount=Math.max(0,orig.netAmount-orig.returnedAmount);
    for(const p of Array.isArray(raw.products)?raw.products:[]){
      const line=orig.products.find(x=>x.productId&&x.productId===str(p.productId));
      if(line)line.returnedQuantity=Math.min(line.quantity,line.returnedQuantity+Math.max(0,num(p.quantity)));
    }
  }
  return orders;
}
