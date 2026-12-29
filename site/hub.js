(() => {
  'use strict';

  const BASE_TITLE = document.title;
  const STATUS = {
    playable: { label: '可玩', className: 'is-playable', cta: '开始游戏' },
    wip: { label: '开发中', className: 'is-wip', cta: '试玩' },
    'coming-soon': { label: '即将上线', className: 'is-soon', cta: '即将上线' },
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  const grid = $('#game-grid');
  const template = $('#card-template');
  const page = $('#page');
  const player = $('#player');
  const frame = $('#game-frame');
  const playerName = $('#player-name');
  const playerBack = $('#player-back');
  const playerSwitch = $('#player-switch');
  const playerReload = $('#player-reload');
  const playerFullscreen = $('#player-fullscreen');
  const playerOpen = $('#player-open');
  const playerClose = $('#player-close');
  const playerLoading = $('#player-loading');
  const playerError = $('#player-error');
  const playerErrorDetail = $('#player-error-detail');
  const playerErrorOpen = $('#player-error-open');
  const playerRetry = $('#player-retry');
  const statGames = $('#stat-games');
  const toast = $('#toast');
  const toolbar = $('#library-toolbar');
  const searchInput = $('#game-search');
  const searchClear = $('#game-search-clear');
  const filterChips = $('#filter-chips');
  const sortSelect = $('#game-sort');
  const toolbarCount = $('#toolbar-count');

  const RECENT_KEY = 'lowpoly:recent';
  const RECENT_TAG = '__recent';
  // 玩家选择用哪一份渲染：原版（false）还是 Audit 适配版（true）。新键名刻意不用旧的
  // "lowpoly:switch"，避免里面存的上一版适配开启偏好把 Audit 预览默认打开。
  const SWITCH_KEY = 'lowpoly:audit-switch';

  const state = {
    games: [],
    ready: false,
    current: null,
    loadToken: 0,
    loadTimer: 0,
    expectingUrl: '',
    lastFocus: null,
    toastTimer: 0,
    fullscreenLabel: '全屏',
    filters: { query: '', tag: '', sort: 'recommended', showAllTags: false },
    recent: [],
    switchOn: readSwitchPref(),
  };

  function readSwitchPref() {
    try {
      return localStorage.getItem(SWITCH_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveSwitchPref(value) {
    try {
      localStorage.setItem(SWITCH_KEY, value ? '1' : '0');
    } catch {
      /* 隐私模式下写不进去，按本次会话生效即可 */
    }
  }

  /**
   * Audit 适配版（own-rust 内核 + WebGL2 组件 IR 渲染预览）。关掉开关就是原版页面。
   */
  function adapterUrl(game) {
    if (!game) return null;
    return game.auditUrl || null;
  }

  /** 当前游戏实际要加载的地址：开了 Audit 开关且这款有适配版才走 Audit 适配版。 */
  function gameUrl(game) {
    if (!game) return '';
    return state.switchOn && adapterUrl(game) ? adapterUrl(game) : game.url;
  }

  function showToast(message) {
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, 2600);
  }

  function setLoading(loading) {
    if (loading) {
      playerLoading.hidden = false;
      playerError.hidden = true;
    } else {
      playerLoading.hidden = true;
      playerError.hidden = true;
      window.clearTimeout(state.loadTimer);
      state.loadTimer = 0;
    }
  }

  function showError(detail) {
    window.clearTimeout(state.loadTimer);
    state.loadTimer = 0;
    playerLoading.hidden = true;
    playerError.hidden = false;
    playerErrorDetail.textContent = detail || '可能被浏览器拦截，或构建产物缺失。';
    if (state.current) {
      playerErrorOpen.href = gameUrl(state.current);
    }
  }

  function readGameId() {
    const match = location.hash.match(/^#\/game\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
    return match ? match[1] : '';
  }

  function absoluteUrl(url) {
    return new URL(url, location.href).href;
  }

  // GitHub Pages 的 HTML 带 Cache-Control: max-age=600：iframe src 固定不变会读到本地旧 HTML。
  // 每次打开/重载给入口加一次性参数强制拉新 HTML，内部静态资源仍靠内容哈希 ?v= 缓存。
  function frameSrcUrl(url) {
    const sep = url.indexOf('?') >= 0 ? '&' : '?';
    return `${url}${sep}_=${Date.now()}`;
  }

  function findGame(id) {
    return state.games.find((game) => game.id === id) || null;
  }

  function updateFullscreenButton() {
    const active = Boolean(document.fullscreenElement);
    state.fullscreenLabel = active ? '退出全屏' : '全屏';
    playerFullscreen.title = state.fullscreenLabel;
    playerFullscreen.setAttribute('aria-label', state.fullscreenLabel);
    const label = playerFullscreen.querySelector('span');
    if (label) label.textContent = state.fullscreenLabel;
  }

  function updateSwitchButton() {
    const available = Boolean(adapterUrl(state.current));
    const active = available && state.switchOn;
    playerSwitch.disabled = !available;
    playerSwitch.setAttribute('aria-pressed', String(active));
    const text = !available
      ? '这款游戏还没有 Audit 适配版'
      : active
        ? '正在使用 Audit 适配版 · 点击切回原版'
        : '使用 Audit 适配版 · 点击切换';
    playerSwitch.title = text;
    playerSwitch.setAttribute('aria-label', text);
    playerSwitch.classList.toggle('is-on', active);
  }

  function toggleSwitchAdapter() {
    if (!state.current) return;
    if (!adapterUrl(state.current)) {
      showToast('这款游戏还没有 Audit 适配版');
      return;
    }
    state.switchOn = !state.switchOn;
    saveSwitchPref(state.switchOn);
    updateSwitchButton();
    // 打开开关立即加载 Audit 版本、切回原版立即重载回原版；只重载游戏 iframe，
    // 不整页 reload。force:true 跳过同游戏早退并重新生成带缓存参数的入口地址。
    playerOpen.href = gameUrl(state.current);
    playerErrorOpen.href = gameUrl(state.current);
    openGame(state.current.id, { force: true });
  }

  async function toggleFullscreen() {
    const shell = player.querySelector('.player-shell');
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await shell.requestFullscreen();
    } catch {
      showToast('当前浏览器没有允许全屏');
    }
  }

  function showPlayer(game) {
    const wasHidden = player.hidden;
    page.inert = true;
    player.hidden = false;
    player.setAttribute('aria-hidden', 'false');
    document.body.classList.add('player-open');
    rememberGame(game.id);
    playerName.textContent = game.title;
    document.title = `${game.title} · LOWPOLY 游戏厅`;
    playerOpen.href = gameUrl(game);
    playerErrorOpen.href = gameUrl(game);
    frame.title = `${game.title} · 游戏画面`;
    updateSwitchButton();
    if (wasHidden) {
      window.requestAnimationFrame(() => playerBack.focus({ preventScroll: true }));
    }
  }

  function closePlayer() {
    if (!state.current) return;
    state.current = null;
    state.loadToken += 1;
    state.expectingUrl = '';
    window.clearTimeout(state.loadTimer);
    state.loadTimer = 0;
    player.hidden = true;
    player.setAttribute('aria-hidden', 'true');
    page.inert = false;
    document.body.classList.remove('player-open');
    playerLoading.hidden = true;
    playerError.hidden = true;
    playerName.textContent = '';
    document.title = BASE_TITLE;
    frame.src = 'about:blank';
    if (state.lastFocus && document.contains(state.lastFocus)) {
      state.lastFocus.focus({ preventScroll: true });
    }
    state.lastFocus = null;
  }

  function requestClose() {
    if (!state.current) return;
    // 直接关闭播放器并清 hash。不要用 history.back()：反复打开游戏后栈里会有
    // 多条 #/game/<id>，一次 back() 可能只是回到另一条游戏记录，看起来像要点两次。
    closePlayer();
    if (location.hash.startsWith('#/game/')) {
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  async function openGame(id, { push = false, force = false } = {}) {
    const game = findGame(id);
    if (!game) {
      showToast('没有找到这个游戏');
      return;
    }
    if (!game.url) {
      showToast('这个游戏还没上线');
      return;
    }
    if (!force && state.current && state.current.id === id && !player.hidden) {
      return;
    }

    if (!state.current) {
      const card = document.querySelector(`[data-game-id="${id}"] .card-link`);
      state.lastFocus = card || document.activeElement;
    } else if (state.current.id !== id) {
      frame.src = 'about:blank';
    }

    state.current = game;
    state.expectingUrl = '';
    const token = ++state.loadToken;

    showPlayer(game);
    setLoading(true);

    if (push && location.hash !== `#/game/${id}`) {
      history.pushState({ lowpolyGame: id }, '', `#/game/${id}`);
    }

    try {
      const url = gameUrl(game);
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`入口文件返回 HTTP ${response.status}`);
      }
      if (token !== state.loadToken || !state.current || state.current.id !== id) return;

      const frameSrc = frameSrcUrl(url);
      state.expectingUrl = absoluteUrl(frameSrc);
      frame.src = frameSrc;
      state.loadTimer = window.setTimeout(() => {
        if (token !== state.loadToken) return;
        showError('加载超时。请检查网络，或在新标签页打开看看。');
      }, 20000);
    } catch (error) {
      if (token !== state.loadToken) return;
      const detail = error instanceof Error ? error.message : String(error);
      showError(`无法读取入口文件（${detail}）。请确认已经运行 npm run build。`);
    }
  }

  function reloadGame() {
    if (!state.current) return;
    openGame(state.current.id, { force: true });
  }

  function syncFromLocation() {
    if (!state.ready) return;
    const id = readGameId();
    if (!id) {
      if (state.current) closePlayer();
      return;
    }

    const game = findGame(id);
    if (!game || !game.url) {
      showToast('没有找到这个游戏');
      history.replaceState(null, '', location.pathname + location.search);
      if (state.current) closePlayer();
      return;
    }

    if (!state.current || state.current.id !== id) {
      openGame(id);
    }
  }

  function statusOf(status) {
    return STATUS[status] || STATUS.playable;
  }

  function loadRecent() {
    try {
      const value = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  function rememberGame(id) {
    state.recent = [id, ...state.recent.filter((item) => item !== id)].slice(0, 5);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent));
    } catch {
      // 隐私模式下无法保存，不影响本次游玩。
    }
    renderFilterChips();
  }

  function collectTags() {
    const counts = new Map();
    for (const game of state.games) {
      for (const tag of game.tags || []) {
        if (typeof tag === 'string' && tag.trim()) counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'));
  }

  function visibleGames() {
    const query = state.filters.query.trim().toLocaleLowerCase('zh-CN');
    const tag = state.filters.tag;
    const list = state.games.filter((game) => {
      if (query) {
        const text = [game.title, game.subtitle, game.description, ...(game.tags || [])]
          .filter(Boolean).join(' ').toLocaleLowerCase('zh-CN');
        if (!text.includes(query)) return false;
      }
      if (tag === RECENT_TAG) return state.recent.includes(game.id);
      if (tag && !(game.tags || []).includes(tag)) return false;
      return true;
    });

    if (state.filters.sort === 'title') {
      return list.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-CN'));
    }
    if (state.filters.sort === 'size') {
      return list.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
    }
    return list;
  }

  function renderFilterChips() {
    const allTags = collectTags();
    const shown = state.filters.showAllTags ? allTags : allTags.filter(([, count]) => count >= 2);
    const hiddenCount = allTags.length - shown.length;
    const entries = [['', '全部']];
    if (state.recent.length) entries.push([RECENT_TAG, '最近玩过']);
    for (const [tag] of shown) entries.push([tag, tag]);
    if (hiddenCount > 0 || state.filters.showAllTags) {
      entries.push(['__more', state.filters.showAllTags ? '收起标签' : `更多标签 +${hiddenCount}`]);
    }

    filterChips.replaceChildren(...entries.map(([tag, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `filter-chip${tag === RECENT_TAG ? ' is-recent' : ''}${tag === '__more' ? ' is-more' : ''}`;
      button.dataset.tag = tag;
      button.textContent = label;
      button.setAttribute('aria-pressed', String(state.filters.tag === tag));
      if (tag === RECENT_TAG) button.title = '只看最近打开过的游戏';
      if (tag === '__more') button.title = '展开或收起较少使用的标签';
      return button;
    }));
  }

  function resetFilters() {
    state.filters.query = '';
    state.filters.tag = '';
    state.filters.sort = 'recommended';
    searchInput.value = '';
    searchClear.hidden = true;
    sortSelect.value = 'recommended';
    renderFilterChips();
    renderCatalog();
    searchInput.focus({ preventScroll: true });
  }

  function renderNoResults() {
    const box = document.createElement('div');
    box.className = 'catalog-status is-empty';

    const title = document.createElement('p');
    title.textContent = '没有找到符合条件的游戏。';
    const hint = document.createElement('p');
    hint.textContent = '换个关键词，或者清除筛选后再看看。';
    const clear = document.createElement('button');
    clear.className = 'btn btn-ghost';
    clear.type = 'button';
    clear.textContent = '清除筛选';
    clear.addEventListener('click', resetFilters);

    box.append(title, hint, clear);
    grid.append(box);
  }

  function createCard(game, index) {
    const status = statusOf(game.status);
    const node = template.content.firstElementChild.cloneNode(true);
    const link = $('.card-link', node);
    const image = $('.card-image', node);
    const fallback = $('.cover-fallback', node);
    const statusPill = $('.status-pill', node);
    const featuredBadge = $('.featured-badge', node);
    const cardIndex = $('.card-index', node);
    const meta = $('.card-meta', node);
    const title = $('.card-title', node);
    const subtitle = $('.card-subtitle', node);
    const desc = $('.card-desc', node);
    const tags = $('.tag-list', node);
    const cta = $('.card-cta', node);
    const size = $('.card-size', node);
    const playable = Boolean(game.url);

    node.classList.toggle('featured', Boolean(game.featured));
    node.classList.toggle('is-disabled', !playable);
    node.style.setProperty('--accent', game.accent || '#65e6ff');
    node.style.setProperty('--i', String(index));
    node.dataset.gameId = game.id;

    link.href = playable ? `#/game/${game.id}` : '#games';
    if (!playable) {
      link.setAttribute('aria-disabled', 'true');
      link.tabIndex = -1;
      link.title = '这个游戏还没上线';
    }

    if (game.cover) {
      image.src = game.cover;
      image.alt = `${game.title} 封面`;
      image.loading = index === 0 ? 'eager' : 'lazy';
      image.decoding = 'async';
      image.addEventListener('error', () => {
        image.hidden = true;
        fallback.hidden = false;
        fallback.firstElementChild.textContent = game.title.trim().slice(0, 1) || '?';
      }, { once: true });
    } else {
      image.hidden = true;
      fallback.hidden = false;
      fallback.firstElementChild.textContent = game.title.trim().slice(0, 1) || '?';
    }

    statusPill.textContent = status.label;
    statusPill.classList.add(status.className);
    featuredBadge.hidden = !game.featured;
    cardIndex.textContent = String(index + 1).padStart(2, '0');

    const metaItems = [game.genre, game.players, game.sizeLabel].filter(Boolean);
    meta.replaceChildren(...metaItems.map((item) => {
      const span = document.createElement('span');
      span.textContent = item;
      return span;
    }));
    meta.hidden = metaItems.length === 0;

    title.textContent = game.title;
    subtitle.textContent = game.subtitle || '';
    subtitle.hidden = !game.subtitle;
    desc.textContent = game.description || '';
    desc.hidden = !game.description;
    if (desc.textContent) desc.title = desc.textContent;

    tags.replaceChildren(...(game.tags || []).map((tag) => {
      const item = document.createElement('li');
      item.textContent = tag;
      return item;
    }));
    tags.hidden = !game.tags || game.tags.length === 0;

    cta.replaceChildren(
      document.createTextNode(playable ? status.cta : '即将上线'),
      document.createTextNode(playable ? ' →' : ''),
    );
    size.textContent = game.sizeLabel || '';
    size.hidden = !game.sizeLabel;
    if (game.sizeLabel) size.title = '体积为 gzip 压缩后的估算下载大小，不含封面图';

    link.addEventListener('click', (event) => {
      if (!playable) {
        event.preventDefault();
        showToast('这个游戏还没上线');
        return;
      }
      event.preventDefault();
      openGame(game.id, { push: true });
    });

    return node;
  }

  function renderCatalog() {
    const games = visibleGames();
    grid.replaceChildren();
    grid.setAttribute('aria-busy', 'false');

    const playable = state.games.filter((game) => game.status !== 'coming-soon' && game.url).length;
    statGames.textContent = String(playable).padStart(2, '0');
    toolbarCount.textContent = `共 ${state.games.length} 款游戏（${playable} 款可玩）· 当前显示 ${games.length} 款`;

    if (!state.games.length) {
      const empty = document.createElement('p');
      empty.className = 'catalog-status';
      empty.textContent = '游戏目录还是空的。把游戏放进 games/<id> 后运行 npm run build。';
      grid.append(empty);
      return;
    }
    if (!games.length) {
      renderNoResults();
      return;
    }

    const fragment = document.createDocumentFragment();
    games.forEach((game, index) => fragment.append(createCard(game, index)));
    grid.append(fragment);
  }

  function renderCatalogError(message) {
    grid.replaceChildren();
    grid.setAttribute('aria-busy', 'false');

    const box = document.createElement('div');
    box.className = 'catalog-status is-error';

    const title = document.createElement('p');
    title.textContent = message;
    const hint = document.createElement('p');
    hint.innerHTML = '请先在仓库根目录运行 <code>npm run build</code>，再通过 <code>http://127.0.0.1:8765</code> 打开。';
    const retry = document.createElement('button');
    retry.className = 'btn btn-primary';
    retry.type = 'button';
    retry.textContent = '重新载入';
    retry.addEventListener('click', () => location.reload());

    box.append(title, hint, retry);
    grid.append(box);
  }

  async function loadCatalog() {
    try {
      const response = await fetch('games.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data || !Array.isArray(data.games)) throw new Error('games.json 格式不正确');
      state.games = data.games
        .filter((game) => game && typeof game.id === 'string')
        .sort((a, b) => (Number(a.order) || 100) - (Number(b.order) || 100)
          || String(a.title).localeCompare(String(b.title), 'zh-CN'));
      state.ready = true;
      state.recent = loadRecent();
      toolbar.hidden = false;
      renderFilterChips();
      renderCatalog();
      syncFromLocation();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      renderCatalogError(`游戏目录没有加载出来（${detail}）。`);
    }
  }

  playerBack.addEventListener('click', requestClose);
  playerClose.addEventListener('click', requestClose);
  playerSwitch.addEventListener('click', toggleSwitchAdapter);
  playerReload.addEventListener('click', reloadGame);
  playerFullscreen.addEventListener('click', toggleFullscreen);
  playerRetry.addEventListener('click', reloadGame);

  searchInput.addEventListener('input', () => {
    state.filters.query = searchInput.value;
    searchClear.hidden = !searchInput.value;
    renderCatalog();
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      event.preventDefault();
      searchInput.value = '';
      state.filters.query = '';
      searchClear.hidden = true;
      renderCatalog();
    }
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    state.filters.query = '';
    searchClear.hidden = true;
    renderCatalog();
    searchInput.focus({ preventScroll: true });
  });
  sortSelect.addEventListener('change', () => {
    state.filters.sort = sortSelect.value;
    renderCatalog();
  });
  filterChips.addEventListener('click', (event) => {
    const chip = event.target.closest('.filter-chip');
    if (!chip || !filterChips.contains(chip)) return;
    const tag = chip.dataset.tag || '';
    if (tag === '__more') {
      state.filters.showAllTags = !state.filters.showAllTags;
      renderFilterChips();
      return;
    }
    state.filters.tag = tag;
    for (const button of $$('.filter-chip', filterChips)) {
      button.setAttribute('aria-pressed', String(button === chip));
    }
    renderCatalog();
  });

  document.addEventListener('fullscreenchange', updateFullscreenButton);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.current) {
      event.preventDefault();
      requestClose();
    }
  });

  frame.addEventListener('load', () => {
    if (!state.current || !state.expectingUrl) return;
    if (frame.src !== state.expectingUrl) return;
    state.expectingUrl = '';
    setLoading(false);
  });

  window.addEventListener('message', (event) => {
    if (!state.current || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'lowpoly:ready') setLoading(false);
    if (data.type === 'lowpoly:exit') requestClose();
  });

  window.addEventListener('hashchange', syncFromLocation);
  window.addEventListener('popstate', syncFromLocation);

  window.__lowpolyHub = {
    get games() { return state.games; },
    get auditSwitchOn() { return state.switchOn; },
    open: (id) => openGame(id, { push: true }),
    close: requestClose,
  };

  updateFullscreenButton();
  loadCatalog();
})();
