// ==UserScript==
// @name         落笔 · 登录助手（东软智慧教育平台）
// @namespace    iriscode.luobi.login
// @version      1.0.3
// @description  自动填表 / 点登录 / 过滑动拼图验证：canvas 像素匹配算缺口偏移，拟人轨迹拖动滑块，失败自动换图重试
// @author       IrisCode
// @match        *://study.nsu.edu.cn/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================== 常量 ============================== */

  const CFG_KEY = 'iriscode.luobi.login';
  const AUTO_KEY = 'iriscode.luobi.autologin';
  const SITE_HINT = 'study.nsu.edu.cn';
  const MAX_TRIES = 5;          // 一道验证码最多重试几次（每次失败会换新图）
  const AUTO_COOLDOWN = 15000;  // 自动登录冷却窗：防登录成功后的重定向把自己再触发一次

  const SEL = {
    school: 'input[placeholder*="学校"]',
    user: 'input[placeholder*="用户名"]',
    pass: 'input[placeholder*="密码"]',
    loginBtn: 'button',
    box: '.verifybox',
    imgPanel: '.verify-img-panel',
    imgOut: '.verify-img-out',
    piece: '.verify-sub-block',
    block: '.verify-move-block',
    bar: '.verify-bar-area',
    msg: '.verify-msg'
  };

  const DEFAULT_CONFIG = {
    school: '成都东软学院',
    user: '',
    pass: '',
    remember: true,
    autoSolve: true,      // 验证码一出现就自动过
    humanize: true,       // 拟人轨迹
    autoLogin: true,      // 脚本加载到登录页就自动登录
    autoRelogin: true     // 页面出现「重新登录」就自动点它并补登
  };

  /* ============================== 状态 ============================== */

  const state = {
    cfg: loadConfig(),
    busy: false,
    ui: null,
    logLines: [],
    tries: 0,
    reloginBusy: false,
    lastReloginAt: 0,
    reloginTimer: null
  };

  /* ============================== 基础工具 ============================== */

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function txt(n) {
    return n ? String(n.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || 1) > 0.05;
  }

  function loadConfig() {
    let raw = '';
    try {
      raw = typeof GM_getValue === 'function' ? GM_getValue(CFG_KEY, '') : localStorage.getItem(CFG_KEY) || '';
    } catch (e) {
      raw = localStorage.getItem(CFG_KEY) || '';
    }
    let saved = {};
    try {
      saved = raw ? JSON.parse(raw) : {};
    } catch (e) {
      saved = {};
    }
    return Object.assign({}, DEFAULT_CONFIG, saved);
  }

  function saveConfig() {
    const raw = JSON.stringify(state.cfg);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(CFG_KEY, raw);
      else localStorage.setItem(CFG_KEY, raw);
    } catch (e) {
      localStorage.setItem(CFG_KEY, raw);
    }
  }

  function log(msg) {
    const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg;
    state.logLines.push(line);
    if (state.logLines.length > 200) state.logLines.shift();
    if (state.ui && state.ui.logBox) {
      const d = document.createElement('div');
      d.className = 'ln';
      d.textContent = line;
      state.ui.logBox.appendChild(d);
      while (state.ui.logBox.childElementCount > 200) state.ui.logBox.removeChild(state.ui.logBox.firstElementChild);
      state.ui.logBox.scrollTop = state.ui.logBox.scrollHeight;
    }
    if (state.ui && state.ui.status) state.ui.status.textContent = msg.slice(0, 46);
    if (state.ui && state.ui.wrap) state.ui.wrap.title = '落笔 · 登录助手\n' + msg;
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  /* ============================== 填表 ============================== */

  function setInput(el, value) {
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    try {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value);
      else el.value = value;
    } catch (e) {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return el.value === value;
  }

  function findLoginForm() {
    return {
      school: document.querySelector(SEL.school),
      user: document.querySelector(SEL.user),
      pass: document.querySelector(SEL.pass),
      btn: Array.from(document.querySelectorAll('button, .el-button')).find((b) => /^(登录|登 录|立即登录)$/.test(txt(b)) && isVisible(b))
    };
  }

  async function fillForm() {
    const f = findLoginForm();
    if (!f.user || !f.pass) {
      log('✗ 没找到账号 / 密码输入框，确认在登录页');
      return false;
    }
    if (f.school && state.cfg.school) setInput(f.school, state.cfg.school);
    setInput(f.user, state.cfg.user);
    setInput(f.pass, state.cfg.pass);
    await sleep(120);
    log('已填表：' + state.cfg.user);
    return true;
  }

  /* ============================== 滑块：像素匹配 ============================== */

  function loadImg(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片加载失败'));
      img.src = src;
    });
  }

  function drawScaled(img, w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return ctx.getImageData(0, 0, c.width, c.height);
  }

  // 把拼图块在背景图上逐像素滑过去，用归一化互相关（NCC）找最佳匹配。
  // 背景的缺口区域仍然保留原图内容但整体压暗，所以直接比 RGB 差值会被亮度差淹没；
  // NCC 对线性亮度变化免疫，峰值很尖。
  // 在「原始像素空间」比对，结果 x 就是后端认的那个坐标。
  function findBestX(bg, piece) {
    const bw = bg.width;
    const bh = bg.height;
    const pw = piece.width;
    const ph = piece.height;
    const b = bg.data;
    const p = piece.data;

    const pts = [];
    let pm = 0;
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const i = (y * pw + x) * 4;
        if (p[i + 3] > 200) {
          const g = (p[i] * 299 + p[i + 1] * 587 + p[i + 2] * 114) / 1000;
          pts.push(x, y, g);
          pm += g;
        }
      }
    }
    const n = pts.length / 3;
    if (!n) return { x: 0, score: -1, margin: 0 };

    pm /= n;
    let pvar = 0;
    for (let k = 2; k < pts.length; k += 3) pvar += (pts[k] - pm) * (pts[k] - pm);
    const pnorm = Math.sqrt(pvar);
    if (pnorm < 1e-3) return { x: 0, score: -1, margin: 0 };

    const maxDx = Math.max(0, bw - pw);
    let bestX = 0;
    let bestNcc = -2;
    let secondNcc = -2;

    for (let dx = 0; dx <= maxDx; dx++) {
      let sum = 0;
      let sumSq = 0;
      let cross = 0;
      for (let k = 0; k < pts.length; k += 3) {
        const sx = pts[k] + dx;
        const sy = pts[k + 1];
        const bi = (sy * bw + sx) * 4;
        const g = (b[bi] * 299 + b[bi + 1] * 587 + b[bi + 2] * 114) / 1000;
        sum += g;
        sumSq += g * g;
        cross += g * pts[k + 2];
      }
      const bm = sum / n;
      const bvar = sumSq - n * bm * bm;
      if (bvar < 1e-3) continue;
      const ncc = (cross - n * bm * pm) / (Math.sqrt(bvar) * pnorm);
      if (ncc > bestNcc) {
        secondNcc = bestNcc;
        bestNcc = ncc;
        bestX = dx;
      } else if (ncc > secondNcc) {
        secondNcc = ncc;
      }
    }

    return { x: bestX, score: bestNcc, margin: bestNcc - secondNcc };
  }

  async function readChallenge() {
    const panel = document.querySelector(SEL.imgPanel);
    const pieceBox = document.querySelector(SEL.piece);
    if (!panel || !pieceBox) return null;

    const bgImg = panel.querySelector('img');
    const pieceImg = pieceBox.querySelector('img');
    if (!bgImg || !pieceImg) return null;
    if (!bgImg.complete || !bgImg.naturalWidth) return null;
    if (!pieceImg.complete || !pieceImg.naturalWidth) return null;

    // 原始像素空间比对，不做任何缩放
    const bgData = drawScaled(bgImg, bgImg.naturalWidth, bgImg.naturalHeight);
    const pieceData = drawScaled(pieceImg, pieceImg.naturalWidth, pieceImg.naturalHeight);
    const hit = findBestX(bgData, pieceData);

    // 后端认的是 310 宽坐标，组件提交时按 310*css/imgWidth 换算；这里反过来算要给多少 css 像素
    const panelW = panel.clientWidth || bgData.width;
    const distance = Math.round((hit.x * panelW) / bgData.width);

    return {
      origX: hit.x,
      distance: distance,
      score: hit.score,
      margin: hit.margin,
      panelW: panelW,
      naturalW: bgData.width,
      src: bgImg.src.slice(0, 96)
    };
  }

  /* ============================== 滑块：拟人拖动 ============================== */

  // 油猴沙箱里的 window 是页面 window 的代理，拿去当 MouseEvent 的 view 会抛
  // "Failed to convert value to 'Window'"，所以事件必须在页面 realm 里造，且不传 view
  function pageWin() {
    return (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  }

  function mouse(type, x, y, target) {
    const win = pageWin();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === 'mouseup' ? 0 : 1
    };
    let ev = null;
    try {
      ev = new win.MouseEvent(type, init);
    } catch (e) {
      ev = null;
    }
    if (!ev) {
      try {
        ev = new MouseEvent(type, init);
      } catch (e2) {
        ev = null;
      }
    }
    if (!ev) {
      try {
        ev = document.createEvent('MouseEvents');
        ev.initMouseEvent(type, true, true, win, 1, x, y, x, y, false, false, false, false, 0, null);
      } catch (e3) {
        ev = null;
      }
    }
    if (!ev) return;
    try {
      (target || document).dispatchEvent(ev);
    } catch (e) {
      /* ignore */
    }
  }

  function blockOffset() {
    const bar = document.querySelector(SEL.bar);
    const block = document.querySelector(SEL.block);
    if (!bar || !block) return null;
    return block.getBoundingClientRect().left - bar.getBoundingClientRect().left;
  }

  async function dragTo(distance) {
    const block = document.querySelector(SEL.block);
    const bar = document.querySelector(SEL.bar);
    if (!block || !bar) throw new Error('找不到滑块');

    const br = block.getBoundingClientRect();
    const x0 = br.left + br.width / 2;
    const y0 = br.top + br.height / 2;
    const remain = bar.getBoundingClientRect().width - br.width;
    const target = Math.max(0, Math.min(distance, remain));

    mouse('mousedown', x0, y0, block);
    await sleep(Math.round(rand(90, 160)));

    const steps = state.cfg.humanize ? Math.round(rand(26, 40)) : 12;
    let lastX = x0;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      // easeOutQuart：起手快、收尾慢，像真人
      const ease = 1 - Math.pow(1 - t, 4);
      let x = x0 + target * ease;
      if (state.cfg.humanize && i < steps) {
        x += rand(-0.9, 0.9);                     // 手抖
        if (i > steps * 0.7 && Math.random() < 0.15) x -= rand(0.5, 1.6); // 后段轻微回拉
      }
      x = Math.min(x, x0 + target);
      mouse('mousemove', Math.round(x * 100) / 100, y0, document);
      lastX = x;
      await sleep(Math.round(rand(12, 26)));
    }

    // 闭环校正：以滑块的视觉位置为准（有的实现多算一段左栏宽度）
    const now = blockOffset();
    if (now != null) {
      const err = target - now;
      if (Math.abs(err) > 1.2) {
        const fixed = lastX + err;
        mouse('mousemove', Math.round(fixed * 100) / 100, y0, document);
        await sleep(Math.round(rand(60, 110)));
      }
    }

    await sleep(Math.round(rand(120, 220)));
    mouse('mouseup', x0 + target, y0, document);
    return target;
  }

  /* ============================== 验证码流程 ============================== */

  function boxVisible() {
    const box = document.querySelector(SEL.box);
    return !!(box && isVisible(box));
  }

  function msgText() {
    return txt(document.querySelector(SEL.msg));
  }

  async function waitBox(timeout) {
    const steps = Math.ceil(timeout / 100);
    for (let i = 0; i < steps; i++) {
      if (boxVisible()) return true;
      await sleep(100);
    }
    return false;
  }

  async function waitChallenge(timeout) {
    const steps = Math.ceil(timeout / 100);
    let last = '';
    for (let i = 0; i < steps; i++) {
      const ch = await readChallenge();
      if (ch && ch.distance > 0 && ch.src !== last) return ch;
      if (ch) last = ch.src;
      await sleep(100);
    }
    return null;
  }

  async function solveOnce() {
    const ch = await waitChallenge(2500);
    if (!ch) {
      log('✗ 读不到验证码图片');
      return false;
    }
    log(
      '缺口 原始 x=' + ch.origX + ' → 拖动 ' + ch.distance + 'px' +
      '（NCC ' + ch.score.toFixed(2) + ' / 领先 ' + ch.margin.toFixed(2) + '）'
    );
    if (ch.margin < 0.05) log('· 置信度偏低，可能要对几次');

    const moved = await dragTo(ch.distance);
    await sleep(650);

    if (!boxVisible()) {
      log('✓ 拼图通过');
      return true;
    }

    const m = msgText();
    log('✗ 未通过' + (m ? '（' + m + '）' : '') + '，实际拖动 ' + Math.round(moved) + 'px');
    return false;
  }

  async function solveCaptcha(force) {
    if (!force && state.busy) return false;
    const wasBusy = state.busy;
    state.busy = true;
    try {
      for (let i = 0; i < MAX_TRIES; i++) {
        if (!boxVisible()) return true;
        log('第 ' + (i + 1) + '/' + MAX_TRIES + ' 次过验证码');
        if (await solveOnce()) return true;
        await sleep(900);
      }
      log('✗ 连续 ' + MAX_TRIES + ' 次没过，请手动拖一下（脚本会自动接住后面的流程）');
      return false;
    } finally {
      state.busy = wasBusy;
    }
  }

  /* ============================== 一键登录 ============================== */

  async function loginOnce() {
    if (state.busy) {
      log('正在处理中，别急');
      return;
    }
    state.busy = true;
    try {
      if (!state.cfg.user || !state.cfg.pass) {
        log('✗ 先填学号和密码');
        return;
      }

      // 页面上若有「重新登录」入口，先点掉再走常规流程
      const rl = findReloginTarget();
      if (rl) {
        log('先点「重新登录」…');
        clearAutoGuard();
        try {
          rl.click();
        } catch (e) {
          /* ignore */
        }
        await sleep(900);
      }

      const before = location.href;
      const ok = await fillForm();
      if (!ok) return;

      const f = findLoginForm();
      if (!f.btn) {
        log('✗ 没找到登录按钮');
        return;
      }

      log('点击登录…');
      f.btn.click();

      await sleep(600);
      if (await waitBox(5000)) {
        await solveCaptcha(true);
      } else if (location.href !== before) {
        log('✓ 不需要验证码，已跳转');
        return;
      } else {
        log('· 没等到验证码，可能账号密码有误或页面结构变了');
      }

      // 等跳转
      let reclicked = false;
      for (let i = 0; i < 110; i++) {
        if (!/\/login/i.test(location.pathname)) {
          log('✓ 登录成功');
          return;
        }
        // 有的实现过完验证码不会自动提交，补一次点击
        if (!reclicked && i === 14 && !boxVisible()) {
          reclicked = true;
          const again = findLoginForm().btn;
          if (again) {
            log('· 验证码已过，补一次点击登录');
            again.click();
          }
        }
        await sleep(150);
      }
      log('· 页面没有跳转，看下有没有密码错误提示');
    } catch (e) {
      log('✗ 异常：' + e.message);
    } finally {
      state.busy = false;
    }
  }

  /* ============================== 加载即自动登录 ============================== */

  function autoGuardSkip() {
    try {
      const at = Number(sessionStorage.getItem(AUTO_KEY) || 0);
      return !!at && Date.now() - at < AUTO_COOLDOWN;
    } catch (e) {
      return false;
    }
  }

  function autoGuardMark() {
    try {
      sessionStorage.setItem(AUTO_KEY, String(Date.now()));
    } catch (e) {
      /* ignore */
    }
  }

  function clearAutoGuard() {
    try {
      sessionStorage.removeItem(AUTO_KEY);
    } catch (e) {
      /* ignore */
    }
  }

  async function waitForForm(timeout) {
    const steps = Math.ceil(timeout / 150);
    for (let i = 0; i < steps; i++) {
      const f = findLoginForm();
      if (f.user && f.pass) return f;
      await sleep(150);
    }
    return null;
  }

  function onLoginPage() {
    if (/\/login/i.test(location.pathname)) return true;
    return !!(document.querySelector(SEL.user) || document.querySelector(SEL.pass));
  }

  async function maybeAutoLogin(force) {
    if (!state.cfg.autoLogin) return;
    if (!onLoginPage()) return;
    if (!force && autoGuardSkip()) return;

    if (!state.cfg.user || !state.cfg.pass) {
      // 浏览器自动填充过的话，就直接用页面上的值
      const now = findLoginForm();
      if (now.user && now.user.value && now.pass && now.pass.value) {
        state.cfg.user = now.user.value.trim();
        state.cfg.pass = now.pass.value;
        saveConfig();
        log('· 从页面读到账号，已记住');
      } else {
        log('· 没存账号密码，自动登录跳过（填一次后点保存配置）');
        return;
      }
    }
    if (state.busy) return;

    autoGuardMark();
    log('自动登录已触发，等登录表单…');
    const f = await waitForForm(9000);
    if (!f) {
      log('· 没等到登录表单，放弃本次自动登录');
      return;
    }
    await sleep(250);
    await loginOnce();
  }

  /* ============================== 重新登录控件 ============================== */

  const RELOGIN_EXACT_RE = /^(重新登[录陆]|请重新登[录陆]|点击重新登[录陆]|重新登[录陆]系统|退出重新登[录陆])$/;

  function depthOf(el) {
    let d = 0;
    let n = el;
    while (n && n.parentElement) {
      d++;
      n = n.parentElement;
    }
    return d;
  }

  // 找「重新登录」那个可点控件：取最内层命中元素，再往上找回按钮语义的节点
  function findReloginTarget() {
    const nodes = document.querySelectorAll('button, .el-button, a, [role="button"], span, div, li, p');
    const hits = [];
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (el.childElementCount > 2) continue;              // 便宜的先判，躲开整段提示语
      const t = txt(el).replace(/\s+/g, '');
      if (!t || t.length > 12) continue;
      if (t.indexOf('重新登') < 0) continue;
      if (!RELOGIN_EXACT_RE.test(t)) continue;
      if (el.closest && el.closest('#iriscode-luobi-login')) continue;
      if (!isVisible(el)) continue;
      hits.push(el);
    }
    if (!hits.length) return null;
    hits.sort((a, b) => depthOf(b) - depthOf(a));
    const leaf = hits[0];
    return leaf.closest('button, .el-button, a, [role="button"]') || leaf;
  }

  function scheduleRelogin() {
    if (state.reloginTimer) return;
    state.reloginTimer = setTimeout(() => {
      state.reloginTimer = null;
      handleRelogin();
    }, 350);
  }

  async function handleRelogin() {
    if (!state.cfg.autoRelogin) return;
    if (state.reloginBusy || state.busy) return;
    if (Date.now() - state.lastReloginAt < 8000) return;

    const el = findReloginTarget();
    if (!el) return;

    state.lastReloginAt = Date.now();
    state.reloginBusy = true;
    try {
      log('检测到「重新登录」控件，点击…');
      clearAutoGuard();
      try {
        el.click();
      } catch (e) {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      await sleep(900);

      // SPA 路由切换不会重新注入脚本，这里直接补一次自动登录
      if (onLoginPage()) {
        if (state.cfg.autoLogin) await maybeAutoLogin(true);
        else log('· 已到登录页，勾「加载即登录」可自动补登');
      }
    } catch (e) {
      log('✗ 重新登录处理异常：' + e.message);
    } finally {
      state.reloginBusy = false;
    }
  }

  /* ============================== UI ============================== */

  const CSS = [
    ':host { all: initial; }',
    '.wrap { position: fixed; top: 96px; right: 28px; width: 300px; z-index: 2147483647;',
    '  font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #e8ecf3;',
    '  background: #0f1722; border: 1px solid #26374d; border-radius: 10px; box-shadow: 0 12px 36px rgba(0,0,0,.45); overflow: hidden; }',
    '.hdr { display: flex; align-items: center; gap: 8px; padding: 9px 12px; background: #142033; cursor: move; user-select: none; }',
    '.hdr b { font-size: 13px; font-weight: 600; letter-spacing: .3px; }',
    '.dot { width: 8px; height: 8px; border-radius: 50%; background: #4f8cff; box-shadow: 0 0 8px #4f8cff; }',
    '.dot.on { background: #35d07f; box-shadow: 0 0 8px #35d07f; }',
    '.spacer { flex: 1; }',
    '.hdr button { width: 22px; height: 22px; border: 0; border-radius: 5px; background: #22334a; color: #cfd8e6; cursor: pointer; font-size: 13px; line-height: 1; }',
    '.hdr button:hover { background: #2e4460; }',
    '.body { padding: 10px 12px 12px; max-height: 74vh; overflow: auto; }',
    '.row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }',
    '.row label { width: 52px; flex: 0 0 52px; color: #93a4bb; font-size: 12px; }',
    '.row input { flex: 1; min-width: 0; padding: 5px 8px; border-radius: 6px; border: 1px solid #2b3d55;',
    '  background: #0b1320; color: #e8ecf3; font-size: 12px; outline: none; }',
    '.row input:focus { border-color: #4f8cff; }',
    '.checks { display: flex; flex-wrap: wrap; gap: 10px; margin: 2px 0 9px; }',
    '.checks label { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #a8b6c9; cursor: pointer; }',
    '.btns { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin-bottom: 8px; }',
    '.btns button { padding: 6px 8px; border-radius: 6px; border: 1px solid #2b3d55; background: #1a293d; color: #dbe4f0; font-size: 12px; cursor: pointer; }',
    '.btns button:hover { background: #243a54; }',
    '.btns button.primary { background: #2f6bff; border-color: #2f6bff; color: #fff; font-weight: 600; }',
    '.btns button.primary:hover { background: #4a80ff; }',
    '.btns button.ghost { background: #131f30; color: #9fb0c6; }',
    '.status { font-size: 11px; color: #7f92ab; margin-bottom: 6px; min-height: 15px; word-break: break-all; }',
    '.log { height: 150px; overflow: auto; background: #0a111b; border: 1px solid #1e2c40; border-radius: 7px; padding: 6px 8px;',
    '  font: 11.5px/1.5 Consolas, "Cascadia Mono", monospace; color: #93a4bb; }',
    '.log .ln { white-space: pre-wrap; word-break: break-all; }',
    '.fold .body { display: none; }'
  ].join('\n');

  function buildUI() {
    if (state.ui) return state.ui;

    const host = document.createElement('div');
    host.id = 'iriscode-luobi-login';
    host.style.cssText = 'position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = [
      '<div class="hdr"><span class="dot"></span><b>落笔 · 登录助手</b><span class="spacer"></span><button class="min" title="收起">–</button></div>',
      '<div class="body">',
      '  <div class="status">待机</div>',
      '  <div class="row"><label>学校</label><input type="text" class="school" placeholder="成都东软学院"></div>',
      '  <div class="row"><label>学号</label><input type="text" class="user" placeholder="学号 / 用户名"></div>',
      '  <div class="row"><label>密码</label><input type="password" class="pass" placeholder="密码"></div>',
      '  <div class="checks">',
      '    <label><input type="checkbox" class="remember">记住</label>',
      '    <label><input type="checkbox" class="autologin">加载即登录</label>',
      '    <label><input type="checkbox" class="autorelogin">自动重新登录</label>',
      '    <label><input type="checkbox" class="autosolve">自动过验证码</label>',
      '    <label><input type="checkbox" class="human">拟人轨迹</label>',
      '  </div>',
      '  <div class="btns">',
      '    <button class="primary login">一键登录</button>',
      '    <button class="solve">只过验证码</button>',
      '    <button class="save ghost">保存配置</button>',
      '    <button class="stop ghost">停止</button>',
      '  </div>',
      '  <div class="log"></div>',
      '</div>'
    ].join('');

    root.appendChild(wrap);

    const $ = (s) => wrap.querySelector(s);
    const ui = {
      host, root, wrap,
      dot: $('.dot'),
      status: $('.status'),
      logBox: $('.log'),
      school: $('.school'),
      user: $('.user'),
      pass: $('.pass'),
      remember: $('.remember'),
      autologin: $('.autologin'),
      autorelogin: $('.autorelogin'),
      autosolve: $('.autosolve'),
      human: $('.human')
    };
    state.ui = ui;

    ui.school.value = state.cfg.school || '';
    ui.user.value = state.cfg.user || '';
    ui.pass.value = state.cfg.pass || '';
    ui.remember.checked = !!state.cfg.remember;
    ui.autologin.checked = !!state.cfg.autoLogin;
    ui.autorelogin.checked = !!state.cfg.autoRelogin;
    ui.autosolve.checked = !!state.cfg.autoSolve;
    ui.human.checked = !!state.cfg.humanize;

    state.logLines.forEach((l) => {
      const d = document.createElement('div');
      d.className = 'ln';
      d.textContent = l;
      ui.logBox.appendChild(d);
    });

    const pull = () => {
      state.cfg.school = ui.school.value.trim();
      state.cfg.user = ui.user.value.trim();
      state.cfg.pass = ui.pass.value;
      state.cfg.remember = ui.remember.checked;
      state.cfg.autoLogin = ui.autologin.checked;
      state.cfg.autoRelogin = ui.autorelogin.checked;
      state.cfg.autoSolve = ui.autosolve.checked;
      state.cfg.humanize = ui.human.checked;
      if (!state.cfg.remember) state.cfg.pass = ui.pass.value;
      saveConfig();
    };

    [ui.school, ui.user, ui.pass].forEach((el) => el.addEventListener('change', pull));
    [ui.remember, ui.autologin, ui.autorelogin, ui.autosolve, ui.human].forEach((el) => el.addEventListener('change', pull));

    $('.save').addEventListener('click', () => {
      pull();
      log('配置已保存');
    });

    $('.login').addEventListener('click', () => {
      pull();
      loginOnce();
    });

    $('.solve').addEventListener('click', () => {
      pull();
      solveCaptcha();
    });

    $('.stop').addEventListener('click', () => {
      state.busy = false;
      log('已停止');
    });

    // 默认收起：只留标题栏，点「+」或按 Alt+L 再展开
    wrap.classList.add('fold');
    $('.min').textContent = '+';

    $('.min').addEventListener('click', () => {
      wrap.classList.toggle('fold');
      $('.min').textContent = wrap.classList.contains('fold') ? '+' : '–';
    });

    const hdr = $('.hdr');
    let drag = null;
    hdr.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = wrap.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    document.addEventListener('mousemove', (e) => {
      if (!drag) return;
      wrap.style.left = Math.max(0, e.clientX - drag.dx) + 'px';
      wrap.style.top = Math.max(0, e.clientY - drag.dy) + 'px';
      wrap.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => {
      drag = null;
    });

    document.documentElement.appendChild(host);
    syncUI();
    return ui;
  }

  function syncUI() {
    const ui = state.ui;
    if (!ui) return;
    ui.dot.classList.toggle('on', !!state.cfg.autoSolve);
  }

  function togglePanel() {
    if (state.ui) {
      state.ui.host.style.display = state.ui.host.style.display === 'none' ? '' : 'none';
      return;
    }
    buildUI();
  }

  /* ============================== 自动接管 ============================== */

  function watchCaptcha() {
    let busy = false;
    const check = async () => {
      if (busy || state.busy || !state.cfg.autoSolve) return;
      if (!boxVisible()) return;
      busy = true;
      try {
        await solveCaptcha();
      } finally {
        busy = false;
      }
    };

    const mo = new MutationObserver((muts) => {
      if (state.cfg.autoSolve && boxVisible()) check();

      // 只在新节点里出现「重新登」时才做整页扫描，避免每次 DOM 变动都遍历全站
      if (state.cfg.autoRelogin) {
        for (let i = 0; i < muts.length; i++) {
          const added = muts[i].addedNodes;
          for (let j = 0; j < added.length; j++) {
            const n = added[j];
            const s = n.nodeType === 1 ? n.textContent : (n.nodeType === 3 ? n.nodeValue : '');
            if (s && s.indexOf('重新登') >= 0) {
              scheduleRelogin();
              break;
            }
          }
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    setInterval(check, 1200);
    // 兜底：低频整页扫描，接住那些「本来就在 DOM 里、只是从隐藏变可见」的情况
    setInterval(() => {
      if (state.cfg.autoRelogin) handleRelogin();
    }, 5000);
  }

  /* ============================== 启动 ============================== */

  function shouldBoot() {
    if (location.hostname.includes(SITE_HINT)) return true;
    return !!(document.querySelector(SEL.box) || document.querySelector(SEL.user));
  }

  let booted = false;
  let bootTimer = null;

  function tryBoot() {
    if (booted || !shouldBoot()) return;
    booted = true;
    if (bootTimer) clearInterval(bootTimer);
    bootTimer = null;
    buildUI();

    // 账号密码自动回填（页面还没填的时候）
    const f = findLoginForm();
    if (f.user && !f.user.value && state.cfg.user) {
      setInput(f.user, state.cfg.user);
      if (f.pass && !f.pass.value && state.cfg.pass) setInput(f.pass, state.cfg.pass);
      if (f.school && !f.school.value && state.cfg.school) setInput(f.school, state.cfg.school);
      log('已回填账号');
    }

    watchCaptcha();
    log('登录助手已就绪，contact：643830380');

    // 加载即登录：可选项，面板里勾掉就不再自动执行
    if (state.cfg.autoLogin) maybeAutoLogin();
    else log('· 自动登录已关闭（面板里可勾选「加载即登录」）');

    // 已经在站内（非登录页）时，接住「重新登录」控件
    if (state.cfg.autoRelogin) setTimeout(() => handleRelogin(), 1500);
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('显示 / 隐藏面板 (Alt+L)', togglePanel);
    GM_registerMenuCommand('一键登录', () => { buildUI(); loginOnce(); });
    GM_registerMenuCommand('只过验证码', () => { buildUI(); solveCaptcha(); });
    GM_registerMenuCommand('加载即登录 开/关', () => {
      buildUI();
      state.cfg.autoLogin = !state.cfg.autoLogin;
      if (state.ui) state.ui.autologin.checked = state.cfg.autoLogin;
      saveConfig();
      log('加载即登录：' + (state.cfg.autoLogin ? '开' : '关'));
    });
    GM_registerMenuCommand('自动重新登录 开/关', () => {
      buildUI();
      state.cfg.autoRelogin = !state.cfg.autoRelogin;
      if (state.ui) state.ui.autorelogin.checked = state.cfg.autoRelogin;
      saveConfig();
      log('自动重新登录：' + (state.cfg.autoRelogin ? '开' : '关'));
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.altKey && (e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      togglePanel();
    }
  });

  let probes = 0;
  bootTimer = setInterval(() => {
    tryBoot();
    if (booted || ++probes > 150) clearInterval(bootTimer);
  }, 800);
  setTimeout(tryBoot, 400);
})();
