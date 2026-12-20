/* Outreach Studio CRM - Interactive Frontend Controller */

const state = {
  currentView: 'overview',
  previousView: 'accounts',
  metricScope: 'today', // 'today' | 'lifetime'
  crmMode: 'table', // 'table' | 'kanban'
  crmStageFilter: '',
  accounts: [],
  overview: null,
  prospects: [],
  prospectStats: null,
  activeDrawerId: null,
  crmSourceFilter: '',
  crmCategoryFilter: '',
  crmTierFilter: '',
  crmPage: 0,
  crmTotalFiltered: 0,
  prospectFacets: null,
  activeDrawerScriptPreviews: null,
  activeDrawerScriptStep: 1,
  activeDrawerOriginalDmSentAt: null,
  activeDrawerOriginalFollowupAt: null,
  activeAccountDetailId: null,
  accountAnalytics: null,
  accChartRange: '14d',
  accChartMetric: 'total',
  accChartMode: 'cumulative',
  ovChartRange: '14d',
  ovChartMetric: 'total',
  ovChartMode: 'cumulative',
  accIntFilter: 'ALL',
  onboardMethod: 'cookie',
  logsCache: [],
  aiDiagnostics: null,
  backupProviders: [],
  sse: null,
};

// -------------------- UTILITIES --------------------

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, type = 'info') {
  const host = document.getElementById('toast-container');
  if (!host) return;
  const el = document.createElement('div');
  const colors = {
    success: 'border-emerald-400/40 bg-emerald-950/90 text-emerald-100',
    error: 'border-rose-400/40 bg-rose-950/90 text-rose-100',
    warn: 'border-amber-400/40 bg-amber-950/90 text-amber-100',
    info: 'border-purple-400/40 bg-slate-900/95 text-slate-100',
  };
  el.className = `glass-modal px-4 py-2.5 rounded-xl border text-xs font-medium shadow-xl flex items-center gap-2 ${colors[type] || colors.info}`;
  el.innerHTML = `<span class="flex-1">${esc(msg)}</span>`;
  host.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function formatIstTimestamp(utcSqlStr) {
  if (!utcSqlStr) return '-';
  const normalized = utcSqlStr.includes('T')
    ? utcSqlStr
    : utcSqlStr.replace(' ', 'T') + 'Z';
  const d = new Date(normalized);
  if (isNaN(d.getTime())) return utcSqlStr;
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function formatCountdown(isoFuture) {
  if (!isoFuture) return '';
  const diffSec = Math.max(0, Math.round((Date.parse(isoFuture) - Date.now()) / 1000));
  if (diffSec <= 0) return 'now';
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function formatHms(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatWarmupTotal(totalSec) {
  const sec = Math.max(0, Math.floor(totalSec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function tickWarmupTimers() {
  let fleetActiveSec = 0;
  let fleetTodaySec = 0;
  let fleetWarmupSec = 0;

  for (const acc of state.accounts || []) {
    const st = acc.stats || {};
    const running = acc.workerStatus === 'running' && st.sessionStartedAt;
    const elapsed = running ? Math.max(0, Math.floor((Date.now() - Date.parse(st.sessionStartedAt)) / 1000)) : 0;
    const base = st.totalWarmupBaseSec ?? st.totalWarmupSec ?? 0;
    const tBase = st.todayBaseSec ?? st.todayElapsedSec ?? 0;
    fleetActiveSec += elapsed;
    fleetTodaySec += (running ? tBase + elapsed : tBase);
    fleetWarmupSec += (running ? base + elapsed : base);
  }

  const fleetSesEl = document.getElementById('fleet-session-total');
  if (fleetSesEl) fleetSesEl.textContent = formatHms(fleetActiveSec);
  const fleetTodayEl = document.getElementById('fleet-today-total');
  if (fleetTodayEl) fleetTodayEl.textContent = formatWarmupTotal(fleetTodaySec);
  const fleetWarmEl = document.getElementById('fleet-warmup-total');
  if (fleetWarmEl) fleetWarmEl.textContent = formatWarmupTotal(fleetWarmupSec);

  document.querySelectorAll('[data-session-start]').forEach(el => {
    const iso = el.getAttribute('data-session-start');
    const next = iso ? formatHms(Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000))) : '00:00:00';
    if (el.textContent !== next) el.textContent = next;
  });

  document.querySelectorAll('[data-today-base]').forEach(el => {
    const base = Number(el.getAttribute('data-today-base') || 0);
    const iso = el.getAttribute('data-today-start');
    const elapsed = iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000)) : 0;
    const prefix = el.getAttribute('data-prefix') || '';
    const next = `${prefix}${formatWarmupTotal(base + elapsed)}`;
    if (el.textContent !== next) el.textContent = next;
  });

  document.querySelectorAll('[data-warmup-base]').forEach(el => {
    const base = Number(el.getAttribute('data-warmup-base') || 0);
    const iso = el.getAttribute('data-warmup-start');
    const elapsed = iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000)) : 0;
    const next = formatWarmupTotal(base + elapsed);
    if (el.textContent !== next) el.textContent = next;
  });

  document.querySelectorAll('[data-gate-start]').forEach(el => {
    const iso = el.getAttribute('data-gate-start');
    if (!iso) {
      if (el.textContent !== 'Idle (1h on start)') el.textContent = 'Idle (1h on start)';
      return;
    }
    const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    const rem = Math.max(0, 3600 - elapsed);
    const nextTxt = rem <= 0
      ? 'Unlocked (60m+ done)'
      : `Warmup Lock: ${Math.floor(rem / 60)}m ${String(rem % 60).padStart(2, '0')}s`;
    const nextCls = rem <= 0 ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold';
    if (el.textContent !== nextTxt) el.textContent = nextTxt;
    if (el.className !== nextCls) el.className = nextCls;
  });
}

function copyTextValue(text) {
  if (!text) return;
  navigator.clipboard?.writeText(text).then(() => showToast('Copied to clipboard', 'success'));
}

function openModal(id) {
  document.getElementById(id)?.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

// -------------------- NAVIGATION & LAYOUT --------------------

function toggleSidebar() {
  document.getElementById('app-sidebar')?.classList.toggle('sidebar-collapsed');
}

function toggleMobileNav() {
  document.getElementById('mobile-nav-drawer')?.classList.toggle('hidden');
}

function switchView(view) {
  state.currentView = view;
  document.querySelectorAll('.view-section').forEach(s => s.classList.add('hidden'));
  const target = document.getElementById(`view-${view}`);
  if (target) target.classList.remove('hidden');

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === view || (view === 'account-detail' && btn.dataset.view === state.previousView));
  });

  if (view === 'overview') loadOverview();
  else if (view === 'crm') loadProspects();
  else if (view === 'inbox') loadInboxView();
  else if (view === 'accounts') loadAccounts();
  else if (view === 'ai') loadAiStudio();
  else if (view === 'console') { loadLogs(); loadJobs(); }
  else if (view === 'settings') loadSettingsView();
}

function setMetricScope(scope) {
  state.metricScope = scope;
  const tBtn = document.getElementById('scope-today-btn');
  const lBtn = document.getElementById('scope-lifetime-btn');
  if (tBtn && lBtn) {
    tBtn.className = scope === 'today'
      ? 'px-2.5 py-1 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
      : 'px-2.5 py-1 rounded-md font-medium text-slate-300 hover:text-white cursor-pointer';
    lBtn.className = scope === 'lifetime'
      ? 'px-2.5 py-1 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
      : 'px-2.5 py-1 rounded-md font-medium text-slate-300 hover:text-white cursor-pointer';
  }
  renderOverviewMetrics();
  renderAccountsGrid();
}

// -------------------- REALTIME SSE & CLOCK --------------------

function startLiveClock() {
  const update = () => {
    const now = new Date();
    const tStr = now.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
    const istWin = state.overview?.istWindow;
    const dc = state.overview?.dailyCycle;
    const pill = document.getElementById('topbar-ist-pill');
    if (pill) {
      const rangeStr = dc?.enabled && dc.startLabel && dc.endLabel ? ` (${dc.startLabel.replace(' IST', '')}–${dc.endLabel.replace(' IST', '')})` : '';
      const winTxt = istWin?.inWindow
        ? `Cycle Open${rangeStr}`
        : `Opens in ${istWin?.minutesUntilOpen || '--'}m${rangeStr}`;
      pill.textContent = `${tStr} IST • ${winTxt}`;
      pill.className = istWin?.inWindow
        ? 'pill bg-emerald-500/15 text-emerald-200 border border-emerald-400/30 tabular-nums'
        : 'pill bg-indigo-500/15 text-indigo-200 border border-indigo-400/25 tabular-nums';
    }
    // Tick cooldown countdown spans + live warmup timers
    document.querySelectorAll('[data-countdown]').forEach(el => {
      const iso = el.getAttribute('data-countdown');
      if (iso) {
        const prefix = el.getAttribute('data-countdown-prefix') ?? 'Resumes in ';
        const doneTxt = el.getAttribute('data-countdown-done') ?? 'Resuming...';
        const cd = formatCountdown(iso);
        const next = cd === 'now' ? doneTxt : `${prefix}${cd}`;
        if (el.textContent !== next) el.textContent = next;
      }
    });
    tickWarmupTimers();
  };
  update();
  setInterval(update, 1000);
}

const reqSeq = { overview: 0, accounts: 0, analytics: 0 };

function patchCardActivityInPlace(acc) {
  const running = acc.workerStatus === 'running';
  const act = acc.liveActivity;
  const badge = workerPhaseBadge(running, acc.authenticated ? acc.status : 'AUTH_REQUIRED', act, acc);
  const cdHtml = renderWorkerCountdown(running, act);
  const detailTxt = running ? (act?.detail || 'Warmup active') : (acc.inactiveReason || 'Idle — ready to start');

  document.querySelectorAll(`[data-acc-badge="${CSS.escape(acc.id)}"]`).forEach(el => {
    const cls = `pill border ${badge.cls}`;
    if (el.textContent !== badge.label) el.textContent = badge.label;
    if (el.className !== cls) el.className = cls;
  });
  document.querySelectorAll(`[data-acc-detail="${CSS.escape(acc.id)}"]`).forEach(el => {
    if (el.textContent !== detailTxt) el.textContent = detailTxt;
  });
  document.querySelectorAll(`[data-acc-cd="${CSS.escape(acc.id)}"]`).forEach(el => {
    if (el.innerHTML !== cdHtml) el.innerHTML = cdHtml;
  });
}

const scheduleActiveViewRefresh = debounce(() => {
  if (state.currentView === 'overview') loadOverview();
  else if (state.currentView === 'accounts') loadAccounts();
  else if (state.currentView === 'account-detail' && state.activeAccountDetailId) {
    openAccountAnalytics(state.activeAccountDetailId, true);
  } else if (state.currentView === 'crm') {
    loadProspects();
  } else if (state.currentView === 'inbox') {
    loadInboxView();
  }
}, 650);

const scheduleLogRender = debounce(() => {
  renderLiveLogSnippets();
  if (state.currentView === 'console') renderConsoleLogs();
}, 180);

function connectSse() {
  if (state.sse) {
    try { state.sse.close(); } catch (_) {}
  }
  const dot = document.getElementById('sse-dot');
  const lbl = document.getElementById('sse-label');
  const pill = document.getElementById('sse-pulse-pill');

  const es = new EventSource('/api/events');
  state.sse = es;

  es.addEventListener('connected', () => {
    if (dot) dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
    if (lbl) lbl.textContent = 'Live';
    if (pill) pill.className = 'pill bg-emerald-500/10 text-emerald-200 border border-emerald-400/25';
  });

  es.addEventListener('log', (ev) => {
    try {
      const parsed = JSON.parse(ev.data);
      const item = parsed.payload || parsed;
      state.logsCache.unshift(item);
      if (state.logsCache.length > 200) state.logsCache.length = 200;
      scheduleLogRender();
    } catch (_) {}
  });

  es.addEventListener('worker_activity', (ev) => {
    try {
      const parsed = JSON.parse(ev.data);
      const act = parsed.payload || parsed;
      const acc = state.accounts.find(a => a.id === act.accountId);
      if (acc) {
        acc.liveActivity = act.phase === 'IDLE' ? null : act;
        patchCardActivityInPlace(acc);
        if (state.currentView === 'account-detail' && state.activeAccountDetailId === act.accountId && state.accountAnalytics?.account) {
          state.accountAnalytics.account.liveActivity = acc.liveActivity;
          updateAccountDetailHeaderStatus();
        }
      }
    } catch (_) {}
  });

  es.addEventListener('worker_status', () => scheduleActiveViewRefresh());
  es.addEventListener('account_alert', (ev) => {
    try {
      const d = JSON.parse(ev.data || '{}');
      const acc = state.accounts.find(a => a.id === d.accountId);
      const name = acc ? `@${acc.username}` : (d.accountId || 'Account');
      const msg = d.status === 'AUTH_REQUIRED'
        ? `${name} requires login — paste fresh cookies`
        : `${name} hit a verification/warning check and was paused`;
      showToast(msg, 'error');
    } catch (_) {}
    loadAccounts();
    scheduleActiveViewRefresh();
  });
  es.addEventListener('human_attention', (ev) => {
    try {
      const d = JSON.parse(ev.data || '{}');
      showToast(`Human reply needed for @${d.username}: ${d.reason || 'Out-of-script question'}`, 'warn');
    } catch (_) {}
    scheduleActiveViewRefresh();
  });
  es.addEventListener('quota', () => scheduleActiveViewRefresh());

  es.addEventListener('prospect_update', () => scheduleActiveViewRefresh());

  es.addEventListener('ai_call', () => {
    if (state.currentView === 'ai' || state.currentView === 'overview') loadAiDiagnostics();
  });

  es.onerror = () => {
    if (dot) dot.className = 'w-2 h-2 rounded-full bg-amber-400';
    if (lbl) lbl.textContent = 'Reconnecting...';
  };
}

// -------------------- DATA LOADING: OVERVIEW --------------------

async function loadOverview() {
  const id = ++reqSeq.overview;
  try {
    const [ovRes, accRes, logsRes] = await Promise.all([
      fetch(`/api/crm/overview?range=${encodeURIComponent(state.ovChartRange)}`).then(r => r.json()),
      fetch('/api/accounts').then(r => r.json()),
      fetch('/api/logs?limit=30').then(r => r.json()),
    ]);
    if (id !== reqSeq.overview) return;
    state.overview = ovRes;
    state.accounts = accRes.accounts || [];
    state.prospectStats = ovRes.prospectStats || {};
    state.aiDiagnostics = ovRes.aiDiagnostics || null;
    if (Array.isArray(logsRes.logs)) state.logsCache = logsRes.logs;

    applyBrandSettings(ovRes.workspace);
    renderOverviewMetrics();
    renderOverviewStockChart();
    renderFunnel(ovRes.analytics?.funnel || [], ovRes.prospectStats || {});
    renderLiveFleetMatrix();
    renderLiveLogSnippets();
    renderAiSnapshot();
    updateSidebarAndBadges();
  } catch (e) {
    console.error('Overview load failed:', e);
  }
}

function applyBrandSettings(ws) {
  if (!ws) return;
  const nameEl = document.getElementById('brand-name-display');
  const tagEl = document.getElementById('brand-tagline-display');
  if (nameEl && ws.brandName) nameEl.textContent = ws.brandName;
  if (tagEl && ws.brandTagline) tagEl.textContent = ws.brandTagline;
  if (ws.brandName) document.title = `${ws.brandName} | Outreach CRM`;
  document.body.classList.toggle('reduced-motion', !!ws.reducedMotion);
}

function updateSidebarAndBadges() {
  const ps = state.prospectStats || {};
  const istWin = state.overview?.istWindow;
  const activeCount = state.accounts.filter(a => a.workerStatus === 'running').length;

  const badgeCrm = document.getElementById('badge-crm-total');
  const badgeInbox = document.getElementById('badge-inbox-action');
  const badgeAcc = document.getElementById('badge-accounts-active');
  if (badgeCrm) badgeCrm.textContent = ps.total || 0;
  if (badgeInbox) badgeInbox.textContent = ps.inboxActionCount ?? ((ps.pendingApprovalCount || 0) + (ps.byStage?.REPLIED || 0) + (ps.interested || 0) + (ps.followupsDueNow || 0));
  if (badgeAcc) badgeAcc.textContent = `${activeCount}/${state.accounts.length}`;

  const shieldDot = document.getElementById('sidebar-shield-status');
  const challenges = state.accounts.filter(a => a.status === 'CHALLENGE' || a.status === 'AUTH_REQUIRED').length;
  if (shieldDot) {
    shieldDot.className = challenges > 0 ? 'w-2 h-2 rounded-full bg-rose-400 animate-ping' : 'w-2 h-2 rounded-full bg-emerald-400';
  }
  const winLbl = document.getElementById('sidebar-window-label');
  const dc = state.overview?.dailyCycle;
  if (winLbl && istWin) {
    const winRange = dc?.enabled && dc.startLabel && dc.endLabel
      ? `${dc.startLabel.replace(' IST', '')}–${dc.endLabel.replace(' IST', '')} IST`
      : `${istWin.startHour}:00-${istWin.endHour}:59 IST`;
    winLbl.textContent = istWin.inWindow
      ? `Cycle Open (${winRange})`
      : `Standby • Opens in ${istWin.minutesUntilOpen}m (${winRange})`;
  }
}

