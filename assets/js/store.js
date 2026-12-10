/* ============================================================
   数据层：localStorage 本地留存 + 可选云端同步
   同步方式：① GitHub Gist（私有 Gist + PAT，纯前端可用）
             ② 自定义 REST 接口（GET 拉取 / PUT 推送 JSON）
   ============================================================ */
(function () {
  'use strict';

  /* 本地仓库升级到 v2：只存「您自己的数据」（待办/单词/灵感/阅读进度…）
     和「您手动新增的条目」；每日抓取的公共内容不再落本地——
     它本来就在云端、每次打开都会重新拉，存本地只是重复占地方，且会把浏览器撑爆。
     换新键名，让浏览器里那份旧的大副本自然作废（v1 仅在首次启动时一次性搬家，搬完即清）。 */
  const KEY = 'echo_workbench_v2';
  const LEGACY_KEY = 'echo_workbench_v1';
  const CFG = 'echo_workbench_sync';

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const today = () => new Date().toISOString().slice(0, 10);

  const DEFAULT = {
    v: 1,
    updatedAt: 0,
    profile: { name: 'Echo', role: 'FMCG · 感官研究 & CMI', avatar: '', motto: '把不可见的偏好，翻译成可执行的决策。' },
    news: [],
    insights: [],
    todos: [],
    logs: [],
    words: [],
    muses: [],
    sparks: [],
    english: { readIdx: 0, dlgIdx: 0, stamp: '', doneDays: [], status: {} },
    ui: { seeded: false }
  };

  function deepMerge(base, patch) {
    const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
    if (!patch || typeof patch !== 'object') return out;
    Object.keys(patch).forEach(k => {
      const b = out[k], p = patch[k];
      if (p && typeof p === 'object' && !Array.isArray(p) && b && typeof b === 'object' && !Array.isArray(b)) {
        out[k] = deepMerge(b, p);
      } else if (p !== undefined) {
        out[k] = p;
      }
    });
    return out;
  }

  /* 只保留「用户自有内容」：吃 feed 来的公共条目（没有 custom 标记）一律不入本地仓库。
     注意这里做浅拷贝，不深拷贝——避免每次保存时把几 MB 数组整体复制一遍。 */
  function privateOnly(s) {
    const src = s || {};
    const out = {};
    Object.keys(src).forEach(k => { out[k] = src[k]; });
    ['news', 'insights'].forEach(k => {
      const a = Array.isArray(src[k]) ? src[k] : [];
      out[k] = a.filter(x => x && x.custom);
    });
    return out;
  }

  /* 首次启动：把旧仓库(v1)里的私人数据搬到新仓库(v2)，公共大数组直接丢弃。
     搬家写成功之后才清掉旧键——旧键里那几 MB 正是撑爆浏览器的元凶。
     任何一步失败都不会删数据，最多是这次没搬成、下次启动再试。 */
  function migrateLegacy() {
    let old = null;
    try { old = localStorage.getItem(LEGACY_KEY); } catch (e) { return null; }
    if (!old) return null;
    let merged;
    try {
      merged = deepMerge(JSON.parse(JSON.stringify(DEFAULT)), privateOnly(JSON.parse(old)));
    } catch (e) {
      console.warn('旧本地数据读取失败，已跳过搬家', e);
      return null;
    }
    try {
      localStorage.setItem(KEY, JSON.stringify(privateOnly(merged)));
      localStorage.removeItem(LEGACY_KEY);
    } catch (e) {
      // 空间仍不够：先腾空旧仓库，再写新仓库
      try {
        localStorage.removeItem(LEGACY_KEY);
        localStorage.setItem(KEY, JSON.stringify(privateOnly(merged)));
      } catch (e2) { console.warn('本地搬家写入失败', e2); }
    }
    return merged;
  }

  let state = load();

  function load() {
    let raw = null;
    try { raw = localStorage.getItem(KEY); } catch (e) { raw = null; }
    if (!raw) {
      const migrated = migrateLegacy();
      if (migrated) return migrated;
      return JSON.parse(JSON.stringify(DEFAULT));
    }
    try {
      return deepMerge(JSON.parse(JSON.stringify(DEFAULT)), JSON.parse(raw));
    } catch (e) {
      console.warn('本地数据解析失败，已重置', e);
      return JSON.parse(JSON.stringify(DEFAULT));
    }
  }

  let saveTimer = null;
  function persist(silent) {
    state.updatedAt = Date.now();
    try {
      // 只写私人内容，公共 feed 不进本地仓库（这是这次根治的关键）
      localStorage.setItem(KEY, JSON.stringify(privateOnly(state)));
    } catch (e) {
      console.error('本地保存失败', e);
      window.dispatchEvent(new CustomEvent('store:error', { detail: '本地存储写入失败，可能空间已满' }));
      return;
    }
    if (!silent) window.dispatchEvent(new CustomEvent('store:change'));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => Sync.autoPush(), 2600);
  }

  /* -------------------- 同步配置 -------------------- */
  function loadCfg() {
    try {
      return Object.assign(
        { mode: 'off', gistId: '', token: '', url: '', header: '', auto: true, last: 0 },
        JSON.parse(localStorage.getItem(CFG) || '{}')
      );
    } catch (e) { return { mode: 'off', gistId: '', token: '', url: '', header: '', auto: true, last: 0 }; }
  }
  function saveCfg(c) { localStorage.setItem(CFG, JSON.stringify(c)); }

  /* 合并式同步：两端各自的新增/修改都不丢（数组按唯一键合并、冲突取 updatedAt 更新者） */
  function mergeState(local, remote) {
    const l = local || {}, r = remote || {};
    const out = JSON.parse(JSON.stringify(l));
    const arrKeys = ['words', 'todos', 'logs', 'muses', 'sparks', 'news', 'insights'];
    arrKeys.forEach(k => {
      const la = Array.isArray(l[k]) ? l[k] : [];
      // 公共内容不参与云端合并：news/insights 只合并用户手动新增(custom)的条目，
      // 避免另一台设备把旧的一大包 feed 灌回来、覆盖掉当前最新内容。
      const ra = (Array.isArray(r[k]) ? r[k] : []).filter(x => x && ((k !== 'news' && k !== 'insights') || x.custom));
      const keyOf = k === 'words' ? (x => String(x.w || '').toLowerCase()) : (x => x.id);
      const map = new Map();
      la.forEach(x => { if (keyOf(x)) map.set(keyOf(x), x); });
      ra.forEach(x => {
        if (!keyOf(x)) return;
        const ex = map.get(keyOf(x));
        if (!ex || ((x.updatedAt || 0) > (ex.updatedAt || 0))) map.set(keyOf(x), x);
      });
      out[k] = Array.from(map.values());
    });
    const le = l.english || {}, re = r.english || {};
    const st = Object.assign({}, re.status || {});
    Object.keys(le.status || {}).forEach(id => { const a = le.status[id], b = st[id]; if (!b || (a.at || 0) > (b.at || 0)) st[id] = a; });
    out.english = {
      readIdx: le.readIdx || 0,
      dlgIdx: le.dlgIdx || 0,
      stamp: le.stamp || re.stamp || '',
      doneDays: Array.from(new Set([].concat(le.doneDays || [], re.doneDays || []))),
      status: st
    };
    return out;
  }

  const Sync = {
    get cfg() { return loadCfg(); },
    set cfg(c) { saveCfg(c); },

    status(s, msg) { window.dispatchEvent(new CustomEvent('sync:status', { detail: { s, msg } })); },

    async fetchRemote(c) {
      let text = '';
      if (c.mode === 'gist') {
        if (!c.gistId) throw new Error('缺少 Gist ID');
        const h = { 'Accept': 'application/vnd.github+json' };
        if (c.token) h['Authorization'] = 'Bearer ' + c.token;
        const r = await fetch('https://api.github.com/gists/' + c.gistId + '?t=' + Date.now(), { headers: h });
        if (!r.ok) throw new Error('Gist 返回 ' + r.status);
        const j = await r.json();
        const f = j.files && j.files['echo-workbench.json'];
        if (!f) throw new Error('Gist 中没有 echo-workbench.json');
        text = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
      } else {
        if (!c.url) throw new Error('缺少接口地址');
        const h = {};
        if (c.header) { const i = c.header.indexOf(':'); if (i > 0) h[c.header.slice(0, i).trim()] = c.header.slice(i + 1).trim(); }
        const r = await fetch(c.url + (c.url.includes('?') ? '&' : '?') + 't=' + Date.now(), { headers: h });
        if (!r.ok) throw new Error('接口返回 ' + r.status);
        text = await r.text();
      }
      const remote = JSON.parse(text);
      if (!remote || typeof remote !== 'object') throw new Error('云端数据格式不正确');
      return remote;
    },

    async push() {
      const c = loadCfg();
      if (c.mode === 'off') { this.status('off', '未开启云同步'); return false; }
      this.status('busy', '正在上传…');
      try {
        let remote = null;
        try { remote = await this.fetchRemote(c); } catch (e) { /* 云端不存在或读取失败：直接上传本地 */ }
        // 上传也只带私人数据：Gist 里不再传那几 MB 公共内容
        const payload = JSON.stringify(privateOnly(remote ? mergeState(state, remote) : state));
        if (c.mode === 'gist') {
          if (!c.gistId || !c.token) throw new Error('缺少 Gist ID 或 Token');
          const r = await fetch('https://api.github.com/gists/' + c.gistId, {
            method: 'PATCH',
            headers: {
              'Authorization': 'Bearer ' + c.token,
              'Accept': 'application/vnd.github+json',
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ files: { 'echo-workbench.json': { content: payload } } })
          });
          if (!r.ok) throw new Error('Gist 返回 ' + r.status);
        } else {
          if (!c.url) throw new Error('缺少接口地址');
          const h = { 'Content-Type': 'application/json' };
          if (c.header) { const i = c.header.indexOf(':'); if (i > 0) h[c.header.slice(0, i).trim()] = c.header.slice(i + 1).trim(); }
          const r = await fetch(c.url, { method: 'PUT', headers: h, body: payload });
          if (!r.ok) throw new Error('接口返回 ' + r.status);
        }
        const n = loadCfg(); n.last = Date.now(); saveCfg(n);
        this.status('ok', '已同步 · ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
        return true;
      } catch (e) {
        this.status('warn', '同步失败：' + e.message);
        return false;
      }
    },

    async pull(force) {
      const c = loadCfg();
      if (c.mode === 'off') { this.status('off', '未开启云同步'); return false; }
      this.status('busy', '正在拉取…');
      try {
        const remote = await this.fetchRemote(c);
        if (!force && (remote.updatedAt || 0) < (state.updatedAt || 0)) {
          // 本地比云端新：无需拉取。这是正常状态，不应当作故障报警（避免每次刷新弹“同步异常”）。
          this.status('ok', '本地已是最新（云端较旧，已跳过拉取）');
          return false;
        }
        state = mergeState(state, remote);
        try { localStorage.setItem(KEY, JSON.stringify(privateOnly(state))); } catch (e) { /* 空间不足就跳过，下次保存再试 */ }
        window.dispatchEvent(new CustomEvent('store:change'));
        const n = loadCfg(); n.last = Date.now(); saveCfg(n);
        this.status('ok', '已拉取云端数据');
        return true;
      } catch (e) {
        this.status('warn', '拉取失败：' + e.message);
        return false;
      }
    },

    autoPush() {
      const c = loadCfg();
      if (c.mode !== 'off' && c.auto) this.push();
    }
  };

  /* -------------------- 对外 API -------------------- */
  window.Store = {
    uid, today,
    get s() { return state; },
    save: persist,

    /** 通用集合操作：list = 'news'|'insights'|'todos'|'words'|'muses'|'sparks' */
    add(list, obj, toTop) {
      const item = Object.assign({ id: uid(), createdAt: Date.now() }, obj);
      if (toTop === false) state[list].push(item); else state[list].unshift(item);
      persist();
      return item;
    },
    update(list, id, patch) {
      const i = state[list].findIndex(x => x.id === id);
      if (i < 0) return null;
      state[list][i] = Object.assign({}, state[list][i], patch, { updatedAt: Date.now() });
      persist();
      return state[list][i];
    },
    remove(list, id) {
      const n = state[list].length;
      state[list] = state[list].filter(x => x.id !== id);
      if (state[list].length !== n) persist();
    },
    find(list, id) { return state[list].find(x => x.id === id) || null; },

    reset() {
      state = JSON.parse(JSON.stringify(DEFAULT));
      persist();
    },

    exportFile() {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'Echo工作台-备份-' + today() + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    },

    importFile(file) {
      return new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => {
          try {
            const j = JSON.parse(fr.result);
            state = deepMerge(JSON.parse(JSON.stringify(DEFAULT)), j);
            persist();
            res(true);
          } catch (e) { rej(e); }
        };
        fr.onerror = () => rej(new Error('文件读取失败'));
        fr.readAsText(file);
      });
    },

    Sync
  };

  /* 跨标签页同步 */
  window.addEventListener('storage', e => {
    if (e.key === KEY && e.newValue) {
      try {
        // 别的标签页只可能改到私人数据；当前页已拉到的公共内容不能被冲掉
        const keepN = (state.news || []).filter(x => x && !x.custom);
        const keepI = (state.insights || []).filter(x => x && !x.custom);
        state = deepMerge(JSON.parse(JSON.stringify(DEFAULT)), JSON.parse(e.newValue));
        state.news = keepN.concat(state.news || []);
        state.insights = keepI.concat(state.insights || []);
        window.dispatchEvent(new CustomEvent('store:change'));
      } catch (err) { /* ignore */ }
    }
  });
})();
