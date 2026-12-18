'use strict';
/*
 * 温控表自助下单系统（后端版）
 * 零框架 Node.js 服务：托管前端页面 + JSON API。
 * 数据存储：有 DATABASE_URL 时用 Postgres（单表 JSONB 文档），
 *           否则用本地 JSON 文件（DATA_FILE）兜底，便于本地测试。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');
const MAX_BODY = 2 * 1024 * 1024; // 2MB，与前端导入限制一致
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const COOKIE_NAME = 'tc_admin_session';

const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'completed', 'cancelled'];
const MAX_QTY = 999;
const MAX_PRICE = 10000000;
const MAX_ITEMS = 200;
const MAX_PRODUCTS = 2000;
const MAX_CATEGORIES = 50;
const MAX_CATEGORY_LEN = 30;
const SEED_CATEGORIES = ['温控表', '调压表', '模块'];
const ADMIN_URL = 'https://server-x-fkxq.go.altare.global/?admin=1';
const WECOM_WEBHOOK_PREFIX = 'https://qyapi.weixin.qq.com/';
// 仅供本地测试注入 mock 前缀，生产环境不设置此变量
const WECOM_TEST_PREFIX = process.env.WECOM_WEBHOOK_ALLOW_PREFIX || '';

/* ===== 种子数据（沿用现有业务数据） ===== */
const SEED_PRODUCTS = [
  {
    id: 'p1787215815283',
    name: '吹瓶机调压表',
    category: '调压表',
    price: 1,
    description: '',
    spec: '二线  48×48',
    image: ''
  }
];
const SEED_SETTINGS = {
  shopName: '浙江新灵电气有限公司',
  shopSubtitle: '专业吹瓶机调压表制造商',
  contactPhone: '13353341213',
  contactPerson: '王经理',
  bankAccount: '',
  bankName: '',
  bankAccountName: '',
  alipay: '3353341213',
  wechatPay: '',
  payNotice: '请转账后联系客服确认，我们将在1-3个工作日内安排发货。\n转账时请备注订单号。'
};
const SETTINGS_KEYS = ['shopName', 'shopSubtitle', 'contactPhone', 'contactPerson',
  'bankAccount', 'bankName', 'bankAccountName', 'alipay', 'wechatPay'];

function seedData() {
  return {
    products: JSON.parse(JSON.stringify(SEED_PRODUCTS)),
    categories: SEED_CATEGORIES.slice(),
    settings: Object.assign({}, SEED_SETTINGS),
    orders: [],
    adminPassword: null, // { salt, hash } scrypt
    sessions: {} // sha256(token) -> expiresAt
  };
}