function renderOverviewMetrics() {
  const ov = state.overview;
  if (!ov) return;
  const analytics = ov.analytics || {};
  const today = analytics.today || {};
  const life = analytics.lifetime || {};
  const ps = ov.prospectStats || {};
  const isLife = state.metricScope === 'lifetime';

  const dateBadge = document.getElementById('ov-date-badge');
  if (dateBadge) dateBadge.textContent = `IST Date: ${analytics.todayIstKey || '--'}`;

  const activeWorkers = state.accounts.filter(a => a.workerStatus === 'running').length;
  document.getElementById('kpi-active-workers').textContent = activeWorkers;
  document.getElementById('kpi-total-accounts').textContent = `/ ${state.accounts.length} accounts`;
  document.getElementById('kpi-fleet-sub').textContent = isLife
    ? `All-time Reels watched: ${life.reelsWatched || 0}`
    : `Reels watched today: ${today.reelsWatched || 0}`;

  document.getElementById('kpi-likes-title').textContent = isLife ? 'All-Time Likes' : 'Likes Today (IST)';
  document.getElementById('kpi-likes-val').textContent = isLife ? (life.likes || 0) : (today.likes || 0);
  document.getElementById('kpi-comments-inline').textContent = isLife
    ? `${life.comments || 0} comments`
    : `${today.comments || 0} comments`;
  document.getElementById('kpi-likes-sub').textContent = isLife
    ? `Today (IST): ${today.likes || 0} likes`
    : `All-time: ${life.likes || 0} likes`;

  document.getElementById('kpi-dms-title').textContent = isLife ? 'Total Cold DMs Sent' : 'Cold DMs Today (IST)';
  document.getElementById('kpi-cold-dms-val').textContent = isLife ? (life.coldDms || 0) : (ps.coldDmsToday || today.coldDms || 0);
  document.getElementById('kpi-inbox-replies-inline').textContent = isLife
    ? `${ps.replied || 0} prospect replies`
    : `${today.inboundReplies || 0} inbox replies`;
  document.getElementById('kpi-dms-sub').textContent = `Total contacted: ${ps.contacted || 0}`;

  const contacted = ps.contacted || 0;
  const replied = ps.replied || 0;
  const rate = contacted > 0 ? Math.round((replied / contacted) * 100) : 0;
  document.getElementById('kpi-reply-rate').textContent = `${rate}%`;
  const by = ps.byStage || {};
  const queuedReady = ps.queuedReady ?? ((by.NEW || 0) + (by.DISCOVERED || 0) + (by.RESEARCHING || 0) + (by.QUALIFIED || 0) + (by.READY_FOR_OUTREACH || 0));
  document.getElementById('kpi-queued-inline').textContent = `${queuedReady} new`;
  document.getElementById('kpi-followups-sub').textContent = `${ps.followupsDueNow || 0} follow-ups due • ${ps.pendingApprovalCount || 0} needing review`;

  document.getElementById('kpi-calls-booked').textContent = ps.callsBooked || 0;
  document.getElementById('kpi-interested-inline').textContent = `${ps.interested || 0} interested`;
  document.getElementById('kpi-pipeline-value').textContent = `Pipeline Value: $${(ps.pipelineValue || 0).toLocaleString()}`;
}

function setOvChartRange(range) {
  state.ovChartRange = range;
  document.querySelectorAll('#ov-range-tabs button').forEach(btn => {
    const active = btn.dataset.range === range;
    btn.className = active
      ? 'px-2.5 py-1 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-slate-300 hover:text-white cursor-pointer';
  });
  loadOverview();
}

function setOvChartMetric(metric) {
  state.ovChartMetric = metric;
  document.querySelectorAll('#ov-metric-tabs button').forEach(btn => {
    const active = btn.dataset.metric === metric;
    btn.className = active
      ? 'px-3 py-1 rounded-full bg-purple-500/25 text-purple-100 border border-purple-400/40 font-semibold cursor-pointer'
      : 'px-3 py-1 rounded-full bg-white/5 text-slate-300 border border-white/10 hover:text-white cursor-pointer';
  });
  renderOverviewStockChart();
}

function setOvChartMode(mode) {
  state.ovChartMode = mode;
  document.querySelectorAll('#ov-mode-tabs button').forEach(btn => {
    const active = btn.dataset.mode === mode;
    btn.className = active
      ? 'px-2.5 py-1 rounded-md font-semibold bg-emerald-500/25 text-emerald-200 cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-slate-300 hover:text-white cursor-pointer';
  });
  renderOverviewStockChart();
}

function renderOverviewStockChart() {
  const analytics = state.overview?.analytics;
  if (!analytics) return;
  renderStockChartInto({
    prefix: 'ov',
    series: analytics.series || [],
    range: analytics.range || state.ovChartRange || '14d',
    metric: state.ovChartMetric,
    mode: state.ovChartMode,
    height: 230,
  });
}

function renderFunnel(funnel, stats) {
  const host = document.getElementById('funnel-container');
  if (!host) return;
  const maxCount = Math.max(1, stats.total || 1, ...funnel.map(f => f.count));
  const palette = ['bg-slate-400', 'bg-amber-400', 'bg-sky-400', 'bg-indigo-400', 'bg-purple-400', 'bg-emerald-400'];

  host.innerHTML = funnel.map((step, idx) => {
    const pct = Math.max(step.count > 0 ? 6 : 0, Math.round((step.count / maxCount) * 100));
    return `
      <div class="space-y-1">
        <div class="flex items-center justify-between text-xs">
          <span class="text-slate-300 font-medium">${esc(step.label)}</span>
          <span class="font-bold text-white tabular-nums">${step.count}</span>
        </div>
        <div class="w-full h-2 rounded-full bg-white/5 overflow-hidden">
          <div class="h-full rounded-full ${palette[idx % palette.length]} transition-all duration-300" style="width:${pct}%"></div>
        </div>
      </div>
    `;
  }).join('');
}

function fmtQuotaPair(used, limit) {
  const u = used ?? 0;
  const l = limit ?? 0;
  if (l === 0 && u > 0) return `${u} <span class="text-[9px] text-slate-400">(cap 0)</span>`;
  return `${u}/${l}`;
}

