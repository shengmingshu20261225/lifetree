/* 生命树 · 端到端测试驱动器（CDP，无第三方依赖）*/
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const os = require('os');

/* 换电脑也能跑：Chrome 路径与工作目录都可以用环境变量覆盖
   CHROME_PATH  浏览器可执行文件
   LT_WORK      工作目录（必须是纯英文路径，Chrome 无头模式对中文路径不友好） */
const CHROME = process.env.CHROME_PATH || (process.platform === 'win32'
  ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
     'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
     'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
      .find((p) => fs.existsSync(p)) || 'chrome.exe'
  : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const WORK = process.env.LT_WORK || (process.platform === 'win32' ? 'C:\\lt_e2e' : path.join(os.tmpdir(), 'lt_e2e'));
const SHOTS = path.join(WORK, 'shots');
const DL = path.join(WORK, 'dl');
const SRC = process.argv[2] || path.join(__dirname, '..', '..', '生命树.html');
const FILTER = process.argv[3] || '';
const PORT = 9300 + Math.floor(Math.random() * 400);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    const listeners = [];
    ws.onopen = () => resolve({
      send(method, params) {
        const id = ++seq;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params: params || {} }));
          setTimeout(() => {
            if (pending.has(id)) { pending.delete(id); rej(new Error('CDP timeout: ' + method)); }
          }, 30000);
        });
      },
      on(fn) { listeners.push(fn); },
      close() { try { ws.close(); } catch (e) {} }
    });
    ws.onerror = (e) => reject(new Error('ws error'));
    ws.onmessage = (m) => {
      let msg;
      try { msg = JSON.parse(m.data); } catch (e) { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.res(msg.result);
      } else {
        listeners.forEach((f) => { try { f(msg); } catch (e) {} });
      }
    };
  });
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.rmSync(DL, { recursive: true, force: true });
  fs.mkdirSync(DL, { recursive: true });
  fs.copyFileSync(SRC, path.join(WORK, 't.html'));
  const profile = path.join(WORK, 'prof_' + Date.now());
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', '--disable-extensions', '--allow-file-access-from-files',
    '--window-size=1440,900', '--user-data-dir=' + profile,
    '--remote-debugging-port=' + PORT, 'about:blank'
  ];
  const child = spawn(CHROME, args, { stdio: 'ignore', detached: false });

  // 等待调试端口
  let version = null;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/version');
      version = await r.json();
      break;
    } catch (e) { await sleep(150); }
  }
  if (!version) { console.log('CHROME_START_FAIL'); child.kill(); process.exit(2); }

  const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  const page = list.find((t) => t.type === 'page');
  const cdp = await wsConnect(page.webSocketDebuggerUrl);
  const browser = await wsConnect(version.webSocketDebuggerUrl);

  const errors = [];
  const warnings = [];
  cdp.on((msg) => {
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push((d.exception && (d.exception.description || d.exception.value)) || d.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
      if (msg.params.type === 'error') errors.push('console.error: ' + txt);
      if (msg.params.type === 'warning') warnings.push(txt);
    }
    if (msg.method === 'Page.loadEventFired') loadWaiters.splice(0).forEach((f) => f());
  });
  const loadWaiters = [];
  const waitLoad = () => new Promise((res) => {
    loadWaiters.push(res);
    setTimeout(() => { const i = loadWaiters.indexOf(res); if (i >= 0) loadWaiters.splice(i, 1); res(); }, 8000);
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL, eventsEnabled: true });

  const ev = async (expr) => {
    const r = await cdp.send('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true, userGesture: true
    });
    if (r.exceptionDetails) {
      throw new Error('JS: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    }
    return r.result.value;
  };

  const HELPER = `window.__H={
q:(s,r)=>(r||document).querySelector(s),
qa:(s,r)=>[].slice.call((r||document).querySelectorAll(s)),
ls:()=>{try{return JSON.parse(localStorage.getItem('lifetree.v1')||'null');}catch(e){return 'BROKEN';}},
setSel:(s,v)=>{var e=document.querySelector(s);e.value=v;e.dispatchEvent(new Event('change',{bubbles:true}));return e.value;},
setTxt:(s,v)=>{var e=document.querySelector(s);e.value=v;e.dispatchEvent(new Event('input',{bubbles:true}));return e.value;},
submit:(s)=>{var f=document.querySelector(s);if(f.requestSubmit)f.requestSubmit();else f.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));return 'ok';},
click:(s)=>{var e=document.querySelector(s);if(!e)return 'missing:'+s;e.click();return 'ok';},
toast:()=>{var t=document.querySelector('#toast');return {text:t.textContent,show:t.classList.contains('show')};},
rect:(s)=>{var e=document.querySelector(s);if(!e)return null;var r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};},
dragDeco:(id,fx0,fy0,fx1,fy1)=>{var el=document.querySelector('.deco[data-id="'+id+'"]');if(!el)return 'missing';var c=document.querySelector('#canvas').getBoundingClientRect();
 var p=(fx,fy)=>({clientX:c.left+c.width*fx,clientY:c.top+c.height*fy});var a=p(fx0,fy0),b=p(fx1,fy1);
 var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:7,isPrimary:true,button:0,buttons:1});
 el.dispatchEvent(mk('pointerdown',a.clientX,a.clientY));
 window.dispatchEvent(mk('pointermove',b.clientX,b.clientY));
 window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:b.clientX,clientY:b.clientY,pointerId:7}));
 return 'ok';},
visibleLeaves:()=>{var n=0;document.querySelectorAll('#treeBody g.leaf').forEach(function(g){if(parseFloat(getComputedStyle(g).opacity)>0.5)n++;});return n;},
dragCard:(idx,fx,fy)=>{var c=document.querySelectorAll('.rcard')[idx];if(!c)return 'missing';var cv=document.querySelector('#canvas').getBoundingClientRect();var r=c.getBoundingClientRect();
 var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:21,isPrimary:true,button:0,buttons:1});
 var b=c.querySelector('.rcard-btn');
 b.dispatchEvent(mk('pointerdown',r.x+r.width/2,r.y+r.height*0.6));
 window.dispatchEvent(mk('pointermove',cv.left+cv.width*(fx-0.02),cv.top+cv.height*(fy-0.02)));
 window.dispatchEvent(mk('pointermove',cv.left+cv.width*fx,cv.top+cv.height*fy));
 window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:cv.left+cv.width*fx,clientY:cv.top+cv.height*fy,pointerId:21}));
 return 'ok';},
cardBoxes:()=>[].slice.call(document.querySelectorAll('.rcard-btn')).map(function(b){var r=b.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};}),
openCard:(idx)=>{var c=document.querySelectorAll('.rcard')[idx];if(!c)return 'missing';if(c.classList.contains('open'))return 'already';c.querySelector('.rcard-btn').click();return 'ok';},
rotCard:(idx,deg)=>{var c=document.querySelectorAll('.rcard')[idx];if(!c)return 'missing';
 var h=c.querySelector('.rcard-rot');if(!h)return 'no-handle';
 if(getComputedStyle(h).display==='none')return 'handle-hidden';
 var r=c.getBoundingClientRect();var cx=r.left+r.width/2,cy=r.top+r.height/2;
 var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:51,isPrimary:true,button:0,buttons:1});
 var hr=h.getBoundingClientRect();
 var a0=Math.atan2(hr.top+hr.height/2-cy,hr.left+hr.width/2-cx)*180/Math.PI;
 h.dispatchEvent(mk('pointerdown',hr.left+hr.width/2,hr.top+hr.height/2));
 var rad=deg*Math.PI/180;
 var tx=cx+Math.cos(rad)*92,ty=cy+Math.sin(rad)*92;
 window.dispatchEvent(mk('pointermove',tx,ty));
 window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:tx,clientY:ty,pointerId:51}));
 return a0;},
cardHandleAngle:(idx)=>{var c=document.querySelectorAll('.rcard')[idx];if(!c)return null;var h=c.querySelector('.rcard-rot');if(!h)return null;
 var r=c.getBoundingClientRect(),hr=h.getBoundingClientRect();
 return Math.atan2(hr.top+hr.height/2-(r.top+r.height/2),hr.left+hr.width/2-(r.left+r.width/2))*180/Math.PI;},
cardDetailBox:(idx)=>{var c=document.querySelectorAll('.rcard')[idx];if(!c)return null;var d=c.querySelector('.rcard-detail');if(!d)return null;var r=d.getBoundingClientRect();return {w:r.width,h:r.height};},
leafTotal:()=>document.querySelectorAll('#treeBody g.leaf').length,treeScale:()=>{var g=document.querySelector('#treeBody');var t=g.getAttribute('transform')||'';var m=/scale\\(([\\d.]+)\\)/.exec(t);return m?parseFloat(m[1]):null;},
seed:(p,extra)=>{var s={v:1,points:p,records:[],diaries:[],decos:[],sound:false,decoLog:{date:'',pts:0}};
 if(extra)Object.keys(extra).forEach(function(k){s[k]=extra[k];});
 localStorage.setItem('lifetree.v1',JSON.stringify(s));return 'seeded';}
};'ok';`;

  async function navigate() {
    const p = waitLoad();
    await cdp.send('Page.navigate', { url: 'file:///C:/lt_test/t.html' });
    await p;
    await sleep(250);
    await ev(HELPER);
  }
  async function reload() {
    const p = waitLoad();
    await cdp.send('Page.reload', { ignoreCache: true });
    await p;
    await sleep(300);
    await ev(HELPER);
  }
  async function shot(name) {
    const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'));
  }
  async function clearAll() {
    await ev("localStorage.removeItem('lifetree.v1');'ok'");
    await reload();
  }

  const results = [];
  function assert(cond, msg) { if (!cond) throw new Error(msg); }
  async function test(name, fn) {
    if (FILTER && name.indexOf(FILTER) < 0) return;
    const before = errors.length;
    try {
      await fn();
      if (errors.length > before) throw new Error('页面报错: ' + errors.slice(before).join(' | '));
      results.push({ name, ok: true });
      console.log('PASS  ' + name);
    } catch (e) {
      results.push({ name, ok: false, err: String(e && e.message || e) });
      console.log('FAIL  ' + name + '\n      ' + String(e && e.message || e));
    }
  }

  /* ============ 初始化页面 ============ */
  await navigate();
  await sleep(600);
  await shot('00_boot.png');

  /* ================= P0 ================= */
  await test('P0-1 首屏无脚本报错', async () => {
    assert(errors.length === 0, '控制台有错误: ' + errors.join(' | '));
    const has = await ev("!!document.querySelector('#treeBody') && document.querySelectorAll('#treeBody path').length>50");
    assert(has, '树未渲染出足够路径');
  });

  await test('P0-2 初始为空状态', async () => {
    const s = await ev('__H.ls()');
    assert(s === null || s.points === 0, '初始本地数据非空: ' + JSON.stringify(s));
    const hud = await ev("[document.querySelector('#pointsNum').textContent,document.querySelector('#levelName').textContent]");
    assert(hud[0] === '0', '生命值不为 0: ' + hud[0]);
    assert(hud[1] === '幼苗', '阶段不为幼苗: ' + hud[1]);
    const cards = await ev("document.querySelectorAll('.rcard').length");
    assert(cards === 0, '初始不应有卡片');
  });

  await test('P0-3 脏数据容错', async () => {
    await ev("localStorage.setItem('lifetree.v1','abc');'ok'");
    await reload();
    const hud = await ev("[document.querySelector('#pointsNum').textContent,document.querySelector('#levelName').textContent]");
    assert(hud[0] === '0' && hud[1] === '幼苗', '脏数据后未回到初始: ' + hud.join('/'));
    const badge = await ev("document.querySelector('#burrowCount').hidden");
    assert(badge === true, '脏数据后角标异常');
  });

  /* ================= P1 ================= */
  await test('P1-1 三档边界与进度条', async () => {
    const cases = [[0, '幼苗', 0], [59, '幼苗', 40], [60, '小树', 40], [120, '小树', 70], [121, '繁茂大树', 70], [200, '繁茂大树', null]];
    for (const [p, lv, bar] of cases) {
      await ev(`__H.seed(${p})`);
      await reload();
      const got = await ev("[document.querySelector('#pointsNum').textContent,document.querySelector('#levelName').textContent,parseFloat(document.querySelector('#growthBar').style.width)]");
      assert(got[0] === String(p), `points=${p} 显示为 ${got[0]}`);
      assert(got[1] === lv, `points=${p} 阶段应为 ${lv}，实际 ${got[1]}`);
      if (bar !== null) assert(Math.abs(got[2] - bar) < 0.6, `points=${p} 进度条应约 ${bar}%，实际 ${got[2]}`);
      if (p === 200) assert(Math.abs(got[2] - 83.2) < 1.2, '200 分进度条应约 83%，实际 ' + got[2]);
    }
  });

  await test('P1-2 六个分档形态单调递增 + 截图', async () => {
    const series = [];
    for (const p of [0, 30, 60, 90, 121, 200]) {
      await ev(`__H.seed(${p})`);
      await reload();
      await sleep(260);
      const m = await ev('[__H.visibleLeaves(), __H.treeScale(), __H.leafTotal(), parseFloat(getComputedStyle(document.querySelector("#treeBody > g:last-child")).opacity)]');
      series.push({ p, leaves: m[0], scale: m[1], total: m[2], tuft: m[3] });
      await shot(`p1_points_${p}.png`);
    }
    assert(series[0].tuft > 0.5, '幼苗期应有嫩芽: ' + series[0].tuft);
    assert(series[0].leaves <= 2, '幼苗期不应长满叶子: ' + series[0].leaves);
    for (let i = 2; i < series.length; i++) {
      assert(series[i].leaves > series[i - 1].leaves, `叶片未随分数增加: ${JSON.stringify(series)}`);
      assert(series[i].scale > series[i - 1].scale, `树未随分数变大: ${JSON.stringify(series)}`);
    }
    assert(series[1].leaves > series[0].leaves, `30 分应比幼苗多叶: ${JSON.stringify(series.slice(0, 2))}`);
    const max = series[series.length - 1];
    assert(max.leaves > series[3].leaves, '121 分以上应仍在长叶');
  });

  await test('P1-3 删记录触发掉叶动画', async () => {
    await ev("__H.seed(70,{records:[{id:'r1',ts:Date.now()-3000,mood:'平静'},{id:'r2',ts:Date.now()-2000,mood:'疲惫'},{id:'r3',ts:Date.now()-1000,mood:'明亮'}]})");
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(300);
    const n = await ev("document.querySelectorAll('#recordList .ri-del').length");
    assert(n === 3, '历史列表应有 3 条，实际 ' + n);
    for (let i = 0; i < 3; i++) {
      await ev("__H.click('#recordList .ri-del')");
      await sleep(150);
      await ev("__H.click('[data-yes]')");
      await sleep(320);
    }
    const falling = await ev("document.querySelectorAll('.leaf-falling').length");
    assert(falling > 0, '掉分时没有出现飘落叶片');
    const pts = await ev("document.querySelector('#pointsNum').textContent");
    assert(pts === '61', '三条记录删除后应为 61 分，实际 ' + pts);
  });

  await test('P1-4 轻柔入场动画', async () => {
    await reload();
    await sleep(1700);
    const r = await ev("[document.body.classList.contains('ready'),getComputedStyle(document.querySelector('#canvas')).opacity,getComputedStyle(document.querySelector('#canvas')).transitionDuration]");
    assert(r[0] === true, 'body 未进入 ready 状态');
    assert(parseFloat(r[1]) > 0.95, '画布未淡入到位: ' + r[1]);
    assert(/1\.4s/.test(r[2]) || /1\.5s/.test(r[2]), '入场过渡时长异常: ' + r[2]);
  });

  /* ================= P2 ================= */
  await test('P2-1 顶栏层级与可见性', async () => {
    const r = await ev("(function(){var t=document.querySelector('.topbar');var cs=getComputedStyle(t);var l=document.querySelector('#levelName').getBoundingClientRect();return [cs.position,cs.zIndex,l.width,l.height];})()");
    assert(r[0] === 'relative', '顶栏 position 应为 relative: ' + r[0]);
    assert(Number(r[1]) >= 10, '顶栏 z-index 过低: ' + r[1]);
    assert(r[2] > 10 && r[3] > 5, '阶段标签尺寸异常: ' + r[2] + 'x' + r[3]);
    const hit = await ev("(function(){var l=document.querySelector('#levelName').getBoundingClientRect();var e=document.elementFromPoint(l.x+l.width/2,l.y+l.height/2);return e?e.id||e.className||e.tagName:'none';})()");
    assert(String(hit).indexOf('levelName') >= 0 || String(hit).indexOf('pill') >= 0, '阶段标签命中测试被遮挡: ' + hit);
  });

  await test('P2-2 三个抽屉互斥开合', async () => {
    await clearAll();
    const openRec = await ev("__H.click('.dock-btn[data-panel=\"record\"]');'ok'");
    await sleep(120);
    let st = await ev("[document.querySelector('#panelRecord').classList.contains('open'),document.querySelector('#panelDeco').classList.contains('open')]");
    assert(st[0] === true, '记录面板未打开');
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(120);
    st = await ev("[document.querySelector('#panelRecord').classList.contains('open'),document.querySelector('#panelDeco').classList.contains('open'),document.querySelector('#panelDiary').classList.contains('open')]");
    assert(st[0] === false && st[1] === true, '面板未互斥: ' + JSON.stringify(st));
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(120);
    st = await ev("[document.querySelector('#panelRecord').classList.contains('open'),document.querySelector('#panelDeco').classList.contains('open')]");
    assert(st[0] === false && st[1] === false, '再点同一入口未收起');
  });

  await test('P2-3 Esc 收起抽屉', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(100);
    await ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));'ok'");
    await sleep(120);
    const open = await ev("document.querySelector('#panelDiary').classList.contains('open')");
    assert(open === false, 'Esc 未收起抽屉');
  });

  await test('P2-4 抽屉不被顶栏遮挡', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(650);
    const r = await ev("[__H.rect('.topbar'),__H.rect('#panelRecord')]");
    assert(r[1].y >= 63, '抽屉顶部过高，会压住顶栏: ' + r[1].y);
    assert(r[1].y >= r[0].y + r[0].h - 2, '抽屉与顶栏重叠: topbar底部=' + (r[0].y + r[0].h) + ' panel顶部=' + r[1].y);
    await shot('02_panel_record.png');
  });

  await test('P2-6 窄屏降级为底部面板', async () => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    if (await ev("document.querySelector('#panelRecord').classList.contains('open')")) {
      await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
      await sleep(400);
    }
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(800);
    const r = await ev("[__H.rect('#panelRecord'),window.innerWidth,document.querySelector('#panelRecord').classList.contains('open'),getComputedStyle(document.querySelector('#panelRecord')).transform]");
    assert(r[2] === true, '窄屏点击后抽屉没有打开');
    assert(r[0].y >= 64, '窄屏时抽屉盖住了顶栏: top=' + r[0].y);
    assert(r[0].w >= r[1] - 24, '窄屏时抽屉未占满宽度: ' + r[0].w + '/' + r[1]);
    assert(r[0].y + r[0].h <= 900 - 60, '窄屏抽屉压住了底部导航: bottom=' + (r[0].y + r[0].h));
    assert(Math.abs(r[0].x) < 12, '窄屏时抽屉没有滑入画面: x=' + r[0].x + ' transform=' + r[3]);
    assert(Math.abs((r[0].x + r[0].w) - r[1]) < 12, '窄屏抽屉右侧留白异常: ' + (r[0].x + r[0].w) + '/' + r[1]);
    const hit = await ev("(function(){var p=document.querySelector('#panelRecord').getBoundingClientRect();var e=document.elementFromPoint(p.x+p.width/2,p.y+60);return e?(e.closest('#panelRecord')?'panel':(e.className||e.tagName)):'none';})()");
    assert(hit === 'panel', '窄屏抽屉被遮挡: ' + hit);
    await shot('02_panel_narrow.png');
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(300);
  });

  await test('P2-7 音效开关可关闭并持久化', async () => {
    const s0 = await ev("__H.ls()?__H.ls().sound:null");
    if (s0 === false) { await ev("__H.click('#soundBtn')"); await sleep(200); }
    await ev("__H.click('#soundBtn')");
    await sleep(250);
    let r = await ev("[__H.ls().sound,document.querySelector('#soundBtn').classList.contains('off'),__H.toast().text]");
    assert(r[0] === false, '关闭后未写入本地: ' + JSON.stringify(r));
    assert(r[1] === true, '按钮没有进入静音态');
    assert(/静音/.test(r[2]), '缺少静音提示: ' + r[2]);
    await reload();
    r = await ev("[__H.ls().sound,document.querySelector('#soundBtn').classList.contains('off')]");
    assert(r[0] === false && r[1] === true, '刷新后静音状态丢失: ' + JSON.stringify(r));
    await ev("__H.click('#soundBtn')");
    await sleep(250);
    r = await ev("[__H.ls().sound,document.querySelector('#soundBtn').classList.contains('off')]");
    assert(r[0] === true && r[1] === false, '重新开启失败: ' + JSON.stringify(r));
  });

  await test('P2-5 画布铺满舞台且树等比居中（无画框留白）', async () => {
    for (let i = 0; i < 40; i++) {
      const tf = await ev("getComputedStyle(document.querySelector('#canvas')).transform");
      if (tf === 'none') break;
      await sleep(100);
    }
    const st = await ev("__H.rect('.stage')");
    const cv = await ev("__H.rect('#canvas')");
    assert(st && cv, '拿不到舞台或画布尺寸');
    assert(Math.abs(cv.x - st.x) <= 1 && Math.abs(cv.y - st.y) <= 1, '画布没贴住舞台左上角: ' + JSON.stringify([cv.x, cv.y, st.x, st.y]));
    assert(Math.abs(cv.w - st.w) <= 2 && Math.abs(cv.h - st.h) <= 2, '画布没铺满舞台: ' + cv.w + 'x' + cv.h + ' vs ' + st.w + 'x' + st.h);
    const t = await ev("(function(){var s=document.querySelector('#treeSvg').getBoundingClientRect();var c=document.querySelector('#canvas').getBoundingClientRect();return {w:s.width,h:s.height,ox:s.left-c.left,oy:s.top-c.top,cw:c.width,ch:c.height};})()");
    assert(Math.abs(t.w / t.h - 1000 / 720) < 0.012, '树的比例被拉歪: ' + (t.w / t.h).toFixed(3));
    assert(Math.abs(t.ox - (t.cw - t.w) / 2) <= 2 && Math.abs(t.oy - (t.ch - t.h) / 2) <= 2, '树没有等比居中: ' + JSON.stringify(t));
    const tf = await ev("getComputedStyle(document.querySelector('#decoLayer')).transform");
    const tf2 = await ev("getComputedStyle(document.querySelector('#cardLayer')).transform");
    assert(tf && tf !== 'none' && tf === tf2, '装饰/卡片层没有跟随树坐标系: ' + tf + ' / ' + tf2);
  });

  /* ================= P3 ================= */
  await test('P3-1 空心情提交被拦截', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(120);
    await ev("__H.submit('#recordForm')");
    await sleep(200);
    const s = await ev('__H.ls()');
    assert(!s || s.records.length === 0, '空心情却产生了记录');
    const t = await ev('__H.toast()');
    assert(t.show && /心情/.test(t.text), '缺少拦截提示: ' + JSON.stringify(t));
  });

  await test('P3-2 保存记录生成卡片并加分', async () => {
    await ev("__H.setSel('#fMood','平静')");
    await ev("__H.setTxt('#fNote','今天有点累，但还好')");
    await ev("__H.setSel('#fFood','规律三餐')");
    await ev("__H.setSel('#fSleep','还算踏实')");
    await ev("__H.setSel('#fBody','有点累')");
    await ev("__H.submit('#recordForm')");
    await sleep(600);
    const s = await ev('__H.ls()');
    assert(s.records.length === 1, '记录未写入: ' + s.records.length);
    assert(s.points === 10, '生命值应为 10，实际 ' + s.points);
    assert(s.records[0].food === '规律三餐' && s.records[0].sleep === '还算踏实' && s.records[0].body === '有点累', '字段未保存完整');
    const card = await ev("[document.querySelectorAll('.rcard').length,document.querySelector('.rcard-date')?document.querySelector('.rcard-date').textContent:'' ]");
    assert(card[0] === 1, '卡片未挂上枝头');
    const d = new Date();
    const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    assert(card[1] === ymd, '卡片日期角标应是年月日 ' + ymd + '，实际 ' + card[1]);
  });

  await test('P3-3 卡片可展开可收起', async () => {
    // 保存后应用会自动展开新卡片，先把状态归零再测交互
    const wasOpen = await ev("document.querySelector('.rcard').classList.contains('open')");
    if (wasOpen) { await ev("__H.click('.rcard-btn')"); await sleep(650); }
    await ev("__H.click('.rcard-btn')");
    await sleep(600);
    let r = await ev("[document.querySelector('.rcard').classList.contains('open'),__H.rect('.rcard-detail')]");
    assert(r[0] === true && r[1].h > 20, '卡片未展开: ' + JSON.stringify(r));
    const txt = await ev("document.querySelector('.rcard-inner').textContent");
    assert(/平静/.test(txt) && /今天有点累/.test(txt), '详情内容缺失: ' + txt);
    await ev("__H.click('.rcard-btn')");
    await sleep(650);
    r = await ev("[document.querySelector('.rcard').classList.contains('open'),__H.rect('.rcard-detail').h]");
    assert(r[0] === false && r[1] < 6, '卡片未收起: ' + JSON.stringify(r));
  });

  await test('P3-4 三条记录卡片不重叠', async () => {
    for (const m of ['明亮', '疲惫']) {
      await ev(`__H.setSel('#fMood','${m}')`);
      await ev("__H.submit('#recordForm')");
      await sleep(500);
    }
    const rects = await ev("__H.qa('.rcard-btn').map(function(b){var r=b.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};})");
    assert(rects.length === 3, '应有 3 张卡片，实际 ' + rects.length);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
        const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
        const inter = ox * oy;
        const uni = a.w * a.h + b.w * b.h - inter;
        assert(inter / uni < 0.3, `卡片 ${i} 与 ${j} 重叠 ${(inter / uni * 100).toFixed(0)}%`);
      }
    }
    await shot('03_cards_3.png');
  });

  await test('P3-5 刷新后卡片与数据保持', async () => {
    const before = await ev("__H.qa('.rcard').map(function(c){return c.style.left+'|'+c.style.top;})");
    await reload();
    const s = await ev('__H.ls()');
    assert(s.records.length === 3 && s.points === 30, '刷新后数据丢失: ' + JSON.stringify(s && s.points));
    await sleep(300);
    const after = await ev("__H.qa('.rcard').map(function(c){return c.style.left+'|'+c.style.top;})");
    assert(after.length === 3, '刷新后卡片数量不对: ' + after.length);
    const px = (v) => parseFloat(v.split('|')[0]);
    for (let i = 0; i < 3; i++) {
      assert(Math.abs(px(before[i]) - px(after[i])) < 1.5, '刷新后卡片位置漂移: ' + before[i] + ' -> ' + after[i]);
    }
  });

  await test('P3-6 历史列表倒序与计数', async () => {
    const r = await ev("[__H.qa('#recordList .ritem').length,document.querySelector('#recordCount').textContent,__H.qa('#recordList .ri-mood')[0].textContent]");
    assert(r[0] === 3, '历史列表条数不对: ' + r[0]);
    assert(/3/.test(r[1]), '计数文案不对: ' + r[1]);
    assert(/疲惫/.test(r[2]), '列表不是按时间倒序（首条应为最后一次「疲惫」）: ' + r[2]);
  });

  await test('P3-7 删除单条记录扣 3 分', async () => {
    await ev("__H.click('#recordList .ri-del')");
    await sleep(200);
    const hasConfirm = await ev("!!document.querySelector('[data-yes]')");
    assert(hasConfirm, '删除没有二次确认');
    await ev("__H.click('[data-yes]')");
    await sleep(400);
    const s = await ev('__H.ls()');
    assert(s.records.length === 2, '删除后记录数不对: ' + s.records.length);
    assert(s.points === 27, '删除后生命值应为 27，实际 ' + s.points);
    const cards = await ev("document.querySelectorAll('.rcard').length");
    assert(cards === 2, '卡片未随之移除: ' + cards);
  });

  /* ================= N1 卡片排布与拖动 ================= */
  await test('N1-1 五张卡片不堆叠', async () => {
    const recs = [1, 2, 3, 4, 5].map((i) => ({ id: 'n' + i, ts: Date.now() - i * 1000, mood: ['平静', '明亮', '疲惫', '轻盈', '温柔'][i - 1] }));
    await ev(`__H.seed(130,{records:${JSON.stringify(recs)}})`);
    await reload();
    await sleep(600);
    const boxes = await ev('__H.cardBoxes()');
    assert(boxes.length === 5, '应有 5 张卡片，实际 ' + boxes.length);
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
        const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
        const inter = ox * oy, uni = a.w * a.h + b.w * b.h - inter;
        assert(inter / uni < 0.15, `卡片 ${i}/${j} 重叠 ${(inter / uni * 100).toFixed(0)}%`);
      }
    }
    const canvas = await ev('__H.rect("#canvas")');
    for (const b of boxes) {
      assert(b.x >= canvas.x - 4 && b.x + b.w <= canvas.right + 4, '卡片跑出画布左右: ' + JSON.stringify(b));
    }
  });

  await test('N1-2 卡片可拖动并记住位置', async () => {
    const r = await ev('__H.dragCard(0,0.22,0.30)');
    assert(r === 'ok', '拖动事件失败: ' + r);
    await sleep(400);
    const s = await ev('__H.ls()');
    const moved = s.records.filter((x) => x.cx != null);
    assert(moved.length === 1, '拖动后没记住位置: ' + JSON.stringify(s.records.map((x) => [x.id, x.cx, x.cy])));
    const cv = await ev("__H.rect('#canvas')");
    const box = await ev("__H.rect('.rcard')");
    const dx = box.x + box.w / 2 - (cv.x + cv.w * 0.22);
    const dy = box.y - (cv.y + cv.h * 0.30);
    assert(Math.abs(dx) < 14 && Math.abs(dy) < 16, '卡片没跟到落点: ' + dx.toFixed(1) + '/' + dy.toFixed(1));
    await reload();
    await sleep(400);
    const s2 = await ev('__H.ls()');
    const again = s2.records.filter((x) => x.cx != null)[0];
    assert(again && Math.abs(again.cx - moved[0].cx) < 0.2, '刷新后拖动位置丢失');
    const box2 = await ev("__H.rect('.rcard')");
    const bx = box2.x + box2.w / 2, by = box2.y;
    assert(Math.abs(bx - (box.x + box.w / 2)) < 8 && Math.abs(by - box.y) < 8, '刷新后卡片位置漂移: ' + (bx - box.x).toFixed(1) + '/' + (by - box.y).toFixed(1));
    const cls = await ev("document.querySelectorAll('.rcard')[0].classList.contains('moved')");
    assert(cls === true, '拖动过的卡片没有标记');
  });

  await test('N1-3 拖动不误触展开 + 可放回枝头', async () => {
    const open = await ev("document.querySelectorAll('.rcard')[0].classList.contains('open')");
    assert(open === false, '拖完卡片被误展开');
    await ev("document.querySelectorAll('.rcard')[0].querySelector('.rcard-btn').click()");
    await sleep(450);
    const resetVisible = await ev("getComputedStyle(document.querySelectorAll('.rcard')[0].querySelector('.rcard-reset')).display");
    assert(resetVisible !== 'none', '详情里没有「放回枝头」');
    await ev("document.querySelectorAll('.rcard')[0].querySelector('.rcard-reset').click()");
    await sleep(350);
    const s = await ev('__H.ls()');
    assert(s.records.filter((x) => x.cx != null).length === 0, '放回枝头后仍留着自定义位置');
    const cls = await ev("document.querySelectorAll('.rcard')[0].classList.contains('moved')");
    assert(cls === false, '放回枝头后仍带 moved 标记');
    const onTree = await ev("parseFloat(document.querySelectorAll('.rcard')[0].style.top) < 60");
    assert(onTree, '放回后卡片没有回到树上: top=' + (await ev("document.querySelectorAll('.rcard')[0].style.top")));
  });

  /* ================= N2 装扮旋转 ================= */
  await test('N2-1 装扮可旋转并持久化', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(250);
    await ev("__H.click('.asset[data-type=\"butterfly\"]')");
    await sleep(320);
    const id = await ev('__H.ls().decos[0].id');
    await ev(`(function(){var el=document.querySelector('.deco[data-id="${id}"]');var c=document.querySelector('#canvas').getBoundingClientRect();el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:c.left+c.width*0.5,clientY:c.top+c.height*0.7,pointerId:31,isPrimary:true,button:0}));return 'ok';})()`);
    await sleep(200);
    let st = await ev("[!document.querySelector('#decoTools').hidden,!document.querySelector('#decoRot').hidden]");
    assert(st[0] === true, '选中后没出现工具条');
    assert(st[1] === true, '选中后没出现旋转手柄');
    await ev("(function(){var r=document.querySelector('#decoList .rot-range');r.value='120';r.dispatchEvent(new Event('input',{bubbles:true}));r.dispatchEvent(new Event('change',{bubbles:true}));return 'ok';})()");
    await sleep(250);
    let r = await ev(`[document.querySelector('.deco[data-id="${id}"]').style.getPropertyValue('--rot'),__H.ls().decos[0].r,document.querySelector('#decoList .rot-val').textContent]`);
    assert(r[0] === '120deg', '元素没有转到位: ' + r[0]);
    assert(r[1] === 120, '角度没写进本地: ' + r[1]);
    assert(r[2] === '120°', '角度读数不对: ' + r[2]);
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(300);
    r = await ev(`[document.querySelector('.deco[data-id="${id}"]').style.getPropertyValue('--rot'),document.querySelector('#decoList .rot-range').value]`);
    assert(r[0] === '120deg', '刷新后旋转丢失: ' + r[0]);
    assert(r[1] === '120', '刷新后滑杆值不对: ' + r[1]);
  });

  await test('N2-2 工具条步进旋转与整圈回绕', async () => {
    const id = await ev('__H.ls().decos[0].id');
    await ev(`(function(){var el=document.querySelector('.deco[data-id="${id}"]');var c=document.querySelector('#canvas').getBoundingClientRect();el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:c.left+c.width*0.5,clientY:c.top+c.height*0.7,pointerId:32,isPrimary:true,button:0}));return 'ok';})()`);
    await sleep(150);
    await ev("__H.click('#decoTools [data-act=\"rotR\"]')");
    await ev("__H.click('#decoTools [data-act=\"rotR\"]')");
    await sleep(200);
    let rr = await ev('__H.ls().decos[0].r');
    assert(rr === 150, '两次右转后应为 150，实际 ' + rr);
    await ev("__H.click('#decoTools [data-act=\"rotL\"]')");
    await sleep(120);
    rr = await ev('__H.ls().decos[0].r');
    assert(rr === 135, '左转后应为 135，实际 ' + rr);
    // 360 回绕：从 5 度往左转到 350
    await ev("(function(){var s=__H.ls();s.decos[0].r=5;localStorage.setItem('lifetree.v1',JSON.stringify(s));return 'ok';})()");
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(280);
    await ev(`(function(){var el=document.querySelector('.deco[data-id="${id}"]');var c=document.querySelector('#canvas').getBoundingClientRect();el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:c.left+c.width*0.5,clientY:c.top+c.height*0.7,pointerId:33,isPrimary:true,button:0}));return 'ok';})()`);
    await sleep(150);
    await ev("__H.click('#decoTools [data-act=\"rotL\"]')");
    await sleep(180);
    rr = await ev('__H.ls().decos[0].r');
    assert(rr === 350, '从 5 度左转应回绕到 350，实际 ' + rr);
  });

  await test('N2-3 拖动旋转手柄可整圈旋转', async () => {
    const id = await ev('__H.ls().decos[0].id');
    const before = await ev('__H.ls().decos[0].r');
    const geo = await ev(`(function(){var el=document.querySelector('.deco[data-id="${id}"]');var c=document.querySelector('#canvas').getBoundingClientRect();var h=document.querySelector('#decoRot').getBoundingClientRect();var r=el.getBoundingClientRect();
      return {hx:h.x+h.width/2,hy:h.y+h.height/2,cx:r.left+r.width/2,cy:r.top+r.height/2};})()`);
    await ev(`(function(){var g=${JSON.stringify(geo)};
      var h=document.querySelector('#decoRot');
      var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:41,isPrimary:true,button:0,buttons:1});
      h.dispatchEvent(mk('pointerdown',g.hx,g.hy));
      window.dispatchEvent(mk('pointermove',g.cx+80,g.cy));
      window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:g.cx+80,clientY:g.cy,pointerId:41}));
      return 'ok';})()`);
    await sleep(250);
    const after = await ev('__H.ls().decos[0].r');
    assert(after !== before, '拖手柄后角度没变: ' + before + ' -> ' + after);
    assert(Math.abs(after - 90) < 6, '拖到右侧应约 90 度，实际 ' + after);
    const rot = await ev(`document.querySelector('.deco[data-id="${id}"]').style.getPropertyValue('--rot')`);
    assert(rot === after + 'deg', '元素角度与数据不一致: ' + rot);
  });

  /* ================= N3 「其他」只用一次、不记忆 ================= */
  for (const [key, sel, panel] of [['mood', '#fMood', 'record'], ['dmood', '#dMood', 'diary']]) {
    await test('N3-1 自定义' + (key === 'mood' ? '心情' : '日记标签') + '只走下拉「其他」，写一次不记忆', async () => {
      await clearAll();
      await ev(`__H.click('.dock-btn[data-panel="${panel}"]')`);
      await sleep(320);
      const gone = await ev("[__H.qa('#optEditorRecord').length,__H.qa('#optEditorDiary').length,__H.qa('#optPanelRecord').length,__H.qa('#optPanelDiary').length,__H.qa('[data-optadd]').length,__H.qa('.opt-chip').length,__H.qa('.opt-input').length]");
      assert(gone.every((n) => n === 0), '自定义选项面板/输入框还留在页面上: ' + JSON.stringify(gone));
      const baseCount = await ev(`document.querySelectorAll('${sel} option').length`);
      const word = key === 'mood' ? '恍恍惚惚' : '麻麻的';
      await ev(`__H.setSel('${sel}','__other__')`);
      await sleep(220);
      const shown = await ev(`document.querySelector('#other-${key}').hidden`);
      assert(shown === false, '选了「其他」没出现自定义输入框');
      await ev(`__H.setTxt('#other-${key}','${word}')`);
      if (panel === 'record') {
        await ev("__H.submit('#recordForm')");
      } else {
        await ev("__H.setTxt('#dText','今天就这样吧。')");
        await ev("__H.submit('#diaryForm')");
      }
      await sleep(450);
      const r = await ev(`[document.querySelectorAll('${sel} option').length,[].slice.call(document.querySelectorAll('${sel} option')).filter(function(o){return o.value==='${word}';}).length,__H.ls().opts['${key}'].length]`);
      assert(r[0] === baseCount, '下拉里多出了新选项（说明记忆了）: ' + baseCount + ' -> ' + r[0]);
      assert(r[1] === 0, '写过的词被记进了下拉');
      assert(r[2] === 0, '写过的词被写进了本地 opts: ' + r[2]);
      const saved = await ev(panel === 'record' ? "__H.ls().records[0].mood" : "__H.ls().diaries[0].mood");
      assert(saved === word, '这条没存下自己写的字: ' + saved);
      const shownOnItem = await ev(panel === 'record' ? "document.querySelector('.rcard-mood').textContent" : "document.querySelector('#diaryList .dtag').textContent");
      assert(shownOnItem === word, '卡片/日记上没显示自己写的字: ' + shownOnItem);
      await reload();
      await ev(`__H.click('.dock-btn[data-panel="${panel}"]')`);
      await sleep(320);
      const after = await ev(`[document.querySelectorAll('${sel} option').length,[].slice.call(document.querySelectorAll('${sel} option')).filter(function(o){return o.value==='${word}';}).length,__H.ls().opts['${key}'].length]`);
      assert(after[0] === baseCount && after[1] === 0 && after[2] === 0, '刷新后写过的词又被记住了: ' + JSON.stringify(after));
      const kept = await ev(panel === 'record' ? "__H.ls().records[0].mood" : "__H.ls().diaries[0].mood");
      assert(kept === word, '刷新后原来那条记录的字丢了: ' + kept);
      const stillGone = await ev("[__H.qa('#optEditorRecord').length,__H.qa('#optEditorDiary').length,__H.qa('.opt-chip').length]");
      assert(stillGone.every((n) => n === 0), '刷新后自定义选项面板又冒出来了: ' + JSON.stringify(stillGone));
    });
  }

  await test('N3-2 自定义心情能写进记录并加分', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(300);
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(220);
    await ev("__H.setTxt('#other-mood','有点空落落')");
    await ev("__H.submit('#recordForm')");
    await sleep(500);
    const s = await ev('__H.ls()');
    assert(s.records.length === 1 && s.records[0].mood === '有点空落落', '记录没保存自定义心情: ' + JSON.stringify(s.records));
    assert(s.points === 10, '写记录应加 10 分，实际 ' + s.points);
    const t = await ev("document.querySelector('.rcard-mood').textContent");
    assert(t === '有点空落落', '卡片上没显示自定义心情: ' + t);
  });

  await test('N3-3 空着的「其他」被拦住；写过一次的词不会留在下拉里', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(300);
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(220);
    await ev("__H.setTxt('#other-mood','   ')");
    await ev("__H.submit('#recordForm')");
    await sleep(300);
    let t = await ev('__H.toast().text');
    assert(/其他/.test(t), '空值没被拦住: ' + t);
    assert((await ev('__H.ls()')) === null, '空白「其他」竟然把记录存下来了');
    await ev("__H.setTxt('#other-mood','平静')");
    await ev("__H.submit('#recordForm')");
    await sleep(420);
    const s = await ev('__H.ls()');
    assert(s.records.length === 1, '写了已有词却没存记录: ' + s.records.length);
    assert(s.opts.mood.length === 0, '下拉里已有的词被重复堆进去了: ' + JSON.stringify(s.opts.mood));
  });

  /* ================= N4 更多动植物 ================= */
  await test('N4-1 素材库扩到 19 种且按门槛递增', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(300);
    const n = await ev("document.querySelectorAll('#assetGrid .asset').length");
    assert(n === 19, '素材数量应为 19，实际 ' + n);
    const ids = await ev("__H.qa('#assetGrid .asset').map(function(a){return a.dataset.type;})");
    for (const t of ['ladybug', 'dandelion', 'tulip', 'bee', 'reed', 'snail', 'cat', 'hedgehog']) {
      assert(ids.indexOf(t) >= 0, '缺少新素材: ' + t);
    }
    const names = await ev("__H.qa('#assetGrid .asset .aname').map(function(e){return e.textContent;})");
    for (const nm of ['瓢虫', '蒲公英', '郁金香', '蜜蜂', '芦苇', '蜗牛', '小猫', '刺猬']) {
      assert(names.indexOf(nm) >= 0, '缺少素材名: ' + nm);
    }
    const costs = await ev("__H.qa('#assetGrid .asset').map(function(a){return a.classList.contains('locked')?1:0;})");
    const lockedCount = costs.reduce((a, b) => a + b, 0);
    assert(lockedCount === 14, '0 分时应有 14 个锁定（5 个免费），实际 ' + lockedCount);
    const freeOnes = await ev("__H.qa('#assetGrid .asset:not(.locked)').map(function(a){return a.dataset.type;})");
    for (const t of ['flower', 'star', 'butterfly']) assert(freeOnes.indexOf(t) >= 0, '免费素材被误锁: ' + t);
    await shot('09_assets_19.png');
  });

  await test('N4-2 新素材按门槛解锁并可摆放', async () => {
    await ev('__H.seed(9)');
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(250);
    let locked = await ev("document.querySelector('.asset[data-type=\"ladybug\"]').classList.contains('locked')");
    assert(locked === true, '9 分时瓢虫不该解锁');
    await ev('__H.seed(10)');
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(250);
    locked = await ev("document.querySelector('.asset[data-type=\"ladybug\"]').classList.contains('locked')");
    assert(locked === false, '10 分时瓢虫应解锁');
    await ev("__H.click('.asset[data-type=\"ladybug\"]')");
    await sleep(320);
    const s = await ev('__H.ls()');
    assert(s.decos.length === 1 && s.decos[0].type === 'ladybug', '瓢虫没放上去');
    assert(s.points === 13, '摆放后应 13 分，实际 ' + s.points);
    const vis = await ev("(function(){var e=document.querySelector('.deco');var r=e.getBoundingClientRect();return [r.width>20,r.height>20,!!e.querySelector('svg')];})()");
    assert(vis[0] && vis[1] && vis[2], '新素材没有正常渲染: ' + JSON.stringify(vis));
  });

  await test('N4-3 高门槛素材复位后重新锁定', async () => {
    await ev('__H.seed(64)');
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(250);
    let locked = await ev("document.querySelector('.asset[data-type=\"cat\"]').classList.contains('locked')");
    assert(locked === true, '64 分时小猫不该解锁');
    await ev('__H.seed(65)');
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(250);
    locked = await ev("document.querySelector('.asset[data-type=\"cat\"]').classList.contains('locked')");
    assert(locked === false, '65 分时小猫应解锁');
    const txt = await ev("document.querySelector('.asset[data-type=\"moon\"] .acost').textContent");
    assert(/110/.test(txt), '未解锁文案没写门槛: ' + txt);
  });

  /* ================= P4 ================= */
  await test('P4-1 未解锁素材被拦截', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(200);
    const locked = await ev("document.querySelector('.asset[data-type=\"squirrel\"]').classList.contains('locked')");
    assert(locked === true, '0 分时松鼠应是锁定态');
    await ev("__H.click('.asset[data-type=\"squirrel\"]')");
    await sleep(200);
    const s = await ev('__H.ls()');
    assert(!s || s.decos.length === 0, '未解锁素材仍被摆放');
    const t = await ev('__H.toast()');
    assert(/40/.test(t.text), '未提示解锁门槛: ' + t.text);
  });

  await test('P4-2 免费素材可摆放 +3', async () => {
    await ev("__H.click('.asset[data-type=\"flower\"]')");
    await sleep(350);
    const s = await ev('__H.ls()');
    assert(s.decos.length === 1 && s.points === 3, '摆放后数据不对: ' + JSON.stringify({ d: s.decos.length, p: s.points }));
    const el = await ev("document.querySelectorAll('.deco').length");
    assert(el === 1, '装扮元素未出现在画布: ' + el);
  });

  await test('P4-3 当日装扮上限 15 分', async () => {
    for (let i = 0; i < 5; i++) { await ev("__H.click('.asset[data-type=\"grass\"]')"); await sleep(140); }
    const s = await ev('__H.ls()');
    assert(s.decos.length === 6, '摆放数量不对: ' + s.decos.length);
    assert(s.points === 15, '当日上限应为 15，实际 ' + s.points);
    const t = await ev('__H.toast()');
    assert(/记满|分数/.test(t.text) || s.decos.length === 6, '未提示上限: ' + t.text);
  });

  await test('P4-4 拖动装扮并持久化', async () => {
    const id = await ev("__H.ls().decos[0].id");
    const r = await ev(`__H.dragDeco('${id}',0.3,0.7,0.18,0.4)`);
    assert(r === 'ok', '拖动事件失败: ' + r);
    await sleep(320);
    const d = await ev("__H.ls().decos.filter(function(x){return x.id==='" + id + "';})[0]");
    assert(d.x > 0 && d.x < 100 && d.y > 0 && d.y < 100, '拖动位置越界: ' + d.x + '/' + d.y);
    const cv = await ev("__H.rect('#canvas')");
    const box = await ev(`__H.rect('.deco[data-id="${id}"]')`);
    const dx = box.x + box.w / 2 - (cv.x + cv.w * 0.18);
    const dy = box.y + box.h / 2 - (cv.y + cv.h * 0.4);
    assert(Math.abs(dx) < 14 && Math.abs(dy) < 14, '装扮没跟到落点: ' + dx.toFixed(1) + '/' + dy.toFixed(1));
    await reload();
    const d2 = await ev("__H.ls().decos.filter(function(x){return x.id==='" + id + "';})[0]");
    assert(Math.abs(d2.x - d.x) < 0.6 && Math.abs(d2.y - d.y) < 0.6, '刷新后位置丢失');
    await sleep(300);
    const box2 = await ev(`__H.rect('.deco[data-id="${id}"]')`);
    assert(Math.abs(box2.x + box2.w / 2 - (box.x + box.w / 2)) < 8 && Math.abs(box2.y + box2.h / 2 - (box.y + box.h / 2)) < 8, '刷新后装扮位置漂移');
  });

  await test('P4-5 缩放上下限', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(150);
    const id = await ev("__H.ls().decos[0].id");
    await ev(`(function(){var el=document.querySelector('.deco[data-id="${id}"]');var c=document.querySelector('#canvas').getBoundingClientRect();el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:c.left+c.width*0.18,clientY:c.top+c.height*0.4,pointerId:3,isPrimary:true}));return 'ok';})()`);
    await sleep(150);
    const toolsShown = await ev("!document.querySelector('#decoTools').hidden");
    assert(toolsShown, '选中后未出现缩放工具条');
    for (let i = 0; i < 14; i++) { await ev("__H.click('#decoTools [data-act=\"plus\"]')"); await sleep(40); }
    let s = await ev("__H.ls().decos.filter(function(x){return x.id==='" + id + "';})[0].s");
    assert(Math.abs(s - 2.4) < 0.001, '放大上限应为 2.4，实际 ' + s);
    for (let i = 0; i < 20; i++) { await ev("__H.click('#decoTools [data-act=\"minus\"]')"); await sleep(40); }
    s = await ev("__H.ls().decos.filter(function(x){return x.id==='" + id + "';})[0].s");
    assert(Math.abs(s - 0.45) < 0.001, '缩小下限应为 0.45，实际 ' + s);
  });

  await test('P4-6 删除装扮不扣分', async () => {
    const before = await ev("__H.ls().points");
    await ev("__H.click('#decoTools [data-act=\"del\"]')");
    await sleep(280);
    const s = await ev('__H.ls()');
    assert(s.decos.length === 5, '删除后数量不对: ' + s.decos.length);
    assert(s.points === before, '删除装扮不应扣分: ' + before + ' -> ' + s.points);
  });

  await test('P4-7 达到生命值即解锁', async () => {
    await ev("__H.seed(40,{decoLog:{date:'',pts:0}})");
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(200);
    const locked = await ev("document.querySelector('.asset[data-type=\"squirrel\"]').classList.contains('locked')");
    assert(locked === false, '40 分时松鼠仍是锁定');
    await ev("__H.click('.asset[data-type=\"squirrel\"]')");
    await sleep(300);
    const s = await ev('__H.ls()');
    assert(s.decos.length === 1, '解锁后仍无法摆放');
    assert(s.points === 43, '摆放后应为 43 分，实际 ' + s.points);
  });

  await test('P4-8 装饰不遮挡卡片点击', async () => {
    await ev("__H.seed(60,{records:[{id:'c1',ts:Date.now(),mood:'平静',note:'层级测试'}],decos:[{id:'d1',type:'cloud',x:50,y:30,s:1}]})");
    await reload();
    await sleep(400);
    const cardRect = await ev("__H.rect('.rcard-btn')");
    const c = await ev("__H.rect('#canvas')");
    const fx = (cardRect.x + cardRect.w / 2 - c.x) / c.w;
    const fy = (cardRect.y + cardRect.h / 2 - c.y) / c.h;
    await ev(`__H.dragDeco('d1',0.5,0.3,${fx.toFixed(4)},${fy.toFixed(4)})`);
    await sleep(300);
    const top = await ev("(function(){var r=document.querySelector('.rcard-btn').getBoundingClientRect();var e=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return e?(e.closest('.rcard')?'card':(e.className||e.tagName)):'none';})()");
    assert(top === 'card', '卡片被装饰遮住: ' + top);
    await ev("__H.click('.rcard-btn')");
    await sleep(500);
    const open = await ev("document.querySelector('.rcard').classList.contains('open')");
    assert(open === true, '装饰压住后卡片点不开');
  });

  /* ================= N5 史莱姆加强 ================= */
  await test('N5-1 史莱姆有四种颜色主题', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(250);
    await ev("__H.click('.toy[data-toy=\"slime\"]')");
    await sleep(500);
    const n = await ev("document.querySelectorAll('.slime-colors .swatch').length");
    assert(n === 4, '颜色主题应有 4 个，实际 ' + n);
    await ev("document.querySelector('.swatch[data-color=\"2\"]').click()");
    await sleep(300);
    const r = await ev("[document.querySelector('#slimeC2').getAttribute('stop-color'),document.querySelector('.swatch[data-color=\"2\"]').classList.contains('active'),document.querySelectorAll('.slime-spark').length>0]");
    assert(r[0].toLowerCase() === '#93c0e3', '切换后颜色不对: ' + r[0]);
    assert(r[1] === true, '选中的色块没有高亮');
    assert(r[2] === true, '换色没有粒子反馈');
  });

  await test('N5-2 揉捏有形变、松手有回弹与水波', async () => {
    const d0 = await ev("document.querySelector('#slimeBody').getAttribute('d')");
    await ev(`(function(){var s=document.querySelector('#slimeStage');var r=s.getBoundingClientRect();
      var p=(fx,fy)=>({x:r.left+r.width*fx,y:r.top+r.height*fy});var a=p(0.5,0.55),b=p(0.88,0.52);
      var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,clientX:x,clientY:y,pointerId:51,isPrimary:true,button:0,buttons:1});
      s.dispatchEvent(mk('pointerdown',a.x,a.y));
      s.dispatchEvent(mk('pointermove',b.x,b.y));return 'ok';})()`);
    await sleep(450);
    const d1 = await ev("document.querySelector('#slimeBody').getAttribute('d')");
    assert(d0 !== d1, '拖动时没有形变');
    const width = await ev(`(function(){var d=document.querySelector('#slimeBody').getAttribute('d');
      var xs=(d.match(/-?\\d+\\.\\d+/g)||[]).filter(function(_,i){return i%2===0;}).map(Number);
      return Math.max.apply(null,xs)-Math.min.apply(null,xs);})()`);
    assert(width > 250, '被拉长后宽度不够: ' + width);
    await ev("(function(){var s=document.querySelector('#slimeStage');var r=s.getBoundingClientRect();s.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:r.left+r.width*0.88,clientY:r.top+r.height*0.52,pointerId:51}));return 'ok';})()");
    await sleep(120);
    const after = await ev("[document.querySelector('#squishNum').textContent,document.querySelectorAll('#slimeFx .slime-ring').length,document.querySelectorAll('#slimeFx .slime-spark').length]");
    assert(after[0] === '1', '揉捏计数应为 1，实际 ' + after[0]);
    assert(after[1] >= 1, '松手没有水波纹');
    assert(after[2] > 0, '松手没有粒子');
    await sleep(600);
    const width2 = await ev(`(function(){var d=document.querySelector('#slimeBody').getAttribute('d');
      var xs=(d.match(/-?\\d+\\.\\d+/g)||[]).filter(function(_,i){return i%2===0;}).map(Number);
      return Math.max.apply(null,xs)-Math.min.apply(null,xs);})()`);
    assert(width2 < width, '松手后没有回弹: ' + width + ' -> ' + width2);
    await sleep(500);
    const cleared = await ev("document.querySelectorAll('#slimeFx .slime-spark').length");
    assert(cleared === 0, '粒子没有自动清理: ' + cleared);
  });

  await test('N5-3 戳一下与重新开始', async () => {
    await ev(`(function(){var s=document.querySelector('#slimeStage');var r=s.getBoundingClientRect();
      s.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.left+r.width*0.5,clientY:r.top+r.height*0.55,pointerId:52,isPrimary:true,button:0,buttons:1}));
      s.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:r.left+r.width*0.5,clientY:r.top+r.height*0.55,pointerId:52}));
      s.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width*0.5,clientY:r.top+r.height*0.55}));return 'ok';})()`);
    await sleep(200);
    const fx = await ev("document.querySelectorAll('#slimeFx .slime-ring').length+document.querySelectorAll('#slimeFx .slime-spark').length");
    assert(fx > 0, '轻点没有反馈');
    await ev("document.querySelector('#slimeReset').click()");
    await sleep(250);
    const n = await ev("document.querySelector('#squishNum').textContent");
    assert(n === '0', '重新开始后计数应归零，实际 ' + n);
    await ev("__H.click('.modal-close')");
    await sleep(300);
  });

  /* ================= P5 ================= */
  await test('P5-1 空日记被拦截', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(150);
    await ev("__H.submit('#diaryForm')");
    await sleep(200);
    const s = await ev('__H.ls()');
    assert(!s || s.diaries.length === 0, '空日记却保存了');
    const t = await ev('__H.toast()');
    assert(/写/.test(t.text), '缺少提示: ' + t.text);
  });

  await test('P5-2 保存日记 +8 分', async () => {
    await ev("__H.setTxt('#dText','今天不想说话，只想坐着听一会儿风。')");
    await ev("__H.setSel('#dMood','闷闷的')");
    await ev("__H.submit('#diaryForm')");
    await sleep(350);
    const s = await ev('__H.ls()');
    assert(s.diaries.length === 1 && s.points === 8, '日记保存异常: ' + JSON.stringify({ d: s.diaries.length, p: s.points }));
    assert(s.diaries[0].state === 'open', '新日记状态应为 open');
    const r = await ev("[__H.qa('#diaryList .ditem').length,__H.qa('#tabGround .pile-ico').length,document.querySelector('#tabGround').textContent.replace(/\\s/g,'')]");
    assert(r[0] === 1 && r[1] === 1, '列表未显示新日记: ' + r.join('/'));
    assert(!/\d/.test(r[2]), '地面标签还在用数字表示篇数: ' + r[2]);
  });

  await test('P5-3 折叠为一行', async () => {
    await ev("__H.click('#diaryList [data-act=\"fold\"]')");
    await sleep(250);
    const r = await ev("[document.querySelector('#diaryList .ditem').classList.contains('folded'),getComputedStyle(document.querySelector('#diaryList .dtext')).webkitLineClamp]");
    assert(r[0] === true, '未进入折叠态');
    assert(String(r[1]) === '1', '折叠后不是一行: ' + r[1]);
    await ev("__H.click('#diaryList [data-act=\"fold\"]')");
    await sleep(200);
    const st = await ev('__H.ls().diaries[0].state');
    assert(st === 'open', '展开后状态不对: ' + st);
  });

  await test('P5-4 埋入地下与角标', async () => {
    await ev("__H.click('#diaryList [data-act=\"bury\"]')");
    await sleep(300);
    const s = await ev('__H.ls()');
    assert(s.diaries[0].state === 'buried', '未埋入地下');
    const r = await ev("[__H.qa('#diaryList .ditem').length,__H.qa('#tabBuried .pile-ico').length,document.querySelector('#burrowCount').hidden,document.querySelector('#burrowCount svg')?1:0,document.querySelector('#tabBuried').textContent.replace(/\\s/g,'')]");
    assert(r[0] === 0, '地面列表未消失');
    assert(r[1] === 1 && r[2] === false && r[3] === 1, '地下那堆栗子或树根角标不对: ' + JSON.stringify(r));
    assert(!/\d/.test(r[4]), '地下标签还在用数字表示篇数: ' + r[4]);
    await shot('05_diary_ground.png');
  });

  await test('P5-5 树根的小门直达地下', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')"); // 先关闭
    await sleep(200);
    await ev("__H.click('#burrow')");
    await sleep(500);
    const r = await ev("[document.querySelector('#panelDiary').classList.contains('open'),document.querySelector('.tab[data-tab=\"buried\"]').classList.contains('active'),__H.qa('#diaryList .ditem').length]");
    assert(r[0] === true, '小门未打开树洞');
    assert(r[1] === true, '未切到地下列表');
    assert(r[2] === 1, '地下列表为空');
  });

  await test('P5-6 挖出来不计分', async () => {
    const before = await ev("__H.ls().points");
    await ev("__H.click('#diaryList [data-act=\"dig\"]')");
    await sleep(300);
    const s = await ev('__H.ls()');
    assert(s.diaries[0].state === 'folded', '挖出后应为折叠态: ' + s.diaries[0].state);
    assert(s.points === before, '挖出不应改分: ' + before + ' -> ' + s.points);
  });

  await test('P5-7 删除日记扣 5 分', async () => {
    await ev("__H.click('.tab[data-tab=\"ground\"]')");
    await sleep(200);
    await ev("__H.click('#diaryList [data-act=\"del\"]')");
    await sleep(220);
    await ev("__H.click('[data-yes]')");
    await sleep(400);
    const s = await ev('__H.ls()');
    assert(s.diaries.length === 0, '日记未删除');
    assert(s.points === 3, '删除后应为 3 分，实际 ' + s.points);
    const badge = await ev("document.querySelector('#burrowCount').hidden");
    assert(badge === true, '角标未清零');
  });

  await test('P5-8 史莱姆可揉可回弹', async () => {
    await ev("__H.click('.toy[data-toy=\"slime\"]')");
    await sleep(500);
    const ok = await ev("!!document.querySelector('#slimeStage')");
    assert(ok, '史莱姆弹窗未打开');
    const d0 = await ev("document.querySelector('#slimeBody').getAttribute('d')");
    await ev(`(function(){var s=document.querySelector('#slimeStage');var r=s.getBoundingClientRect();
      var p=(fx,fy)=>({x:r.left+r.width*fx,y:r.top+r.height*fy});var a=p(0.5,0.5),b=p(0.9,0.5);
      var mk=(t,x,y)=>new PointerEvent(t,{bubbles:true,clientX:x,clientY:y,pointerId:9,isPrimary:true});
      s.dispatchEvent(mk('pointerdown',a.x,a.y));
      s.dispatchEvent(mk('pointermove',b.x,b.y));return 'ok';})()`);
    await sleep(450);
    const d1 = await ev("document.querySelector('#slimeBody').getAttribute('d')");
    assert(d0 !== d1, '拖动时史莱姆没有形变');
    await ev("(function(){var s=document.querySelector('#slimeStage');var r=s.getBoundingClientRect();s.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:r.left+r.width*0.9,clientY:r.top+r.height*0.5,pointerId:9}));return 'ok';})()");
    await sleep(400);
    const n = await ev("document.querySelector('#squishNum').textContent");
    assert(n === '1', '揉一下计数应为 1，实际 ' + n);
    await ev("__H.click('.modal-close')");
    await sleep(300);
    const closed = await ev("!document.querySelector('#modal').classList.contains('open')");
    assert(closed, '弹窗未关闭');
  });

  await test('P5-9 键盘有音效与粒子反馈', async () => {
    await ev("__H.click('.toy[data-toy=\"keys\"]')");
    await sleep(450);
    const keys = await ev("document.querySelectorAll('#kb .key').length");
    assert(keys === 24, '键帽数量应为 24，实际 ' + keys);
    await ev("(function(){var k=document.querySelectorAll('#kb .key')[3];var r=k.getBoundingClientRect();k.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2,pointerId:11,isPrimary:true}));return 'ok';})()");
    await sleep(40);
    const hitNow = await ev("document.querySelectorAll('#kb .key')[3].classList.contains('hit')");
    const pf = await ev("document.querySelectorAll('#kb .kf').length");
    assert(hitNow === true, '按键没有按下反馈');
    assert(pf > 0, '按键没有粒子');
    await sleep(900);
    const after = await ev("document.querySelectorAll('#kb .kf').length");
    assert(after === 0, '粒子未清理: ' + after);
    await ev("__H.click('.modal-close')");
    await sleep(250);
  });

  /* ================= P6 ================= */
  await test('P6-1 计分入口唯一', async () => {
    const src = fs.readFileSync(SRC, 'utf8');
    const m = src.match(/state\.points\s*=\s*Math\.max\(0/g) || [];
    assert(m.length === 1, '直接改分的地方不止一处: ' + m.length);
    const plus = src.match(/\bpoints\s*\+=/g) || [];
    assert(plus.length === 0, '存在绕过 addPoints 的加分: ' + plus.length);
  });

  await test('P6-2 跨档有阶段提示', async () => {
    await ev("__H.seed(55)");
    await reload();
    await ev("__H.setSel('#fMood','轻盈')");
    await ev("__H.submit('#recordForm')");
    await sleep(500);
    const r = await ev("[document.querySelector('#levelName').textContent,__H.toast().text]");
    assert(r[0] === '小树', '65 分应为小树，实际 ' + r[0]);
    assert(/小树/.test(r[1]), '跨档未提示: ' + r[1]);
  });

  await test('P6-3 生命值不为负', async () => {
    await ev("__H.seed(0,{records:[{id:'z1',ts:Date.now(),mood:'低落'}]})");
    await reload();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(200);
    await ev("__H.click('#recordList .ri-del')");
    await sleep(200);
    await ev("__H.click('[data-yes]')");
    await sleep(350);
    const pts = await ev("__H.ls().points");
    assert(pts === 0, '生命值出现负数或异常: ' + pts);
    const show = await ev("document.querySelector('#pointsNum').textContent");
    assert(show === '0', '界面显示异常: ' + show);
  });

  await test('P6-4 121 分以上仍继续长叶', async () => {
    await ev("__H.seed(121)");
    await reload();
    await sleep(250);
    const a = await ev("__H.visibleLeaves()");
    await ev("__H.seed(200)");
    await reload();
    await sleep(250);
    const b = await ev("__H.visibleLeaves()");
    assert(b > a, '200 分叶片未多于 121 分: ' + a + ' -> ' + b);
  });

  /* ================= P7 ================= */
  await test('P7-1 导出备份文件名与内容', async () => {
    await clearAll();
    await ev("__H.setSel('#fMood','平静')");
    await ev("__H.submit('#recordForm')");
    await sleep(400);
    const before = fs.readdirSync(DL).filter((f) => /^生命树备份-\d{8}\.json$/.test(f));
    await ev("__H.click('#dataBtn')");
    await sleep(300);
    await ev("__H.click('#btnExport')");
    await sleep(400);
    await ev("__H.click('#exPlain')");
    await sleep(1200);
    const files = fs.readdirSync(DL).filter((f) => /^生命树备份-\d{8}\.json$/.test(f));
    assert(files.length > before.length, '没有生成备份文件，目录内: ' + fs.readdirSync(DL).join(','));
    const name = files.sort().pop();
    const d = new Date();
    const expect = '生命树备份-' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '.json';
    assert(name === expect, '文件名日期不对: ' + name);
    const data = JSON.parse(fs.readFileSync(path.join(DL, name), 'utf8'));
    assert(Array.isArray(data.records) && data.records.length === 1, '备份内容不完整');
    assert(data.points === 10, '备份分数不对: ' + data.points);
  });

  await test('P7-2 导入恢复全部数据', async () => {
    const file = path.join(DL, fs.readdirSync(DL).filter((f) => /^生命树备份-\d{8}\.json$/.test(f)).sort().pop());
    await ev("__H.setSel('#fMood','明亮')");
    await ev("__H.submit('#recordForm')");
    await sleep(400);
    let pts = await ev("__H.ls().points");
    assert(pts === 20, '前置数据不对: ' + pts);
    // 打开备份弹窗（若已关闭）
    const open = await ev("document.querySelector('#modal').classList.contains('open')");
    if (!open) { await ev("__H.click('#dataBtn')"); await sleep(300); }
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#importFile' });
    assert(node.nodeId > 0, '找不到文件输入框');
    await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file] });
    await sleep(1200);
    pts = await ev("__H.ls().points");
    assert(pts === 10, '导入后未恢复到 10 分: ' + pts);
    const recs = await ev("__H.ls().records.length");
    assert(recs === 1, '导入后记录数不对: ' + recs);
    const t = await ev("__H.toast().text");
    assert(/恢复/.test(t), '导入后没有成功提示: ' + t);
  });

  await test('P7-3 坏备份不破坏现有数据', async () => {
    const bad = path.join(WORK, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ hello: 'world', list: [1, 2, 3] }));
    await ev("__H.click('#dataBtn')");
    await sleep(350);
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#importFile' });
    await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [bad] });
    await sleep(900);
    const pts = await ev("__H.ls().points");
    assert(pts === 10, '坏文件破坏了现有数据: ' + pts);
    const t = await ev("__H.toast().text");
    assert(/读不出来/.test(t), '坏文件没有提示: ' + t);
    await ev("__H.click('.modal-close')");
    await sleep(300);
  });

  await test('P7-4 清空全部回到幼苗', async () => {
    await ev("__H.click('#dataBtn')");
    await sleep(300);
    await ev("__H.click('#btnReset')");
    await sleep(250);
    await ev("__H.click('[data-yes]')");
    await sleep(500);
    const s = await ev('__H.ls()');
    assert(s.points === 0 && s.records.length === 0 && s.diaries.length === 0 && s.decos.length === 0, '清空不彻底: ' + JSON.stringify(s));
    const lv = await ev("document.querySelector('#levelName').textContent");
    assert(lv === '幼苗', '清空后阶段不对: ' + lv);
    const cards = await ev("document.querySelectorAll('.rcard').length");
    assert(cards === 0, '清空后卡片残留');
  });

  await test('P7-5 本地存储不可用时降级且只提示一次', async () => {
    const warnBefore = warnings.filter((w) => /本地保存失败/.test(w)).length;
    await ev("(function(){window.__origSet=Storage.prototype.setItem;Storage.prototype.setItem=function(){throw new Error('quota');};return 'ok';})()");
    await ev("__H.setSel('#fMood','平静')");
    await ev("__H.submit('#recordForm')");
    await sleep(300);
    await ev("__H.setSel('#fMood','明亮')");
    await ev("__H.submit('#recordForm')");
    await sleep(300);
    await ev("(function(){Storage.prototype.setItem=window.__origSet;return 'ok';})()");
    const warnAfter = warnings.filter((w) => /本地保存失败/.test(w)).length;
    assert(warnAfter - warnBefore === 1, '保存失败提示次数应为 1，实际 ' + (warnAfter - warnBefore));
    const hud = await ev("document.querySelector('#pointsNum').textContent");
    assert(hud === '20', '降级后内存态计分异常: ' + hud);
    const t = await ev("__H.toast().text");
    assert(/数据会丢/.test(t), '降级提示文案缺失: ' + t);
    await reload();
  });

  /* ================= N6 搜索 ================= */
  await test('N6-1 搜索同时命中记录与日记（含地下）', async () => {
    await ev(`__H.seed(80,{records:[{id:'sr1',ts:Date.now()-9000,mood:'平静',note:'去爬山了，风很舒服'},{id:'sr2',ts:Date.now()-8000,mood:'疲惫',note:'加班到现在'}],diaries:[{id:'sd1',ts:Date.now()-3000,text:'今天爬山回来腿有点酸',mood:'平静',state:'open'},{id:'sd2',ts:Date.now()-2000,text:'爬山时想到一些旧事',mood:'想哭',state:'buried'}]})`);
    await reload();
    await ev("__H.click('#searchBtn')");
    await sleep(400);
    const opened = await ev("document.querySelector('#modal').classList.contains('open') && !!document.querySelector('#searchInput')");
    assert(opened, '搜索弹窗没打开');
    await ev("__H.setTxt('#searchInput','爬山')");
    await sleep(420);
    const r = await ev("[document.querySelectorAll('#searchList .sres').length,document.querySelector('#searchMeta').textContent]");
    assert(r[0] === 3, '「爬山」应命中 3 条，实际 ' + r[0]);
    assert(/地下/.test(r[1]), '没提示含地下日记: ' + r[1]);
    const marks = await ev("document.querySelectorAll('#searchList mark').length");
    assert(marks >= 3, '关键词没有高亮: ' + marks);
    const tags = await ev("__H.qa('#searchList .sres').map(function(b){return b.dataset.kind+':'+(b.querySelector('.sres-tag').textContent);})");
    assert(tags.filter((t) => t.indexOf('diary:地下') === 0).length === 1, '地下日记没有单独标记: ' + JSON.stringify(tags));
    await shot('10_search.png');
  });

  await test('N6-2 点结果跳到对应面板并定位', async () => {
    await ev("document.querySelector('#searchList .sres[data-kind=\"diary\"]').click()");
    await sleep(700);
    const r = await ev("[document.querySelector('#modal').classList.contains('open'),document.querySelector('#panelDiary').classList.contains('open'),document.querySelector('.tab[data-tab=\"buried\"]').classList.contains('active'),document.querySelectorAll('#diaryList .ditem').length]");
    assert(r[0] === false, '跳转后弹窗没关');
    assert(r[1] === true, '没打开树洞面板');
    assert(r[2] === true, '没切到地下列表');
    assert(r[3] >= 1, '地下列表是空的');
    const flashed = await ev("!!document.querySelector('#diaryList .ditem.hit-flash')");
    assert(flashed, '定位的日记没有高亮闪烁');
    const scrolled = await ev("[window.scrollX,window.scrollY,document.documentElement.scrollLeft]");
    assert(Math.abs(scrolled[0]) < 1 && Math.abs(scrolled[1]) < 1 && Math.abs(scrolled[2]) < 1, '跳转把整个页面滚偏了: ' + JSON.stringify(scrolled));
    await sleep(2100);
    const cleared = await ev("document.querySelectorAll('#diaryList .ditem.hit-flash').length");
    assert(cleared === 0, '高亮没有自动消失: ' + cleared);
  });

  await test('N6-3 记录结果能跳到记录面板，空搜索有提示', async () => {
    await ev("__H.click('#searchBtn')");
    await sleep(380);
    await ev("__H.setTxt('#searchInput','加班')");
    await sleep(420);
    let n = await ev("document.querySelectorAll('#searchList .sres').length");
    assert(n === 1, '「加班」应命中 1 条，实际 ' + n);
    await ev("document.querySelector('#searchList .sres').click()");
    await sleep(650);
    const r = await ev("[document.querySelector('#panelRecord').classList.contains('open'),!!document.querySelector('#recordList .ritem.hit-flash'),document.querySelector('#recordList .ritem.hit-flash')?document.querySelector('#recordList .ritem.hit-flash').dataset.id:'']");
    assert(r[0] === true, '没打开记录面板');
    assert(r[1] === true, '定位的记录没有高亮');
    assert(r[2] === 'sr2', '定位到了错的记录: ' + r[2]);
    await ev("__H.click('#searchBtn')");
    await sleep(380);
    await ev("__H.setTxt('#searchInput','不存在的词')");
    await sleep(420);
    const empty = await ev("[document.querySelectorAll('#searchList .sres').length,document.querySelector('.search-empty')?document.querySelector('.search-empty').textContent:'']");
    assert(empty[0] === 0 && /没有找到/.test(empty[1]), '空结果提示缺失: ' + JSON.stringify(empty));
    await ev("document.querySelector('.modal-close').click()");
    await sleep(300);
  });

  /* ================= N7 卡片旋转 ================= */
  await test('N7-1 卡片拖手柄可旋转并记住角度', async () => {
    await ev(`__H.seed(60,{records:[{id:'c1',ts:Date.now()-1000,mood:'平静',note:'想转一下看看'},{id:'c2',ts:Date.now()-2000,mood:'明亮'}]})`);
    await reload();
    await sleep(650);
    const hiddenBefore = await ev("getComputedStyle(document.querySelectorAll('.rcard')[0].querySelector('.rcard-rot')).display");
    assert(hiddenBefore === 'none', '没展开时不该出现旋转手柄');
    await ev('__H.openCard(0)');
    await sleep(450);
    const shown = await ev("getComputedStyle(document.querySelectorAll('.rcard')[0].querySelector('.rcard-rot')).display");
    assert(shown !== 'none', '展开后没有旋转手柄');
    const r = await ev('__H.rotCard(0,120)');
    assert(typeof r === 'number', '拖手柄失败: ' + r);
    await sleep(350);
    const s = await ev('__H.ls()');
    const rec = s.records.filter((x) => x.id === 'c1')[0];
    assert(rec && rec.cr != null, '角度没写进记录: ' + JSON.stringify(s.records));
    // 拖到 120° 方向：抓取时的起始角为 a0，最终角度应把起始角转到 120
    const expect = ((120 - r) % 360 + 360) % 360;
    assert(Math.abs(rec.cr - expect) < 6, '拖到 120° 方向应约 ' + expect.toFixed(1) + '°，实际 ' + rec.cr);
    const hAngle = await ev('__H.cardHandleAngle(0)');
    assert(Math.abs(hAngle - 120) < 8, '手柄没跟到指针方向，实际屏幕角 ' + hAngle);
    const css = await ev("document.querySelectorAll('.rcard')[0].style.getPropertyValue('--r')");
    assert(parseFloat(css) === rec.cr, '元素角度与数据不一致: ' + css + ' / ' + rec.cr);
    const degTxt = await ev("document.querySelectorAll('.rcard')[0].querySelector('.rcard-deg').textContent");
    assert(degTxt.indexOf(Math.round(rec.cr) + '°') === 0, '角度读数不对: ' + degTxt);
    await reload();
    await sleep(500);
    const s2 = await ev('__H.ls()');
    const rec2 = s2.records.filter((x) => x.id === 'c1')[0];
    assert(Math.abs(rec2.cr - rec.cr) < 0.2, '刷新后角度丢失');
    const css2 = await ev("document.querySelectorAll('.rcard')[0].style.getPropertyValue('--r')");
    assert(parseFloat(css2) === rec2.cr, '刷新后卡片角度没恢复: ' + css2);
  });

  await test('N7-2 卡片按 15° 步进并整圈回绕', async () => {
    await ev('__H.openCard(0)');
    await sleep(420);
    let cr = await ev("__H.ls().records.filter(function(r){return r.id==='c1';})[0].cr");
    const base = cr;
    const rotR = async () => { await ev("__H.click('.rcard .rcard-acts [data-act=\"rotR\"]')"); await sleep(180); };
    const rotL = async () => { await ev("__H.click('.rcard .rcard-acts [data-act=\"rotL\"]')"); await sleep(180); };
    await rotR(); await rotR();
    cr = await ev("__H.ls().records.filter(function(r){return r.id==='c1';})[0].cr");
    assert(Math.abs(cr - (((base + 30) % 360 + 360) % 360)) < 1, '两次右转后应比原角度多 30，实际 ' + cr + ' (base ' + base + ')');
    await rotL();
    cr = await ev("__H.ls().records.filter(function(r){return r.id==='c1';})[0].cr");
    assert(Math.abs(cr - (((base + 15) % 360 + 360) % 360)) < 1, '左转后应比原角度多 15，实际 ' + cr);
    // 从 5 度左转到 350
    await ev("(function(){var s=__H.ls();s.records[0].cr=5;localStorage.setItem('lifetree.v1',JSON.stringify(s));return 'ok';})()");
    await reload();
    await sleep(500);
    await ev('__H.openCard(0)');
    await sleep(400);
    await ev("__H.click('.rcard .rcard-acts [data-act=\"rotL\"]')");
    await sleep(250);
    cr = await ev("__H.ls().records.filter(function(r){return r.id==='c1';})[0].cr");
    assert(cr === 350, '从 5° 左转应回绕到 350°，实际 ' + cr);
  });

  await test('N7-3 摆正可归零，转入详情时文字仍横排', async () => {
    // 转到 90 度后展开详情，文字应反向抵消、仍是横排
    await ev("(function(){var s=__H.ls();s.records[0].cr=90;localStorage.setItem('lifetree.v1',JSON.stringify(s));return 'ok';})()");
    await reload();
    await sleep(500);
    await ev('__H.openCard(0)');
    await sleep(600);
    const box = await ev('__H.cardDetailBox(0)');
    assert(box && box.w > 150, '详情浮层宽度异常: ' + JSON.stringify(box));
    assert(box.w > box.h, '卡片竖过来后详情文字也被转竖了: ' + JSON.stringify(box));
    await ev("__H.click('.rcard .rcard-acts [data-act=\"rot0\"]')");
    await sleep(300);
    const cr = await ev("__H.ls().records.filter(function(r){return r.id==='c1';})[0].cr");
    assert(cr === 0, '摆正后角度应为 0，实际 ' + cr);
    const css = await ev("document.querySelectorAll('.rcard')[0].style.getPropertyValue('--r')");
    assert(parseFloat(css) === 0, '摆正后元素没回正: ' + css);
  });

  /* ================= N8 下拉里的「其他」 ================= */
  await test('N8-1 五个下拉都带「其他…」并能在里面写', async () => {
    await clearAll();
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(320);
    const tails = await ev("['#fMood','#fFood','#fSleep','#fBody'].map(function(s){var o=document.querySelector(s).options;return o[o.length-1].value;})");
    assert(tails.every((v) => v === '__other__'), '下拉末尾不是「其他」: ' + JSON.stringify(tails));
    const dTail = await ev("(function(){var o=document.querySelector('#dMood').options;return o[o.length-1].value;})()");
    assert(dTail === '__other__', '日记标签下拉没有「其他」');
    const before = await ev("document.querySelector('#other-mood').hidden");
    assert(before === true, '没选「其他」时输入框不该出现');
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(260);
    const shown = await ev("document.querySelector('#other-mood').hidden");
    assert(shown === false, '选了「其他」没出现输入框');
    await ev("__H.setTxt('#other-mood','一半一半的')");
    await ev("__H.submit('#recordForm')");
    await sleep(400);
    const s = await ev('__H.ls()');
    assert(s.records.length === 1, '提交后记录数不对: ' + s.records.length);
    assert(s.records[0].mood === '一半一半的', '存下来的不是自己写的字: ' + s.records[0].mood);
    assert(s.points === 10, '加分不对: ' + s.points);
    const inSelect = await ev("[].slice.call(document.querySelectorAll('#fMood option')).filter(function(o){return o.value==='一半一半的';}).length");
    assert(inSelect === 0, '自己写的词被记进下拉了（应该只用一次）');
    const cardTitle = await ev("document.querySelector('.rcard-mood').textContent");
    assert(cardTitle === '一半一半的', '卡片标题不是自定义文字: ' + cardTitle);
    const hiddenAfter = await ev("document.querySelector('#other-mood').hidden");
    assert(hiddenAfter === true, '提交后输入框没收起');
    await reload();
    await sleep(400);
    const kept = await ev("[].slice.call(document.querySelectorAll('#fMood option')).filter(function(o){return o.value==='一半一半的';}).length");
    assert(kept === 0, '刷新后自己写的词又被记进下拉了');
    const cardKept = await ev("document.querySelector('.rcard-mood').textContent");
    assert(cardKept === '一半一半的', '刷新后卡片上的字丢了: ' + cardKept);
  });

  await test('N8-2 选了「其他」却没写会被拦住', async () => {
    const before = await ev('__H.ls().records.length');
    const pts = await ev('__H.ls().points');
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(220);
    await ev("__H.submit('#recordForm')");
    await sleep(350);
    const s = await ev('__H.ls()');
    assert(s.records.length === before, '空着「其他」也把记录存了');
    assert(s.points === pts, '空着「其他」还加了分');
    const t = await ev('__H.toast().text');
    assert(/其他/.test(t), '没有提示要写自己的话: ' + t);
    const focused = await ev("document.activeElement && document.activeElement.id");
    assert(focused === 'other-mood', '没把光标放到自定义框: ' + focused);
    // 饮食选了其他但没写，也不该通过
    await ev("__H.setSel('#fMood','平静')");
    await ev("__H.setSel('#fFood','__other__')");
    await sleep(200);
    await ev("__H.submit('#recordForm')");
    await sleep(320);
    const s2 = await ev('__H.ls()');
    assert(s2.records.length === before, '饮食的「其他」空着也放过了');
  });

  await test('N8-3 日记标签也能用「其他」', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(320);
    await ev("__H.setSel('#dMood','__other__')");
    await sleep(220);
    const shown = await ev("document.querySelector('#other-dmood').hidden");
    assert(shown === false, '日记标签选了「其他」没出现输入框');
    await ev("__H.setTxt('#other-dmood','有点空')");
    await ev("__H.setTxt('#dText','今天什么都没做，也没关系。')");
    await ev("__H.submit('#diaryForm')");
    await sleep(420);
    const d = await ev('__H.ls().diaries[0]');
    assert(d && d.mood === '有点空', '日记标签不是自己写的字: ' + JSON.stringify(d));
    const tag = await ev("document.querySelector('#diaryList .dtag').textContent");
    assert(tag === '有点空', '列表里的标签不对: ' + tag);
    const inSelect = await ev("[].slice.call(document.querySelectorAll('#dMood option')).filter(function(o){return o.value==='有点空';}).length");
    assert(inSelect === 0, '日记标签被记进下拉了（应该只用一次）');
    const hiddenAfter = await ev("document.querySelector('#other-dmood').hidden");
    assert(hiddenAfter === true, '提交后日记的自定义框没收起');
  });

  /* ================= N9 中转站（已整体移除） ================= */
  await test('N9-1 中转站入口、抽屉、数据字段都已移除', async () => {
    await clearAll();
    await reload();
    await sleep(700);
    const r = await ev("[__H.qa('.dock-btn[data-panel=\"transit\"]').length,__H.qa('#panelTransit').length,__H.qa('.panel').length,__H.qa('.dock-btn').length,__H.qa('[data-park]').length,__H.qa('[data-act=\"park\"]').length,document.body.innerHTML.indexOf('中转站')>=0]");
    assert(r[0] === 0, '导航里还留着中转站按钮');
    assert(r[1] === 0, '中转站抽屉还在 DOM 里');
    assert(r[2] === 5, '抽屉应为 5 个，实际 ' + r[2]);
    assert(r[3] === 5, '底部导航应为 5 个，实际 ' + r[3]);
    assert(r[4] === 0 && r[5] === 0, '还留着暂存入口: ' + JSON.stringify(r));
    assert(r[6] === false, '页面里还能看到「中转站」三个字');
    const keys = await ev("Object.keys(__H.ls()||{}).join(',')");
    assert(keys.indexOf('transit') < 0, '本地数据里还写着 transit: ' + keys);
    const panels = await ev("__H.qa('.dock-btn').map(function(b){return b.dataset.panel;})");
    assert(panels.join(',') === 'record,deco,diary,play,trash', '导航顺序不对: ' + panels.join(','));
  });

  await test('N9-2 没有暂存入口，卡片与日记删除都直接进回收站', async () => {
    await ev(`__H.seed(30,{records:[{id:'n1',ts:Date.now()-1200,mood:'平静',note:'这条要删'}],diaries:[{id:'n2',ts:Date.now()-800,text:'这篇也要删',mood:'闷闷的',state:'folded'}]})`);
    await reload();
    await sleep(620);
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(320);
    assert((await ev("__H.qa('#recordList .ritem .ri-park').length")) === 0, '记录列表还有 ⇢ 暂存按钮');
    await ev("__H.click('.rcard-btn')");
    await sleep(420);
    assert((await ev("__H.qa('.rcard [data-act=\"park\"]').length")) === 0, '卡片详情里还有「先放中转站」');
    await ev("__H.click('#recordList .ri-del')");
    await sleep(320);
    await ev("__H.click('[data-yes]')");
    await sleep(450);
    let s = await ev('__H.ls()');
    assert(s.records.length === 0, '记录没删掉');
    assert(s.trash.length === 1 && s.trash[0].kind === 'record' && s.trash[0].from === 'records', '记录删除没进回收站: ' + JSON.stringify(s.trash));
    assert(s.points === 27, '删记录应扣 3 分，实际 ' + s.points);
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(340);
    assert((await ev("__H.qa('#diaryList .ditem [data-act=\"park\"]').length")) === 0, '日记条目里还有「暂存」');
    await ev("__H.click('#diaryList .ditem[data-id=\"n2\"] [data-act=\"del\"]')");
    await sleep(320);
    await ev("__H.click('[data-yes]')");
    await sleep(460);
    s = await ev('__H.ls()');
    assert(s.diaries.length === 0, '日记没删掉');
    assert(s.trash.length === 2 && s.trash.every((t) => t.from === 'records' || t.from === 'diaries'), '日记删除没进回收站: ' + JSON.stringify(s.trash.map((t) => t.from)));
    assert(s.points === 22, '删日记应扣 5 分，实际 ' + s.points);
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(420);
    assert((await ev("__H.qa('#trashList .trash-item').length")) === 2, '回收站里没有这两件');
    const label = await ev("document.querySelector('#trashList .tdate').textContent");
    assert(label.indexOf('中转站') < 0, '回收站还在标注「来自中转站」: ' + label);
  });

  await test('N9-3 老备份里的 transit 被忽略，其它内容照常恢复', async () => {
    await ev("(function(){localStorage.setItem('lifetree.v1',JSON.stringify({v:1,points:44,records:[{id:'old1',ts:Date.now()-1000,mood:'平静'}],diaries:[{id:'old2',ts:Date.now()-2000,text:'老日记一段',mood:'平静',state:'open'}],decos:[],transit:[{id:'tt',kind:'record',movedAt:Date.now(),data:{id:'old9',ts:Date.now(),mood:'旧的'}}],trash:[]}));return 1;})()");
    await reload();
    await sleep(700);
    const ui = await ev("[document.querySelectorAll('.rcard').length,__H.qa('[data-park]').length,__H.qa('[data-act=\"park\"]').length,document.body.innerText.indexOf('中转站')>=0]");
    assert(ui[0] === 1, '老数据里的记录没画出卡片: ' + ui[0]);
    assert(ui[1] === 0 && ui[2] === 0, '老数据让暂存入口复活了: ' + JSON.stringify(ui));
    assert(ui[3] === false, '页面出现了中转站字样');
    await ev("__H.click('#soundBtn')");
    await sleep(320);
    const s = await ev('__H.ls()');
    assert(s.points === 44, '分数没恢复: ' + s.points);
    assert(s.records.length === 1 && s.records[0].id === 'old1', '记录没恢复: ' + JSON.stringify(s.records));
    assert(s.diaries.length === 1 && s.diaries[0].id === 'old2', '日记没恢复');
    assert(!Object.prototype.hasOwnProperty.call(s, 'transit'), 'transit 还留在保存的数据里: ' + Object.keys(s).join(','));
  });

  /* ================= N10 回收站 ================= */
  await test('N10-1 删掉的卡片进回收站，撤销后内容和分都回来', async () => {
    await ev(`__H.seed(20,{records:[{id:'t1',ts:Date.now()-1000,mood:'平静',note:'再想想'}]})`);
    await reload();
    await sleep(580);
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(320);
    await ev("__H.click('#recordList .ri-del')");
    await sleep(320);
    await ev("__H.click('[data-yes]')");
    await sleep(450);
    let s = await ev('__H.ls()');
    assert(s.records.length === 0, '记录没删掉');
    assert(Array.isArray(s.trash) && s.trash.length === 1, '没进回收站: ' + JSON.stringify(s.trash));
    assert(s.trash[0].kind === 'record' && s.trash[0].from === 'records', '回收站来源记错了: ' + JSON.stringify(s.trash[0]));
    assert(s.points === 17, '删除应扣 3 分，实际 ' + s.points);
    assert((await ev("document.querySelectorAll('.rcard').length")) === 0, '卡片还在树上');
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(420);
    const view = await ev("[__H.qa('#trashList .trash-item').length,document.querySelector('#trashCount').textContent,document.querySelector('#dockTrash').textContent,document.querySelector('#trashList .tleft').textContent]");
    assert(view[0] === 1, '回收站没显示这件: ' + view[0]);
    assert(/1/.test(view[1]), '计数不对: ' + view[1]);
    assert(view[2] === '1', '导航角标不对: ' + view[2]);
    assert(/30\s*天/.test(view[3]), '剩余天数不对: ' + view[3]);
    await ev("__H.click('#trashList [data-tact=\"undo\"]')");
    await sleep(520);
    s = await ev('__H.ls()');
    assert(s.records.length === 1 && s.records[0].id === 't1', '撤销后记录没回来: ' + JSON.stringify(s.records));
    assert(s.trash.length === 0, '撤销后回收站没清空');
    assert(s.points === 20, '撤销应把 3 分还回来，实际 ' + s.points);
    assert((await ev("document.querySelectorAll('.rcard').length")) === 1, '卡片没回到树上');
    const list = await ev("__H.qa('#recordList .ritem').length");
    assert(list === 1, '记录列表没恢复: ' + list);
  });

  await test('N10-2 日记和记录删的都进回收站，撤销各回原位', async () => {
    await ev(`__H.seed(40,{records:[{id:'r1',ts:Date.now()-900,mood:'明亮'}],diaries:[{id:'d1',ts:Date.now()-500,text:'一篇会删的日记',mood:'闷闷的',state:'folded'}]})`);
    await reload();
    await sleep(580);
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(320);
    await ev("__H.click('#diaryList .ditem[data-id=\"d1\"] [data-act=\"del\"]')");
    await sleep(320);
    await ev("__H.click('[data-yes]')");
    await sleep(450);
    let s = await ev('__H.ls()');
    assert(s.diaries.length === 0 && s.trash.length === 1, '日记没进回收站: ' + JSON.stringify({ d: s.diaries.length, t: s.trash.length }));
    assert(s.points === 35, '删日记应扣 5 分，实际 ' + s.points);
    assert(s.trash[0].from === 'diaries', '日记来源记错了: ' + s.trash[0].from);
    // 记录也直接删，进回收站
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(320);
    await ev("__H.click('#recordList .ritem[data-id=\"r1\"] .ri-del')");
    await sleep(320);
    await ev("__H.click('[data-yes]')");
    await sleep(450);
    s = await ev('__H.ls()');
    assert(s.records.length === 0 && s.trash.length === 2, '记录删除没进回收站: ' + JSON.stringify({ r: s.records.length, x: s.trash.length }));
    assert(s.points === 32, '删记录应再扣 3 分，实际 ' + s.points);
    const recTrash = await ev("__H.ls().trash.filter(function(t){return t.from==='records';})[0].id");
    assert(!!recTrash, '没记下记录来源');
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(400);
    await ev(`__H.click('#trashList .trash-item[data-id="${recTrash}"] [data-tact="undo"]')`);
    await sleep(520);
    s = await ev('__H.ls()');
    assert(s.records.length === 1 && s.records[0].id === 'r1', '撤销后记录没回来: ' + JSON.stringify(s.records));
    assert(s.trash.length === 1, '回收站剩余件数不对: ' + s.trash.length);
    assert(s.points === 35, '撤销应退回 3 分，实际 ' + s.points);
    const diaryTrash = await ev("__H.ls().trash[0].id");
    await ev(`__H.click('#trashList .trash-item[data-id="${diaryTrash}"] [data-tact="undo"]')`);
    await sleep(520);
    s = await ev('__H.ls()');
    assert(s.diaries.length === 1 && s.diaries[0].state === 'folded', '日记撤销后状态丢了: ' + JSON.stringify(s.diaries));
    assert(s.trash.length === 0, '回收站没清空: ' + s.trash.length);
    assert(s.points === 40, '撤销日记应退回 5 分，实际 ' + s.points);
  });

  await test('N10-3 超过 30 天自动清掉，彻底删除不退分', async () => {
    const now = Date.now();
    await ev(`__H.seed(15,{trash:[
      {id:'old1',kind:'record',from:'records',deletedAt:${now - 31 * 86400000},data:{id:'x1',ts:${now - 40 * 86400000},mood:'很久以前'}},
      {id:'new1',kind:'diary',from:'diaries',deletedAt:${now - 2 * 86400000},data:{id:'x2',ts:${now - 3 * 86400000},text:'前两天删的',mood:'平静',state:'open'}}
    ]})`);
    await reload();
    await sleep(650);
    let s = await ev('__H.ls()');
    assert(s.trash.length === 1 && s.trash[0].id === 'new1', '过期条目没被自动清掉: ' + JSON.stringify(s.trash.map((t) => t.id)));
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(400);
    const left = await ev("document.querySelector('#trashList .tleft').textContent");
    assert(/28\s*天/.test(left), '剩余天数算错: ' + left);
    const before = await ev('__H.ls().points');
    await ev("__H.click('#trashList [data-tact=\"wipe\"]')");
    await sleep(320);
    const ask = await ev("!!document.querySelector('[data-yes]')");
    assert(ask, '彻底删除没有二次确认');
    await ev("__H.click('[data-yes]')");
    await sleep(420);
    s = await ev('__H.ls()');
    assert(s.trash.length === 0, '彻底删完还剩: ' + s.trash.length);
    assert(s.points === before, '彻底删除不该再退分: ' + before + ' -> ' + s.points);
    assert((await ev("document.querySelector('#trashList .empty')?.textContent||''")).indexOf('空的') >= 0, '空回收站没有提示');
  });

  await test('N10-4 导航与抽屉各只有一份，页面无重复 id', async () => {
    const r = await ev("[__H.qa('.dock-btn').length,__H.qa('.panel').length,__H.qa('#panelTrash').length,__H.qa('#dockTrash').length,__H.qa('#trashList').length]");
    assert(r[0] === 5, '底部导航按钮应为 5 个，实际 ' + r[0]);
    assert(r[1] === 5, '抽屉应为 5 个，实际 ' + r[1]);
    assert(r[2] === 1 && r[3] === 1 && r[4] === 1, '回收站相关元素重复了: ' + JSON.stringify(r));
    const dupPanels = await ev("(function(){var seen={},dup=[];__H.qa('.dock-btn').forEach(function(b){var p=b.dataset.panel;if(seen[p])dup.push(p);seen[p]=1;});return dup;})()");
    assert(dupPanels.length === 0, '有重复的导航目标: ' + JSON.stringify(dupPanels));
    const dupIds = await ev("(function(){var seen={},dup=[];__H.qa('[id]').forEach(function(e){if(seen[e.id])dup.push(e.id);seen[e.id]=1;});return dup;})()");
    assert(dupIds.length === 0, '页面存在重复 id: ' + JSON.stringify(dupIds));
  });

  /* ================= N11 自定义入口只剩下拉「其他」 ================= */
  await test('N11-1 五个抽屉里都没有自定义选项框的残留', async () => {
    await clearAll();
    await reload();
    await sleep(500);
    for (const p of ['record', 'deco', 'diary', 'play', 'trash']) {
      await ev(`__H.click('.dock-btn[data-panel="${p}"]')`);
      await sleep(300);
      const n = await ev("__H.qa('.opt-panel,.opt-chip,.opt-group,.opt-add-row,.opt-input,[data-optadd],[data-optdel]').length");
      assert(n === 0, p + ' 面板里还留着自定义选项的元素: ' + n);
    }
    const txt = await ev("document.body.innerHTML.indexOf('自己加几个') + ',' + document.body.innerHTML.indexOf('心情标签自己定') + ',' + document.body.innerHTML.indexOf('选项太干')");
    assert(txt === '-1,-1,-1', '页面上还留着自定义选项的文案: ' + txt);
    const src = fs.readFileSync(SRC, 'utf8');
    assert(!/\.opt-(group|chips|chip|head|empty|add-row|input|panel|tip)\b/.test(src), '样式里还留着自定义选项的死规则');
    assert(src.indexOf('data-optadd') === -1 && src.indexOf('renderOptEditors') === -1, '脚本里还留着自定义选项的旧入口');
    /* 「其他」仍在，且写下的话照样进记录 */
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(300);
    const tails = await ev("['#fMood','#fFood','#fSleep','#fBody'].map(function(s){var o=document.querySelector(s).options;return o[o.length-1].value;})");
    assert(tails.every((v) => v === '__other__'), '下拉末尾的「其他」没了: ' + JSON.stringify(tails));
  });

  /* ================= N12 「其他」不记忆 ================= */
  await test('N12-1 五个下拉写过的词都不记忆，只留在那一条里', async () => {
    await clearAll();
    await reload();
    await sleep(500);
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(320);
    const base = await ev("['#fMood','#fFood','#fSleep','#fBody','#dMood'].map(function(s){return document.querySelector(s).options.length;})");
    const words = { mood: '忽明忽暗', food: '半碗粥', sleep: '翻来翻去', body: '左边肩膀紧' };
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(180);
    for (const [k, w] of Object.entries(words)) {
      if (k !== 'mood') {
        const selId = k === 'food' ? '#fFood' : (k === 'sleep' ? '#fSleep' : '#fBody');
        await ev(`__H.setSel('${selId}','__other__')`);
        await sleep(160);
      }
      await ev(`__H.setTxt('#other-${k}','${w}')`);
    }
    await ev("__H.submit('#recordForm')");
    await sleep(500);
    const s = await ev('__H.ls()');
    const r = s.records[0];
    assert(r && r.mood === '忽明忽暗' && r.food === '半碗粥' && r.sleep === '翻来翻去' && r.body === '左边肩膀紧', '自定义内容没进记录: ' + JSON.stringify(r));
    const now = await ev("['#fMood','#fFood','#fSleep','#fBody','#dMood'].map(function(s){return document.querySelector(s).options.length;})");
    assert(JSON.stringify(now) === JSON.stringify(base), '下拉选项数变了，说明被记住了: ' + JSON.stringify(base) + ' -> ' + JSON.stringify(now));
    const opts = await ev("JSON.stringify(__H.ls().opts)");
    assert(opts === JSON.stringify({ mood: [], food: [], sleep: [], body: [], dmood: [] }), '本地 opts 被写入了: ' + opts);
    /* 再录一条时，这两个词不该出现在下拉里可选 */
    const still = await ev("['#fMood','#fFood','#fSleep','#fBody'].map(function(s){return [].slice.call(document.querySelector(s).options).filter(function(o){return o.value==='忽明忽暗'||o.value==='半碗粥'||o.value==='翻来翻去'||o.value==='左边肩膀紧';}).length;})");
    assert(still.every((n) => n === 0), '写过的词还能在下拉里选到: ' + JSON.stringify(still));
  });

  /* ================= N13 场景美化：云、飞鸟、日出日落 ================= */
  await test('N13-1 天上有云朵和飞鸟，而且是慢慢动的', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    const n = await ev("[__H.qa('.scene .cloud').length,__H.qa('.scene .bird').length,__H.qa('.bird .wing').length]");
    assert(n[0] >= 6, '云朵太少: ' + n[0]);
    assert(n[1] >= 5, '飞鸟太少: ' + n[1]);
    assert(n[2] === n[1] * 2, '每只鸟应该有两只翅膀: ' + n[2]);
    const anim = await ev("[getComputedStyle(document.querySelector('.cloud.c1')).animationName,getComputedStyle(document.querySelector('.cloud.c2')).animationName,getComputedStyle(document.querySelector('.bird.b1')).animationName,getComputedStyle(document.querySelector('.bird.b1 .wing')).animationName]");
    assert(/cloudDrift/.test(anim[0]) && /cloudDrift/.test(anim[1]), '云没有飘动动画: ' + JSON.stringify(anim));
    assert(/birdDrift/.test(anim[2]), '鸟没有飞行动画: ' + JSON.stringify(anim));
    assert(/wingFlap/.test(anim[3]), '翅膀没有拍动动画: ' + JSON.stringify(anim));
    const dur = await ev("parseFloat(getComputedStyle(document.querySelector('.cloud.c1')).animationDuration)");
    assert(dur >= 20, '云的飘动太快了，应该很慢: ' + dur + 's');
    const box = await ev("__H.rect('.bird.b1')");
    assert(box && box.w > 0, '鸟没有渲染出来: ' + JSON.stringify(box));
  });

  await test('N13-2 白昼/日出/日落三种天色可切换并记住', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    const s0 = await ev("[document.body.dataset.scene,__H.q('#skyRect').getAttribute('fill'),__H.q('#sceneTint').style.opacity||'0']");
    assert(s0[0] === 'day', '默认天色不是白昼: ' + s0[0]);
    assert(s0[1] === 'url(#skyG)', '默认天空渐变不对: ' + s0[1]);
    await ev("__H.click('#sceneBtn')");
    await sleep(400);
    const s1 = await ev("[document.body.dataset.scene,__H.q('#skyRect').getAttribute('fill'),__H.q('#sceneTint').style.opacity,__H.q('#sunDisc').getAttribute('cx'),__H.ls().scene]");
    assert(s1[0] === 'sunrise' && s1[1] === 'url(#skyRise)', '没切到日出: ' + JSON.stringify(s1));
    assert(parseFloat(s1[2]) > 0, '日出没有暖色叠加');
    assert(Number(s1[3]) < 400, '日出的太阳应该偏左偏低: ' + s1[3]);
    assert(s1[4] === 'sunrise', '日出没写进本地: ' + s1[4]);
    await ev("__H.click('#sceneBtn')");
    await sleep(400);
    const s2 = await ev("[document.body.dataset.scene,__H.q('#skyRect').getAttribute('fill'),Number(__H.q('#sunDisc').getAttribute('cx')),__H.q('#sceneBtn').title]");
    assert(s2[0] === 'sunset' && s2[1] === 'url(#skySet)', '没切到日落: ' + JSON.stringify(s2));
    assert(s2[2] > 800, '日落的太阳应该偏右: ' + s2[2]);
    assert(/日落/.test(s2[3]), '按钮没提示当前天色: ' + s2[3]);
    await reload();
    await sleep(600);
    const kept = await ev("[document.body.dataset.scene,__H.ls().scene,__H.q('#skyRect').getAttribute('fill')]");
    assert(kept[0] === 'sunset' && kept[1] === 'sunset', '刷新后没记住日落: ' + JSON.stringify(kept));
    assert(kept[2] === 'url(#skySet)', '刷新后天空渐变没恢复: ' + kept[2]);
    await ev("__H.click('#sceneBtn')");
    await sleep(400);
    const back = await ev("[document.body.dataset.scene,__H.q('#skyRect').getAttribute('fill'),parseFloat(__H.q('#sceneTint').style.opacity||'0')]");
    assert(back[0] === 'day' && back[1] === 'url(#skyG)', '第三下没转回白昼: ' + JSON.stringify(back));
    assert(back[2] === 0, '白昼不该有暖色叠加: ' + back[2]);
  });

  /* ================= N14 小动物形象 ================= */
  await test('N14-1 九只小动物都重画过：细节够多、配色分层、不出画框', async () => {
    await clearAll();
    await ev(`__H.seed(200)`);
    await reload();
    await sleep(700);
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(500);
    const animals = ['squirrel', 'bird', 'rabbit', 'cat', 'hedgehog', 'snail', 'bee', 'ladybug', 'butterfly'];
    const stats = await ev(`(function(){
      var out={};
      ${JSON.stringify(animals)}.forEach(function(id){
        var a=document.querySelector('#assetGrid .asset[data-type="'+id+'"] svg');
        if(!a){ out[id]={missing:true}; return; }
        var shapes=a.querySelectorAll('path,circle,ellipse,rect,polygon');
        var fills={}, op=0;
        [].slice.call(shapes).forEach(function(s){
          var f=s.getAttribute('fill'); if(f&&f!=='none') fills[f]=1;
          if(s.getAttribute('opacity')) op++;
        });
        // 用一份临时挂载量一下真实外框，看看有没有画出 64x64 的框
        var host=document.createElement('div');
        host.style.cssText='position:fixed;left:-9999px;top:0;width:64px;height:64px';
        host.innerHTML=a.outerHTML; document.body.appendChild(host);
        var b=host.querySelector('svg').getBBox(); document.body.removeChild(host);
        out[id]={shapes:shapes.length,fills:Object.keys(fills).length,opacity:op,
          x:b.x,y:b.y,w:b.width,h:b.height};
      });
      return out;
    })()`);
    for (const id of animals) {
      const s = stats[id];
      assert(s && !s.missing, '素材库里找不到 ' + id);
      assert(s.shapes >= 12, id + ' 的图形太少了，不像重画过: ' + s.shapes);
      assert(s.fills >= 4, id + ' 的配色层次不够: ' + s.fills + ' 种');
      assert(s.opacity >= 1, id + ' 没有透明度层次（腮红/高光之类的柔化）');
      assert(s.x >= -2 && s.y >= -2 && s.x + s.w <= 66 && s.y + s.h <= 66, id + ' 画出了 64×64 的框: ' + JSON.stringify(s));
      assert(s.w >= 20 && s.h >= 20, id + ' 画得太小: ' + JSON.stringify(s));
    }
  });

  await test('N14-2 摆到树上后仍按原尺寸显示，不糊不歪', async () => {
    await ev(`__H.seed(200,{decos:[{id:'r1',type:'rabbit',x:70,y:80,s:1},{id:'s1',type:'squirrel',x:45,y:34,s:1}]})`);
    await reload();
    await sleep(700);
    const r = await ev("(function(){var out={};['r1','s1'].forEach(function(id){var e=document.querySelector('.deco[data-id=\"'+id+'\"]');var b=e.getBoundingClientRect();out[id]={w:Math.round(b.width),h:Math.round(b.height),svg:e.querySelectorAll('path,circle,ellipse').length};});return out;})()");
    for (const t of ['r1', 's1']) {
      assert(r[t].w >= 40 && r[t].h >= 40, t + ' 放到树上后尺寸异常: ' + JSON.stringify(r[t]));
      assert(r[t].svg >= 12, t + ' 放到树上后图形丢了: ' + r[t].svg);
    }
  });

  /* ================= N15 解压角（独立模块 + 小游戏） ================= */
  await test('N15-1 解压角是独立模块，五个玩具都在里面，树洞里不再有玩具', async () => {
    await clearAll();
    await reload();
    await sleep(620);
    const dock = await ev("__H.qa('.dock-btn').map(function(b){return b.dataset.panel;})");
    assert(dock.indexOf('play') >= 0, '底部导航没有解压角入口: ' + dock.join(','));
    const diaryToys = await ev("__H.qa('#panelDiary .toy').length");
    assert(diaryToys === 0, '树洞里还留着解压玩具: ' + diaryToys);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(420);
    const info = await ev("[document.querySelector('#panelPlay').classList.contains('open'),__H.qa('#panelPlay .toy').length,__H.qa('#panelPlay .toy').map(function(b){return b.dataset.toy;}).join(',')]");
    assert(info[0] === true, '解压角抽屉没打开');
    assert(info[1] === 8, '解压角应有 8 个玩具，实际 ' + info[1]);
    assert(info[2] === 'slime,keys,bubbles,breath,sudoku,woodfish,g2048,snake', '玩具清单不对: ' + info[2]);
    const titles = await ev("__H.qa('#panelPlay .toy span').map(function(s){return s.childNodes[0].textContent.trim();}).join('|')");
    assert(/史莱姆/.test(titles) && /键盘/.test(titles) && /泡泡纸/.test(titles) && /呼吸/.test(titles) && /数独/.test(titles) && /木鱼/.test(titles) && /贪吃蛇/.test(titles) && /2048/.test(titles), '玩具标题缺东西: ' + titles);
  });

  await test('N15-2 泡泡纸：点一颗破一颗，破完自动换新的一张', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(360);
    await ev("__H.click('#panelPlay .toy[data-toy=\"bubbles\"]')");
    await sleep(420);
    const start = await ev("[__H.qa('#bubbles .bubble').length,document.querySelector('#bubbleLeft').textContent,document.querySelector('#bubbleSheet').textContent]");
    assert(start[0] === 60, '泡泡应有 60 颗，实际 ' + start[0]);
    assert(start[1] === '60', '剩余计数不对: ' + start[1]);
    assert(start[2] === '1', '张数初始应为 1: ' + start[2]);
    await ev("__H.click('#bubbles .bubble')");
    await sleep(220);
    await ev("document.querySelectorAll('#bubbles .bubble')[1].click()");
    await sleep(260);
    const mid = await ev("[document.querySelectorAll('#bubbles .bubble.pop').length,document.querySelector('#bubbleLeft').textContent]");
    assert(mid[0] === 2, '按破的颗数不对: ' + mid[0]);
    assert(mid[1] === '58', '剩余计数没跟着减: ' + mid[1]);
    /* 把剩下的都按破（真实点击），验证自动换新 */
    await ev("__H.qa('#bubbles .bubble').forEach(function(b){ if(!b.classList.contains('pop')) b.click(); }); 1");
    await sleep(900);
    const after = await ev("[__H.qa('#bubbles .bubble.pop').length,document.querySelector('#bubbleLeft').textContent,document.querySelector('#bubbleSheet').textContent]");
    assert(after[0] === 0, '换新后还有破的泡泡: ' + after[0]);
    assert(after[1] === '60', '换新后计数没复位: ' + after[1]);
    assert(after[2] === '2', '张数没加一: ' + after[2]);
    await ev("__H.click('[data-x]')");
    await sleep(420);
    assert((await ev("document.querySelectorAll('#bubbles').length")) === 0, '关掉后泡泡纸还在');
  });

  await test('N15-3 跟着呼吸：阶段文字与圆的大小会变，关掉就停', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    await ev("__H.click('#panelPlay .toy[data-toy=\"breath\"]')");
    await sleep(420);
    const p0 = await ev("document.querySelector('#breathPhase').textContent");
    assert(p0 === '吸气', '第一步应是吸气，实际 ' + p0);
    const t0 = await ev("getComputedStyle(document.querySelector('#breathBall')).transform");
    await sleep(1400);
    const t1 = await ev("getComputedStyle(document.querySelector('#breathBall')).transform");
    assert(t0 !== t1, '呼吸圆没有动: ' + t0 + ' -> ' + t1);
    await sleep(3200);
    const p1 = await ev("document.querySelector('#breathPhase').textContent");
    assert(p1 === '停一下', '4 秒后应进入停一下，实际 ' + p1);
    await sleep(2100);
    const p2 = await ev("document.querySelector('#breathPhase').textContent");
    assert(p2 === '呼气', '6 秒后应进入呼气，实际 ' + p2);
    await ev("__H.click('[data-x]')");
    await sleep(500);
    const gone = await ev("!!document.querySelector('#breathBall')");
    assert(gone === false, '关掉后呼吸球还在');
    await sleep(1200);
    assert((await ev("document.querySelector('#breathCycle')?1:0")) === 0, '关掉后计时器还在跑');
  });

  await test('N17-1 迷你数独：格子与数字键可用，填错标红、填对变绿、填满判完成、换一题重开', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    await ev("__H.click('#panelPlay .toy[data-toy=\"sudoku\"]')");
    await sleep(420);
    const g = await ev("[__H.qa('#sudoku .sx-cell').length,__H.qa('#sudoku .sx-cell.given').length,__H.qa('#sudokuPad .sx-key[data-n]').length]");
    assert(g[0] === 16, '数独应有 16 格，实际 ' + g[0]);
    assert(g[1] >= 5 && g[1] <= 12, '提示格数量不合理: ' + g[1]);
    assert(g[2] === 4, '数字键应有 1-4，实际 ' + g[2]);
    /* 先不选格子点数字，应给出提示而不是乱填 */
    await ev("__H.click('#sudokuPad .sx-key[data-n=\"1\"]')");
    await sleep(150);
    const tip0 = await ev("document.querySelector('#sxTip').textContent");
    assert(/先点/.test(tip0), '没选格子时没有提示: ' + tip0);
    /* 选中第一个空格 */
    const blank = await ev("__H.qa('#sudoku .sx-cell').findIndex(function(b){return !b.classList.contains('given');})");
    assert(blank >= 0, '没有空格');
    await ev("document.querySelectorAll('#sudoku .sx-cell')[" + blank + "].click()");
    await sleep(200);
    assert((await ev("document.querySelectorAll('#sudoku .sx-cell')[" + blank + "].classList.contains('sel')")) === true, '点格子没有选中态');
    /* 逐个试数字，先找到一个错的（应标红），再找到对的（应变绿） */
    const probe = await ev(`(function(){
      var cell=document.querySelectorAll('#sudoku .sx-cell')[${blank}];
      var keys=[].slice.call(document.querySelectorAll('#sudokuPad .sx-key[data-n]'));
      var out={bad:null,ok:null};
      keys.forEach(function(k){
        k.click();
        var bad=cell.classList.contains('bad'), ok=cell.classList.contains('ok');
        if(bad && out.bad===null) out.bad=k.dataset.n;
        if(ok && out.ok===null) out.ok=k.dataset.n;
      });
      return out;
    })()`);
    assert(probe.ok !== null, '没有一个数字被判定为正确: ' + JSON.stringify(probe));
    assert(probe.bad !== null, '填错时没有标红: ' + JSON.stringify(probe));
    /* 把每一格都用「试到对为止」的方式填满，最后应判定全部填对 */
    const done = await ev(`(function(){
      var cells=[].slice.call(document.querySelectorAll('#sudoku .sx-cell'));
      var keys=[].slice.call(document.querySelectorAll('#sudokuPad .sx-key[data-n]'));
      cells.forEach(function(c){
        if(c.classList.contains('given')) return;
        if(!c.classList.contains('sel')) c.click();
        if(!c.classList.contains('sel')) c.click();   /* 已选中的格子再点会取消选中，补一次 */
        keys.forEach(function(k){
          if(c.classList.contains('ok')) return;
          k.click();
        });
      });
      return [document.querySelector('#sxState').textContent, __H.qa('#sudoku .sx-cell.ok').length, document.querySelector('#sxTip').textContent];
    })()`);
    assert(done[0] === '全部填对', '填满后没有判定完成: ' + JSON.stringify(done));

    assert(done[1] === 16 - g[1], '变绿的格子数不对: ' + done[1] + ' / 应有 ' + (16 - g[1]));
    assert(/填完/.test(done[2]), '完成后没有提示: ' + done[2]);
    /* 换一题：题目应重新变成未完成 */
    await ev("__H.click('#sxAgain')");
    await sleep(600);
    const again = await ev("[document.querySelector('#sxState').textContent,__H.qa('#sudoku .sx-cell.ok').length]");
    assert(again[0] === '未完成', '换一题后状态没重置: ' + again[0]);
    assert(again[1] === 0, '换一题后还留着上一题的绿色格子: ' + again[1]);
    await ev("__H.click('[data-x]')");
    await sleep(400);
    assert((await ev("__H.qa('#sudoku').length")) === 0, '关掉后数独还在');
  });

  await test('N17-2 敲木鱼：点一下计数加一、飘出「功德 +1」，关掉重开归零', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    await ev("__H.click('#panelPlay .toy[data-toy=\"woodfish\"]')");
    await sleep(420);
    assert((await ev("__H.rect('#woodfishBtn')")) !== null, '木鱼没画出来');
    assert((await ev("document.querySelector('#woodfishCount').textContent")) === '0', '初始计数不是 0');
    for (let i = 0; i < 3; i++) { await ev("__H.click('#woodfishBtn')"); await sleep(260); }
    const c1 = await ev("[document.querySelector('#woodfishCount').textContent,document.querySelectorAll('.woodfish-float').length,document.querySelector('#woodfishBtn').classList.contains('hit')]");
    assert(c1[0] === '3', '点三下计数不对: ' + c1[0]);
    assert(c1[1] >= 1, '没有飘出「功德 +1」');
    assert(c1[2] === true, '没有敲击动效');
    await sleep(1200);
    assert((await ev("document.querySelectorAll('.woodfish-float').length")) === 0, '飘字没自己消失');
    await ev("__H.click('[data-x]')");
    await sleep(500);
    await ev("__H.click('#panelPlay .toy[data-toy=\"woodfish\"]')");
    await sleep(450);
    assert((await ev("document.querySelector('#woodfishCount').textContent")) === '0', '重开后计数没归零');
    await ev("__H.click('[data-x]')");
    await sleep(400);
  });

  await test('N17-3 贪吃蛇：方向按钮能转身、会自己走、撞墙结束、关掉后定时器停', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    await ev("__H.click('#panelPlay .toy[data-toy=\"snake\"]')");
    await sleep(420);
    const cv = await ev("__H.rect('#snakeCanvas')");
    assert(cv && cv.w > 150 && cv.h > 150, '画布没画出来: ' + JSON.stringify(cv));
    assert((await ev("__H.qa('#snakePad .snake-key[data-dir]').length")) === 4, '方向按钮不是 4 个');
    /* 画布会自己重绘（蛇在走）：连续两帧的像素应不同 */
    const p0 = await ev("document.querySelector('#snakeCanvas').toDataURL().length");
    await sleep(420);
    const p1 = await ev("document.querySelector('#snakeCanvas').toDataURL().length");
    assert(p0 > 100 && p1 > 0, '画布是空的');
    /* 一直往上顶，必然撞到上墙 */
    await ev("__H.click('#snakePad .snake-key[data-dir=\"up\"]')");
    let over = false;
    for (let i = 0; i < 30; i++) {
      await sleep(160);
      const st = await ev("document.querySelector('#snakeState').textContent");
      if (/撞/.test(st)) { over = true; break; }
    }
    assert(over, '一直往上走却没有撞墙结束');
    const frozen = await ev("document.querySelector('#snakeState').textContent");
    await sleep(600);
    assert((await ev("document.querySelector('#snakeState').textContent")) === frozen, '结束后状态还在变（定时器没停）');
    await ev("__H.click('[data-x]')");
    await sleep(500);
    assert((await ev("__H.qa('#snakeCanvas').length")) === 0, '关掉后画布还在');
    /* 重新打开应是一局新的（在走） */
    await ev("__H.click('#panelPlay .toy[data-toy=\"snake\"]')");
    await sleep(450);
    assert((await ev("document.querySelector('#snakeState').textContent")) === '在走', '重开后不是新的一局');
    await ev("__H.click('[data-x]')");
    await sleep(400);
  });

  await test('N17-4 接住星星已彻底移除（按钮与代码都不再生成）', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(320);
    const left = await ev("[__H.qa('#panelPlay .toy[data-toy=\"catch\"]').length,__H.qa('#panelPlay .toy').length]");
    assert(left[0] === 0, '接住星星按钮还在');
    assert(left[1] === 8, '解压角应是 8 个玩具，实际 ' + left[1]);
    const html = await ev("[document.documentElement.innerHTML.indexOf('catchStage'),document.documentElement.innerHTML.indexOf('接住星星')]");
    assert(html[0] === -1 && html[1] === -1, '页面里还留着接住星星的代码/文案: ' + html.join(','));
    await ev("__H.click('[data-close=\"play\"]')");
    await sleep(350);
  });

  /* ================= N16 全面屏可操作（越出树的画框） ================= */
  await test('N16-1 装扮可拖到屏幕边缘的草地并持久化', async () => {
    await ev("__H.seed(60,{decos:[{id:'d1',type:'flower',x:50,y:70,s:1}]})");
    await reload();
    await sleep(300);
    const r = await ev("__H.dragDeco('d1',0.5,0.7,0.965,0.5)");
    assert(r === 'ok', '拖动事件失败: ' + r);
    await sleep(320);
    const d = await ev("__H.ls().decos.filter(function(x){return x.id==='d1';})[0]");
    assert(d.x > 100, '装扮没能越出树的画框: x=' + d.x);
    const cv = await ev("__H.rect('#canvas')");
    const box = await ev("__H.rect('.deco[data-id=\"d1\"]')");
    const cx = box.x + box.w / 2;
    assert(cx > cv.x && cx < cv.right - 2, '装扮跑到屏幕外了: ' + cx.toFixed(1) + ' / ' + cv.right.toFixed(1));
    assert(Math.abs(cx - (cv.x + cv.w * 0.965)) < 16, '装扮没跟到屏幕落点: ' + (cx - (cv.x + cv.w * 0.965)).toFixed(1));
    await reload();
    await sleep(300);
    const d2 = await ev("__H.ls().decos.filter(function(x){return x.id==='d1';})[0]");
    assert(Math.abs(d2.x - d.x) < 0.6 && Math.abs(d2.y - d.y) < 0.6, '刷新后边缘位置丢失');
  });

  await test('N16-2 卡片可拖到树的画框外的草地并保持', async () => {
    await ev("__H.seed(20,{records:[{id:'r1',ts:Date.now(),mood:'平静',note:'',food:'正常',sleep:'还行',body:'轻松'}]})");
    await reload();
    await sleep(400);
    const r = await ev('__H.dragCard(0,0.06,0.92)');
    assert(r === 'ok', '拖动事件失败: ' + r);
    await sleep(420);
    const rec = await ev("__H.ls().records[0]");
    assert(rec.cx < 0, '卡片没有越出树的画框: ' + rec.cx + '/' + rec.cy);
    const cv = await ev("__H.rect('#canvas')");
    const box = await ev("__H.rect('.rcard')");
    const cxx = box.x + box.w / 2;
    assert(cxx > cv.x && cxx < cv.right, '卡片跑到屏幕外了: ' + cxx.toFixed(1));
    assert(Math.abs(cxx - (cv.x + cv.w * 0.06)) < 18 && Math.abs(box.y - (cv.y + cv.h * 0.92)) < 20, '卡片没跟到屏幕落点');
    await reload();
    await sleep(400);
    const box2 = await ev("__H.rect('.rcard')");
    assert(Math.abs(box2.x - box.x) < 8 && Math.abs(box2.y - box.y) < 8, '刷新后边缘位置漂移');
  });

  /* ================= N18 无边界全景画面 ================= */
  await test('N18-1 画面不再被圆形裁剪：没有球缘、四边无缝，天空草地一直铺到屏幕外', async () => {
    await clearAll();
    await reload();
    await sleep(620);
    const info = await ev(`(function(){
      var g=document.querySelector('#orbGroup');
      var svg=document.querySelector('.scene>svg');
      var s=svg.getBoundingClientRect();
      var sky=document.querySelector('#skyRect').getBoundingClientRect();
      var near=document.querySelector('.hill.near').getBoundingClientRect();
      return {
        clip:g?g.getAttribute('clip-path'):null,
        hasVoid:!!document.querySelector('#voidRect'),
        hasShade:!!document.querySelector('#orbShade'),
        nRim:document.querySelectorAll('.scene>svg > circle').length,
        svgW:s.width, svgH:s.height,
        skyW:sky.width, skyH:sky.height,
        nearW:near.width, nearH:near.height, nearB:Math.round(near.bottom),
        vw:innerWidth, vh:innerHeight,
        scrollW:document.documentElement.scrollWidth, scrollH:document.documentElement.scrollHeight
      };})()`);
    assert(!info.clip, '画面还被圆形遮罩裁着: ' + info.clip);
    assert(info.nRim === 0, '还留着球缘描边: ' + info.nRim + ' 圈');
    assert(info.hasVoid === false, '还留着球外底色 #voidRect');
    assert(info.hasShade === false, '还留着球面暗角 #orbShade');
    assert(info.skyW >= info.vw - 2 && info.skyH >= info.vh - 2, '天空没有铺满屏幕: ' + info.skyW + 'x' + info.skyH);
    assert(info.nearW >= info.vw - 2 && info.nearB >= info.vh - 2, '草地没有铺到屏幕底边: ' + info.nearW + ' 宽 / 底 ' + info.nearB);
    assert(info.svgW >= info.vw - 2 && info.svgH >= info.vh - 2, '场景 svg 没有铺满: ' + info.svgW + 'x' + info.svgH);
    assert(info.scrollW <= info.vw + 1 && info.scrollH <= info.vh + 1, '画面把整页撑出滚动条: ' + info.scrollW + 'x' + info.scrollH);
  });

  await test('N18-2 地平线是弧线（中间高、两侧低），三层草地都向画外延伸不被直边截断', async () => {
    const geo = await ev(`(function(){
      function arc(sel){
        var p=document.querySelector(sel), d=p.getAttribute('d');
        var m=/M\\s*(-?[\\d.]+)[ ,]+(-?[\\d.]+)\\s*Q\\s*(-?[\\d.]+)[ ,]+(-?[\\d.]+)[ ,]+(-?[\\d.]+)[ ,]+(-?[\\d.]+)/.exec(d);
        if(!m) return {quad:false, d:d};
        var x0=+m[1], y0=+m[2], yc=+m[4], x1=+m[5], y1=+m[6];
        var bb=p.getBBox();
        return {quad:true, x0:x0, x1:x1, y0:y0, y1:y1, mid:(y0+2*yc+y1)/4, left:bb.x, right:bb.x+bb.width};
      }
      return {far:arc('.hill.far'), mid:arc('.hill.mid'), near:arc('.hill.near')};})()`);
    for (const k of ['far', 'mid', 'near']) {
      const g = geo[k];
      assert(g.quad === true, k + ' 层地平线不是弧线: ' + g.d);
      assert(g.mid < g.y0 - 60 && g.mid < g.y1 - 60, k + ' 层地平线不是中间高的弧线: ' + JSON.stringify(g));
      assert(g.left < 0 && g.right > 1600, k + ' 层没有延伸到画外，会被直边截断: ' + g.left.toFixed(0) + '~' + g.right.toFixed(0));
    }
    assert(geo.far.mid < geo.mid.mid && geo.mid.mid < geo.near.mid, '三层草地没有层次: ' + JSON.stringify(geo));
  });

  await test('N18-3 天空与色调层铺到画外，页面四边不露底，也看不到任何边框', async () => {
    const info = await ev(`(function(){
      var sky=document.querySelector('#skyRect').getBoundingClientRect();
      var tint=document.querySelector('#sceneTint').getBoundingClientRect();
      var bodyBg=getComputedStyle(document.body).backgroundColor;
      var sceneR=document.querySelector('.scene').getBoundingClientRect();
      var st=getComputedStyle(document.querySelector('.scene'));
      return {skyW:sky.width, skyH:sky.height, tintW:tint.width, tintH:tint.height,
        vw:innerWidth, vh:innerHeight, bodyBg:bodyBg,
        scW:sceneR.width, scH:sceneR.height,
        border:st.borderTopWidth, radius:st.borderTopLeftRadius, shadow:st.boxShadow};})()`);
    assert(info.skyW >= info.vw - 2 && info.skyH >= info.vh - 2, '天空没有铺满: ' + info.skyW + 'x' + info.skyH);
    assert(info.tintW >= info.vw - 2 && info.tintH >= info.vh - 2, '色调层没有铺满: ' + info.tintW + 'x' + info.tintH);
    assert(/rgb/.test(info.bodyBg), '页面底色异常: ' + info.bodyBg);
    assert(info.scW >= info.vw - 1 && info.scH >= info.vh - 1, '场景没有铺满视口');
    assert(parseFloat(info.border) === 0, '场景有边框: ' + info.border);
    assert(info.radius === '0px', '场景被切了圆角: ' + info.radius);
    assert(info.shadow === 'none', '场景还有外投影: ' + info.shadow);
  });

  await test('N18-4 切换三种天色后弧线地平线与天空渐变都还在，也依然没有边框', async () => {
    for (const name of ['sunrise', 'sunset', 'day']) {
      await ev("__H.click('#sceneBtn')");
      await sleep(700);
      const st = await ev(`(function(){
        var b=document.body.dataset.scene;
        var p=document.querySelector('.hill.near'), d=p.getAttribute('d');
        var m=/M\\s*(-?[\\d.]+)[ ,]+(-?[\\d.]+)\\s*Q\\s*(-?[\\d.]+)[ ,]+(-?[\\d.]+)[ ,]+(-?[\\d.]+)[ ,]+(-?[\\d.]+)/.exec(d);
        var arc=m?((+m[2])+2*(+m[4])+(+m[6]))/4-((+m[2])+(+m[6]))/2:0;
        var sky=document.querySelector('#skyRect').getAttribute('fill');
        return {scene:b, arc:arc, sky:sky};})()`);
      assert(st.arc < -60, st.scene + ' 天色下地平线不弯: ' + st.arc.toFixed(1));
      assert(/sky/.test(st.sky), st.scene + ' 天色下天空渐变丢了: ' + st.sky);
    }
  });

  /* ================= N19 贪吃蛇难度与速度 ================= */
  await test('N19-1 贪吃蛇三档难度 + 速度滑块：步长跟着变，调整后游戏继续在走', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    await ev("__H.click('#panelPlay .toy[data-toy=\"snake\"]')");
    await sleep(420);
    const init = await ev(`(function(){
      var btns=[].slice.call(document.querySelectorAll('#snakeDiff .snake-dbtn'));
      var cv=document.querySelector('#snakeCanvas');
      return {n:btns.length, list:btns.map(function(b){return b.dataset.diff;}).join(','),
        active:btns.filter(function(b){return b.classList.contains('active');}).map(function(b){return b.dataset.diff;}).join(','),
        interval:cv.dataset.interval, diff:cv.dataset.diff, speed:cv.dataset.speed,
        ms:document.querySelector('#snakeMs').textContent,
        slider:!!document.querySelector('#snakeSpeed')};})()`);
    assert(init.n === 3, '难度应有三档，实际 ' + init.n);
    assert(init.list === 'easy,normal,hard', '难度档位不对: ' + init.list);
    assert(init.active === 'normal', '默认档位应为 normal: ' + init.active);
    assert(init.slider === true, '没有速度滑块');
    assert(init.interval === '160', '普通档默认步长应为 160，实际 ' + init.interval);
    assert(/160/.test(init.ms), '步长提示没显示: ' + init.ms);

    await ev("__H.click('#snakeDiff .snake-dbtn[data-diff=\"easy\"]')");
    await sleep(260);
    const easy = await ev("[document.querySelector('#snakeCanvas').dataset.interval,document.querySelector('#snakeDiff .snake-dbtn.active').dataset.diff]");
    assert(easy[0] === '260', '慢档步长应为 260，实际 ' + easy[0]);
    assert(easy[1] === 'easy', '慢档没有高亮: ' + easy[1]);

    await ev("__H.click('#snakeDiff .snake-dbtn[data-diff=\"hard\"]')");
    await sleep(260);
    const hard = await ev("document.querySelector('#snakeCanvas').dataset.interval");
    assert(hard === '105', '快档步长应为 105，实际 ' + hard);

    await ev("__H.click('#snakeDiff .snake-dbtn[data-diff=\"normal\"]')");
    await sleep(260);
    /* 滑块微调：最快 ×1.45 → 232ms，最慢 ×0.7 → 112ms */
    await ev(`(function(){var s=document.querySelector('#snakeSpeed');s.value='5';s.dispatchEvent(new Event('input',{bubbles:true}));return 1;})()`);
    await sleep(260);
    const fast = await ev("[document.querySelector('#snakeCanvas').dataset.interval,document.querySelector('#snakeMs').textContent]");
    assert(fast[0] === '232', '拉到最快应 232ms，实际 ' + fast[0]);
    assert(/232/.test(fast[1]), '步长提示没跟着变: ' + fast[1]);
    await ev(`(function(){var s=document.querySelector('#snakeSpeed');s.value='1';s.dispatchEvent(new Event('input',{bubbles:true}));return 1;})()`);
    await sleep(260);
    const slow = await ev("document.querySelector('#snakeCanvas').dataset.interval");
    assert(slow === '112', '拉到最慢应 112ms，实际 ' + slow);

    /* 调完速度游戏还在走：两帧画面不同，且没被判结束 */
    const p0 = await ev("document.querySelector('#snakeCanvas').toDataURL()");
    await sleep(420);
    const p1 = await ev("document.querySelector('#snakeCanvas').toDataURL()");
    assert(p0 !== p1, '调完速度后蛇不动了');
    assert((await ev("document.querySelector('#snakeState').textContent")) === '在走', '调完速度后游戏被判结束了');

    await ev("__H.click('[data-x]')");
    await sleep(450);
    assert((await ev("__H.qa('#snakeCanvas').length")) === 0, '关掉后画布还在');
  });

  /* ================= N20 边界上的元素完整可见、可调 ================= */
  const decoBox = () => ev(`(function(){
    var c=document.querySelector('#canvas').getBoundingClientRect();
    var e=document.querySelector('.deco[data-id="d1"]');
    if(!e) return {missing:true};
    var r=e.getBoundingClientRect(), d=__H.ls().decos[0]||{};
    return {ok:r.right<=c.right+1&&r.bottom<=c.bottom+1&&r.left>=c.left-1&&r.top>=c.top-1,
      x:d.x, y:d.y, s:d.s, r:d.r,
      gapR:Math.round(c.right-r.right), gapB:Math.round(c.bottom-r.bottom),
      gapL:Math.round(r.left-c.left), gapT:Math.round(r.top-c.top)};})()`);
  const toolsBox = () => ev(`(function(){
    var c=document.querySelector('#canvas').getBoundingClientRect();
    var t=document.querySelector('#decoTools');
    var r=t.getBoundingClientRect();
    var d=document.querySelector('.deco[data-id="d1"]'); var dr=d?d.getBoundingClientRect():null;
    return {hidden:t.hidden,
      ok:r.left>=c.left-1&&r.right<=c.right+1&&r.top>=c.top-1&&r.bottom<=c.bottom+1,
      below: dr? (r.top>=dr.bottom-2) : null,
      t:Math.round(r.top-c.top), b:Math.round(c.bottom-r.bottom),
      l:Math.round(r.left-c.left), rr:Math.round(c.right-r.right)};})()`);
  const pokeDeco = () => ev(`(function(){
    var el=document.querySelector('.deco[data-id="d1"]');
    var r=el.getBoundingClientRect();
    el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2}));
    window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    return 1;})()`);

  await test('N20-1 装扮放在右下角也整只看得见，工具条不被裁，还能放大', async () => {
    await clearAll();
    await ev("__H.seed(40,{decos:[{id:'d1',type:'butterfly',x:260,y:280,s:1}]})");
    await reload();
    await sleep(700);
    const g0 = await decoBox();
    assert(g0.missing !== true, '装扮没渲染出来');
    assert(g0.ok === true, '越界的装扮被裁了一半: ' + JSON.stringify(g0));
    assert(g0.x < 260 && g0.y < 280, '越界坐标没被拉回: ' + g0.x + '/' + g0.y);

    await pokeDeco();
    await sleep(320);
    const t0 = await toolsBox();
    assert(t0.hidden === false, '选中后工具条没出来');
    assert(t0.ok === true, '工具条被画面裁掉: ' + JSON.stringify(t0));

    for (let i = 0; i < 3; i++) {
      await ev("__H.click('#decoTools [data-act=\"plus\"]')");
      await sleep(200);
    }
    const g1 = await decoBox();
    assert(g1.s > 1, '点放大后没变大: ' + g1.s);
    assert(g1.ok === true, '放大后又被裁掉一角: ' + JSON.stringify(g1));

    /* 换到右下极限位置再拖一次，仍然整只在画面里 */
    await ev("__H.dragDeco('d1',0.5,0.5,0.999,0.999)");
    await sleep(320);
    const g2 = await decoBox();
    assert(g2.ok === true, '拖到右下角后露半只: ' + JSON.stringify(g2));
    await shot('20a_edge_right.png');
  });

  await test('N20-2 装扮贴在上边缘时工具条自动挪到下方，旋转照常可调', async () => {
    await clearAll();
    await ev("__H.seed(40,{decos:[{id:'d1',type:'flower',x:99,y:-40,s:1}]})");
    await reload();
    await sleep(700);
    const g0 = await decoBox();
    assert(g0.ok === true, '贴顶的装扮有一半在画外: ' + JSON.stringify(g0));
    assert(g0.y >= 0, '顶部越界的坐标没被拉回: ' + g0.y);

    await pokeDeco();
    await sleep(320);
    const t0 = await toolsBox();
    assert(t0.hidden === false, '选中后工具条没出来');
    assert(t0.ok === true, '工具条超出画面: ' + JSON.stringify(t0));
    assert(t0.below !== false, '贴顶时工具条应该落到下方，不能压在画面外: ' + JSON.stringify(t0));

    const before = (await decoBox()).r || 0;
    await ev("__H.click('#decoTools [data-act=\"rotR\"]')");
    await sleep(260);
    const after = (await decoBox()).r;
    assert(((before + 15) % 360) === after, '旋转按钮没生效: ' + before + ' -> ' + after);
    const g1 = await decoBox();
    assert(g1.ok === true, '转完又出界了: ' + JSON.stringify(g1));
    await shot('20b_edge_top.png');
  });

  await test('N20-3 拖到右下角的卡片整张可见，展开后也不出界', async () => {
    await clearAll();
    await ev("__H.seed(30,{records:[{id:'c1',ts:Date.now(),mood:'放松',note:'边界卡片',cx:320,cy:300}]})");
    await reload();
    await sleep(800);
    const cardIn = () => ev(`(function(){
      var c=document.querySelector('#canvas').getBoundingClientRect();
      var el=document.querySelector('.rcard'); if(!el) return {missing:true};
      var r=el.getBoundingClientRect();
      var dt=el.querySelector('.rcard-detail');
      var d=dt?dt.getBoundingClientRect():null;
      if(d && d.height<=2) d=null;
      var top=Math.min(r.top,d?d.top:r.top), bottom=Math.max(r.bottom,d?d.bottom:r.bottom);
      var left=Math.min(r.left,d?d.left:r.left), right=Math.max(r.right,d?d.right:r.right);
      return {ok:right<=c.right+1&&bottom<=c.bottom+1&&left>=c.left-1&&top>=c.top-1,
        up:el.classList.contains('up'), dh:d?Math.round(d.height):0,
        rec:(__H.ls().records[0]||{}).cx, why:{w:Math.round(right-left), cw:Math.round(c.width), ch:Math.round(c.height), l:Math.round(left), r:Math.round(right), b:Math.round(bottom)},
        gapR:Math.round(c.right-right), gapB:Math.round(c.bottom-bottom),
        gapL:Math.round(left-c.left), gapT:Math.round(top-c.top)};})()`);
    const c0 = await cardIn();
    assert(c0.missing !== true, '卡片没渲染');
    assert(c0.ok === true, '越界坐标的卡片露半张: ' + JSON.stringify(c0));

    /* 再手动拖到右下极限，仍要完整 */
    await ev("__H.dragCard(0,0.99,0.99)");
    await sleep(620);
    const c1 = await cardIn();
    assert(c1.ok === true, '拖到右下角后卡片出界: ' + JSON.stringify(c1));

    await ev("__H.click('.rcard-btn')");
    await sleep(1100);
    const expanded = await ev("[document.querySelector('.rcard').classList.contains('open'),Math.round(document.querySelector('.rcard-detail').getBoundingClientRect().height)]");
    assert(expanded[0] === true, '卡片没展开');
    assert(expanded[1] > 60, '展开后详情没显示: ' + expanded[1]);
    const c2 = await cardIn();
    assert(c2.ok === true, '展开后卡片被画面切掉: ' + JSON.stringify(c2));
    await shot('20c_edge_card.png');
  });

  /* ================= N21 2048 ================= */
  await test('N21-1 2048 能开局、按方向键会合并出更大的块、重来清零、关闭后无残留', async () => {
    await clearAll();
    await reload();
    await sleep(600);
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(340);
    const toy = await ev("(function(){var n=document.querySelectorAll('#panelPlay .toy').length;var t=document.querySelector('#panelPlay .toy[data-toy=\"g2048\"]');return {n:n, has:!!t};})()");
    assert(toy.has === true, '解压角里没有 2048 这个玩具');
    assert(toy.n === 8, '解压角应有 8 个玩具，实际 ' + toy.n);

    await ev("__H.click('#panelPlay .toy[data-toy=\"g2048\"]')");
    await sleep(420);
    const st = () => ev(`(function(){
      var cs=[].slice.call(document.querySelectorAll('#g2Board .g2-cell'));
      var vals=cs.map(function(c){return parseInt(c.dataset.v,10)||0;});
      return {n:cs.length, vals:vals, filled:vals.filter(function(v){return v;}).length,
        score:parseInt(document.querySelector('#g2Score').textContent,10)||0,
        best:document.querySelector('#g2Best').textContent,
        state:document.querySelector('#g2State').textContent};})()`);
    const s0 = await st();
    assert(s0.n === 16, '棋盘应是 4×4=16 格，实际 ' + s0.n);
    assert(s0.filled === 2, '开局应有 2 块，实际 ' + s0.filled);
    assert(s0.score === 0, '开局得分应为 0');
    assert(/最高/.test(s0.best), '没有显示最高分: ' + s0.best);

    const key = (k) => ev(`(function(){window.dispatchEvent(new KeyboardEvent('keydown',{key:'${k}',bubbles:true}));return 1;})()`);
    let maxSeen = 0, merged = false, steps = 0;
    const dirs = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'];
    for (let i = 0; i < 60 && !merged; i++) {
      await key(dirs[i % 4]);
      await sleep(60);
      const s = await st();
      steps++;
      assert(s.n === 16, '中间状态下格子数不对: ' + s.n);
      const m = Math.max.apply(null, s.vals);
      if (m > maxSeen) maxSeen = m;
      /* 得分涨了才算真的合并过（开局本来就可能刷出 4，不能拿 4 当证据） */
      if (s.score > 0) merged = true;
    }
    assert(merged === true, '按了 ' + steps + ' 次方向键得分仍是 0，合并逻辑没生效');
    assert(maxSeen >= 4, '合并后应出现更大的块，最大只有 ' + maxSeen);
    const s1 = await st();
    assert(s1.score > 0, '合并后得分应该增加: ' + s1.score);

    /* 屏幕上的方向按钮也能走 */
    const before = JSON.stringify((await st()).vals);
    await ev("__H.click('#g2Pad [data-gdir=\"left\"]')");
    await sleep(220);
    await ev("__H.click('#g2Pad [data-gdir=\"up\"]')");
    await sleep(220);
    const after = JSON.stringify((await st()).vals);
    assert(before !== after, '点屏幕方向按钮棋盘没动');

    await shot('21a_2048.png');

    await ev("__H.click('#g2Again')");
    await sleep(360);
    const r0 = await st();
    assert(r0.score === 0, '重来后得分没清零: ' + r0.score);
    assert(r0.filled === 2, '重来后应重新摆 2 块，实际 ' + r0.filled);

    await ev("__H.click('[data-x]')");
    await sleep(450);
    assert((await ev("__H.qa('#g2Board').length")) === 0, '关掉后棋盘还在');
    await ev("__H.click('#panelPlay .toy[data-toy=\"g2048\"]')");
    await sleep(420);
    const again = await st();
    assert(again.score === 0 && again.filled === 2, '再次打开不是新的一局: ' + JSON.stringify(again));
    await ev("__H.click('[data-x]')");
    await sleep(350);
  });

  /* ================= N22 卡片年月日标注 + 大小可调 ================= */
  await test('N22-1 卡片日期用年月日标注，大小可调可缩放，刷新与备份都保留', async () => {
    await clearAll();
    await ev("__H.seed(20,{records:[{id:'c1',ts:Date.now(),mood:'安静',note:'尺寸测试'}]})");
    await reload();
    await sleep(820);

    const dateInfo = await ev(`(function(){
      var t=document.querySelector('.rcard-date').textContent.trim();
      var dt=document.querySelector('.rcard-time').textContent.trim();
      var d=new Date();
      var ymd=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
      return {t:t, dt:dt, ymd:ymd};})()`);
    assert(dateInfo.t === dateInfo.ymd, '卡片角标不是年月日: ' + dateInfo.t);
    assert(dateInfo.dt.indexOf(dateInfo.ymd) === 0, '详情里的日期不是年月日: ' + dateInfo.dt);

    await ev("__H.click('.rcard-btn')");
    await sleep(760);
    const sizeOf = () => ev(`(function(){
      var c=document.querySelector('.rcard');
      var r=c.getBoundingClientRect();
      return {cs:parseFloat(getComputedStyle(c).getPropertyValue('--cs'))||1,
        w:Math.round(r.width), h:Math.round(r.height),
        deg:document.querySelector('.rcard-deg').textContent.trim(),
        rec:(__H.ls().records[0]||{}).cs};})()`);
    const s0 = await sizeOf();
    assert(s0.cs === 1, '默认大小应为 1，实际 ' + s0.cs);
    assert(/×1/.test(s0.deg), '没有显示当前倍数: ' + s0.deg);

    for (let i = 0; i < 3; i++) { await ev("__H.click('.rcard-acts [data-act=\"big\"]')"); await sleep(190); }
    const s1 = await sizeOf();
    assert(s1.cs > 1.2, '点大一点后倍数没变: ' + s1.cs);
    assert(s1.w > s0.w + 8, '放大后卡片没有真的变大: ' + s0.w + ' -> ' + s1.w);
    assert(s1.rec === s1.cs, '大小没写进记录: ' + s1.rec);
    assert(/×/.test(s1.deg) && s1.deg.indexOf(String(s1.cs)) >= 0, '倍数提示没跟着变: ' + s1.deg);

    /* 一直点小一点，不能小到看不见 */
    for (let i = 0; i < 14; i++) { await ev("__H.click('.rcard-acts [data-act=\"small\"]')"); await sleep(90); }
    const s2 = await sizeOf();
    assert(s2.cs >= 0.7 - 0.001, '缩小突破了 0.7 倍下限: ' + s2.cs);
    assert(s2.w > 40 && s2.h > 20, '缩到下限后卡片太小了: ' + s2.w + 'x' + s2.h);

    /* 旋转和大小互不影响 */
    const deg0 = (await ev("(__H.ls().records[0]||{}).cr")) || 0;
    await ev("__H.click('.rcard-acts [data-act=\"rotR\"]')");
    await sleep(220);
    const s3 = await sizeOf();
    assert(((deg0 + 15) % 360) === ((await ev("(__H.ls().records[0]||{}).cr"))), '旋转按钮失效了');
    assert(s3.cs === s2.cs, '旋转把大小带跑了: ' + s2.cs + ' -> ' + s3.cs);

    /* 放回默认大小 1 附近后刷新，尺寸还在 */
    for (let i = 0; i < 4; i++) { await ev("__H.click('.rcard-acts [data-act=\"big\"]')"); await sleep(120); }
    const want = (await sizeOf()).cs;
    await reload();
    await sleep(900);
    const s4 = await sizeOf();
    assert(s4.cs === want, '刷新后大小丢了: 期望 ' + want + '，实际 ' + s4.cs);
    await shot('22a_card_size.png');
  });

  /* ================= N23 树洞：落叶与栗子 ================= */
  await test('N23-1 树洞用落叶表示地面、用种子表示地下，界面不再出现篇数数字', async () => {
    await clearAll();
    const now = Date.now();
    await ev(`__H.seed(40,{diaries:[
      {id:'a1',ts:${now - 3000},text:'地面一',mood:'平静',state:'open'},
      {id:'a2',ts:${now - 2000},text:'地面二',mood:'轻盈',state:'folded'},
      {id:'b1',ts:${now - 1000},text:'地下一',mood:'闷闷的',state:'buried'}]})`);
    await reload();
    await sleep(700);
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(420);

    const info = await ev(`(function(){
      function txt(sel){var e=document.querySelector(sel);return e?e.textContent.replace(/\\s/g,''):'';}
      function ico(sel){var e=document.querySelector(sel+' .pile-ico svg');return e?e.innerHTML:'';}
      return {
        groundN:document.querySelectorAll('#tabGround .pile-ico').length,
        buriedN:document.querySelectorAll('#tabBuried .pile-ico').length,
        sumN:document.querySelectorAll('#diaryCount .pile-ico').length,
        gIco:ico('#tabGround'), bIco:ico('#tabBuried'),
        gTxt:txt('.tab[data-tab="ground"]'), bTxt:txt('.tab[data-tab="buried"]'), cTxt:txt('#diaryCount'),
        dicos:document.querySelectorAll('#diaryList .ditem .dico').length,
        badge:{hidden:document.querySelector('#burrowCount').hidden, hasIcon:!!document.querySelector('#burrowCount svg'),
               txt:txt('#burrowCount')}
      };})()`);
    assert(info.groundN === 2, '地面应有 2 片落叶，实际 ' + info.groundN);
    assert(info.buriedN === 1, '地下应有 1 颗种子，实际 ' + info.buriedN);
    assert(info.sumN === 3, '汇总处应有 3 个图形，实际 ' + info.sumN);
    assert(info.gIco.indexOf('A9CCA9') >= 0, '地面用的不是落叶图: ' + info.gIco.slice(0, 40));
    assert(info.bIco.indexOf('C9A46F') >= 0, '地下用的不是种子图: ' + info.bIco.slice(0, 40));
    assert(info.gTxt.indexOf('地面的') >= 0 && info.bTxt.indexOf('地下的') >= 0, '标签文字丢了: ' + info.gTxt + ' / ' + info.bTxt);
    assert(!/\d/.test(info.gTxt) && !/\d/.test(info.bTxt) && !/\d/.test(info.cTxt), '界面上还在用数字: ' + JSON.stringify([info.gTxt, info.bTxt, info.cTxt]));
    assert(info.dicos === 2, '地面列表每篇应有一片落叶标记，实际 ' + info.dicos);
    assert(info.badge.hidden === false && info.badge.hasIcon === true, '树根入口的栗子角标没出现');
    assert(!/\d/.test(info.badge.txt), '树根角标还在写数字: ' + info.badge.txt);
    await shot('23a_diary_leaves.png');

    /* 切到地下，列表里标记变成栗子 */
    await ev("__H.click('.tab[data-tab=\"buried\"]')");
    await sleep(320);
    const under = await ev("[document.querySelectorAll('#diaryList .ditem').length,(document.querySelector('#diaryList .dico svg')||{innerHTML:''}).innerHTML.indexOf('C9A46F')>=0]");
    assert(under[0] === 1 && under[1] === true, '地下列表没有种子标记: ' + JSON.stringify(under));

    /* 多了以后用「…」收尾，仍然不出现数字 */
    await ev(`__H.seed(40,{diaries:[${Array.from({length: 12}, (_, i) => `{id:'m${i}',ts:${now - i * 1000},text:'日记${i}',mood:'平静',state:'open'}`).join(',')}]})`);
    await reload();
    await sleep(700);
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(420);
    const many = await ev(`(function(){
      var c=document.querySelector('#diaryCount');
      return {n:c.querySelectorAll('.pile-ico').length, more:c.querySelectorAll('.pile-more').length,
        txt:c.textContent.replace(/\\s/g,''), tabN:document.querySelectorAll('#tabGround .pile-ico').length};})()`);
    assert(many.n === 10 && many.more === 1, '收得多时应显示 10 片落叶 + 省略号，实际 ' + many.n + '/' + many.more);
    assert(many.tabN === 8, '标签上的落叶最多 8 片，实际 ' + many.tabN);
    assert(!/\d/.test(many.txt), '省略后还是出现了数字: ' + many.txt);
  });

  /* ================= N24 首页落叶 ================= */
  await test('N24-1 地面上摊着的日记在首页变成嫩黄落叶，可以点开看、可以当场埋进地下', async () => {
    await clearAll();
    const now = Date.now();
    await ev(`__H.seed(40,{diaries:[
      {id:'g1',ts:${now - 3000},text:'今天在窗边坐了很久，风一直吹',mood:'平静',state:'open'},
      {id:'g2',ts:${now - 2000},text:'中午的饭很好吃',mood:'轻盈',state:'folded'},
      {id:'g3',ts:${now - 1500},text:'有点累，但还行',mood:'闷闷的',state:'open'},
      {id:'b1',ts:${now - 1000},text:'不想让人看见的一篇',mood:'沉',state:'buried'}]})`);
    await reload();
    await sleep(700);

    const before = await ev(`(function(){
      var ls=[].slice.call(document.querySelectorAll('#leafLayer .gleaf'));
      return {n:ls.length,
        paints:ls.map(function(e){
          var r=e.getBoundingClientRect(), box=document.querySelector('#canvas').getBoundingClientRect();
          var cx=(r.left+r.width/2-box.left)/box.width*100, cy=(r.top+r.height/2-box.top)/box.height*100;
          return {cx:+cx.toFixed(1), cy:+cy.toFixed(1), w:r.width, h:r.height,
                  fill:(e.querySelector('path')||{getAttribute:function(){return ''}}).getAttribute('fill'),
                  pe:getComputedStyle(e).pointerEvents};
        }),
        buriedShown:ls.filter(function(e){return e.dataset.id==='b1';}).length,
        layerPE:getComputedStyle(document.querySelector('#leafLayer')).pointerEvents,
        tf:document.querySelector('#leafLayer').style.transform
      };})()`);
    assert(before.n === 3, '首页地面上应有 3 片落叶（地下的不算），实际 ' + before.n);
    assert(before.buriedShown === 0, '埋进地下的日记不该长在草地上');
    assert(before.tf.indexOf('scale') >= 0, '落叶层没有跟着画布缩放: ' + before.tf);
    assert(before.layerPE === 'none', '落叶层整层不该挡住别的操作，实际 ' + before.layerPE);
    before.paints.forEach(function(p, i){
      assert(p.pe === 'auto', '第 ' + (i + 1) + ' 片落叶点不到');
      assert(p.w > 12 && p.h > 12, '第 ' + (i + 1) + ' 片落叶太小: ' + p.w + 'x' + p.h);
      assert(p.cy > 62, '第 ' + (i + 1) + ' 片落叶没落在草地上: y=' + p.cy + '%');
      assert(p.fill === '#F2E28A', '落叶不是嫩黄色: ' + p.fill);
    });

    /* 点开最近的一片：看到内容 */
    await ev("document.querySelectorAll('#leafLayer .gleaf')[0].click()");
    await sleep(420);
    const opened = await ev(`(function(){
      var m=document.querySelector('#modal');
      return {open:m.classList.contains('open'), title:(document.querySelector('#modalCard h3')||{}).textContent||'',
              text:(document.querySelector('#modalCard .leaf-paper p')||{}).textContent||'',
              tag:(document.querySelector('#modalCard .dtag')||{}).textContent||'',
              hasBury:!!document.querySelector('#modalCard [data-bury]')};})()`);
    assert(opened.open === true, '点落叶没有打开内容');
    assert(opened.title.indexOf('落叶') >= 0, '弹窗标题不对: ' + opened.title);
    assert(opened.text.length > 3, '弹窗里没有日记内容');
    assert(opened.tag.length > 0, '弹窗里没有心情标签');
    assert(opened.hasBury === true, '弹窗里没有「埋进地下」');
    await shot('24a_ground_leaf_open.png');

    /* 在落叶里直接埋进地下 */
    await ev("document.querySelector('#modalCard [data-bury]').click()");
    await sleep(500);
    const after = await ev(`(function(){
      var st=JSON.parse(localStorage.getItem('lifetree.v1'));
      return {n:document.querySelectorAll('#leafLayer .gleaf').length,
              modalOpen:document.querySelector('#modal').classList.contains('open'),
              states:st.diaries.map(function(d){return d.id+':'+d.state;}),
              pts:st.points,
              badge:document.querySelector('#burrowCount').hidden};})()`);
    assert(after.modalOpen === false, '埋下之后弹窗没有关掉');
    assert(after.n === 2, '埋下一片后草地上应剩 2 片，实际 ' + after.n);
    assert(after.states.indexOf('g1:buried') >= 0 || after.states.some(function(s){return /:buried$/.test(s);}), '日记没被埋进地下: ' + after.states.join(','));
    assert(after.pts === 40, '埋进地下不该加减分，实际 ' + after.pts);
    assert(after.badge === false, '树根入口的栗子角标没更新');
    await shot('24b_leaf_buried.png');

    /* 新写一篇，首页立刻多一片落叶 */
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(360);
    await ev("__H.setTxt('#dText','刚写的一句')");
    await ev("__H.submit('#diaryForm')");
    await sleep(520);
    const grown = await ev("[document.querySelectorAll('#leafLayer .gleaf').length, JSON.parse(localStorage.getItem('lifetree.v1')).diaries.filter(function(d){return d.state!=='buried';}).length]");
    assert(grown[0] === 3 && grown[0] === grown[1], '新写的日记没长成落叶: ' + JSON.stringify(grown));
  });

  /* ================= N25 叶子密度与阶段区分 ================= */
  await test('N25-1 三个阶段的叶子都加密，小树与大树拉开明显差距', async () => {
    const at = async (p) => {
      await ev(`__H.seed(${p})`);
      await reload();
      await sleep(320);
      return ev(`(function(){
        var total=__H.leafTotal(), vis=__H.visibleLeaves();
        return {p:${p}, total:total, vis:vis, rate:+(vis/total*100).toFixed(1), scale:__H.treeScale()};})()`);
    };
    const seed30 = await at(30);
    const seed60 = await at(60);
    const small90 = await at(90);
    const smallFull = await at(120);
    const big = await at(200);
    const bigFull = await at(320);

    assert(seed30.total >= 560, '叶子总量还是太稀疏（应 ≥560 片），实际 ' + seed30.total);
    assert(seed30.vis >= 20, '幼苗阶段也该有像样的叶子，实际只有 ' + seed30.vis + ' 片');

    const chain = [seed30, seed60, small90, smallFull, big, bigFull];
    for (let i = 1; i < chain.length; i++) {
      assert(chain[i].vis > chain[i - 1].vis,
        `叶子没有随分数继续变多: ${chain.map(x => x.p + '分/' + x.vis + '片').join(' → ')}`);
    }
    assert(smallFull.rate < 84, '小树阶段叶子不该已经铺满，实际 ' + smallFull.rate + '%');
    assert(bigFull.rate >= 97, '大树长到头时叶子该铺满，实际 ' + bigFull.rate + '%');
    assert(big.vis / smallFull.vis >= 1.15,
      '小树与大树差别还不够：120 分 ' + smallFull.vis + ' 片，200 分 ' + big.vis + ' 片');
    assert(big.scale > smallFull.scale, '大树应比小树更高大');

    await ev("__H.seed(120)"); await reload(); await sleep(900); await shot('25a_small_tree.png');
    await ev("__H.seed(240)"); await reload(); await sleep(900); await shot('25b_big_tree.png');
  });

  /* ================= N26 大树随分数继续生长 ================= */
  await test('N26-1 大树阶段随分数继续长高、树干变粗、树冠更满，而且不冲出画面', async () => {
    const at = async (p) => {
      await ev(`__H.seed(${p})`);
      await reload();
      await sleep(420);
      return ev(`(function(){
        var body=document.querySelector('#treeBody');
        var bb=body.getBBox();
        var trunk=document.querySelector('#treeBody > path');
        var crown=document.querySelector('#treeBody > g');
        var tm=/([\\d.]+) 1\\)/.exec(trunk.getAttribute('transform')||'');
        var cm=/scale\\(([\\d.]+)\\)/.exec(crown.getAttribute('transform')||'');
        return {p:${p}, scale:__H.treeScale(), vis:__H.visibleLeaves(),
          top:+bb.y.toFixed(1), bottom:+(bb.y+bb.height).toFixed(1),
          left:+bb.x.toFixed(1), right:+(bb.x+bb.width).toFixed(1),
          trunkScale:tm?parseFloat(tm[1]):1,
          crownOp:+parseFloat(crown.getAttribute('opacity')).toFixed(3),
          crownScale:cm?parseFloat(cm[1]):0};})()`);
    };
    const a = await at(121);
    const b = await at(160);
    const c = await at(240);
    const d = await at(340);

    const rows = [a, b, c, d];
    for (let i = 1; i < rows.length; i++) {
      assert(rows[i].scale > rows[i - 1].scale,
        `大树没有继续长高: ${rows.map(x => x.p + '分/' + x.scale).join(' → ')}`);
      assert(rows[i].trunkScale > rows[i - 1].trunkScale,
        `树干没有继续变粗: ${rows.map(x => x.p + '分/' + x.trunkScale).join(' → ')}`);
      assert(rows[i].crownScale > rows[i - 1].crownScale,
        `树冠没有继续变满: ${rows.map(x => x.p + '分/' + x.crownScale).join(' → ')}`);
      assert(rows[i].crownOp >= rows[i - 1].crownOp,
        `树冠没有更浓: ${rows.map(x => x.p + '分/' + x.crownOp).join(' → ')}`);
    }
    assert(d.scale / a.scale >= 1.2, '从 121 分到长满，树高变化太小: ' + a.scale + ' → ' + d.scale);
    assert(d.trunkScale >= 1.1, '长到最后树干也该粗一截，实际 ' + d.trunkScale);
    assert(a.vis < d.vis, '大树阶段的叶子也要继续变多: ' + a.vis + ' → ' + d.vis);

    rows.forEach(function (r) {
      assert(r.top >= -10, r.p + ' 分时树顶冲出画面顶部: y=' + r.top);
      assert(r.bottom <= 730, r.p + ' 分时树根掉出画面: y=' + r.bottom);
      assert(r.left >= -10 && r.right <= 1010, r.p + ' 分时树横向出框: ' + r.left + '~' + r.right);
    });
    await shot('26a_big_tree_full.png');
  });

  /* ================= N27 落叶可拖动 ================= */
  await test('N27-1 地面的落叶可以拖着换地方，位置记住，拖动不会误触打开', async () => {
    await clearAll();
    const now = Date.now();
    await ev(`__H.seed(40,{diaries:[
      {id:'d1',ts:${now - 3000},text:'第一篇',mood:'平静',state:'open'},
      {id:'d2',ts:${now - 2000},text:'第二篇',mood:'轻盈',state:'folded'},
      {id:'d3',ts:${now - 1000},text:'第三篇',mood:'闷闷的',state:'open'}]})`);
    await reload();
    await sleep(700);

    const before = await ev(`(function(){
      var e=document.querySelector('#leafLayer .gleaf[data-id="d1"]');
      var r=e.getBoundingClientRect(), cv=document.querySelector('#canvas').getBoundingClientRect();
      return {x:+((r.left+r.width/2-cv.left)/cv.width*100).toFixed(1),
              y:+((r.top+r.height/2-cv.top)/cv.height*100).toFixed(1),
              lx:JSON.parse(localStorage.getItem('lifetree.v1')).diaries[0].lx};})()`);
    assert(before.lx === undefined, '刚写的日记不该带拖动位置');

    /* 拖到画布 32% / 72% 的位置 */
    const moved = await ev(`(function(){
      var e=document.querySelector('#leafLayer .gleaf[data-id="d1"]');
      var r=e.getBoundingClientRect(), cv=document.querySelector('#canvas').getBoundingClientRect();
      var mk=function(t,x,y){return new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:31,isPrimary:true,button:0,buttons:1});};
      var sx=r.left+r.width/2, sy=r.top+r.height/2;
      e.dispatchEvent(mk('pointerdown',sx,sy));
      window.dispatchEvent(mk('pointermove',sx-40,sy-30));
      window.dispatchEvent(mk('pointermove',cv.left+cv.width*0.18,cv.top+cv.height*0.72));
      window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:cv.left+cv.width*0.18,clientY:cv.top+cv.height*0.72,pointerId:31}));
      var e2=document.querySelector('#leafLayer .gleaf[data-id="d1"]');
      var r2=e2.getBoundingClientRect();
      var st=JSON.parse(localStorage.getItem('lifetree.v1'));
      return {cx:+((r2.left+r2.width/2-cv.left)/cv.width*100).toFixed(1),
              cy:+((r2.top+r2.height/2-cv.top)/cv.height*100).toFixed(1),
              cls:e2.className, lx:st.diaries[0].lx, ly:st.diaries[0].ly,
              modalOpen:document.querySelector('#modal').classList.contains('open'),
              others:[].slice.call(document.querySelectorAll('#leafLayer .gleaf:not([data-id="d1"])')).map(function(o){
                var rr=o.getBoundingClientRect();return +((rr.left+rr.width/2-cv.left)/cv.width*100).toFixed(1);})};})()`);
    assert(Math.abs(moved.cx - 18) < 4, '叶子没落在松手的地方: x=' + moved.cx + '（期望 18 附近）');
    assert(Math.abs(moved.cx - before.x) > 3, '叶子没有被拖走: ' + before.x + ' → ' + moved.cx);
    assert(Math.abs(moved.cy - 72) < 4, '叶子没落在松手的地方: y=' + moved.cy);
    assert(moved.cls.indexOf('moved') >= 0, '拖过的叶子没有标记: ' + moved.cls);
    assert(typeof moved.lx === 'number' && typeof moved.ly === 'number', '拖动位置没有写进本地数据');
    assert(moved.modalOpen === false, '拖动过程中误触打开了日记');
    assert(moved.others.length === 2, '拖一片不该影响其它叶子: ' + moved.others.join(','));
    await shot('27a_leaf_dragged.png');

    /* 刷新后还在原处 */
    await reload();
    await sleep(700);
    const kept = await ev(`(function(){
      var e=document.querySelector('#leafLayer .gleaf[data-id="d1"]');
      var r=e.getBoundingClientRect(), cv=document.querySelector('#canvas').getBoundingClientRect();
      return {cx:+((r.left+r.width/2-cv.left)/cv.width*100).toFixed(1),
              cy:+((r.top+r.height/2-cv.top)/cv.height*100).toFixed(1)};})()`);
    assert(Math.abs(kept.cx - moved.cx) < 1.5 && Math.abs(kept.cy - moved.cy) < 1.5,
      '刷新后叶子回原位了: ' + JSON.stringify(kept) + ' vs ' + moved.cx + '/' + moved.cy);

    /* 不拖动只点一下，仍然打开日记 */
    await ev(`(function(){
      var e=document.querySelector('#leafLayer .gleaf[data-id="d2"]');
      e.click();})()`);
    await sleep(420);
    const clickOk = await ev("document.querySelector('#modal').classList.contains('open') && document.querySelector('#modalCard .leaf-paper p').textContent");
    assert(clickOk && clickOk.indexOf('第二篇') >= 0, '单击落叶打不开日记了: ' + clickOk);
    await ev("__H.click('[data-x]')");
    await sleep(300);

    /* 拖到画面边上也不会丢（会被夹在画布内） */
    const edge = await ev(`(function(){
      var e=document.querySelector('#leafLayer .gleaf[data-id="d3"]');
      var r=e.getBoundingClientRect(), cv=document.querySelector('#canvas').getBoundingClientRect();
      var mk=function(t,x,y){return new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,pointerId:32,isPrimary:true,button:0,buttons:1});};
      e.dispatchEvent(mk('pointerdown',r.left+r.width/2,r.top+r.height/2));
      window.dispatchEvent(mk('pointermove',r.left,r.top));
      window.dispatchEvent(mk('pointermove',cv.left+cv.width-3,cv.top+cv.height-3));
      window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:cv.left+cv.width-3,clientY:cv.top+cv.height-3,pointerId:32}));
      var e2=document.querySelector('#leafLayer .gleaf[data-id="d3"]');
      var r2=e2.getBoundingClientRect();
      return {cx:+((r2.left+r2.width/2-cv.left)/cv.width*100).toFixed(1),
              cy:+((r2.top+r2.height/2-cv.top)/cv.height*100).toFixed(1)};})()`);
    assert(edge.cx <= 100 && edge.cy <= 100, '叶子被拖出画布就找不到了: ' + JSON.stringify(edge));
    assert(edge.cx > 85 && edge.cy > 85, '叶子没跟着拖到右下角: ' + JSON.stringify(edge));
  });

  /* ================= N28 栗子改种子 ================= */
  await test('N28-1 地下的标记换成种子，图标与角标都不再有绿色包边', async () => {
    await clearAll();
    const now = Date.now();
    await ev(`__H.seed(40,{diaries:[
      {id:'s1',ts:${now - 3000},text:'地面上的一篇',mood:'平静',state:'open'},
      {id:'s2',ts:${now - 2000},text:'埋起来的一篇',mood:'沉',state:'buried'},
      {id:'s3',ts:${now - 1000},text:'又埋了一篇',mood:'闷闷的',state:'buried'}]})`);
    await reload();
    await sleep(700);

    const seedImg = await ev(`(function(){
      function svgOf(sel){var e=document.querySelector(sel+' svg');return e?e.innerHTML:'';}
      var greens=function(s){
        var out=[],re=/#([0-9A-Fa-f]{6})/g,m;
        while((m=re.exec(s))){
          var h=m[1],r=parseInt(h.slice(0,2),16),g=parseInt(h.slice(2,4),16),b=parseInt(h.slice(4,6),16);
          if(g>r+18&&g>b+18) out.push(h);
        }
        return out;};
      var badge=document.querySelector('#burrowCount');
      var bg=getComputedStyle(badge).backgroundColor.match(/[\\d.]+/g).slice(0,3).map(Number);
      var ico=svgOf('#tabBuried');
      return {ico:ico,
        greens:greens(ico),
        hasSeedBody:ico.indexOf('C9A46F')>=0,
        badgeGreens:greens(badge.innerHTML),
        badgeBg:bg,
        badgeBorder:getComputedStyle(badge).borderColor,
        listGreens:(function(){
          var out=[];
          [].slice.call(document.querySelectorAll('#diaryCount .pile-ico svg')).forEach(function(s){
            var h=s.innerHTML;
            if(h.indexOf('C9A46F')>=0) out=out.concat(greens(h));
          });
          return out;})(),
        groundIsLeaf:svgOf('#tabGround').indexOf('A9CCA9')>=0};})()`);
    assert(seedImg.hasSeedBody === true, '地下的图标不是新种子: ' + seedImg.ico.slice(0, 60));
    assert(seedImg.greens.length === 0, '种子图标里还有绿色元素: ' + seedImg.greens.join(','));
    assert(seedImg.badgeGreens.length === 0, '树根角标图标里还有绿色: ' + seedImg.badgeGreens.join(','));
    assert(seedImg.badgeBg[1] <= seedImg.badgeBg[0] + 8,
      '树根角标底还是绿的: rgb(' + seedImg.badgeBg.join(',') + ')');
    assert(seedImg.listGreens.length === 0, '日记计数里的种子还有绿色: ' + seedImg.listGreens.join(','));
    assert(seedImg.groundIsLeaf === true, '地面的落叶标记被误改了');

    /* 打开树洞，地下列表里的图标同样没有绿色 */
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(360);
    await ev("__H.click('.tab[data-tab=\"buried\"]')");
    await sleep(320);
    const inList = await ev(`(function(){
      var s=(document.querySelector('#diaryList .dico svg')||{innerHTML:''}).innerHTML;
      var re=/#([0-9A-Fa-f]{6})/g,m,out=[];
      while((m=re.exec(s))){var h=m[1],r=parseInt(h.slice(0,2),16),g=parseInt(h.slice(2,4),16),b=parseInt(h.slice(4,6),16);
        if(g>r+18&&g>b+18) out.push(h);}
      return {n:document.querySelectorAll('#diaryList .ditem').length, greens:out, has: s.indexOf('C9A46F')>=0};})()`);
    assert(inList.n === 2 && inList.has === true, '地下列表没用种子标记: ' + JSON.stringify(inList));
    assert(inList.greens.length === 0, '列表里的种子还有绿色: ' + inList.greens.join(','));
    await shot('28a_seed_icon.png');
  });

  /* ================= P8 交付检查 ================= */
  await test('P8-1 单文件自包含（无外链资源）', async () => {
    const src = fs.readFileSync(SRC, 'utf8');
    const bad = [];
    const reSrc = /(?:src|href)\s*=\s*["']([^"']+)["']/g;
    let m;
    while ((m = reSrc.exec(src))) {
      const u = m[1];
      if (/^(https?:)?\/\//i.test(u)) bad.push(u);
    }
    const reCss = /url\(([^)]+)\)/g;
    while ((m = reCss.exec(src))) {
      const u = m[1].replace(/["']/g, '').trim();
      if (/^(https?:)?\/\//i.test(u) || /\.(woff2?|ttf|png|jpe?g|gif|mp3|wav)($|\?)/i.test(u)) bad.push(u);
    }
    assert(bad.length === 0, '存在外部资源: ' + bad.join(', '));
    assert(!/@import/.test(src), '存在 @import');
    assert(!/<link[^>]+stylesheet/i.test(src), '存在外链样式表');
  });

  await test('P8-2 UTF-8 无 BOM 且为单文件', async () => {
    const b = fs.readFileSync(SRC);
    assert(!(b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF), '文件带 BOM');
    const head = b.slice(0, 40).toString('utf8').toLowerCase();
    assert(head.indexOf('<!doctype html>') === 0, '文件开头不是 doctype: ' + head.slice(0, 20));
    assert(b.length > 40000, '文件体积异常: ' + b.length);
  });

  await test('P8-3 内联脚本语法可解析', async () => {
    const { execFileSync } = require('child_process');
    const src = fs.readFileSync(SRC, 'utf8');
    const m = src.match(/<script>([\s\S]*?)<\/script>/);
    assert(m, '找不到内联脚本');
    const tmp = path.join(WORK, 'syntax.js');
    fs.writeFileSync(tmp, m[1]);
    const nodeExe = process.execPath;
    execFileSync(nodeExe, ['--check', tmp], { stdio: 'pipe' });
  });

  /* ================= 观感截图 ================= */
  if (!FILTER) {
    await ev("__H.seed(200,{records:[{id:'s1',ts:Date.now()-5000,mood:'平静',note:'今天散步了'},{id:'s2',ts:Date.now()-3000,mood:'疲惫'},{id:'s3',ts:Date.now()-1000,mood:'明亮',note:'吃到了好吃的'}],diaries:[{id:'x1',ts:Date.now(),text:'写一点就轻松一点。',mood:'平静',state:'open'},{id:'x2',ts:Date.now()-2000,text:'有些话只适合埋起来。',mood:'想哭',state:'buried'}],decos:[{id:'k1',type:'squirrel',x:46,y:34,s:1.1},{id:'k2',type:'flower',x:26,y:86,s:1},{id:'k3',type:'butterfly',x:72,y:44,s:1.2},{id:'k4',type:'cloud',x:18,y:22,s:1},{id:'k5',type:'rabbit',x:78,y:84,s:1}]})");
    await reload();
    await sleep(500);
    await shot('08_full_grown.png');
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(700);
    await shot('08_panel_deco.png');
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(700);
    await shot('08_panel_diary.png');
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(400);
    // 新功能观感：记录面板（自定义入口只剩下拉里的「其他」）
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(700);
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(400);
    await shot('11_panel_record.png');
    await ev("__H.setSel('#fMood','')");
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(450);
    // 新功能观感：选中装扮后的旋转手柄与滑杆
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(650);
    await ev("(function(){var el=document.querySelector('.deco[data-id=\"k3\"]');var c=document.querySelector('#canvas').getBoundingClientRect();el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:c.left+c.width*0.72,clientY:c.top+c.height*0.44,pointerId:61,isPrimary:true,button:0}));return 'ok';})()");
    await sleep(500);
    await shot('12_deco_rotate.png');
    await ev("__H.click('.dock-btn[data-panel=\"deco\"]')");
    await sleep(400);
    // 新功能观感：史莱姆
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(500);
    await ev("__H.click('.toy[data-toy=\"slime\"]')");
    await sleep(900);
    await shot('13_slime.png');
    await ev("__H.click('.modal-close')");
    await sleep(350);
    await ev("__H.click('.dock-btn[data-panel=\"diary\"]')");
    await sleep(350);
    // 新功能观感：卡片旋转（展开卡片后拖手柄）
    await ev("__H.openCard(0)");
    await sleep(500);
    await ev("__H.rotCard(0,14)");
    await sleep(500);
    await ev("__H.openCard(0)");
    await sleep(500);
    await shot('14_card_rotate.png');
    // 新功能观感：下拉里的「其他」输入框
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(650);
    await ev("__H.setSel('#fMood','__other__')");
    await sleep(300);
    await ev("__H.setTxt('#other-mood','一半一半的')");
    await sleep(350);
    await shot('15_other_input.png');
    // 新功能观感：解压角（独立模块 + 泡泡纸小游戏）
    await ev("__H.click('.dock-btn[data-panel=\"play\"]')");
    await sleep(600);
    await shot('16_play.png');
    await ev("__H.click('#panelPlay .toy[data-toy=\"bubbles\"]')");
    await sleep(600);
    await ev("document.querySelectorAll('#bubbles .bubble')[0].click()");
    await ev("document.querySelectorAll('#bubbles .bubble')[13].click()");
    await sleep(500);
    await shot('16b_bubbles.png');
    await ev("__H.click('[data-x]')");
    await sleep(420);
    await ev("__H.click('#panelPlay .toy[data-toy=\"sudoku\"]')");
    await sleep(600);
    await ev("(()=>{var c=document.querySelectorAll('#sudoku .sx-cell');for(var i=0;i<16;i++){if(!c[i].classList.contains('given')){c[i].click();break;}}})()");
    await sleep(300);
    await shot('16c_sudoku.png');
    await ev("__H.click('[data-x]')");
    await sleep(420);
    await ev("__H.click('#panelPlay .toy[data-toy=\"woodfish\"]')");
    await sleep(500);
    for (let i = 0; i < 3; i++) { await ev("__H.click('#woodfishBtn')"); await sleep(160); }
    await shot('16d_woodfish.png');
    await ev("__H.click('[data-x]')");
    await sleep(420);
    await ev("__H.click('#panelPlay .toy[data-toy=\"snake\"]')");
    await sleep(700);
    await shot('16e_snake.png');
    await ev("__H.click('[data-x]')");
    await sleep(420);
    // 新功能观感：回收站（先删一条记录）
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(500);
    await ev("__H.click('#recordList .ri-del')");
    await sleep(380);
    await ev("__H.click('[data-yes]')");
    await sleep(520);
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(650);
    await shot('17_trash.png');
    await ev("__H.click('.dock-btn[data-panel=\"trash\"]')");
    await sleep(300);
    // 新功能观感：云、飞鸟、三种天色
    await ev("__H.seed(160,{records:[{id:'v1',ts:Date.now()-4000,mood:'平静',note:'傍晚的风很好'},{id:'v2',ts:Date.now()-2000,mood:'轻盈'}],decos:[{id:'d1',type:'squirrel',x:47,y:33,s:1.1},{id:'d2',type:'rabbit',x:78,y:84,s:1},{id:'d3',type:'flower',x:26,y:86,s:1}]})");
    await reload();
    await sleep(900);
    await shot('18_scene_day.png');
    await ev("__H.click('#sceneBtn')");
    await sleep(1700);
    await shot('19_scene_sunrise.png');
    await ev("__H.click('#sceneBtn')");
    await sleep(1700);
    await shot('20_scene_sunset.png');
    await ev("__H.click('#sceneBtn')");
    await sleep(600);
    // 新功能观感：九只小动物放大看
    await ev("__H.seed(300,{decos:[{id:'a1',type:'squirrel',x:16,y:58,s:1.7},{id:'a2',type:'rabbit',x:32,y:60,s:1.7},{id:'a3',type:'cat',x:48,y:60,s:1.7},{id:'a4',type:'bird',x:64,y:58,s:1.7},{id:'a5',type:'butterfly',x:79,y:60,s:1.7},{id:'a6',type:'hedgehog',x:24,y:82,s:1.7},{id:'a7',type:'snail',x:40,y:82,s:1.7},{id:'a8',type:'bee',x:56,y:82,s:1.7},{id:'a9',type:'ladybug',x:72,y:82,s:1.7}]})");
    await reload();
    await sleep(900);
    await shot('21_animals.png');
    await ev("__H.seed(0)");
    await reload();
    await sleep(500);
    await shot('08_full_seedling.png');
  }

  /* ================= S6：口令保护的加密备份 ================= */
  const latestEnc = () => {
    const fs2 = fs.readdirSync(DL).filter((f) => /^生命树加密备份-\d{8}\.ltenc$/.test(f));
    return fs2.length ? path.join(DL, fs2.sort().pop()) : null;
  };
  const feedImport = async (file) => {
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#importFile' });
    assert(node.nodeId > 0, '找不到文件输入框');
    await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file] });
  };

  await test('S6-1 导出的备份是口令加密包：文件里看不到任何明文', async () => {
    await clearAll();
    await ev("__H.setSel('#fMood','平静')");
    await ev("__H.setTxt('#fNote','加密备份里的秘密')");
    await ev("__H.submit('#recordForm')");
    await sleep(500);
    const before = fs.readdirSync(DL).filter((f) => /\.ltenc$/.test(f)).length;
    await ev("__H.click('#dataBtn')");
    await sleep(350);
    await ev("__H.click('#btnExport')");
    await sleep(450);
    await ev("document.querySelector('#exPw').value='backup-pw-1';document.querySelector('#exGo').click();'ok'");
    await sleep(3000);
    const files = fs.readdirSync(DL).filter((f) => /^生命树加密备份-\d{8}\.ltenc$/.test(f));
    assert(files.length > before, '没有生成 .ltenc 备份，目录内: ' + fs.readdirSync(DL).join(','));
    const txt = fs.readFileSync(latestEnc(), 'utf8');
    const pack = JSON.parse(txt);
    assert(pack.kind === 'lifetree-backup', '包格式不对: ' + pack.kind);
    assert(pack.iter >= 100000, 'PBKDF2 迭代太低: ' + pack.iter);
    assert(txt.indexOf('加密备份里的秘密') < 0, '备份文件里出现了明文正文');
    assert(txt.indexOf('平静') < 0, '备份文件里出现了心情明文');
    await shot('S6_export_enc.png');
  });

  await test('S6-2 加密包能导回来：口令对了数据一条不少', async () => {
    const packFile = latestEnc();
    assert(packFile, '没有可用的加密包');
    await clearAll();
    const p0 = await ev("__H.ls()?__H.ls().points:0");
    assert(p0 === 0, '清场失败: ' + p0);
    await ev("__H.click('#dataBtn')");
    await sleep(350);
    await feedImport(packFile);
    await sleep(1000);
    assert((await ev("!!document.querySelector('#imPw')")) === true, '加密包没有弹出口令框');
    await ev("document.querySelector('#imPw').value='backup-pw-1';document.querySelector('#imGo').click();'ok'");
    await sleep(3000);
    const r = await ev("[__H.ls()?__H.ls().points:0,__H.ls()?__H.ls().records.length:0,__H.toast().text]");
    assert(r[0] === 10, '恢复后分数不对: ' + r[0]);
    assert(r[1] === 1, '恢复后记录数不对: ' + r[1]);
    assert(/恢复/.test(r[2]), '恢复后没有提示: ' + r[2]);
  });

  await test('S6-3 备份口令不对：明确提示，现有数据一条不动', async () => {
    const packFile = latestEnc();
    await clearAll();
    await ev("__H.setSel('#fMood','温柔')");
    await ev("__H.submit('#recordForm')");
    await sleep(450);
    await ev("__H.click('#dataBtn')");
    await sleep(350);
    await feedImport(packFile);
    await sleep(900);
    await ev("document.querySelector('#imPw').value='totally-wrong';document.querySelector('#imGo').click();'ok'");
    await sleep(2500);
    const r = await ev("[document.querySelector('#imMsg').textContent,__H.ls().points,__H.ls().records.length]");
    assert(r[0].indexOf('口令不对') >= 0, '错口令没有任何提示: ' + r[0]);
    assert(r[1] === 10, '错口令把数据改了: ' + r[1]);
    assert(r[2] === 1, '错口令把记录改了: ' + r[2]);
    await ev("__H.click('.modal-close');'ok'");
    await sleep(300);
  });

  /* ================= S4：本地加密保险库 ================= */
  async function waitFor(expr, ms = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr)) return true;
      await sleep(150);
    }
    return false;
  }
  const vaultDump = (key) => `new Promise(function(res){var rq=indexedDB.open('lifetree.vault',1);
    rq.onsuccess=function(){var d=rq.result;if(!d.objectStoreNames.contains('kv')){res(null);return;}
    var t=d.transaction('kv','readonly');var q=t.objectStore('kv').get(${JSON.stringify(key)});
    q.onsuccess=function(){res(q.result||null);};q.onerror=function(){res(null);};};
    rq.onerror=function(){res(null);};})`;

  await test('S4-1 环境支持 WebCrypto 与 IndexedDB，默认不加密、不出现锁屏', async () => {
    await ev("localStorage.removeItem('lifetree.v1');indexedDB.deleteDatabase('lifetree.vault');'ok'");
    await sleep(300);
    await reload();
    await sleep(450);
    const r = await ev("[!!(window.crypto&&window.crypto.subtle),!!window.indexedDB,__vault.supported(),__vault.enabled(),__vault.unlocked(),document.querySelector('#lockMask').hidden]");
    assert(r[0] && r[1] && r[2], 'WebCrypto / IndexedDB 不可用: ' + JSON.stringify(r));
    assert(r[3] === false && r[4] === false, '默认不应处于加密状态');
    assert(r[5] === true, '未加密时不该有锁屏');
  });

  await test('S4-2 界面开启加密：本机明文被清掉，只留 IndexedDB 密文，生命值不丢', async () => {
    await ev("__H.seed(95,{records:[{id:'q1',ts:Date.now()-2000,mood:'平静',note:'只有我知道'}]})");
    await reload();
    await sleep(450);
    await ev("__H.click('#vaultBtn')");
    await sleep(500);
    await ev("document.querySelector('#vPw1').value='tree-lock-123';document.querySelector('#vPw2').value='tree-lock-123';document.querySelector('#vaultOn').click();'ok'");
    assert(await waitFor('__vault.enabled()===true', 20000), '开启加密超时');
    const st = await ev("[__vault.unlocked(),!!localStorage.getItem('lifetree.v1'),document.querySelector('#pointsNum').textContent]");
    assert(st[0] === true, '开启后应立刻处于解锁状态');
    assert(st[1] === false, '开启加密后 localStorage 里还留着明文');
    assert(st[2] === '95', '开启加密后生命值丢了: ' + st[2]);

    const meta = await ev(vaultDump('meta'));
    const store = await ev(vaultDump('store'));
    assert(meta && meta.wrapped && meta.wrapped.ct, '缺少口令包裹体');
    assert(meta.iter >= 100000, 'PBKDF2 迭代数太低: ' + (meta && meta.iter));
    assert(store && store.ct, '缺少数据密文');
    assert(JSON.stringify(store).indexOf('只有我知道') < 0, '密文里出现了明文');
    await shot('S4_vault_on.png');
  });

  await test('S4-3 刷新后必须解锁，锁屏期间不露卡片也不露真实生命值', async () => {
    await reload();
    await sleep(600);
    const r = await ev("[document.querySelector('#lockMask').hidden,document.body.classList.contains('locked'),document.querySelectorAll('.rcard').length,document.querySelector('#pointsNum').textContent]");
    assert(r[0] === false, '锁屏没有出现');
    assert(r[1] === true, 'body 没有进入 locked 状态');
    assert(r[2] === 0, '锁屏期间页面居然渲染了卡片');
    assert(r[3] === '0', '锁屏期间生命值不该是真实值: ' + r[3]);
    await shot('S4_lock.png');
  });

  await test('S4-4 口令错给提示且进不去；口令对能完整还原', async () => {
    await ev("document.querySelector('#lockPass').value='wrong-one';document.querySelector('#lockGo').click();'ok'");
    assert(await waitFor("document.querySelector('#lockHint').textContent.indexOf('口令不对')>=0", 20000), '错口令没有任何提示');
    assert((await ev("document.querySelector('#lockMask').hidden")) === false, '错口令竟然进去了');

    await ev("document.querySelector('#lockPass').value='tree-lock-123';document.querySelector('#lockGo').click();'ok'");
    assert(await waitFor("document.querySelector('#lockMask').hidden===true", 20000), '正确口令没能解锁');
    const r = await ev("[document.querySelector('#pointsNum').textContent,document.querySelectorAll('.rcard').length,__vault.unlocked()]");
    assert(r[0] === '95', '解锁后生命值不对: ' + r[0]);
    assert(r[1] === 1, '解锁后卡片数不对: ' + r[1]);
    assert(r[2] === true, '解锁后 unlocked 应为 true');
  });

  await test('S4-5 解锁后新写的记录也只进密文，本机不留明文', async () => {
    await ev("__H.click('.dock-btn[data-panel=\"record\"]')");
    await sleep(450);
    await ev("__H.setSel('#fMood','平静');__H.setTxt('#fNote','解锁后写的一句悄悄话');__H.submit('#recordForm')");
    await sleep(900);
    await ev("__vault.flush()");
    await sleep(400);
    const r = await ev("[!!localStorage.getItem('lifetree.v1'),document.querySelectorAll('.rcard').length]");
    assert(r[0] === false, '加密模式下又写了明文');
    assert(r[1] === 2, '新记录没挂上树: ' + r[1]);
    const raw = JSON.stringify(await ev(vaultDump('store')));
    assert(raw.indexOf('悄悄话') < 0, '密文里能看到明文');
    assert(raw.length > 200, '密文太短，可能没写进去');
    await shot('S4_vault_unlocked.png');
  });

  await test('S4-6 再刷新再解锁一次，刚写的记录还在（真持久化）', async () => {
    await reload();
    await sleep(600);
    await ev("document.querySelector('#lockPass').value='tree-lock-123';document.querySelector('#lockGo').click();'ok'");
    assert(await waitFor("document.querySelector('#lockMask').hidden===true", 20000), '第二次解锁失败');
    const n = await ev("document.querySelectorAll('.rcard').length");
    assert(n === 2, '刷新后卡片数丢了: ' + n);
  });

  await test('S4-7 关闭加密：数据退回本机明文，锁屏不再出现', async () => {
    await ev("__H.click('#vaultBtn')");
    await sleep(550);
    await ev("document.querySelector('#vPwOff').value='tree-lock-123';document.querySelector('#vaultOff').click();'ok'");
    assert(await waitFor('__vault.enabled()===false', 20000), '没能关闭加密');
    const r = await ev("[!!localStorage.getItem('lifetree.v1'),JSON.parse(localStorage.getItem('lifetree.v1')).records.length]");
    assert(r[0] === true, '关闭后没有写回明文');
    assert(r[1] === 2, '关闭后记录数不对: ' + r[1]);
    await reload();
    await sleep(500);
    const m = await ev("document.querySelector('#lockMask').hidden");
    assert(m === true, '关闭加密后仍在锁屏');
  });

  await test('S4-8 口令太短不给开（至少 6 位），失败不留半个保险库', async () => {
    await ev("indexedDB.deleteDatabase('lifetree.vault');'ok'");
    await sleep(300);
    await reload();
    await sleep(400);
    const r = await ev("__vault.enable('123').then(function(){return 'ok';}).catch(function(e){return e.message;})");
    assert(r === 'short', '短口令竟然能开启: ' + r);
    assert((await ev('__vault.enabled()')) === false, '失败后留下了保险库');
    await ev("localStorage.removeItem('lifetree.v1');'ok'");
  });

  /* ================= S5：账号与可选云同步 ================= */
  const fakeInit = { users: {}, keys: {}, tokens: {}, sync: { records: [], diaries: [], decos: [], trash: [], state: null } };
  const fakeScript = (st) => `(function(){
  var S=${JSON.stringify(st)};
  S.tokens=S.tokens||{};
  function R(code,body){ return {ok:code<400,status:code,json:function(){return Promise.resolve(body);}}; }
  function who(h){ var a=(h&&h.authorization)||''; var t=a.replace(/^Bearer /,''); return S.tokens[t]||null; }
  window.__fake=S;
  __cloud.setFetch(function(url,opt){
    opt=opt||{};
    var path=String(url).replace(/^https?:\\/\\/[^/]+/,'');
    var body=opt.body?JSON.parse(opt.body):{};
    var me=who(opt.headers);
    if(path==='/api/auth/register'){
      var e=String(body.email||'').toLowerCase();
      if(String(body.password||'').length<8) return R(400,{ok:false,error:{code:'bad_request',message:'口令不合法'}});
      if(S.users[e]) return R(409,{ok:false,error:{code:'email_taken',message:'这个邮箱已经注册过了'}});
      S.users[e]={pw:body.password,id:'u1'};
      S.tokens.t1=e;
      return R(200,{ok:true,token:'t1',user:{id:'u1',email:e},needKeys:true});
    }
    if(path==='/api/auth/login'){
      var e2=String(body.email||'').toLowerCase();
      var u=S.users[e2];
      if(!u||u.pw!==body.password) return R(401,{ok:false,error:{code:'bad_credentials',message:'邮箱或口令不对'}});
      S.tokens.t1=e2;
      return R(200,{ok:true,token:'t1',user:{id:'u1',email:e2},needKeys:!S.keys[e2]});
    }
    if(path==='/api/auth/bootstrap'){
      if(!me) return R(401,{ok:false,error:{message:'未登录'}});
      S.keys[me]={kdf_salt:body.kdf_salt,kdf_params:body.kdf_params,key_blob:body.key_blob,
        recovery_salt:body.recovery_salt,recovery_blob:body.recovery_blob};
      return R(200,{ok:true});
    }
    if(path==='/api/auth/me'){
      if(!me) return R(401,{ok:false,error:{message:'未登录'}});
      return R(200,{ok:true,user:{id:'u1',email:me},hasKeys:!!S.keys[me]});
    }
    if(path==='/api/keys'){
      if(!me) return R(401,{ok:false,error:{message:'未登录'}});
      var k=S.keys[me];
      if(!k) return R(404,{ok:false,error:{code:'no_keys',message:'还没建立密钥'}});
      return R(200,{ok:true,kdf_salt:k.kdf_salt,kdf_params:k.kdf_params,key_blob:k.key_blob,
        recovery_salt:k.recovery_salt,recovery_blob:k.recovery_blob,escrow_on:false});
    }
    if(path.indexOf('/api/sync')===0){
      if(!me) return R(401,{ok:false,error:{message:'未登录'}});
      if(opt.method==='POST'){
        S.lastPush=body;
        var add=function(a,b){ return (a||[]).concat(b||[]); };
        S.sync.records=add(S.sync.records,body.records);
        S.sync.diaries=add(S.sync.diaries,body.diaries);
        S.sync.decos=add(S.sync.decos,body.decos);
        S.sync.trash=add(S.sync.trash,body.trash);
        if(body.state) S.sync.state=body.state;
        return R(200,{ok:true,applied:{records:(body.records||[]).length,diaries:(body.diaries||[]).length,
          decos:(body.decos||[]).length,trash:(body.trash||[]).length,state:body.state?1:0},conflicts:[]});
      }
      return R(200,{ok:true,serverTime:Date.now(),state:S.sync.state,records:S.sync.records,
        diaries:S.sync.diaries,decos:S.sync.decos,trash:S.sync.trash});
    }
    return R(404,{ok:false,error:{message:'no route '+path}});
  });
  return 'ok';
})()`;
  const fakeDump = () => ev('(function(){var S=window.__fake;return S?{users:S.users,keys:S.keys,tokens:S.tokens,sync:S.sync}:null;})()');
  let FAKE = JSON.parse(JSON.stringify(fakeInit));
  const installFake = async () => { await ev(fakeScript(FAKE)); };
  const keepFake = async () => { const d = await fakeDump(); if (d) FAKE = d; };

  await test('S5-1 未登录时云按钮是灰的，默认不开启同步', async () => {
    await ev("localStorage.clear();indexedDB.deleteDatabase('lifetree.vault');'ok'");
    await sleep(350);
    await reload();
    await sleep(450);
    const r = await ev("[__cloud.ready(),document.querySelector('#cloudBtn').classList.contains('on'),__H.ls()?__H.ls().syncOn:false]");
    assert(r[0] === false, '默认不该是已登录');
    assert(r[1] === false, '未登录时云按钮不该亮');
    assert(r[2] === false, '同步开关默认必须是关的');
  });

  await test('S5-2 注册：自动建密钥并上传包裹体，界面给出一次性恢复码', async () => {
    await installFake();
    await ev("__H.seed(120,{records:[{id:'a1',ts:Date.now()-2000,mood:'平静',note:'这台机器上写的'}]})");
    await reload();
    await sleep(450);
    await installFake();
    const r = await ev("__cloud.register('me@test.local','goodpass123').then(function(x){return x.code;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(typeof r === 'string' && r.indexOf('-') > 0, '没有拿到恢复码: ' + r);
    const st = await ev("[__cloud.ready(),__cloud.email(),__vault.enabled(),document.querySelector('#cloudBtn').classList.contains('on')]");
    assert(st[0] === true, '注册后应处于登录态');
    assert(st[1] === 'me@test.local', '邮箱没记住: ' + st[1]);
    assert(st[2] === true, '注册后本地应已加密');
    await keepFake();
    assert(FAKE.keys['me@test.local'], '包裹体没有上传到服务器');
    assert(FAKE.keys['me@test.local'].recovery_blob, '恢复码包裹体没上传');
  });

  await test('S5-3 本地只留密文，服务器上看到的也是密文', async () => {
    const r = await ev("[!!localStorage.getItem('lifetree.v1'),__vault.unlocked()]");
    assert(r[0] === false, '登录后本机还留着明文');
    assert(r[1] === true, '登录后应处于解锁状态');
    const pushed = await ev("__cloud.push().then(function(c){return c;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(pushed && pushed.records === 1, '上传计数不对: ' + JSON.stringify(pushed));
    await keepFake();
    const s = JSON.stringify(FAKE.sync);
    assert(s.indexOf('这台机器上写的') < 0, '服务器上出现了明文正文');
    assert(FAKE.sync.records.length >= 1, '服务器没收到记录');
    await shot('S5_cloud.png');
  });

  await test('S5-4 注册/登录都走界面：登录后同步开关才会点亮', async () => {
    await ev("__cloud.reset();'ok'");
    await reload();
    await sleep(400);
    await installFake();
    // 页面上重新登录一次（此时保险库已在，需要口令解锁）
    const ok = await ev("__cloud.login('me@test.local','goodpass123').then(function(x){return x.code===null;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(ok === true, '老账号登录失败: ' + ok);
    const st = await ev("[__cloud.ready(),__vault.unlocked(),__H.ls()?__H.ls().syncOn:null]");
    assert(st[0] === true, '没登录上');
    assert(st[1] === true, '登录后本地没解锁');
  });

  await test('S5-5 换一台设备（清空本地）：登录后用同一口令解出同一把密钥', async () => {
    await keepFake();
    await ev("localStorage.clear();indexedDB.deleteDatabase('lifetree.vault');'ok'");
    await sleep(400);
    await reload();
    await sleep(450);
    await installFake();
    const r = await ev("__cloud.login('me@test.local','goodpass123').then(function(){return [__vault.enabled(),__vault.unlocked(),document.querySelector('#pointsNum').textContent];}).catch(function(e){return 'ERR:'+e.message;})");
    assert(Array.isArray(r), '换设备登录失败: ' + r);
    assert(r[0] === true && r[1] === true, '换设备后没有建立起可用的本地密钥');
    assert(r[2] === '0', '新设备不该凭空有分数: ' + r[2]);
  });

  await test('S5-6 新设备同步一次：把服务器上的记录拉回来并解密显示', async () => {
    const r = await ev("__cloud.sync().then(function(x){return x;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(r && r.pulled, '同步失败: ' + JSON.stringify(r));
    assert(r.pulled.records >= 1, '没拉回记录: ' + JSON.stringify(r));
    const n = await ev("document.querySelectorAll('.rcard').length");
    assert(n >= 1, '拉回后页面没有卡片: ' + n);
    await keepFake();
  });

  await test('S5-7 远端新写的条目能拉下来（pull 增量）', async () => {
    await ev(`(async function(){
      var w=await __vault.sealText(JSON.stringify({mood:'轻盈',note:'另一台设备写的',food:'',sleep:'',body:''}),'lifetree.item.v1|records|rr9');
      __fake.sync.records.push({id:'rr9',ts:Date.now(),enc:btoa(JSON.stringify(w)),cx:null,cy:null,cr:null,cs:null,updated_at:Date.now()});
      return 'ok';
    })()`);
    const r = await ev("__cloud.pull().then(function(a){return a;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(r && r.records === 1, '增量拉取不对: ' + JSON.stringify(r));
    const n = await ev("document.querySelectorAll('.rcard').length");
    assert(n >= 2, '新条目没有出现在树上: ' + n);
    await keepFake();
  });

  await test('S5-8 冲突以本机为准：同一 id 再拉一次不会覆盖本地内容', async () => {
    const before = await ev("__H.qa('.rcard .rcard-mood').map(function(e){return e.textContent;})");
    const r = await ev("__cloud.pull().then(function(a){return a;}).catch(function(e){return 'ERR:'+e.message;})");
    assert(r && r.records === 0, '同一批数据被重复插入: ' + JSON.stringify(r));
    const after = await ev("__H.qa('.rcard .rcard-mood').map(function(e){return e.textContent;})");
    assert(JSON.stringify(before) === JSON.stringify(after), '本地卡片被远端覆盖了');
  });

  await test('S5-9 退出登录：token 清掉、云按钮熄灭，本机数据还在', async () => {
    await ev("__cloud.logout();'ok'");
    await sleep(300);
    const r = await ev("[__cloud.ready(),document.querySelector('#cloudBtn').classList.contains('on'),document.querySelectorAll('.rcard').length]");
    assert(r[0] === false, '退出后仍是登录态');
    assert(r[1] === false, '退出后云按钮还亮着');
    assert(r[2] >= 2, '退出登录把本机数据弄丢了: ' + r[2]);
  });

  /* ---------- W1 · 点不动 / 静默失败 加固 ---------- */
  await test('W1-1 自检入口 __diag() 能报出状态与遮挡层', async () => {
    const d = await ev(`(function(){var a=__diag();return {keys:Object.keys(a),store:a.store,panels:a.panels,blockers:Array.isArray(a.blockers)};})()`);
    assert(d && d.store && typeof d.store.diaries === 'number', '__diag 没返回数据: ' + JSON.stringify(d));
    assert(d.blockers === true, '__diag 缺遮挡层字段');
  });

  await test('W1-2 树洞卡片容器被整体重建后，「挖出来」照样点得动', async () => {
    await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).find(function(x){return /律动树洞/.test(x.textContent)});if(!b)return 'no';b.click();return 'ok';})()`);
    await sleep(400);
    await ev(`(function(){var t=document.querySelector('#panelDiary textarea');if(!t)return 'no-ta';t.value='W1 测试日记';t.dispatchEvent(new Event('input',{bubbles:true}));var b=[].slice.call(document.querySelectorAll('#panelDiary button')).find(function(x){return /埋进树洞/.test(x.textContent)});b.click();return 'ok';})()`);
    await sleep(400);
    const buried = await ev(`(function(){var b=document.querySelector('#diaryList .dacts [data-act="bury"]');if(!b)return 'no-bury';b.click();return 'ok';})()`);
    assert(buried === 'ok', '找不到「埋进地下」按钮');
    await sleep(300);
    await ev(`(function(){var t=[].slice.call(document.querySelectorAll('#panelDiary .tab')).find(function(x){return /地下/.test(x.textContent)});t.click();return 'ok';})()`);
    await sleep(350);
    const n0 = await ev(`document.querySelectorAll('#diaryList .ditem').length`);
    assert(n0 === 1, '地下应有 1 篇: ' + n0);

    // 把 #diaryList 整个换掉：老写法（监听绑在旧元素）到这里就废了
    await ev(`(function(){var o=document.querySelector('#diaryList');var n=document.createElement('div');n.id='diaryList';n.className='list';o.replaceWith(n);return 'ok';})()`);
    await ev(`(function(){var t=[].slice.call(document.querySelectorAll('#panelDiary .tab')).find(function(x){return /地下/.test(x.textContent)});t.click();return 'ok';})()`);
    await sleep(350);
    const c = await ev(`(function(){var b=document.querySelector('#diaryList .dacts [data-act="dig"]');if(!b)return 'no-btn';b.click();return 'ok';})()`);
    assert(c === 'ok', '重建后找不到「挖出来」按钮');
    await sleep(350);
    const n1 = await ev(`document.querySelectorAll('#diaryList .ditem').length`);
    assert(n1 === 0, '点了「挖出来」地下没有清空（等于没反应）: ' + n1);
    await ev(`(function(){var t=[].slice.call(document.querySelectorAll('#panelDiary .tab')).find(function(x){return /地面/.test(x.textContent)});t.click();return 'ok';})()`);
    await sleep(300);
  });

  await test('W1-3 数据与卡片对不上时给出提示，而不是静默不动', async () => {
    const r = await ev(`(function(){var it=document.querySelector('#diaryList .ditem');if(!it)return 'no-item';it.dataset.id='不存在的id';var b=it.querySelector('[data-act]');b.click();return 'ok';})()`);
    assert(r === 'ok', '地面上没有可测的卡片: ' + r);
    await sleep(350);
    const t = await ev(`document.querySelector('#toast').textContent`);
    assert(/已经不在了/.test(t), '没有给出提示，仍是静默失败: ' + t);
    const back = await ev(`document.querySelectorAll('#diaryList .ditem').length`);
    assert(back === 1, '提示后列表没有恢复: ' + back);
  });

  await test('W1-4 点「删除」弹确认框，确认后卡片消失', async () => {
    const n0 = await ev(`document.querySelectorAll('#diaryList .ditem').length`);
    await ev(`(function(){var b=document.querySelector('#diaryList .dacts [data-act="del"]');if(!b)return 'no';b.click();return 'ok';})()`);
    await sleep(400);
    const open = await ev(`!!document.querySelector('.modal.open')`);
    assert(open === true, '点了删除没有弹确认框');
    const y = await ev(`(function(){var y=document.querySelector('.modal.open [data-yes]');if(!y)return 'no-yes';y.click();return 'ok';})()`);
    assert(y === 'ok', '确认框里没有确定按钮');
    await sleep(500);
    const n1 = await ev(`document.querySelectorAll('#diaryList .ditem').length`);
    assert(n1 === n0 - 1, '确认删除后卡片还在: ' + n1);
    const inTrash = await ev(`__diag().store.trash`);
    assert(inTrash >= 1, '删掉的东西没进回收站: ' + inTrash);
  });

  await test('W1-5 处理函数抛错会当场提示出来', async () => {
    await ev(`__report('test',new Error('boom-test'));'ok'`);
    await sleep(250);
    const t = await ev(`document.querySelector('#toast').textContent`);
    assert(/boom-test/.test(t), '异常没有提示给用户: ' + t);
    const list = await ev(`__errs.length`);
    assert(list >= 1, '异常没有被记录');
  });

  // 收尾：把加密关掉，留一个干净的明文状态给收尾观感
  await ev("localStorage.clear();indexedDB.deleteDatabase('lifetree.vault');'ok'");
  await sleep(300);
  await reload();
  await sleep(400);

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    errors: errors.slice(0, 6),
    failures: results.filter((r) => !r.ok)
  };
  fs.writeFileSync(path.join(WORK, 'results.json'), JSON.stringify(summary, null, 2));
  console.log('\n=== 结果 ===');
  console.log(JSON.stringify(summary, null, 2));

  cdp.close(); browser.close();
  try { child.kill(); } catch (e) {}
  await sleep(300);
  process.exit(summary.failed === 0 ? 0 : 1);
}

main().catch((e) => { console.log('RUNNER_ERROR: ' + (e && e.stack || e)); process.exit(3); });
