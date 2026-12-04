// KizaiFlow 共通ログイン: /api/* が401を返したらパスワード入力を出し、通ったら同じリクエストを1回だけやり直す
(function () {
  const origFetch = window.fetch.bind(window);
  let pending = null;

  function urlOf(input) {
    try { return new URL(typeof input === 'string' ? input : input.url, location.href); } catch { return null; }
  }
  function needsAuthRetry(input) {
    const u = urlOf(input);
    return !!u && u.origin === location.origin && u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/auth/');
  }

  window.fetch = async function (input, init) {
    const retryInput = input instanceof Request ? input.clone() : input;
    const res = await origFetch(input, init);
    if (res.status !== 401 || !needsAuthRetry(retryInput)) return res;
    await ensureLogin();
    return origFetch(retryInput, init);
  };

  function ensureLogin() {
    if (!pending) pending = showLogin().finally(() => { pending = null; });
    return pending;
  }

  function showLogin() {
    return new Promise((resolve) => {
      const root = document.createElement('div');
      root.id = 'kfLogin';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(8,12,20,.96);display:flex;align-items:center;justify-content:center;padding:16px;font-family:sans-serif;color:#e2e8f0;';
      root.innerHTML =
        '<form id="kfLoginForm" style="background:#0d1220;border:1px solid #1a2340;border-radius:16px;padding:28px 24px;width:100%;max-width:360px;text-align:center;">' +
          '<div style="font-size:40px;margin-bottom:6px;">🔒</div>' +
          '<div style="font-size:18px;font-weight:bold;margin-bottom:4px;">KizaiFlow</div>' +
          '<div id="kfLoginOrg" style="font-size:13px;color:#8a97ad;margin-bottom:18px;">パスワードを入力してください</div>' +
          '<input id="kfLoginPw" type="password" autocomplete="current-password" placeholder="パスワード" ' +
            'style="width:100%;padding:14px;font-size:16px;border-radius:10px;border:1px solid #1a2340;background:#111827;color:#e2e8f0;box-sizing:border-box;">' +
          '<div id="kfLoginErr" style="min-height:20px;margin:8px 0;font-size:13px;color:#ef4444;"></div>' +
          '<button id="kfLoginBtn" type="submit" style="width:100%;padding:14px;font-size:16px;font-weight:bold;border:none;border-radius:10px;background:#3b82f6;color:#fff;cursor:pointer;">ログイン</button>' +
        '</form>';
      document.body.appendChild(root);

      const pw = root.querySelector('#kfLoginPw');
      const err = root.querySelector('#kfLoginErr');
      const btn = root.querySelector('#kfLoginBtn');
      pw.focus();

      origFetch('/api/auth/status').then(r => r.json()).then(s => {
        if (s && s.name) root.querySelector('#kfLoginOrg').textContent = s.name + ' のパスワードを入力してください';
      }).catch(() => {});

      root.querySelector('#kfLoginForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!pw.value) return;
        btn.disabled = true; btn.textContent = '確認中...'; err.textContent = '';
        try {
          const res = await origFetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: pw.value }),
          });
          if (res.ok) { root.remove(); resolve(); return; }
          err.textContent = res.status === 401 ? 'パスワードが違います'
            : res.status === 429 ? '試行回数が多すぎます。しばらくしてからやり直してください'
            : 'ログインできませんでした（' + res.status + '）';
        } catch {
          err.textContent = '通信に失敗しました';
        }
        btn.disabled = false; btn.textContent = 'ログイン';
        pw.select();
      });
    });
  }

  // 団体名: /api/auth/status は認証不要。[data-kf-org] に団体名を入れ、タブ名にも付ける
  let orgPromise = null;
  window.kfOrg = function () {
    if (!orgPromise) orgPromise = origFetch('/api/auth/status').then(r => (r.ok ? r.json() : null)).catch(() => null);
    return orgPromise;
  };
  const style = document.createElement('style');
  style.textContent = '.kf-org{display:inline-block;max-width:40vw;margin-left:10px;font-size:.8em;font-weight:normal;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:middle;}.kf-org:empty{display:none;}';
  document.head.appendChild(style);
  function applyOrg() {
    window.kfOrg().then(s => {
      if (!s || !s.name) return;
      document.querySelectorAll('[data-kf-org]').forEach(el => { el.textContent = s.name; });
      if (!document.title.startsWith(s.name)) document.title = s.name + ' - ' + document.title;
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', applyOrg);
  else applyOrg();
})();
