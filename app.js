/* MDB — Markdown viewer for GitHub repos. No build step, no framework. */
(() => {
  'use strict';

  const API = 'https://api.github.com';
  const MERMAID_URL = 'https://cdn.jsdelivr.net/npm/mermaid@12.3.0/dist/mermaid.esm.min.mjs';
  const MD_RE = /\.(md|markdown|mdx|mdown|mkd|mkdn)$/i;
  const IMG_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i;
  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------------- storage ---------------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('mdb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('mdb.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
  };

  const prefs = Object.assign({ scale: 1, lines: true, wrap: false, mdOnly: true, mode: 'preview', sidebar: true }, store.get('prefs', {}));
  const savePrefs = () => store.set('prefs', prefs);

  const state = {
    token: store.get('token', ''),
    repo: null,          // { owner, name, full, private, defaultBranch }
    ref: null,           // branch / tag name
    commit: null,        // resolved commit sha
    branches: [],
    tree: [],            // [{ path, type: 'blob'|'tree', sha, size }]
    byPath: new Map(),
    open: new Set(),     // expanded dirs
    path: null,          // current file
    text: null,          // current file text
    blobSha: null,
    userRepos: null,
    hiddenAt: 0,
  };
  const blobCache = new Map();  // sha -> text
  const objectUrls = [];

  /* ---------------- GitHub API ---------------- */
  class GhError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

  async function gh(path, { accept = 'application/vnd.github+json', as = 'json' } = {}) {
    const headers = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    let res;
    try {
      res = await fetch(API + path, { headers, cache: 'no-store' });
    } catch (e) {
      throw new GhError('Network error — are you offline?', 0);
    }
    const rem = res.headers.get('x-ratelimit-remaining');
    if (rem != null) $('#rate').textContent = `API calls left this hour: ${rem}`;
    if (!res.ok) {
      let msg = `GitHub returned ${res.status}`;
      if (res.status === 401) msg = 'Your GitHub token was rejected. Update it in Settings.';
      else if (res.status === 404) msg = state.token
        ? 'Not found. Check the name, and that your token has access to this repository.'
        : 'Not found. Private repositories need a GitHub token (Settings).';
      else if ((res.status === 403 || res.status === 429) && rem === '0') {
        const reset = new Date(+res.headers.get('x-ratelimit-reset') * 1000);
        msg = `GitHub rate limit reached. Resets at ${reset.toLocaleTimeString()}.` + (state.token ? '' : ' Adding a token raises the limit.');
      }
      throw new GhError(msg, res.status);
    }
    if (as === 'text') return res.text();
    if (as === 'blob') return res.blob();
    return res.json();
  }

  const repoPath = () => `/repos/${state.repo.owner}/${state.repo.name}`;

  async function resolveCommit(ref) {
    try {
      const r = await gh(`${repoPath()}/git/ref/heads/${ref.split('/').map(encodeURIComponent).join('/')}`);
      if (r && r.object && r.object.type === 'commit') return r.object.sha;
    } catch (e) { if (e.status !== 404) throw e; }
    const c = await gh(`${repoPath()}/commits/${encodeURIComponent(ref)}`);
    return c.sha;
  }

  async function getBlob(sha) {
    if (blobCache.has(sha)) return blobCache.get(sha);
    const text = await gh(`${repoPath()}/git/blobs/${sha}`, { accept: 'application/vnd.github.raw', as: 'text' });
    blobCache.set(sha, text);
    return text;
  }

  async function getBlobUrl(sha, path) {
    const blob = await gh(`${repoPath()}/git/blobs/${sha}`, { accept: 'application/vnd.github.raw', as: 'blob' });
    const ext = (path.split('.').pop() || '').toLowerCase();
    const typed = new Blob([blob], { type: MIME[ext] || blob.type });
    const url = URL.createObjectURL(typed);
    objectUrls.push(url);
    return url;
  }

  /* ---------------- routing ---------------- */
  function parseHash() {
    const p = new URLSearchParams(location.hash.replace(/^#/, ''));
    return { repo: p.get('repo'), ref: p.get('ref'), path: p.get('path'), anchor: p.get('h') };
  }
  function hashFor(path, anchor) {
    const p = new URLSearchParams();
    p.set('repo', state.repo.full);
    if (state.ref) p.set('ref', state.ref);
    if (path) p.set('path', path);
    if (anchor) p.set('h', anchor);
    return '#' + p.toString().replace(/%2F/g, '/');
  }
  function setHash(path, replace) {
    const h = hashFor(path);
    if (location.hash === h) return;
    if (replace) history.replaceState(null, '', h); else history.pushState(null, '', h);
  }

  /* ---------------- UI helpers ---------------- */
  let toastTimer;
  function toast(msg, ms = 2400) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }
  const isNarrow = () => matchMedia('(max-width: 899px)').matches;
  function setSidebar(open) {
    $('#app').classList.toggle('sidebar-open', open);
    if (!isNarrow()) { prefs.sidebar = open; savePrefs(); }
  }
  function applyPrefs() {
    document.documentElement.style.setProperty('--scale', prefs.scale);
    document.body.classList.toggle('no-lines', !prefs.lines);
    document.body.classList.toggle('wrap-code', prefs.wrap);
    $('#btn-mdonly').classList.toggle('active', prefs.mdOnly);
    $$('#mode-seg button').forEach(b => b.classList.toggle('active', b.dataset.mode === prefs.mode));
  }

  const ICONS = {
    chev: '<svg class="chev" viewBox="0 0 24 24"><polyline points="9 6 15 12 9 18"/></svg>',
    dir: '<svg class="ic" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    file: '<svg class="ic" viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 3 14 8 19 8"/></svg>',
    md: '<svg class="ic" viewBox="0 0 24 24"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M6 15V9l2.5 3L11 9v6M15.5 9v6m0 0l-2-2m2 2l2-2"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>',
  };
  const ALERT_ICONS = {
    note: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/><circle cx="12" cy="8" r=".6"/></svg>',
    tip: '<svg viewBox="0 0 24 24"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"/></svg>',
    important: '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="7" x2="12" y2="11"/><circle cx="12" cy="14" r=".6"/></svg>',
    warning: '<svg viewBox="0 0 24 24"><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><circle cx="12" cy="17" r=".6"/></svg>',
    caution: '<svg viewBox="0 0 24 24"><polygon points="7.9 2 16.1 2 22 7.9 22 16.1 16.1 22 7.9 22 2 16.1 2 7.9"/><line x1="12" y1="8" x2="12" y2="12"/><circle cx="12" cy="16" r=".6"/></svg>',
  };

  /* ---------------- code highlighting ---------------- */
  hljs.configure({ ignoreUnescapedHTML: true });
  const ALIASES = {
    javascript: ['jsx', 'mjs', 'cjs', 'node'], typescript: ['tsx', 'mts', 'cts'], bash: ['console', 'sh', 'zsh', 'shellsession', 'env', 'dotenv'],
    json: ['jsonc', 'json5', 'ipynb', 'geojson'], ini: ['toml', 'cfg', 'conf', 'properties', 'editorconfig'], xml: ['vue', 'svelte', 'astro', 'svg', 'plist', 'xhtml'],
    plaintext: ['text', 'txt', 'plain', 'log', 'gitignore', 'dockerignore', 'lock'], yaml: ['yml'], python: ['pyi', 'pyw'], cpp: ['hpp', 'cc', 'hh', 'cxx'],
    c: ['h'], markdown: ['md', 'mdx', 'markdown', 'mdown', 'mkd'], csharp: ['cs'], ruby: ['rb', 'gemspec'], dockerfile: ['containerfile'],
  };
  for (const [lang, al] of Object.entries(ALIASES)) if (hljs.getLanguage(lang)) hljs.registerAliases(al, { languageName: lang });

  const LANG_DOT = {
    javascript: '#f1e05a', typescript: '#3178c6', python: '#3572a5', rust: '#dea584', go: '#00add8', java: '#b07219', kotlin: '#a97bff',
    swift: '#f05138', ruby: '#cc342d', php: '#777bb4', c: '#8b949e', cpp: '#f34b7d', csharp: '#178600', bash: '#89e051', shell: '#89e051',
    json: '#cbcb41', yaml: '#cb171e', xml: '#e34c26', css: '#663399', scss: '#c6538c', sql: '#e38c00', markdown: '#58a6ff', diff: '#3fb950',
    dockerfile: '#384d54', lua: '#000080', r: '#198ce7', dart: '#00b4ab', elixir: '#6e4a7e', haskell: '#5e5086', scala: '#c22d40',
  };

  function langFor(lang) {
    if (!lang) return null;
    const l = lang.toLowerCase();
    const def = hljs.getLanguage(l);
    if (!def) return null;
    // normalise to canonical name for labels & colours
    for (const name of hljs.listLanguages()) if (hljs.getLanguage(name) === def) return name;
    return l;
  }

  function langForPath(path) {
    const base = path.split('/').pop();
    const lower = base.toLowerCase();
    if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile';
    if (lower === 'makefile' || lower === 'gnumakefile') return 'makefile';
    if (lower.startsWith('.env')) return 'bash';
    if (/^\.(bash|zsh)rc$|^\.profile$/.test(lower)) return 'bash';
    if (!base.includes('.')) return 'plaintext';
    return langFor(lower.split('.').pop()) || 'plaintext';
  }

  function highlight(code, lang) {
    if (code.length > 400000 || !lang || lang === 'plaintext') return esc(code);
    try { return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; }
    catch { return esc(code); }
  }

  // Raw Markdown: highlight prose as Markdown, but fenced code in its own language.
  function highlightRawMarkdown(text) {
    if (text.length > 400000) return esc(text);
    const lines = text.split('\n');
    let out = [], prose = [], fence = null, body = [];
    const flushProse = () => { if (prose.length) { out.push(highlight(prose.join('\n'), 'markdown')); prose = []; } };
    for (const line of lines) {
      if (!fence) {
        const m = line.match(/^(\s{0,3})(`{3,}|~{3,})\s*([\w+#.-]*)/);
        if (m) {
          flushProse();
          fence = { marker: m[2], lang: langFor(m[3]) || 'plaintext' };
          out.push('<span class="hljs-fence">' + esc(line) + '</span>');
        } else prose.push(line);
      } else if (line.trim().startsWith(fence.marker[0].repeat(fence.marker.length)) && /^\s*([`~])\1{2,}\s*$/.test(line)) {
        if (body.length) out.push(highlight(body.join('\n'), fence.lang));
        out.push('<span class="hljs-fence">' + esc(line) + '</span>');
        fence = null; body = [];
      } else body.push(line);
    }
    if (fence && body.length) out.push(highlight(body.join('\n'), fence.lang));
    flushProse();
    return out.join('\n');
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch {
      const ta = el('textarea'); ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch { /* noop */ }
      ta.remove(); return ok;
    }
  }

  function codeBlock(code, lang, { label, file = false } = {}) {
    const text = code.replace(/\n$/, '');
    const canon = langFor(lang);
    const wrap = el('div', 'code-block' + (file ? ' file-view' : ''));
    const head = el('div', 'code-head');
    const lbl = el('span', 'lang', label || canon || lang || 'text');
    lbl.style.setProperty('--dot', LANG_DOT[canon] || 'var(--faint)');
    const btn = el('button', 'copy-btn'); btn.type = 'button';
    btn.innerHTML = ICONS.copy + '<span>Copy</span>';
    btn.addEventListener('click', async () => {
      if (await copyText(text)) {
        btn.classList.add('done'); btn.innerHTML = ICONS.check + '<span>Copied</span>';
        setTimeout(() => { btn.classList.remove('done'); btn.innerHTML = ICONS.copy + '<span>Copy</span>'; }, 1600);
      } else toast('Copy failed');
    });
    head.append(lbl, btn);
    const body = el('div', 'code-body');
    const lines = text.split('\n').length;
    if (file || lines > 1) {
      const g = el('div', 'gutter');
      g.textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
      body.append(g);
    }
    const pre = el('pre'); const c = el('code', 'hljs');
    c.innerHTML = highlight(text, canon);
    pre.append(c); body.append(pre);
    wrap.append(head, body);
    return wrap;
  }

  /* ---------------- mermaid (lazy) ---------------- */
  let mermaidP = null;
  function loadMermaid() {
    if (!mermaidP) {
      mermaidP = import(MERMAID_URL).then(m => {
        const mm = m.default;
        mm.initialize({
          startOnLoad: false, theme: 'base', darkMode: true, securityLevel: 'strict', fontFamily: 'inherit',
          themeVariables: { darkMode: true, background: '#161b22', mainBkg: '#1c2a3d', primaryColor: '#1c2a3d', primaryTextColor: '#e6edf3', primaryBorderColor: '#58a6ff', secondaryColor: '#2a2340', secondaryBorderColor: '#a371f7', tertiaryColor: '#1f2630', tertiaryBorderColor: '#3fb950', lineColor: '#8b96a5', textColor: '#d6dde6', nodeTextColor: '#e6edf3', clusterBkg: '#121821', clusterBorder: '#353e4a', edgeLabelBackground: '#161b22', noteBkgColor: '#2b2513', noteTextColor: '#e6edf3', noteBorderColor: '#d29922', actorBkg: '#1c2a3d', actorBorder: '#58a6ff', actorTextColor: '#e6edf3', signalColor: '#d6dde6', signalTextColor: '#d6dde6', fontSize: '15px' },
        });
        return mm;
      }).catch(e => { mermaidP = null; throw e; });
    }
    return mermaidP;
  }
  let mermaidSeq = 0;
  async function renderMermaid(nodes) {
    if (!nodes.length) return;
    let mm;
    try { mm = await loadMermaid(); }
    catch { nodes.forEach(n => n.replaceWith(codeBlock(n.dataset.src, 'plaintext', { label: 'mermaid (offline — diagram unavailable)' }))); return; }
    for (const n of nodes) {
      if (!n.isConnected) continue;
      try {
        const { svg } = await mm.render('mmd-' + (++mermaidSeq), n.dataset.src);
        n.innerHTML = svg;
        // give the diagram its natural size; CSS scales it down on wide screens, phones scroll it
        const s = n.querySelector('svg'), mw = s && parseFloat(s.style.maxWidth);
        if (mw) { s.style.width = mw + 'px'; s.style.maxWidth = ''; s.removeAttribute('height'); }
      } catch (e) {
        const cb = codeBlock(n.dataset.src, 'plaintext', { label: 'mermaid — syntax error' });
        n.replaceWith(cb);
      }
    }
  }

  /* ---------------- markdown rendering ---------------- */
  const dirOf = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  function resolvePath(base, rel) {
    rel = rel.split('#')[0].split('?')[0];
    try { rel = decodeURIComponent(rel); } catch { /* keep */ }
    const parts = rel.startsWith('/') ? [] : (base ? base.split('/') : []);
    for (const seg of rel.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.join('/');
  }

  function slugify(text) {
    return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
  }

  function parseFrontMatter(text) {
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
    if (!m) return { fm: null, body: text };
    return { fm: m[1], body: text.slice(m[0].length) };
  }

  function frontMatterNode(fm) {
    const lines = fm.split(/\r?\n/).filter(l => l.trim());
    const simple = lines.every(l => /^[\w.-]+:(\s.*)?$/.test(l));
    if (!simple) {
      const cb = codeBlock(fm, 'yaml', { label: 'front matter' });
      cb.classList.add('frontmatter-code');
      return cb;
    }
    const box = el('div', 'frontmatter');
    box.append(el('div', 'fm-head', 'Front matter'));
    const t = el('table');
    for (const l of lines) {
      const i = l.indexOf(':');
      const tr = el('tr');
      tr.append(el('td', null, l.slice(0, i)), el('td', null, l.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, '$2')));
      t.append(tr);
    }
    box.append(t);
    return box;
  }

  function renderMarkdown(target, text, path) {
    const { fm, body } = parseFrontMatter(text);
    const html = marked.parse(body, { gfm: true, breaks: false });
    target.innerHTML = DOMPurify.sanitize(html, { ADD_ATTR: ['align'], FORBID_TAGS: ['style'] });

    // headings: ids + anchors
    const seen = new Map();
    $$('h1,h2,h3,h4,h5,h6', target).forEach(h => {
      let s = slugify(h.textContent) || 'section';
      const n = seen.get(s) || 0; seen.set(s, n + 1);
      if (n) s += '-' + n;
      h.id = s;
      const a = el('a', 'anchor', '#'); a.href = '#'; a.dataset.anchor = s; a.setAttribute('aria-hidden', 'true');
      h.prepend(a);
    });

    // code blocks + mermaid
    const mermaids = [];
    $$('pre > code', target).forEach(code => {
      const pre = code.parentElement;
      const m = (code.className || '').match(/language-([\w+#.-]+)/);
      const lang = m ? m[1] : '';
      if (lang.toLowerCase() === 'mermaid') {
        const w = el('div', 'mermaid-wrap'); w.dataset.src = code.textContent;
        w.innerHTML = '<div class="loading">Rendering diagram…</div>';
        pre.replaceWith(w); mermaids.push(w);
      } else {
        pre.replaceWith(codeBlock(code.textContent, lang, { label: lang || undefined }));
      }
    });

    // task lists
    $$('li > input[type=checkbox]', target).forEach(i => { i.parentElement.classList.add('task'); i.disabled = true; });
    $$('li > p:first-child > input[type=checkbox]', target).forEach(i => { i.closest('li').classList.add('task'); i.disabled = true; });

    // GitHub alerts
    $$('blockquote', target).forEach(bq => {
      const p = bq.firstElementChild;
      if (!p || p.tagName !== 'P') return;
      const m = p.innerHTML.match(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(<br>)?\s*/i);
      if (!m) return;
      const kind = m[1].toLowerCase();
      p.innerHTML = p.innerHTML.slice(m[0].length);
      if (!p.innerHTML.trim()) p.remove();
      bq.className = 'alert alert-' + kind;
      const title = el('div', 'alert-title');
      title.innerHTML = ALERT_ICONS[kind] + '<span>' + kind[0].toUpperCase() + kind.slice(1) + '</span>';
      bq.prepend(title);
    });

    // links
    const base = dirOf(path);
    $$('a[href]', target).forEach(a => {
      if (a.classList.contains('anchor')) return;
      const href = a.getAttribute('href');
      if (href.startsWith('#')) { a.dataset.anchor = slugify(decodeURIComponent(href.slice(1))) || href.slice(1); return; }
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) {
        a.target = '_blank'; a.rel = 'noopener noreferrer'; return;
      }
      const resolved = resolvePath(base, href);
      const anchor = href.includes('#') ? href.split('#')[1] : null;
      const entry = state.byPath.get(resolved) || state.byPath.get(resolved.replace(/\/$/, ''));
      if (entry && entry.type === 'blob') { a.href = hashFor(resolved, anchor); }
      else if (entry && entry.type === 'tree') {
        const readme = findReadme(resolved);
        a.href = readme ? hashFor(readme) : '#'; if (!readme) a.dataset.dir = resolved;
      } else {
        a.href = `https://github.com/${state.repo.full}/blob/${state.ref}/${resolved}`;
        a.target = '_blank'; a.rel = 'noopener noreferrer';
      }
    });

    // images (relative paths come from the repo, possibly private)
    $$('img[src]', target).forEach(img => {
      const src = img.getAttribute('src');
      img.loading = 'lazy';
      if (/^(https?:|data:)/i.test(src)) return;
      const resolved = resolvePath(base, src);
      const entry = state.byPath.get(resolved);
      img.removeAttribute('src');
      if (entry) getBlobUrl(entry.sha, resolved).then(u => { img.src = u; }).catch(() => { img.alt = img.alt || resolved; });
      else img.alt = (img.alt || '') + ' (missing: ' + resolved + ')';
    });

    if (fm) target.prepend(frontMatterNode(fm));
    renderMermaid(mermaids);
  }

  /* ---------------- file view ---------------- */
  function releaseObjectUrls() { while (objectUrls.length) URL.revokeObjectURL(objectUrls.pop()); }

  function showEmpty() {
    const c = $('#content'); c.classList.remove('wide');
    c.innerHTML = `<div class="empty">
      <img class="logo" src="icons/icon.svg" alt="">
      <h2>Markdown, from your repos</h2>
      <p>Open a GitHub repository to browse its Markdown files with code highlighting, diagrams and a raw view.</p>
      <button class="btn primary" id="empty-open">Open a repository</button>
      ${state.token ? '' : '<p style="font-size:13px;margin-top:18px">For private repos, add a GitHub token in <a href="#" id="empty-settings">Settings</a>.</p>'}
    </div>`;
    $('#empty-open').onclick = openRepoDialog;
    const s = $('#empty-settings'); if (s) s.onclick = e => { e.preventDefault(); openSettings(); };
    $('#crumbs').innerHTML = '';
  }

  function renderCrumbs() {
    const c = $('#crumbs'); c.innerHTML = '';
    const add = (label, onClick, cls) => {
      const a = el('a', cls, label); a.href = '#';
      a.onclick = e => { e.preventDefault(); onClick && onClick(); };
      c.append(a);
    };
    add(state.repo.name, () => { const r = findReadme(''); if (r) navigate(r); });
    if (!state.path) return;
    const parts = state.path.split('/');
    parts.forEach((p, i) => {
      c.append(el('span', 'sep', '/'));
      const sub = parts.slice(0, i + 1).join('/');
      if (i === parts.length - 1) c.append(el('span', 'cur', p));
      else add(p, () => { expandTo(sub, true); setSidebar(true); });
    });
    if (state.text != null) {
      const lines = state.text.split('\n').length;
      const kb = new Blob([state.text]).size / 1024;
      c.append(el('span', 'meta', `${lines.toLocaleString()} lines · ${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`));
    }
  }

  function renderCurrent({ keepScroll = false, anchor = null } = {}) {
    const scroller = $('#content-scroll');
    const ratio = scroller.scrollHeight > scroller.clientHeight ? scroller.scrollTop / (scroller.scrollHeight - scroller.clientHeight) : 0;
    const prevTop = scroller.scrollTop;
    const c = $('#content');
    releaseObjectUrls();
    const path = state.path, text = state.text;
    const isMd = MD_RE.test(path);
    $('#mode-seg').style.opacity = isMd ? '' : '.4';

    if (IMG_RE.test(path)) {
      c.classList.remove('wide'); c.innerHTML = '<div class="img-view"><img alt=""></div>';
      getBlobUrl(state.blobSha, path).then(u => { $('.img-view img', c).src = u; });
    } else if (text != null && text.includes('\u0000')) {
      c.classList.remove('wide'); c.innerHTML = '<div class="empty"><h2>Binary file</h2><p>This file can’t be displayed as text.</p></div>';
    } else if (isMd && prefs.mode === 'preview') {
      c.classList.remove('wide');
      renderMarkdown(c, text, path);
    } else {
      c.classList.add('wide'); c.innerHTML = '';
      const cb = codeBlock(text, isMd ? 'markdown' : langForPath(path), { label: path.split('/').pop(), file: true });
      if (isMd) $('code', cb).innerHTML = highlightRawMarkdown(text.replace(/\n$/, ''));
      c.append(cb);
    }
    renderCrumbs();

    requestAnimationFrame(() => {
      if (anchor) scrollToAnchor(anchor);
      else if (keepScroll === 'same') scroller.scrollTop = prevTop;
      else if (keepScroll) scroller.scrollTop = ratio * (scroller.scrollHeight - scroller.clientHeight);
      else scroller.scrollTop = 0;
    });
  }

  function scrollToAnchor(a) {
    const t = document.getElementById(a) || document.getElementById(slugify(a));
    if (t) t.scrollIntoView({ block: 'start' });
  }

  let openSeq = 0;
  async function openFile(path, { anchor = null, silent = false } = {}) {
    const entry = state.byPath.get(path);
    if (!entry || entry.type !== 'blob') { toast('File not found on this branch'); return; }
    const seq = ++openSeq;
    const same = path === state.path && entry.sha === state.blobSha;
    if (same && silent) return;
    const sameFile = path === state.path;
    state.path = path;
    markActive();
    if (!silent && !blobCache.has(entry.sha)) $('#content').innerHTML = '<div class="loading">Loading…</div>';
    try {
      const text = IMG_RE.test(path) ? '' : await getBlob(entry.sha);
      if (seq !== openSeq) return;
      state.text = text; state.blobSha = entry.sha;
      store.set('last', { repo: state.repo.full, ref: state.ref, path });
      renderCurrent({ keepScroll: sameFile ? 'same' : false, anchor });
      if (silent && sameFile) toast('Updated');
    } catch (e) {
      if (seq !== openSeq) return;
      $('#content').classList.remove('wide');
      $('#content').innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
    }
  }

  function navigate(path, anchor) {
    setHash(path);
    openFile(path, { anchor });
    if (isNarrow()) setSidebar(false);
  }

  /* ---------------- tree ---------------- */
  function findReadme(dir) {
    const pre = dir ? dir + '/' : '';
    for (const n of ['README.md', 'readme.md', 'Readme.md', 'README.markdown', 'index.md', 'README.mdx']) if (state.byPath.has(pre + n)) return pre + n;
    const md = state.tree.find(e => e.type === 'blob' && dirOf(e.path) === dir && MD_RE.test(e.path));
    return md ? md.path : null;
  }

  function buildHierarchy() {
    const root = { name: '', path: '', dirs: new Map(), files: [] };
    for (const e of state.tree) {
      if (e.type !== 'blob') continue;
      if (prefs.mdOnly && !MD_RE.test(e.path)) continue;
      const parts = e.path.split('/');
      let node = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const p = parts.slice(0, i + 1).join('/');
        if (!node.dirs.has(parts[i])) node.dirs.set(parts[i], { name: parts[i], path: p, dirs: new Map(), files: [] });
        node = node.dirs.get(parts[i]);
      }
      node.files.push(e);
    }
    return root;
  }

  let hierarchy = null;
  function renderTree() {
    const tree = $('#tree'); tree.innerHTML = '';
    if (!state.repo) { tree.innerHTML = '<div class="tree-empty">No repository open.</div>'; return; }
    const q = $('#filter').value.trim().toLowerCase();
    if (q) return renderFiltered(q);
    hierarchy = buildHierarchy();
    if (!hierarchy.files.length && !hierarchy.dirs.size) {
      tree.innerHTML = `<div class="tree-empty">${prefs.mdOnly ? 'No Markdown files on this branch. Tap “.md only” to show all files.' : 'This branch is empty.'}</div>`;
      return;
    }
    renderDir(hierarchy, tree, 0);
    markActive();
    updateFoot();
  }

  const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
  function renderDir(node, container, depth) {
    const dirs = [...node.dirs.values()].sort((a, b) => cmp(a.name, b.name));
    const files = node.files.slice().sort((a, b) => cmp(a.path.split('/').pop(), b.path.split('/').pop()));
    for (const d of dirs) {
      // collapse single-child chains like a/b/c into one row
      let disp = d, label = d.name;
      while (disp.dirs.size === 1 && !disp.files.length) { disp = [...disp.dirs.values()][0]; label += '/' + disp.name; }
      const row = el('div', 'node dir'); row.style.paddingLeft = (8 + depth * 14) + 'px';
      row.dataset.dir = disp.path;
      row.innerHTML = ICONS.chev + ICONS.dir; row.append(el('span', 'name', label));
      const kids = el('div', 'children');
      const open = state.open.has(disp.path);
      const fill = () => { if (!kids.dataset.filled) { renderDir(disp, kids, depth + 1); kids.dataset.filled = '1'; markActive(); } };
      if (open) { row.classList.add('open'); kids.classList.add('open'); fill(); }
      row.onclick = () => {
        const isOpen = !row.classList.contains('open');
        row.classList.toggle('open', isOpen); kids.classList.toggle('open', isOpen);
        if (isOpen) { state.open.add(disp.path); fill(); } else state.open.delete(disp.path);
      };
      container.append(row, kids);
    }
    for (const f of files) container.append(fileRow(f, depth));
  }

  function fileRow(f, depth, hint, q) {
    const name = f.path.split('/').pop();
    const md = MD_RE.test(name);
    const row = el('div', 'node file' + (md ? ' md' : ''));
    row.style.paddingLeft = (8 + depth * 14 + (hint == null ? 20 : 0)) + 'px';
    row.dataset.path = f.path;
    row.innerHTML = md ? ICONS.md : ICONS.file;
    const n = el('span', 'name');
    if (q) n.innerHTML = highlightMatch(name, q); else n.textContent = name;
    row.append(n);
    if (hint) row.append(el('span', 'path-hint', hint));
    row.onclick = () => navigate(f.path);
    return row;
  }

  function highlightMatch(s, q) {
    const terms = q.split(/\s+/).filter(Boolean);
    let out = esc(s);
    for (const t of terms) {
      const i = s.toLowerCase().indexOf(t);
      if (i >= 0) { out = esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + t.length)) + '</mark>' + esc(s.slice(i + t.length)); break; }
    }
    return out;
  }

  function renderFiltered(q) {
    const tree = $('#tree');
    const terms = q.split(/\s+/).filter(Boolean);
    const hits = state.tree.filter(e => e.type === 'blob' && (!prefs.mdOnly || MD_RE.test(e.path)) && terms.every(t => e.path.toLowerCase().includes(t)));
    hits.sort((a, b) => {
      const an = a.path.split('/').pop().toLowerCase().includes(terms[0]) ? 0 : 1;
      const bn = b.path.split('/').pop().toLowerCase().includes(terms[0]) ? 0 : 1;
      return an - bn || a.path.length - b.path.length || cmp(a.path, b.path);
    });
    if (!hits.length) { tree.innerHTML = '<div class="tree-empty">No matching files.</div>'; return; }
    for (const h of hits.slice(0, 400)) tree.append(fileRow(h, 0, dirOf(h.path) || '/', q));
    markActive();
  }

  function markActive() {
    $$('#tree .node.active').forEach(n => n.classList.remove('active'));
    if (!state.path) return;
    const row = $$('#tree .node.file').find(n => n.dataset.path === state.path);
    if (row) row.classList.add('active');
  }

  function expandTo(path, includeSelf) {
    const parts = path.split('/');
    const upto = includeSelf ? parts.length : parts.length - 1;
    for (let i = 1; i <= upto; i++) state.open.add(parts.slice(0, i).join('/'));
    if (!$('#filter').value) renderTree();
    const target = $$('#tree .node').find(n => n.dataset.path === path || n.dataset.dir === path);
    if (target) target.scrollIntoView({ block: 'nearest' });
  }

  function updateFoot() {
    const md = state.tree.filter(e => e.type === 'blob' && MD_RE.test(e.path)).length;
    const all = state.tree.filter(e => e.type === 'blob').length;
    $('#sidebar-foot').textContent = state.repo ? `${md} Markdown · ${all} files · ${state.commit ? state.commit.slice(0, 7) : ''}` : '';
  }

  /* ---------------- repo loading ---------------- */
  function addRecent(full) {
    const r = store.get('recent', []).filter(x => x !== full);
    r.unshift(full); store.set('recent', r.slice(0, 8));
  }

  async function loadTree() {
    state.commit = await resolveCommit(state.ref);
    const t = await gh(`${repoPath()}/git/trees/${state.commit}?recursive=1`);
    state.tree = t.tree.map(e => ({ path: e.path, type: e.type, sha: e.sha, size: e.size }));
    state.byPath = new Map(state.tree.map(e => [e.path, e]));
    if (t.truncated) toast('Large repo: file list is truncated by GitHub', 4000);
  }

  async function openRepo(full, ref, path, anchor) {
    const [owner, name] = full.split('/');
    $('#content').classList.remove('wide');
    $('#content').innerHTML = '<div class="loading">Opening ' + esc(full) + '…</div>';
    $('#tree').innerHTML = '';
    setRefreshing(true);
    try {
      const info = await (async () => { const prev = state.repo; state.repo = { owner, name, full }; try { return await gh(repoPath()); } catch (e) { state.repo = prev; throw e; } })();
      state.repo = { owner: info.owner.login, name: info.name, full: info.full_name, private: info.private, defaultBranch: info.default_branch };
      state.ref = ref || info.default_branch;
      state.open = new Set(); state.path = null; state.text = null; state.blobSha = null;
      const rn = $('#repo-name'); rn.textContent = '';
      rn.append(el('span', 'owner', state.repo.owner + '/'), document.createTextNode(state.repo.name));
      document.title = state.repo.name + ' · MDB';
      loadBranches();
      await loadTree();
      addRecent(state.repo.full);
      const mdCount = state.tree.filter(e => e.type === 'blob' && MD_RE.test(e.path)).length;
      if (mdCount <= 60) state.tree.forEach(e => { if (e.type === 'blob' && MD_RE.test(e.path)) { const d = dirOf(e.path).split('/'); for (let i = 1; i <= d.length && d[0]; i++) state.open.add(d.slice(0, i).join('/')); } });
      const target = (path && state.byPath.has(path)) ? path : findReadme('');
      if (target) expandTo(target); else renderTree();
      if (target) { setHash(target, true); await openFile(target, { anchor }); }
      else {
        setHash(null, true); renderCrumbs();
        $('#content').innerHTML = '<div class="empty"><h2>No Markdown here</h2><p>Pick a file from the sidebar.</p></div>';
      }
    } catch (e) {
      $('#content').innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
      if (!state.repo) $('#repo-name').textContent = 'Open repo…';
    } finally { setRefreshing(false); }
  }

  async function loadBranches() {
    const sel = $('#branch-select');
    sel.innerHTML = ''; const o = el('option', null, state.ref); o.value = state.ref; sel.append(o);
    $('#branch-wrap').hidden = false;
    try {
      let all = [];
      for (let page = 1; page <= 5; page++) {
        const b = await gh(`${repoPath()}/branches?per_page=100&page=${page}`);
        all = all.concat(b); if (b.length < 100) break;
      }
      const def = state.repo.defaultBranch;
      all.sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : cmp(a.name, b.name)));
      state.branches = all.map(b => b.name);
      sel.innerHTML = '';
      const names = state.branches.includes(state.ref) ? state.branches : [state.ref, ...state.branches];
      for (const n of names) { const op = el('option', null, n); op.value = n; sel.append(op); }
      sel.value = state.ref;
    } catch { /* keep single option */ }
  }

  function setRefreshing(on) { $('#btn-refresh').classList.toggle('spinning', on); }

  async function refresh({ silent = false } = {}) {
    if (!state.repo) return;
    setRefreshing(true);
    try {
      const before = state.commit;
      await loadTree();
      if (state.commit !== before || !silent) renderTree();
      if (state.path && state.byPath.has(state.path)) {
        const changed = state.byPath.get(state.path).sha !== state.blobSha;
        if (changed) await openFile(state.path, { silent: true });
        else if (!silent) toast(state.commit === before ? 'Up to date' : 'Branch updated · this file unchanged');
      } else if (state.path) {
        toast('This file no longer exists on ' + state.ref);
      } else if (!silent) toast('Reloaded');
    } catch (e) {
      if (!silent) toast(e.message, 4000);
    } finally { setRefreshing(false); }
  }

  /* ---------------- dialogs ---------------- */
  function bindDialog(d) {
    d.addEventListener('click', e => { if (e.target === d) d.close(); });
    $$('[data-close]', d).forEach(b => b.onclick = () => d.close());
  }

  async function openRepoDialog() {
    const d = $('#dlg-repo');
    d.showModal();
    $('#repo-search').value = '';
    renderRepoList();
    if (state.token && !state.userRepos) {
      try {
        let all = [];
        for (let page = 1; page <= 4; page++) {
          const r = await gh(`/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`);
          all = all.concat(r); if (r.length < 100) break;
        }
        state.userRepos = all;
      } catch (e) { state.userRepos = { error: e.message }; }
      renderRepoList();
    }
  }

  function renderRepoList() {
    const list = $('#repo-list'); list.innerHTML = '';
    const q = $('#repo-search').value.trim().toLowerCase();
    const recent = store.get('recent', []).filter(r => !q || r.toLowerCase().includes(q));
    const item = (full, desc, badge) => {
      const it = el('div', 'repo-item');
      const rn = el('div', 'rn', full); if (badge) rn.append(el('span', 'badge', badge));
      it.append(rn); if (desc) it.append(el('div', 'rd', desc));
      it.onclick = () => { $('#dlg-repo').close(); setHashRepo(full); };
      return it;
    };
    if (recent.length) { list.append(el('div', 'group', 'Recent')); recent.forEach(r => list.append(item(r))); }
    if (!state.token) {
      list.append(el('div', 'msg', 'Add a GitHub token in Settings to list your repositories here. Public repos can be opened by name above.'));
      return;
    }
    if (!state.userRepos) { list.append(el('div', 'loading', 'Loading your repositories…')); return; }
    if (state.userRepos.error) { list.append(el('div', 'msg', state.userRepos.error)); return; }
    const repos = state.userRepos.filter(r => !q || r.full_name.toLowerCase().includes(q) || (r.description || '').toLowerCase().includes(q));
    list.append(el('div', 'group', 'Your repositories · recently pushed'));
    const when = d => { const s = (Date.now() - new Date(d)) / 1000; return s < 3600 ? Math.max(1, Math.round(s / 60)) + 'm ago' : s < 86400 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago'; };
    repos.slice(0, 200).forEach(r => list.append(item(r.full_name, (r.description ? r.description + ' · ' : '') + 'pushed ' + when(r.pushed_at), r.private ? 'private' : null)));
    if (!repos.length) list.append(el('div', 'msg', 'No matches.'));
  }

  function parseRepoInput(v) {
    v = v.trim().replace(/\.git$/, '');
    const m = v.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+)(?:\/(?:blob|tree)\/([^/\s]+)(?:\/([^\s#?]*))?)?/);
    if (m) return { full: `${m[1]}/${m[2]}`, ref: m[3] || null, path: m[4] ? decodeURIComponent(m[4]) : null };
    const s = v.match(/^([\w.-]+)\/([\w.-]+)$/);
    return s ? { full: `${s[1]}/${s[2]}` } : null;
  }

  function setHashRepo(full, ref, path) {
    const p = new URLSearchParams(); p.set('repo', full); if (ref) p.set('ref', ref); if (path) p.set('path', path);
    location.hash = p.toString().replace(/%2F/g, '/');
  }

  function openSettings() {
    $('#token').value = state.token;
    $('#opt-lines').checked = prefs.lines;
    $('#opt-wrap').checked = prefs.wrap;
    $('#font-val').textContent = Math.round(prefs.scale * 100) + '%';
    $('#dlg-settings').showModal();
  }

  /* ---------------- events ---------------- */
  function onHashChange() {
    const h = parseHash();
    if (!h.repo) { if (!state.repo) showEmpty(); return; }
    if (!state.repo || h.repo.toLowerCase() !== state.repo.full.toLowerCase() || (h.ref && h.ref !== state.ref)) {
      openRepo(h.repo, h.ref, h.path, h.anchor);
    } else if (h.path && h.path !== state.path) {
      expandTo(h.path); openFile(h.path, { anchor: h.anchor });
    } else if (h.anchor) scrollToAnchor(h.anchor);
  }

  // Phones: branch picker + reload live in the drawer instead of the cramped top bar.
  const phoneMQ = matchMedia('(max-width: 600px)');
  function placeTools() {
    const tools = $('#sidebar-tools'), bw = $('#branch-wrap'), rf = $('#btn-refresh');
    if (phoneMQ.matches) { tools.append(bw, rf); $('#filter').placeholder = 'Filter files'; }
    else { $('#btn-repo').after(bw); $('#btn-settings').before(rf); $('#filter').placeholder = 'Filter files  ( / )'; }
  }

  // Swipe from the left edge to open the file tree, swipe left to close it (narrow screens).
  function bindSwipe() {
    let sx = 0, sy = 0, edge = false, tracking = false;
    document.addEventListener('touchstart', e => {
      if (!isNarrow() || e.touches.length !== 1) { tracking = false; return; }
      const t = e.touches[0]; sx = t.clientX; sy = t.clientY;
      const open = $('#app').classList.contains('sidebar-open');
      edge = !open && sx < 28;
      tracking = edge || open;
    }, { passive: true });
    document.addEventListener('touchend', e => {
      if (!tracking) return; tracking = false;
      const t = e.changedTouches[0], dx = t.clientX - sx, dy = Math.abs(t.clientY - sy);
      if (dy > 60 || Math.abs(dx) < 60) return;
      if (edge && dx > 0) setSidebar(true);
      else if (!edge && dx < 0 && $('#app').classList.contains('sidebar-open')) setSidebar(false);
    }, { passive: true });
  }

  function init() {
    applyPrefs();
    placeTools(); phoneMQ.addEventListener('change', placeTools);
    bindSwipe();
    matchMedia('(max-width: 899px)').addEventListener('change', e => setSidebar(e.matches ? false : prefs.sidebar));
    if (!isNarrow()) setSidebar(prefs.sidebar); else setSidebar(false);
    bindDialog($('#dlg-repo')); bindDialog($('#dlg-settings'));

    $('#btn-sidebar').onclick = () => setSidebar(!$('#app').classList.contains('sidebar-open'));
    $('#scrim').onclick = () => setSidebar(false);
    $('#btn-repo').onclick = openRepoDialog;
    $('#btn-settings').onclick = openSettings;
    $('#btn-refresh').onclick = () => refresh();
    $('#branch-select').onchange = e => {
      if (isNarrow()) setSidebar(false);
      const path = state.path;
      setHashRepo(state.repo.full, e.target.value, path);
    };
    $$('#mode-seg button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
    $('#btn-mdonly').onclick = () => { prefs.mdOnly = !prefs.mdOnly; savePrefs(); applyPrefs(); renderTree(); };
    let ft; $('#filter').addEventListener('input', () => { clearTimeout(ft); ft = setTimeout(renderTree, 80); });
    $('#filter').addEventListener('keydown', e => {
      if (e.key === 'Enter') { const f = $('#tree .node.file'); if (f) f.click(); }
      if (e.key === 'Escape') { e.target.value = ''; renderTree(); e.target.blur(); }
    });

    $('#repo-search').addEventListener('input', renderRepoList);
    $('#manual-form').addEventListener('submit', e => {
      e.preventDefault();
      const r = parseRepoInput($('#manual-repo').value);
      if (!r) { toast('Use owner/repo or a GitHub URL'); return; }
      $('#dlg-repo').close(); $('#manual-repo').value = '';
      setHashRepo(r.full, r.ref, r.path);
    });

    $('#font-dec').onclick = () => { prefs.scale = Math.max(.7, +(prefs.scale - .1).toFixed(2)); applyPrefs(); $('#font-val').textContent = Math.round(prefs.scale * 100) + '%'; };
    $('#font-inc').onclick = () => { prefs.scale = Math.min(1.6, +(prefs.scale + .1).toFixed(2)); applyPrefs(); $('#font-val').textContent = Math.round(prefs.scale * 100) + '%'; };
    $('#save-settings').onclick = () => {
      const tok = $('#token').value.trim();
      const changed = tok !== state.token;
      state.token = tok; store.set('token', tok);
      prefs.lines = $('#opt-lines').checked; prefs.wrap = $('#opt-wrap').checked;
      savePrefs(); applyPrefs();
      $('#dlg-settings').close();
      if (changed) { state.userRepos = null; blobCache.clear(); toast(tok ? 'Token saved' : 'Token removed'); if (state.repo) openRepo(state.repo.full, state.ref, state.path); else showEmpty(); }
    };

    // content clicks: in-page anchors & directory links
    $('#content').addEventListener('click', e => {
      const a = e.target.closest('a');
      if (!a) return;
      if (a.dataset.anchor) { e.preventDefault(); scrollToAnchor(a.dataset.anchor); history.replaceState(null, '', hashFor(state.path, a.dataset.anchor)); }
      else if (a.dataset.dir) { e.preventDefault(); expandTo(a.dataset.dir, true); setSidebar(true); }
    });

    // keyboard (iPad with keyboard)
    document.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t.matches('input, textarea, select') || document.querySelector('dialog[open]')) return;
      if (e.key === '/') { e.preventDefault(); setSidebar(true); $('#filter').focus(); }
      else if (e.key === 'b') setSidebar(!$('#app').classList.contains('sidebar-open'));
      else if (e.key === 'r') setMode(prefs.mode === 'raw' ? 'preview' : 'raw');
      else if (e.key === 'o') openRepoDialog();
      else if (e.key === 'R') refresh();
    });

    // pick up new commits when you come back to the app
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) state.hiddenAt = Date.now();
      else if (state.repo && Date.now() - state.hiddenAt > 15000) refresh({ silent: true });
    });

    window.addEventListener('hashchange', onHashChange);

    if (!parseHash().repo) {
      const last = store.get('last', null);
      if (last && last.repo) { setHashRepo(last.repo, last.ref, last.path); return; }
    }
    onHashChange();
  }

  function setMode(mode) {
    if (prefs.mode === mode) return;
    prefs.mode = mode; savePrefs(); applyPrefs();
    if (state.path && state.text != null && MD_RE.test(state.path)) renderCurrent({ keepScroll: true });
  }

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  init();
})();