/* ===== 校验工具（与前端规则保持一致） ===== */
function cleanText(v, maxLen) {
  const s = (v == null ? '' : String(v)).trim();
  return maxLen ? s.slice(0, maxLen) : s;
}
function safeImageUrl(v) {
  const s = cleanText(v, 2000000);
  if (!s) return '';
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch (e) { /* ignore */ }
  return '';
}
function sanitizeProduct(p) {
  if (!p || typeof p !== 'object') return null;
  const price = Number(p.price);
  const name = cleanText(p.name, 100);
  if (!name || !isFinite(price) || price < 0 || price > MAX_PRICE) return null;
  return {
    id: cleanText(p.id, 80) || ('p' + Date.now() + crypto.randomBytes(4).toString('hex')),
    name,
    category: cleanText(p.category, 30) || '温控表',
    price: Math.round(price * 100) / 100,
    description: cleanText(p.description, 500),
    spec: cleanText(p.spec, 100),
    image: safeImageUrl(p.image)
  };
}
function sanitizeProducts(list) {
  if (!Array.isArray(list) || list.length > MAX_PRODUCTS) return null;
  const seen = new Set(); const out = [];
  for (const p of list) {
    const s = sanitizeProduct(p);
    if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
  }
  return out;
}
function sanitizeCategories(list) {
  // 严格校验：用于管理员接口/导入。返回清洗后的数组，非法返回 null。
  if (!Array.isArray(list) || list.length > MAX_CATEGORIES) return null;
  const seen = new Set(); const out = [];
  for (const c of list) {
    const name = cleanText(c, MAX_CATEGORY_LEN);
    if (!name || String(c).trim().length > MAX_CATEGORY_LEN) return null;
    if (seen.has(name)) return null;
    seen.add(name); out.push(name);
  }
  return out;
}
function deriveCategories(products, existing) {
  // 迁移/兜底：保留已有顺序，补齐产品中出现但不在列表里的分类；
  // 完全没有分类数据时用种子分类打底。
  let cats = sanitizeCategories(existing);
  if (!cats || !cats.length) cats = SEED_CATEGORIES.slice();
  for (const prod of products || []) {
    const c = cleanText(prod && prod.category, MAX_CATEGORY_LEN);
    if (c && !cats.includes(c) && cats.length < MAX_CATEGORIES) cats.push(c);
  }
  return cats;
}
function normalizeData(data) {
  // 兼容旧数据：补齐 categories、订单 merchantRemark 等新字段。
  if (!data || typeof data !== 'object') return seedData();
  const seed = seedData();
  if (!Array.isArray(data.products)) data.products = seed.products;
  if (!data.settings || typeof data.settings !== 'object') data.settings = seed.settings;
  if (!Array.isArray(data.orders)) data.orders = [];
  if (!data.sessions || typeof data.sessions !== 'object') data.sessions = {};
  if (data.adminPassword === undefined) data.adminPassword = null;
  data.categories = deriveCategories(data.products, data.categories);
  // 企业微信机器人 Webhook 只存服务器 settings，不进公开设置/导出
  if (typeof data.settings.wecomWebhook !== 'string') data.settings.wecomWebhook = '';
  for (const o of data.orders) {
    if (o && typeof o === 'object' && o.merchantRemark == null) o.merchantRemark = '';
  }
  return data;
}
function aggregateCustomers(orders, query) {
  // 按手机号聚合客户；公司/联系人/地址取最近一次非空值。
  const byPhone = new Map();
  const sorted = (orders || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const o of sorted) {
    const phone = cleanText(o.phone, 30);
    if (!phone) continue;
    let c = byPhone.get(phone);
    if (!c) {
      c = { phone, company: '', receiver: '', address: '', orderCount: 0,
            totalAmount: 0, lastOrderAt: o.createdAt || 0, orders: [] };
      byPhone.set(phone, c);
    }
    if (!c.company && o.company) c.company = o.company;
    if (!c.receiver && o.receiver) c.receiver = o.receiver;
    if (!c.address && o.address) c.address = o.address;
    c.orderCount += 1;
    if (o.status !== 'cancelled') c.totalAmount += Number(o.totalAmount) || 0;
    if ((o.createdAt || 0) > c.lastOrderAt) c.lastOrderAt = o.createdAt || 0;
    c.orders.push(o);
  }
  let list = Array.from(byPhone.values());
  for (const c of list) c.totalAmount = Math.round(c.totalAmount * 100) / 100;
  const q = cleanText(query, 100).toLowerCase();
  if (q) {
    list = list.filter(c => [c.company, c.receiver, c.phone, c.address]
      .some(v => String(v || '').toLowerCase().includes(q)));
  }
  list.sort((a, b) => b.lastOrderAt - a.lastOrderAt);
  return list;
}
function sanitizeSettings(input, base) {
  const out = Object.assign({}, base || SEED_SETTINGS);
  if (!input || typeof input !== 'object') return out;
  for (const k of SETTINGS_KEYS) {
    if (input[k] != null) out[k] = cleanText(input[k], 200);
  }
  if (input.payNotice != null) out.payNotice = String(input.payNotice).slice(0, 1000);
  return out;
}
function sanitizeStoredOrder(o) {
  // 用于导入/整体替换：按条目价格重算总额
  if (!o || typeof o !== 'object' || !Array.isArray(o.items) || !o.items.length) return null;
  const items = [];
  for (const it of o.items.slice(0, MAX_ITEMS)) {
    if (!it || typeof it !== 'object') continue;
    const price = Number(it.price);
    const qty = Math.floor(Number(it.qty));
    if (!cleanText(it.name, 100) || !isFinite(price) || price < 0 || price > MAX_PRICE ||
        !isFinite(qty) || qty < 1) continue;
    items.push({
      id: cleanText(it.id, 80), name: cleanText(it.name, 100),
      price: Math.round(price * 100) / 100, qty: Math.min(qty, MAX_QTY),
      remark: cleanText(it.remark, 300), spec: cleanText(it.spec, 100),
      category: cleanText(it.category, 30), image: safeImageUrl(it.image)
    });
  }
  if (!items.length || !cleanText(o.id, 40)) return null;
  let totalQty = 0, totalAmount = 0;
  for (const it of items) { totalQty += it.qty; totalAmount += it.price * it.qty; }
  return {
    id: cleanText(o.id, 40),
    createdAt: isFinite(Number(o.createdAt)) ? Number(o.createdAt) : Date.now(),
    status: ORDER_STATUSES.includes(o.status) ? o.status : 'pending',
    items,
    totalAmount: Math.round(totalAmount * 100) / 100,
    totalQty,
    receiver: cleanText(o.receiver, 50), company: cleanText(o.company, 100),
    phone: cleanText(o.phone, 30), address: cleanText(o.address, 300),
    orderRemark: cleanText(o.orderRemark, 500),
    merchantRemark: cleanText(o.merchantRemark, 500),
    deviceTokenHash: /^[a-f0-9]{64}$/.test(o.deviceTokenHash || '') ? o.deviceTokenHash : ''
  };
}
function validateNewPassword(pwd) {
  if (!pwd || typeof pwd !== 'string' || pwd.length < 8) return '管理密码至少 8 位';
  if (pwd.length > 128) return '管理密码过长';
  if (!/[A-Za-z]/.test(pwd) || !/[0-9]/.test(pwd)) return '管理密码需同时包含字母和数字';
  return '';
}
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(pwd, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const hash = crypto.scryptSync(String(pwd || ''), stored.salt, 64);
  const expected = Buffer.from(stored.hash, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}
function genOrderNo(existing) {
  const n = new Date();
  const d = n.getFullYear().toString() +
    String(n.getMonth() + 1).padStart(2, '0') + String(n.getDate()).padStart(2, '0');
  const used = new Set((existing || []).map(o => o.id));
  for (let i = 0; i < 100; i++) {
    const r = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const id = 'TC' + d + r;
    if (!used.has(id)) return id;
  }
  return 'TC' + d + Date.now().toString().slice(-6);
}

/* ===== 企业微信群机器人提醒 ===== */
function validWecomWebhook(v) {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s || s.length > 500) return false;
  if (s.startsWith(WECOM_WEBHOOK_PREFIX)) return true;
  return !!WECOM_TEST_PREFIX && s.startsWith(WECOM_TEST_PREFIX);
}
function mdText(v) {
  // 去掉尖括号防止 <@all> 等提及注入，换行压成空格
  return String(v == null ? '' : v).replace(/[<>\r\n]+/g, ' ').trim();
}
function fmtDateTime(ts) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    }).format(new Date(ts)).replace(/\//g, '-');
  } catch (e) { return new Date(ts).toISOString(); }
}
function orderNotifyContent(o) {
  const lines = [
    '## 🔔 新订单提醒',
    '> 订单号：**' + mdText(o.id) + '**',
    '> 客户公司：' + (mdText(o.company) || '未填写'),
    '> 联系人：' + mdText(o.receiver) + '　手机号：' + mdText(o.phone),
    '> 金额：**¥' + Number(o.totalAmount).toFixed(2) + '**（共 ' + o.totalQty + ' 件）',
    '> 下单产品：'
  ];
  for (const it of o.items || []) {
    lines.push('> · ' + mdText(it.name) + (it.spec ? '（' + mdText(it.spec) + '）' : '') +
      ' × ' + it.qty);
  }
  if (o.orderRemark) lines.push('> 客户备注：' + mdText(o.orderRemark));
  lines.push('> 下单时间：' + fmtDateTime(o.createdAt));
  lines.push('[点击进入商家后台处理](' + ADMIN_URL + ')');
  return lines.join('\n');
}
async function sendWecomMessage(webhook, content) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data && data.errcode)) {
      throw new Error('企业微信返回错误' + (data && data.errmsg ? '：' + data.errmsg : '（HTTP ' + res.status + '）'));
    }
    return true;
  } finally { clearTimeout(timer); }
}
function notifyNewOrder(order, webhook) {
  if (!webhook || !validWecomWebhook(webhook)) return;
  // 异步发送，失败只记日志，不影响下单；日志不打印 webhook 地址
  sendWecomMessage(webhook, orderNotifyContent(order))
    .then(() => console.log('[wecom] 新订单提醒已发送', order.id))
    .catch(e => console.error('[wecom] 新订单提醒发送失败', order.id, e.message));
}
function stripOrder(o) {
  if (!o || typeof o !== 'object') return o;
  const copy = Object.assign({}, o);
  delete copy.deviceTokenHash;
  return copy;
}
function deviceTokenHashOf(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(token)) return '';
  return crypto.createHash('sha256').update(token).digest('hex');
}

