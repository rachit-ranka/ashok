/* ============================================================
   AIOCD WRITER — copied VERBATIM from aiocd/app.html (lines 176-296).
   Do not edit here without making the same change in app.html;
   test/parity.test.js checks the two stay byte-identical.
   ============================================================ */
const MONTHS = {jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12'};

// Commercial round-half-up to 2 decimals, corrected for float error (e.g. 202.195 -> 202.20).
function round2(x){
  if(isNaN(x)) return 0;
  return Math.sign(x) * Math.round(Math.abs(x)*100 + 1e-6) / 100;
}
function n2(v){ // to fixed-2 numeric string
  const x = parseFloat(v); return isNaN(x) ? '0.00' : round2(x).toFixed(2);
}
// Rate formatter for PTR/PTS/MRP: keep the value's true precision (up to 4 dp, min 2 dp),
// so box->strip rates like 374.62/100 = 3.7462 are NOT rounded to 3.75.
function rateFmt(v){
  let x = parseFloat(v); if(isNaN(x)) x=0;
  let s = x.toFixed(4).replace(/0+$/,'');   // drop trailing zeros
  if(s.endsWith('.')) s=s.slice(0,-1);
  const dot = s.indexOf('.');
  if(dot<0) s += '.00';                      // no decimals -> add 2
  else if(s.length-dot-1 === 1) s += '0';    // 1 decimal -> pad to 2
  return s;
}
function toDDMMYYYY(iso){ // 'YYYY-MM-DD' -> 'DDMMYYYY'
  if(!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? m[3]+m[2]+m[1] : '';
}
// Expiry: accepts 'Apr-29', 'APR 2029', '04/29', '04/2029', '01042029', '2027-07' -> 'DDMMYYYY' (day=01)
function parseExpiry(s){
  if(!s) return '';
  s = String(s).trim();
  if(/^\d{8}$/.test(s)) return s;                          // already DDMMYYYY
  let m = s.match(/^([A-Za-z]{3})[^\d]*?(\d{2,4})$/);       // Apr-29 / Apr 2029
  if(m){ const mm=MONTHS[m[1].toLowerCase()]; let y=m[2]; if(y.length===2)y='20'+y; if(mm)return '01'+mm+y; }
  m = s.match(/^(\d{1,2})[\/\-\.](\d{2,4})$/);              // 04/29 or 04/2029
  if(m){ let mm=m[1].padStart(2,'0'); let y=m[2]; if(y.length===2)y='20'+y; return '01'+mm+y; }
  m = s.match(/^(\d{4})[\/\-](\d{1,2})$/);                  // 2029-04
  if(m){ return '01'+m[2].padStart(2,'0')+m[1]; }
  return s; // leave as-is; user can fix
}

// Build one 31-field T row (array). item = grid row object; H = header object.
function buildT(item, H){
  const qty  = parseFloat(item.qty)  || 0;
  const free = parseFloat(item.free) || 0;
  const pts  = parseFloat(item.pts)  || 0;
  const gst  = parseFloat(item.gst)  || 0;
  const disc = parseFloat(item.disc) || 0;      // trade discount %
  const half = round2(gst/2);
  const gross   = round2(qty * pts);
  const discVal = round2(gross * disc/100);
  const amount  = round2(gross - discVal);      // taxable = gross - discount
  const halfAmt = round2(amount * half/100);    // GST is charged on the net taxable
  const f = new Array(31).fill('');
  f[0]='T';
  f[1]=H.supCode||'';
  f[2]=H.company||'';
  f[3]='';                       // ERP item code — intentionally blank
  f[4]='';
  f[5]=item.name||'';
  f[6]=item.pack||'';
  f[7]='';                       // P&C flag (optional)
  f[8]=item.batch||'';
  f[9]=parseExpiry(item.expiry);
  f[10]=rateFmt(item.ptr);
  f[11]=rateFmt(item.pts);
  f[12]=rateFmt(item.mrp);
  f[13]='0';
  f[14]='';
  f[15]=String(qty);
  f[16]=String(free);
  f[17]='0';
  f[18]='0';
  f[19]=disc.toFixed(2);        // discount %
  f[20]=discVal.toFixed(2);     // discount value
  f[21]=amount.toFixed(2);
  f[22]=half.toFixed(2);
  f[23]=halfAmt.toFixed(2);
  f[24]='0.00';
  f[25]='0.00';
  f[26]=half.toFixed(2);
  f[27]=halfAmt.toFixed(2);
  f[28]='0.00';
  f[29]='0.00';
  f[30]=(item.hsn||'').trim();
  return f;
}

function buildH(H){
  const f = new Array(31).fill('');
  const inv = toDDMMYYYY(H.invDate);
  const ent = toDDMMYYYY(H.entryDate);
  f[0]='H'; f[1]='1'; f[2]=H.invNo||''; f[3]=inv; f[5]=inv; f[7]='0';
  f[9]=ent; f[10]=H.gstType||'LOCAL'; f[13]=H.place||''; f[14]=H.party||''; f[15]='0';
  return f;
}

function buildF(items, H){
  let tax=0,cg=0,sg=0;
  const rows = items.map(it=>buildT(it,H));
  rows.forEach(r=>{ tax+=parseFloat(r[21])||0; cg+=parseFloat(r[23])||0; sg+=parseFloat(r[27])||0; });
  tax=round2(tax); cg=round2(cg); sg=round2(sg);
  const sum = round2(tax+cg+sg);
  // Net rounding: 'whole' rounds the payable to the nearest rupee (round-off absorbs the paise);
  // 'none' keeps the exact GST total. Supplier-dependent, so it's a user choice.
  const total = (H.rounding==='whole') ? Math.round(sum) : sum;
  const round = +(total - sum).toFixed(2);
  const f = new Array(31).fill('');
  f[0]='F'; f[1]=tax.toFixed(2); f[2]='0'; f[3]='0.00'; f[4]=cg.toFixed(2); f[5]='0.00';
  f[6]=sg.toFixed(2); f[7]='0.00'; f[10]='0.00'; f[12]='0.00'; f[14]='0'; f[16]='0';
  f[17]='0.00'; f[18]='0'; f[19]='0'; f[20]=round.toFixed(2); f[21]=total.toFixed(2);
  return {row:f, tax, cg, sg, round, total};
}

function buildAiocd(items, H){
  const lines = [];
  lines.push(buildH(H).join(','));
  items.forEach(it=> lines.push(buildT(it,H).join(',')));
  const F = buildF(items,H);
  lines.push(F.row.join(','));
  return {text: lines.join('\r\n')+'\r\n', totals:F};
}
