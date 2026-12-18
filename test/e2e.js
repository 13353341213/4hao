'use strict';
/* 端到端测试：启动服务器（临时 JSON 数据文件），跑完整业务流程。 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = 'http://127.0.0.1:' + PORT;
const dataFile = path.join(os.tmpdir(), '4hao-test-' + Date.now() + '.json');
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗', name, extra ? JSON.stringify(extra) : ''); }
}
async function req(method, p, body, cookie) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      cookie ? { Cookie: cookie } : {}),
    body: body != null ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* html */ }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 本地 mock 企业微信机器人（不真发）
  const wecomMsgs = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try { wecomMsgs.push(JSON.parse(body)); } catch (e) { wecomMsgs.push({ raw: body }); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockPrefix = 'http://127.0.0.1:' + mock.address().port + '/';
  const mockWebhook = mockPrefix + 'cgi-bin/webhook/send?key=testkey123';
  const env = Object.assign({}, process.env, {
    PORT: String(PORT), DATA_FILE: dataFile, WECOM_WEBHOOK_ALLOW_PREFIX: mockPrefix
  });
  delete env.DATABASE_URL;
  const child = spawn('node', ['server.js'], { cwd: path.join(__dirname, '..'), env });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await req('GET', '/api/health'); if (r.status === 200) break; } catch (e) {}
      await sleep(100);
    }
    console.log('server log:', log.trim().split('\n').join(' | '));

    // 首页
    let r = await req('GET', '/');
    check('首页可打开', r.status === 200 && r.text.includes('温控表自助下单系统'));
    check('首页为后端版', r.text.includes('2026.12.18-backend-4'));
    check('首页含底部导航与我的订单', r.text.includes('bottom-nav') && r.text.includes('我的订单'));

    // 产品接口 / bootstrap
    r = await req('GET', '/api/bootstrap');
    check('bootstrap 返回种子产品', r.status === 200 && r.json.products.length === 1 &&
      r.json.products[0].name === '吹瓶机调压表');
    check('bootstrap 返回店铺设置', r.json.settings.shopName === '浙江新灵电气有限公司');
    check('初始未设密码', r.json.admin.passwordSet === false && r.json.admin.authenticated === false);
    check('设置不含密码字段', !('adminPasswordHash' in r.json.settings));
    check('bootstrap 返回种子分类', JSON.stringify(r.json.categories) ===
      JSON.stringify(['温控表', '调压表', '模块']), r.json.categories);

    // 未登录访问管理员接口被拒
    r = await req('GET', '/api/admin/orders');
    check('未登录查单被拒 401', r.status === 401);
    r = await req('PUT', '/api/admin/products', { products: [] });
    check('未登录改产品被拒 401', r.status === 401);
    r = await req('PATCH', '/api/admin/orders/TC1', { merchantRemark: 'x' });
    check('未登录改商家备注被拒 401', r.status === 401);
    r = await req('POST', '/api/admin/categories', { name: '配件' });
    check('未登录新增分类被拒 401', r.status === 401);
    r = await req('GET', '/api/admin/customers');
    check('未登录查客户被拒 401', r.status === 401);
    r = await req('POST', '/api/admin/wecom-test', {});
    check('未登录测试提醒被拒 401', r.status === 401);

    // 首次设密
    r = await req('POST', '/api/admin/setup', { password: 'short' });
    check('弱密码被拒', r.status === 400);
    r = await req('POST', '/api/admin/setup', { password: 'Test1234' });
    check('首次设密成功', r.status === 200, r.json);
    check('下发 HttpOnly 会话 cookie', !!r.setCookie && /HttpOnly/i.test(r.setCookie) &&
      /SameSite=Lax/i.test(r.setCookie));
    const cookie = r.setCookie.split(';')[0];
    r = await req('POST', '/api/admin/setup', { password: 'Other1234' });
    check('重复设密被拒 409', r.status === 409);

    // 登录
    r = await req('POST', '/api/admin/login', { password: 'Wrong1234' });
    check('错误密码登录被拒 401', r.status === 401);
    r = await req('POST', '/api/admin/login', { password: 'Test1234' });
    check('正确密码登录成功', r.status === 200 && !!r.setCookie);
    const cookie2 = r.setCookie.split(';')[0];

    // 篡改价格下单：前端传 price=0.01，服务器按产品价 ¥1 重算
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p1787215815283', qty: 3, price: 0.01, name: '假名', remark: '测试' }],
      receiver: '张三', company: '测试公司', phone: '13800138000',
      address: '浙江省杭州市测试路1号', orderRemark: ''
    });
    check('下单成功 201', r.status === 201, r.json);
    check('金额按服务器价格重算为 ¥3', r.json.order.totalAmount === 3 &&
      r.json.order.items[0].price === 1 && r.json.order.items[0].name === '吹瓶机调压表',
      r.json.order);
    const orderId = r.json.order.id;

    // 校验拦截
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p1787215815283', qty: 1 }], receiver: '张三',
      phone: '12345', address: '浙江省杭州市测试路1号'
    });
    check('错误手机号被拒', r.status === 400);
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p1787215815283', qty: 1000 }], receiver: '张三',
      phone: '13800138000', address: '浙江省杭州市测试路1号'
    });
    check('数量超上限被拒', r.status === 400);
    r = await req('POST', '/api/orders', {
      items: [{ id: '不存在', qty: 1 }], receiver: '张三',
      phone: '13800138000', address: '浙江省杭州市测试路1号'
    });
    check('不存在商品被拒', r.status === 400);

    // 后台查单（跨会话 cookie2）
    r = await req('GET', '/api/admin/orders', null, cookie2);
    check('后台可查到订单', r.status === 200 && r.json.orders.length === 1 &&
      r.json.orders[0].id === orderId);

    // 改订单状态
    r = await req('PATCH', '/api/admin/orders/' + orderId, { status: 'paid' }, cookie);
    check('改状态为已付款', r.status === 200 && r.json.order.status === 'paid');
    r = await req('PATCH', '/api/admin/orders/' + orderId, { status: 'bogus' }, cookie);
    check('非法状态被拒', r.status === 400);

    // 商家备注：保存、读取、清空、空更新拦截
    r = await req('PATCH', '/api/admin/orders/' + orderId,
      { merchantRemark: '已电话确认，周五发货' }, cookie);
    check('商家备注保存成功', r.status === 200 &&
      r.json.order.merchantRemark === '已电话确认，周五发货', r.json);
    r = await req('GET', '/api/admin/orders', null, cookie);
    check('商家备注可重新读取', r.json.orders[0].merchantRemark === '已电话确认，周五发货');
    r = await req('PATCH', '/api/admin/orders/' + orderId, {}, cookie);
    check('空更新被拒 400', r.status === 400);

    // 商品分类：新增 / 重复 / 空名 / 重命名同步产品 / 删除拦截 / 删除空分类
    r = await req('POST', '/api/admin/categories', { name: '配件' }, cookie);
    check('新增分类成功', r.status === 201 && r.json.categories.includes('配件'), r.json);
    r = await req('POST', '/api/admin/categories', { name: '配件' }, cookie);
    check('重复分类被拒 409', r.status === 409);
    r = await req('POST', '/api/admin/categories', { name: '  ' }, cookie);
    check('空分类名被拒 400', r.status === 400);
    r = await req('GET', '/api/bootstrap');
    check('bootstrap 返回新增分类且顺序在末尾',
      r.json.categories[r.json.categories.length - 1] === '配件', r.json.categories);
    r = await req('PATCH', '/api/admin/categories/' + encodeURIComponent('调压表'),
      { name: '调压表类' }, cookie);
    check('重命名分类成功', r.status === 200 && r.json.categories.includes('调压表类'), r.json);
    check('重命名同步产品分类', r.json.products[0].category === '调压表类', r.json.products);
    r = await req('PATCH', '/api/admin/categories/' + encodeURIComponent('调压表类'),
      { name: '调压表' }, cookie);
    check('分类改回原名', r.status === 200 && r.json.products[0].category === '调压表');
    r = await req('DELETE', '/api/admin/categories/' + encodeURIComponent('调压表'), null, cookie);
    check('删除有产品的分类被拦截 409', r.status === 409 &&
      /产品/.test(r.json.error || ''), r.json);
    r = await req('DELETE', '/api/admin/categories/' + encodeURIComponent('配件'), null, cookie);
    check('删除空分类成功', r.status === 200 && !r.json.categories.includes('配件'));

    // 改产品后重新读取（模拟客户刷新）
    const newProducts = [{
      id: 'p1787215815283', name: '吹瓶机调压表', category: '调压表', price: 88.5,
      description: '新描述', spec: '二线 48×48', image: ''
    }, {
      id: 'p2', name: '温控表X', category: '温控表', price: 199, description: '', spec: '', image: ''
    }];
    r = await req('PUT', '/api/admin/products', { products: newProducts }, cookie);
    check('后台改产品成功', r.status === 200);
    r = await req('GET', '/api/bootstrap');
    check('客户重新读取到新价格/新产品', r.json.products.length === 2 &&
      r.json.products[0].price === 88.5);

    // 改设置后重新读取
    r = await req('PUT', '/api/admin/settings',
      { settings: { shopName: '浙江新灵电气有限公司', contactPhone: '13353341213', payNotice: '新说明' } },
      cookie);
    check('后台改设置成功', r.status === 200 && r.json.settings.payNotice === '新说明');
    r = await req('GET', '/api/bootstrap');
    check('客户重新读取到新设置', r.json.settings.payNotice === '新说明');

    // 改价后下单按新价
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p2', qty: 2 }], receiver: '李四',
      phone: '13900139000', address: '浙江省宁波市测试街2号'
    });
    check('新产品下单金额 ¥398', r.status === 201 && r.json.order.totalAmount === 398, r.json);
    const orderId2 = r.json.order.id;

    // 同一手机号再次下单（公司名称更新），用于客户聚合
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p2', qty: 1 }], receiver: '张三', company: '测试公司新址',
      phone: '13800138000', address: '浙江省杭州市新址路9号', orderRemark: '加急'
    });
    check('老客户再次下单成功', r.status === 201, r.json);

    // 我的客户：按手机号聚合 + 搜索
    r = await req('GET', '/api/admin/customers', null, cookie);
    const cust = (r.json.customers || []).find(c => c.phone === '13800138000');
    check('客户按手机号聚合', r.status === 200 && !!cust && cust.orderCount === 2, r.json);
    check('客户显示最新公司/地址', cust.company === '测试公司新址' &&
      cust.address === '浙江省杭州市新址路9号', cust);
    check('客户累计金额 ¥202', cust.totalAmount === 202, cust);
    check('客户下单记录含备注与产品', cust.orders[0].orderRemark === '加急' &&
      cust.orders[0].items[0].name === '温控表X' && cust.orders[0].items[0].qty === 1, cust.orders[0]);
    r = await req('GET', '/api/admin/customers?q=' + encodeURIComponent('测试公司新址'), null, cookie);
    check('按公司名称搜索客户', r.json.customers.length === 1 &&
      r.json.customers[0].phone === '13800138000', r.json);
    r = await req('GET', '/api/admin/customers?q=13900139000', null, cookie);
    check('按手机号搜索客户', r.json.customers.length === 1 &&
      r.json.customers[0].receiver === '李四', r.json);
    r = await req('GET', '/api/admin/customers?q=' + encodeURIComponent('不存在的公司xyz'), null, cookie);
    check('搜索无结果为空', r.json.customers.length === 0);

    // 删除订单
    r = await req('DELETE', '/api/admin/orders/' + orderId2, null, cookie);
    check('删除订单成功', r.status === 200);
    r = await req('GET', '/api/admin/orders', null, cookie);
    check('删除后剩 2 单', r.json.orders.length === 2);

    // 导入兼容：新备份含 categories/merchantRemark；旧备份无此二字段不报错
    const importOrder = {
      id: orderId, createdAt: Date.now(), status: 'paid',
      items: [{ id: 'p1787215815283', name: '吹瓶机调压表', price: 1, qty: 3,
                spec: '二线 48×48', category: '调压表', image: '', remark: '' }],
      receiver: '张三', company: '测试公司', phone: '13800138000',
      address: '浙江省杭州市测试路1号', orderRemark: '', merchantRemark: '导入的商家备注'
    };
    r = await req('POST', '/api/admin/import', {
      categories: ['温控表', '调压表', '模块', '配件'], orders: [importOrder]
    }, cookie);
    check('导入含分类与商家备注的备份', r.status === 200 &&
      r.json.categories.includes('配件'), r.json);
    r = await req('GET', '/api/admin/orders', null, cookie);
    check('导入后商家备注保留', r.json.orders[0].merchantRemark === '导入的商家备注');
    const oldOrder = Object.assign({}, importOrder);
    delete oldOrder.merchantRemark;
    r = await req('POST', '/api/admin/import', {
      products: [{ id: 'p1787215815283', name: '吹瓶机调压表', category: '调压表',
                   price: 1, description: '', spec: '二线 48×48', image: '' }],
      settings: { shopName: '浙江新灵电气有限公司' }, orders: [oldOrder]
    }, cookie);
    check('导入旧版备份不报错', r.status === 200, r.json);
    r = await req('GET', '/api/admin/orders', null, cookie);
    check('旧订单商家备注缺省为空', r.json.orders[0].merchantRemark === '');
    r = await req('GET', '/api/bootstrap');
    check('旧备份导入后分类仍完整', r.json.categories.includes('调压表') &&
      r.json.categories.includes('配件'), r.json.categories);


    // ===== 需求一：内联改价 / 删除已上架商品（模拟前端整表保存） =====
    r = await req('PUT', '/api/admin/products', { products: [
      { id: 'p1787215815283', name: '吹瓶机调压表', category: '调压表', price: 123.45,
        description: '', spec: '二线 48×48', image: '' },
      { id: 'p-del', name: '待删除商品', category: '温控表', price: 10,
        description: '', spec: '', image: '' }
    ] }, cookie);
    check('改价保存成功', r.status === 200 && r.json.products[0].price === 123.45, r.json);
    r = await req('GET', '/api/bootstrap');
    check('客户页立即看到新价格', r.json.products[0].price === 123.45);
    r = await req('PUT', '/api/admin/products', { products: [
      { id: 'p1787215815283', name: '吹瓶机调压表', category: '调压表', price: 123.45,
        description: '', spec: '二线 48×48', image: '' }
    ] }, cookie);
    check('删除已上架商品成功', r.status === 200 && r.json.products.length === 1);
    r = await req('GET', '/api/bootstrap');
    check('客户页不再显示已删商品', !r.json.products.some(p => p.id === 'p-del'));
    r = await req('GET', '/api/admin/orders', null, cookie);
    check('删商品不影响已有订单快照', r.json.orders[0].items[0].name === '吹瓶机调压表');

    // ===== 需求三：企业微信 Webhook 设置 / 校验 / 不回显 / 测试提醒 =====
    r = await req('PUT', '/api/admin/settings', { settings: {
      shopName: '浙江新灵电气有限公司', wecomWebhook: 'https://evil.example.com/hook'
    } }, cookie);
    check('非企业微信 Webhook 被拦截 400', r.status === 400, r.json);
    r = await req('PUT', '/api/admin/settings', { settings: {
      shopName: '浙江新灵电气有限公司', wecomWebhook: mockWebhook
    } }, cookie);
    check('保存 Webhook 成功且只返回已设置状态', r.status === 200 &&
      r.json.wecomWebhookSet === true && !('wecomWebhook' in r.json.settings), r.json);
    r = await req('GET', '/api/bootstrap', null, cookie);
    check('登录后 bootstrap 显示已设置且不回显地址', r.json.admin.wecomWebhookSet === true &&
      !r.text.includes('testkey123'));
    r = await req('GET', '/api/bootstrap');
    check('未登录 bootstrap 不泄露 Webhook 状态与地址',
      r.json.admin.wecomWebhookSet === false && !r.text.includes('testkey123'));
    const msgsBefore = wecomMsgs.length;
    r = await req('POST', '/api/admin/wecom-test', {}, cookie);
    check('发送测试提醒成功', r.status === 200, r.json);
    check('mock 收到测试提醒', wecomMsgs.length === msgsBefore + 1 &&
      wecomMsgs[wecomMsgs.length - 1].msgtype === 'markdown' &&
      wecomMsgs[wecomMsgs.length - 1].markdown.content.includes('测试提醒'),
      wecomMsgs[wecomMsgs.length - 1]);

    // ===== 需求四：设备令牌「我的订单」隔离 + 下单触发企业微信提醒 =====
    const tokenA = 'device-token-aaaa-1111';
    const tokenB = 'device-token-bbbb-2222';
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p1787215815283', qty: 2 }], receiver: '王五', company: '令牌测试公司',
      phone: '13700137000', address: '上海市浦东新区测试路3号',
      orderRemark: '请尽快发货', deviceToken: tokenA
    });
    check('带设备令牌下单成功', r.status === 201, r.json);
    check('下单响应不含令牌哈希', !('deviceTokenHash' in r.json.order));
    const tokenOrderId = r.json.order.id;
    for (let i = 0; i < 30 && wecomMsgs.length < msgsBefore + 2; i++) await sleep(100);
    const notify = wecomMsgs[wecomMsgs.length - 1];
    check('下单触发企业微信新订单提醒', !!notify && notify.msgtype === 'markdown' &&
      notify.markdown.content.includes('新订单提醒') &&
      notify.markdown.content.includes(tokenOrderId) &&
      notify.markdown.content.includes('令牌测试公司') &&
      notify.markdown.content.includes('吹瓶机调压表') &&
      notify.markdown.content.includes('246.90'), notify);
    r = await req('POST', '/api/my-orders', { deviceToken: tokenA });
    check('A 设备能看到自己的订单', r.status === 200 && r.json.orders.length === 1 &&
      r.json.orders[0].id === tokenOrderId &&
      r.json.orders[0].items[0].name === '吹瓶机调压表' &&
      r.json.orders[0].items[0].qty === 2, r.json);
    check('旧订单（无令牌）不出现在我的订单', !r.json.orders.some(o => o.id === orderId));
    r = await req('POST', '/api/my-orders', { deviceToken: tokenB });
    check('B 设备看不到 A 的订单', r.status === 200 && r.json.orders.length === 0, r.json);
    r = await req('POST', '/api/my-orders', {});
    check('无令牌查不到订单', r.status === 200 && r.json.orders.length === 0);
    r = await req('POST', '/api/my-orders', { deviceToken: '13800138000' });
    check('仅凭手机号查不到订单', r.status === 200 && r.json.orders.length === 0);

    // 清除 Webhook 后下单不再提醒
    r = await req('PUT', '/api/admin/settings', { settings: {
      shopName: '浙江新灵电气有限公司', wecomWebhook: ''
    } }, cookie);
    check('清除 Webhook 成功', r.status === 200 && r.json.wecomWebhookSet === false, r.json);
    const msgsAfterClear = wecomMsgs.length;
    r = await req('POST', '/api/orders', {
      items: [{ id: 'p1787215815283', qty: 1 }], receiver: '赵六',
      phone: '13600136000', address: '广州市天河区测试路4号', deviceToken: tokenB
    });
    check('清除后下单仍成功', r.status === 201, r.json);
    await sleep(400);
    check('清除 Webhook 后不再发送提醒', wecomMsgs.length === msgsAfterClear);
    r = await req('POST', '/api/admin/wecom-test', {}, cookie);
    check('未设置时测试提醒被拒 400', r.status === 400, r.json);

    // 登出后被拒
    r = await req('POST', '/api/admin/logout', {}, cookie2);
    check('登出成功', r.status === 200);
    r = await req('GET', '/api/admin/orders', null, cookie2);
    check('登出后会话失效 401', r.status === 401);

    // 登录限流：连错 5 次锁定
    for (let i = 0; i < 5; i++) await req('POST', '/api/admin/login', { password: 'Wrong1234' });
    r = await req('POST', '/api/admin/login', { password: 'Test1234' });
    check('连续输错后锁定 429', r.status === 429, r.json);

    // 数据落盘检查：密码为 scrypt 哈希，无明文
    const saved = fs.readFileSync(dataFile, 'utf8');
    check('数据文件无明文密码', !saved.includes('Test1234'));
    check('数据文件含订单', saved.includes(orderId));
  } finally {
    child.kill();
    mock.close();
    try { fs.unlinkSync(dataFile); } catch (e) {}
  }
  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