/* ===== 存储层 ===== */
let pgPool = null;
let fileData = null;
let writeQueue = Promise.resolve();

async function initStore() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    // Altare 等平台的 Postgres 使用自签名证书，且连接串里的 sslmode=require
    // 会被 pg 按 verify-full 处理并覆盖 ssl 选项，导致 self-signed certificate 报错。
    // 因此去掉连接串中的 sslmode 参数，改由 ssl 选项控制：远程数据库启用 TLS
    // 但不校验自签名证书链（PGSSL=0 可关闭，本地数据库默认不启用）。
    let connStr = DATABASE_URL;
    let isLocal = false;
    try {
      const u = new URL(DATABASE_URL);
      isLocal = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
      u.searchParams.delete('sslmode');
      u.searchParams.delete('uselibpqcompat');
      connStr = u.toString();
    } catch (e) { /* 非 URL 格式连接串保持原样 */ }
    const ssl = process.env.PGSSL === '0' || (isLocal && process.env.PGSSL !== '1')
      ? undefined : { rejectUnauthorized: false };
    pgPool = new Pool({ connectionString: connStr, ssl, max: 5 });
    await pgPool.query(
      'CREATE TABLE IF NOT EXISTS app_state (id INTEGER PRIMARY KEY, data JSONB NOT NULL)');
    const r = await pgPool.query('SELECT data FROM app_state WHERE id = 1');
    if (!r.rows.length) {
      await pgPool.query('INSERT INTO app_state (id, data) VALUES (1, $1::jsonb)',
        [JSON.stringify(seedData())]);
    }
    console.log('[store] using Postgres');
  } else {
    try {
      fileData = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (!fileData || typeof fileData !== 'object') throw new Error('bad data file');
    } catch (e) {
      fileData = seedData();
      persistFile();
    }
    // 补齐缺失字段（含 categories / merchantRemark 迁移）
    fileData = normalizeData(fileData);
    console.log('[store] using local JSON file:', DATA_FILE);
  }
}
function persistFile() {
  const tmp = DATA_FILE + '.tmp';
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(fileData, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
async function loadData() {
  if (pgPool) {
    const r = await pgPool.query('SELECT data FROM app_state WHERE id = 1');
    return normalizeData(r.rows.length ? r.rows[0].data : seedData());
  }
  return normalizeData(fileData);
}
async function saveData(data) {
  if (pgPool) {
    await pgPool.query(
      'INSERT INTO app_state (id, data) VALUES (1, $1::jsonb) ' +
      'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data',
      [JSON.stringify(data)]);
  } else {
    fileData = data;
    persistFile();
  }
}
// 串行化读-改-写，避免并发下单/改单互相覆盖（单实例足够）
function transact(fn) {
  const run = writeQueue.then(async () => {
    const data = await loadData();
    const result = await fn(data);
    await saveData(data);
    return result;
  });
  writeQueue = run.catch(() => {});
  return run;
}

/* ===== 会话与限流 ===== */
function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
function isSecureRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
}
function sessionCookie(req, token, maxAgeSec) {
  let c = COOKIE_NAME + '=' + encodeURIComponent(token) +
    '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec;
  if (isSecureRequest(req)) c += '; Secure';
  return c;
}
function createSession(data) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  // 清理过期会话
  for (const k of Object.keys(data.sessions || {})) {
    if (data.sessions[k] < now) delete data.sessions[k];
  }
  data.sessions[tokenHash(token)] = now + SESSION_TTL_MS;
  return token;
}
function isAuthenticated(req, data) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return false;
  const exp = (data.sessions || {})[tokenHash(token)];
  return !!exp && exp > Date.now();
}