function workerPhaseBadge(running, accStatus, act, acc) {
  const phase = act?.phase || '';
  if (running) {
    if (phase === 'COOLDOWN' || phase === 'DM_INTERVAL' || phase === 'RECOVERING') {
      return { cls: 'bg-amber-500/20 text-amber-200 border-amber-400/35', label: 'Cooldown' };
    }
    if (phase === 'SESSION_BREAK' || phase === 'SLEEPING') {
      return { cls: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/35', label: phase === 'SLEEPING' ? 'Sleeping' : 'On Break' };
    }
    if (phase === 'STAGGER' || phase === 'STARTING') {
      return { cls: 'bg-sky-500/20 text-sky-200 border-sky-400/35', label: 'Starting' };
    }
    return { cls: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35', label: 'Running' };
  }
  if (accStatus === 'CHALLENGE') return { cls: 'bg-rose-500/20 text-rose-200 border-rose-400/35', label: 'Verify Needed' };
  if (accStatus === 'AUTH_REQUIRED') return { cls: 'bg-amber-500/20 text-amber-200 border-amber-400/35', label: 'Login Needed' };
  if (acc?.inactiveCode === 'IP_LIMIT') return { cls: 'bg-sky-500/15 text-sky-200 border-sky-400/30', label: 'IP Limit' };
  if (acc?.inactiveCode === 'DISABLED') return { cls: 'bg-zinc-600/25 text-zinc-400 border-white/10', label: 'Disabled' };
  return { cls: 'bg-slate-500/20 text-slate-300 border-white/15', label: 'Paused' };
}

function inactiveDetailClass(acc) {
  if (acc?.status === 'CHALLENGE') return 'text-rose-300 font-medium';
  if (acc?.status === 'AUTH_REQUIRED' || !acc?.authenticated) return 'text-amber-300 font-medium';
  if (acc?.inactiveCode === 'IP_LIMIT') return 'text-sky-300';
  return 'text-slate-400';
}

function renderWorkerCountdown(running, act) {
  if (act?.nextActionAt) {
    const cd = formatCountdown(act.nextActionAt);
    const txt = cd === 'now' ? 'Resuming...' : `Resumes in ${cd}`;
    return `<span data-countdown="${esc(act.nextActionAt)}" data-countdown-prefix="Resumes in " data-countdown-done="Resuming..." class="text-amber-300 font-semibold tabular-nums shrink-0">${txt}</span>`;
  }
  if (running && act?.nextCooldownAt) {
    const cd = formatCountdown(act.nextCooldownAt);
    const txt = cd === 'now' ? 'Cooldown soon' : `Cooldown in ${cd}`;
    return `<span data-countdown="${esc(act.nextCooldownAt)}" data-countdown-prefix="Cooldown in " data-countdown-done="Cooldown soon" class="text-sky-300/90 font-medium tabular-nums shrink-0">${txt}</span>`;
  }
  return '';
}

function renderLiveFleetMatrix() {
  const host = document.getElementById('live-fleet-matrix');
  if (!host) return;
  if (!state.accounts.length) {
    host.innerHTML = '<div class="col-span-2 text-xs text-slate-400 py-6 text-center">No accounts connected yet. Click "Add Account" to add one.</div>';
    return;
  }

  host.innerHTML = state.accounts.map(acc => {
    const running = acc.workerStatus === 'running';
    const act = acc.liveActivity;
    const st = acc.stats || {};
    const badge = workerPhaseBadge(running, acc.status, act, acc);
    const countdown = renderWorkerCountdown(running, act);
    const totalSec = st.totalWarmupSec || 0;
    const totalColor = totalSec >= 3600 ? 'text-emerald-300' : totalSec >= 1800 ? 'text-sky-200' : 'text-purple-200';
    const sesAttr = running && st.sessionStartedAt ? st.sessionStartedAt : '';

    return `
      <div onclick="openAccountAnalytics('${esc(acc.id)}', false, 'overview')"
        class="glass-subtle p-3 space-y-2 border cursor-pointer transition hover:border-purple-400/45 ${running ? 'border-emerald-400/25' : acc.status === 'AUTH_REQUIRED' ? 'border-amber-400/35' : acc.status === 'CHALLENGE' ? 'border-rose-400/35' : 'border-white/10'}">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="text-xs font-bold text-white truncate hover:text-purple-200">@${esc(acc.username)}</span>
              <span class="text-[9px] text-purple-300/80 font-semibold">Graphs ↗</span>
            </div>
            <div class="text-[10px] text-slate-400 truncate">Day ${st.daysOld || 1}/14 • ${esc(acc.safetyProfile)} • ${st.sessionsCount || 0} runs</div>
          </div>
          <span data-acc-badge="${esc(acc.id)}" class="pill border ${badge.cls}">${esc(badge.label)}</span>
        </div>

        <div class="text-[11px] bg-black/30 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 min-h-[28px]">
          <span data-acc-detail="${esc(acc.id)}" class="truncate ${running ? 'text-slate-200' : inactiveDetailClass(acc)}">${running ? esc(act?.detail || 'Warmup active') : esc(acc.inactiveReason || 'Idle — ready to start')}</span>
          <span data-acc-cd="${esc(acc.id)}">${countdown}</span>
        </div>

        <div class="grid grid-cols-3 gap-1.5 text-center text-[10px] tabular-nums">
          <div class="bg-white/5 rounded py-1">
            <div class="text-slate-400">Likes</div>
            <div class="text-white font-semibold">${fmtQuotaPair(st.likesToday, st.dailyLikesLimit ?? 5)}</div>
          </div>
          <div class="bg-white/5 rounded py-1">
            <div class="text-slate-400">Comments</div>
            <div class="text-white font-semibold">${fmtQuotaPair(st.commentsToday, st.dailyCommentsLimit ?? 0)}</div>
          </div>
          <div class="bg-white/5 rounded py-1">
            <div class="text-slate-400">Cold DMs</div>
            <div class="text-emerald-300 font-semibold">${fmtQuotaPair(st.coldDmsToday, st.coldDmCap ?? 0)}</div>
          </div>
        </div>

        <div class="flex items-center justify-between text-[10px] text-slate-400 px-1 pt-0.5 tabular-nums">
          <span>Session: <strong class="${running ? 'text-emerald-300' : 'text-slate-400'}" ${sesAttr ? `data-session-start="${esc(sesAttr)}"` : ''}>${running ? formatHms(st.sessionElapsedSec || 0) : '00:00:00'}</strong></span>
          <span>Today: <strong class="text-sky-200" data-today-base="${st.todayBaseSec ?? st.todayElapsedSec ?? 0}" ${sesAttr ? `data-today-start="${esc(sesAttr)}"` : ''}>${formatWarmupTotal(st.todayElapsedSec || 0)}</strong></span>
          <span>Total: <strong class="${totalColor}" data-warmup-base="${st.totalWarmupBaseSec ?? totalSec}" ${sesAttr ? `data-warmup-start="${esc(sesAttr)}"` : ''}>${formatWarmupTotal(totalSec)}</strong></span>
        </div>
      </div>
    `;
  }).join('');

  renderWarmupTimersTable();
  tickWarmupTimers();
}

function renderWarmupTimersTable() {
  const body = document.getElementById('warmup-timers-body');
  if (!body) return;
  if (!state.accounts.length) {
    body.innerHTML = '<tr><td colspan="7" class="py-4 text-center text-slate-500">No accounts found.</td></tr>';
    return;
  }

  body.innerHTML = state.accounts.map(acc => {
    const running = acc.workerStatus === 'running';
    const st = acc.stats || {};
    const sesStart = running && st.sessionStartedAt ? st.sessionStartedAt : '';
    const baseSec = st.totalWarmupBaseSec ?? st.totalWarmupSec ?? 0;
    const todayBase = st.todayBaseSec ?? st.todayElapsedSec ?? 0;
    const gateRem = st.warmupGateRemainingSec ?? 3600;
    const gateText = !running
      ? 'Idle (1h on start)'
      : gateRem <= 0
      ? 'Unlocked (60m+ done)'
      : `Warmup Lock: ${Math.floor(gateRem / 60)}m ${String(gateRem % 60).padStart(2, '0')}s`;
    const gateCls = !running
      ? 'text-slate-400'
      : gateRem <= 0
      ? 'text-emerald-300 font-semibold'
      : 'text-amber-300 font-semibold';
    const totalSec = st.totalWarmupSec || 0;
    const totalColor = totalSec >= 3600 ? 'text-emerald-300' : totalSec >= 1800 ? 'text-sky-200' : 'text-purple-200';

    return `
      <tr onclick="openAccountAnalytics('${esc(acc.id)}', false, 'overview')" class="hover:bg-purple-500/10 cursor-pointer transition">
        <td class="py-2.5 pr-3 font-semibold text-white">@${esc(acc.username)} <span class="text-[10px] text-purple-300/80 font-normal ml-1">Open Graph ↗</span></td>
        <td class="py-2.5 px-3">
          <span class="pill border ${running ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35' : 'bg-slate-500/20 text-slate-300 border-white/15'}">${running ? 'Running' : esc(acc.status || 'Paused')}</span>
        </td>
        <td class="py-2.5 px-3 font-mono ${running ? 'text-emerald-300 font-bold' : 'text-slate-500'}" ${sesStart ? `data-session-start="${esc(sesStart)}"` : ''}>${running ? formatHms(st.sessionElapsedSec || 0) : '00:00:00'}</td>
        <td class="py-2.5 px-3 font-mono text-sky-200 font-semibold" data-today-base="${todayBase}" ${sesStart ? `data-today-start="${esc(sesStart)}"` : ''}>${formatWarmupTotal(st.todayElapsedSec || 0)}</td>
        <td class="py-2.5 px-3 font-mono ${totalColor} font-bold" data-warmup-base="${baseSec}" ${sesStart ? `data-warmup-start="${esc(sesStart)}"` : ''}>${formatWarmupTotal(totalSec)}</td>
        <td class="py-2.5 px-3 text-[11px] ${gateCls}" ${sesStart ? `data-gate-start="${esc(sesStart)}"` : ''}>${gateText}</td>
        <td class="py-2.5 pl-3 text-right text-[11px] text-slate-400">${esc(formatIstTimestamp(st.lastSessionStartedAt || sesStart))}</td>
      </tr>
    `;
  }).join('');
}

function renderLiveLogSnippets() {
  const host = document.getElementById('ov-live-logs');
  if (!host) return;
  const rows = state.logsCache.slice(0, 14);
  if (!rows.length) {
    host.innerHTML = '<div class="text-slate-500 text-xs">No recent activity yet.</div>';
    return;
  }
  const lvlColor = { success: 'text-emerald-300', error: 'text-rose-300', warn: 'text-amber-300', info: 'text-slate-300' };
  host.innerHTML = rows.map(l => `
    <div class="flex items-start gap-2 leading-snug border-b border-white/5 pb-1">
      <span class="text-slate-500 shrink-0 tabular-nums">${esc(formatIstTimestamp(l.created_at).split(',').pop()?.trim() || '')}</span>
      <span class="text-purple-300 shrink-0">[${esc(l.account_id)}]</span>
      <span class="${lvlColor[l.level] || 'text-slate-300'} break-words">${esc(l.message)}</span>
    </div>
  `).join('');
}

function renderAiSnapshot() {
  const d = state.aiDiagnostics;
  if (!d) return;
  document.getElementById('ov-ai-primary').textContent = `${d.primaryProvider}/${d.primaryModel}`;
  document.getElementById('ov-ai-last').textContent = d.lastWorking
    ? `${d.lastWorking.provider}/${d.lastWorking.model}`
    : 'Ready';
  document.getElementById('ov-ai-failovers').textContent = d.counters?.fallbackSuccesses || 0;
}

// -------------------- BATCH START / ORGANIC STOP --------------------

async function safeBatchStart() {
  try {
    const res = await fetch('/api/accounts/batch/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Batch start failed');
    const hasBlocked = (data.needsLogin?.length || 0) + (data.challenged?.length || 0) > 0;
    showToast(data.message, hasBlocked ? 'warn' : 'success');
    loadOverview();
    loadAccounts();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function verifyAccountsPreflight() {
  try {
    const res = await fetch('/api/accounts/verify-preflight', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Verification failed');
    const bad = [...(data.needsLogin || []), ...(data.challenged || [])];
    if (bad.length === 0) {
      showToast(`All ${data.readyCount}/${data.totalChecked} accounts verified & ready`, 'success');
    } else {
      showToast(`${data.readyCount}/${data.totalChecked} ready — need attention: ${bad.map(x => '@' + x.username).join(', ')}`, 'warn');
    }
    await loadAccounts();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function organicStopAll() {
  try {
    showToast('Pausing active accounts...', 'warn');
    const res = await fetch('/api/accounts/batch/stop-organic', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Pause failed');
    showToast(data.message, 'success');
    loadOverview();
    loadAccounts();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function toggleWorker(id, action) {
  try {
    const res = await fetch(`/api/accounts/${id}/${action}`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Failed to ${action}`);
    showToast(data.message, 'success');
    loadOverview();
    loadAccounts();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// -------------------- LEADS CRM (TABLE, KANBAN, SLIDE-OVER DRAWER) --------------------

const debouncedLoadProspects = debounce(() => loadProspects(), 240);

function setCrmViewMode(mode) {
  state.crmMode = mode;
  document.getElementById('crm-table-wrapper').classList.toggle('hidden', mode !== 'table');
  document.getElementById('crm-kanban-wrapper').classList.toggle('hidden', mode !== 'kanban');
  document.getElementById('crm-mode-table').className = mode === 'table'
    ? 'px-3 py-1.5 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
    : 'px-3 py-1.5 rounded-md font-medium text-slate-300 hover:text-white cursor-pointer';
  document.getElementById('crm-mode-kanban').className = mode === 'kanban'
    ? 'px-3 py-1.5 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
    : 'px-3 py-1.5 rounded-md font-medium text-slate-300 hover:text-white cursor-pointer';
  renderProspects();
}

const CRM_SOURCE_LABELS = {
  manual: 'Your IG Links',
  coach_1000_exclusive: 'Exclusive Coaches',
  coach_1000_new_small: 'Small Coaches',
  coach_social_335: 'Social Coaches',
};

function formatSourceLabel(src) {
  if (!src) return 'Manual';
  if (CRM_SOURCE_LABELS[src]) return CRM_SOURCE_LABELS[src];
  return String(src).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function cleanDisplayNiche(niche, category) {
  const raw = String(niche || '').trim();
  if (!raw || /^(undefined|null|none|n\/a|na|-|--)$/i.test(raw)) return '';
  if (category && raw.toLowerCase() === String(category).toLowerCase()) return '';
  return raw.slice(0, 48);
}

function toIstDateInputValue(utcOrIso) {
  if (!utcOrIso) return '';
  const norm = utcOrIso.includes('T') ? utcOrIso : utcOrIso.replace(' ', 'T') + 'Z';
  const d = new Date(norm);
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function fromDateInputToIso(dateStr, originalIso) {
  if (!dateStr) return null;
  if (originalIso && toIstDateInputValue(originalIso) === dateStr) {
    return originalIso;
  }
  const parsed = new Date(`${dateStr}T12:00:00+05:30`);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function resolveAccountHandle(accountId) {
  if (!accountId) return '';
  const acc = state.accounts.find(a => a.id === accountId);
  return acc ? `@${acc.username}` : accountId;
}

function nextScriptLabelForLead(p) {
  if (['REPLIED', 'INTERESTED', 'CALL_REQUESTED'].includes(p.stage)) return 'Send Msg 2 Reply';
  if (p.stage === 'CALL_BOOKED') return 'Call Scheduled';
  const isDue = ['WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(p.stage)
    && p.next_followup_at
    && Date.parse(p.next_followup_at) <= Date.now();
  if (p.stage === 'FOLLOW_UP_PENDING' || isDue) return 'Send Msg 3 Follow-Up';
  if (p.stage === 'WAITING_FOR_REPLY' || p.dm_sent_at) return 'Waiting (Msg 1 Sent)';
  return 'Msg 1 Intro';
}

function filterCrmSource(source) {
  state.crmSourceFilter = source;
  state.crmPage = 0;
  loadProspects();
}

function filterCrmStage(stage) {
  state.crmStageFilter = stage;
  state.crmPage = 0;
  loadProspects();
}

function resetCrmPageAndLoad() {
  state.crmPage = 0;
  loadProspects();
}

function changeCrmPage(delta) {
  const limit = parseInt(document.getElementById('crm-page-size')?.value || '100', 10) || 100;
  const maxPage = Math.max(0, Math.ceil((state.crmTotalFiltered || 0) / limit) - 1);
  const next = Math.max(0, Math.min(maxPage, (state.crmPage || 0) + delta));
  if (next !== state.crmPage) {
    state.crmPage = next;
    loadProspects();
  }
}

async function loadProspects() {
  try {
    const q = document.getElementById('crm-search')?.value || '';
    const category = document.getElementById('crm-category-filter')?.value || '';
    const followerTier = document.getElementById('crm-tier-filter')?.value || '';
    const assigned = document.getElementById('crm-account-filter')?.value || '';
    const limit = parseInt(document.getElementById('crm-page-size')?.value || '100', 10) || 100;
    const offset = (state.crmPage || 0) * limit;

    state.crmCategoryFilter = category;
    state.crmTierFilter = followerTier;

    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    });
    if (state.crmStageFilter) params.set('stage', state.crmStageFilter);
    if (state.crmSourceFilter) params.set('source', state.crmSourceFilter);
    if (category) params.set('category', category);
    if (followerTier) params.set('followerTier', followerTier);
    if (assigned) params.set('assignedAccountId', assigned);
    if (q.trim()) params.set('search', q.trim());

    const [statsRes, listRes] = await Promise.all([
      fetch('/api/prospects/stats').then(r => r.json()),
      fetch(`/api/prospects?${params.toString()}`).then(r => r.json()),
    ]);
    state.prospectStats = statsRes.stats || {};
    state.prospects = listRes.prospects || [];
    state.crmTotalFiltered = listRes.totalFiltered ?? state.prospects.length;
    state.prospectFacets = listRes.facets || statsRes.facets || { bySource: [], byCategory: [] };

    // Populate category filter dropdown from database facets while keeping selection
    const catFilter = document.getElementById('crm-category-filter');
    if (catFilter && Array.isArray(state.prospectFacets?.byCategory)) {
      const prevCat = category;
      catFilter.innerHTML = '<option value="">All Categories</option>' +
        state.prospectFacets.byCategory
          .filter(c => c.category)
          .map(c => `<option value="${esc(c.category)}">${esc(c.category)} (${c.count})</option>`)
          .join('');
      catFilter.value = prevCat;
    }

    // Populate account filter dropdown once
    const accFilter = document.getElementById('crm-account-filter');
    if (accFilter && state.accounts.length && accFilter.options.length <= 1) {
      for (const a of state.accounts) {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = `@${a.username}`;
        accFilter.appendChild(opt);
      }
    }

    renderCrmSourceChips();
    renderCrmStageChips();
    renderProspects();
    renderCrmPagination(limit);
    updateSidebarAndBadges();
  } catch (e) {
    console.error('CRM load failed:', e);
  }
}

function renderCrmSourceChips() {
  const host = document.getElementById('crm-source-chips');
  if (!host) return;
  const total = state.prospectStats?.total || 0;
  const sources = (state.prospectFacets?.bySource || []).slice().sort((a, b) => {
    if (a.source === 'manual') return -1;
    if (b.source === 'manual') return 1;
    return (b.count || 0) - (a.count || 0);
  });
  const defs = [{ key: '', label: `All Lists (${total})` }].concat(
    sources.map(s => ({ key: s.source, label: `${formatSourceLabel(s.source)} (${s.count})` }))
  );
  host.innerHTML = defs.map(d => {
    const active = state.crmSourceFilter === d.key;
    const isManual = d.key === 'manual';
    return `<button onclick="filterCrmSource('${esc(d.key)}')" class="px-2.5 py-1 rounded-full text-[11px] font-semibold transition cursor-pointer ${
      active
        ? 'bg-emerald-500/30 text-white border border-emerald-400/50'
        : isManual
          ? 'bg-sky-500/15 text-sky-200 border border-sky-400/30 hover:bg-sky-500/25'
          : 'bg-white/5 text-slate-300 border border-white/10 hover:bg-white/10'
    }">${esc(d.label)}</button>`;
  }).join('');
}

function renderCrmStageChips() {
  const host = document.getElementById('crm-stage-chips');
  if (!host) return;
  const stats = state.prospectStats || {};
  const by = stats.byStage || {};
  const total = stats.total || 0;
  const queuedCount = stats.queuedReady ?? ((by.NEW || 0) + (by.DISCOVERED || 0) + (by.RESEARCHING || 0) + (by.QUALIFIED || 0) + (by.READY_FOR_OUTREACH || 0));
  const messagedCount = (by.MESSAGE_SENT || 0) + (by.WAITING_FOR_REPLY || 0) + (by.FOLLOW_UP_PENDING || 0);
  const dueCount = stats.followupsDueNow || 0;
  const defs = [
    { key: '', label: `All (${total})` },
    { key: 'FOLLOWUP_DUE', label: `Follow-Up Due (${dueCount})`, warn: dueCount > 0 },
    { key: 'QUEUED', label: `Queued (${queuedCount})` },
    { key: 'WARMED_TOUCH_1', label: `Warmed Touch 1 (${by.WARMED_TOUCH_1 || 0})` },
    { key: 'MESSAGE_DRAFTED', label: `Needs Review (${by.MESSAGE_DRAFTED || 0})` },
    { key: 'MESSAGED', label: `Messaged / Waiting (${messagedCount})` },
    { key: 'INTERESTED_GROUP', label: `Replied / Interested (${(by.REPLIED || 0) + (by.INTERESTED || 0) + (by.CALL_REQUESTED || 0)})` },
    { key: 'CALL_BOOKED', label: `Booked (${by.CALL_BOOKED || 0})` },
    { key: 'FAILED', label: `Skipped (${by.FAILED || 0})` },
  ];
  host.innerHTML = defs.map(d => {
    const active = state.crmStageFilter === d.key;
    return `<button onclick="filterCrmStage('${d.key}')" class="px-2.5 py-1 rounded-full text-[11px] font-semibold transition cursor-pointer ${
      active
        ? 'bg-purple-600/45 text-white border border-purple-400/50'
        : d.warn
          ? 'bg-amber-500/20 text-amber-200 border border-amber-400/35 hover:bg-amber-500/30'
          : 'bg-white/5 text-slate-300 border border-white/10 hover:bg-white/10'
    }">${esc(d.label)}</button>`;
  }).join('');
}

function renderCrmPagination(limit) {
  const meta = document.getElementById('crm-page-meta');
  const pageNum = document.getElementById('crm-page-num');
  const prevBtn = document.getElementById('crm-prev-btn');
  const nextBtn = document.getElementById('crm-next-btn');
  const total = state.crmTotalFiltered || 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const curPage = Math.min(state.crmPage || 0, totalPages - 1);
  const start = total === 0 ? 0 : curPage * limit + 1;
  const end = Math.min(total, curPage * limit + state.prospects.length);
  if (meta) meta.textContent = `Showing ${start}-${end} of ${total.toLocaleString()} leads`;
  if (pageNum) pageNum.textContent = `Page ${curPage + 1} / ${totalPages}`;
  if (prevBtn) prevBtn.disabled = curPage <= 0;
  if (nextBtn) nextBtn.disabled = curPage + 1 >= totalPages;
}

function stageBadge(stage) {
  const map = {
    NEW: 'bg-slate-500/20 text-slate-300 border-white/15',
    READY_FOR_OUTREACH: 'bg-sky-500/20 text-sky-200 border-sky-400/30',
    WARMED_TOUCH_1: 'bg-teal-500/20 text-teal-200 border-teal-400/35',
    MESSAGE_DRAFTED: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
    MESSAGE_SENT: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/30',
    WAITING_FOR_REPLY: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/30',
    REPLIED: 'bg-purple-500/25 text-purple-200 border-purple-400/35',
    INTERESTED: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35',
    CALL_REQUESTED: 'bg-emerald-500/30 text-emerald-100 border-emerald-400/45',
    CALL_BOOKED: 'bg-emerald-600/35 text-white border-emerald-300/50',
    FOLLOW_UP_PENDING: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
    NEEDS_HUMAN: 'bg-rose-500/25 text-rose-100 border-rose-400/45',
    NOT_INTERESTED: 'bg-zinc-600/25 text-zinc-400 border-white/10',
    FAILED: 'bg-rose-500/20 text-rose-200 border-rose-400/30',
    CLOSED: 'bg-zinc-600/25 text-zinc-400 border-white/10',
  };
  const labels = {
    NEW: 'New',
    DISCOVERED: 'Discovered',
    RESEARCHING: 'Checking Profile',
    QUALIFIED: 'Ready',
    READY_FOR_OUTREACH: 'Ready',
    WARMED_TOUCH_1: 'Warmed (Touch 1)',
    ENGAGEMENT_COMPLETED: 'Engaged',
    MESSAGE_DRAFTED: 'Needs Review',
    MESSAGE_SENT: 'Messaged',
    WAITING_FOR_REPLY: 'Waiting Reply',
    REPLIED: 'Replied',
    INTERESTED: 'Interested',
    CALL_REQUESTED: 'Call Requested',
    CALL_BOOKED: 'Call Booked',
    FOLLOW_UP_PENDING: 'Follow-Up Sent',
    NEEDS_HUMAN: 'Needs Human',
    NOT_INTERESTED: 'Not Interested',
    FAILED: 'Skipped',
    CLOSED: 'Closed',
  };
  return `<span class="pill border ${map[stage] || map.NEW}">${esc(labels[stage] || stage)}</span>`;
}

function entryPointLabel(ep) {
  const map = {
    ACTIVE_STORY: 'Story Reply',
    STORY_REPLY: 'Story Reply',
    HIGHLIGHT_REPLY: 'Highlight',
    HIGHLIGHT: 'Highlight',
    EXPLICIT_CTA: 'Bio / Post CTA',
    STANDARD_DM: 'Direct DM',
  };
  return map[ep] || 'Direct DM';
}

function renderProspects() {
  if (state.crmMode === 'kanban') {
    renderProspectsKanban();
    return;
  }
  const tbody = document.getElementById('crm-table-body');
  if (!tbody) return;
  if (!state.prospects.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="px-4 py-10 text-center text-slate-400">No leads match your current filter. Click "+ Import Leads" to add Instagram profiles.</td></tr>';
    return;
  }

  const nowMs = Date.now();
  tbody.innerHTML = state.prospects.map(p => {
    const cleanNiche = cleanDisplayNiche(p.niche, p.category);
    const catLabel = p.category || cleanNiche || 'General Coaching';
    const isDue = ['WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(p.stage)
      && p.next_followup_at
      && Date.parse(p.next_followup_at) <= nowMs;
    const accHandle = resolveAccountHandle(p.assigned_account_id);
    const scriptCue = nextScriptLabelForLead(p);
    const profileHref = p.profile_url || `https://www.instagram.com/${p.username}/`;

    return `
      <tr onclick="openLeadDrawer('${esc(p.id)}')" class="hover:bg-white/[0.04] cursor-pointer transition">
        <td class="px-4 py-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-full bg-purple-500/20 border border-purple-400/25 flex items-center justify-center font-bold text-purple-200 shrink-0">${esc((p.full_name || p.username || '?')[0].toUpperCase())}</div>
            <div class="min-w-0">
              <div class="font-semibold text-white truncate max-w-[200px]">${esc(p.full_name || '@' + p.username)}</div>
              <div class="text-[11px] text-purple-300/90 truncate">@${esc(p.username)}${p.followers ? ` <span class="text-slate-400">• ${esc(p.followers)}</span>` : ''}</div>
            </div>
          </div>
        </td>
        <td class="px-3 py-3">
          <div class="flex flex-col gap-0.5">
            <span class="text-[11px] font-medium text-white truncate max-w-[180px]">${esc(catLabel)}</span>
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-slate-300">${esc(formatSourceLabel(p.source))}</span>
              ${cleanNiche ? `<span class="text-[10px] text-slate-400 truncate max-w-[130px]">${esc(cleanNiche)}</span>` : ''}
            </div>
          </div>
        </td>
        <td class="px-3 py-3">${stageBadge(p.stage)}</td>
        <td class="px-3 py-3 tabular-nums text-slate-300">${p.dm_sent_at ? esc(formatIstTimestamp(p.dm_sent_at)) : '<span class="text-slate-500">Not sent</span>'}</td>
        <td class="px-3 py-3 tabular-nums">
          ${p.next_followup_at
            ? `<div class="${isDue ? 'text-amber-200 font-semibold' : 'text-slate-300'}">${esc(formatIstTimestamp(p.next_followup_at))}</div>
               ${isDue ? '<span class="text-[10px] text-amber-300 font-bold">Due Now</span>' : `<span class="text-[10px] text-slate-500">Step ${p.sequence_step || 1}</span>`}`
            : '<span class="text-slate-500">—</span>'}
        </td>
        <td class="px-3 py-3">
          <div class="text-[11px] text-slate-200">${accHandle ? esc(accHandle) : '<span class="text-slate-500">Unassigned</span>'}</div>
          <div class="text-[10px] text-sky-300/90">${esc(scriptCue)}</div>
        </td>
        <td class="px-4 py-3 text-right whitespace-nowrap" onclick="event.stopPropagation()">
          <a href="${esc(profileHref)}" target="_blank" rel="noopener"
            class="px-2 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-purple-200 text-[11px] font-medium mr-1 inline-block">Profile ↗</a>
          <button onclick="openLeadDrawer('${esc(p.id)}')" class="px-2.5 py-1 rounded-lg btn-ghost text-[11px] cursor-pointer">Open Lead</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderProspectsKanban() {
  const grid = document.getElementById('crm-kanban-grid');
  if (!grid) return;
  const cols = [
    { key: 'NEW', title: 'Queued Leads', match: s => ['NEW', 'DISCOVERED', 'RESEARCHING', 'QUALIFIED', 'READY_FOR_OUTREACH', 'WARMED_TOUCH_1'].includes(s) },
    { key: 'MESSAGE_DRAFTED', title: 'Needs Review', match: s => s === 'MESSAGE_DRAFTED' },
    { key: 'WAITING_FOR_REPLY', title: 'Messaged / Follow-Up', match: s => ['MESSAGE_SENT', 'WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(s) },
    { key: 'REPLIED', title: 'Replied', match: s => s === 'REPLIED' },
    { key: 'INTERESTED', title: 'Interested', match: s => ['INTERESTED', 'CALL_REQUESTED'].includes(s) },
    { key: 'CALL_BOOKED', title: 'Calls Booked', match: s => s === 'CALL_BOOKED' },
  ];

  grid.innerHTML = cols.map(col => {
    const items = state.prospects.filter(p => col.match(p.stage));
    return `
      <div class="kanban-col p-3 flex flex-col max-h-[640px]">
        <div class="flex items-center justify-between pb-2.5 mb-2 border-b border-white/10">
          <span class="text-xs font-bold text-white">${esc(col.title)}</span>
          <span class="pill bg-white/10 text-slate-200 tabular-nums">${items.length}</span>
        </div>
        <div class="space-y-2 overflow-y-auto pr-1 flex-1">
          ${items.slice(0, 60).map(p => `
            <div onclick="openLeadDrawer('${esc(p.id)}')" class="glass-subtle p-2.5 space-y-1.5 cursor-pointer hover:border-purple-400/40 transition">
              <div class="flex items-center justify-between gap-1">
                <span class="text-xs font-bold text-white truncate">@${esc(p.username)}</span>
                <span class="text-[10px] text-slate-400 truncate">${esc(p.followers || '')}</span>
              </div>
              <div class="text-[11px] text-slate-300 truncate">${esc(p.full_name || p.category || 'Instagram Coach')}</div>
              <div class="text-[10px] text-purple-300/90 truncate">${esc(p.category || formatSourceLabel(p.source))}</div>
              ${p.dm_sent_at ? `<div class="text-[10px] text-slate-400">Sent: ${esc(formatIstTimestamp(p.dm_sent_at))}</div>` : ''}
              ${p.next_followup_at ? `<div class="text-[10px] text-amber-200">Follow-up: ${esc(formatIstTimestamp(p.next_followup_at))}</div>` : ''}
            </div>
          `).join('') || '<div class="text-[11px] text-slate-500 text-center py-6">Empty</div>'}
        </div>
      </div>
    `;
  }).join('');
}

// -------------------- SLIDE-OVER LEAD DRAWER --------------------

function setDrawerScriptTabStyle(step) {
  state.activeDrawerScriptStep = step;
  const styles = {
    1: {
      active: 'px-2 py-1 rounded bg-purple-600 text-white text-[10px] font-bold border border-purple-300/60 cursor-pointer',
      idle: 'px-2 py-1 rounded bg-purple-500/15 text-purple-200 text-[10px] font-semibold hover:bg-purple-500/30 cursor-pointer',
    },
    2: {
      active: 'px-2 py-1 rounded bg-emerald-600 text-white text-[10px] font-bold border border-emerald-300/60 cursor-pointer',
      idle: 'px-2 py-1 rounded bg-emerald-500/15 text-emerald-200 text-[10px] font-semibold hover:bg-emerald-500/30 cursor-pointer',
    },
    3: {
      active: 'px-2 py-1 rounded bg-sky-600 text-white text-[10px] font-bold border border-sky-300/60 cursor-pointer',
      idle: 'px-2 py-1 rounded bg-sky-500/15 text-sky-200 text-[10px] font-semibold hover:bg-sky-500/30 cursor-pointer',
    },
  };
  for (const s of [1, 2, 3]) {
    const btn = document.getElementById(`drw-tab-msg${s}`);
    if (btn) btn.className = s === step ? styles[s].active : styles[s].idle;
  }
}

function loadScriptStepIntoDrawer(step, overrideText) {
  const previews = state.activeDrawerScriptPreviews || {};
  const firstName = previews.firstName || 'there';
  setDrawerScriptTabStyle(step);

  const hintEl = document.getElementById('drw-script-hint');
  if (hintEl) {
    if (step === 1) hintEl.textContent = `Message 1 Intro — greets "${firstName}" with a detail from their content.`;
    else if (step === 2) hintEl.textContent = 'Message 2 Positive Reply — use when they reply "sure" or "yes, tell me more".';
    else hintEl.textContent = `Message 3 Follow-Up — send 2–3 days after Message 1 if "${firstName}" left it on seen.`;
  }

  let text = typeof overrideText === 'string' && overrideText.trim() ? overrideText : '';
  if (!text) {
    if (step === 1) text = previews.msg1 || '';
    else if (step === 2) text = previews.msg2 || '';
    else text = previews.msg3 || '';
  }
  const draftEl = document.getElementById('drw-draft');
  if (draftEl) draftEl.value = text;
}

async function markDrawerMessagedNow(followupDays = 2) {
  if (!state.activeDrawerId) return;
  const now = new Date();
  const dmSentIso = now.toISOString();
  const followupIso = new Date(now.getTime() + followupDays * 24 * 3600 * 1000).toISOString();

  document.getElementById('drw-stage').value = 'WAITING_FOR_REPLY';
  const dmInput = document.getElementById('drw-dm-sent-input');
  const fuInput = document.getElementById('drw-followup-input');
  if (dmInput) dmInput.value = toIstDateInputValue(dmSentIso);
  if (fuInput) fuInput.value = toIstDateInputValue(followupIso);

  const draftVal = document.getElementById('drw-draft')?.value || '';
  const payload = {
    stage: 'WAITING_FOR_REPLY',
    dm_sent_at: dmSentIso,
    next_followup_at: followupIso,
    sequence_step: 1,
    assigned_account_id: document.getElementById('drw-assigned-acc').value || null,
    sent_message: draftVal && state.activeDrawerScriptStep === 1 ? draftVal : undefined,
    notes: document.getElementById('drw-notes').value,
  };
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(state.activeDrawerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to mark messaged');
    showToast(`Recorded First Messaged today + ${followupDays}d Follow-Up`, 'success');
    await openLeadDrawer(state.activeDrawerId);
    loadProspects();
    loadOverview();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function openLeadDrawer(id) {
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load prospect');
    const p = data.prospect;
    const events = data.events || [];
    state.activeDrawerId = p.id;
    state.activeDrawerScriptPreviews = data.scriptPreviews || null;
    state.activeDrawerOriginalDmSentAt = p.dm_sent_at || null;
    state.activeDrawerOriginalFollowupAt = p.next_followup_at || null;

    document.getElementById('drw-avatar').textContent = (p.full_name || p.username || '?')[0].toUpperCase();
    document.getElementById('drw-fullname').textContent = p.full_name || `@${p.username}`;
    const link = document.getElementById('drw-profile-link');
    link.textContent = `Open IG Profile (@${p.username}) ↗`;
    link.href = p.profile_url || `https://www.instagram.com/${p.username}/`;
    const cleanNiche = cleanDisplayNiche(p.niche, p.category);
    const subParts = [p.category || cleanNiche || 'Coach / Creator'];
    if (p.followers) subParts.push(`${p.followers} followers`);
    subParts.push(formatSourceLabel(p.source));
    document.getElementById('drw-subline').textContent = subParts.join(' • ');

    document.getElementById('drw-stage').value = p.stage || 'NEW';
    document.getElementById('drw-priority').value = p.priority || 'MEDIUM';
    document.getElementById('drw-deal-value').value = p.deal_value || 0;
    document.getElementById('drw-call-booked').value = p.call_booked_at || '';

    const accSel = document.getElementById('drw-assigned-acc');
    accSel.innerHTML = '<option value="">Auto-Assign Next Account</option>' +
      state.accounts.map(a => `<option value="${esc(a.id)}">@${esc(a.username)} (${esc(a.id)})</option>`).join('');
    accSel.value = p.assigned_account_id || '';

    document.getElementById('drw-entry-badge').textContent = entryPointLabel(p.entry_point);
    document.getElementById('drw-bio').textContent = p.bio || 'Profile bio not captured yet.';
    const webEl = document.getElementById('drw-website-row');
    if (webEl) {
      if (p.website) {
        const href = /^https?:\/\//i.test(p.website) ? p.website : `https://${p.website}`;
        webEl.innerHTML = `Website: <a href="${esc(href)}" target="_blank" rel="noopener" class="underline hover:text-sky-200">${esc(p.website)}</a>`;
      } else {
        webEl.innerHTML = '';
      }
    }
    document.getElementById('drw-opportunity').textContent = p.opportunity ? `Outreach Angle: ${p.opportunity}` : '';

    let facts = [];
    try { facts = JSON.parse(p.verified_facts || '[]'); } catch (_) {}
    document.getElementById('drw-facts').innerHTML = Array.isArray(facts) && facts.length
      ? facts.map(f => `<div class="text-slate-300">• ${esc(f)}</div>`).join('')
      : '';

    const sentBox = document.getElementById('drw-sent-box');
    if (p.sent_message) {
      sentBox.classList.remove('hidden');
      document.getElementById('drw-sent-text').textContent = p.sent_message;
    } else {
      sentBox.classList.add('hidden');
    }

    const dmSentInput = document.getElementById('drw-dm-sent-input');
    const fuInput = document.getElementById('drw-followup-input');
    if (dmSentInput) dmSentInput.value = toIstDateInputValue(p.dm_sent_at);
    if (fuInput) fuInput.value = toIstDateInputValue(p.next_followup_at);

    const dmSentEl = document.getElementById('drw-dm-sent-at');
    const nextFuEl = document.getElementById('drw-next-followup');
    const replyEl = document.getElementById('drw-last-replied');
    if (dmSentEl) dmSentEl.textContent = p.dm_sent_at ? formatIstTimestamp(p.dm_sent_at) : 'Not sent yet';
    if (nextFuEl) {
      nextFuEl.textContent = p.next_followup_at
        ? `${formatIstTimestamp(p.next_followup_at)} (Step ${p.sequence_step || 1})`
        : (p.last_replied_at ? 'Paused on reply' : 'None scheduled');
    }
    if (replyEl) replyEl.textContent = p.last_replied_at ? formatIstTimestamp(p.last_replied_at) : (p.dm_sent_at ? 'Waiting' : 'Not started');

    // Choose smart default script tab based on stage
    const isHotReply = ['REPLIED', 'INTERESTED', 'CALL_REQUESTED', 'CALL_BOOKED'].includes(p.stage);
    const isFollowUpDue = ['WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(p.stage)
      && (p.stage === 'FOLLOW_UP_PENDING' || (p.next_followup_at && Date.parse(p.next_followup_at) <= Date.now()));
    const defaultStep = isHotReply ? 2 : isFollowUpDue ? 3 : 1;
    const savedDraftForStep = defaultStep === 1 && p.draft_message && !p.draft_message.includes('{{') ? p.draft_message : '';
    loadScriptStepIntoDrawer(defaultStep, savedDraftForStep);

    document.getElementById('drw-notes').value = p.notes || '';
    let tagsArr = [];
    try { tagsArr = JSON.parse(p.tags || '[]'); } catch (_) { tagsArr = p.tags ? [p.tags] : []; }
    document.getElementById('drw-tags').value = Array.isArray(tagsArr) ? tagsArr.join(', ') : '';

    const tl = document.getElementById('drw-timeline');
    tl.innerHTML = events.length
      ? events.map(ev => `
          <div class="glass-subtle px-3 py-2 flex items-start justify-between gap-2">
            <div>
              <span class="font-bold text-purple-300">${esc(ev.event_type)}</span>
              <div class="text-slate-300">${esc(ev.detail || '')}</div>
            </div>
            <span class="text-[10px] text-slate-500 shrink-0 tabular-nums">${esc(formatIstTimestamp(ev.created_at))}</span>
          </div>
        `).join('')
      : '<div class="text-slate-500">No recorded lead activity yet.</div>';

    document.getElementById('lead-drawer-backdrop').classList.remove('hidden');
    document.getElementById('lead-drawer').classList.remove('hidden');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

function closeLeadDrawer() {
  state.activeDrawerId = null;
  state.activeDrawerScriptPreviews = null;
  document.getElementById('lead-drawer-backdrop').classList.add('hidden');
  document.getElementById('lead-drawer').classList.add('hidden');
}

function copyDrawerSent() {
  copyTextValue(document.getElementById('drw-sent-text').textContent);
}

async function redraftLead(step) {
  if (!state.activeDrawerId) return;
  const chosenStep = step || state.activeDrawerScriptStep || 1;
  try {
    showToast(`Preparing Message ${chosenStep} script...`, 'info');
    const res = await fetch(`/api/prospects/${encodeURIComponent(state.activeDrawerId)}/redraft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step: chosenStep }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to generate draft');
    if (state.activeDrawerScriptPreviews) {
      state.activeDrawerScriptPreviews[`msg${chosenStep}`] = data.draft_message || '';
    }
    loadScriptStepIntoDrawer(chosenStep, data.draft_message || '');
    showToast(`Message ${chosenStep} ready`, 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function approveDrawerDraft() {
  if (!state.activeDrawerId) return;
  const draftMessage = document.getElementById('drw-draft').value;
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(state.activeDrawerId)}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftMessage }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    showToast('Draft approved for sending', 'success');
    loadProspects();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function skipDrawerLead() {
  if (!state.activeDrawerId) return;
  await fetch(`/api/prospects/${encodeURIComponent(state.activeDrawerId)}/skip`, { method: 'POST' });
  showToast('Lead archived', 'info');
  closeLeadDrawer();
  loadProspects();
}

async function saveDrawerLead() {
  if (!state.activeDrawerId) return;
  const tagsRaw = document.getElementById('drw-tags').value || '';
  const tags = tagsRaw.split(',').map(s => s.trim()).filter(Boolean);
  const dmInputVal = document.getElementById('drw-dm-sent-input')?.value || '';
  const fuInputVal = document.getElementById('drw-followup-input')?.value || '';

  const payload = {
    stage: document.getElementById('drw-stage').value,
    priority: document.getElementById('drw-priority').value,
    deal_value: Number(document.getElementById('drw-deal-value').value) || 0,
    assigned_account_id: document.getElementById('drw-assigned-acc').value || null,
    call_booked_at: document.getElementById('drw-call-booked').value || null,
    dm_sent_at: dmInputVal ? fromDateInputToIso(dmInputVal, state.activeDrawerOriginalDmSentAt) : (state.activeDrawerOriginalDmSentAt ? null : undefined),
    next_followup_at: fuInputVal ? fromDateInputToIso(fuInputVal, state.activeDrawerOriginalFollowupAt) : (state.activeDrawerOriginalFollowupAt ? null : undefined),
    draft_message: document.getElementById('drw-draft').value,
    notes: document.getElementById('drw-notes').value,
    tags,
  };
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(state.activeDrawerId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to save');
    showToast('Lead saved', 'success');
    await openLeadDrawer(state.activeDrawerId);
    loadProspects();
    loadOverview();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

// -------------------- INBOX & FOLLOW-UPS VIEW --------------------

async function copyLeadScriptStep(id, step) {
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load script');
    const previews = data.scriptPreviews || {};
    const msg = step === 2 ? previews.msg2 : step === 3 ? previews.msg3 : previews.msg1;
    if (!msg) throw new Error('Script not available');
    await copyTextValue(msg);
    showToast(`Copied Msg ${step} for @${data.prospect?.username || id}`, 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function markInboxFollowupSent(id) {
  try {
    const res = await fetch(`/api/prospects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'FOLLOW_UP_PENDING',
        sequence_step: 2,
        next_followup_at: null,
      }),
    });
    if (!res.ok) throw new Error('Update failed');
    showToast('Follow-Up marked sent', 'success');
    loadInboxView();
    loadProspects();
    loadOverview();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function loadInboxView() {
  try {
    const res = await fetch('/api/prospects?limit=1000');
    const data = await res.json();
    const list = data.prospects || [];
    const nowMs = Date.now();

    const needsHuman = list.filter(p => p.stage === 'NEEDS_HUMAN');
    const pending = list.filter(p => p.stage === 'MESSAGE_DRAFTED');
    const hot = list.filter(p => ['REPLIED', 'INTERESTED', 'CALL_REQUESTED', 'CALL_BOOKED'].includes(p.stage));
    const waiting = list.filter(p => ['MESSAGE_SENT', 'WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(p.stage));

    const humanBox = document.getElementById('inbox-human-alert');
    if (humanBox) {
      if (needsHuman.length === 0) {
        humanBox.classList.add('hidden');
        humanBox.innerHTML = '';
      } else {
        humanBox.classList.remove('hidden');
        humanBox.innerHTML = `
          <div class="flex items-center justify-between">
            <div class="text-xs font-bold text-rose-200">Human Intervention Needed (${needsHuman.length} lead${needsHuman.length > 1 ? 's' : ''} asked something outside the script)</div>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            ${needsHuman.map(p => `
              <div class="p-3 rounded-xl bg-black/35 border border-rose-400/25 flex items-start justify-between gap-3">
                <div class="min-w-0 space-y-1">
                  <div class="text-xs font-bold text-white truncate">@${esc(p.username)} <span class="text-[11px] font-normal text-slate-400">${p.assigned_account_id ? 'via ' + esc(resolveAccountHandle(p.assigned_account_id)) : ''}</span></div>
                  <div class="text-[11px] text-rose-200 line-clamp-2">${esc(p.needs_human_reason || p.notes || 'Asked a custom question (website / examples / proof)')}</div>
                </div>
                <button onclick="openLeadDrawer('${esc(p.id)}')" class="shrink-0 px-2.5 py-1 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 text-rose-100 text-[11px] font-semibold cursor-pointer">Handle Lead</button>
              </div>
            `).join('')}
          </div>
        `;
      }
    }

    document.getElementById('inbox-pending-count').textContent = pending.length;
    document.getElementById('inbox-hot-count').textContent = hot.length;
    document.getElementById('inbox-followup-count').textContent = waiting.length;

    const renderMiniCard = (p, actionHtml) => {
      const profileHref = p.profile_url || `https://www.instagram.com/${p.username}/`;
      const isDue = ['WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING'].includes(p.stage)
        && p.next_followup_at
        && Date.parse(p.next_followup_at) <= nowMs;
      return `
      <div class="glass-subtle p-3 space-y-2 border ${isDue ? 'border-amber-400/35' : 'border-white/10'}">
        <div class="flex items-center justify-between gap-2">
          <div class="cursor-pointer min-w-0" onclick="openLeadDrawer('${esc(p.id)}')">
            <div class="text-xs font-bold text-white truncate">${esc(p.full_name || '@' + p.username)} <span class="text-purple-300 font-normal">@${esc(p.username)}</span></div>
            <div class="text-[10px] text-slate-400 truncate">${esc(p.category || 'Coach')}${p.assigned_account_id ? ` • via ${esc(resolveAccountHandle(p.assigned_account_id))}` : ''}</div>
          </div>
          ${stageBadge(p.stage)}
        </div>
        <div class="text-[11px] text-slate-300 line-clamp-3 whitespace-pre-wrap">${esc(p.draft_message || p.sent_message || 'No message yet')}</div>
        <div class="flex flex-wrap items-center gap-2 text-[10px] text-slate-400 tabular-nums">
          <span>Sent: ${p.dm_sent_at ? esc(formatIstTimestamp(p.dm_sent_at)) : '—'}</span>
          <span>•</span>
          <span class="${isDue ? 'text-amber-300 font-bold' : ''}">Follow-up: ${p.next_followup_at ? esc(formatIstTimestamp(p.next_followup_at)) : 'None'}${isDue ? ' (Due)' : ''}</span>
        </div>
        <div class="flex items-center justify-between gap-2 pt-1">
          <a href="${esc(profileHref)}" target="_blank" rel="noopener" class="text-[10px] text-purple-300 hover:text-purple-200 underline">Profile ↗</a>
          <div class="flex flex-wrap gap-1.5">${actionHtml}</div>
        </div>
      </div>
      `;
    };

    document.getElementById('inbox-pending-list').innerHTML = pending.length
      ? pending.map(p => renderMiniCard(p, `
          <button onclick="openLeadDrawer('${esc(p.id)}')" class="px-2 py-1 rounded btn-ghost text-[10px] cursor-pointer">Edit</button>
          <button onclick="quickApprove('${esc(p.id)}')" class="px-2 py-1 rounded bg-emerald-500/20 text-emerald-200 text-[10px] font-semibold cursor-pointer">Approve</button>
        `)).join('')
      : '<div class="text-xs text-slate-500 py-8 text-center">No drafts waiting for review.</div>';

    document.getElementById('inbox-hot-list').innerHTML = hot.length
      ? hot.map(p => renderMiniCard(p, `
          <button onclick="copyLeadScriptStep('${esc(p.id)}', 2)" class="px-2 py-1 rounded bg-emerald-500/20 text-emerald-200 text-[10px] font-semibold cursor-pointer">Copy Msg 2 Reply</button>
          <button onclick="openLeadDrawer('${esc(p.id)}')" class="px-2.5 py-1 rounded btn-cue text-[10px] cursor-pointer">Open Lead</button>
        `)).join('')
      : '<div class="text-xs text-slate-500 py-8 text-center">No replies yet.</div>';

    document.getElementById('inbox-followup-list').innerHTML = waiting.length
      ? waiting.map(p => renderMiniCard(p, `
          <button onclick="copyLeadScriptStep('${esc(p.id)}', 3)" class="px-2 py-1 rounded bg-sky-500/20 text-sky-200 text-[10px] font-semibold cursor-pointer">Copy Msg 3 Follow-Up</button>
          <button onclick="markInboxFollowupSent('${esc(p.id)}')" class="px-2 py-1 rounded bg-white/5 hover:bg-white/10 text-slate-200 text-[10px] cursor-pointer">Mark Sent</button>
          <button onclick="openLeadDrawer('${esc(p.id)}')" class="px-2 py-1 rounded btn-ghost text-[10px] cursor-pointer">Open</button>
        `)).join('')
      : '<div class="text-xs text-slate-500 py-8 text-center">No leads awaiting reply.</div>';
  } catch (e) {
    console.error('Inbox load failed:', e);
  }
}

async function quickApprove(id) {
  await fetch(`/api/prospects/${encodeURIComponent(id)}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  showToast('Approved and queued for next outreach window.', 'success');
  loadInboxView();
  loadOverview();
}

// -------------------- ACCOUNTS & 1-STEP ONBOARDING --------------------

async function loadAccounts() {
  const id = ++reqSeq.accounts;
  try {
    const res = await fetch('/api/accounts');
    const data = await res.json();
    if (id !== reqSeq.accounts) return;
    state.accounts = data.accounts || [];
    renderAccountsGrid();
    renderLiveFleetMatrix();
    updateSidebarAndBadges();
  } catch (e) {
    console.error('Load accounts failed:', e);
  }
}

function renderAccountsGrid() {
  const banner = document.getElementById('accounts-alert-banner');
  if (banner) {
    const flagged = state.accounts.filter(a => !a.authenticated || a.status === 'AUTH_REQUIRED' || a.status === 'CHALLENGE');
    if (flagged.length === 0) {
      banner.classList.add('hidden');
      banner.innerHTML = '';
    } else {
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <div class="flex items-center justify-between gap-2">
          <div class="text-xs font-bold text-amber-200">${flagged.length} account(s) need login or verification before running</div>
        </div>
        <div class="flex flex-wrap gap-2">
          ${flagged.map(a => `
            <div class="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-black/30 border border-white/10 text-xs">
              <span class="font-semibold text-white">@${esc(a.username)}</span>
              <span class="text-[11px] ${a.status === 'CHALLENGE' ? 'text-rose-300' : 'text-amber-300'}">${a.status === 'CHALLENGE' ? 'Warning / Challenge' : 'Login Required'}</span>
              <button onclick="openConnectAccountModal('${esc(a.id)}')" class="px-2 py-0.5 rounded bg-amber-500/25 hover:bg-amber-500/35 text-amber-100 text-[11px] font-semibold cursor-pointer">Update Cookies</button>
            </div>
          `).join('')}
        </div>
      `;
    }
  }

  const grid = document.getElementById('accounts-grid');
  if (!grid) return;
  const isLife = state.metricScope === 'lifetime';

  grid.innerHTML = state.accounts.map(acc => {
    const running = acc.workerStatus === 'running';
    const act = acc.liveActivity;
    const st = acc.stats || {};
    const life = st.lifetime || {};
    const dev = acc.deviceProfile || {};
    const rampPct = Math.min(100, Math.round(((st.daysOld || 1) / 14) * 100));
    const badge = workerPhaseBadge(running, acc.authenticated ? acc.status : 'AUTH_REQUIRED', act, acc);
    const countdownHtml = renderWorkerCountdown(running, act);
    const totalSec = st.totalWarmupSec || 0;
    const totalColor = totalSec >= 3600 ? 'text-emerald-300' : totalSec >= 1800 ? 'text-sky-200' : 'text-purple-200';
    const sesAttr = running && st.sessionStartedAt ? st.sessionStartedAt : '';
    const hasColdDm = (acc.modules || []).includes('coldDm');

    return `
      <div class="glass-card p-4 space-y-3 flex flex-col justify-between transition hover:border-purple-400/35 ${acc.status === 'AUTH_REQUIRED' ? 'border-amber-400/40' : acc.status === 'CHALLENGE' ? 'border-rose-400/40' : ''}">
        <div class="space-y-2.5">
          <div onclick="openAccountAnalytics('${esc(acc.id)}', false, 'accounts')" class="flex items-start justify-between gap-2 cursor-pointer group">
            <div>
              <div class="flex items-center gap-2">
                <span class="text-sm font-bold text-white group-hover:text-purple-200 transition">@${esc(acc.username)}</span>
                <span class="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-slate-300">${esc(acc.id)}</span>
                ${(acc.warmupOnly) ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/25 text-indigo-200 border border-indigo-400/30">Warmup Only</span>' : ''}
                ${(acc.warmupOnlyUntil && Date.parse(acc.warmupOnlyUntil) > Date.now()) ? (() => {
                  const msLeft = Date.parse(acc.warmupOnlyUntil) - Date.now();
                  const label = msLeft <= 76 * 3600 * 1000
                    ? '72h DM Hold'
                    : 'DMs paused until ' + new Date(acc.warmupOnlyUntil).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' });
                  return `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 border border-amber-400/30">${esc(label)}</span>`;
                })() : ''}
                <span class="text-[10px] text-purple-300/80 font-semibold">Analytics ↗</span>
              </div>
              <div class="text-[11px] text-slate-400 mt-0.5">${esc(acc.label || acc.username)} • <span class="uppercase">${esc(acc.safetyProfile)}</span> • ${st.sessionsCount || 0} sessions</div>
            </div>
            <span data-acc-badge="${esc(acc.id)}" class="pill border ${badge.cls}">
              ${esc(badge.label)}
            </span>
          </div>

          <div class="text-[11px] bg-black/30 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 min-h-[28px]" title="${esc(acc.lastError || acc.inactiveReason || '')}">
            <span data-acc-detail="${esc(acc.id)}" class="truncate ${running ? 'text-slate-200' : inactiveDetailClass(acc)}">${running ? esc(act?.detail || 'Warmup active') : esc(acc.inactiveReason || 'Idle — ready to start')}</span>
            <span data-acc-cd="${esc(acc.id)}">${countdownHtml}</span>
          </div>

          <!-- Warmup Progress & Elapsed Timers -->
          <div onclick="openAccountAnalytics('${esc(acc.id)}', false, 'accounts')" class="glass-subtle p-2.5 space-y-1.5 cursor-pointer hover:border-purple-400/30 transition">
            <div class="flex items-center justify-between text-[11px]">
              <span class="text-purple-200 font-semibold">Warmup Day ${st.daysOld || 1} of 14</span>
              <span class="text-emerald-300 tabular-nums font-semibold">Daily DM Limit: ${st.coldDmsToday || 0}/${st.coldDmCap || 0}</span>
            </div>
            <div class="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
              <div class="h-full rounded-full bg-gradient-to-r from-purple-500 to-emerald-400" style="width:${rampPct}%"></div>
            </div>
            <div class="grid grid-cols-3 gap-1 text-[10px] text-slate-300 pt-1 tabular-nums">
              <div>Session: <strong class="${running ? 'text-emerald-300' : 'text-slate-400'}" ${sesAttr ? `data-session-start="${esc(sesAttr)}"` : ''}>${running ? formatHms(st.sessionElapsedSec || 0) : '00:00:00'}</strong></div>
              <div class="text-center">Today: <strong class="text-sky-200" data-today-base="${st.todayBaseSec ?? st.todayElapsedSec ?? 0}" ${sesAttr ? `data-today-start="${esc(sesAttr)}"` : ''}>${formatWarmupTotal(st.todayElapsedSec || 0)}</strong></div>
              <div class="text-right">Total: <strong class="${totalColor}" data-warmup-base="${st.totalWarmupBaseSec ?? totalSec}" ${sesAttr ? `data-warmup-start="${esc(sesAttr)}"` : ''}>${formatWarmupTotal(totalSec)}</strong></div>
            </div>
          </div>

          <!-- Today vs Lifetime Quotas -->
          <div class="grid grid-cols-4 gap-1.5 text-center text-[10px] tabular-nums">
            <div class="glass-subtle py-1.5 px-1">
              <div class="text-slate-400">${isLife ? 'All Likes' : 'Likes'}</div>
              <div class="text-white font-bold">${isLife ? (life.likes ?? 0) : fmtQuotaPair(st.likesToday, st.dailyLikesLimit ?? 5)}</div>
            </div>
            <div class="glass-subtle py-1.5 px-1">
              <div class="text-slate-400">${isLife ? 'All Comm' : 'Comments'}</div>
              <div class="text-sky-300 font-bold">${isLife ? (life.comments ?? 0) : fmtQuotaPair(st.commentsToday, st.dailyCommentsLimit ?? 0)}</div>
            </div>
            <div class="glass-subtle py-1.5 px-1">
              <div class="text-slate-400">${isLife ? 'All DMs' : 'Cold DMs'}</div>
              <div class="text-emerald-300 font-bold">${isLife ? (life.coldDms ?? 0) : fmtQuotaPair(st.coldDmsToday, st.coldDmCap ?? 0)}</div>
            </div>
            <div class="glass-subtle py-1.5 px-1">
              <div class="text-slate-400">Reels</div>
              <div class="text-purple-300 font-bold">${isLife ? (life.reelsWatched ?? 0) : (st.reelsToday ?? 0)}</div>
            </div>
          </div>

          <!-- Active Modules Badges -->
          <div class="flex flex-wrap gap-1">
            ${(acc.modules || []).map(m => {
              const map = { hashtagLike: 'Likes', hashtagComment: 'Comments', coldDm: 'Cold DM', dmReply: 'Inbox Reply' };
              return `<span class="px-1.5 py-0.5 rounded text-[10px] bg-indigo-500/15 text-indigo-200 border border-indigo-400/20">${map[m] || esc(m)}</span>`;
            }).join('') || '<span class="text-[10px] text-slate-500">Passive browsing only</span>'}
            ${!hasColdDm ? '<span class="px-1.5 py-0.5 rounded text-[10px] bg-slate-500/15 text-slate-400 border border-white/10">Warmup Only (Cold DM Off)</span>' : ''}
          </div>

          <!-- Dedicated Browser Profile Badge -->
          <div class="text-[10px] text-slate-400 bg-black/30 rounded-lg px-2.5 py-1.5 border border-white/5 truncate">
            Browser Profile: ${esc(dev.viewport?.width || '?')}×${esc(dev.viewport?.height || '?')} • ${esc(dev.hardwareConcurrency || '?')}c/${esc(dev.deviceMemory || '?')}GB • ${esc((dev.webglRenderer || '').replace('ANGLE (', '').slice(0, 34))}
          </div>
        </div>

        <div class="flex items-center justify-between gap-1.5 pt-2 border-t border-white/10">
          <div class="flex gap-1 flex-wrap">
            ${running
              ? `<button onclick="toggleWorker('${esc(acc.id)}','stop')" class="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-400/30 text-[11px] font-semibold cursor-pointer">Stop</button>`
              : `<button onclick="toggleWorker('${esc(acc.id)}','start')" class="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/30 text-[11px] font-semibold cursor-pointer">Start</button>`
            }
            <button onclick="openAccountAnalytics('${esc(acc.id)}', false, 'accounts')" class="px-2 py-1 rounded-lg bg-purple-500/20 hover:bg-purple-500/30 text-purple-200 border border-purple-400/30 text-[11px] font-semibold cursor-pointer">Analytics</button>
            <button onclick="openReauthModal('${esc(acc.id)}','${esc(acc.username)}')" class="px-2 py-1 rounded-lg btn-ghost text-[11px] cursor-pointer">Cookies</button>
            <button onclick="openEditAccountModal('${esc(acc.id)}')" class="px-2 py-1 rounded-lg btn-ghost text-[11px] cursor-pointer">Config</button>
            <button onclick="viewAccountLogs('${esc(acc.id)}')" class="px-2 py-1 rounded-lg btn-ghost text-[11px] cursor-pointer">Logs</button>
          </div>
          <button onclick="deleteAccount('${esc(acc.id)}','${esc(acc.username)}')" class="px-1.5 py-1 rounded-lg text-rose-300/80 hover:text-rose-200 hover:bg-rose-500/15 text-[11px] cursor-pointer">✕</button>
        </div>
      </div>
    `;
  }).join('');
}

function openEditAccountModal(id) {
  const acc = state.accounts.find(a => a.id === id);
  if (!acc) return;
  document.getElementById('edit-acc-id').value = acc.id;
  document.getElementById('edit-acc-title').textContent = `Account Settings: @${acc.username} (${acc.id})`;
  const dev = acc.deviceProfile || {};
  document.getElementById('edit-acc-device').textContent = `Browser Profile: ${dev.viewport?.width || '?'}x${dev.viewport?.height || '?'} • ${dev.webglRenderer || 'Default'}`;
  document.getElementById('edit-acc-label').value = acc.label || '';
  document.getElementById('edit-acc-safety').value = acc.safetyProfile || 'safe';
  document.getElementById('edit-acc-proxy').value = acc.proxy?.server || '';
  document.getElementById('edit-acc-hashtags').value = (acc.targeting?.hashtags || []).join(', ');
  document.getElementById('edit-acc-context').value = acc.targeting?.accountContext || '';
  const mods = new Set(acc.modules || []);
  ['hashtagLike', 'hashtagComment', 'coldDm', 'dmReply'].forEach(m => {
    const el = document.getElementById(`mod-${m}`);
    if (el) el.checked = mods.has(m);
  });
  document.getElementById('edit-acc-warmup').checked = !!acc.warmupEnabled;
  const cl = acc.customLimits || {};
  document.getElementById('edit-acc-limit-likes').value = cl.dailyLikes ?? '';
  document.getElementById('edit-acc-limit-comments').value = cl.dailyComments ?? '';
  document.getElementById('edit-acc-limit-dms').value = cl.dailyDMs ?? '';
  document.getElementById('edit-acc-limit-reels').value = cl.dailyReels ?? '';
  openModal('edit-account-modal');
}

function clearEditAccountLimits() {
  ['edit-acc-limit-likes', 'edit-acc-limit-comments', 'edit-acc-limit-dms', 'edit-acc-limit-reels'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
}

async function saveEditAccount() {
  const id = document.getElementById('edit-acc-id').value;
  const modules = ['hashtagLike', 'hashtagComment', 'coldDm', 'dmReply'].filter(m => document.getElementById(`mod-${m}`)?.checked);
  const readNumOrNull = (elId) => {
    const raw = document.getElementById(elId)?.value?.trim();
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  };
  const payload = {
    label: document.getElementById('edit-acc-label').value.trim(),
    safetyProfile: document.getElementById('edit-acc-safety').value,
    proxy: document.getElementById('edit-acc-proxy').value.trim(),
    hashtags: document.getElementById('edit-acc-hashtags').value,
    context: document.getElementById('edit-acc-context').value.trim(),
    warmupEnabled: document.getElementById('edit-acc-warmup').checked,
    modules,
    customLimits: {
      dailyLikes: readNumOrNull('edit-acc-limit-likes'),
      dailyComments: readNumOrNull('edit-acc-limit-comments'),
      dailyDMs: readNumOrNull('edit-acc-limit-dms'),
      dailyReels: readNumOrNull('edit-acc-limit-reels'),
    },
  };
  const res = await fetch(`/api/accounts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
  if (res.ok) {
    closeModal('edit-account-modal');
    loadAccounts();
    loadOverview();
  }
}

function viewAccountLogs(id) {
  switchView('console');
  setTimeout(() => {
    const sel = document.getElementById('log-filter-account');
    if (sel) {
      sel.value = id;
      loadLogs();
    }
  }, 60);
}

async function deleteAccount(id, username) {
  if (!confirm(`Remove @${username} (${id})? Its saved browser profile stays preserved.`)) return;
  const res = await fetch(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
  loadAccounts();
  loadOverview();
}

function openConnectAccountModal() {
  setOnboardMethod('cookie');
  document.getElementById('ob-cookies-input').value = '';
  document.getElementById('ob-username').value = '';
  document.getElementById('ob-cookie-status').textContent = 'Waiting for paste...';
  openModal('connect-account-modal');
}

function setOnboardMethod(method) {
  state.onboardMethod = method;
  ['cookie', 'credentials', 'browser'].forEach(m => {
    document.getElementById(`ob-pane-${m}`)?.classList.toggle('hidden', m !== method);
    const tab = document.getElementById(`onboard-tab-${m}`);
    if (tab) {
      tab.className = m === method
        ? 'py-2 rounded-lg font-semibold bg-purple-600/40 text-white cursor-pointer'
        : 'py-2 rounded-lg font-medium text-slate-300 hover:text-white cursor-pointer';
    }
  });
}

function previewCookiePaste() {
  const raw = document.getElementById('ob-cookies-input')?.value?.trim() || '';
  const st = document.getElementById('ob-cookie-status');
  if (!st) return;
  if (!raw) {
    st.textContent = 'Waiting for paste...';
    st.className = 'text-[11px] text-slate-400';
    return;
  }
  const hasSession = raw.includes('sessionid') || raw.includes('%3A');
  const format = raw.startsWith('[') || raw.startsWith('{')
    ? 'JSON Cookie Array'
    : raw.includes('\t')
    ? 'Netscape cookies.txt'
    : raw.includes('=')
    ? 'Cookie Header String'
    : 'Raw SessionID Token';

  st.textContent = hasSession ? `✓ ${format} • sessionid ready` : `${format} detected (checking sessionid...)`;
  st.className = hasSession ? 'text-[11px] text-emerald-300 font-semibold' : 'text-[11px] text-amber-300';
}

async function submitConnectAccount() {
  const method = state.onboardMethod;
  const body = {
    method,
    id: document.getElementById('ob-id').value.trim() || undefined,
    username: document.getElementById('ob-username').value.trim() || undefined,
    safetyProfile: document.getElementById('ob-safety').value,
    proxy: document.getElementById('ob-proxy').value.trim() || undefined,
    hashtags: document.getElementById('ob-hashtags').value.trim() || undefined,
    context: document.getElementById('ob-context').value.trim() || undefined,
    cookies: document.getElementById('ob-cookies-input').value.trim(),
    totpSecret: document.getElementById('ob-totp').value.trim() || undefined,
  };

  try {
    const res = await fetch('/api/accounts/onboard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to connect account');

    const accId = data.account?.id;
    if (method === 'credentials' && accId) {
      const password = document.getElementById('ob-password').value;
      showToast('Browser profile created, signing in...', 'info');
      const authRes = await fetch(`/api/accounts/${encodeURIComponent(accId)}/login/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: data.account.username, password, totpCode: body.totpSecret }),
      });
      const authData = await authRes.json();
      if (!authRes.ok) throw new Error(authData.error || 'Credential login failed');
    } else if (method === 'browser' && accId) {
      await fetch(`/api/accounts/${encodeURIComponent(accId)}/login/browser`, { method: 'POST' });
    }

    showToast(data.message, 'success');
    closeModal('connect-account-modal');
    loadAccounts();
    loadOverview();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

function openReauthModal(id, username) {
  document.getElementById('reauth-account-id').value = id;
  document.getElementById('reauth-title').textContent = `Update Session: @${username}`;
  document.getElementById('reauth-cookie-input').value = '';
  openModal('reauth-modal');
}

async function submitReauthCookies() {
  const id = document.getElementById('reauth-account-id').value;
  const raw = document.getElementById('reauth-cookie-input').value.trim();
  if (!raw) return;
  const payload = raw.includes('=') || raw.startsWith('[') || raw.startsWith('{') || raw.includes('\t')
    ? { cookies: raw }
    : { sessionid: raw };
  try {
    const res = await fetch(`/api/accounts/${encodeURIComponent(id)}/login/cookie`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Cookie import failed');
    showToast(data.message, 'success');
    closeModal('reauth-modal');
    loadAccounts();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function launchVisualBrowserLogin() {
  const id = document.getElementById('reauth-account-id').value;
  const res = await fetch(`/api/accounts/${encodeURIComponent(id)}/login/browser`, { method: 'POST' });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'info' : 'error');
}

// -------------------- BULK IMPORT & ENRICHER --------------------

function openImportLeadsModal() {
  document.getElementById('bulk-leads-text').value = '';
  openModal('import-leads-modal');
}

async function submitBulkLeads() {
  const usernames = document.getElementById('bulk-leads-text').value.trim();
  if (!usernames) return;
  try {
    const res = await fetch('/api/prospects/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernames }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    showToast(`Imported ${data.inserted} new leads (${data.skippedDuplicates} duplicates removed)`, 'success');
    closeModal('import-leads-modal');
    loadProspects();
    loadOverview();
  } catch (e) {
    showToast(e.message, 'error');
  }
}

async function importFromCoachCsv() {
  const res = await fetch('/api/prospects/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromCoachCsv: true, limit: 25 }),
  });
  const data = await res.json();
  showToast(res.ok ? `Imported ${data.inserted} CSV leads (${data.skippedDuplicates} dupes skipped)` : data.error, res.ok ? 'success' : 'error');
  if (res.ok) {
    closeModal('import-leads-modal');
    loadProspects();
    loadOverview();
  }
}

async function runEnricher() {
  const res = await fetch('/api/prospects/enrich', { method: 'POST' });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'info' : 'error');
}

// -------------------- SEQUENCES & AI STUDIO --------------------

async function loadAiStudio() {
  try {
    const [cfgRes, setRes] = await Promise.all([
      fetch('/api/ai/config').then(r => r.json()),
      fetch('/api/settings').then(r => r.json()),
    ]);
    document.getElementById('ai-provider-select').value = cfgRes.provider || 'gemini';
    document.getElementById('ai-model-input').value = cfgRes.model || '';
    document.getElementById('ai-autodiscover-toggle').checked = cfgRes.autoDiscover !== false;
    document.getElementById('ai-autofallback-toggle').checked = cfgRes.autoFallback !== false;
    document.getElementById('ai-keys-badge').textContent = `${cfgRes.keyCount || (cfgRes.hasApiKey ? 1 : 0)} key(s) loaded`;

    const ws = setRes.workspace || {};
    document.getElementById('seq-offer-summary').value = ws.offerSummary || '';
    document.getElementById('seq-msg1').value = ws.sequenceMessage1 || '';
    document.getElementById('seq-msg2').value = ws.sequenceMessage2 || '';
    document.getElementById('seq-msg3').value = ws.sequenceMessage3 || '';

    state.aiDiagnostics = cfgRes.diagnostics || null;
    state.backupProviders = cfgRes.fallbackProviders || [];
    renderBackupProviders();
    renderDiscoveredModels();
    renderRecentAiCalls();
  } catch (e) {
    console.error('Messaging settings load failed:', e);
  }
}

async function loadAiDiagnostics() {
  try {
    const d = await fetch('/api/ai/diagnostics').then(r => r.json());
    state.aiDiagnostics = d;
    renderAiSnapshot();
    renderRecentAiCalls();
  } catch (_) {}
}

function renderDiscoveredModels() {
  const host = document.getElementById('ai-discovered-list');
  if (!host) return;
  const prov = document.getElementById('ai-provider-select')?.value || 'gemini';
  const models = state.aiDiagnostics?.discoveredModels?.[prov] || [];
  if (!models.length) {
    host.innerHTML = '<span class="text-[11px] text-slate-500">Click "Refresh Models" to load available models for this provider.</span>';
    return;
  }
  const activeModel = document.getElementById('ai-model-input').value;
  host.innerHTML = models.slice(0, 14).map(m => `
    <button onclick="selectDiscoveredModel('${esc(m.id)}')" class="px-2 py-1 rounded-lg text-[11px] font-mono border cursor-pointer transition ${
      activeModel === m.id
        ? 'bg-purple-600/40 text-white border-purple-400/50 font-bold'
        : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
    }">${esc(m.id)}</button>
  `).join('');
}

function selectDiscoveredModel(id) {
  document.getElementById('ai-model-input').value = id;
  renderDiscoveredModels();
}

async function discoverLiveModels() {
  const provider = document.getElementById('ai-provider-select').value;
  const apiKey = document.getElementById('ai-key-input').value.trim() || undefined;
  showToast(`Loading available ${provider} models...`, 'info');
  try {
    const res = await fetch('/api/ai/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, apiKey, force: true }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (!state.aiDiagnostics) state.aiDiagnostics = { discoveredModels: {} };
    if (!state.aiDiagnostics.discoveredModels) state.aiDiagnostics.discoveredModels = {};
    state.aiDiagnostics.discoveredModels[provider] = data.models || [];
    renderDiscoveredModels();
    showToast(`Found ${(data.models || []).length} available ${provider} model(s)`, 'success');
  } catch (e) {
    showToast(e.message, 'error');
  }
}

function renderBackupProviders() {
  const host = document.getElementById('ai-backup-providers');
  if (!host) return;
  if (!state.backupProviders.length) {
    host.innerHTML = '<div class="text-[11px] text-slate-500">No backup providers added yet (same-provider keys and models still rotate automatically).</div>';
    return;
  }
  host.innerHTML = state.backupProviders.map((bp, idx) => `
    <div class="grid grid-cols-12 gap-1.5 items-center">
      <select onchange="state.backupProviders[${idx}].provider = this.value" class="field-glass col-span-3 px-2 py-1 text-[11px]">
        ${['openrouter', 'groq', 'openai', 'gemini', 'ollama'].map(p => `<option value="${p}" ${bp.provider === p ? 'selected' : ''}>${p}</option>`).join('')}
      </select>
      <input type="text" value="${esc(bp.model || '')}" onchange="state.backupProviders[${idx}].model = this.value" placeholder="Model ID" class="field-glass col-span-4 px-2 py-1 text-[11px]" />
      <input type="password" value="${esc(bp.apiKey || '')}" onchange="state.backupProviders[${idx}].apiKey = this.value" placeholder="Backup API key" class="field-glass col-span-4 px-2 py-1 text-[11px]" />
      <button onclick="state.backupProviders.splice(${idx}, 1); renderBackupProviders()" class="col-span-1 text-rose-400 hover:text-rose-200 text-xs cursor-pointer">✕</button>
    </div>
  `).join('');
}

function addBackupProviderRow() {
  state.backupProviders.push({ id: `fb_${Date.now().toString(36)}`, provider: 'openrouter', label: 'OpenRouter', model: 'google/gemini-2.5-flash', apiKey: '', enabled: true });
  renderBackupProviders();
}

async function saveBackupProviders() {
  const res = await fetch('/api/ai/router', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fallbackProviders: state.backupProviders }),
  });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
}

async function saveAiPrimarySettings() {
  const payload = {
    provider: document.getElementById('ai-provider-select').value,
    model: document.getElementById('ai-model-input').value.trim(),
    apiKey: document.getElementById('ai-key-input').value.trim(),
    autoDiscover: document.getElementById('ai-autodiscover-toggle').checked,
    autoFallback: document.getElementById('ai-autofallback-toggle').checked,
  };
  const res = await fetch('/api/ai/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
  loadAiStudio();
}

async function testFallbackChain() {
  showToast('Testing model connection and backup providers...', 'info');
  const res = await fetch('/api/ai/fallback-test', { method: 'POST' });
  const data = await res.json();
  if (data.text) {
    showToast(`✓ ${data.provider}/${data.model} responded in ${data.latencyMs}ms${data.fallbackUsed ? ' (via backup)' : ''}`, 'success');
  } else {
    showToast(`Connection failed: ${data.lastError || data.error}`, 'error');
  }
  loadAiDiagnostics();
}

async function saveSequenceTemplates() {
  const workspace = {
    offerSummary: document.getElementById('seq-offer-summary').value,
    sequenceMessage1: document.getElementById('seq-msg1').value,
    sequenceMessage2: document.getElementById('seq-msg2').value,
    sequenceMessage3: document.getElementById('seq-msg3').value,
  };
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace }),
  });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
}

async function runAiSandbox() {
  const task = document.getElementById('sandbox-task').value;
  const input = document.getElementById('sandbox-input').value;
  document.getElementById('sandbox-meta').textContent = 'Running...';
  const res = await fetch('/api/ai/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task, caption: input, message: input, username: 'sample_coach' }),
  });
  const data = await res.json();
  document.getElementById('sandbox-meta').textContent = `${data.provider || '-'}/${data.model || '-'} • ${data.latencyMs || 0}ms${data.fallbackUsed ? ' (backup)' : ''}`;
  document.getElementById('sandbox-output').textContent = data.comment || data.reply || JSON.stringify(data.result, null, 2) || data.error;
  loadAiDiagnostics();
}

function renderRecentAiCalls() {
  const host = document.getElementById('ai-recent-calls');
  if (!host) return;
  const calls = state.aiDiagnostics?.recentCalls || [];
  host.innerHTML = calls.length
    ? calls.map(c => `
        <div class="flex items-center justify-between gap-2 glass-subtle px-2.5 py-1">
          <span class="${c.ok ? 'text-emerald-300' : 'text-rose-300'} font-bold">${c.ok ? 'OK' : 'ERR'}</span>
          <span class="text-slate-200 truncate flex-1">${esc(c.provider)}/${esc(c.model)} (${esc(c.keyMask)})</span>
          <span class="text-purple-300">${c.fallbackUsed ? 'Backup' : 'Primary'}</span>
          <span class="text-slate-400 tabular-nums">${c.latencyMs}ms</span>
        </div>
      `).join('')
    : '<div class="text-slate-500">No model requests run in this session yet.</div>';
}

// -------------------- CONSOLE & JOBS --------------------

async function loadLogs() {
  const acc = document.getElementById('log-filter-account')?.value || '';
  const lvl = document.getElementById('log-filter-level')?.value || '';
  const params = new URLSearchParams({ limit: '150' });
  if (acc) params.set('accountId', acc);
  if (lvl) params.set('level', lvl);
  const res = await fetch(`/api/logs?${params.toString()}`).then(r => r.json());
  state.logsCache = res.logs || [];

  const accSel = document.getElementById('log-filter-account');
  if (accSel && accSel.options.length <= 1 && state.accounts.length) {
    state.accounts.forEach(a => {
      const o = document.createElement('option');
      o.value = a.id;
      o.textContent = `@${a.username} (${a.id})`;
      accSel.appendChild(o);
    });
  }
  renderConsoleLogs();
}

function renderConsoleLogs() {
  const host = document.getElementById('console-log-stream');
  if (!host) return;
  const lvlColor = { success: 'text-emerald-300', error: 'text-rose-300', warn: 'text-amber-300', info: 'text-slate-300' };
  host.innerHTML = state.logsCache.map(l => `
    <div class="flex items-start gap-2 border-b border-white/5 pb-1">
      <span class="text-slate-500 shrink-0 tabular-nums">${esc(formatIstTimestamp(l.created_at))}</span>
      <span class="text-purple-300 shrink-0">[${esc(l.account_id)}]</span>
      <span class="${lvlColor[l.level] || 'text-slate-300'} break-words">${esc(l.message)}</span>
    </div>
  `).join('');
}

async function loadJobs() {
  const res = await fetch('/api/jobs?limit=50').then(r => r.json());
  const list = document.getElementById('jobs-queue-list');
  if (!list) return;
  const jobs = res.jobs || [];
  list.innerHTML = jobs.length
    ? jobs.map(j => `
        <div class="glass-subtle p-2.5 flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="font-bold text-white truncate">${esc(j.type)} <span class="text-purple-300 font-normal">(${esc(j.status)})</span></div>
            <div class="text-[11px] text-slate-400 truncate">${esc(j.assigned_account_id || 'Any Account')} • ${esc(j.payload)}</div>
          </div>
          <button onclick="deleteJob('${esc(j.id)}')" class="text-rose-300 hover:text-rose-200 px-1.5 py-0.5 text-[11px] cursor-pointer">✕</button>
        </div>
      `).join('')
    : '<div class="text-xs text-slate-500 text-center py-6">No pending tasks.</div>';
}

function openJobModal() {
  const sel = document.getElementById('job-account');
  sel.innerHTML = '<option value="">Any Available Account</option>' +
    state.accounts.map(a => `<option value="${esc(a.id)}">@${esc(a.username)} (${esc(a.id)})</option>`).join('');
  openModal('job-modal');
}

async function submitEnqueueJob() {
  const type = document.getElementById('job-type').value;
  const accountId = document.getElementById('job-account').value || undefined;
  const target = document.getElementById('job-target').value.trim();
  const payload = type === 'STORY_VIEW' ? { username: target, autoLike: true }
    : type === 'COMPETITOR_SIPHON' ? { competitor: target }
    : type === 'HASHTAG' ? { hashtag: target }
    : type === 'POST_ENGAGE' ? { postId: target }
    : {};
  const res = await fetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, payload, accountId }),
  });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
  closeModal('job-modal');
  loadJobs();
}

async function deleteJob(id) {
  await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  loadJobs();
}

// -------------------- SETTINGS & DIAGNOSTICS --------------------

async function loadSettingsView() {
  try {
    const [setRes, diagRes] = await Promise.all([
      fetch('/api/settings').then(r => r.json()),
      fetch('/api/system/diagnostics').then(r => r.json()),
    ]);
    const ws = setRes.workspace || {};
    const pipe = setRes.pipeline || {};

    document.getElementById('set-brand-name').value = ws.brandName || 'Outreach Studio CRM';
    document.getElementById('set-brand-tagline').value = ws.brandTagline || '';
    document.getElementById('set-start-hour').value = ws.outreachStartHourIst ?? 18;
    document.getElementById('set-end-hour').value = ws.outreachEndHourIst ?? 23;
    document.getElementById('set-max-ip').value = ws.maxConcurrentPerIp ?? 4;
    const rotMinEl = document.getElementById('set-rotate-min');
    if (rotMinEl) rotMinEl.value = ws.rotateIntervalMinutes ?? 45;
    const rotChkEl = document.getElementById('set-auto-rotate');
    if (rotChkEl) rotChkEl.checked = ws.autoRotateFleet !== false;
    const dcChkEl = document.getElementById('set-daily-cycle');
    if (dcChkEl) dcChkEl.checked = ws.dailyCycleEnabled !== false;
    if (document.getElementById('set-cycle-jitter')) document.getElementById('set-cycle-jitter').value = ws.dailyCycleJitterMinutes ?? 30;
    if (document.getElementById('set-session-min')) document.getElementById('set-session-min').value = ws.dailyCycleSessionMinMinutes ?? 25;
    if (document.getElementById('set-session-max')) document.getElementById('set-session-max').value = ws.dailyCycleSessionMaxMinutes ?? 45;
    if (document.getElementById('set-break-min')) document.getElementById('set-break-min').value = ws.dailyCycleBreakMinMinutes ?? 45;
    if (document.getElementById('set-break-max')) document.getElementById('set-break-max').value = ws.dailyCycleBreakMaxMinutes ?? 95;
    if (document.getElementById('set-max-active-min')) document.getElementById('set-max-active-min').value = ws.dailyCycleMaxActiveMinutes ?? 150;
    document.getElementById('set-window-enabled').checked = ws.outreachWindowEnabled !== false;
    document.getElementById('set-reduced-motion').checked = !!ws.reducedMotion;
    document.getElementById('set-wh-discord').value = ws.webhookDiscord || '';
    document.getElementById('set-wh-generic').value = ws.webhookGeneric || '';

    document.getElementById('set-pipe-mode').value = pipe.mode || '2B';
    document.getElementById('set-pipe-approval').value = pipe.approvalMode || 'MANUAL_APPROVAL';
    document.getElementById('set-pipe-depth').value = pipe.researchDepth || 'QUICK';
    document.getElementById('set-pipe-maxdms').value = pipe.maxColdDmsPerDay ?? 1;
    if (document.getElementById('set-pipe-followup-hrs')) document.getElementById('set-pipe-followup-hrs').value = pipe.followupDelayHours ?? 168;
    if (document.getElementById('set-unfollow-days')) document.getElementById('set-unfollow-days').value = ws.unfollowAfterFollowupDays ?? 5;
    if (document.getElementById('set-max-unfollows')) document.getElementById('set-max-unfollows').value = ws.maxFleetUnfollowsPerDay ?? 10;
    if (document.getElementById('set-pipe-twotouch-hrs')) document.getElementById('set-pipe-twotouch-hrs').value = pipe.twoTouchWaitHours ?? 20;
    document.getElementById('set-pipe-follow').checked = !!pipe.allowFollow;
    document.getElementById('set-pipe-comment').checked = pipe.allowComment !== false;
    if (document.getElementById('set-pipe-twotouch')) document.getElementById('set-pipe-twotouch').checked = pipe.twoTouchEnabled !== false;

    const diagBox = document.getElementById('sys-diagnostics-box');
    if (diagBox) {
      diagBox.innerHTML = `
        <div>Version: <span class="text-white">${esc(diagRes.version)}</span> • Node ${esc(diagRes.nodeVersion)} (${esc(diagRes.platform)})</div>
        <div>SQLite Size: <span class="text-emerald-300">${diagRes.dbSizeKb} KB</span> • Uptime: ${diagRes.uptimeSec}s</div>
        <div class="truncate">Storage Folder: <span class="text-purple-300">${esc(diagRes.dataDir)}</span></div>
      `;
    }
  } catch (e) {
    console.error('Load settings failed:', e);
  }
}

async function saveAllSettings() {
  const workspace = {
    brandName: document.getElementById('set-brand-name').value.trim(),
    brandTagline: document.getElementById('set-brand-tagline').value.trim(),
    outreachStartHourIst: Number(document.getElementById('set-start-hour').value),
    outreachEndHourIst: Number(document.getElementById('set-end-hour').value),
    maxConcurrentPerIp: Number(document.getElementById('set-max-ip').value),
    rotateIntervalMinutes: Number(document.getElementById('set-rotate-min')?.value || 45),
    autoRotateFleet: document.getElementById('set-auto-rotate')?.checked !== false,
    dailyCycleEnabled: document.getElementById('set-daily-cycle')?.checked !== false,
    dailyCycleJitterMinutes: Number(document.getElementById('set-cycle-jitter')?.value ?? 30),
    dailyCycleSessionMinMinutes: Number(document.getElementById('set-session-min')?.value ?? 25),
    dailyCycleSessionMaxMinutes: Number(document.getElementById('set-session-max')?.value ?? 45),
    dailyCycleBreakMinMinutes: Number(document.getElementById('set-break-min')?.value ?? 45),
    dailyCycleBreakMaxMinutes: Number(document.getElementById('set-break-max')?.value ?? 95),
    dailyCycleMaxActiveMinutes: Number(document.getElementById('set-max-active-min')?.value ?? 150),
    unfollowAfterFollowupDays: Number(document.getElementById('set-unfollow-days')?.value ?? 5),
    maxFleetUnfollowsPerDay: Math.min(10, Math.max(1, Number(document.getElementById('set-max-unfollows')?.value ?? 10))),
    outreachWindowEnabled: document.getElementById('set-window-enabled').checked,
    reducedMotion: document.getElementById('set-reduced-motion').checked,
    webhookDiscord: document.getElementById('set-wh-discord').value.trim(),
    webhookGeneric: document.getElementById('set-wh-generic').value.trim(),
  };
  const pipeline = {
    mode: document.getElementById('set-pipe-mode').value,
    approvalMode: document.getElementById('set-pipe-approval').value,
    researchDepth: document.getElementById('set-pipe-depth').value,
    maxColdDmsPerDay: Number(document.getElementById('set-pipe-maxdms').value),
    followupDelayHours: Number(document.getElementById('set-pipe-followup-hrs').value),
    allowFollow: document.getElementById('set-pipe-follow').checked,
    allowComment: document.getElementById('set-pipe-comment').checked,
    twoTouchEnabled: document.getElementById('set-pipe-twotouch') ? document.getElementById('set-pipe-twotouch').checked : true,
    twoTouchWaitHours: Number(document.getElementById('set-pipe-twotouch-hrs')?.value ?? 20),
  };
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace, pipeline }),
  });
  const data = await res.json();
  if (res.ok) {
    applyBrandSettings(data.workspace);
    showToast('Workspace and outreach settings saved', 'success');
    loadOverview();
  } else {
    showToast(data.error, 'error');
  }
}

async function runMaintenance(kind) {
  const res = await fetch(`/api/maintenance/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json();
  showToast(data.message || data.error, res.ok ? 'success' : 'error');
  loadSettingsView();
}

// -------------------- SUBTLE APPLE LIQUID WEBGL SHADER --------------------

function initAmbientShader() {
  const canvas = document.getElementById('liquid-shader-bg');
  if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) return;

  const vs = `attribute vec2 a_pos; void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;
  const fs = `
    precision mediump float;
    uniform vec2 u_res;
    uniform float u_time;
    void main() {
      vec2 uv = gl_FragCoord.xy / u_res.xy;
      float t = u_time * 0.14;
      float w1 = sin(uv.x * 3.1 + t + sin(uv.y * 2.4 - t * 0.6));
      float w2 = cos(uv.y * 2.8 - t * 0.8 + sin(uv.x * 3.4 + t * 0.4));
      float glow = smoothstep(-0.7, 1.1, (w1 + w2) * 0.5);
      vec3 base = vec3(0.02, 0.016, 0.078);
      vec3 mid = vec3(0.11, 0.055, 0.28);
      vec3 hi = vec3(0.24, 0.10, 0.46);
      vec3 col = mix(base, mid, glow * 0.65);
      col = mix(col, hi, pow(glow, 3.0) * 0.42);
      gl_FragColor = vec4(col, 1.0);
    }
  `;

  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog);
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
  const posLoc = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const uRes = gl.getUniformLocation(prog, 'u_res');
  const uTime = gl.getUniformLocation(prog, 'u_time');

  const resize = () => {
    const scale = 0.45; // Low-power smooth shader resolution
    canvas.width = Math.max(1, Math.floor(window.innerWidth * scale));
    canvas.height = Math.max(1, Math.floor(window.innerHeight * scale));
    gl.viewport(0, 0, canvas.width, canvas.height);
  };
  window.addEventListener('resize', resize);
  resize();

  const start = performance.now();
  let lastDraw = 0;
  const loop = (now) => {
    if (!document.body.classList.contains('reduced-motion') && !document.hidden && now - lastDraw >= 55) {
      lastDraw = now;
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, (now - start) / 1000);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

// -------------------- BOOTSTRAP --------------------

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    document.getElementById('global-search-input')?.focus();
  }
  if (e.key === 'Escape') {
    closeLeadDrawer();
    ['connect-account-modal', 'import-leads-modal', 'reauth-modal', 'job-modal', 'edit-account-modal'].forEach(closeModal);
  }
});

document.getElementById('global-search-input')?.addEventListener('input', debounce((e) => {
  const v = e.target.value;
  if (v.trim()) {
    if (state.currentView !== 'crm') switchView('crm');
    const crmInput = document.getElementById('crm-search');
    if (crmInput) {
      crmInput.value = v;
      loadProspects();
    }
  }
}, 260));

window.addEventListener('DOMContentLoaded', () => {
  initAmbientShader();
  startLiveClock();
  loadOverview();
  connectSse();
  // Lightweight periodic fallback refresh (every 15s) alongside instant SSE push
  setInterval(() => {
    if (state.currentView === 'overview') loadOverview();
    else if (state.currentView === 'accounts') loadAccounts();
    else if (state.currentView === 'account-detail' && state.activeAccountDetailId) {
      openAccountAnalytics(state.activeAccountDetailId, true);
    }
  }, 15000);
});

// -------------------- INDIVIDUAL ACCOUNT ANALYTICS & STOCK CHART --------------------

async function openAccountAnalytics(accountId, silent = false, returnView) {
  if (!accountId) return;
  if (returnView && returnView !== 'account-detail') state.previousView = returnView;
  else if (state.currentView && state.currentView !== 'account-detail') state.previousView = state.currentView;

  state.activeAccountDetailId = accountId;
  if (state.currentView !== 'account-detail') {
    state.currentView = 'account-detail';
    document.querySelectorAll('.view-section').forEach(s => s.classList.add('hidden'));
    document.getElementById('view-account-detail')?.classList.remove('hidden');
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === state.previousView);
    });
  }

  const reqId = ++reqSeq.analytics;
  try {
    const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/analytics?range=${encodeURIComponent(state.accChartRange)}`);
    const data = await res.json();
    if (reqId !== reqSeq.analytics) return;
    if (!res.ok) throw new Error(data.error || 'Could not load account analytics');
    state.accountAnalytics = data;
    renderAccountAnalytics();
  } catch (e) {
    if (!silent) showToast(e.message, 'error');
  }
}

function backFromAccountAnalytics() {
  switchView(state.previousView || 'accounts');
}

function refreshAccountAnalytics() {
  if (state.activeAccountDetailId) openAccountAnalytics(state.activeAccountDetailId, false);
}

function setAccChartRange(range) {
  state.accChartRange = range;
  document.querySelectorAll('#acc-range-tabs button').forEach(btn => {
    const active = btn.dataset.range === range;
    btn.className = active
      ? 'px-2.5 py-1 rounded-md font-semibold bg-purple-600/40 text-white cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-slate-300 hover:text-white cursor-pointer';
  });
  if (state.activeAccountDetailId) openAccountAnalytics(state.activeAccountDetailId, true);
}

function setAccChartMetric(metric) {
  state.accChartMetric = metric;
  document.querySelectorAll('#acc-metric-tabs button').forEach(btn => {
    const active = btn.dataset.metric === metric;
    btn.className = active
      ? 'px-3 py-1 rounded-full bg-purple-500/25 text-purple-100 border border-purple-400/40 font-semibold cursor-pointer'
      : 'px-3 py-1 rounded-full bg-white/5 text-slate-300 border border-white/10 hover:text-white cursor-pointer';
  });
  renderAccountStockChart();
}

function setAccChartMode(mode) {
  state.accChartMode = mode;
  document.querySelectorAll('#acc-mode-tabs button').forEach(btn => {
    const active = btn.dataset.mode === mode;
    btn.className = active
      ? 'px-2.5 py-1 rounded-md font-semibold bg-emerald-500/25 text-emerald-200 cursor-pointer'
      : 'px-2.5 py-1 rounded-md text-slate-300 hover:text-white cursor-pointer';
  });
  renderAccountStockChart();
}

function setAccIntFilter(type) {
  state.accIntFilter = type;
  document.querySelectorAll('#acc-int-filters button').forEach(btn => {
    const active = btn.dataset.int === type;
    btn.className = active
      ? 'px-2.5 py-1 rounded-full bg-purple-500/25 text-purple-100 border border-purple-400/40 font-semibold cursor-pointer'
      : 'px-2.5 py-1 rounded-full bg-white/5 text-slate-300 border border-white/10 cursor-pointer';
  });
  renderAccountInteractions();
}

async function toggleAccountDetailWorker() {
  const acc = state.accountAnalytics?.account;
  if (!acc) return;
  const action = acc.workerStatus === 'running' ? 'stop' : 'start';
  await toggleWorker(acc.id, action);
  await openAccountAnalytics(acc.id, true);
}

function openAccountDetailCookies() {
  const acc = state.accountAnalytics?.account;
  if (acc) openReauthModal(acc.id, acc.username);
}

function openAccountDetailConfig() {
  const acc = state.accountAnalytics?.account;
  if (acc) openEditAccountModal(acc.id);
}

function updateAccountDetailHeaderStatus() {
  const acc = state.accountAnalytics?.account;
  if (!acc) return;
  const running = acc.workerStatus === 'running';
  const badge = workerPhaseBadge(running, acc.authenticated ? acc.status : 'AUTH_REQUIRED', acc.liveActivity);
  const badgeEl = document.getElementById('acc-dtl-status-badge');
  if (badgeEl) {
    badgeEl.textContent = badge.label;
    badgeEl.className = `pill border ${badge.cls}`;
  }
  const cdEl = document.getElementById('acc-dtl-countdown');
  if (cdEl) cdEl.innerHTML = renderWorkerCountdown(running, acc.liveActivity) || '';
}

function renderAccountAnalytics() {
  const data = state.accountAnalytics;
  if (!data || !data.account) return;
  const acc = data.account;
  const w = data.warmup || {};
  const today = data.summary?.today || {};
  const all = data.summary?.allTime || {};
  const lim = acc.limits || {};
  const running = acc.workerStatus === 'running';
  const sesAttr = running && acc.sessionStartedAt ? acc.sessionStartedAt : '';

  const switcher = document.getElementById('acc-dtl-switcher');
  if (switcher && state.accounts.length) {
    switcher.innerHTML = state.accounts.map(a =>
      `<option value="${esc(a.id)}" ${a.id === acc.id ? 'selected' : ''}>@${esc(a.username)} (${esc(a.id)})</option>`
    ).join('');
  } else if (switcher) {
    switcher.innerHTML = `<option value="${esc(acc.id)}" selected>@${esc(acc.username)} (${esc(acc.id)})</option>`;
  }

  const avatarEl = document.getElementById('acc-dtl-avatar');
  if (avatarEl) avatarEl.textContent = (acc.username || 'IG').slice(0, 2).toUpperCase();
  const subEl = document.getElementById('acc-dtl-subtitle');
  if (subEl) subEl.textContent = `Day ${acc.daysOld || 1} of 14 • ${String(acc.safetyProfile || 'safe').toUpperCase()} • ${w.sessionsCount || 0} sessions tracked`;

  const dev = acc.deviceProfile || {};
  const devPill = document.getElementById('acc-device-pill');
  if (devPill) devPill.textContent = `${dev.viewport?.width || 1440}×${dev.viewport?.height || 900} • ${dev.hardwareConcurrency || '?'}c/${dev.deviceMemory || '?'}GB`;

  const toggleBtn = document.getElementById('acc-dtl-toggle-btn');
  if (toggleBtn) {
    toggleBtn.textContent = running ? 'Stop Account' : 'Start Account';
    toggleBtn.className = running
      ? 'px-3.5 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-400/30 text-xs font-semibold cursor-pointer'
      : 'px-3.5 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/30 text-xs font-semibold cursor-pointer';
  }
  const csvLink = document.getElementById('acc-dtl-csv-link');
  if (csvLink) csvLink.href = `/api/accounts/${encodeURIComponent(acc.id)}/interactions.csv`;

  updateAccountDetailHeaderStatus();

  // Populate 6 KPI Cards with live ticker attributes
  const kpiTotal = document.getElementById('acc-kpi-total-time');
  if (kpiTotal) {
    kpiTotal.setAttribute('data-warmup-base', String(w.totalWarmupBaseSec ?? w.totalWarmupSec ?? 0));
    if (sesAttr) kpiTotal.setAttribute('data-warmup-start', sesAttr);
    else kpiTotal.removeAttribute('data-warmup-start');
    kpiTotal.textContent = formatWarmupTotal(w.totalWarmupSec || 0);
  }
  const kpiTodayTime = document.getElementById('acc-kpi-today-time');
  if (kpiTodayTime) {
    kpiTodayTime.setAttribute('data-today-base', String(w.todayBaseSec ?? w.todayElapsedSec ?? 0));
    kpiTodayTime.setAttribute('data-prefix', 'Today: ');
    if (sesAttr) kpiTodayTime.setAttribute('data-today-start', sesAttr);
    else kpiTodayTime.removeAttribute('data-today-start');
    kpiTodayTime.textContent = `Today: ${formatWarmupTotal(w.todayElapsedSec || 0)}`;
  }

  document.getElementById('acc-kpi-likes-total').textContent = (all.likes || 0).toLocaleString();
  document.getElementById('acc-kpi-likes-today').textContent = `Today: ${today.likes || 0}/${lim.dailyLikes || 0}`;

  document.getElementById('acc-kpi-reels-total').textContent = (all.reelsWatched || 0).toLocaleString();
  document.getElementById('acc-kpi-reels-today').textContent = `Today: ${today.reelsWatched || 0} watched`;

  const totalEngage = (all.comments || 0) + (all.saves || 0);
  document.getElementById('acc-kpi-engage-total').textContent = totalEngage.toLocaleString();
  document.getElementById('acc-kpi-engage-today').textContent = `Today: ${today.comments || 0} comments • ${today.saves || 0} saves`;

  document.getElementById('acc-kpi-dms-total').textContent = (all.coldDms || 0).toLocaleString();
  document.getElementById('acc-kpi-dms-today').textContent = `Today: ${today.coldDms || 0}/${lim.coldDmCap || 0} • ${all.inboundReplies || 0} replies`;

  const sesEl = document.getElementById('acc-kpi-session-timer');
  if (sesEl) {
    sesEl.className = `text-xl font-bold font-mono tabular-nums mt-1 ${running ? 'text-emerald-300' : 'text-slate-400'}`;
    if (sesAttr) sesEl.setAttribute('data-session-start', sesAttr);
    else sesEl.removeAttribute('data-session-start');
    sesEl.textContent = running ? formatHms(w.sessionElapsedSec || 0) : '00:00:00';
  }
  const gateEl = document.getElementById('acc-kpi-gate-status');
  if (gateEl) {
    const gateRem = acc.warmupGateRemainingSec ?? 3600;
    if (sesAttr) gateEl.setAttribute('data-gate-start', sesAttr);
    else gateEl.removeAttribute('data-gate-start');
    gateEl.textContent = !running ? 'Idle (1h on start)' : gateRem <= 0 ? 'Unlocked (60m+ done)' : `Warmup Lock: ${Math.floor(gateRem / 60)}m ${String(gateRem % 60).padStart(2, '0')}s`;
  }

  renderAccountStockChart();
  renderAccountSourceBreakdown();
  renderAccountSessions();
  renderAccountInteractions();
  tickWarmupTimers();
}

function getMetricConfig(metric, mode) {
  const map = {
    total: {
      title: mode === 'cumulative' ? 'Cumulative Activity' : 'Activity Per Period',
      color: '#34d399',
      unit: ' actions',
      val: p => mode === 'cumulative' ? (p.cumulativeActions || 0) : (p.totalActions || 0),
    },
    likes: {
      title: mode === 'cumulative' ? 'Cumulative Likes' : 'Likes Per Period',
      color: '#fb7185',
      unit: ' likes',
      val: p => mode === 'cumulative' ? (p.cumulativeLikes || 0) : (p.likes || 0),
    },
    reels: {
      title: mode === 'cumulative' ? 'Cumulative Reels' : 'Reels Per Period',
      color: '#c084fc',
      unit: ' reels',
      val: p => mode === 'cumulative' ? (p.cumulativeReels || 0) : (p.reelsWatched || 0),
    },
    warmup: {
      title: mode === 'cumulative' ? 'Cumulative Warmup (min)' : 'Warmup Minutes',
      color: '#38bdf8',
      unit: 'm',
      val: p => mode === 'cumulative' ? (p.cumulativeWarmupMinutes || 0) : (p.warmupMinutes || 0),
    },
    engage: {
      title: 'Comments & Saves',
      color: '#818cf8',
      unit: '',
      val: p => (p.comments || 0) + (p.saves || 0),
    },
    dms: {
      title: 'Cold DMs & Replies',
      color: '#10b981',
      unit: ' msgs',
      val: p => (p.coldDms || 0) + (p.inboundReplies || 0),
    },
  };
  return map[metric] || map.total;
}

function renderAccountStockChart() {
  const data = state.accountAnalytics;
  if (!data) return;
  renderStockChartInto({
    prefix: 'acc',
    series: data.series || [],
    range: data.range || state.accChartRange || '14d',
    metric: state.accChartMetric,
    mode: state.accChartMode,
    height: 290,
  });
}

function renderStockChartInto({ prefix, series, range, metric, mode, height = 290 }) {
  const host = document.getElementById(`${prefix}-stock-chart-host`);
  if (!host) return;

  const cfg = getMetricConfig(metric, mode);
  const lblEl = document.getElementById(`${prefix}-chart-series-label`);
  if (lblEl) lblEl.textContent = prefix === 'ov' ? cfg.title.replace('Cumulative ', 'Cumulative Fleet ') : cfg.title;
  const rngEl = document.getElementById(`${prefix}-chart-range-pill`);
  if (rngEl) rngEl.textContent = String(range || '14d').toUpperCase();

  if (!series.length) {
    host.dataset.chartSig = 'empty';
    host.innerHTML = '<div class="flex items-center justify-center h-full text-xs text-slate-500">No timeline activity recorded in this window yet.</div>';
    return;
  }

  const sig = `${range}|${metric}|${mode}|${series.map(p => `${p.key}:${p.totalActions}:${p.likes}:${p.reelsWatched}:${p.warmupMinutes}`).join(',')}`;
  if (host.dataset.chartSig === sig && host.querySelector(`#${prefix}-stock-svg`)) {
    return;
  }
  if (host.dataset.hovering === '1' && host.querySelector(`#${prefix}-stock-svg`)) {
    return;
  }
  host.dataset.chartSig = sig;

  // Recompute cumulative sum cleanly when engage/dms chosen in cumulative mode
  let runningAcc = 0;
  const values = series.map(p => {
    if (mode === 'cumulative' && (metric === 'engage' || metric === 'dms')) {
      runningAcc += (metric === 'engage' ? (p.comments || 0) + (p.saves || 0) : (p.coldDms || 0) + (p.inboundReplies || 0));
      return runningAcc;
    }
    return cfg.val(p);
  });

  const latestVal = values[values.length - 1] || 0;
  const periodSum = series.reduce((s, p) => {
    if (metric === 'likes') return s + (p.likes || 0);
    if (metric === 'reels') return s + (p.reelsWatched || 0);
    if (metric === 'warmup') return s + (p.warmupMinutes || 0);
    if (metric === 'engage') return s + (p.comments || 0) + (p.saves || 0);
    if (metric === 'dms') return s + (p.coldDms || 0) + (p.inboundReplies || 0);
    return s + (p.totalActions || 0);
  }, 0);

  const headEl = document.getElementById(`${prefix}-chart-headline`);
  if (headEl) headEl.textContent = `${latestVal.toLocaleString()}${cfg.unit}`;
  const deltaEl = document.getElementById(`${prefix}-chart-delta`);
  if (deltaEl) {
    deltaEl.textContent = `+${periodSum.toLocaleString()}${cfg.unit} in ${String(range || '14d').toUpperCase()}`;
    deltaEl.style.color = cfg.color;
  }

  const w = 820;
  const h = height;
  const padL = 14;
  const padR = 54;
  const padT = 18;
  const padB = 30;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const maxY = Math.max(4, ...values) * 1.12;

  const coords = series.map((p, i) => {
    const x = series.length === 1 ? padL + innerW / 2 : padL + (i / (series.length - 1)) * innerW;
    const y = padT + innerH - ((values[i] || 0) / maxY) * innerH;
    return { x, y, v: values[i], p };
  });

  // Smooth monotone cubic path
  let linePath = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
  for (let i = 1; i < coords.length; i++) {
    const prev = coords[i - 1];
    const cur = coords[i];
    const cx = ((prev.x + cur.x) / 2).toFixed(1);
    linePath += ` C ${cx} ${prev.y.toFixed(1)}, ${cx} ${cur.y.toFixed(1)}, ${cur.x.toFixed(1)} ${cur.y.toFixed(1)}`;
  }
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`;

  // Horizontal dashed price gridlines + right-side Y labels
  const gridSvg = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const y = (padT + innerH - f * innerH).toFixed(1);
    const val = Math.round(maxY * f);
    return `
      <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(255,255,255,0.08)" stroke-dasharray="3 4" />
      <text x="${w - padR + 8}" y="${Number(y) + 3}" fill="#94a3b8" font-size="10" class="tabular-nums">${val}</text>
    `;
  }).join('');

  // Evenly spaced X-axis time labels
  const step = Math.max(1, Math.ceil(coords.length / 7));
  const xLabelsSvg = coords.map((c, idx) => {
    if (idx % step !== 0 && idx !== coords.length - 1) return '';
    return `<text x="${c.x.toFixed(1)}" y="${h - 8}" text-anchor="middle" fill="${idx === coords.length - 1 ? '#e9d5ff' : '#94a3b8'}" font-weight="${idx === coords.length - 1 ? '700' : '400'}" font-size="10">${esc(c.p.label)}</text>`;
  }).join('');

  const lastPt = coords[coords.length - 1];
  const gradId = `stockGrad_${prefix}_${metric}_${mode}`;

  host.innerHTML = `
    <svg id="${prefix}-stock-svg" viewBox="0 0 ${w} ${h}" class="w-full h-full overflow-visible">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${cfg.color}" stop-opacity="0.34" />
          <stop offset="100%" stop-color="${cfg.color}" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridSvg}
      <path d="${areaPath}" fill="url(#${gradId})" />
      <path d="${linePath}" fill="none" stroke="${cfg.color}" stroke-width="2.5" stroke-linecap="round" />
      <line id="${prefix}-xhair-v" x1="-100" y1="${padT}" x2="-100" y2="${padT + innerH}" stroke="rgba(255,255,255,0.32)" stroke-dasharray="3 3" style="display:none" />
      <line id="${prefix}-xhair-h" x1="${padL}" y1="-100" x2="${w - padR}" y2="-100" stroke="rgba(255,255,255,0.22)" stroke-dasharray="3 3" style="display:none" />
      <circle cx="${lastPt.x.toFixed(1)}" cy="${lastPt.y.toFixed(1)}" r="4" fill="${cfg.color}" stroke="#050414" stroke-width="2" />
      <circle id="${prefix}-xhair-dot" cx="-100" cy="-100" r="5" fill="#ffffff" stroke="${cfg.color}" stroke-width="2.5" style="display:none" />
      ${xLabelsSvg}
      <rect id="${prefix}-chart-hit" x="${padL}" y="${padT}" width="${innerW}" height="${innerH}" fill="transparent" class="cursor-crosshair" />
    </svg>
    <div id="${prefix}-chart-tooltip" class="hidden pointer-events-none absolute top-2 z-20 glass-modal px-3 py-2 rounded-xl border border-white/20 text-[11px] space-y-1 min-w-[185px] shadow-2xl"></div>
  `;

  const hit = document.getElementById(`${prefix}-chart-hit`);
  const tip = document.getElementById(`${prefix}-chart-tooltip`);
  const xv = document.getElementById(`${prefix}-xhair-v`);
  const xh = document.getElementById(`${prefix}-xhair-h`);
  const dot = document.getElementById(`${prefix}-xhair-dot`);
  const hoverLbl = document.getElementById(`${prefix}-chart-hover-label`);

  const showPoint = (clientX) => {
    const hitRect = hit.getBoundingClientRect();
    if (!hitRect.width) return;
    const relX = padL + Math.max(0, Math.min(1, (clientX - hitRect.left) / hitRect.width)) * innerW;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const d = Math.abs(coords[i].x - relX);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const c = coords[bestIdx];
    xv.setAttribute('x1', c.x.toFixed(1));
    xv.setAttribute('x2', c.x.toFixed(1));
    xv.style.display = '';
    xh.setAttribute('y1', c.y.toFixed(1));
    xh.setAttribute('y2', c.y.toFixed(1));
    xh.style.display = '';
    dot.setAttribute('cx', c.x.toFixed(1));
    dot.setAttribute('cy', c.y.toFixed(1));
    dot.style.display = '';

    if (hoverLbl) hoverLbl.textContent = `${c.p.fullLabel || c.p.label} • ${c.v.toLocaleString()}${cfg.unit}`;

    const pctLeft = (c.x / w) * 100;
    tip.classList.remove('hidden');
    tip.style.left = pctLeft > 62 ? `calc(${pctLeft.toFixed(1)}% - 196px)` : `calc(${pctLeft.toFixed(1)}% + 14px)`;
    tip.innerHTML = `
      <div class="font-bold text-white border-b border-white/10 pb-1">${esc(c.p.fullLabel || c.p.label)}</div>
      <div class="grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums">
        <span class="text-slate-400">Likes:</span><span class="text-rose-300 font-semibold text-right">${c.p.likes}</span>
        <span class="text-slate-400">Reels:</span><span class="text-purple-300 font-semibold text-right">${c.p.reelsWatched}</span>
        <span class="text-slate-400">Comments:</span><span class="text-sky-300 font-semibold text-right">${c.p.comments}</span>
        <span class="text-slate-400">Saves:</span><span class="text-indigo-300 font-semibold text-right">${c.p.saves}</span>
        <span class="text-slate-400">Cold DMs:</span><span class="text-emerald-300 font-semibold text-right">${c.p.coldDms}</span>
        <span class="text-slate-400">Warmup:</span><span class="text-sky-200 font-semibold text-right">${c.p.warmupMinutes || 0}m</span>
      </div>
    `;
  };

  const hidePoint = () => {
    host.dataset.hovering = '0';
    xv.style.display = 'none';
    xh.style.display = 'none';
    dot.style.display = 'none';
    tip.classList.add('hidden');
    if (hoverLbl) hoverLbl.textContent = 'Hover graph for exact breakdown';
  };

  hit?.addEventListener('mouseenter', () => { host.dataset.hovering = '1'; });
  hit?.addEventListener('mousemove', (e) => { host.dataset.hovering = '1'; showPoint(e.clientX); });
  hit?.addEventListener('touchmove', (e) => {
    host.dataset.hovering = '1';
    if (e.touches[0]) showPoint(e.touches[0].clientX);
  }, { passive: true });
  hit?.addEventListener('mouseleave', hidePoint);
  hit?.addEventListener('touchend', hidePoint);
}

function renderAccountSourceBreakdown() {
  const host = document.getElementById('acc-source-breakdown');
  const rows = state.accountAnalytics?.sourceBreakdown || [];
  if (!host) return;
  if (!rows.length) {
    host.innerHTML = '<div class="text-xs text-slate-500 py-3">No recorded interaction surfaces yet.</div>';
    return;
  }
  const maxC = Math.max(1, ...rows.map(r => r.count));
  const palette = ['bg-purple-400', 'bg-sky-400', 'bg-emerald-400', 'bg-rose-400', 'bg-indigo-400', 'bg-amber-400'];
  host.innerHTML = rows.map((r, idx) => {
    const pct = Math.max(6, Math.round((r.count / maxC) * 100));
    return `
      <div class="space-y-1">
        <div class="flex items-center justify-between text-xs">
          <span class="text-slate-200 font-medium">${esc(r.source)}</span>
          <span class="text-white font-bold tabular-nums">${r.count}</span>
        </div>
        <div class="w-full h-1.5 rounded-full bg-white/5 overflow-hidden">
          <div class="h-full rounded-full ${palette[idx % palette.length]}" style="width:${pct}%"></div>
        </div>
      </div>
    `;
  }).join('');
}

function renderAccountSessions() {
  const host = document.getElementById('acc-sessions-list');
  const countEl = document.getElementById('acc-sessions-count');
  const sessions = state.accountAnalytics?.sessions || [];
  if (countEl) countEl.textContent = `${sessions.length} run${sessions.length === 1 ? '' : 's'}`;
  if (!host) return;
  if (!sessions.length) {
    host.innerHTML = '<div class="text-xs text-slate-500 py-4 text-center">No warmup sessions logged yet.</div>';
    return;
  }

  host.innerHTML = sessions.map(s => {
    const isLive = s.status === 'LIVE';
    const startStr = formatIstTimestamp(s.startedAt);
    const endStr = isLive ? 'Active now' : formatIstTimestamp(s.endedAt);
    const pills = [
      s.likes > 0 ? `<span class="text-rose-300">${s.likes} likes</span>` : '',
      s.reels > 0 ? `<span class="text-purple-300">${s.reels} reels</span>` : '',
      s.comments > 0 ? `<span class="text-sky-300">${s.comments} comments</span>` : '',
      s.saves > 0 ? `<span class="text-indigo-300">${s.saves} saves</span>` : '',
      s.dms > 0 ? `<span class="text-emerald-300">${s.dms} DMs</span>` : '',
    ].filter(Boolean).join(' • ') || '<span class="text-slate-500">Warmup browsing</span>';

    return `
      <div class="glass-subtle p-2.5 space-y-1 border ${isLive ? 'border-emerald-400/35' : 'border-white/5'}">
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="font-semibold ${isLive ? 'text-emerald-300' : 'text-white'} tabular-nums">${isLive ? 'Active Session' : formatWarmupTotal(s.durationSec)}</span>
          <span class="text-[10px] ${isLive ? 'pill bg-emerald-500/20 text-emerald-200 border border-emerald-400/30' : 'text-slate-400'}">${isLive ? formatWarmupTotal(s.durationSec) : esc(s.dayKey)}</span>
        </div>
        <div class="text-[11px] text-slate-400 tabular-nums">${esc(startStr)} to ${esc(endStr)}</div>
        <div class="text-[11px] tabular-nums">${pills}</div>
      </div>
    `;
  }).join('');
}

function renderAccountInteractions() {
  const body = document.getElementById('acc-interactions-body');
  const rows = state.accountAnalytics?.interactions || [];
  if (!body) return;

  const filterType = state.accIntFilter || 'ALL';
  const q = (document.getElementById('acc-int-search')?.value || '').trim().toLowerCase();

  const filtered = rows.filter(r => {
    if (filterType !== 'ALL' && r.type !== filterType) return false;
    if (q) {
      const hay = `${r.type} ${r.source} ${r.targetUsername || ''} ${r.postId || ''} ${r.detail || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    body.innerHTML = '<tr><td colspan="5" class="py-8 text-center text-slate-500">No matching interactions in ledger.</td></tr>';
    return;
  }

  const badgeMap = {
    LIKE: 'bg-rose-500/20 text-rose-200 border-rose-400/30',
    COMMENT: 'bg-sky-500/20 text-sky-200 border-sky-400/30',
    SAVE: 'bg-indigo-500/20 text-indigo-200 border-indigo-400/30',
    REELS: 'bg-purple-500/20 text-purple-200 border-purple-400/30',
    COLD_DM: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/30',
    FOLLOW: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
    HOME_FEED: 'bg-white/10 text-slate-200 border-white/15',
    STORY_VIEW: 'bg-pink-500/20 text-pink-200 border-pink-400/30',
  };

  body.innerHTML = filtered.map(r => {
    const label = r.targetUsername ? `@${r.targetUsername}` : (r.postId ? `/p/${r.postId}` : r.source);
    const targetHtml = r.targetUrl
      ? `<a href="${esc(r.targetUrl)}" target="_blank" rel="noopener noreferrer" class="text-purple-300 hover:text-purple-200 hover:underline font-medium">${esc(label)} ↗</a>`
      : `<span class="text-slate-300">${esc(label)}</span>`;

    return `
      <tr class="hover:bg-white/[0.03]">
        <td class="py-2.5 px-3"><span class="pill border ${badgeMap[r.type] || 'bg-white/10 text-slate-300 border-white/15'}">${esc(r.type)}</span></td>
        <td class="py-2.5 px-3">${targetHtml}${r.postId && r.targetUsername ? ` <span class="text-[10px] text-slate-500">(/p/${esc(r.postId)})</span>` : ''}</td>
        <td class="py-2.5 px-3 text-slate-400">${esc(r.source || 'Instagram')}</td>
        <td class="py-2.5 px-3 text-slate-200 max-w-md truncate" title="${esc(r.detail)}">${esc(r.detail)}</td>
        <td class="py-2.5 px-3 text-right text-slate-400 tabular-nums whitespace-nowrap">${esc(formatIstTimestamp(r.timestamp))}</td>
      </tr>
    `;
  }).join('');
}
