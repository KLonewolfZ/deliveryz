// Shared login / sign-up sheet for every app. Sessions live in HttpOnly cookies set by the
// server, so this file never sees or stores a token.
//
//   const user = await AuthUI.me('rider');                 // null if not logged in
//   const { user } = await AuthUI.require('rider', opts);  // shows the sheet until logged in
//   await AuthUI.logout('rider');
//
// opts: { title, subtitle, signup: true|false, dismissable: true|false, demo: 'hint text' }
(function () {
  'use strict';
  const BRAND = 'อิ่มไว';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ERR_TH = {
    'wrong phone or password': 'เบอร์โทรหรือรหัสผ่านไม่ถูกต้อง',
    'too many attempts, try again later': 'ลองผิดหลายครั้งเกินไป กรุณารอ 10 นาทีแล้วลองใหม่',
    'account waiting for approval': 'บัญชีของคุณกำลังรอทีมงานตรวจสอบและอนุมัติ เราจะแจ้งเมื่อพร้อมรับงาน',
    'account disabled': 'บัญชีนี้ถูกระงับ กรุณาติดต่อทีมงาน',
    'invalid phone': 'กรุณากรอกเบอร์มือถือ 10 หลัก เช่น 0812345678',
    'password must be at least 8 characters': 'รหัสผ่านต้องมีอย่างน้อย 8 ตัวอักษร',
    'name required': 'กรุณากรอกชื่อ',
    'phone already registered': 'เบอร์นี้สมัครไว้แล้ว ลองเข้าสู่ระบบแทน',
    'vehicle plate required': 'กรุณากรอกทะเบียนรถ',
  };
  const ROLE_TH = { customer: 'ลูกค้า', rider: 'ไรเดอร์', merchant: 'ร้านอาหาร', admin: 'ผู้ดูแลระบบ' };

  const css = `
  .au-wrap { position:fixed; inset:0; z-index:100; background:var(--bg, #fff); overflow:auto; display:flex; }
  .au-wrap.dim { background:rgba(0,0,0,.5); align-items:flex-end; }
  .au { width:100%; max-width:440px; margin:auto; padding:calc(28px + env(safe-area-inset-top)) 20px calc(28px + env(safe-area-inset-bottom));
        display:flex; flex-direction:column; gap:14px; background:var(--bg, #fff); color:var(--ink, #1d2127); font:16px/1.45 system-ui, -apple-system, "Noto Sans Thai", sans-serif; }
  .au-wrap.dim .au { border-radius:22px 22px 0 0; margin:auto auto 0; max-height:92vh; overflow:auto; }
  @media (min-width: 560px) { .au-wrap.dim { align-items:center; } .au-wrap.dim .au { border-radius:22px; margin:auto; } }
  .au-brand { display:flex; align-items:center; gap:10px; font-weight:800; font-size:20px; color:var(--accent, #00a651); }
  .au-brand i { width:36px; height:36px; border-radius:10px; background:var(--accent, #00a651); display:grid; place-items:center; color:#fff; font-style:normal; font-size:20px; }
  .au h1 { margin:0; font-size:24px; } .au p { margin:0; color:var(--muted, #5f6b76); }
  .au-tabs { display:grid; grid-template-columns:1fr 1fr; background:var(--surface, var(--panel, #f4f6f8)); border-radius:12px; padding:4px; }
  .au-tabs button { min-height:44px; border:0; border-radius:9px; background:none; font:inherit; font-weight:700; color:var(--muted, #5f6b76); cursor:pointer; }
  .au-tabs button[aria-selected="true"] { background:var(--card, var(--bg, #fff)); color:var(--ink, #1d2127); box-shadow:0 1px 4px rgba(0,0,0,.08); }
  .au label { display:flex; flex-direction:column; gap:6px; font-size:14px; color:var(--muted, #5f6b76); }
  .au input { font:inherit; font-size:18px; min-height:50px; padding:0 14px; border-radius:12px; border:1px solid var(--line, #e3e7eb); background:var(--card, var(--bg, #fff)); color:var(--ink, #1d2127); }
  .au input:focus { outline:2px solid var(--accent, #00a651); outline-offset:1px; }
  .au-pw { position:relative; display:flex; }
  .au-pw input { flex:1; width:100%; min-width:0; padding-right:64px; }
  .au label, .au-pw { min-width:0; }
  .au-pw button { position:absolute; right:6px; top:6px; bottom:6px; border:0; background:none; color:var(--accent, #00a651); font:inherit; font-weight:700; font-size:14px; cursor:pointer; padding:0 8px; }
  .au-err { background:var(--warn-soft, #fff4e5); color:var(--ink, #1d2127); border-radius:12px; padding:10px 12px; font-size:14px; }
  .au-ok { background:var(--accent-soft, #e6f6ee); border-radius:12px; padding:12px; font-size:15px; }
  .au-submit { min-height:54px; border:0; border-radius:14px; background:var(--accent, #00a651); color:#fff; font:inherit; font-size:17px; font-weight:700; cursor:pointer; }
  .au-submit:disabled { opacity:.6; }
  .au-link { border:0; background:none; color:var(--muted, #5f6b76); font:inherit; font-size:14px; text-decoration:underline; cursor:pointer; min-height:44px; }
  .au-demo { font-size:13px; color:var(--muted, #5f6b76); border:1px dashed var(--line, #e3e7eb); border-radius:12px; padding:10px 12px; }
  .au-demo code { font-size:13px; background:var(--surface, var(--panel, #f4f6f8)); padding:1px 5px; border-radius:5px; }
  .au-social { display:flex; flex-direction:column; gap:10px; }
  .au-social a { min-height:50px; border-radius:14px; display:flex; align-items:center; justify-content:center; gap:10px; font-weight:700; text-decoration:none; font-size:16px; }
  .au-social i { font-style:normal; width:26px; height:26px; border-radius:7px; display:grid; place-items:center; font-weight:800; font-size:14px; }
  .au-social .line { background:#06c755; color:#fff; } .au-social .line i { background:#fff; color:#06c755; }
  .au-social .google { background:var(--card, #fff); color:var(--ink, #1d2127); border:1px solid var(--line, #e3e7eb); } .au-social .google i { background:#4285f4; color:#fff; }
  .au-social .facebook { background:#1877f2; color:#fff; } .au-social .facebook i { background:#fff; color:#1877f2; }
  .au-social .tiktok { background:#111; color:#fff; } .au-social .tiktok i { background:#fff; color:#111; }
  .au-or { display:flex; align-items:center; gap:10px; color:var(--muted, #5f6b76); font-size:13px; }
  .au-or::before, .au-or::after { content:''; flex:1; height:1px; background:var(--line, #e3e7eb); }
  .au-fine { font-size:12px; color:var(--muted, #5f6b76); text-align:center; }`;
  let styled = false;
  function style() { if (styled) return; styled = true; const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); }

  async function call(path, body) {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status, field: data.field });
    return data;
  }

  async function me(role) {
    try { const r = await call(`/api/auth/me?role=${role}`); return r.user ? r : null; } catch { return null; }
  }

  // Social sign-in (customers): buttons for the providers the server has keys for.
  let providers = null;
  const socialProviders = () => (providers ??= call('/api/auth/social/providers').then((r) => r.providers).catch(() => []));
  const ICON = { line: 'L', google: 'G', facebook: 'f', tiktok: '♪' };
  /** "Continue with LINE" links. They leave the page; the server brings the customer back to `next`. */
  function socialButtons(list, next = location.pathname + location.hash) {
    if (!list.length) return '';
    return `<div class="au-social">${list.map((p) => `<a class="${p.id}" href="/api/auth/social/${p.id}/start?next=${encodeURIComponent(next)}"><i aria-hidden="true">${ICON[p.id] ?? ''}</i>ดำเนินการต่อด้วย ${esc(p.name)}</a>`).join('')}</div>
      <div class="au-or">หรือใช้เบอร์มือถือ</div>`;
  }

  async function require(role, opts = {}) {
    style();
    const social = role === 'customer' ? await socialProviders() : [];
    return new Promise((resolve, reject) => {
      let mode = 'login';
      const wrap = document.createElement('div');
      wrap.className = 'au-wrap' + (opts.dismissable ? ' dim' : '');
      wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-label', 'เข้าสู่ระบบ');
      document.body.appendChild(wrap);
      const close = () => wrap.remove();
      const isAdmin = role === 'admin';
      const render = (msg = '', kind = 'err') => {
        const signup = mode === 'signup';
        wrap.innerHTML = `<form class="au" novalidate>
          <div class="au-brand"><i aria-hidden="true">อ</i>${BRAND}<span style="font-weight:600; color:var(--muted, #5f6b76); font-size:15px">· ${ROLE_TH[role]}</span></div>
          <div><h1>${esc(signup ? (role === 'rider' ? 'สมัครเป็นไรเดอร์' : 'สมัครสมาชิก') : (opts.title || 'เข้าสู่ระบบ'))}</h1>
            ${opts.subtitle && !signup ? `<p>${esc(opts.subtitle)}</p>` : ''}
            ${signup && role === 'rider' ? '<p>ทีมงานจะตรวจสอบข้อมูลและอนุมัติก่อนเริ่มรับงาน</p>' : ''}</div>
          ${opts.signup ? `<div class="au-tabs" role="tablist"><button type="button" role="tab" data-mode="login" aria-selected="${!signup}">เข้าสู่ระบบ</button>
            <button type="button" role="tab" data-mode="signup" aria-selected="${signup}">สมัครใหม่</button></div>` : ''}
          ${msg ? `<div class="${kind === 'ok' ? 'au-ok' : 'au-err'}" role="alert">${esc(msg)}</div>` : ''}
          ${socialButtons(social)}
          ${signup ? `<label>ชื่อ-นามสกุล<input name="name" autocomplete="name" maxlength="60" required></label>` : ''}
          <label>${isAdmin ? 'ชื่อผู้ใช้' : 'เบอร์มือถือ'}<input name="phone" ${isAdmin ? 'autocomplete="username" value="admin"' : 'type="tel" inputmode="tel" autocomplete="tel" placeholder="08x xxx xxxx"'} required></label>
          <label>รหัสผ่าน<span class="au-pw"><input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" minlength="${signup ? 8 : 1}" required>
            <button type="button" data-toggle aria-label="แสดงรหัสผ่าน">แสดง</button></span></label>
          ${signup ? '<div class="au-fine" style="text-align:left; margin-top:-8px">อย่างน้อย 8 ตัวอักษร</div>' : ''}
          ${signup && role === 'rider' ? `<label>ทะเบียนรถจักรยานยนต์<input name="vehiclePlate" maxlength="20" placeholder="เช่น 1กข 1234" required></label>` : ''}
          <button class="au-submit" type="submit">${signup ? 'สมัคร' : 'เข้าสู่ระบบ'}</button>
          ${opts.dismissable ? '<button class="au-link" type="button" data-cancel>ไว้ทีหลัง</button>' : ''}
          ${opts.demo && !signup ? `<div class="au-demo">${opts.demo}</div>` : ''}
          <div class="au-fine">การเข้าสู่ระบบถือว่าคุณยอมรับเงื่อนไขการใช้งาน · <a href="/" style="color:inherit">หน้าแรก</a></div>
        </form>`;
        if (!social.length) wrap.querySelector(signup ? '[name=name]' : '[name=phone]')?.focus({ preventScroll: true });
      };
      wrap.addEventListener('click', (e) => {
        const t = e.target.closest('[data-mode]');
        if (t) { mode = t.dataset.mode; render(); return; }
        if (e.target.closest('[data-toggle]')) {
          const i = wrap.querySelector('[name=password]'), b = e.target.closest('[data-toggle]');
          i.type = i.type === 'password' ? 'text' : 'password'; b.textContent = i.type === 'password' ? 'แสดง' : 'ซ่อน';
          return;
        }
        if (e.target.closest('[data-cancel]') || (opts.dismissable && e.target === wrap)) { close(); reject(Object.assign(new Error('cancelled'), { cancelled: true })); }
      });
      wrap.addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = new FormData(e.target), btn = wrap.querySelector('.au-submit');
        const body = Object.fromEntries(f.entries());
        btn.disabled = true; btn.textContent = 'กำลังตรวจสอบ…';
        try {
          if (mode === 'signup') {
            const r = await call('/api/auth/signup', { ...body, role });
            if (r.pending) { mode = 'login'; render('สมัครเรียบร้อย! บัญชีของคุณกำลังรอทีมงานอนุมัติ เมื่ออนุมัติแล้วเข้าสู่ระบบด้วยเบอร์และรหัสผ่านนี้ได้เลย', 'ok'); return; }
          } else {
            await call('/api/auth/login', { ...body, role });
          }
          const who = await call(`/api/auth/me?role=${role}`);
          close(); resolve(who);
        } catch (err) {
          const keep = { phone: body.phone, name: body.name, vehiclePlate: body.vehiclePlate };
          render(ERR_TH[err.message] || 'เกิดข้อผิดพลาด ลองใหม่อีกครั้ง');
          for (const [k, v] of Object.entries(keep)) { const i = wrap.querySelector(`[name=${k}]`); if (i && v) i.value = v; }
          wrap.querySelector('[name=password]')?.focus();
        }
      });
      render();
    });
  }

  async function logout(role) { try { await call('/api/auth/logout', { role }); } catch {} }

  window.AuthUI = { me, require, logout, BRAND, socialProviders, ERR_TH };
})();