const loginAttempts = new Map(); // ip -> { failures, lockUntil }
function loginLocked(ip) {
  const rec = loginAttempts.get(ip);
  if (rec && rec.lockUntil > Date.now()) return Math.ceil((rec.lockUntil - Date.now()) / 1000);
  return 0;
}
function recordLoginFailure(ip) {
  const rec = loginAttempts.get(ip) || { failures: 0, lockUntil: 0 };
  rec.failures += 1;
  if (rec.failures >= 5) {
    rec.lockUntil = Date.now() + 5 * 60 * 1000;
    rec.failures = 0;
  }
  loginAttempts.set(ip, rec);
  return rec.lockUntil > Date.now();
}
const orderAttempts = new Map(); // ip -> timestamps[]
const myOrderAttempts = new Map();
function rateLimited(map, ip, limit) {
  const now = Date.now();
  const list = (map.get(ip) || []).filter(t => now - t < 60000);
  list.push(now);
  map.set(ip, list);
  return list.length > limit;
}
function orderRateLimited(ip) { return rateLimited(orderAttempts, ip, 20); }
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

/* ===== HTTP 工具 ===== */
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extraHeaders || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (e) { reject(Object.assign(new Error('请求数据格式不正确'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function publicSettings(settings) {
  return sanitizeSettings(settings, SEED_SETTINGS);
}
function bootstrapPayload(req, data) {
  const authed = isAuthenticated(req, data);
  return {
    products: data.products,
    categories: deriveCategories(data.products, data.categories),
    settings: publicSettings(data.settings),
    admin: {
      passwordSet: !!data.adminPassword,
      authenticated: authed,
      // 仅登录后告知是否已设置企业微信提醒，永不回显 Webhook 地址
      wecomWebhookSet: authed ? !!(data.settings && data.settings.wecomWebhook) : false
    }
  };
}

/* ===== API 处理 ===== */
async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;
  const ip = clientIp(req);

  if (p === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, store: pgPool ? 'postgres' : 'file' });
  }

  if (p === '/api/bootstrap' && method === 'GET') {
    const data = await loadData();
    return sendJson(res, 200, bootstrapPayload(req, data));
  }

  // 客户下单：金额按服务器产品价格重算，忽略前端传入的价格
  if (p === '/api/orders' && method === 'POST') {
    if (orderRateLimited(ip)) throw new HttpError(429, '下单过于频繁，请稍后再试');
    const body = await readBody(req);
    const receiver = cleanText(body.receiver, 50);
    const company = cleanText(body.company, 100);
    const phone = cleanText(body.phone, 30).replace(/[\s-]/g, '');
    const address = cleanText(body.address, 300);
    const orderRemark = cleanText(body.orderRemark, 500);
    if (!receiver) throw new HttpError(400, '请填写收货人');
    if (!/^(1[3-9]\d{9}|0\d{2,3}\d{7,8})$/.test(phone)) {
      throw new HttpError(400, '请填写正确的手机号或固话');
    }
    if (address.length < 6) throw new HttpError(400, '请填写详细收货地址');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_ITEMS) {
      throw new HttpError(400, '购物车是空的');
    }
    const deviceHash = deviceTokenHashOf(body.deviceToken);
    const result = await transact(data => {
      const byId = new Map(data.products.map(prod => [prod.id, prod]));
      const items = [];
      for (const raw of body.items) {
        if (!raw || typeof raw !== 'object') throw new HttpError(400, '商品数据不正确');
        const prod = byId.get(cleanText(raw.id, 80));
        if (!prod) throw new HttpError(400, '有商品已下架，请刷新页面后重试');
        const qty = Math.floor(Number(raw.qty));
        if (!isFinite(qty) || qty < 1 || qty > MAX_QTY) {
          throw new HttpError(400, '商品数量不正确（1-' + MAX_QTY + '）');
        }
        items.push({
          id: prod.id, name: prod.name, price: prod.price, qty,
          remark: cleanText(raw.remark, 300), spec: prod.spec || '',
          category: prod.category, image: prod.image || ''
        });
      }
      let totalQty = 0, totalAmount = 0;
      for (const it of items) { totalQty += it.qty; totalAmount += it.price * it.qty; }
      const o = {
        id: genOrderNo(data.orders),
        createdAt: Date.now(),
        status: 'pending',
        items,
        totalAmount: Math.round(totalAmount * 100) / 100,
        totalQty,
        receiver, company, phone, address, orderRemark, merchantRemark: '',
        deviceTokenHash: deviceHash
      };
      data.orders.unshift(o);
      return { order: o, webhook: (data.settings && data.settings.wecomWebhook) || '' };
    });
    notifyNewOrder(result.order, result.webhook);
    return sendJson(res, 201, { order: stripOrder(result.order) });
  }

  // 我的订单：凭设备令牌查询本设备下过的订单（只存哈希，旧订单无令牌查不到）
  if (p === '/api/my-orders' && method === 'POST') {
    if (rateLimited(myOrderAttempts, ip, 60)) throw new HttpError(429, '查询过于频繁，请稍后再试');
    const body = await readBody(req);
    const hash = deviceTokenHashOf(body.deviceToken);
    if (!hash) return sendJson(res, 200, { orders: [] });
    const data = await loadData();
    const mine = data.orders
      .filter(o => o.deviceTokenHash && o.deviceTokenHash === hash)
      .slice(0, 200)
      .map(stripOrder);
    return sendJson(res, 200, { orders: mine });
  }

  // 首次设置管理密码（仅未设置时允许）
  if (p === '/api/admin/setup' && method === 'POST') {
    const body = await readBody(req);
    const err = validateNewPassword(body.password);
    if (err) throw new HttpError(400, err);
    const token = await transact(data => {
      if (data.adminPassword) throw new HttpError(409, '管理密码已设置，请直接登录');
      data.adminPassword = hashPassword(body.password);
      return createSession(data);
    });
    return sendJson(res, 200, { ok: true },
      { 'Set-Cookie': sessionCookie(req, token, SESSION_TTL_MS / 1000) });
  }

  if (p === '/api/admin/login' && method === 'POST') {
    const locked = loginLocked(ip);
    if (locked) throw new HttpError(429, '尝试次数过多，请 ' + locked + ' 秒后再试');
    const body = await readBody(req);
    const data = await loadData();
    if (!data.adminPassword) throw new HttpError(409, '尚未设置管理密码');
    if (!verifyPassword(body.password, data.adminPassword)) {
      const nowLocked = recordLoginFailure(ip);
      throw new HttpError(401, nowLocked ? '密码错误次数过多，已锁定 5 分钟' : '密码错误');
    }
    loginAttempts.delete(ip);
    const token = await transact(d => createSession(d));
    return sendJson(res, 200, { ok: true },
      { 'Set-Cookie': sessionCookie(req, token, SESSION_TTL_MS / 1000) });
  }

  if (p === '/api/admin/logout' && method === 'POST') {
    const token = parseCookies(req)[COOKIE_NAME];
    if (token) {
      await transact(data => { delete data.sessions[tokenHash(token)]; });
    }
    return sendJson(res, 200, { ok: true },
      { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  // 以下均为管理员接口
  if (p.startsWith('/api/admin/')) {
    const data0 = await loadData();
    if (!isAuthenticated(req, data0)) throw new HttpError(401, '请先登录商家后台');

    if (p === '/api/admin/orders' && method === 'GET') {
      return sendJson(res, 200, { orders: data0.orders.map(stripOrder) });
    }
    if (p === '/api/admin/orders' && method === 'PUT') {
      const body = await readBody(req);
      if (!Array.isArray(body.orders)) throw new HttpError(400, '订单数据格式不正确');
      const clean = [];
      const seen = new Set();
      for (const o of body.orders.slice(0, 5000)) {
        const s = sanitizeStoredOrder(o);
        if (s && !seen.has(s.id)) { seen.add(s.id); clean.push(s); }
      }
      await transact(data => { data.orders = clean; });
      return sendJson(res, 200, { ok: true, orders: clean.map(stripOrder) });
    }
    const orderMatch = p.match(/^\/api\/admin\/orders\/([^/]+)$/);
    if (orderMatch && method === 'PATCH') {
      const body = await readBody(req);
      const hasStatus = body.status != null;
      const hasRemark = body.merchantRemark != null;
      if (!hasStatus && !hasRemark) throw new HttpError(400, '没有可更新的内容');
      if (hasStatus && !ORDER_STATUSES.includes(body.status)) {
        throw new HttpError(400, '订单状态不正确');
      }
      if (hasRemark && typeof body.merchantRemark !== 'string') {
        throw new HttpError(400, '商家备注格式不正确');
      }
      const id = decodeURIComponent(orderMatch[1]);
      const updated = await transact(data => {
        const o = data.orders.find(x => x.id === id);
        if (!o) throw new HttpError(404, '订单不存在');
        if (hasStatus) o.status = body.status;
        if (hasRemark) o.merchantRemark = cleanText(body.merchantRemark, 500);
        return o;
      });
      return sendJson(res, 200, { ok: true, order: stripOrder(updated) });
    }
    if (p === '/api/admin/customers' && method === 'GET') {
      const customers = aggregateCustomers(data0.orders, url.searchParams.get('q') || '');
      for (const c of customers) c.orders = c.orders.map(stripOrder);
      return sendJson(res, 200, { customers });
    }
    // 商品分类管理：新增 / 重命名（同步产品）/ 删除（有产品时禁止）
    if (p === '/api/admin/categories' && method === 'POST') {
      const body = await readBody(req);
      const name = cleanText(body.name, MAX_CATEGORY_LEN);
      if (!name || String(body.name || '').trim().length > MAX_CATEGORY_LEN) {
        throw new HttpError(400, '分类名称不能为空且不超过 ' + MAX_CATEGORY_LEN + ' 个字');
      }
      const categories = await transact(data => {
        data.categories = deriveCategories(data.products, data.categories);
        if (data.categories.includes(name)) throw new HttpError(409, '该分类已存在');
        if (data.categories.length >= MAX_CATEGORIES) {
          throw new HttpError(400, '分类数量已达上限（' + MAX_CATEGORIES + ' 个）');
        }
        data.categories.push(name);
        return data.categories;
      });
      return sendJson(res, 201, { ok: true, categories });
    }
    const catMatch = p.match(/^\/api\/admin\/categories\/([^/]+)$/);
    if (catMatch && method === 'PATCH') {
      const body = await readBody(req);
      const oldName = decodeURIComponent(catMatch[1]);
      const newName = cleanText(body.name, MAX_CATEGORY_LEN);
      if (!newName || String(body.name || '').trim().length > MAX_CATEGORY_LEN) {
        throw new HttpError(400, '分类名称不能为空且不超过 ' + MAX_CATEGORY_LEN + ' 个字');
      }
      const result = await transact(data => {
        data.categories = deriveCategories(data.products, data.categories);
        const idx = data.categories.indexOf(oldName);
        if (idx < 0) throw new HttpError(404, '分类不存在');
        if (newName !== oldName && data.categories.includes(newName)) {
          throw new HttpError(409, '该分类已存在');
        }
        data.categories[idx] = newName;
        for (const prod of data.products) {
          if (prod.category === oldName) prod.category = newName;
        }
        return { categories: data.categories, products: data.products };
      });
      return sendJson(res, 200, Object.assign({ ok: true }, result));
    }
    if (catMatch && method === 'DELETE') {
      const name = decodeURIComponent(catMatch[1]);
      const categories = await transact(data => {
        data.categories = deriveCategories(data.products, data.categories);
        const idx = data.categories.indexOf(name);
        if (idx < 0) throw new HttpError(404, '分类不存在');
        const count = data.products.filter(prod => prod.category === name).length;
        if (count > 0) {
          throw new HttpError(409,
            '该分类下还有 ' + count + ' 件产品，请先把产品移到其他分类再删除');
        }
        if (data.categories.length <= 1) throw new HttpError(400, '至少保留一个分类');
        data.categories.splice(idx, 1);
        return data.categories;
      });
      return sendJson(res, 200, { ok: true, categories });
    }
    if (orderMatch && method === 'DELETE') {
      const id = decodeURIComponent(orderMatch[1]);
      await transact(data => {
        const before = data.orders.length;
        data.orders = data.orders.filter(x => x.id !== id);
        if (data.orders.length === before) throw new HttpError(404, '订单不存在');
      });
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/products' && method === 'PUT') {
      const body = await readBody(req);
      const clean = sanitizeProducts(body.products);
      if (!clean) throw new HttpError(400, '产品数据格式不正确');
      const categories = await transact(data => {
        data.products = clean;
        data.categories = deriveCategories(clean, data.categories);
        return data.categories;
      });
      return sendJson(res, 200, { ok: true, products: clean, categories });
    }
    if (p === '/api/admin/settings' && method === 'PUT') {
      const body = await readBody(req);
      if (body.newPassword) {
        const err = validateNewPassword(body.newPassword);
        if (err) throw new HttpError(400, err);
      }
      // 企业微信 Webhook：不传=不修改，空字符串=清除，非空须为企业微信官方地址
      const rawWebhook = body.settings && typeof body.settings === 'object'
        ? body.settings.wecomWebhook : undefined;
      let webhookUpdate; // undefined 不修改
      if (rawWebhook !== undefined) {
        if (rawWebhook === '') webhookUpdate = '';
        else if (validWecomWebhook(rawWebhook)) webhookUpdate = rawWebhook.trim();
        else throw new HttpError(400, '企业微信 Webhook 地址不正确，应以 https://qyapi.weixin.qq.com/ 开头');
      }
      const result = await transact(data => {
        const next = sanitizeSettings(body.settings, data.settings);
        if (!next.shopName) throw new HttpError(400, '店铺名称不能为空');
        if (webhookUpdate !== undefined) next.wecomWebhook = webhookUpdate;
        else next.wecomWebhook = (data.settings && data.settings.wecomWebhook) || '';
        data.settings = next;
        if (body.newPassword) {
          data.adminPassword = hashPassword(body.newPassword);
          // 改密后使其他设备会话失效，保留当前会话
          const cur = parseCookies(req)[COOKIE_NAME];
          const curHash = cur ? tokenHash(cur) : null;
          for (const k of Object.keys(data.sessions)) {
            if (k !== curHash) delete data.sessions[k];
          }
        }
        return {
          settings: publicSettings(data.settings),
          wecomWebhookSet: !!data.settings.wecomWebhook
        };
      });
      return sendJson(res, 200, Object.assign({ ok: true }, result));
    }
    if (p === '/api/admin/wecom-test' && method === 'POST') {
      const body = await readBody(req);
      let webhook = (data0.settings && data0.settings.wecomWebhook) || '';
      if (body.wecomWebhook) {
        if (!validWecomWebhook(body.wecomWebhook)) {
          throw new HttpError(400, '企业微信 Webhook 地址不正确，应以 https://qyapi.weixin.qq.com/ 开头');
        }
        webhook = body.wecomWebhook.trim();
      }
      if (!webhook) throw new HttpError(400, '尚未设置企业微信 Webhook，请先填写并保存');
      try {
        await sendWecomMessage(webhook,
          '## 🔔 测试提醒\n> 这是温控表下单系统的测试消息，收到说明企业微信提醒配置成功。\n' +
          '> 发送时间：' + fmtDateTime(Date.now()) + '\n[点击进入商家后台](' + ADMIN_URL + ')');
      } catch (e) {
        throw new HttpError(502, '测试提醒发送失败：' + e.message);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/admin/import' && method === 'POST') {
      const body = await readBody(req);
      const result = await transact(data => {
        if (body.categories != null) {
          const cats = sanitizeCategories(body.categories);
          if (!cats) throw new HttpError(400, '分类数据格式不正确');
          if (cats.length) data.categories = cats;
        }
        if (body.products != null) {
          const clean = sanitizeProducts(body.products);
          if (!clean) throw new HttpError(400, '产品数据格式不正确');
          data.products = clean;
        }
        if (body.settings != null) {
          if (typeof body.settings !== 'object') throw new HttpError(400, '设置数据格式不正确');
          // 导入不覆盖管理密码
          data.settings = sanitizeSettings(body.settings, data.settings);
        }
        if (body.orders != null) {
          if (!Array.isArray(body.orders)) throw new HttpError(400, '订单数据格式不正确');
          const clean = []; const seen = new Set();
          for (const o of body.orders.slice(0, 5000)) {
            const s = sanitizeStoredOrder(o);
            if (s && !seen.has(s.id)) { seen.add(s.id); clean.push(s); }
          }
          data.orders = clean;
        }
        data.categories = deriveCategories(data.products, data.categories);
        return bootstrapPayload(req, data);
      });
      return sendJson(res, 200, Object.assign({ ok: true }, result));
    }
    if (p === '/api/admin/data' && method === 'DELETE') {
      await transact(data => {
        const seed = seedData();
        data.products = seed.products;
        data.categories = seed.categories;
        data.settings = seed.settings;
        data.orders = [];
        data.adminPassword = null;
        data.sessions = {};
      });
      return sendJson(res, 200, { ok: true },
        { 'Set-Cookie': sessionCookie(req, '', 0) });
    }
  }

  throw new HttpError(404, '接口不存在');
}

let indexCache = null;
function serveIndex(res) {
  if (!indexCache) indexCache = fs.readFileSync(INDEX_HTML);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin'
  });
  res.end(indexCache);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      serveIndex(res);
    } else {
      sendJson(res, 404, { error: '页面不存在' });
    }
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error('[error]', e.message);
    if (!res.headersSent) {
      sendJson(res, status, { error: status >= 500 ? '服务器内部错误' : e.message });
    } else {
      res.end();
    }
  }
});

initStore()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log('[server] listening on http://' + HOST + ':' + PORT);
    });
  })
  .catch(e => {
    console.error('[fatal] store init failed:', e.message);
    process.exit(1);
  });
