/**
 * TradeX Pro - Frontend Trading & Options Engine
 */

let cfg = {};
let editingIndex = -1;
let pollBusy = false;
let scrapingOn = false;
let latestState = null;
let scraperAppConnected = false;
let tradeXWorkloads = {
  sections: { terminal: false, pnl: false, technical: false, gold_liquidity: false },
  instruments: { NIFTY: false, SENSEX: false, GOLDM: false, SILVERM: false, CRUDEOILM: false }
};
let workloadSaveBusy = false;
let workloadPollTimer = null;
let currentFilterStrike = '';
let currentLogLevel = 'all';
let paperAccountBalance = 100000;
let walletSettings = { main_balance: 100000, markets: {} };
let pairRequirementHistory = null;
let pairRequirementHistorySaveTimer = null;
let recentPairRequirementTracking = null;
let walletTradeCooldowns = null;
let pairAlertConfigs = null;
let activePairAlertKey = '';
let activePairAlertContext = null;
let currentRecommendedPairKeys = new Set();
let currentRecommendedPairScope = '';

const TRADE_SETTING_WINDOWS = [300, 600, 900, 1800, 3600, 7200, 14400];
const AUTO_ENTRY_CONFIRMATION_OPTIONS = [1, 2, 3, 5, 10, 15, 30];
const MINIMUM_TRADE_HOLD_OPTIONS = [0, 5, 10, 15, 30, 60, 120];
function getTradingSettingSeconds(key, localKey, options, fallback) {
  const value = Number(latestState?.trading_settings?.[key] ?? localStorage.getItem(localKey));
  return options.includes(value) ? value : fallback;
}
function getAutoEntryConfirmationSeconds() {
  return getTradingSettingSeconds('auto_entry_confirmation_seconds', 'tradex.autoEntryConfirmationSeconds', AUTO_ENTRY_CONFIRMATION_OPTIONS, 3);
}
function getMinimumTradeHoldSeconds() {
  return getTradingSettingSeconds('minimum_trade_hold_seconds', 'tradex.minimumTradeHoldSeconds', MINIMUM_TRADE_HOLD_OPTIONS, 10);
}
function getAutoTradeCooldownSeconds() {
  const value = Number(latestState?.trading_settings?.auto_trade_cooldown_seconds
    ?? localStorage.getItem('tradex.autoTradeCooldownSeconds'));
  return TRADE_SETTING_WINDOWS.includes(value) ? value : 900;
}

function getPairHistoryWindowSeconds() {
  const value = Number(latestState?.trading_settings?.pair_history_window_seconds
    ?? localStorage.getItem('tradex.pairHistoryWindowSeconds'));
  return TRADE_SETTING_WINDOWS.includes(value) ? value : 900;
}

function getPairRequirementHistoryWindowSeconds() {
  return getPairHistoryWindowSeconds();
}

function getWalletTradeCooldowns() {
  if (walletTradeCooldowns) return walletTradeCooldowns;
  try {
    const saved = JSON.parse(localStorage.getItem('tradex.walletTradeCooldowns') || '{}');
    walletTradeCooldowns = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch (_) {
    walletTradeCooldowns = {};
  }
  return walletTradeCooldowns;
}

function walletTradeCooldownUntil(index) {
  return Number(getWalletTradeCooldowns()[String(index || '').toUpperCase()]) || 0;
}

function formatWalletCooldownRemaining(seconds) {
  const remaining = Math.max(0, Math.ceil(Number(seconds) || 0));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const secs = remaining % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function renderWalletCooldownStatus() {
  let container = document.getElementById('walletCooldownMarkets');
  if (!container) {
    const nav = document.querySelector('nav.app-nav');
    if (!nav) return;
    const section = document.createElement('section');
    section.id = 'walletCooldownStatus';
    section.className = 'wallet-cooldown-status';
    section.setAttribute('aria-label', 'Auto-entry cooldown status');
    section.innerHTML = '<strong class="wallet-cooldown-heading">Auto-entry cooldown</strong><div id="walletCooldownMarkets" class="wallet-cooldown-markets"><span class="wallet-cooldown-empty">Waiting for wallet settings…</span></div>';
    nav.after(section);
    container = section.querySelector('#walletCooldownMarkets');
    if (!document.getElementById('walletCooldownDynamicStyles')) {
      const style = document.createElement('style');
      style.id = 'walletCooldownDynamicStyles';
      style.textContent = `.wallet-cooldown-status{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:8px 22px;border-bottom:1px solid var(--border-subtle);background:rgba(11,18,32,.88)}.wallet-cooldown-heading{color:var(--text-dim);font-size:10px;font-weight:800;letter-spacing:.07em;text-transform:uppercase}.wallet-cooldown-markets{display:flex;align-items:center;gap:7px;flex-wrap:wrap}.wallet-cooldown-market{display:inline-flex;align-items:center;gap:7px;padding:4px 9px;border:1px solid var(--border-subtle);border-radius:999px;background:var(--bg-surface);font-size:10px}.wallet-cooldown-market strong{color:var(--text-main)}.wallet-cooldown-market.is-cooling{border-color:rgba(251,191,36,.55);color:#fde68a;background:rgba(120,53,15,.24);font-variant-numeric:tabular-nums}.wallet-cooldown-market.is-ready span{color:#6ee7b7}.wallet-cooldown-empty{color:var(--text-muted);font-size:10px}@media(max-width:768px){.wallet-cooldown-status{padding:8px 14px}}`;
      document.head.appendChild(style);
    }
  }
  if (!container) return;
  const now = Date.now();
  const cooldowns = getWalletTradeCooldowns();
  let expiredCooldowns = false;
  for (const [index, until] of Object.entries(cooldowns)) {
    if (Number(until) > 0 && Number(until) <= now) {
      delete cooldowns[index];
      expiredCooldowns = true;
      logActivity(`${String(index).toUpperCase()} auto-entry cooldown ended; automatic entry is eligible again.`);
    }
  }
  if (expiredCooldowns) {
    try { localStorage.setItem('tradex.walletTradeCooldowns', JSON.stringify(cooldowns)); } catch (_) {}
  }
  const markets = walletSettings?.markets || latestState?.wallet_settings?.markets || {};
  const autoMarkets = Object.entries(markets).filter(([, wallet]) =>
    wallet?.enabled === true && wallet?.auto_entry_enabled === true);
  if (!autoMarkets.length) {
    container.innerHTML = '<span class="wallet-cooldown-empty">No auto-entry markets enabled</span>';
    return;
  }
  container.innerHTML = autoMarkets.map(([index, wallet]) => {
    const key = String(index).toUpperCase();
    const market = (cfg.indices || []).find(item => String(item.name).toUpperCase() === key);
    const label = market?.display_name || market?.name || key;
    const remaining = Math.max(0, Math.ceil((walletTradeCooldownUntil(key) - now) / 1000));
    return `<span class="wallet-cooldown-market ${remaining ? 'is-cooling' : 'is-ready'}"><strong>${esc(label)}</strong><span>${remaining ? `Cooling · ${formatWalletCooldownRemaining(remaining)}` : 'Ready'}</span></span>`;
  }).join('');
}

function startWalletTradeCooldown(index, durationSeconds = getAutoTradeCooldownSeconds()) {
  const key = String(index || '').toUpperCase();
  if (!key) return 0;
  const configuredDuration = Number(durationSeconds);
  const seconds = TRADE_SETTING_WINDOWS.includes(configuredDuration) ? configuredDuration : getAutoTradeCooldownSeconds();
  const until = Date.now() + seconds * 1000;
  const cooldowns = getWalletTradeCooldowns();
  cooldowns[key] = until;
  try { localStorage.setItem('tradex.walletTradeCooldowns', JSON.stringify(cooldowns)); } catch (_) {}
  renderWalletCooldownStatus();
  return until;
}

function restoreWalletCooldownsFromClosedTrades(trades = closedPnlTrades) {
  // This runs after the first state poll so the current native-app setting is
  // available. Calling during initial history loading would fall back to the
  // 15-minute default and incorrectly extend a configured 5-minute cooldown.
  if (!latestState?.trading_settings) return;
  const cooldowns = getWalletTradeCooldowns();
  const now = Date.now();
  const latestAutomatedCloseByMarket = new Map();
  for (const trade of Array.isArray(trades) ? trades : []) {
    const position = trade?.position || {};
    if (position.auto_entry !== true) continue;
    const index = String(position.index || '').toUpperCase();
    const closedAt = Date.parse(trade.closed_at || '');
    if (!index || !Number.isFinite(closedAt)) continue;
    const previous = latestAutomatedCloseByMarket.get(index);
    if (!previous || closedAt > previous.closedAt) latestAutomatedCloseByMarket.set(index, { trade, position, closedAt });
  }
  let restored = false;
  for (const [index, latest] of latestAutomatedCloseByMarket) {
    const storedDuration = Number(latest.position.auto_trade_cooldown_seconds);
    const duration = TRADE_SETTING_WINDOWS.includes(storedDuration) ? storedDuration : getAutoTradeCooldownSeconds();
    const expectedUntil = latest.closedAt + duration * 1000;
    const currentUntil = Number(cooldowns[index]) || 0;
    if (expectedUntil > now) {
      if (currentUntil === expectedUntil) continue;
      cooldowns[index] = expectedUntil;
    } else {
      if (currentUntil <= now) continue;
      delete cooldowns[index];
    }
    restored = true;
    logActivity(`${index} auto-entry cooldown synchronized to ${tradeWindowLabel(duration)} from its latest completed automated trade.`);
  }
  if (restored) {
    try { localStorage.setItem('tradex.walletTradeCooldowns', JSON.stringify(cooldowns)); } catch (_) {}
    renderWalletCooldownStatus();
  }
}

function tradeWindowLabel(seconds) {
  const value = Number(seconds) || 900;
  return value < 3600 ? `${value / 60} minutes` : `${value / 3600} hour${value === 3600 ? '' : 's'}`;
}

// Toast Notification Engine
function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <span>${type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ'}</span>
    <div>${esc(message)}</div>
  `;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    toast.style.transition = 'all 0.3s ease';
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

function shouldNotifyAlertOnce(key, cooldownMs = 60_000) {
  const storageKey = 'tradex.alertNotificationTimes';
  const now = Date.now();
  let times = {};
  try { times = JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch (_) {}
  const lastSent = Number(times[key]) || 0;
  if (now - lastSent < cooldownMs) return false;
  times[key] = now;
  for (const [savedKey, sentAt] of Object.entries(times)) {
    if (now - Number(sentAt) > 24 * 60 * 60 * 1000) delete times[savedKey];
  }
  try { localStorage.setItem(storageKey, JSON.stringify(times)); } catch (_) {}
  return true;
}

// API Helper
async function api(path, body) {
  const r = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}

function logActivity(message, level = 'info') {
  let logs = [];
  try { logs = JSON.parse(localStorage.getItem('tradex.activityLogs') || '[]'); } catch (_) {}
  logs.unshift({ time: new Date().toISOString(), message: String(message), level });
  try { localStorage.setItem('tradex.activityLogs', JSON.stringify(logs.slice(0, 100))); } catch (_) {}
  if (document.querySelector('.nav-tab.active')?.dataset.tab === 'logs') renderLogs();
}

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function formatMoney(num) {
  const n = Number(num);
  return isNaN(n) ? '0.00' : n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function snapshotUnderlyingSpot(index) {
  const key = String(index || '').toUpperCase();
  const quote = latestState?.underlying_prices?.[index] ?? latestState?.underlying_prices?.[key];
  const details = latestState?.underlying_details?.[index] ?? latestState?.underlying_details?.[key];
  const quoteValue = typeof quote === 'object' && quote !== null
    ? (quote.price ?? quote.ltp ?? quote.value)
    : quote;
  const raw = quoteValue ?? details?.price ?? details?.ltp;
  const spot = Number(raw);
  return Number.isFinite(spot) && spot > 0 ? spot : 0;
}

// ==========================================================================
// Initialization & Navigation
// ==========================================================================
async function init() {
  updateClock();
  setInterval(updateClock, 1000);
  setInterval(renderWalletCooldownStatus, 1000);
  _applyBrokerModeUI();

  // Render browser-saved positions before waiting for the server. This keeps
  // the PnL tab usable on reload even if the initial API request is slow/fails.
  renderPnl();
  loadClosedTrades();

  try {
    cfg = await api('/api/config');
    await loadOpenPaperPositions();
    await loadPaperAccount();
    await loadWorkloads();
    renderIndicesList();
    fillSheetsForm();

    const savedIndex = localStorage.getItem('tradex.selectedIndex');
    const available = (cfg.indices || []).map(x => x.name);
    const chosen = available.includes(savedIndex)
      ? savedIndex
      : (available.includes('NIFTY') ? 'NIFTY' : (available[0] || ''));

    selectPairIndex(chosen);

    const savedSort = localStorage.getItem('tradex.pairSortFilter') || 'default';
    const sortSelect = document.getElementById('pairSortFilter');
    if (sortSelect) sortSelect.value = savedSort;
    const savedPairBudget = localStorage.getItem('tradex.pairBudget');
    if (savedPairBudget !== null) {
      const budgets = readPairMarketBudgets();
      const legacyMarket = String(savedIndex || chosen).toUpperCase();
      if (!Object.prototype.hasOwnProperty.call(budgets, legacyMarket)) {
        budgets[legacyMarket] = Math.max(0, Number(savedPairBudget) || 0);
        localStorage.setItem('tradex.pairBudgets', JSON.stringify(budgets));
      }
      localStorage.removeItem('tradex.pairBudget');
    }
    syncPairBudgetControls(chosen);

    await poll();
  } catch (err) {
    console.error('Init error:', err);
    showToast(err.message, 'error');
  }

  // Restore active tab
  const savedTab = localStorage.getItem('tradex.activeTab') || 'terminal';
  showPageTab(savedTab);

  // Background state polling (sub-second live streaming)
  resetWorkloadPolling();
}

function resetWorkloadPolling() {
  if (workloadPollTimer) clearInterval(workloadPollTimer);
  const marketDataActive = tradeXWorkloads.sections.terminal || tradeXWorkloads.sections.pnl;
  // Poll market snapshots often enough for live quotes while leaving time for
  // the option-chain and PnL views to paint smoothly between updates.
  workloadPollTimer = setInterval(poll, marketDataActive && scrapingOn ? 250 : 5000);
}

function applyWorkloads(value) {
  tradeXWorkloads = {
    sections: { ...tradeXWorkloads.sections, ...(value?.sections || {}) },
    instruments: { ...tradeXWorkloads.instruments, ...(value?.instruments || {}) }
  };
  window.tradeXWorkloads = tradeXWorkloads;
  document.querySelectorAll('[data-workload-section]').forEach(input => {
    input.checked = !!tradeXWorkloads.sections[input.dataset.workloadSection];
  });
  document.querySelectorAll('[data-workload-instrument]').forEach(input => {
    input.checked = !!tradeXWorkloads.instruments[input.dataset.workloadInstrument];
  });
  refreshIndexChooser();
  renderPnl();
  renderClosedTrades();
  resetWorkloadPolling();
  window.setGoldLiquidityWorkload?.(!!tradeXWorkloads.sections.gold_liquidity);
  window.setTechnicalWorkload?.(!!tradeXWorkloads.sections.technical);
}

async function loadWorkloads() {
  try {
    const value = await api('/api/workloads');
    applyWorkloads(value);
    document.querySelectorAll('[data-workload-section], [data-workload-instrument]').forEach(input => {
      input.addEventListener('change', saveWorkloadsFromControls);
    });
  } catch (error) {
    console.warn('Workload controls unavailable:', error);
  }
}

async function saveWorkloadsFromControls() {
  if (workloadSaveBusy) return;
  const next = {
    sections: Object.fromEntries([...document.querySelectorAll('[data-workload-section]')]
      .map(input => [input.dataset.workloadSection, input.checked])),
    instruments: Object.fromEntries([...document.querySelectorAll('[data-workload-instrument]')]
      .map(input => [input.dataset.workloadInstrument, input.checked]))
  };
  workloadSaveBusy = true;
  const status = document.getElementById('workloadSaveStatus');
  if (status) status.textContent = 'Saving…';
  try {
    const saved = await api('/api/workloads', next);
    applyWorkloads(saved);
    if (status) status.textContent = 'Saved';
    showToast('Workload selection saved.', 'success');
    await poll();
  } catch (error) {
    applyWorkloads(tradeXWorkloads);
    if (status) status.textContent = 'Save failed';
    showToast(`Could not save workload selection: ${error.message}`, 'error');
  } finally {
    workloadSaveBusy = false;
    setTimeout(() => { if (status) status.textContent = ''; }, 2200);
  }
}

function isInstrumentActive(name) {
  return !!tradeXWorkloads.instruments[String(name || '').toUpperCase()];
}

function updateClock() {
  const clockEl = document.getElementById('headerClock');
  if (!clockEl) return;
  const now = new Date();
  const istStr = now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true });
  clockEl.textContent = `${istStr} IST`;
}

function showPageTab(tabName) {
  const validTabs = ['terminal', 'pnl', 'chart', 'gold-liquidity', 'automation', 'logs'];
  const activeTab = validTabs.includes(tabName) ? tabName : 'terminal';

  document.querySelectorAll('.nav-tab').forEach(tab => {
    const isTarget = tab.dataset.tab === activeTab;
    tab.classList.toggle('active', isTarget);
    tab.setAttribute('aria-selected', String(isTarget));
  });

  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `panel-${activeTab}`);
  });

  localStorage.setItem('tradex.activeTab', activeTab);
  if (activeTab === 'chart' && typeof window.loadTechnicalMarket === 'function') {
    window.loadTechnicalMarket();
  }
  if (activeTab === 'terminal' && latestState) {
    renderPairs();
    renderOptionsChain();
  }
  if (activeTab === 'gold-liquidity' && typeof window.loadGoldLiquidity === 'function') {
    window.loadGoldLiquidity();
  }
  if (activeTab === 'pnl') requestAnimationFrame(() => renderPnl(false));
  if (activeTab === 'automation' && latestState) renderSheetsProgress(latestState);
  if (activeTab === 'logs' && latestState) renderLogs();
}

// ==========================================================================
// Index Selection & Rules Engine
// ==========================================================================
function refreshIndexChooser() {
  const container = document.getElementById('indexChips');
  if (!container) return;
  const current = getSelectedPairIndex();

  const groups = [
    ['equity', 'Equity'],
    ['commodity', 'Commodity']
  ];
  container.innerHTML = groups.map(([category, label]) => {
    const members = (cfg.indices || []).filter(idx => (idx.category || 'equity') === category && isInstrumentActive(idx.name));
    if (!members.length) return '';
    return `<div class="market-index-group"><span class="market-index-label">${label}</span><div class="market-index-options">${members.map(idx => {
      const lot = latestState?.market_lot_sizes?.[idx.name] || idx.lot_size || (idx.name.toUpperCase() === 'SENSEX' ? 20 : 65);
      const lotLabel = category === 'commodity' ? `${lot}×` : `${lot} u`;
      return `<button class="index-chip ${idx.name === current ? 'active' : ''}" onclick="selectPairIndex('${esc(idx.name)}')">
        <span>${esc(idx.display_name || idx.name)}</span><span style="font-size:10px;opacity:.75;">(${lotLabel})</span>
      </button>`;
    }).join('')}</div></div>`;
  }).join('');

  const rulesEl = document.getElementById('indexRuleBadge');
  if (rulesEl) {
    const selectedConfig = (cfg.indices || []).find(item => item.name === current);
    if (!current) {
      rulesEl.textContent = 'Enable a market instrument in Data Workloads';
    } else if (selectedConfig?.category === 'commodity') {
      rulesEl.textContent = `${selectedConfig.display_name || current}: strike spacing from live chain · Premium multiplier: ${latestState?.market_lot_sizes?.[current] || selectedConfig.lot_size || '—'}×`;
    } else if (current.toUpperCase() === 'SENSEX') {
      rulesEl.textContent = 'SENSEX: 100-pt Center Rule · Distances 100, 200, 300 · Lot: 20';
    } else {
      rulesEl.textContent = 'NIFTY: 50-pt Center Rule · Distances 50, 100, 150 · Lot: 65';
    }
  }

  const selectedBadge = document.getElementById('topSelectedBadge');
  if (selectedBadge) selectedBadge.textContent = current;
}

function getSelectedPairIndex() {
  const select = document.getElementById('pairIndex');
  const saved = select?.value || localStorage.getItem('tradex.selectedIndex') || 'NIFTY';
  if (isInstrumentActive(saved) && (cfg.indices || []).some(item => item.name === saved)) return saved;
  return (cfg.indices || []).find(item => isInstrumentActive(item.name))?.name || '';
}

function selectPairIndex(name) {
  const select = document.getElementById('pairIndex');
  if (select) select.value = name;
  localStorage.setItem('tradex.selectedIndex', name);

  // When switching index, reset user scroll so it immediately re-centers on the new spot price
  userHasScrolled = false;
  lastUserScrollTime = 0;
  if (recenterTimer) clearTimeout(recenterTimer);

  refreshIndexChooser();
  updateTerminalBalanceDisplay();
  renderPairs();
  renderOptionsChain();
}

function readPairMarketBudgets() {
  try {
    const value = JSON.parse(localStorage.getItem('tradex.pairBudgets') || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) {
    return {};
  }
}

function savePairMarketBudget(index, amount) {
  if (!index) return;
  const budgets = readPairMarketBudgets();
  budgets[String(index).toUpperCase()] = Math.max(0, Math.min(100000000, Number(amount) || 0));
  localStorage.setItem('tradex.pairBudgets', JSON.stringify(budgets));
}

function syncPairBudgetControls(index = getSelectedPairIndex()) {
  const available = getMarketPaperAvailableBalance(index);
  const budgets = readPairMarketBudgets();
  const key = String(index || '').toUpperCase();
  const storedBudget = Object.prototype.hasOwnProperty.call(budgets, key) && Number.isFinite(Number(budgets[key]))
    ? Math.max(0, Number(budgets[key])) : null;
  const selected = storedBudget == null ? available : Math.min(storedBudget, available);
  const label = document.getElementById('pairBudgetLabel');
  const name = (cfg.indices || []).find(item => String(item.name).toUpperCase() === key)?.display_name || index || 'selected market';
  if (label) label.textContent = `Budget for ${name} (₹)`;
  const availableLabel = document.getElementById('pairBudgetAvailableLabel');
  if (availableLabel) availableLabel.textContent = `${name} wallet balance`;
  const slider = document.getElementById('pairBudget');
  const typed = document.getElementById('pairBudgetNumber');
  if (slider) {
    slider.max = String(Math.max(1, available));
    slider.value = String(selected);
    slider.dataset.userSet = storedBudget == null ? 'false' : 'true';
  }
  if (typed) {
    typed.max = String(available);
    typed.value = String(selected);
    typed.dataset.userSet = storedBudget == null ? 'false' : 'true';
  }
  const maximum = document.getElementById('pairBudgetMaximum');
  if (maximum) maximum.textContent = formatMoney(available);
}

function setBudgetPreset(amt) {
  const budgetInput = document.getElementById('pairBudget');
  if (budgetInput) {
    const available = getMarketPaperAvailableBalance(getSelectedPairIndex());
    const selected = Math.min(available, Math.max(0, Number(amt) || 0));
    budgetInput.value = selected;
    budgetInput.dataset.userSet = 'true';
    const typedBudget = document.getElementById('pairBudgetNumber');
    if (typedBudget) { typedBudget.value = String(selected); typedBudget.dataset.userSet = 'true'; }
    savePairMarketBudget(getSelectedPairIndex(), selected);
    updateTerminalBalanceDisplay();
    renderPairs();
  }
}

function setPairBudgetCustom(input) {
  if (!input || input.value === '') return;
  const requested = Number(input.value);
  if (!Number.isFinite(requested)) return;
  const available = getMarketPaperAvailableBalance(getSelectedPairIndex());
  const selected = Math.min(available, 100000000, Math.max(0, requested));
  const slider = document.getElementById('pairBudget');
  const typedBudget = document.getElementById('pairBudgetNumber');
  if (slider) {
    slider.max = String(Math.max(1, available));
    slider.value = String(selected);
    slider.dataset.userSet = 'true';
  }
  if (typedBudget) { typedBudget.value = String(selected); typedBudget.dataset.userSet = 'true'; }
  savePairMarketBudget(getSelectedPairIndex(), selected);
  renderPairs();
}

function pairLotStorageKey(index, expiry, callStrike, putStrike) {
  return `tradex.pairLots.${String(index).toUpperCase()}.${expiry}.${callStrike}.${putStrike}`;
}

function persistPairRequirementHistory() {
  if (pairRequirementHistorySaveTimer) {
    clearTimeout(pairRequirementHistorySaveTimer);
    pairRequirementHistorySaveTimer = null;
  }
  if (!pairRequirementHistory) return;
  const historyCutoff = Date.now() - 4 * 60 * 60 * 1000;
  const entries = Object.entries(pairRequirementHistory)
    .map(([entryKey, value]) => [entryKey, {
      ...value,
      samples: Array.isArray(value?.samples) ? value.samples.filter(sample => Number(sample?.[0]) >= historyCutoff) : []
    }])
    .sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0))
    // Keep the full four-hour sample window for recently observed pairs while
    // leaving room under Chrome's per-origin localStorage quota.
    .slice(0, 80);
  pairRequirementHistory = Object.fromEntries(entries);
  try {
    localStorage.setItem('tradex.pairRequirementHistory', JSON.stringify(pairRequirementHistory));
  } catch (error) {
    console.warn('Could not persist TradeX pair requirement history.', error);
  }
}

window.addEventListener('pagehide', persistPairRequirementHistory);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') persistPairRequirementHistory();
});

function getRecentPairRequirementTracking() {
  if (!recentPairRequirementTracking) {
    try {
      const saved = JSON.parse(localStorage.getItem('tradex.recentPairRequirementTracking') || 'null');
      recentPairRequirementTracking = saved && typeof saved === 'object'
        ? { activeKeys: Array.isArray(saved.activeKeys) ? saved.activeKeys : [], records: saved.records && typeof saved.records === 'object' ? saved.records : {} }
        : { activeKeys: [], records: {} };
    } catch (_) {
      recentPairRequirementTracking = { activeKeys: [], records: {} };
    }
  }
  return recentPairRequirementTracking;
}

function updateRecentPairRequirementTracking(activePairs) {
  if (latestState?.enabled !== true || latestState?.is_cached === true) return;
  const now = Date.now();
  const tracking = getRecentPairRequirementTracking();
  const nextPairs = new Map((activePairs || []).map(pair => [pair.key, pair]));
  const nextKeys = [...nextPairs.keys()];
  const nextKeySet = new Set(nextKeys);
  let changed = JSON.stringify(tracking.activeKeys) !== JSON.stringify(nextKeys);

  for (const key of tracking.activeKeys) {
    if (nextKeySet.has(key)) continue;
    const record = tracking.records[key];
    if (record) {
      record.active = false;
      record.expiresAt = now + 30 * 60 * 1000;
      record.lastRecommendedAt = now;
      changed = true;
    }
  }
  for (const [key, pair] of nextPairs) {
    const previous = tracking.records[key];
    if (!previous || previous.active !== true) {
      tracking.records[key] = {
        ...pair,
        active: true,
        startedAt: previous?.startedAt || now,
        expiresAt: now + 30 * 60 * 1000,
        lastRecommendedAt: now
      };
      changed = true;
    } else {
      // Keep the selected lots and contract metadata current without writing
      // localStorage again on every quote poll.
      if (previous.callLots !== pair.callLots || previous.putLots !== pair.putLots || previous.lotSize !== pair.lotSize) {
        tracking.records[key] = { ...previous, ...pair, active: true };
        changed = true;
      }
    }
  }

  tracking.activeKeys = nextKeys;
  for (const [key, record] of Object.entries(tracking.records)) {
    if (record.active !== true && Number(record.expiresAt) <= now) {
      delete tracking.records[key];
      changed = true;
    }
  }
  const boundedRecords = Object.entries(tracking.records)
    .sort((a, b) => Number(b[1]?.lastRecommendedAt || b[1]?.startedAt || 0) - Number(a[1]?.lastRecommendedAt || a[1]?.startedAt || 0))
    .slice(0, 120);
  if (boundedRecords.length !== Object.keys(tracking.records).length) changed = true;
  tracking.records = Object.fromEntries(boundedRecords);
  if (changed) {
    try { localStorage.setItem('tradex.recentPairRequirementTracking', JSON.stringify(tracking)); }
    catch (error) { console.warn('Could not persist recent pair requirement trackers.', error); }
  }
  recentPairRequirementTracking = tracking;
}

function sampleRecentPairRequirementTracking(state) {
  if (state?.enabled !== true || state?.is_cached === true || tradeXWorkloads.sections.terminal !== true) return;
  const tracking = getRecentPairRequirementTracking();
  const now = Date.now();
  const rows = Array.isArray(state.rows) ? state.rows : [];
  let pruned = false;
  for (const [key, pair] of Object.entries(tracking.records)) {
    if (pair.active !== true && Number(pair.expiresAt) <= now) {
      delete tracking.records[key];
      pruned = true;
      continue;
    }
    const callRow = rows.find(row => String(row.index || '').toUpperCase() === String(pair.index || '').toUpperCase()
      && String(row.expiry || '') === String(pair.expiry || '') && Number(row.strike) === Number(pair.ce));
    const putRow = rows.find(row => String(row.index || '').toUpperCase() === String(pair.index || '').toUpperCase()
      && String(row.expiry || '') === String(pair.expiry || '') && Number(row.strike) === Number(pair.pe));
    const callPrice = Number(callRow?.call);
    const putPrice = Number(putRow?.put);
    if (!(callPrice > 0 && putPrice > 0)) continue;
    const lots = Number(pair.callLots) * callPrice + Number(pair.putLots) * putPrice;
    const requirement = lots * Number(pair.lotSize);
    if (Number.isFinite(requirement) && requirement > 0) observePairRequirement(key, requirement);
  }
  if (pruned) {
    try { localStorage.setItem('tradex.recentPairRequirementTracking', JSON.stringify(tracking)); }
    catch (error) { console.warn('Could not persist pruned pair requirement trackers.', error); }
  }
}

function observePairRequirement(key, currentRequirement) {
  if (!pairRequirementHistory) {
    try { pairRequirementHistory = JSON.parse(localStorage.getItem('tradex.pairRequirementHistory') || '{}') || {}; }
    catch (_) { pairRequirementHistory = {}; }
  }

  const current = Math.max(0, Number(currentRequirement) || 0);
  const now = Date.now();
  const previous = pairRequirementHistory[key];
  const bucketMs = 30_000;
  const maxStoredWindowMs = 4 * 60 * 60 * 1000;
  let samples = Array.isArray(previous?.samples)
    ? previous.samples.filter(sample => Array.isArray(sample) && sample.length >= 3
      && Number.isFinite(Number(sample[0])) && Number.isFinite(Number(sample[1])) && Number.isFinite(Number(sample[2])))
      .map(sample => [Number(sample[0]), Number(sample[1]), Number(sample[2])])
    : [];
  // Seed migrated all-time records with their last current value only. Old
  // lifetime extremes must not leak into the new rolling-window calculations.
  if (!samples.length && previous && Number(previous.updatedAt) > now - maxStoredWindowMs) {
    const priorCurrent = Math.max(0, Number(previous.current) || current);
    samples.push([Math.floor(Number(previous.updatedAt) / bucketMs) * bucketMs, priorCurrent, priorCurrent]);
  }
  const bucketStart = Math.floor(now / bucketMs) * bucketMs;
  const lastSample = samples[samples.length - 1];
  if (lastSample?.[0] === bucketStart) {
    lastSample[1] = Math.max(lastSample[1], current);
    lastSample[2] = Math.min(lastSample[2], current);
  } else {
    samples.push([bucketStart, current, current]);
  }
  const retentionCutoff = now - maxStoredWindowMs;
  samples = samples.filter(sample => sample[0] >= retentionCutoff);
  const selectedWindowMs = getPairRequirementHistoryWindowSeconds() * 1000;
  const selectedCutoff = now - selectedWindowMs;
  const selectedSamples = samples.filter(sample => sample[0] >= selectedCutoff);
  const observation = {
    max: Math.max(current, ...selectedSamples.map(sample => sample[1])),
    least: Math.min(current, ...selectedSamples.map(sample => sample[2])),
    current,
    updatedAt: now,
    samples
  };
  const previousSamples = Array.isArray(previous?.samples) ? previous.samples : [];
  const sampleWindowChanged = previousSamples.length !== samples.length
    || Number(previousSamples[0]?.[0] || 0) !== Number(samples[0]?.[0] || 0)
    || Number(previousSamples[previousSamples.length - 1]?.[0] || 0) !== Number(samples[samples.length - 1]?.[0] || 0)
    || Number(previousSamples[previousSamples.length - 1]?.[1] || 0) !== Number(samples[samples.length - 1]?.[1] || 0)
    || Number(previousSamples[previousSamples.length - 1]?.[2] || 0) !== Number(samples[samples.length - 1]?.[2] || 0);
  const changed = !previous
    || sampleWindowChanged
    || Math.abs(observation.max - Number(previous.max || 0)) >= 0.005
    || Math.abs(observation.least - Number(previous.least || 0)) >= 0.005
    || Math.abs(observation.current - Number(previous.current || 0)) >= 0.005;
  if (changed) {
    pairRequirementHistory[key] = observation;
    if (!pairRequirementHistorySaveTimer) {
      pairRequirementHistorySaveTimer = setTimeout(() => {
        persistPairRequirementHistory();
      }, 300);
    }
  }
  return observation;
}

function getPairAlertConfigs() {
  if (!pairAlertConfigs) {
    try { pairAlertConfigs = JSON.parse(localStorage.getItem('tradex.pairAlerts') || '{}') || {}; }
    catch (_) { pairAlertConfigs = {}; }
    // Earlier builds copied one shared auto-entry toggle into every pair. Clear
    // those inherited opt-ins once so only pairs explicitly enabled going
    // forward can auto-enter.
    if (localStorage.getItem('tradex.globalAutoEntry')) {
      for (const settings of Object.values(pairAlertConfigs)) {
        if (settings?.autoEntryGlobal === true) settings.autoEnter = false;
        delete settings?.autoEntryGlobal;
        delete settings?.autoEntryGlobalVersion;
      }
      try { localStorage.removeItem('tradex.globalAutoEntry'); } catch (_) {}
      try { localStorage.setItem('tradex.pairAlerts', JSON.stringify(pairAlertConfigs)); } catch (_) {}
    }
    if (localStorage.getItem('tradex.dashboardAutoEntryMoved') !== '1') {
      for (const settings of Object.values(pairAlertConfigs)) {
        if (settings?.walletManaged !== true) settings.autoEnter = false;
      }
      try {
        localStorage.setItem('tradex.pairAlerts', JSON.stringify(pairAlertConfigs));
        localStorage.setItem('tradex.dashboardAutoEntryMoved', '1');
      } catch (_) {}
    }
  }
  return pairAlertConfigs;
}

function savePairAlertConfigs() {
  try { localStorage.setItem('tradex.pairAlerts', JSON.stringify(getPairAlertConfigs())); }
  catch (error) { showToast(`Could not save pair alerts: ${error.message}`, 'error'); }
}

function togglePairDiscountFields() {
  const fields = document.getElementById('pairDiscountFields');
  if (fields) fields.hidden = !document.getElementById('pairDiscountAlarmEnabled')?.checked;
}

function openPairAlertSettings(encodedKey, encodedLabel, encodedIndex, encodedExpiry, ce, pe, cp, pp, callLots, putLots, lotSize) {
  activePairAlertKey = decodeURIComponent(encodedKey || '');
  activePairAlertContext = { index: decodeURIComponent(encodedIndex || ''), expiry: decodeURIComponent(encodedExpiry || ''), ce, pe, cp, pp, callLots, putLots, lotSize };
  const settings = getPairAlertConfigs()[activePairAlertKey] || {};
  const hasSavedAlarmThreshold = settings.discountThreshold != null;
  document.getElementById('pairAlertContract').textContent = decodeURIComponent(encodedLabel || 'Configure a discount alarm for this pair');
  document.getElementById('pairDiscountAlarmEnabled').checked = settings.alarmEnabled === true;
  document.getElementById('pairDiscountThreshold').value = settings.discountThreshold ?? 80;
  document.getElementById('pairDiscountThresholdMode').value = settings.discountThresholdMode === 'percent' || !hasSavedAlarmThreshold ? 'percent' : 'amount';
  document.getElementById('pairAlertError').textContent = '';
  togglePairDiscountFields();
  document.getElementById('pairAlertModal').classList.add('open');
}

function closePairAlertSettings() {
  document.getElementById('pairAlertModal').classList.remove('open');
  activePairAlertKey = '';
  activePairAlertContext = null;
}

async function savePairAlertSettings() {
  const alarmEnabled = document.getElementById('pairDiscountAlarmEnabled').checked;
  const discountThreshold = Number(document.getElementById('pairDiscountThreshold').value) || 0;
  const discountThresholdMode = document.getElementById('pairDiscountThresholdMode').value === 'percent' ? 'percent' : 'amount';
  const error = document.getElementById('pairAlertError');
  if (!activePairAlertKey) return;
  if (alarmEnabled && discountThreshold <= 0) {
    error.textContent = 'Enter a discount greater than ₹0 to enable the alarm.';
    return;
  }
  const configs = getPairAlertConfigs();
  const alertKey = activePairAlertKey;
  const previous = configs[alertKey] || {};
  const context = activePairAlertContext;
  configs[alertKey] = {
    ...previous,
    autoEnter: previous.walletManaged === true ? previous.autoEnter === true : false,
    callLots: Number(context?.callLots) || Number(previous.callLots) || 1,
    putLots: Number(context?.putLots) || Number(previous.putLots) || 1,
    lotSize: Number(context?.lotSize) || Number(previous.lotSize) || 1,
    alarmEnabled,
    discountThreshold,
    discountThresholdMode,
    alarmFired: false,
    autoEntryFired: false,
    autoEntryFiredAt: 0,
    autoEntryBlocked: false,
    autoEntryBlockReason: '',
    autoEntryRequired: 0,
    autoEntryAvailable: 0,
    autoEntryBudget: 0,
    autoEntryBlockNotified: false
  };
  if (context) {
    try {
      localStorage.setItem(pairLotStorageKey(context.index, context.expiry, context.ce, context.pe),
        JSON.stringify({ call: Number(context.callLots) || 1, put: Number(context.putLots) || 1 }));
    } catch (_) {}
  }
  savePairAlertConfigs();
  closePairAlertSettings();
  if (alarmEnabled && !entryAlertSoundReady) {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        entryAlertAudioContext = entryAlertAudioContext || new AudioContextClass();
        await entryAlertAudioContext.resume();
        entryAlertSoundReady = entryAlertAudioContext.state === 'running';
      }
    } catch (_) {}
  }
  renderPairs();
  showToast(alarmEnabled ? 'Discount alarm saved for this pair.' : 'Pair alerts saved.', 'success');
}

function evaluateConfiguredPairAlerts(state) {
  if (!state?.enabled || state.is_cached === true || tradeXWorkloads.sections.terminal !== true) return;
  const activeIndex = String(getSelectedPairIndex() || '').toUpperCase();
  const activeExpiry = getLatestExpiry(activeIndex, state.rows || []);
  if (!activeIndex || !activeExpiry) return;
  const activeScope = `${activeIndex}|${activeExpiry}`;
  const activeRecommendationKeys = currentRecommendedPairScope === activeScope ? currentRecommendedPairKeys : new Set();
  const rows = Array.isArray(state.rows) ? state.rows : [];
  const configs = getPairAlertConfigs();
  for (const [alertKey, settings] of Object.entries(configs)) {
    if (settings?.walletManaged === true) continue;
    if (!settings?.alarmEnabled) continue;
    const [indexValue, expiry, ceValue, peValue] = alertKey.split('|');
    const index = String(indexValue || '').toUpperCase();
    const ce = Number(ceValue);
    const pe = Number(peValue);
    if (index !== activeIndex || String(expiry) !== String(activeExpiry)
        || !activeRecommendationKeys.has(alertKey)) {
      if (settings?.autoEntryThresholdSince) {
        settings.autoEntryThresholdSince = 0;
        savePairAlertConfigs();
      }
      if (settings?.alarmFired) {
        settings.alarmFired = false;
        savePairAlertConfigs();
      }
      continue;
    }
    if (!index || !(ce > 0 && pe > 0)) continue;
    const callRow = rows.find(row => String(row.index).toUpperCase() === index && Number(row.strike) === ce && String(row.expiry || '') === expiry);
    const putRow = rows.find(row => String(row.index).toUpperCase() === index && Number(row.strike) === pe && String(row.expiry || '') === expiry);
    const cp = Number(callRow?.call);
    const pp = Number(putRow?.put);
    if (!(cp > 0 && pp > 0)) continue;

    const indexConfig = (cfg.indices || []).find(item => String(item.name).toUpperCase() === index);
    const lotSize = Number(settings.lotSize || state.market_lot_sizes?.[index] || indexConfig?.lot_size) || (index === 'SENSEX' ? 20 : 65);
    const lotSelection = getPairLotSelection(index, expiry, ce, pe, settings.callLots || 1, settings.putLots || 1);
    const callLots = lotSelection.call;
    const putLots = lotSelection.put;
    const currentRequired = (callLots * cp + putLots * pp) * lotSize;
    const historyKey = `${index}|${expiry}|${ce}|${pe}|${callLots}|${putLots}|${lotSize}`;
    const requirement = observePairRequirement(historyKey, currentRequired);
    const discount = requirement.max - currentRequired;
    const maxDiscount = Math.max(0, requirement.max - requirement.least);
    evaluatePairAlerts(alertKey, discount, `${index} ${ce} CE / ${pe} PE`,
      { index, expiry, ce, pe, cp, pp, callLots, putLots, lotSize, maxRequiredBudget: requirement.max, maxDiscount }, true);
  }
}

function walletStrategyOffsets(strategy, wallet = {}) {
  const step = Math.max(1, Number(wallet.strike_step) || 50);
  return ({ alpha: [0, 0], beta: [-step, -step], gamma: [0, -step] })[String(strategy || '').toLowerCase()] || null;
}

function nearestWalletStrike(target, strikes) {
  return strikes.reduce((best, strike) => {
    const distance = Math.abs(strike - target);
    const bestDistance = Math.abs(best - target);
    return distance < bestDistance || (distance === bestDistance && strike < best) ? strike : best;
  }, strikes[0]);
}

function evaluateWalletAutoTrades(state) {
  if (!state?.enabled || state.is_cached === true || tradeXWorkloads.sections.terminal !== true) return;
  const markets = walletSettings?.markets || {};
  const rows = Array.isArray(state.rows) ? state.rows : [];
  const eligible = new Set();
  const resolvedMarkets = new Set();
  const configs = getPairAlertConfigs();

  for (const [marketName, wallet] of Object.entries(markets)) {
    const index = String(marketName || '').toUpperCase();
    if (!wallet?.enabled) continue;
    const enabledStrategies = Array.isArray(wallet.strategies_enabled)
      ? wallet.strategies_enabled.map(value => String(value).toLowerCase())
      : [String(wallet.strategy || 'alpha').toLowerCase()];
    const autoEntryStrategies = Array.isArray(wallet.auto_entry_strategies)
      ? wallet.auto_entry_strategies.map(value => String(value).toLowerCase())
      : (wallet.auto_entry_enabled === true ? [String(wallet.strategy || 'alpha').toLowerCase()] : []);
    const activeStrategies = autoEntryStrategies.filter(strategy => enabledStrategies.includes(strategy));
    if (!activeStrategies.length || !(Number(wallet.auto_discount) > 0)) continue;
    const marketRows = rows.filter(row => String(row.index || '').toUpperCase() === index && row.expiry);
    const expiries = [...new Set(marketRows.map(row => String(row.expiry)))].sort();
    if (!expiries.length) continue;
    const expiry = expiries[0];
    const expiryRows = marketRows.filter(row => String(row.expiry) === expiry);
    const strikes = [...new Set(expiryRows.map(row => Number(row.strike)).filter(strike => strike > 0))].sort((a, b) => a - b);
    if (!strikes.length) continue;
    const quote = state.underlying_prices?.[marketName] ?? state.underlying_prices?.[index];
    const spot = Number(typeof quote === 'object' ? (quote.price ?? quote.ltp ?? quote.value) : quote) || 0;
    if (!(spot > 0)) continue;
    resolvedMarkets.add(index);
    const center = strikes.reduce((best, strike) => Math.abs(strike - spot) < Math.abs(best - spot) ? strike : best, strikes[0]);
    const config = (cfg.indices || []).find(item => String(item.name).toUpperCase() === index);
    const lotSize = Number(state.market_lot_sizes?.[marketName] || config?.lot_size) || (index === 'SENSEX' ? 20 : 65);
    const walletBudget = getMarketPaperAvailableBalance(index);
    for (const strategyName of activeStrategies) {
      const offsets = walletStrategyOffsets(strategyName, wallet);
      if (!offsets) continue;
      const ce = nearestWalletStrike(center + offsets[0], strikes);
      const pe = nearestWalletStrike(center + offsets[1], strikes);
      const callRow = expiryRows.find(row => Number(row.strike) === ce);
      const putRow = expiryRows.find(row => Number(row.strike) === pe);
      const cp = Number(callRow?.call);
      const pp = Number(putRow?.put);
      if (!(cp > 0 && pp > 0)) continue;
      const callLots = Math.floor(walletBudget / ((cp + pp) * lotSize));
      const putLots = callLots;
      if (callLots < 1) continue;
      const alertKey = `${index}|${expiry}|${ce}|${pe}`;
      eligible.add(alertKey);
      const settings = configs[alertKey] || {};
      const signature = JSON.stringify([strategyName, wallet.auto_discount, wallet.auto_discount_mode,
        wallet.take_profit, wallet.take_profit_mode, wallet.stop_loss, wallet.stop_loss_mode]);
      const settingsChanged = settings.walletManaged !== true || settings.walletConfigSignature !== signature
        || settings.autoEnter !== true || Number(settings.callLots) !== callLots || Number(settings.putLots) !== putLots
        || Number(settings.lotSize) !== lotSize;
      if (settings.walletConfigSignature && settings.walletConfigSignature !== signature) {
        settings.autoEntryFired = false;
        settings.autoEntryFiredAt = 0;
        settings.autoEntryThresholdSince = 0;
        settings.autoEntryCountdownUntil = 0;
        settings.autoEntryBlocked = false;
        settings.autoEntryBlockReason = '';
        settings.autoEntryBlockNotified = false;
      }
      Object.assign(settings, {
        walletManaged: true,
        walletStrategy: strategyName,
        walletConfigSignature: signature,
        autoEntryEnabled: true,
        autoEnter: true,
        alarmEnabled: false,
        callLots,
        putLots,
        lotSize,
        autoEntryDiscount: Number(wallet.auto_discount),
        autoEntryDiscountMode: wallet.auto_discount_mode === 'amount' ? 'amount' : 'percent',
        targetProfit: Number(wallet.take_profit) || 0,
        targetProfitMode: wallet.take_profit_mode === 'amount' ? 'amount' : 'percent',
        stopLoss: Number(wallet.stop_loss) || 0,
        stopLossMode: wallet.stop_loss_mode === 'amount' ? 'amount' : 'percent',
        walletCooldownUntil: walletTradeCooldownUntil(index),
      });
      configs[alertKey] = settings;
      const currentRequired = (cp * callLots + pp * putLots) * lotSize;
      const historyKey = `${index}|${expiry}|${ce}|${pe}|${callLots}|${putLots}|${lotSize}`;
      const requirement = observePairRequirement(historyKey, currentRequired);
      const maxDiscount = Math.max(0, requirement.max - requirement.least);
      if (settingsChanged) savePairAlertConfigs();
      const marketHasOtherOpenPosition = pnlPositions.some(position =>
        String(position.index || '').toUpperCase() === index && !hasOpenPairPosition({ index, expiry, ce, pe }));
      if (marketHasOtherOpenPosition) continue;
      evaluatePairAlerts(alertKey, requirement.max - currentRequired,
        `${index} ${ce} CE / ${pe} PE · ${strategyName.toUpperCase()}`,
        { index, expiry, ce, pe, cp, pp, callLots, putLots, lotSize,
          maxRequiredBudget: requirement.max, maxDiscount }, true);
    }
  }

  let staleSettingsChanged = false;
  for (const [key, settings] of Object.entries(configs)) {
    if (!settings?.walletManaged) continue;
    const index = String(key.split('|')[0] || '').toUpperCase();
    const wallet = markets[index];
    const strategy = String(settings.walletStrategy || '').toLowerCase();
    const enabledStrategies = Array.isArray(wallet?.strategies_enabled)
      ? wallet.strategies_enabled.map(value => String(value).toLowerCase())
      : [String(wallet?.strategy || 'alpha').toLowerCase()];
    const autoEntryStrategies = Array.isArray(wallet?.auto_entry_strategies)
      ? wallet.auto_entry_strategies.map(value => String(value).toLowerCase())
      : (wallet?.auto_entry_enabled === true ? [String(wallet?.strategy || 'alpha').toLowerCase()] : []);
    if ((!wallet?.enabled || !enabledStrategies.includes(strategy) || !autoEntryStrategies.includes(strategy)
        || (resolvedMarkets.has(index) && !eligible.has(key)))
        && settings.autoEnter) {
      settings.autoEnter = false;
      settings.autoEntryThresholdSince = 0;
      settings.autoEntryCountdownUntil = 0;
      staleSettingsChanged = true;
    }
  }
  if (staleSettingsChanged) savePairAlertConfigs();
}

function pairDiscountTriggerAmount(value, mode, maxDiscount) {
  const threshold = Math.max(0, Number(value) || 0);
  return mode === 'percent' ? Math.max(0, Number(maxDiscount) || 0) * threshold / 100 : threshold;
}

function hasOpenPairPosition(context) {
  const wantedIndex = String(context?.index || '').toUpperCase();
  const wantedExpiry = String(context?.expiry || '');
  const wantedCe = Number(context?.ce);
  const wantedPe = Number(context?.pe);
  if (!wantedIndex || !(wantedCe > 0 && wantedPe > 0)) return false;
  return pnlPositions.some(position => {
    if (String(position.index || '').toUpperCase() !== wantedIndex
        || String(position.expiry || '') !== wantedExpiry) return false;
    const legs = Array.isArray(position.legs) ? position.legs : [];
    return legs.some(leg => String(leg.type || '').toUpperCase() === 'CE' && Number(leg.strike) === wantedCe)
      && legs.some(leg => String(leg.type || '').toUpperCase() === 'PE' && Number(leg.strike) === wantedPe);
  });
}

function rearmPairAutoEntryAfterExit(position) {
  if (position?.auto_entry !== true) return false;
  const index = String(position?.index || '').toUpperCase();
  const expiry = String(position?.expiry || '');
  const legs = Array.isArray(position?.legs) ? position.legs : [];
  if (!index) return false;
  const cooldownDuration = Number(position?.auto_trade_cooldown_seconds);
  const cooldownSeconds = TRADE_SETTING_WINDOWS.includes(cooldownDuration) ? cooldownDuration : getAutoTradeCooldownSeconds();
  const cooldownUntil = startWalletTradeCooldown(index, cooldownSeconds);
  // Cooldown belongs to the market, while wallet auto-entry follows ATM and
  // may have moved to a different pair by the time this trade exits. Update
  // every in-memory wallet pair so no stale pair state can bypass the gate.
  const configs = getPairAlertConfigs();
  for (const pairSettings of Object.values(configs)) {
    if (pairSettings?.walletManaged !== true
        || String(pairSettings.index || '').toUpperCase() !== index) continue;
    pairSettings.walletCooldownUntil = cooldownUntil;
    pairSettings.autoEntryFired = false;
    pairSettings.autoEntryFiredAt = 0;
    pairSettings.autoEntryThresholdSince = 0;
    pairSettings.autoEntryCountdownUntil = 0;
    pairSettings.autoEntryBlocked = false;
    pairSettings.autoEntryBlockReason = '';
    pairSettings.autoEntryBlockNotified = false;
    pairSettings.autoEntryRequired = 0;
    pairSettings.autoEntryAvailable = 0;
    pairSettings.autoEntryBudget = 0;
  }
  savePairAlertConfigs();
  const remainingSeconds = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
  const untilLabel = new Date(cooldownUntil).toLocaleTimeString();
  logActivity(`${index} auto-entry cooldown started for ${tradeWindowLabel(remainingSeconds)}; ends at ${untilLabel}.`);
  showToast(`${index} auto-entry cooldown started for ${tradeWindowLabel(remainingSeconds)} after the completed trade.`, 'info');
  return true;
}

function evaluatePairAlerts(alertKey, discount, label, context, live) {
  const settings = getPairAlertConfigs()[alertKey];
  if (!settings) return;
  const autoEnterEnabled = settings.walletManaged === true && settings.autoEntryEnabled === true && settings.autoEnter === true;
  const currentCooldownUntil = settings.walletManaged === true && context?.index
    ? walletTradeCooldownUntil(context.index)
    : Number(settings.walletCooldownUntil) || 0;
  settings.walletCooldownUntil = currentCooldownUntil;
  const autoEntryCanRun = autoEnterEnabled && currentCooldownUntil <= Date.now();

  // Older builds marked autoEntryFired before checking whether the paper balance
  // could fund the order. Re-arm those stale flags once so the live trigger can retry.
  if (autoEntryCanRun && settings.autoEntryFired && !Number(settings.autoEntryFiredAt)) {
    settings.autoEntryFired = false;
    settings.autoEntryBlocked = false;
    savePairAlertConfigs();
  }

  const hasOpenPosition = context ? hasOpenPairPosition(context) : false;
  const autoEntryThreshold = pairDiscountTriggerAmount(settings.autoEntryDiscount, settings.autoEntryDiscountMode, context?.maxDiscount);
  const autoEntryThresholdReady = settings.autoEntryDiscountMode !== 'percent' || Number(context?.maxDiscount) > 0;
  const discountPercent = Number(context?.maxDiscount) > 0
    ? Math.max(0, (Number(discount) / Number(context.maxDiscount)) * 100)
    : 0;
  const discountMeetsAutoEntryThreshold = settings.autoEntryDiscountMode === 'percent'
    ? discountPercent >= Number(settings.autoEntryDiscount)
    : Number(discount) >= autoEntryThreshold;
  // Keep the discount confirmation timer running through a post-trade cooldown.
  // If the discount remains valid, entry can resume as soon as the cooldown ends.
  const discountThresholdReached = live && autoEnterEnabled && autoEntryThresholdReady
    && !hasOpenPosition && Number(settings.autoEntryDiscount) > 0 && discountMeetsAutoEntryThreshold;
  const currentRequiredCapital = context
    ? (Number(context.cp) * Number(context.callLots) + Number(context.pp) * Number(context.putLots)) * Number(context.lotSize)
    : Number(settings.autoEntryRequired) || 0;
  const currentAvailableCapital = context
    ? getMarketPaperAvailableBalance(context.index)
    : Math.max(0, paperAvailableBalance());
  // Each pair and wallet-managed auto-entry is funded only from its own
  // market wallet. Activity in another market cannot change this amount.
  const currentRecommendationBudget = settings.walletManaged === true
    ? getMarketPaperAvailableBalance(context?.index)
    : getPairRecommendationBudget(context?.index);
  // Clear stale blocked status as soon as this discount is no longer active,
  // the pair is already open, or the current balance and budget can fund it.
  if (settings.autoEntryBlocked && (hasOpenPosition || !discountThresholdReached
      || (currentRequiredCapital <= currentAvailableCapital + 0.005
        && currentRequiredCapital <= currentRecommendationBudget + 0.005))) {
    settings.autoEntryBlocked = false;
    settings.autoEntryBlockReason = '';
    settings.autoEntryBlockNotified = false;
    settings.autoEntryRequired = 0;
    settings.autoEntryAvailable = currentAvailableCapital;
    settings.autoEntryBudget = currentRecommendationBudget;
    savePairAlertConfigs();
  }
  if (discountThresholdReached) {
    if (!Number(settings.autoEntryThresholdSince)) {
      settings.autoEntryThresholdSince = Date.now();
      savePairAlertConfigs();
    }
  } else if (Number(settings.autoEntryThresholdSince)) {
    settings.autoEntryThresholdSince = 0;
    savePairAlertConfigs();
  }
  const confirmationMs = getAutoEntryConfirmationSeconds() * 1000;
  settings.autoEntryCountdownUntil = discountThresholdReached && autoEntryCanRun && !settings.autoEntryFired && !hasOpenPosition
    ? Number(settings.autoEntryThresholdSince) + confirmationMs : 0;
  if (live && autoEntryCanRun && hasOpenPosition && !settings.autoEntryFired) {
    settings.autoEntryFired = true;
    settings.autoEntryFiredAt = Date.now();
    settings.autoEntryBlocked = false;
    savePairAlertConfigs();
  } else if (live && autoEntryCanRun && settings.autoEntryFired && !hasOpenPosition
      && autoEntryThresholdReady && autoEntryThreshold > 0 && discount < autoEntryThreshold) {
    // Treat the threshold as one entry per discount cycle. Once the discount
    // falls back below the configured value, a later crossing can enter again.
    settings.autoEntryFired = false;
    settings.autoEntryFiredAt = 0;
    settings.autoEntryBlocked = false;
    settings.autoEntryBlockNotified = false;
    savePairAlertConfigs();
  }

  if (live && autoEntryCanRun && autoEntryThresholdReady && !settings.autoEntryFired && !hasOpenPosition
      && discountThresholdReached && Date.now() - Number(settings.autoEntryThresholdSince) >= confirmationMs) {
    const requiredCapital = currentRequiredCapital;
    const availableCapital = currentAvailableCapital;
    const selectedBudget = currentRecommendationBudget;
    if (requiredCapital > availableCapital + 0.005 || requiredCapital > selectedBudget + 0.005) {
      settings.autoEntryBlocked = true;
      settings.autoEntryBlockReason = requiredCapital > availableCapital + 0.005 ? 'funds' : 'budget';
      settings.autoEntryRequired = requiredCapital;
      settings.autoEntryAvailable = availableCapital;
      settings.autoEntryBudget = selectedBudget;
      if (!settings.autoEntryBlockNotified) {
        const reason = requiredCapital > availableCapital + 0.005
          ? `available balance is ₹${formatMoney(availableCapital)}`
          : `recommendation budget is ₹${formatMoney(selectedBudget)}`;
        showToast(`${label}: discount reached, but the ₹${formatMoney(requiredCapital)} entry exceeds the ${reason}. Auto-entry will retry when it fits.`, 'warning');
        settings.autoEntryBlockNotified = true;
      }
      savePairAlertConfigs();
    } else {
      settings.autoEntryFired = true;
      settings.autoEntryFiredAt = Date.now();
      settings.autoEntryThresholdSince = 0;
      settings.autoEntryBlocked = false;
      settings.autoEntryBlockReason = '';
      settings.autoEntryBlockNotified = false;
      settings.autoEntryRequired = requiredCapital;
      settings.autoEntryAvailable = availableCapital;
      settings.autoEntryBudget = selectedBudget;
      savePairAlertConfigs();
      const targetProfitAmount = settings.targetProfitMode === 'percent'
        ? requiredCapital * (Number(settings.targetProfit) || 0) / 100
        : Number(settings.targetProfit) || 0;
      const stopLossAmount = settings.stopLossMode === 'percent'
        ? requiredCapital * (Number(settings.stopLoss) || 0) / 100
        : Number(settings.stopLoss) || 0;
      const safeExit = targetProfitAmount > 0 || stopLossAmount > 0
        ? { target_min: 0, target_max: targetProfitAmount, stop_loss: stopLossAmount }
        : null;
      setTimeout(async () => {
        const entered = await addPairToPnl(encodeURIComponent(context.index), encodeURIComponent(context.expiry), context.ce, context.pe,
          context.cp, context.pp, context.callLots, context.putLots, context.lotSize, safeExit, settings.walletManaged === true);
        if (!entered) {
          settings.autoEntryFired = false;
          settings.autoEntryFiredAt = 0;
          settings.autoEntryThresholdSince = 0;
          settings.autoEntryBlocked = true;
          const availableNow = context
            ? getMarketPaperAvailableBalance(context.index)
            : Math.max(0, paperAvailableBalance());
          const budgetNow = settings.walletManaged === true
            ? getMarketPaperAvailableBalance(context?.index)
            : getPairRecommendationBudget(context?.index);
          settings.autoEntryRequired = requiredCapital;
          settings.autoEntryAvailable = availableNow;
          settings.autoEntryBudget = budgetNow;
          settings.autoEntryBlockReason = requiredCapital > availableNow + 0.005 ? 'funds' : 'budget';
          settings.autoEntryBlockNotified = true;
          savePairAlertConfigs();
        }
      }, 0);
    }
  }

  if (!settings.alarmEnabled || !(Number(settings.discountThreshold) > 0)) return;
  const alarmThreshold = pairDiscountTriggerAmount(settings.discountThreshold, settings.discountThresholdMode, context?.maxDiscount);
  const alarmThresholdReady = settings.discountThresholdMode !== 'percent' || Number(context?.maxDiscount) > 0;
  const reached = live && alarmThresholdReady && discount >= alarmThreshold;
  if (reached && !settings.alarmFired) {
    settings.alarmFired = true;
    savePairAlertConfigs();
    const configuredThreshold = settings.discountThresholdMode === 'percent'
      ? `${Number(settings.discountThreshold)}% (₹${formatMoney(alarmThreshold)})`
      : `₹${formatMoney(settings.discountThreshold)}`;
    const message = `${label}: discount ₹${formatMoney(discount)} reached your ${configuredThreshold} alert.`;
    if (shouldNotifyAlertOnce(`pair-discount:${alertKey}`)) {
      showToast(`🔔 ${message}`, 'success');
      if (entryAlertSoundReady && !entryAlertMuted) playMidpointAlertSound();
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('TradeX pair discount alert', { body: message, tag: `tradex-pair-${alertKey}`, renotify: false });
      }
    }
  } else if (!reached && settings.alarmFired) {
    settings.alarmFired = false;
    savePairAlertConfigs();
  }
}

function getPairLotSelection(index, expiry, callStrike, putStrike, recommendedCallLots, recommendedPutLots) {
  const key = pairLotStorageKey(index, expiry, callStrike, putStrike);
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    // Legacy saved values could keep a stale 1:1 quantity after the budget
    // increased. Recalculate those from the current affordable maximum.
    const savedLots = saved?.userAdjusted === true
      ? Math.min(Number(saved.call) || 0, Number(saved.put) || 0)
      : 0;
    const lots = Math.max(1, Math.min(Number(recommendedCallLots) || 1, savedLots || Number(recommendedCallLots) || 1));
    return { key, call: lots, put: lots };
  } catch (_) {
    const lots = Math.max(1, Math.min(Number(recommendedCallLots) || 1, Number(recommendedPutLots) || 1));
    return { key, call: lots, put: lots };
  }
}

function adjustRecommendedPairLots(encodedKey, side, delta, recommendedCallLots, recommendedPutLots, encodedAlertKey = '', lotSize = 0) {
  const key = decodeURIComponent(encodedKey || '');
  if (!key || !['call', 'put'].includes(side)) return;
  try {
    const current = JSON.parse(localStorage.getItem(key) || 'null') || {
      call: Number(recommendedCallLots) || 1,
      put: Number(recommendedPutLots) || 1
    };
    const currentLots = Math.min(Number(current.call) || 1, Number(current.put) || 1);
    const nextLots = Math.max(1, Math.floor(currentLots + Number(delta)));
    const alertKey = decodeURIComponent(encodedAlertKey || '');
    const [indexName, expiry, callStrike, putStrike] = alertKey.split('|');
    const rows = latestState?.rows || [];
    const callPrice = Number(rows.find(row => row.index === indexName && String(row.expiry) === expiry && Number(row.strike) === Number(callStrike))?.call) || 0;
    const putPrice = Number(rows.find(row => row.index === indexName && String(row.expiry) === expiry && Number(row.strike) === Number(putStrike))?.put) || 0;
    const lot = Number(lotSize) || 1;
    const budget = getPairRecommendationBudget(indexName);
    const nextCost = (nextLots * callPrice + nextLots * putPrice) * lot;
    if (Number(delta) > 0 && callPrice > 0 && putPrice > 0 && nextCost > budget + 0.005) {
      showToast(`That adjustment needs ₹${formatMoney(nextCost)}; the ${indexName} wallet budget is ₹${formatMoney(budget)}.`, 'error');
      return;
    }
    current.call = nextLots;
    current.put = nextLots;
    current.userAdjusted = true;
    localStorage.setItem(key, JSON.stringify(current));
    const alertSettings = getPairAlertConfigs()[alertKey];
    if (alertSettings) {
      alertSettings.callLots = current.call;
      alertSettings.putLots = current.put;
      alertSettings.lotSize = Number(lotSize) || alertSettings.lotSize || 1;
      alertSettings.autoEntryFired = false;
      alertSettings.autoEntryFiredAt = 0;
      alertSettings.autoEntryBlocked = false;
      alertSettings.autoEntryBlockReason = '';
      alertSettings.autoEntryBlockNotified = false;
      alertSettings.alarmFired = false;
      savePairAlertConfigs();
    }
    renderPairs();
  } catch (error) {
    showToast(`Could not update pair lots: ${error.message}`, 'error');
  }
}

// Helper: Always fetch the latest available expiry for a given index
function getLatestExpiry(indexName, rows) {
  const matching = rows.filter(x => x.index === indexName && x.expiry);
  const expiries = [...new Set(matching.map(x => String(x.expiry).trim()))].filter(Boolean);
  if (!expiries.length) {
    const idxConfig = (cfg.indices || []).find(x => x.name === indexName);
    return idxConfig?.selected_expiry || 'Latest';
  }
  expiries.sort();
  return expiries[0];
}

function updateTerminalBalanceDisplay() {
  const selectedIndex = getSelectedPairIndex();
  syncPairBudgetControls(selectedIndex);
  const marketName = (cfg.indices || []).find(item => String(item.name).toUpperCase() === String(selectedIndex).toUpperCase())?.display_name || selectedIndex;
  const walletBalance = document.getElementById('marketWalletBalance');
  if (walletBalance) {
    walletBalance.textContent = selectedIndex
      ? `${marketName} wallet balance · ₹${formatMoney(getMarketPaperAvailableBalance(selectedIndex))}`
      : 'Market wallet balance —';
    walletBalance.title = selectedIndex ? `Available funds in the ${marketName} wallet` : 'Select an active market to view its wallet balance';
  }
  const budgetInput = document.getElementById('pairBudget');
  const typedBudget = document.getElementById('pairBudgetNumber');
  if (budgetInput) budgetInput.disabled = false;
  if (typedBudget) typedBudget.disabled = false;
}

let entryAlertAudioContext = null;
let entryAlertSoundReady = false;
let entryAlertActiveKey = localStorage.getItem('tradex.centerEntryActiveKey') || '';
let entryAlertBandRestored = false;
let entryAlertSoundTimer = null;
let entryAlertMuted = false;
let entryAlertSoundRestored = false;
let entryAlertDetails = null;
try { entryAlertDetails = JSON.parse(localStorage.getItem('tradex.centerEntryDetails') || 'null'); } catch (_) {}
let midpointAlertPrefs = { enabled: true, below: 20, above: 30, sound: 'chime' };

function applyMidpointAlertSettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  midpointAlertPrefs = {
    enabled: settings.enabled !== false,
    below: Math.max(0, Number(settings.below) || 0),
    above: Math.max(0, Number(settings.above) || 0),
    sound: ['chime', 'pulse', 'siren', 'soft'].includes(settings.sound) ? settings.sound : 'chime'
  };
  localStorage.setItem('tradex.centerEntryAlertsEnabled', String(midpointAlertPrefs.enabled));
  localStorage.setItem('tradex.centerEntryBand', JSON.stringify({ below: midpointAlertPrefs.below, above: midpointAlertPrefs.above }));
  localStorage.setItem('tradex.centerEntrySound', midpointAlertPrefs.sound);
  entryAlertBandRestored = true;
  entryAlertSoundRestored = true;
}

function saveEntryAlertBand() {
  const below = Math.max(0, Number(document.getElementById('entryAlertBelow')?.value ?? midpointAlertPrefs.below) || 0);
  const above = Math.max(0, Number(document.getElementById('entryAlertAbove')?.value ?? midpointAlertPrefs.above) || 0);
  localStorage.setItem('tradex.centerEntryBand', JSON.stringify({ below, above }));
  renderPairs();
}

function setEntryAlertsEnabled(enabled) {
  localStorage.setItem('tradex.centerEntryAlertsEnabled', enabled ? 'true' : 'false');
  if (!enabled) {
    entryAlertActiveKey = '';
    localStorage.removeItem('tradex.centerEntryActiveKey');
    localStorage.removeItem('tradex.centerEntryDetails');
    entryAlertDetails = null;
    stopMidpointAlertSound();
    setMidpointLiveBanner(false);
    const status = document.getElementById('midpointAlertStatus');
    if (status) status.textContent = 'Midpoint entry alerts are off.';
  }
  renderPairs();
}

function setEntryAlertSound(sound) {
  const supported = ['chime', 'pulse', 'siren', 'soft'];
  const selected = supported.includes(sound) ? sound : 'chime';
  localStorage.setItem('tradex.centerEntrySound', selected);
  if (entryAlertSoundReady && entryAlertActiveKey && !entryAlertMuted) startMidpointAlertSound();
  else if (entryAlertSoundReady) playMidpointAlertSound();
}

function setMidpointLiveBanner(active, message = '', waiting = false) {
  const banner = document.getElementById('midpointLiveBanner');
  const chainPanel = document.getElementById('liveOptionsChainCard');
  const alertsEnabled = localStorage.getItem('tradex.centerEntryAlertsEnabled') !== 'false';
  if (chainPanel) chainPanel.classList.toggle('midpoint-zone-active', !!active && !waiting && alertsEnabled && !!entryAlertActiveKey);
  if (!banner) return;
  banner.hidden = !active;
  banner.classList.toggle('is-waiting', !!waiting);
  const text = document.getElementById('midpointLiveBannerText');
  const state = document.getElementById('midpointLiveBannerState');
  const button = document.getElementById('midpointLiveBannerSound');
  if (text && message) text.textContent = message;
  if (state) state.textContent = waiting ? 'WAITING FOR LIVE PRICE' : 'LIVE';
  if (button) button.textContent = entryAlertMuted ? 'Play sound' : 'Mute sound';
}

function stopMidpointAlertSound() {
  if (entryAlertSoundTimer) clearInterval(entryAlertSoundTimer);
  entryAlertSoundTimer = null;
}

function startMidpointAlertSound() {
  if (!entryAlertSoundReady || entryAlertMuted || !entryAlertActiveKey) return;
  if (entryAlertSoundTimer) return;
  playMidpointAlertSound();
  entryAlertSoundTimer = setInterval(playMidpointAlertSound, 1250);
}

async function toggleMidpointAlertSound() {
  entryAlertMuted = !entryAlertMuted;
  const button = document.getElementById('midpointLiveBannerSound');
  if (button) button.textContent = entryAlertMuted ? 'Play sound' : 'Mute sound';
  if (entryAlertMuted) stopMidpointAlertSound();
  else {
    if (!entryAlertSoundReady) await enableEntryAlertSound();
    startMidpointAlertSound();
  }
}

async function enableEntryAlertSound() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      entryAlertAudioContext = entryAlertAudioContext || new AudioContextClass();
      await entryAlertAudioContext.resume();
      entryAlertSoundReady = entryAlertAudioContext.state === 'running';
    }
    if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    const button = document.getElementById('entryAlertSoundButton');
    if (button) button.textContent = '🔔 Sound enabled';
    if (entryAlertSoundReady && entryAlertActiveKey) startMidpointAlertSound();
    else if (entryAlertSoundReady) playMidpointAlertSound();
    showToast(entryAlertSoundReady ? 'Entry alert sound is enabled.' : 'Browser notifications enabled. Allow sound playback in Chrome if the alert is silent.', 'success');
  } catch (err) {
    showToast(`Could not enable alert sound: ${err.message}`, 'error');
  }
}

function playMidpointAlertSound() {
  if (!entryAlertSoundReady || !entryAlertAudioContext || entryAlertMuted) return;
  const startAt = entryAlertAudioContext.currentTime;
  const selected = localStorage.getItem('tradex.centerEntrySound') || 'chime';
  const patterns = {
    chime: { notes: [[0, 880, .24], [.28, 660, .24], [.56, 988, .3]], wave: 'sine', volume: .20 },
    pulse: { notes: [[0, 740, .10], [.18, 740, .10], [.36, 740, .10]], wave: 'square', volume: .09 },
    siren: { notes: [[0, 560, .18], [.2, 760, .18], [.4, 960, .28]], wave: 'sawtooth', volume: .07 },
    soft: { notes: [[0, 523, .34], [.38, 659, .42]], wave: 'sine', volume: .12 }
  };
  const pattern = patterns[selected] || patterns.chime;
  pattern.notes.forEach(([offset, frequency, duration]) => {
    const oscillator = entryAlertAudioContext.createOscillator();
    const gain = entryAlertAudioContext.createGain();
    oscillator.type = pattern.wave;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, startAt + offset);
    gain.gain.exponentialRampToValueAtTime(pattern.volume, startAt + offset + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + offset + duration);
    oscillator.connect(gain);
    gain.connect(entryAlertAudioContext.destination);
    oscillator.start(startAt + offset);
    oscillator.stop(startAt + offset + duration + 0.01);
  });
}

function updateMidpointEntryAlert(name, expiry, spot, strikes, live) {
  const belowInput = document.getElementById('entryAlertBelow');
  const aboveInput = document.getElementById('entryAlertAbove');
  if (!entryAlertBandRestored) {
    entryAlertBandRestored = true;
    try {
      const savedBand = JSON.parse(localStorage.getItem('tradex.centerEntryBand') || 'null');
      if (savedBand && belowInput && aboveInput) {
        belowInput.value = Number(savedBand.below) || 0;
        aboveInput.value = Number(savedBand.above) || 0;
      }
    } catch (_) {}
  }
  const enabledInput = document.getElementById('entryAlertsEnabled');
  const enabled = midpointAlertPrefs.enabled && localStorage.getItem('tradex.centerEntryAlertsEnabled') !== 'false';
  if (enabledInput) enabledInput.checked = enabled;
  if (!entryAlertSoundRestored) {
    entryAlertSoundRestored = true;
    const soundSelect = document.getElementById('entryAlertSoundSelect');
    if (soundSelect) soundSelect.value = localStorage.getItem('tradex.centerEntrySound') || 'chime';
  }
  const summary = document.getElementById('midpointEntrySummary');
  const status = document.getElementById('midpointAlertStatus');
  const setSummary = value => { if (summary) summary.textContent = value; };
  const setStatus = value => { if (status) status.textContent = value; };
  if (!strikes || strikes.length < 2 || !(spot > 0)) {
    setSummary('Waiting for adjacent strikes…');
    setStatus(live ? 'Waiting for a live underlying price and adjacent contracts.' : 'Live prices are paused or unavailable; midpoint alerts are waiting.');
    if (entryAlertActiveKey && entryAlertDetails) {
      setMidpointLiveBanner(true, entryAlertDetails.message, true);
      stopMidpointAlertSound();
    }
    return;
  }
  const upperIndex = strikes.findIndex(strike => strike > spot);
  if (upperIndex < 1) {
    setSummary(`Spot ₹${formatMoney(spot)} is outside the listed strike range.`);
    setStatus(live ? 'No adjacent strike pair is available around the live price.' : 'Live prices are paused or unavailable; midpoint alerts are waiting.');
    if (live && entryAlertActiveKey) clearMidpointEntryAlert();
    else if (entryAlertActiveKey && entryAlertDetails) setMidpointLiveBanner(true, entryAlertDetails.message, true);
    return;
  }
  const lower = Number(strikes[upperIndex - 1]);
  const upper = Number(strikes[upperIndex]);
  const midpoint = (lower + upper) / 2;
  const below = Math.max(0, Number(document.getElementById('entryAlertBelow')?.value ?? midpointAlertPrefs.below) || 0);
  const above = Math.max(0, Number(document.getElementById('entryAlertAbove')?.value ?? midpointAlertPrefs.above) || 0);
  const zoneLow = midpoint - below;
  const zoneHigh = midpoint + above;
  const inZone = live && spot >= zoneLow && spot <= zoneHigh;
  const key = `${String(name).toUpperCase()}|${expiry}|${lower}|${upper}`;
  setSummary(`${name} ${lower} / ${upper} · midpoint ₹${formatMoney(midpoint)} · entry zone ₹${formatMoney(zoneLow)}–₹${formatMoney(zoneHigh)}`);
  setStatus(!live
    ? 'Live prices are paused or unavailable; no entry alert will fire until the feed is live.'
    : inZone ? `Live price ₹${formatMoney(spot)} is inside the entry zone. Review the balance-filtered pair list.`
      : `Live price ₹${formatMoney(spot)} · waiting for ₹${formatMoney(zoneLow)}–₹${formatMoney(zoneHigh)}.`);
  if (!enabled) {
    setStatus('Midpoint alerts are off.');
    clearMidpointEntryAlert();
    return;
  }
  if (!live) {
    if (entryAlertActiveKey && entryAlertDetails) setMidpointLiveBanner(true, entryAlertDetails.message, true);
    stopMidpointAlertSound();
    return;
  }
  if (!inZone) {
    clearMidpointEntryAlert();
    return;
  }
  const message = `Good time to review entry: ${name} is ₹${formatMoney(spot)}, inside ₹${formatMoney(zoneLow)}–₹${formatMoney(zoneHigh)} around midpoint ₹${formatMoney(midpoint)} (${lower}–${upper}).`;
  if (entryAlertActiveKey === key) {
    entryAlertDetails = { key, message };
    localStorage.setItem('tradex.centerEntryDetails', JSON.stringify(entryAlertDetails));
    setMidpointLiveBanner(true, message, false);
    startMidpointAlertSound();
    return;
  }
  entryAlertActiveKey = key;
  localStorage.setItem('tradex.centerEntryActiveKey', key);
  entryAlertDetails = { key, message };
  localStorage.setItem('tradex.centerEntryDetails', JSON.stringify(entryAlertDetails));
  entryAlertMuted = false;
  setMidpointLiveBanner(true, message, false);
  const shouldNotify = shouldNotifyAlertOnce(`midpoint:${key}`);
  if (shouldNotify) showToast(message, 'success');
  startMidpointAlertSound();
  if (shouldNotify && 'Notification' in window && Notification.permission === 'granted') {
    new Notification('TradeX · Midpoint entry zone', { body: message, tag: `tradex-entry-${key}`, renotify: false });
  }
}

function clearMidpointEntryAlert() {
  entryAlertActiveKey = '';
  entryAlertDetails = null;
  localStorage.removeItem('tradex.centerEntryActiveKey');
  localStorage.removeItem('tradex.centerEntryDetails');
  stopMidpointAlertSound();
  setMidpointLiveBanner(false);
}

function evaluateMidpointAlertFromState(state) {
  if (!state) return;
  const name = getSelectedPairIndex();
  if (!name) return;
  const rows = (state.rows || []).filter(row => row.index === name);
  const expiry = getLatestExpiry(name, rows);
  const strikes = [...new Set(rows.filter(row => !expiry || String(row.expiry) === String(expiry)).map(row => Number(row.strike)).filter(value => value > 0))].sort((a, b) => a - b);
  const quote = state.underlying_prices?.[name];
  const spot = Number(typeof quote === 'object' ? (quote.price ?? quote.ltp ?? quote.value) : quote) || 0;
  const live = state.enabled === true && state.is_cached !== true && spot > 0;
  updateMidpointEntryAlert(name, expiry, spot, strikes, live);
}

// ==========================================================================
// Symmetric Pair Finder
// ==========================================================================
function makeGrowUrl(indexConfig, expiry, strike, side, rows) {
  const directRow = rows.find(x => x.index === indexConfig.name && String(x.strike) === String(strike) && (!expiry || String(x.expiry) === String(expiry)));
  if (directRow?.chart_urls?.[side]) return directRow.chart_urls[side];
  if (side === 'CE' && directRow?.groww_ce_url) return directRow.groww_ce_url;
  if (side === 'PE' && directRow?.groww_pe_url) return directRow.groww_pe_url;

  const sample = rows.find(x => x.index === indexConfig.name && String(x.expiry) === String(expiry) && (x.chart_urls?.[side] || x.groww_ce_url || x.groww_pe_url))
    || rows.find(x => x.index === indexConfig.name && (x.chart_urls?.CE || x.groww_ce_url));
  if (!sample) return '';
  const source = sample.chart_urls?.[side] || (side === 'CE' ? sample.groww_ce_url : sample.groww_pe_url) || sample.chart_urls?.CE || sample.groww_ce_url;
  try {
    const u = new URL(source);
    const ticker = u.pathname.split('/').pop();
    const m = ticker.match(/^([A-Za-z]+\d{2}[A-Za-z]{3}|[A-Za-z]+\d{2}[A-Za-z]\d{2})(\d+)(CE|PE)$/i);
    if (!m) return source;
    u.pathname = u.pathname.replace(/[^/]+$/, m[1] + String(strike) + side.toUpperCase());
    return u.toString();
  } catch (_) {
    return source || '';
  }
}

function findAffordableLots(cp, pp, lot, budget) {
  if (cp <= 0 || pp <= 0 || lot <= 0 || budget <= 0) return null;
  const costPerEqualLot = (cp + pp) * lot;
  const lots = Math.floor((budget + 0.005) / costPerEqualLot);
  if (lots < 1) return null;
  const callInvest = lots * cp * lot;
  const putInvest = lots * pp * lot;
  return {
    cl: lots,
    pl: lots,
    cost: callInvest + putInvest,
    callInvest,
    putInvest,
    capRatio: Math.max(callInvest, putInvest) / Math.min(callInvest, putInvest),
    lotRatio: 1
  };
}

function renderPairs() {
  updateTerminalBalanceDisplay();
  const name = getSelectedPairIndex();
  const idxConfig = (cfg.indices || []).find(x => x.name === name) || { name };
  const rows = latestState?.rows || [];
  const tbody = document.getElementById('pairRows');
  const infoEl = document.getElementById('centerInfo');
  if (!tradeXWorkloads.sections.terminal) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="workload-disabled-cell">Terminal &amp; Pairs is paused. Turn it on in Data Workloads to resume market data.</td></tr>';
    if (infoEl) infoEl.textContent = 'Terminal & Pairs workload is off.';
    return;
  }
  if (!name) {
    if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="workload-disabled-cell">Turn on at least one market in Data Workloads.</td></tr>';
    if (infoEl) infoEl.textContent = 'No market instruments are enabled.';
    return;
  }

  // Backend Lot Size logic (No UI input needed)
  const isSensex = name.toUpperCase() === 'SENSEX';
  const isCommodity = idxConfig.category === 'commodity';
  const lot = Number(latestState?.market_lot_sizes?.[name] || idxConfig.lot_size) || (isSensex ? 20 : (name === 'GOLDM' ? 10 : (name === 'SILVERM' ? 5 : (name === 'CRUDEOILM' ? 10 : 65))));
  let interval = isSensex ? 100 : 50;

  // Automatically resolve latest expiry from rows (No UI input needed)
  const expiry = getLatestExpiry(name, rows);
  const recommendationScope = `${String(name).toUpperCase()}|${expiry}`;
  if (currentRecommendedPairScope !== recommendationScope) {
    currentRecommendedPairScope = recommendationScope;
    currentRecommendedPairKeys = new Set();
  } else {
    currentRecommendedPairKeys = new Set();
  }

  // Update Meta Badges in UI
  const autoExpiryBadge = document.getElementById('autoExpiryBadge');
  if (autoExpiryBadge) autoExpiryBadge.textContent = expiry;

  const backendLotBadge = document.getElementById('backendLotBadge');
  if (backendLotBadge) backendLotBadge.textContent = `${lot} units`;

  // Determine Spot Price (Live or Last Available)
  let quote = latestState?.underlying_prices?.[name];
  if (!quote) {
    // If not in state dict, infer from last available rows or defaults
    const indexRows = rows.filter(r => r.index === name);
    if (indexRows.length) {
      const strikes = indexRows.map(r => Number(r.strike)).filter(n => n > 0);
      if (strikes.length) {
        strikes.sort((a, b) => a - b);
        quote = strikes[Math.floor(strikes.length / 2)];
      }
    }
    if (!quote) quote = isSensex ? 74050 : (isCommodity ? 0 : 24850);
  }

  const spot = Number(quote);

  // Update header and card stats
  const spotHeader = document.getElementById('topSpotPrice');
  if (spotHeader) spotHeader.textContent = `₹${spot.toLocaleString()}`;
  const spotCard = document.getElementById('indexSpotDisplay');
  if (spotCard) spotCard.textContent = `₹${spot.toLocaleString()}`;

  // Update Data Source / Feed Pill
  const dsDot = document.getElementById('dataSourceDot');
  const dsText = document.getElementById('dataSourceText');
  if (dsDot && dsText) {
    if (latestState?.is_cached) {
      dsDot.className = 'status-dot warning';
      dsText.textContent = 'Last Available';
    } else {
      dsDot.className = 'status-dot active';
      dsText.textContent = 'Live Feed';
    }
  }

  const indexRows = rows.filter(x => x.index === name && (!expiry || String(x.expiry) === String(expiry)));
  const availableStrikes = Array.from(new Set(indexRows.map(r => Number(r.strike)).filter(n => n > 0))).sort((a, b) => a - b);
  const availableFunds = getMarketPaperAvailableBalance(name);
  const budget = getPairRecommendationBudget(name);
  if (isCommodity && availableStrikes.length > 1) {
    const counts = new Map();
    for (let i = 1; i < availableStrikes.length; i++) {
      const step = Math.round((availableStrikes[i] - availableStrikes[i - 1]) * 100) / 100;
      if (step > 0) counts.set(step, (counts.get(step) || 0) + 1);
    }
    interval = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] || interval;
  }
  let center;
  if (availableStrikes.length) {
    center = availableStrikes.reduce((nearest, strike) => Math.abs(strike - spot) < Math.abs(nearest - spot) ? strike : nearest, availableStrikes[0]);
  } else {
    center = Math.round(spot / interval) * interval;
  }

  if (infoEl) {
    infoEl.innerHTML = `Underlying <strong>${esc(idxConfig.display_name || name)}</strong>: <strong>₹${spot.toLocaleString()}</strong> · Center Strike: <strong style="color: #fbbf24;">${center.toLocaleString()}</strong> · Target Expiry: <strong>${esc(expiry)}</strong> · ${isCommodity ? `Premium multiplier: ${lot}×` : `Lot: ${lot} units`}`;
  }
  updateMidpointEntryAlert(name, expiry, spot, availableStrikes, latestState?.enabled === true && latestState?.is_cached !== true);

  const candidatePairs = [];
  const seenPairKeys = new Set();
  let minRequiredBudget = Infinity;

  function addPairCandidate(ceStrike, peStrike, priority = 9999) {
    if (ceStrike <= 0 || peStrike <= 0) return;
    // Strict Trading Rules:
    // 1. PE recommendation must ALWAYS be strictly below current price (pe < spot)
    // 2. CE recommendation must ALWAYS be strictly above current price (ce > spot)
    if (!isCommodity && (Number(ceStrike) <= spot || Number(peStrike) >= spot)) return;

    const key = `${ceStrike}_${peStrike}`;
    if (seenPairKeys.has(key)) return;

    const crow = indexRows.find(x => Number(x.strike) === ceStrike);
    const prow = indexRows.find(x => Number(x.strike) === peStrike);
    const cp = Number(crow?.call);
    const pp = Number(prow?.put);
    if (!(cp > 0 && pp > 0 && lot > 0)) return;

    const minPairCost = (cp + pp) * lot;
    if (minPairCost < minRequiredBudget) minRequiredBudget = minPairCost;

    // Strictly enforce the 1:1.3 budget allocation rule
    const best = findAffordableLots(cp, pp, lot, budget);
    // Hide a strategy candidate unless this market's available budget can fund
    // at least one valid lot combination. This applies to commodities too.
    if (!best) return;

    seenPairKeys.add(key);

    const ceDiff = ceStrike - center;
    const peDiff = peStrike - center;
    const marketWallet = latestState?.wallet_settings?.markets?.[name] || {};
    const strategyStep = Math.max(1, Number(marketWallet.strike_step) || interval);
    const strategyPairs = [
      { name: 'Alpha', offsets: [0, 0] },
      { name: 'Beta', offsets: [-strategyStep, -strategyStep] },
      { name: 'Gamma', offsets: [0, -strategyStep] }
    ];
    const strategyName = strategyPairs.find(strategy =>
      nearestWalletStrike(center + strategy.offsets[0], availableStrikes) === ceStrike
      && nearestWalletStrike(center + strategy.offsets[1], availableStrikes) === peStrike)?.name || '';
    const isSymmetric = (ceDiff === -peDiff && ceDiff > 0);
    const isEquidistant = Math.abs(ceDiff) === Math.abs(peDiff) && (ceDiff !== 0 || peDiff !== 0);
    const isPrimarySide = (ceDiff >= 0 && peDiff <= 0);
    const equiDist = isEquidistant ? Math.abs(ceDiff) : 999999;
    const avgDist = (Math.abs(ceDiff) + Math.abs(peDiff)) / 2;

    candidatePairs.push({
      ce: ceStrike,
      pe: peStrike,
      ceDiff,
      peDiff,
      strategyName,
      strategyStep,
      cp,
      pp,
      crow,
      prow,
      best,
      priority,
      isSymmetric,
      isEquidistant,
      isPrimarySide,
      equiDist,
      avgDist,
      cost: best.cost,
    });
  }

  if (isCommodity) {
    const above = availableStrikes.filter(strike => strike > spot).sort((a, b) => a - b)[0];
    const belowStrikes = availableStrikes.filter(strike => strike < spot).sort((a, b) => a - b);
    const below = belowStrikes[belowStrikes.length - 1];
    // Commodity recommendations: same-strike straddles just above and below
    // spot, plus the other diagonal (CE above / PE below).
    if (above !== undefined) addPairCandidate(above, above, 1);
    if (below !== undefined) addPairCandidate(below, below, 2);
    if (above !== undefined && below !== undefined) addPairCandidate(above, below, 3);
  } else {
    // Priority combinations and symmetric strikes for equity indices.
    if (center > spot) addPairCandidate(center, center - interval, 1);
    if (center < spot) addPairCandidate(center + interval, center, 2);
    for (let mult = 1; mult <= 10; mult++) {
      const d = mult * interval;
      addPairCandidate(center + d, center - d, 2 + mult);
    }

    const ceAboveStrikes = availableStrikes.filter(s => s > spot && Math.abs(s - center) <= 10 * interval).sort((a, b) => a - b);
    const peBelowStrikes = availableStrikes.filter(s => s < spot && Math.abs(s - center) <= 10 * interval).sort((a, b) => b - a);
    for (const cStrike of ceAboveStrikes) {
      for (const pStrike of peBelowStrikes) {
        const distSum = Math.abs(cStrike - center) + Math.abs(pStrike - center);
        addPairCandidate(cStrike, pStrike, 100 + distSum);
      }
    }
  }

  // ── 3. Apply Selected Sorting / Filtering ────────────────────────────────
  const sortSelect = document.getElementById('pairSortFilter');
  let sortMode = sortSelect?.value || localStorage.getItem('tradex.pairSortFilter') || 'equidistance';
  if (sortMode === 'equidistance_asc') sortMode = 'equidistance';
  if (sortSelect && sortSelect.value !== sortMode) {
    sortSelect.value = sortMode;
  }
  localStorage.setItem('tradex.pairSortFilter', sortMode);

  let pairsToRender = candidatePairs;

  if (isCommodity) {
    pairsToRender = candidatePairs;
  } else if (sortMode === 'equidistance') {
    // 1) Equidistance: small distance to large (filter to symmetric equidistant pairs)
    const equiPairs = candidatePairs.filter(p => p.isSymmetric);
    if (equiPairs.length > 0) {
      equiPairs.sort((a, b) => a.equiDist - b.equiDist);
      pairsToRender = equiPairs;
    } else {
      candidatePairs.sort((a, b) => {
        if (a.isSymmetric && !b.isSymmetric) return -1;
        if (!a.isSymmetric && b.isSymmetric) return 1;
        if (a.isSymmetric && b.isSymmetric) return a.equiDist - b.equiDist;
        return a.avgDist - b.avgDist;
      });
      pairsToRender = candidatePairs;
    }
  } else if (sortMode === 'equidistance_desc') {
    // 2) Equidistance: large distance to small
    const equiPairs = candidatePairs.filter(p => p.isSymmetric);
    if (equiPairs.length > 0) {
      equiPairs.sort((a, b) => b.equiDist - a.equiDist);
      pairsToRender = equiPairs;
    } else {
      candidatePairs.sort((a, b) => {
        if (a.isSymmetric && !b.isSymmetric) return -1;
        if (!a.isSymmetric && b.isSymmetric) return 1;
        if (a.isSymmetric && b.isSymmetric) return b.equiDist - a.equiDist;
        return b.avgDist - a.avgDist;
      });
      pairsToRender = candidatePairs;
    }
  } else if (sortMode === 'budget_desc') {
    // 3) High budget usage to low
    candidatePairs.sort((a, b) => {
      if (b.cost !== a.cost) return b.cost - a.cost;
      return a.priority - b.priority;
    });
    pairsToRender = candidatePairs;
  } else if (sortMode === 'budget_asc') {
    // 4) Low budget usage to high
    candidatePairs.sort((a, b) => {
      if (a.cost !== b.cost) return a.cost - b.cost;
      return a.priority - b.priority;
    });
    pairsToRender = candidatePairs;
  } else {
    // Default recommended priority (0/100, -100/0, +-100..+-800, all)
    candidatePairs.sort((a, b) => a.priority - b.priority);
    pairsToRender = candidatePairs;
  }

  const hasResolvedLiveRecommendations = latestState?.enabled === true
    && latestState?.is_cached !== true
    && !!expiry
    && rows.some(row => String(row.index || '').toUpperCase() === String(name).toUpperCase()
      && String(row.expiry || '') === String(expiry));
  const out = [];
  const activeRequirementPairs = [];

  for (const p of pairsToRender) {
    const ce = p.ce;
    const pe = p.pe;
    const cp = p.cp;
    const pp = p.pp;
    const best = p.best;
    const crow = p.crow;
    const prow = p.prow;
    const lotSelection = getPairLotSelection(name, expiry, ce, pe, best.cl, best.pl);
    let callLots = lotSelection.call;
    let putLots = lotSelection.put;
    if ((callLots * cp + putLots * pp) * lot > budget + 0.005) {
      callLots = best.cl;
      putLots = best.pl;
      localStorage.setItem(lotSelection.key, JSON.stringify({ call: callLots, put: putLots }));
    }
    const callInvest = callLots * cp * lot;
    const putInvest = putLots * pp * lot;
    const adjustedCost = callInvest + putInvest;
    const withinBudget = adjustedCost <= budget + 0.005 && adjustedCost <= availableFunds + 0.005;
    const withinRecommendationBudget = adjustedCost <= budget + 0.005;
    const withinAvailableFunds = adjustedCost <= availableFunds + 0.005;
    const encodedLotsKey = encodeURIComponent(lotSelection.key);
    const currentRequiredBudget = adjustedCost;
    const requirementHistoryKey = `${String(name).toUpperCase()}|${expiry}|${ce}|${pe}|${callLots}|${putLots}|${lot}`;
    activeRequirementPairs.push({
      key: requirementHistoryKey,
      index: String(name).toUpperCase(), expiry, ce, pe,
      callLots, putLots, lotSize: lot
    });
    const requirementHistory = observePairRequirement(requirementHistoryKey, currentRequiredBudget);
    const maxRequiredBudget = requirementHistory.max;
    const leastRequiredBudget = requirementHistory.least;
    const discount = maxRequiredBudget - currentRequiredBudget;
    const maxDiscount = Math.max(0, maxRequiredBudget - leastRequiredBudget);
    const discountPercent = maxDiscount > 0
      ? Math.max(0, (discount / maxDiscount) * 100)
      : 0;
    const configuredHistoryWindow = getPairHistoryWindowSeconds();
    const effectiveHistoryWindow = getPairRequirementHistoryWindowSeconds();
    const pairHistoryWindowLabel = tradeWindowLabel(effectiveHistoryWindow);
    const pairHistoryWindowNote = effectiveHistoryWindow > configuredHistoryWindow ? ' · fast-strike reference' : '';
    const budgetRange = maxRequiredBudget - leastRequiredBudget;
    const markerPct = budgetRange > 0
      ? Math.max(0, Math.min(100, ((maxRequiredBudget - currentRequiredBudget) / budgetRange) * 100))
      : 50;
    const markerLabelPct = Math.max(9, Math.min(91, markerPct));
    const alertKey = `${String(name).toUpperCase()}|${expiry}|${ce}|${pe}`;
    currentRecommendedPairKeys.add(alertKey);
    const encodedAlertKey = encodeURIComponent(alertKey);
    const encodedAlertLabel = encodeURIComponent(`${name} ${expiry} · ${ce} CE / ${pe} PE`);
    const pairContext = { index: name, expiry, ce, pe, cp, pp, callLots, putLots, lotSize: lot, maxRequiredBudget, maxDiscount };
    const pairAlert = getPairAlertConfigs()[alertKey] || {};
    const alertLive = latestState?.enabled === true && latestState?.is_cached !== true;
    evaluatePairAlerts(alertKey, discount, `${name} ${ce} CE / ${pe} PE`, pairContext, alertLive);
    const rawCu = crow?.groww_ce_url || crow?.chart_urls?.CE || makeGrowUrl(idxConfig, expiry, ce, 'CE', rows);
    const rawPu = prow?.groww_pe_url || prow?.chart_urls?.PE || makeGrowUrl(idxConfig, expiry, pe, 'PE', rows);
    const cu = fixGrowwUrl(rawCu);
    const pu = fixGrowwUrl(rawPu);
    const cs = cu ? new URL(cu).pathname.split('/').pop() : `${name}${ce}CE`;
    const ps = pu ? new URL(pu).pathname.split('/').pop() : `${name}${pe}PE`;

    let distHtml = '';
    if (p.strategyName) {
      const offset = p.strategyStep;
      const ceOffset = p.strategyName === 'Beta' ? `−${offset}` : '0';
      const peOffset = p.strategyName === 'Alpha' ? '0' : `−${offset}`;
      distHtml = `
        <div style="font-size: 11px; font-weight: 700; color: #38bdf8; margin-bottom: 8px;">
          ${p.strategyName} <span style="font-size: 10px; font-weight: 600; color: var(--text-muted);">· ${ceOffset} CE / ${peOffset} PE</span>
        </div>`;
    } else if (p.isSymmetric) {
      distHtml = `
        <div style="font-size: 11px; font-weight: 700; color: #38bdf8; margin-bottom: 8px;">
          ±${p.equiDist} pts <span style="font-size: 9px; padding: 1px 5px; background: rgba(56, 189, 248, 0.15); border-radius: 3px; font-weight: 800;">EQUI</span>
        </div>`;
    } else if (p.ceDiff === 0 && p.peDiff !== 0) {
      const pSign = p.peDiff > 0 ? `+${p.peDiff}` : `${p.peDiff}`;
      distHtml = `
        <div style="font-size: 11px; font-weight: 700; color: #fbbf24; margin-bottom: 8px;">
          0 CE / ${pSign} PE
        </div>`;
    } else if (p.ceDiff !== 0 && p.peDiff === 0) {
      const cSign = p.ceDiff > 0 ? `+${p.ceDiff}` : `${p.ceDiff}`;
      distHtml = `
        <div style="font-size: 11px; font-weight: 700; color: #fbbf24; margin-bottom: 8px;">
          ${cSign} CE / 0 PE
        </div>`;
    } else {
      const cSign = p.ceDiff >= 0 ? `+${p.ceDiff}` : `${p.ceDiff}`;
      const pSign = p.peDiff >= 0 ? `+${p.peDiff}` : `${p.peDiff}`;
      distHtml = `
        <div style="font-size: 11px; font-weight: 600; color: var(--text-muted); margin-bottom: 8px;">
          ${cSign} CE / ${pSign} PE
        </div>`;
    }

    const isSelected = window.activeSelectedPair && Number(window.activeSelectedPair.ce) === ce && Number(window.activeSelectedPair.pe) === pe;

    out.push(`
      <tr class="${isSelected ? 'pair-row-selected' : ''}"
          data-pair-key="${ce}_${pe}"
          onclick="selectPairRow(${ce}, ${pe}, this)"
          onmouseenter="highlightChainStrikes(${ce}, ${pe})"
          onmouseleave="onPairMouseLeave()"
          style="transition: all 0.15s ease; cursor: pointer;">
        <!-- 1. Call Strike / LTP & Capital & Lots (Hover highlights ONLY CE in chain) -->
        <td onmouseenter="event.stopPropagation(); highlightSingleSide('CE', ${ce})" onmouseleave="event.stopPropagation(); highlightChainStrikes(${ce}, ${pe})" style="cursor: pointer;" title="Hover to view ${ce} CE in Option Chain">
          <div style="display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px;">
            <span style="font-weight: 800; font-size: 15px; color: var(--success); font-family: 'JetBrains Mono', monospace;">${ce} CE</span>
            <span style="font-size: 14px; font-weight: 700; color: var(--text-main);">₹${cp.toFixed(2)}</span>
          </div>
          <div style="font-size: 10px; color: var(--text-dim); text-transform: uppercase; font-weight: 600; letter-spacing: 0.5px;">Call Capital</div>
          <div style="font-size: 13px; font-weight: 800; color: var(--text-main); margin-bottom: 2px;">₹${formatMoney(callInvest)}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${callLots} lot(s) × ${lot} units/lot</div>
        </td>

        <!-- 2. Center Strike (Hover highlights both strikes) -->
        <td onmouseenter="event.stopPropagation(); highlightChainStrikes(${ce}, ${pe})" style="text-align: center; cursor: pointer;">
          <div style="font-weight: 800; color: #fbbf24; font-size: 16px; font-family: 'JetBrains Mono', monospace; margin-bottom: 2px;">${center}</div>
          ${distHtml}
          <div class="pair-lot-ratio" onclick="event.stopPropagation()">
            <div class="pair-lot-stepper">
              <button type="button" aria-label="Decrease CE lots" title="Decrease CE lots" onclick="adjustRecommendedPairLots('${encodedLotsKey}','call',-1,${best.cl},${best.pl},'${encodedAlertKey}',${lot})">−</button>
              <strong>${callLots}</strong>
              <button type="button" aria-label="Increase CE lots" title="Increase CE lots" onclick="adjustRecommendedPairLots('${encodedLotsKey}','call',1,${best.cl},${best.pl},'${encodedAlertKey}',${lot})">+</button>
            </div>
            <span class="pair-lot-ratio-colon">:</span>
            <div class="pair-lot-stepper">
              <button type="button" aria-label="Decrease PE lots" title="Decrease PE lots" onclick="adjustRecommendedPairLots('${encodedLotsKey}','put',-1,${best.cl},${best.pl},'${encodedAlertKey}',${lot})">−</button>
              <strong>${putLots}</strong>
              <button type="button" aria-label="Increase PE lots" title="Increase PE lots" onclick="adjustRecommendedPairLots('${encodedLotsKey}','put',1,${best.cl},${best.pl},'${encodedAlertKey}',${lot})">+</button>
            </div>
          </div>
          <div class="pair-lot-ratio-caption">CE lots : PE lots</div>
        </td>

        <!-- 3. Put Strike / LTP & Capital & Lots (Hover highlights ONLY PE in chain) -->
        <td onmouseenter="event.stopPropagation(); highlightSingleSide('PE', ${pe})" onmouseleave="event.stopPropagation(); highlightChainStrikes(${ce}, ${pe})" style="cursor: pointer;" title="Hover to view ${pe} PE in Option Chain">
          <div style="display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px;">
            <span style="font-weight: 800; font-size: 15px; color: var(--danger); font-family: 'JetBrains Mono', monospace;">${pe} PE</span>
            <span style="font-size: 14px; font-weight: 700; color: var(--text-main);">₹${pp.toFixed(2)}</span>
          </div>
          <div style="font-size: 10px; color: var(--text-dim); text-transform: uppercase; font-weight: 600; letter-spacing: 0.5px;">Put Capital</div>
          <div style="font-size: 13px; font-weight: 800; color: var(--text-main); margin-bottom: 2px;">₹${formatMoney(putInvest)}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${putLots} lot(s) × ${lot} units/lot</div>
        </td>

        <!-- 4. Total Capital -->
        <td onmouseenter="event.stopPropagation(); highlightChainStrikes(${ce}, ${pe})">
          <div style="font-weight: 800; font-size: 16px; color: ${withinBudget ? 'var(--primary)' : 'var(--danger)'}; margin-bottom: 4px; font-family: 'JetBrains Mono', monospace;">₹${formatMoney(adjustedCost)}</div>
          <div style="font-size: 11px; color: ${withinBudget ? 'var(--text-muted)' : 'var(--danger)'};">${budget > 0 ? Math.round((adjustedCost / budget) * 100) : '—'}% of selected budget${!withinRecommendationBudget ? ' · over budget' : (!withinAvailableFunds ? ' · insufficient balance' : '')}</div>
          <div style="font-size: 11px; color: var(--text-dim); margin-top: 2px;">Max affordable equal lots · <span style="color: var(--success); font-weight: 700;">${best.cl}:${best.pl}</span> · Selected ${callLots}:${putLots}</div>
        </td>

        <!-- 5. Single Enter button + Zerodha Copy Buttons below -->
        <td style="text-align: center; vertical-align: middle;">
          <button class="btn pair-action-btn"
            onclick="event.stopPropagation(); executePairAction('${encodeURIComponent(cu)}', '${encodeURIComponent(pu)}', '${encodeURIComponent(cs)}', '${encodeURIComponent(ps)}')"
            style="padding: 8px 16px; font-size: 13px; font-weight: 700; width: 100%; max-width: 140px; display: inline-flex; align-items: center; justify-content: center; gap: 7px; border-radius: 8px;">
          </button>
          <button type="button" class="btn btn-outline btn-sm"
            ${withinBudget ? '' : 'disabled'}
            title="${withinBudget ? 'Add adjusted quantities as a paper position' : !withinAvailableFunds ? `Need ₹${formatMoney(adjustedCost)}; ${idxConfig.display_name || name} wallet available is ₹${formatMoney(availableFunds)}` : `Need ₹${formatMoney(adjustedCost)}; entered recommendation budget is ₹${formatMoney(budget)}` }"
            onclick="event.stopPropagation(); addPairToPnl('${encodeURIComponent(name)}', '${encodeURIComponent(expiry)}', ${ce}, ${pe}, ${cp}, ${pp}, ${callLots}, ${putLots}, ${lot})"
            style="margin-top:6px; width:100%; max-width:160px; border-color:rgba(56,189,248,.5); color:#7dd3fc;">
            ＋ Add to Position P&amp;L
          </button>
          <button type="button" class="btn btn-outline btn-sm pair-alert-button ${pairAlert.alarmEnabled || pairAlert.walletManaged ? 'is-active' : ''}"
            ${pairAlert.walletManaged ? 'disabled' : ''}
            onclick="event.stopPropagation(); openPairAlertSettings('${encodedAlertKey}', '${encodedAlertLabel}', '${encodeURIComponent(name)}', '${encodeURIComponent(expiry)}', ${ce}, ${pe}, ${cp}, ${pp}, ${callLots}, ${putLots}, ${lot})"
            title="${pairAlert.walletManaged ? `Wallet Auto Entry enabled · max affordable equal lots ${callLots}:${putLots}` : (pairAlert.alarmEnabled ? 'Discount alarm is on for this pair' : 'Configure a discount alarm for this pair')}">${pairAlert.walletManaged ? `⚡ Auto Entry ON · ${callLots}:${putLots}` : (pairAlert.alarmEnabled ? '🔔 Alarm ON' : '🔔 Pair alerts')}</button>
          <div class="zerodha-copy-container" style="display: ${currentBrokerMode === 'zerodha' ? 'flex' : 'none'}; gap: 6px; justify-content: center; margin-top: 6px;">
            <button type="button" class="btn btn-outline"
              onclick="copyContractSymbol(event, '${encodeURIComponent(cs)}')"
              title="Copy CE Contract (${cs})"
              style="padding: 3px 8px; font-size: 10px; font-weight: 700; border-color: rgba(124, 58, 237, 0.45); color: #c4b5fd; background: rgba(124, 58, 237, 0.12); border-radius: 5px; cursor: pointer; transition: all 0.15s ease;">
              📋 Copy CE
            </button>
            <button type="button" class="btn btn-outline"
              onclick="copyContractSymbol(event, '${encodeURIComponent(ps)}')"
              title="Copy PE Contract (${ps})"
              style="padding: 3px 8px; font-size: 10px; font-weight: 700; border-color: rgba(124, 58, 237, 0.45); color: #c4b5fd; background: rgba(124, 58, 237, 0.12); border-radius: 5px; cursor: pointer; transition: all 0.15s ease;">
              📋 Copy PE
            </button>
          </div>
        </td>
      </tr>
    `);
    out.push(`
      <tr class="pair-live-price-row">
        <td colspan="5">
          <div class="pair-live-price-band">
            <div class="pair-price-band-labels"><span>Max requirement · last ${pairHistoryWindowLabel}${pairHistoryWindowNote} <strong>₹${formatMoney(maxRequiredBudget)}</strong></span><span>Least requirement · last ${pairHistoryWindowLabel}${pairHistoryWindowNote} <strong>₹${formatMoney(leastRequiredBudget)}</strong></span></div>
            <div class="pair-price-band-track" aria-label="Current required budget compared with maximum and least requirements">
              <div class="pair-price-band-fill"></div>
              <span class="pair-price-band-marker" style="left:${markerPct}%"></span>
              <span class="pair-price-current-label" style="left:${markerLabelPct}%">▼ ₹${formatMoney(currentRequiredBudget)} <small>current requirement</small></span>
              <span class="pair-price-discount-label" style="left:${markerLabelPct}%" title="Current discount percentage = current discount ÷ max discount × 100">^ ₹${formatMoney(discount)} (${discountPercent.toFixed(0)}%) <small>current discount</small></span>
            </div>
            <div class="pair-price-band-footer">
              <span class="pair-price-band-live">CURRENT LOTS · ${callLots}:${putLots}</span>
              <span class="pair-current-discount" title="Max discount = maximum observed requirement − least observed requirement for these selected lots.">Max discount <strong>₹${formatMoney(maxDiscount)}</strong></span>
            </div>
          </div>
        </td>
      </tr>
    `);
  }

  if (hasResolvedLiveRecommendations) updateRecentPairRequirementTracking(activeRequirementPairs);

  if (tbody) {
    if (out.length) {
      tbody.innerHTML = out.join('');
      _applyBrokerModeUI();
      _stampPairButtons();
    } else if (minRequiredBudget < Infinity && budget < minRequiredBudget) {
      const suggested = Math.ceil(minRequiredBudget / 5000) * 5000;
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 32px 20px;">
        <div style="color: #fbbf24; font-weight: 700; margin-bottom: 8px;">No pair fits the entered recommendation budget of ₹${formatMoney(budget)}</div>
        <div style="color: var(--text-muted); font-size: 12px; margin-bottom: 16px;">At least <strong>₹${Math.round(minRequiredBudget).toLocaleString()}</strong> is needed for one lot CE + one lot PE. Available in ${esc(idxConfig.display_name || name)} wallet: ₹${formatMoney(availableFunds)}. Recommendations are limited to this market’s funds.</div>
        ${budget < minRequiredBudget && suggested <= availableFunds ? `<button class="btn btn-primary btn-sm" onclick="setBudgetPreset(${suggested})">Set recommendation budget to ₹${suggested.toLocaleString()}</button>` : ''}
      </td></tr>`;
    } else {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 24px; color: var(--text-muted);">No matching pairs found. Adjust budget or switch index above.</td></tr>`;
    }
  }
}

// Helper: Ensure Groww option URLs are valid (Groww contract tickers MUST be uppercase)
function fixGrowwUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.hostname.includes('groww.in') && u.pathname.includes('/options/')) {
      const parts = u.pathname.split('/');
      // parts: ["", "options", "<slug>", "<contractId>"]
      if (parts.length >= 4 && parts[3]) {
        parts[2] = parts[2].toLowerCase(); // e.g. "sp-bse-sensex" or "nifty"
        parts[3] = parts[3].toUpperCase(); // MUST be uppercase on Groww (e.g. SENSEX26O2274100CE)
        u.pathname = parts.join('/');
      }
    }
    return u.toString();
  } catch (_) {
    return url;
  }
}

// ==========================================================================
// Broker Mode Toggle (Groww / Zerodha)
// ==========================================================================
let currentBrokerMode = localStorage.getItem('tradex.brokerMode') || 'groww';

function setBrokerMode(mode) {
  currentBrokerMode = mode;
  localStorage.setItem('tradex.brokerMode', mode);
  _applyBrokerModeUI();
  _stampPairButtons();
}

function _applyBrokerModeUI() {
  const btnG = document.getElementById('modeBtnGroww');
  const btnZ = document.getElementById('modeBtnZerodha');
  if (!btnG || !btnZ) return;
  const isGroww = currentBrokerMode === 'groww';
  btnG.style.background = isGroww ? 'var(--primary)' : 'transparent';
  btnG.style.color      = isGroww ? '#000' : 'var(--text-muted)';
  btnG.style.fontWeight = isGroww ? '800' : '600';
  btnZ.style.background = !isGroww ? '#7c3aed' : 'transparent';
  btnZ.style.color      = !isGroww ? '#fff' : 'var(--text-muted)';
  btnZ.style.fontWeight = !isGroww ? '800' : '600';
}

function _stampPairButtons() {
  document.querySelectorAll('.pair-action-btn').forEach(btn => {
    if (currentBrokerMode === 'groww') {
      btn.className = 'btn btn-primary pair-action-btn';
      btn.innerHTML = '<span>🚀</span> Enter';
      btn.title = 'Open both CE & PE charts in Groww';
      btn.style.boxShadow = '0 2px 10px rgba(0, 210, 144, 0.3)';
      btn.style.background = 'var(--primary)';
      btn.style.color = '#000';
      btn.style.borderColor = 'transparent';
    } else {
      btn.className = 'btn btn-outline pair-action-btn';
      btn.style.borderColor = '#7c3aed';
      btn.style.color = '#fff';
      btn.style.background = 'rgba(124, 58, 237, 0.25)';
      btn.innerHTML = '<span>🪁</span> Enter';
      btn.title = 'Open Zerodha Kite';
      btn.style.boxShadow = '0 2px 10px rgba(124, 58, 237, 0.25)';
    }
  });

  // Toggle copy buttons visibility below Enter
  document.querySelectorAll('.zerodha-copy-container').forEach(el => {
    el.style.display = currentBrokerMode === 'zerodha' ? 'flex' : 'none';
  });
}

function copyContractSymbol(event, encodedSym) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const text = decodeURIComponent(encodedSym);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      showToast(`Copied "${text}" to clipboard!`, 'success');
    }).catch(() => {
      _fallbackCopyText(text);
    });
  } else {
    _fallbackCopyText(text);
  }
}

function _fallbackCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand('copy');
    showToast(`Copied "${text}" to clipboard!`, 'success');
  } catch (_) {
    showToast(`Contract: ${text}`, 'info');
  }
  document.body.removeChild(ta);
}

function executePairAction(ce_url, pe_url, ce_sym, pe_sym) {
  const cu = fixGrowwUrl(decodeURIComponent(ce_url));
  const pu = fixGrowwUrl(decodeURIComponent(pe_url));
  const cs = decodeURIComponent(ce_sym);
  const ps = decodeURIComponent(pe_sym);

  if (currentBrokerMode === 'groww') {
    const t1 = cu ? window.open(cu, '_blank') : null;
    const t2 = pu ? window.open(pu, '_blank') : null;
    if ((!t1 && cu) || (!t2 && pu)) {
      showToast('Pop-ups blocked — allow pop-ups for TradeX in your browser bar.', 'error');
    } else {
      showToast('Opened CE & PE charts in Groww.', 'success');
    }
  } else {
    // Copy exact contract tickers to clipboard so user can instantly paste into Kite search
    const symbols = `${cs} ${ps}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(symbols).catch(() => {});
    }
    window.open('https://kite.zerodha.com/', '_blank');
    showToast(`Copied "${symbols}" to clipboard! Paste into Kite search.`, 'success');
  }
}

// Keep legacy references working
function openPair(c, p) { executePairAction(c, p, c, p); }
function openZerodha(c, p) {
  const cs = decodeURIComponent(c), ps = decodeURIComponent(p);
  window.open('https://kite.zerodha.com/', '_blank');
  showToast(`Search Kite for: ${cs} and ${ps}`, 'info');
}

// Open a single contract in Groww (from Options Chain price click)
function openInGroww(url) {
  const fixed = fixGrowwUrl(url);
  if (!fixed) { showToast('Groww link not available for this contract.', 'error'); return; }
  const t = window.open(fixed, '_blank');
  if (!t) showToast('Pop-ups blocked — allow pop-ups for TradeX.', 'error');
}

// ==========================================================================
// Live Option Chain Matrix (3-Column Layout: Call (CE) | Strike | Put (PE))
// Features:
// 1. Live dotted line with centered real-time price & change:
//    ----------------[ 74,123.45 | -778.35 (-1.04%) ]-----------------
// 2. Hover synchronization: hovering any recommended pair highlights CE & PE
// 3. Unconstrained scrolling: user can scroll freely; auto-re-centers after
//    1 hour of scroll inactivity or via the [🎯 Center ATM] button.
// ==========================================================================
let lastUserScrollTime = 0;
let userHasScrolled = false;
let recenterTimer = null;
let isProgrammaticScroll = false;

function formatOi(oi) {
  const n = Number(oi);
  if (!n || isNaN(n)) return '';
  if (n >= 10000000) return (n / 10000000).toFixed(2) + 'Cr';
  if (n >= 100000) return (n / 100000).toFixed(1) + 'L';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function initChainScrollListener() {
  const container = document.getElementById('chainTableContainer');
  if (!container || container._scrollListenerAttached) return;
  container._scrollListenerAttached = true;

  container.addEventListener('scroll', () => {
    if (isProgrammaticScroll) return;

    lastUserScrollTime = Date.now();
    userHasScrolled = true;

    // Clear any previous recenter timer
    if (recenterTimer) clearTimeout(recenterTimer);

    // Re-center automatically only after 1 hour of scroll inactivity
    recenterTimer = setTimeout(() => {
      userHasScrolled = false;
      scrollToSpotLine(true);
      showToast('Live Option Chain re-centered to market price.', 'info');
    }, 60 * 60 * 1000);
  }, { passive: true });
}

function scrollToSpotLine(smooth = true) {
  const container = document.getElementById('chainTableContainer');
  const target = document.getElementById('chain-spot-line-row') || document.getElementById('chain-atm-row');
  if (container && target) {
    isProgrammaticScroll = true;
    const rowTop = target.offsetTop;
    const rowHeight = target.offsetHeight;
    const containerHeight = container.clientHeight;
    const targetScroll = Math.max(0, rowTop - (containerHeight / 2) + (rowHeight / 2));
    container.scrollTo({
      top: targetScroll,
      behavior: smooth ? 'smooth' : 'auto'
    });
    setTimeout(() => { isProgrammaticScroll = false; }, 650);
  }
}

function scrollToAtmStrike(smooth = true) {
  // Manual button click immediately resets the user scroll timer and re-centers
  userHasScrolled = false;
  lastUserScrollTime = 0;
  if (recenterTimer) clearTimeout(recenterTimer);
  scrollToSpotLine(smooth);
}

let chainScrollAnimTimer = null;
let chainHoverRecenterTimer = null;
window.activeSelectedPair = null;

function updateChainBadge(ceStrike, peStrike) {
  const badge = document.getElementById('chainPairSpanBadge');
  if (!badge) return;
  if (ceStrike && peStrike) {
    badge.textContent = `🎯 Focus: ${ceStrike} CE & ${peStrike} PE`;
    badge.style.display = 'inline-block';
  } else {
    badge.style.display = 'none';
  }
}

function scrollChainToTarget(element, smooth = true) {
  const container = document.getElementById('chainTableContainer');
  if (!container || !element) return;
  if (chainHoverRecenterTimer) clearTimeout(chainHoverRecenterTimer);
  isProgrammaticScroll = true;
  const elTop = element.offsetTop;
  const elHeight = element.offsetHeight;
  const containerHeight = container.clientHeight;
  const targetScroll = Math.max(0, elTop - (containerHeight / 2) + (elHeight / 2));
  container.scrollTo({
    top: targetScroll,
    behavior: smooth ? 'smooth' : 'auto'
  });
  if (chainScrollAnimTimer) clearTimeout(chainScrollAnimTimer);
  chainScrollAnimTimer = setTimeout(() => { isProgrammaticScroll = false; }, 350);
}

function adjustChainBoxForPair(ceStrike, peStrike, isSelection = false) {
  const container = document.getElementById('chainTableContainer');
  if (!container) return;

  clearChainStrikeHighlights();
  updateChainBadge(ceStrike, peStrike);

  const ceRow = document.querySelector(`#chainRows tr[data-strike="${ceStrike}"]`);
  const peRow = document.querySelector(`#chainRows tr[data-strike="${peStrike}"]`);

  if (ceRow) {
    const ceTd = ceRow.querySelector('td.chain-ce-cell');
    if (ceTd) ceTd.classList.add('cell-highlight-ce');
  }
  if (peRow) {
    const peTd = peRow.querySelector('td.chain-pe-cell');
    if (peTd) peTd.classList.add('cell-highlight-pe');
  }

  if (ceRow && peRow) {
    const top1 = ceRow.offsetTop;
    const top2 = peRow.offsetTop;
    const h1 = ceRow.offsetHeight;
    const h2 = peRow.offsetHeight;
    const minTop = Math.min(top1, top2);
    const maxBottom = Math.max(top1 + h1, top2 + h2);
    const spanHeight = maxBottom - minTop;

    // Dynamically increase option chain box height so BOTH CE and PE strikes fit in full view
    const neededBoxHeight = Math.min(1080, Math.max(620, Math.ceil(spanHeight + 110)));
    container.style.maxHeight = `${neededBoxHeight}px`;

    isProgrammaticScroll = true;
    const midPoint = (minTop + maxBottom) / 2;
    const targetScroll = Math.max(0, midPoint - (neededBoxHeight / 2));
    container.scrollTo({
      top: targetScroll,
      behavior: 'smooth'
    });
    if (chainScrollAnimTimer) clearTimeout(chainScrollAnimTimer);
    chainScrollAnimTimer = setTimeout(() => { isProgrammaticScroll = false; }, 350);
  } else if (ceRow || peRow) {
    const row = ceRow || peRow;
    scrollChainToTarget(row, true);
  }
}

function selectPairRow(ceStrike, peStrike, rowEl) {
  if (window.activeSelectedPair && window.activeSelectedPair.ce === ceStrike && window.activeSelectedPair.pe === peStrike) {
    // Deselect if clicking the same pair again
    window.activeSelectedPair = null;
    document.querySelectorAll('#pairRows tr.pair-row-selected').forEach(r => r.classList.remove('pair-row-selected'));
    clearChainStrikeHighlights();
    updateChainBadge(null, null);
    const container = document.getElementById('chainTableContainer');
    if (container) container.style.maxHeight = '620px';
    scrollToSpotLine(true);
    return;
  }

  window.activeSelectedPair = { ce: ceStrike, pe: peStrike };
  document.querySelectorAll('#pairRows tr.pair-row-selected').forEach(r => r.classList.remove('pair-row-selected'));
  if (rowEl) rowEl.classList.add('pair-row-selected');

  adjustChainBoxForPair(ceStrike, peStrike, true);
}

function highlightSingleSide(side, strike) {
  clearChainStrikeHighlights();
  const row = document.querySelector(`#chainRows tr[data-strike="${strike}"]`);
  if (!row) return;
  if (side === 'CE') {
    const ceTd = row.querySelector('td.chain-ce-cell');
    if (ceTd) ceTd.classList.add('cell-highlight-ce');
  } else if (side === 'PE') {
    const peTd = row.querySelector('td.chain-pe-cell');
    if (peTd) peTd.classList.add('cell-highlight-pe');
  }
  scrollChainToTarget(row, true);
}

function highlightChainStrikes(ceStrike, peStrike) {
  adjustChainBoxForPair(ceStrike, peStrike, false);
}

function clearChainStrikeHighlights() {
  document.querySelectorAll('#chainRows td.cell-highlight-ce').forEach(el => el.classList.remove('cell-highlight-ce'));
  document.querySelectorAll('#chainRows td.cell-highlight-pe').forEach(el => el.classList.remove('cell-highlight-pe'));
}

function onPairMouseLeave() {
  if (window.activeSelectedPair) {
    adjustChainBoxForPair(window.activeSelectedPair.ce, window.activeSelectedPair.pe, true);
    return;
  }
  clearChainStrikeHighlights();
  updateChainBadge(null, null);
  const container = document.getElementById('chainTableContainer');
  if (container) {
    container.style.maxHeight = '620px';
  }
  if (chainHoverRecenterTimer) clearTimeout(chainHoverRecenterTimer);
  chainHoverRecenterTimer = setTimeout(() => {
    if (!userHasScrolled && !window.activeSelectedPair) {
      scrollToSpotLine(true);
    }
  }, 1200);
}

function filterOptionChain() {
  const input = document.getElementById('chainSearch');
  currentFilterStrike = input ? input.value.trim().toLowerCase() : '';
  renderOptionsChain();
}

function renderOptionsChain() {
  const tbody = document.getElementById('chainRows');
  if (!tbody) return;
  if (!tradeXWorkloads.sections.terminal) {
    tbody.innerHTML = '<tr><td colspan="3" class="workload-disabled-cell">Terminal &amp; Pairs is paused in Data Workloads.</td></tr>';
    return;
  }

  const name = getSelectedPairIndex();
  if (!name) {
    tbody.innerHTML = '<tr><td colspan="3" class="workload-disabled-cell">Turn on a market in Data Workloads to load its option chain.</td></tr>';
    return;
  }
  const rows = latestState?.rows || [];
  const idxConfig = (cfg.indices || []).find(item => item.name === name) || { name };
  const quote = Number(latestState?.underlying_prices?.[name] || 0);
  const details = latestState?.underlying_details?.[name] || {};

  let filtered = rows.filter(r => r.index === name);
  if (currentFilterStrike) {
    filtered = filtered.filter(r => String(r.strike).includes(currentFilterStrike));
  }

  // Sort by numeric strike ascending
  filtered.sort((a, b) => Number(a.strike) - Number(b.strike));

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="3" style="text-align: center; padding: 24px; color: var(--text-muted);">No option contracts found for ${esc(name)}. Fetching latest available data…</td></tr>`;
    return;
  }

  // Find nearest strike to the underlying spot quote (ATM Strike)
  let atmStrike = null;
  let minDiff = Infinity;
  for (const r of filtered) {
    const s = Number(r.strike);
    if (s > 0) {
      const diff = Math.abs(s - quote);
      if (diff < minDiff) {
        minDiff = diff;
        atmStrike = s;
      }
    }
  }

  // Only slice if rows exceed 25 contracts to avoid cutting off edge strikes
  if (atmStrike !== null && !currentFilterStrike && filtered.length > 25) {
    const atmIndex = filtered.findIndex(r => Number(r.strike) === atmStrike);
    if (atmIndex !== -1) {
      const start = Math.max(0, atmIndex - 10);
      const end = Math.min(filtered.length, atmIndex + 11);
      filtered = filtered.slice(start, end);
    }
  }

  // Fast signature check: if quotes, spot price, and contracts haven't changed, skip DOM re-render
  const chainSig = `${name}_${quote}_${details.day_change}_${filtered.map(r => `${r.strike}:${r.call}:${r.put}:${r.call_oi}:${r.put_oi}`).join(';')}`;
  if (tbody.dataset.renderedSig === chainSig) {
    return;
  }

  // Build live dotted spot price divider row
  const dayChange = Number(details.day_change || 0);
  const dayChangePerc = Number(details.day_change_perc || 0);
  const isPositive = dayChange >= 0;
  const changeClass = isPositive ? 'positive' : 'negative';
  const changeSign = isPositive ? '+' : '';
  const changeText = `${changeSign}${dayChange.toFixed(2)} (${changeSign}${dayChangePerc.toFixed(2)}%)`;
  const spotFormatted = quote.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const spotLineHtml = `
    <tr id="chain-spot-line-row" class="spot-divider-tr">
      <td colspan="3" class="spot-divider-td">
        <div class="spot-divider-wrapper">
          <div class="spot-line left ${changeClass}"></div>
          <div class="spot-price-pill ${changeClass}">
            <span class="spot-price-num">₹${spotFormatted}</span>
            <span class="spot-price-sep">|</span>
            <span class="spot-price-change">${changeText}</span>
          </div>
          <div class="spot-line right ${changeClass}"></div>
        </div>
      </td>
    </tr>
  `;

  const htmlRows = [];
  let spotLineInserted = false;

  for (let i = 0; i < filtered.length; i++) {
    const r = filtered[i];
    const strike = Number(r.strike);

    // Insert the live dotted line where the market spot price sits between strikes
    if (!spotLineInserted && quote > 0 && strike > quote && !currentFilterStrike) {
      htmlRows.push(spotLineHtml);
      spotLineInserted = true;
    }

    const isAtm = (strike === atmStrike);
    const callPrice = r.call ? `₹${parseFloat(r.call).toFixed(2)}` : '—';
    const putPrice = r.put ? `₹${parseFloat(r.put).toFixed(2)}` : '—';
    const callOi = r.call_oi ? `<span style="font-size: 10px; color: var(--text-dim); display: block; font-family: sans-serif;">OI: ${formatOi(r.call_oi)}</span>` : '';
    const putOi = r.put_oi ? `<span style="font-size: 10px; color: var(--text-dim); display: block; font-family: sans-serif;">OI: ${formatOi(r.put_oi)}</span>` : '';

    const ceUrl = fixGrowwUrl(r.groww_ce_url || r.chart_urls?.CE || makeGrowUrl(idxConfig, r.expiry, strike, 'CE', rows));
    const peUrl = fixGrowwUrl(r.groww_pe_url || r.chart_urls?.PE || makeGrowUrl(idxConfig, r.expiry, strike, 'PE', rows));
    const lotSize = Number(latestState?.market_lot_sizes?.[name] || idxConfig.lot_size) || (name.toUpperCase() === 'SENSEX' ? 20 : (name.toUpperCase() === 'GOLDM' ? 100 : (name.toUpperCase() === 'SILVERM' ? 5 : (name.toUpperCase() === 'CRUDEOILM' ? 10 : 65))));
    const ceAction = Number(r.call) > 0 ? `onclick="openQuickTradeEntry('${encodeURIComponent(name)}','${encodeURIComponent(r.expiry || '')}',${strike},'CE',${Number(r.call)},${lotSize},'${encodeURIComponent(ceUrl)}')"` : '';
    const peAction = Number(r.put) > 0 ? `onclick="openQuickTradeEntry('${encodeURIComponent(name)}','${encodeURIComponent(r.expiry || '')}',${strike},'PE',${Number(r.put)},${lotSize},'${encodeURIComponent(peUrl)}')"` : '';

    htmlRows.push(`
      <tr data-strike="${strike}" class="${isAtm ? 'atm-row' : ''}" ${isAtm ? 'id="chain-atm-row"' : ''}>
        <!-- 1. Call (CE) — click price to open a quick paper-trade ticket -->
        <td class="chain-ce-cell" style="text-align: right; padding-right: 18px; cursor: pointer;"
            ${ceAction}
            title="Click to open a quick paper-trade ticket">
          ${r.call ? `
          <span class="call-val chain-price-link"
            style="font-size: 13px; font-weight: 700; font-family: 'JetBrains Mono', monospace; border-bottom: 1px dashed rgba(0,210,144,0.5); padding-bottom: 1px;">
            ₹${parseFloat(r.call).toFixed(2)}
          </span>` : '<span style="color: var(--text-dim);">—</span>'}
          ${r.call ? `<a class="chain-groww-mini" href="${esc(ceUrl)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" title="Open contract chart on Groww">↗ Groww</a>` : ''}
          ${callOi}
        </td>

        <!-- 2. Strike — never highlighted directly -->
        <td style="text-align: center; font-family: 'JetBrains Mono', monospace;">
          <span class="strike-val" style="font-size: 14px; font-weight: 800; ${isAtm ? 'color: #fbbf24;' : ''}">${esc(r.strike)}</span>
          ${isAtm ? '<span class="atm-badge" style="margin-left: 6px;">ATM</span>' : ''}
        </td>

        <!-- 3. Put (PE) — click price to open a quick paper-trade ticket -->
        <td class="chain-pe-cell" style="text-align: left; padding-left: 18px; cursor: pointer;"
            ${peAction}
            title="Click to open a quick paper-trade ticket">
          ${r.put ? `
          <span class="put-val chain-price-link"
            style="font-size: 13px; font-weight: 700; font-family: 'JetBrains Mono', monospace; border-bottom: 1px dashed rgba(255,75,75,0.5); padding-bottom: 1px;">
            ₹${parseFloat(r.put).toFixed(2)}
          </span>` : '<span style="color: var(--text-dim);">—</span>'}
          ${r.put ? `<a class="chain-groww-mini" href="${esc(peUrl)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()" title="Open contract chart on Groww">↗ Groww</a>` : ''}
          ${putOi}
        </td>
      </tr>
    `);
  }

  // If spot is above all strikes in the list, place line at the bottom
  if (!spotLineInserted && quote > 0 && !currentFilterStrike) {
    htmlRows.push(spotLineHtml);
  }

  tbody.innerHTML = htmlRows.join('');
  tbody.dataset.renderedSig = chainSig;

  // Setup scroll listener
  initChainScrollListener();

  // If a recommended pair is actively selected, keep option chain focused and sized to that pair
  if (window.activeSelectedPair) {
    requestAnimationFrame(() => {
      adjustChainBoxForPair(window.activeSelectedPair.ce, window.activeSelectedPair.pe, true);
    });
  } else {
    // Scroll to spot line on initial load or after 1-hour user scroll inactivity
    const timeSinceLastScroll = Date.now() - lastUserScrollTime;
    if (!userHasScrolled || timeSinceLastScroll >= 60 * 60 * 1000) {
      requestAnimationFrame(() => {
        scrollToSpotLine(userHasScrolled);
      });
    }
  }
}

// ==========================================================================
let quickTradeSelection = null;

function openQuickTradeEntry(encodedIndex, encodedExpiry, strike, side, livePrice, lotSize, encodedChartUrl) {
  const index = decodeURIComponent(encodedIndex);
  const expiry = decodeURIComponent(encodedExpiry || '');
  const price = Number(livePrice);
  const unitsPerLot = Number(lotSize) || pnlLotSize({ index });
  if (!(price > 0)) return showToast('A valid option price is not available for quick entry.', 'error');
  quickTradeSelection = { index, expiry, strike: Number(strike), side, livePrice: price, lotSize: unitsPerLot, chartUrl: decodeURIComponent(encodedChartUrl || '') };
  document.getElementById('quickTradeContractLabel').textContent = `${index} · ${expiry || 'Latest expiry'} · ${Number(strike).toLocaleString()} ${side}`;
  document.getElementById('quickTradeLivePrice').textContent = `₹${price.toFixed(2)}`;
  document.getElementById('quickTradeEntryPrice').value = price.toFixed(2);
  document.getElementById('quickTradeLots').value = '1';
  document.getElementById('quickTradeLotInfo').textContent = `1 lot = ${unitsPerLot.toLocaleString()} units`;
  const chart = document.getElementById('quickTradeGrowwLink');
  if (chart) { chart.href = quickTradeSelection.chartUrl || '#'; chart.style.display = quickTradeSelection.chartUrl ? 'inline-block' : 'none'; }
  document.getElementById('quickTradeError').textContent = '';
  document.getElementById('quickTradeModal').classList.add('open');
  updateQuickTradeEstimate();
}

function closeQuickTradeEntry() {
  document.getElementById('quickTradeModal').classList.remove('open');
  quickTradeSelection = null;
}

function stepQuickTradeLots(delta) {
  const input = document.getElementById('quickTradeLots');
  if (!input) return;
  input.value = String(Math.max(1, (Number(input.value) || 1) + delta));
  updateQuickTradeEstimate();
}

function updateQuickTradeEstimate() {
  if (!quickTradeSelection) return;
  const price = Number(document.getElementById('quickTradeEntryPrice').value) || 0;
  const lots = Math.max(0, Math.floor(Number(document.getElementById('quickTradeLots').value) || 0));
  const required = price * lots * quickTradeSelection.lotSize;
  const available = getMarketPaperAvailableBalance(quickTradeSelection.index);
  document.getElementById('quickTradeRequired').textContent = `₹${formatMoney(required)}`;
  document.getElementById('quickTradeAvailable').textContent = `${available < 0 ? '−' : ''}₹${formatMoney(Math.abs(available))}`;
  document.getElementById('quickTradeLots').max = String(Math.max(1, Math.floor(Math.max(0, available) / Math.max(0.01, price * quickTradeSelection.lotSize))));
  document.getElementById('quickTradeAddButton').disabled = !(price > 0 && lots > 0 && required <= available + 0.005);
  document.getElementById('quickTradeError').textContent = required > available + 0.005
    ? `This quantity needs ₹${formatMoney(required)}; available to trade is ₹${formatMoney(Math.max(0, available))}.` : '';
}

async function submitQuickTradeToPnl() {
  const selection = quickTradeSelection;
  if (!selection) return;
  const entryPrice = Number(document.getElementById('quickTradeEntryPrice').value);
  const lots = Math.floor(Number(document.getElementById('quickTradeLots').value));
  const investment = entryPrice * lots * selection.lotSize;
  if (!(entryPrice > 0) || !(lots > 0) || investment > getMarketPaperAvailableBalance(selection.index) + 0.005) return updateQuickTradeEstimate();
  const entrySpot = snapshotUnderlyingSpot(selection.index);
  const position = {
    id: Date.now() + Math.floor(Math.random() * 1000), opened_at: new Date().toISOString(),
    index: selection.index, expiry: selection.expiry, isPack: true,
    strategy: `Quick ${selection.side} Entry`, lot_size: selection.lotSize,
    spot: entrySpot, entry_spot: entrySpot, target: 0, alerted: false, history: [],
    legs: [{ key: selection.side, label: selection.side === 'CE' ? 'Call' : 'Put', strike: selection.strike,
      type: selection.side, moneyness: 'QUICK ENTRY', entryPrice, lots, invested: investment, groww_url: selection.chartUrl }]
  };
  try {
    await reservePaperPosition(position);
  } catch (error) {
    showToast(`Could not enter paper trade: ${error.message}`, 'error');
    return;
  }
  pnlPositions.push(position);
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  const label = `${selection.index} ${selection.strike} ${selection.side}`;
  logActivity(`Paper trade entered: ${label}, ${lots} lot${lots === 1 ? '' : 's'}.`);
  closeQuickTradeEntry();
  renderPnl();
  renderPairs();
  showPageTab('pnl');
  showToast(`Added ${label} × ${lots} lot${lots === 1 ? '' : 's'} to Position & P&L as a paper trade.`, 'success');
}

// PnL & Portfolio Tracker
// ==========================================================================
let pnlPositions = JSON.parse(localStorage.getItem('tradex.pnlPositions') || '[]');
let closedPnlTrades = [];
let activePnlMarket = localStorage.getItem('tradex.pnlMarket') || 'ALL';
let syncedOpenPositionIds = new Set();
let storedOpenPositionsReconciled = false;
const safeExitBusyPositions = new Set();
let pnlLastMarketSignature = '';
let pnlScrollRefreshTimer = null;
let pnlChainScrollPauseUntil = 0;
const pnlFullChainCache = new Map();
const pnlFullChainLoading = new Set();
const PNL_CHAIN_RECENTER_COOLDOWN_MS = 60 * 60 * 1000;

function enabledPnlMarkets() {
  const configured = (cfg.indices || []).filter(item => isInstrumentActive(item.name));
  return configured.map(item => ({
    key: String(item.name).toUpperCase(),
    label: item.display_name || item.name
  }));
}

function pnlScopeMatches(positionOrTrade) {
  const position = positionOrTrade?.position || positionOrTrade || {};
  const market = String(position.index || '').toUpperCase();
  if (activePnlMarket === 'ALL') return enabledPnlMarkets().some(item => item.key === market);
  return market === activePnlMarket;
}

function renderPnlMarketTabs() {
  const host = document.getElementById('pnlMarketTabs');
  if (!host) return;
  const markets = enabledPnlMarkets();
  if (activePnlMarket !== 'ALL' && !markets.some(item => item.key === activePnlMarket)) {
    activePnlMarket = 'ALL';
    localStorage.setItem('tradex.pnlMarket', activePnlMarket);
  }
  const tabs = [{ key: 'ALL', label: 'Overall' }, ...markets];
  host.innerHTML = tabs.map(tab => {
    const openCount = pnlPositions.filter(position => {
      const marketMatches = tab.key === 'ALL'
        ? markets.some(item => item.key === String(position.index || '').toUpperCase())
        : String(position.index || '').toUpperCase() === tab.key;
      return marketMatches;
    }).length;
    const closedCount = closedPnlTrades.filter(trade => {
      const market = String(trade.position?.index || '').toUpperCase();
      return tab.key === 'ALL' ? markets.some(item => item.key === market) : market === tab.key;
    }).length;
    return `<button type="button" class="pnl-market-tab ${activePnlMarket === tab.key ? 'active' : ''}"
      role="tab" aria-selected="${activePnlMarket === tab.key}" onclick="selectPnlMarket('${esc(tab.key)}')">
      <span>${esc(tab.label)}</span><span class="pnl-market-tab-count">${openCount} open · ${closedCount} closed</span>
    </button>`;
  }).join('');
}

function selectPnlMarket(market) {
  activePnlMarket = market;
  localStorage.setItem('tradex.pnlMarket', market);
  renderPnlMarketTabs();
  renderPnl(true);
  renderClosedTrades();
}

function applyWalletBalanceSnapshot(settings) {
  if (!settings || typeof settings !== 'object') return;
  walletSettings = settings;
  const total = Number(settings.main_balance);
  if (Number.isFinite(total)) paperAccountBalance = Math.max(0, total);
  updateTerminalBalanceDisplay();
}

async function reservePaperPosition(position) {
  const result = await api('/api/trades/open', { position });
  applyWalletBalanceSnapshot(result.wallet_settings);
  syncedOpenPositionIds.add(String(position.id));
  return result;
}

async function syncStoredOpenPositions() {
  if (storedOpenPositionsReconciled) return;
  storedOpenPositionsReconciled = true;
  const candidates = pnlPositions.filter(position => !syncedOpenPositionIds.has(String(position.id)));
  for (const position of candidates) {
    const positionId = String(position.id);
    syncedOpenPositionIds.add(positionId);
    try {
      await reservePaperPosition(position);
    } catch (error) {
      console.warn(`Could not synchronize saved ${position.index || ''} position ${positionId}:`, error);
    }
  }
}

function updatePositionPnlExtremes(position, currentPnl) {
  const current = Number(currentPnl);
  if (!Number.isFinite(current)) {
    return { changed: false, maxProfit: Number(position.max_profit_achieved) || 0, maxDrawdown: Number(position.max_drawdown) || 0 };
  }
  const previousProfit = Math.max(0, Number(position.max_profit_achieved) || 0);
  const hasLossMetric = position.max_drawdown_definition === 'max-loss';
  const previousDrawdown = hasLossMetric ? Math.max(0, Number(position.max_drawdown) || 0) : 0;
  const maxProfit = Math.max(previousProfit, current, 0);
  const maxDrawdown = Math.max(previousDrawdown, -current, 0);
  const changed = !hasLossMetric || Math.abs(maxProfit - previousProfit) >= 0.005 || Math.abs(maxDrawdown - previousDrawdown) >= 0.005;
  if (changed) {
    position.max_profit_achieved = maxProfit;
    position.max_drawdown = maxDrawdown;
    position.max_drawdown_definition = 'max-loss';
  }
  return { changed, maxProfit, maxDrawdown };
}

function positionExtremesHtml(maxProfit, maxDrawdown) {
  return `<div class="position-pnl-extremes" aria-label="Observed open-trade profit and drawdown">
    <div title="Highest unrealized P&amp;L observed since this tracker started"><span>Max profit achieved</span><strong class="positive">+₹${formatMoney(Math.max(0, Number(maxProfit) || 0))}</strong></div>
    <div title="Largest unrealized loss observed since this tracker started"><span>Max drawdown</span><strong class="negative">−₹${formatMoney(Math.max(0, Number(maxDrawdown) || 0))}</strong></div>
  </div>`;
}

function pnlNumber(v) {
  const n = Number(String(v ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function pnlFullChainKey(position) {
  return `${String(position.index || '').toUpperCase()}|${String(position.expiry || '')}`;
}

function pnlQuoteIsLive(observedAt = '') {
  if (latestState?.enabled !== true) return false;
  const updatedAt = Date.parse(observedAt || latestState?.last_update || '');
  const maxAgeMs = Math.max(5_000, (Number(cfg?.refresh_seconds) || 1) * 3_000);
  return Number.isFinite(updatedAt) && Date.now() - updatedAt <= maxAgeMs;
}

function pnlQuoteTimestamp(position, row) {
  const cache = pnlFullChainCache.get(pnlFullChainKey(position));
  if (cache?.rows?.includes(row)) return cache.lastUpdate || row.snapshot_time || '';
  return latestState?.last_update || row?.snapshot_time || '';
}

async function ensurePnlFullChain(position) {
  if (!position?.index) return;
  const key = pnlFullChainKey(position);
  const cached = pnlFullChainCache.get(key);
  const currentSnapshot = latestState?.last_update || '';
  const activeRows = (latestState?.rows || []).filter(row => String(row.index || '').toUpperCase() === String(position.index).toUpperCase()
    && (!position.expiry || String(row.expiry) === String(position.expiry)));
  const centerStrike = pnlAtmStrike(position, activeRows);
  const strikeRange = Math.max(1, Number(latestState?.trading_settings?.live_strikes_each_side) || 3);
  if (cached && cached.centerStrike === centerStrike && cached.strikeRange === strikeRange) return;
  if (pnlFullChainLoading.has(key)) return;
  pnlFullChainLoading.add(key);
  try {
    const query = new URLSearchParams({ index: String(position.index), expiry: String(position.expiry || '') });
    const result = await api(`/api/option-chain?${query.toString()}`);
    pnlFullChainCache.set(key, { rows: result.rows || [], lastUpdate: result.last_update || currentSnapshot,
      fullChain: !!result.full_chain, centerStrike, strikeRange });
    renderPnl(false);
  } catch (error) {
    console.warn(`Could not load the full ${position.index} option chain:`, error);
  } finally {
    pnlFullChainLoading.delete(key);
  }
}

function pnlQuote(position, strike, side) {
  if (!strike || strike <= 0) return null;
  const field = side === 'CE' ? 'call' : 'put';
  const posIdx = String(position.index || '').toUpperCase();
  const fullRows = pnlFullChainCache.get(pnlFullChainKey(position))?.rows || [];
  const rows = [...(latestState?.rows || []), ...fullRows];
  const row = rows.find(x => String(x.index || '').toUpperCase() === posIdx
    && (!position.expiry || String(x.expiry) === String(position.expiry))
    && Number(x.strike) === Number(strike)
    && pnlNumber(x[field]) > 0);
  if (row) {
    const observedAt = pnlQuoteTimestamp(position, row);
    return { price: pnlNumber(row[field]), observedAt, source: 'Option chain', live: pnlQuoteIsLive(observedAt) };
  }
  const cache = Object.values(latestState?.last_option_prices || {}).find(x => String(x.index || '').toUpperCase() === posIdx
    && (!position.expiry || String(x.expiry) === String(position.expiry))
    && Number(x.strike) === Number(strike)
    && x.side === side
    && pnlNumber(x.price) > 0);
  const observedAt = cache?.observed_at || '';
  return cache ? { price: pnlNumber(cache.price), observedAt, source: cache.source || 'Last recorded quote', live: pnlQuoteIsLive(observedAt) } : null;
}

function pnlRowQuote(position, row, side) {
  const field = side === 'CE' ? 'call' : 'put';
  const liveRow = (latestState?.rows || []).find(candidate => String(candidate.index || '').toUpperCase() === String(position.index || '').toUpperCase()
    && (!position.expiry || String(candidate.expiry) === String(position.expiry))
    && Number(candidate.strike) === Number(row?.strike)
    && pnlNumber(candidate[field]) > 0);
  if (liveRow) {
    const observedAt = latestState?.last_update || '';
    return { price: pnlNumber(liveRow[field]), live: pnlQuoteIsLive(observedAt), observedAt };
  }
  const price = pnlNumber(row?.[field]);
  if (price > 0) {
    const observedAt = pnlQuoteTimestamp(position, row);
    return { price, live: pnlQuoteIsLive(observedAt), observedAt };
  }
  return pnlQuote(position, Number(row?.strike), side);
}

function pnlMarketSignature(s = latestState) {
  if (!s) return '';
  const rows = (s.rows || []).map(row => [row.index, row.expiry, row.strike, row.call, row.put]);
  const cached = Object.values(s.last_option_prices || {}).map(item => [item.index, item.expiry, item.strike, item.side, item.price, item.observed_at]);
  return JSON.stringify([s.last_update, s.underlying_prices, rows, cached]);
}

function renderPnlFromPoll() {
  if (pnlMarketSignature() === pnlLastMarketSignature) return;
  renderPnl(false);
}

// ==========================================================================
// Position Value & Trajectory Sparkline Graph
// ==========================================================================
function renderPositionSparkline(pts, invested, current, isProfit) {
  let values = (pts && pts.length >= 2) ? [...pts] : [invested, current];
  const minVal = Math.min(...values, invested);
  const maxVal = Math.max(...values, invested);
  const range = (maxVal - minVal) || (invested * 0.05) || 50;

  const w = 320;
  const h = 70;
  const padTop = 10;
  const padBottom = 16;
  const plotH = h - padTop - padBottom;

  const coords = values.map((val, idx) => {
    const x = (idx / (values.length - 1)) * (w - 24) + 12;
    const y = padTop + plotH - ((val - minVal) / range) * plotH;
    return { x, y, val };
  });

  const beY = padTop + plotH - ((invested - minVal) / range) * plotH;
  const strokeColor = isProfit ? '#00d290' : '#ff4b4b';
  const gradId = `pnlGrad_${Math.random().toString(36).substring(2, 9)}`;

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${h} L ${coords[0].x.toFixed(1)} ${h} Z`;
  const lastCoord = coords[coords.length - 1];

  return `
    <div class="pnl-sparkline-box" style="margin: 10px 0 14px; background: rgba(0,0,0,0.25); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 8px 12px; position: relative;">
      <div style="display: flex; justify-content: space-between; align-items: center; font-size: 10px; color: var(--text-dim); margin-bottom: 4px;">
        <span style="font-family: 'JetBrains Mono', monospace;">Break-even: ₹${formatMoney(invested)}</span>
        <span style="color: ${strokeColor}; font-weight: 700; font-family: 'JetBrains Mono', monospace;">Latest: ₹${formatMoney(current)}</span>
      </div>
      <svg viewBox="0 0 ${w} ${h}" style="width: 100%; height: 70px; overflow: visible; display: block;">
        <defs>
          <linearGradient id="${gradId}" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stop-color="${strokeColor}" stop-opacity="0.35" />
            <stop offset="100%" stop-color="${strokeColor}" stop-opacity="0.0" />
          </linearGradient>
        </defs>

        <!-- Break-even dashed reference line -->
        <line x1="8" y1="${beY.toFixed(1)}" x2="${w - 8}" y2="${beY.toFixed(1)}" stroke="rgba(255,255,255,0.22)" stroke-dasharray="3,3" stroke-width="1.2" />

        <!-- Gradient fill under curve -->
        <path d="${areaPath}" fill="url(#${gradId})" />

        <!-- Trend Line -->
        <path d="${linePath}" fill="none" stroke="${strokeColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />

        <!-- Pulsing endpoint dot -->
        <circle cx="${lastCoord.x.toFixed(1)}" cy="${lastCoord.y.toFixed(1)}" r="4" fill="${strokeColor}" />
        <circle cx="${lastCoord.x.toFixed(1)}" cy="${lastCoord.y.toFixed(1)}" r="7" fill="${strokeColor}" opacity="0.35">
          <animate attributeName="r" values="4;8;4" dur="2s" repeatCount="indefinite" />
          <animate attributeName="opacity" values="0.4;0.1;0.4" dur="2s" repeatCount="indefinite" />
        </circle>
      </svg>
    </div>
  `;
}

const pnlChainFilter = {};
function filterPnlChain(posId, val) {
  pnlChainFilter[posId] = (val || '').trim().toLowerCase();
  renderPnl();
}

function pnlLotSize(position) {
  const configured = (cfg.indices || []).find(item => String(item.name).toUpperCase() === String(position.index).toUpperCase());
  return Number(position.lot_size || position.units || latestState?.market_lot_sizes?.[position.index] || configured?.lot_size)
    || (String(position.index).toUpperCase() === 'SENSEX' ? 20 : 65);
}

function pnlLiveSpot(position, allowFallback = true) {
  const name = String(position.index || '').toUpperCase();
  const prices = latestState?.underlying_prices || {};
  const details = latestState?.underlying_details || {};
  const quote = prices[position.index] ?? prices[name] ?? details[position.index] ?? details[name];
  const price = quote && typeof quote === 'object' ? (quote.price ?? quote.ltp ?? quote.value) : quote;
  const liveSpot = pnlNumber(price);
  return liveSpot > 0 ? liveSpot : (allowFallback ? Number(position.spot) || 0 : 0);
}

function pnlAtmStrike(position, rows) {
  const spot = pnlLiveSpot(position);
  if (!(spot > 0)) return Number(position.atm_strike) || 0;
  const candidates = rows.filter(row => Number(row.strike) > 0);
  if (!candidates.length) return Number(position.atm_strike) || 0;
  return Number(candidates.reduce((nearest, row) =>
    Math.abs(Number(row.strike) - spot) < Math.abs(Number(nearest.strike) - spot) ? row : nearest
  ).strike);
}

function legacyPositionAsPack(position) {
  if (position.legs?.length) return position;
  const lotSize = pnlLotSize(position);
  const legs = [
    ...(Number(position.callStrike) > 0 && Number(position.callLots) > 0 ? [{ key: 'CE', label: 'Call', strike: Number(position.callStrike), type: 'CE', moneyness: 'MANUAL', entryPrice: Number(position.callEntry), lots: Number(position.callLots) }] : []),
    ...(Number(position.putStrike) > 0 && Number(position.putLots) > 0 ? [{ key: 'PE', label: 'Put', strike: Number(position.putStrike), type: 'PE', moneyness: 'MANUAL', entryPrice: Number(position.putEntry), lots: Number(position.putLots) }] : [])
  ].map(leg => ({ ...leg, invested: leg.entryPrice * leg.lots * lotSize }));
  return { ...position, isPack: true, lot_size: lotSize, strategy: position.strategy || 'Manual Options Position', legs };
}

function copyPositionSymbol(symbol) {
  const copy = navigator.clipboard?.writeText ? navigator.clipboard.writeText(symbol) : Promise.reject();
  copy.catch(() => _fallbackCopyText(symbol));
  window.open('https://kite.zerodha.com/', '_blank');
  showToast(`Copied ${symbol} for Kite.`, 'success');
}

function openPositionGroww(id) {
  const position = pnlPositions.find(item => String(item.id) === String(id));
  const legs = position?.legs || [];
  const urls = legs.map(leg => leg.groww_url).filter(Boolean);
  if (!urls.length) return showToast('No Groww contract links are saved for this position.', 'warning');
  urls.forEach(url => window.open(fixGrowwUrl(url), '_blank'));
}

function copyPositionSymbols(id) {
  const position = pnlPositions.find(item => String(item.id) === String(id));
  if (!position) return;
  const symbols = (position.legs || []).map(leg => `${position.index} ${leg.strike} ${leg.type}`).join(', ');
  const copy = navigator.clipboard?.writeText ? navigator.clipboard.writeText(symbols) : Promise.reject();
  copy.catch(() => _fallbackCopyText(symbols));
  window.open('https://kite.zerodha.com/', '_blank');
  showToast('Copied position symbols for Kite.', 'success');
}

function renderStrategyPackPanel(p) {
  const lotSize = pnlLotSize(p);
  const liveSpot = pnlLiveSpot(p);
  const entrySpot = Number(p.entry_spot ?? p.spot) || 0;
  let packInvested = 0;
  let packCurrentVal = 0;
  let totalLots = 0;

  // 1. Calculate each leg's live PnL and aggregate pack values
  const legsData = (p.legs || []).map(leg => {
    const quote = pnlQuote(p, leg.strike, leg.type);
    const hasLiveQuote = !!(quote && quote.price > 0);
    const liveLtp = hasLiveQuote ? quote.price : leg.entryPrice;
    const legInvest = leg.invested || (leg.entryPrice * leg.lots * lotSize);
    const legVal = liveLtp * leg.lots * lotSize;
    const legPnl = legVal - legInvest;
    const legPct = legInvest > 0 ? (legPnl / legInvest * 100) : 0;

    packInvested += legInvest;
    packCurrentVal += legVal;
    totalLots += leg.lots;

    return {
      ...leg,
      liveLtp,
      hasLiveQuote,
      quoteSource: quote?.source || '',
      quoteObservedAt: quote?.observedAt || '',
      legInvest,
      legVal,
      legPnl,
      legPct
    };
  });

  // Sort legs by strike ascending so display order is −40 → −20 → +20 → +40
  legsData.sort((a, b) => Number(a.strike) - Number(b.strike));

  const overallPnl = packCurrentVal - packInvested;
  const overallPct = packInvested > 0 ? (overallPnl / packInvested * 100) : 0;
  const pnlExtremes = updatePositionPnlExtremes(p, overallPnl);
  const pnlExtremesHtml = positionExtremesHtml(pnlExtremes.maxProfit, pnlExtremes.maxDrawdown);

  // Maintain sparkline history
  if (!Array.isArray(p.history)) p.history = [];
  const now = Date.now();
  const lastPoint = p.history[p.history.length - 1];
  if (!lastPoint || now - lastPoint.t >= 4000 || Math.abs(lastPoint.v - packCurrentVal) > 0.5) {
    p.history.push({ t: now, v: packCurrentVal });
    if (p.history.length > 40) p.history.shift();
  }

  const hit = p.target > 0 && packCurrentVal >= p.target;
  // Never trigger a limit from entry-price fallbacks: every leg must have a
  // current quote, otherwise a stale/partial chain can cause a false exit.
  if (legsData.length && legsData.every(leg => leg.hasLiveQuote
      && pnlQuoteIsLive(leg.quoteObservedAt))) {
    maybeTriggerSafeExit(p, overallPnl);
  }
  const progressPct = p.target > 0 ? Math.min(100, Math.round((packCurrentVal / p.target) * 100)) : 0;
  const sparklineHtml = renderPositionSparkline(p.history.map(x => x.v), packInvested, packCurrentVal, overallPnl >= 0);

  const legCount = legsData.length;
  const legCountLabel = `${legCount}-Leg`;

  // 2. Build Left Side: Position Legs Breakdown
  const legsHtml = legsData.map(l => {
    const isCall = l.type === 'CE';
    const isCommodityPosition = (cfg.indices || []).find(item => String(item.name).toUpperCase() === String(p.index).toUpperCase())?.category === 'commodity';
    const kiteSym = `${p.index} ${l.strike} ${l.type}`;
    const indexConfig = (cfg.indices || []).find(item => String(item.name).toUpperCase() === String(p.index).toUpperCase());
    const baseUrl = String(indexConfig?.url || 'https://groww.in/options/nifty').split('?')[0];
    const growwUrl = l.groww_url ? fixGrowwUrl(l.groww_url) : `${baseUrl}${p.expiry ? `?expiry=${encodeURIComponent(p.expiry)}` : ''}`;

    return `
      <div style="background: rgba(18, 28, 48, 0.65); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; transition: border-color 0.2s;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-weight: 800; font-size: 14px; color: #fff;">${esc(l.label)}</span>
            <span class="${isCall ? 'call-val' : 'put-val'}" style="font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; background: ${isCall ? 'rgba(16, 185, 129, 0.15)' : 'rgba(244, 63, 94, 0.15)'}; border: 1px solid ${isCall ? 'rgba(16, 185, 129, 0.3)' : 'rgba(244, 63, 94, 0.3)'};">
              ${l.strike} ${l.type}
            </span>
            <span style="font-size: 10px; color: var(--text-dim); text-transform: uppercase;">[${esc(l.moneyness || 'ATM')}]</span>
          </div>
          <div style="text-align: right;">
            <span class="${l.legPnl >= 0 ? 'call-val' : 'put-val'}" style="font-size: 15px; font-weight: 800; font-family: 'JetBrains Mono', monospace;">
              ${l.legPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(l.legPnl))}
            </span>
            <span style="font-size: 11px; font-weight: 700; color: ${l.legPnl >= 0 ? 'var(--call-light)' : 'var(--put-light)'}; margin-left: 4px;">
              (${l.legPnl >= 0 ? '+' : ''}${l.legPct.toFixed(1)}%)
            </span>
          </div>
        </div>

        <div style="display: flex; justify-content: space-between; font-size: 12px; color: var(--text-muted); margin-bottom: 6px;">
          <div>
            <span>Entry: <strong>₹${l.entryPrice.toFixed(2)}</strong></span>
            <span style="margin: 0 4px;">→</span>
            <span>${l.hasLiveQuote ? 'Live LTP' : (l.quoteSource ? 'Last known' : 'LTP unavailable')}: <strong title="${esc(l.quoteObservedAt)}" style="color: ${isCall ? 'var(--call-light)' : 'var(--put-light)'};">${l.hasLiveQuote || l.quoteSource ? `₹${l.liveLtp.toFixed(2)}` : '—'}</strong></span>
          </div>
          <div>
            <span>${l.lots} lot${l.lots > 1 ? 's' : ''} (${isCommodityPosition ? `${(l.lots * lotSize).toLocaleString()}× premium` : `${(l.lots * lotSize).toLocaleString()} units`})</span>
          </div>
        </div>

        <div class="pnl-strike-underlying-move" style="color:${liveSpot - Number(l.strike) >= 0 ? '#10b981' : '#f43f5e'};">
          ${liveSpot > 0 ? `Spot − strike: ${liveSpot - Number(l.strike) > 0 ? '+' : liveSpot - Number(l.strike) < 0 ? '−' : ''}₹${formatMoney(Math.abs(liveSpot - Number(l.strike)))} (${(liveSpot - Number(l.strike)) > 0 ? '+' : ''}${((liveSpot - Number(l.strike)) / Number(l.strike) * 100).toFixed(2)}%)` : 'Spot − strike: —'}
        </div>

        <div style="display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: var(--text-dim); border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 6px;">
          <div>Invested: <strong>₹${formatMoney(l.legInvest)}</strong> · Value: <strong style="color: #fff;">₹${formatMoney(l.legVal)}</strong></div>
          <div style="display: flex; gap: 6px;">
            <a href="${growwUrl}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-sm" style="font-size: 10px; padding: 2px 7px;">🚀 Groww</a>
            <button type="button" class="btn btn-outline btn-sm" onclick="copyPositionSymbol('${esc(kiteSym)}')" style="font-size: 10px; padding: 2px 7px;">🪁 Kite</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  // 3. Build Right Side: Live Option Chain Matrix reflecting invested strikes and PnL
  ensurePnlFullChain(p);
  const fullChain = pnlFullChainCache.get(pnlFullChainKey(p));
  let chainRows = (fullChain?.rows ?? (latestState?.rows || []).filter(r => String(r.index).toUpperCase() === String(p.index).toUpperCase() && (!p.expiry || String(r.expiry) === String(p.expiry)))).slice();
  const liveAtmStrike = pnlAtmStrike(p, chainRows);
  const hasLiveChainRows = chainRows.length > 0;
  const spotDetails = latestState?.underlying_details?.[p.index]
    || latestState?.underlying_details?.[String(p.index || '').toUpperCase()] || {};
  const spotDayChangeRaw = Number(spotDetails.day_change);
  const spotDayChangePercRaw = Number(spotDetails.day_change_perc);
  const spotDayChange = Number.isFinite(spotDayChangeRaw) ? spotDayChangeRaw : 0;
  const spotDayChangePerc = Number.isFinite(spotDayChangePercRaw) ? spotDayChangePercRaw : 0;
  const spotIsLive = pnlQuoteIsLive(spotDetails.updated_at || '');
  const spotChangeSign = spotDayChange > 0 ? '+' : '';
  const spotChangeLabel = `${spotChangeSign}${spotDayChange.toFixed(2)} (${spotChangeSign}${spotDayChangePerc.toFixed(2)}%)`;
  const spotFormatted = liveSpot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const spotChangeClass = spotDayChange >= 0 ? 'positive' : 'negative';
  const spotLineHtml = `
    <tr class="spot-divider-tr pnl-spot-divider-row" data-pnl-spot-marker="true">
      <td colspan="3" class="spot-divider-td">
        <div class="spot-divider-wrapper">
          <div class="spot-line left ${spotChangeClass}"></div>
          <div class="spot-price-pill ${spotChangeClass}" title="${spotIsLive ? 'Live underlying price' : 'Last known underlying price'}">
            <span class="spot-price-num">₹${spotFormatted}</span><span class="spot-price-sep">|</span>
            <span class="spot-price-change">${spotChangeLabel}</span><span class="pnl-spot-live-state">${spotIsLive ? 'LIVE' : 'LAST'}</span>
          </div>
          <div class="spot-line right ${spotChangeClass}"></div>
        </div>
      </td>
    </tr>`;

  // Keep every invested strike in the compact ATM window even when the live
  // feed omits it during a partial refresh.
  const chainStrikeSet = new Set(chainRows.map(r => Number(r.strike)));
  legsData.forEach(leg => {
    const strike = Number(leg.strike);
    if (Number.isFinite(strike) && !chainStrikeSet.has(strike)) {
      chainRows.push({ strike, call: null, put: null, call_oi: null, put_oi: null });
      chainStrikeSet.add(strike);
    }
  });
  chainRows.sort((a, b) => Number(a.strike) - Number(b.strike));

  const query = (pnlChainFilter[p.id] || '').trim().toLowerCase();
  const liveStrikesEachSide = Math.max(1, Number(latestState?.trading_settings?.live_strikes_each_side) || 3);

  // The server returns the nearest three listed strikes on either side of ATM;
  // invested strikes are added above even when they sit outside that window.
  const visibleChainRows = chainRows;

  const totalChainLen = chainRows ? chainRows.length : 0;
  const shownLen = visibleChainRows.length;
  const chainViewportHeight = 520;

  const filterInput = `
    <div style="margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;">
      <div style="font-size: 12px; font-weight: 700; color: #38bdf8;">📊 Option Chain · ${pnlQuoteIsLive() ? '<span style="color:#10b981">LIVE</span>' : '<span style="color:#fbbf24">LAST QUOTE</span>'} · ${esc(p.expiry || 'Latest')}<small style="display:block;margin-top:3px;color:var(--text-dim);font-weight:500;">Live prices: ±${liveStrikesEachSide} listed strikes around ATM · recenters once per hour</small></div>
      <div style="display: flex; align-items: center; gap: 8px;">
        <span style="font-size: 10px; color: var(--text-dim);">${shownLen} of ${totalChainLen} strikes</span>
        <input type="text" placeholder="Filter strikes…" value="${esc(query)}"
          oninput="filterPnlChain(${p.id}, this.value)"
          class="form-control"
          style="width: 140px; font-size: 11px; padding: 3px 8px; background: var(--bg-input);">
      </div>
    </div>
  `;

  const chainScrollId = `pnl-chain-scroll-${p.id}`;
  let rowsHtml = '';
  let spotMarkerInserted = false;
  if (visibleChainRows.length) {
    visibleChainRows.forEach(r => {
      const strike = Number(r.strike);
      if (!spotMarkerInserted && liveSpot > 0 && !query && strike > liveSpot) {
        rowsHtml += spotLineHtml;
        spotMarkerInserted = true;
      }
      const ceLeg = legsData.find(l => Number(l.strike) === strike && l.type === 'CE');
      const peLeg = legsData.find(l => Number(l.strike) === strike && l.type === 'PE');
      // Search filters the surrounding live quotes, but never hides an
      // invested leg from the chart.
      if (query && !String(strike).includes(query) && !ceLeg && !peLeg) return;
      const isAtm = (liveAtmStrike && liveAtmStrike === strike);
      const isInvested = !!(ceLeg || peLeg);

      // Call Cell
      let callCell = '';
      if (ceLeg) {
        callCell = `
          <div style="display: flex; justify-content: space-between; align-items: baseline;">
            <span style="font-size: 9px; font-weight: 800; color: #fff; background: ${ceLeg.hasLiveQuote ? 'rgba(16, 185, 129, 0.45)' : 'rgba(251, 191, 36, 0.35)'}; padding: 1px 4px; border-radius: 3px; letter-spacing: 0.3px;">${ceLeg.hasLiveQuote ? '★ INVESTED · LIVE' : (ceLeg.quoteSource ? '★ INVESTED · LAST' : '★ INVESTED')}</span>
            <span title="${esc(ceLeg.quoteObservedAt)}" style="font-weight: 800; font-size: 13px; color: var(--call-light);">${ceLeg.hasLiveQuote || ceLeg.quoteSource ? `₹${ceLeg.liveLtp.toFixed(2)}` : '—'}</span>
          </div>
          <div style="display: flex; justify-content: space-between; align-items: baseline; margin-top: 3px;">
            <span style="font-size: 10px; color: var(--text-dim);">₹${ceLeg.entryPrice.toFixed(2)} · ${ceLeg.lots}L</span>
            <span style="font-size: 12px; font-weight: 800; font-family: 'JetBrains Mono', monospace; color: ${ceLeg.legPnl >= 0 ? '#10b981' : '#f43f5e'};">
              ${ceLeg.legPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(ceLeg.legPnl))} (${ceLeg.legPnl >= 0 ? '+' : ''}${ceLeg.legPct.toFixed(1)}%)
            </span>
          </div>
        `;
      } else {
        const quote = pnlRowQuote(p, r, 'CE');
        callCell = `
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span style="font-size: 11px; color: var(--text-dim); font-family: 'JetBrains Mono', monospace;">${r.call_oi || '—'}</span>
            <span title="${quote?.live ? 'Latest option-chain quote' : quote ? `Last known ${quote.observedAt || ''}` : 'No quote available'}" style="font-weight: 700; color: var(--call-light); font-size: 13px;">${quote ? `₹${quote.price.toFixed(2)}${quote.live ? '' : ' · last'}` : '—'}</span>
          </div>
        `;
      }

      // Put Cell
      let putCell = '';
      if (peLeg) {
        putCell = `
          <div style="display: flex; justify-content: space-between; align-items: baseline;">
            <span title="${esc(peLeg.quoteObservedAt)}" style="font-weight: 800; font-size: 13px; color: var(--put-light);">${peLeg.hasLiveQuote || peLeg.quoteSource ? `₹${peLeg.liveLtp.toFixed(2)}` : '—'}</span>
            <span style="font-size: 9px; font-weight: 800; color: #fff; background: ${peLeg.hasLiveQuote ? 'rgba(244, 63, 94, 0.45)' : 'rgba(251, 191, 36, 0.35)'}; padding: 1px 4px; border-radius: 3px; letter-spacing: 0.3px;">${peLeg.hasLiveQuote ? '★ INVESTED · LIVE' : (peLeg.quoteSource ? '★ INVESTED · LAST' : '★ INVESTED')}</span>
          </div>
          <div style="display: flex; justify-content: space-between; align-items: baseline; margin-top: 3px;">
            <span style="font-size: 12px; font-weight: 800; font-family: 'JetBrains Mono', monospace; color: ${peLeg.legPnl >= 0 ? '#10b981' : '#f43f5e'};">
              ${peLeg.legPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(peLeg.legPnl))} (${peLeg.legPnl >= 0 ? '+' : ''}${peLeg.legPct.toFixed(1)}%)
            </span>
            <span style="font-size: 10px; color: var(--text-dim);">${peLeg.lots}L · ₹${peLeg.entryPrice.toFixed(2)}</span>
          </div>
        `;
      } else {
        const quote = pnlRowQuote(p, r, 'PE');
        putCell = `
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span title="${quote?.live ? 'Latest option-chain quote' : quote ? `Last known ${quote.observedAt || ''}` : 'No quote available'}" style="font-weight: 700; color: var(--put-light); font-size: 13px;">${quote ? `₹${quote.price.toFixed(2)}${quote.live ? '' : ' · last'}` : '—'}</span>
            <span style="font-size: 11px; color: var(--text-dim); font-family: 'JetBrains Mono', monospace;">${r.put_oi || '—'}</span>
          </div>
        `;
      }

      // Center Strike Cell
      const strikeTag = ceLeg ? ceLeg.label : (peLeg ? peLeg.label : (isAtm ? 'CENTER ATM' : ''));

      rowsHtml += `
        <tr data-strike="${strike}" ${isAtm ? 'data-current-atm-row="true"' : ''} ${isInvested ? 'data-invested-row="true"' : ''} style="border-bottom: 1px solid rgba(255,255,255,0.04);">
          <td class="${ceLeg ? 'chain-invested-cell-call' : ''}" style="padding: 7px 10px; font-family: 'JetBrains Mono', monospace;">
            ${callCell}
          </td>
          <td style="text-align: center; padding: 7px 6px; font-family: 'JetBrains Mono', monospace; font-weight: 800; font-size: 13px; color: #fff; background: ${(ceLeg || peLeg) ? 'rgba(56, 189, 248, 0.12)' : (isAtm ? 'rgba(251, 191, 36, 0.1)' : 'transparent')}; border-left: 1px solid var(--border-subtle); border-right: 1px solid var(--border-subtle);">
            <div>${strike}</div>
            ${strikeTag ? `<div style="font-size: 9px; font-weight: 800; color: ${isAtm ? '#fbbf24' : '#38bdf8'}; margin-top: 1px;">${strikeTag}</div>` : ''}
          </td>
          <td class="${peLeg ? 'chain-invested-cell-put' : ''}" style="padding: 7px 10px; font-family: 'JetBrains Mono', monospace;">
            ${putCell}
          </td>
        </tr>
      `;
    });
    if (!spotMarkerInserted && liveSpot > 0 && !query) rowsHtml += spotLineHtml;
  } else {
    rowsHtml = `<tr><td colspan="3" style="text-align: center; padding: 24px; color: var(--text-muted);">No chain quotes available for this expiry.</td></tr>`;
  }

  const chainTableHtml = `
      <div style="background: rgba(14, 22, 38, 0.5); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 12px; height: 100%;">
      ${filterInput}
      <div id="${chainScrollId}" data-has-live-rows="${hasLiveChainRows}" style="max-height: ${chainViewportHeight}px; overflow-y: auto; border: 1px solid rgba(255,255,255,0.06); border-radius: 6px;">
        <table class="data-table" style="width: 100%; margin: 0; font-size: 12px;">
          <thead style="position: sticky; top: 0; z-index: 2; background: #0c1527;">
            <tr>
              <th style="text-align: right; width: 40%; padding: 6px 10px; color: var(--call-light);">CALLS (CE)</th>
              <th style="text-align: center; width: 20%; padding: 6px 6px; color: #fbbf24;">STRIKE</th>
              <th style="text-align: left; width: 40%; padding: 6px 10px; color: var(--put-light);">PUTS (PE)</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
      <div style="font-size: 10px; color: var(--text-dim); margin-top: 8px; text-align: center;">
        🟢 Showing all available strikes for this expiry; invested strikes remain highlighted.
      </div>
    </div>
  `;

  return {
    invested: packInvested,
    currentVal: packCurrentVal,
    netPnl: overallPnl,
    maxProfitAchieved: pnlExtremes.maxProfit,
    maxDrawdown: pnlExtremes.maxDrawdown,
    metricsChanged: pnlExtremes.changed,
    hit,
    html: `
      <div class="pnl-strategy-pack-panel ${hit ? 'target-hit' : ''}">
        <!-- Header -->
        <div class="pnl-card-header" style="align-items: center; border-bottom: 1px solid rgba(255,255,255,0.08); padding-bottom: 12px;">
          <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
            <span class="pnl-badge" style="font-size: 12px; padding: 3px 10px;">${esc(p.index)}</span>
            <div style="font-weight: 800; font-size: 16px; color: #fff;">${esc(p.strategy || `${legCountLabel} Strategy Pack`)}</div>
            <div style="display: flex; gap: 8px; font-size: 11px; color: var(--text-muted); align-items: center; flex-wrap: wrap;">
              <span>Expiry: <strong style="color: #fbbf24;">${esc(p.expiry || 'Latest')}</strong></span>
              <span>·</span>
              <span title="${spotIsLive ? 'Live underlying quote' : 'Last known underlying quote'}">Spot: <strong style="color: #fff;">₹${liveSpot ? spotFormatted : '—'}</strong>${liveSpot ? `<strong style="color:${spotDayChange >= 0 ? '#10b981' : '#f43f5e'};"> | ${spotChangeLabel}</strong>` : ''}<small style="color:${spotIsLive ? '#10b981' : '#fbbf24'};font-weight:700;">${spotIsLive ? ' LIVE' : (liveSpot ? ' LAST' : ' OFFLINE')}</small></span>
              <span title="Underlying price saved when this position was added">Entry spot: <strong style="color:#f8fafc;">${entrySpot > 0 ? `₹${formatMoney(entrySpot)}` : '—'}</strong></span>
              <span>·</span>
              <span>ATM: <strong style="color: #fbbf24;">${liveAtmStrike || '—'}</strong></span>
              <span>·</span>
              <span>${(cfg.indices || []).find(item => String(item.name).toUpperCase() === String(p.index).toUpperCase())?.category === 'commodity' ? 'Multiplier' : 'Lot'}: <strong>${lotSize}${(cfg.indices || []).find(item => String(item.name).toUpperCase() === String(p.index).toUpperCase())?.category === 'commodity' ? '×' : ' u'}</strong></span>
            </div>
          </div>
          <div style="display: flex; gap: 8px; flex-wrap: wrap;">
            <button class="btn btn-outline btn-sm" onclick="openPositionGroww(${p.id})" title="Open all position legs on Groww" style="font-size: 11px;">🚀 Groww All</button>
            <button class="btn btn-outline btn-sm" onclick="copyPositionSymbols(${p.id})" title="Copy symbols for Kite" style="font-size: 11px;">🪁 Copy All</button>
            <button class="btn btn-outline btn-sm" onclick="openEditPnlPosition(${p.id})">✎ Edit Entry / Lots</button>
            <button class="btn btn-sm btn-danger" onclick="exitPnlPosition(${p.id})" title="Close this paper trade and save it to trade history">↗ Exit Trade</button>
            <button class="btn btn-sm btn-danger" onclick="removePnlPosition(${p.id})">✕ Remove Strategy</button>
          </div>
        </div>

        ${positionSafeExitSummary(p)}

        <!-- Combined strategy PnL summary -->
        <div class="pnl-hero-box" style="border: 1.5px solid ${overallPnl >= 0 ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'};">
  <div>
            <div style="font-size: 11px; font-weight: 800; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.8px; margin-bottom: 4px;">
              ⚡ OVERALL ${legCountLabel.toUpperCase()} STRATEGY P&amp;L
            </div>
            <div style="display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap;">
              <span style="font-size: 34px; font-weight: 900; font-family: 'JetBrains Mono', monospace; color: ${overallPnl >= 0 ? '#10b981' : '#f43f5e'}; line-height: 1;">
                ${overallPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(overallPnl))}
              </span>
              <span style="font-size: 15px; font-weight: 800; padding: 3px 10px; border-radius: 6px; font-family: 'JetBrains Mono', monospace; background: ${overallPnl >= 0 ? 'rgba(16, 185, 129, 0.2)' : 'rgba(244, 63, 94, 0.2)'}; color: ${overallPnl >= 0 ? '#10b981' : '#f43f5e'}; border: 1px solid ${overallPnl >= 0 ? 'rgba(16, 185, 129, 0.4)' : 'rgba(244, 63, 94, 0.4)'};">
                ${overallPnl >= 0 ? '+' : ''}${overallPct.toFixed(2)}%
              </span>
            </div>
          </div>

          <div style="display: flex; gap: 24px; flex-wrap: wrap; align-items: center;">
            <div>
              <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; font-weight: 700;">Total Invested</div>
              <div style="font-size: 18px; font-weight: 800; color: var(--text-main); font-family: 'JetBrains Mono', monospace;">₹${formatMoney(packInvested)}</div>
            </div>
            <div>
              <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; font-weight: 700;">Current Value</div>
              <div style="font-size: 18px; font-weight: 800; color: #38bdf8; font-family: 'JetBrains Mono', monospace;">₹${formatMoney(packCurrentVal)}</div>
            </div>
            <div>
              <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; font-weight: 700;">Active Wings</div>
              <div style="font-size: 18px; font-weight: 800; color: #fbbf24; font-family: 'JetBrains Mono', monospace;">${p.legs.length} Legs (${totalLots} Lots)</div>
            </div>
          </div>
        </div>
        ${pnlExtremesHtml}

        <!-- 2-Column Split: Position legs | Right Live Option Chain Matrix -->
        <div class="pnl-pack-grid">
          <!-- Left Column -->
          <div>
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
              <span style="font-size: 13px; font-weight: 800; color: var(--text-main);">📦 ${legCountLabel} Position Breakdown</span>
              <span style="font-size: 11px; color: var(--text-muted);">${totalLots} Lots Combined</span>
            </div>
            ${legsHtml}

            <!-- Trajectory Sparkline Graph -->
            ${sparklineHtml}

            <!-- Profit Target Box -->
            ${p.target > 0 ? `
              <div class="pnl-target-box" style="margin-top: 10px;">
                <div style="display: flex; justify-content: space-between; font-size: 11px;">
                  <span style="color: var(--text-muted);">Target: ₹${formatMoney(p.target)}</span>
                  <span style="font-weight: 700; color: ${hit ? 'var(--call-green)' : 'var(--primary)'};">${progressPct}%</span>
                </div>
                <div class="pnl-progress-track">
                  <div class="pnl-progress-bar" style="width: ${progressPct}%;"></div>
                </div>
              </div>
            ` : ''}
          </div>

          <!-- Right Column -->
          <div>
            ${chainTableHtml}
          </div>
        </div>
      </div>
    `
  };
}

function renderPnl(force = true) {
  const host = document.getElementById('pnlPositionsGrid');
  if (!host) return;
  renderPnlMarketTabs();

  if (!host.dataset.pnlScrollListener) {
    host.addEventListener('scroll', event => {
      if (!String(event.target?.id || '').startsWith('pnl-chain-scroll-')) return;
      pnlChainScrollPauseUntil = Date.now() + 650;
      if (pnlScrollRefreshTimer) clearTimeout(pnlScrollRefreshTimer);
      pnlScrollRefreshTimer = setTimeout(() => {
        pnlScrollRefreshTimer = null;
        pnlChainScrollPauseUntil = 0;
        renderPnl(true);
      }, 700);
    }, { capture: true, passive: true });
    host.dataset.pnlScrollListener = 'true';
  }
  // Do not replace a chain's DOM while wheel/touch momentum is scrolling it.
  if (!force && Date.now() < pnlChainScrollPauseUntil) return;
  pnlLastMarketSignature = pnlMarketSignature();

  if (!tradeXWorkloads.sections.pnl) {
    host.innerHTML = `<div class="card workload-disabled-card"><strong>Position PnL is paused</strong><span>${pnlPositions.length} saved position${pnlPositions.length === 1 ? '' : 's'} remain stored on this device. Turn on Position PnL in Data Workloads to resume live valuations.</span></div>`;
    updatePnlSummary(0, 0, 0, 0);
    return;
  }
  const enabledPositions = pnlPositions.filter(position => isInstrumentActive(position.index));
  const visiblePositions = enabledPositions.filter(pnlScopeMatches);
  if (pnlPositions.length && !enabledPositions.length) {
    host.innerHTML = `<div class="card workload-disabled-card"><strong>No enabled-market positions</strong><span>Your ${pnlPositions.length} saved position${pnlPositions.length === 1 ? '' : 's'} remain stored. Turn on their instrument in Data Workloads to show them again.</span></div>`;
    updatePnlSummary(0, 0, 0, 0);
    return;
  }

  // PnL is refreshed during every state poll. Preserve each chain's scroll
  // position while replacing its markup so polling does not jump the user.
  const priorChainScroll = new Map(
    [...host.querySelectorAll('[id^="pnl-chain-scroll-"]')]
      .map(el => [el.id, el.scrollTop])
  );

  if (!visiblePositions.length) {
    host.innerHTML = `
      <div class="card" style="grid-column: 1/-1; text-align: center; padding: 48px 24px; color: var(--text-muted);">
        <div style="font-size: 32px; margin-bottom: 12px;">💼</div>
        <div style="font-size: 16px; font-weight: 700; color: var(--text-main);">No active positions tracked</div>
        <p style="margin: 8px 0 16px;">Track live Call + Put positions, monitor combined P&amp;L, and get alerts when target is reached.</p>
        <button class="btn btn-primary" onclick="openPnlModal()">＋ Add New Position</button>
      </div>
    `;
    updatePnlSummary(0, 0, 0, 0);
    return;
  }

  let totalUnrealizedPnl = 0;
  let totalInvested = 0;
  let targetsHitCount = 0;
  let changed = false;

  const html = visiblePositions.map(p => {
    // If this position is a Multi-Leg Strategy Pack, render Complete Setup Panel!
    if (p.isPack || (p.legs && p.legs.length > 0) || Number(p.callStrike) > 0 || Number(p.putStrike) > 0) {
      const packRes = renderStrategyPackPanel(legacyPositionAsPack(p));
      if (p.max_profit_achieved !== packRes.maxProfitAchieved || p.max_drawdown !== packRes.maxDrawdown) {
        p.max_profit_achieved = packRes.maxProfitAchieved;
        p.max_drawdown = packRes.maxDrawdown;
        changed = true;
      }
      if (packRes.metricsChanged) changed = true;
      totalInvested += packRes.invested;
      totalUnrealizedPnl += packRes.netPnl;
      if (packRes.hit) targetsHitCount++;
      return packRes.html;
    }

    const hasCall = p.callStrike > 0 && p.callLots > 0;
    const hasPut = p.putStrike > 0 && p.putLots > 0;
    const c = hasCall ? pnlQuote(p, p.callStrike, 'CE') : null;
    const u = hasPut ? pnlQuote(p, p.putStrike, 'PE') : null;
    const ready = (!hasCall || !!c) && (!hasPut || !!u) && (hasCall || hasPut);
    const quotesFresh = ready && (!hasCall || pnlQuoteIsLive(c?.observedAt))
      && (!hasPut || pnlQuoteIsLive(u?.observedAt));
    const units = p.units || Number(p.lot_size || latestState?.market_lot_sizes?.[p.index] || (cfg.indices || []).find(x => String(x.name).toUpperCase() === String(p.index).toUpperCase())?.lot_size) || (String(p.index).toUpperCase() === 'SENSEX' ? 20 : 65);

    const callInvest = hasCall ? (p.callEntry * p.callLots * units) : 0;
    const putInvest = hasPut ? (p.putEntry * p.putLots * units) : 0;
    const investedCapital = callInvest + putInvest;
    totalInvested += investedCapital;

    const callCurrentPrice = c ? c.price : (hasCall ? p.callEntry : 0);
    const putCurrentPrice = u ? u.price : (hasPut ? p.putEntry : 0);
    const callValue = hasCall ? (callCurrentPrice * p.callLots * units) : 0;
    const putValue = hasPut ? (putCurrentPrice * p.putLots * units) : 0;
    const currentVal = ready ? (callValue + putValue) : investedCapital;

    const callPnl = hasCall ? ((callCurrentPrice - p.callEntry) * p.callLots * units) : 0;
    const putPnl = hasPut ? ((putCurrentPrice - p.putEntry) * p.putLots * units) : 0;
    const netPnl = callPnl + putPnl;
    const pnlExtremes = ready
      ? updatePositionPnlExtremes(p, netPnl)
      : { changed: false, maxProfit: Number(p.max_profit_achieved) || 0, maxDrawdown: Number(p.max_drawdown) || 0 };
    if (pnlExtremes.changed) changed = true;
    const pnlExtremesHtml = positionExtremesHtml(pnlExtremes.maxProfit, pnlExtremes.maxDrawdown);
    if (ready) totalUnrealizedPnl += netPnl;
    if (quotesFresh) maybeTriggerSafeExit(p, netPnl);

    const hit = ready && p.target > 0 && currentVal >= p.target;
    if (hit) targetsHitCount++;

    // Notification handling
    if (hit && !p.alerted) {
      p.alerted = true;
      changed = true;
      const targetAlertKey = `position-target:${p.id}`;
      if (shouldNotifyAlertOnce(targetAlertKey)) showToast(`🎯 TARGET HIT: ${p.index} reached ₹${formatMoney(currentVal)}!`, 'success');
      if (shouldNotifyAlertOnce(`${targetAlertKey}:desktop`) && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(`Target Reached · ${p.index}`, {
          body: `Position value reached ₹${formatMoney(currentVal)} (Target: ₹${formatMoney(p.target)})`,
          tag: `tradex-target-${p.id}`, renotify: false
        });
      }
    } else if (!hit && p.alerted) {
      p.alerted = false;
      changed = true;
    }

    const progressPct = p.target > 0 ? Math.min(100, Math.round((currentVal / p.target) * 100)) : 0;

    // Maintain value history for sparkline chart
    if (!Array.isArray(p.history)) p.history = [];
    const now = Date.now();
    const lastPoint = p.history[p.history.length - 1];
    if (!lastPoint || now - lastPoint.t >= 4000 || Math.abs(lastPoint.v - currentVal) > 0.5) {
      p.history.push({ t: now, v: currentVal });
      if (p.history.length > 40) p.history.shift();
      changed = true;
    }

    const sparklineHtml = renderPositionSparkline(p.history.map(x => x.v), investedCapital, currentVal, netPnl >= 0);

    return `
      <div class="pnl-card ${hit ? 'target-hit' : ''}">
        <div class="pnl-card-header">
          <div>
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
              <span class="pnl-badge">${esc(p.index)}</span>
              ${p.strategy ? `<span style="font-size: 11px; font-weight: 700; color: #38bdf8; background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3); padding: 1px 6px; border-radius: 4px;">${esc(p.strategy)}</span>` : ''}
            </div>
            <div style="font-weight: 700; font-size: 15px; margin-top: 4px;">${esc(p.expiry || 'Latest Expiry')}</div>
            <div style="font-size: 11px; color: var(--text-dim);">Lot: ${units} units</div>
            <div style="font-size: 11px; color: var(--text-muted);">Entry spot: <strong style="color:var(--text-main);">${Number(p.entry_spot ?? p.spot) > 0 ? `₹${formatMoney(p.entry_spot ?? p.spot)}` : '—'}</strong></div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-sm btn-outline" onclick="openEditPnlPosition(${p.id})">✎ Edit</button>
            <button class="btn btn-sm btn-danger" onclick="exitPnlPosition(${p.id})" title="Close this paper trade and save it to trade history">↗ Exit Trade</button>
            <button class="btn btn-sm btn-outline" onclick="removePnlPosition(${p.id})">✕ Remove</button>
          </div>
        </div>

        ${positionSafeExitSummary(p)}

        ${pnlExtremesHtml}

        ${ready ? `
          <!-- Prominent Current Value in Large Text with PnL Badge -->
          <div style="margin: 12px 0 8px;">
            <div style="font-size: 11px; color: var(--text-dim); text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px; margin-bottom: 2px;">
              Current Value
            </div>
            <div style="display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap;">
              <span style="font-size: 28px; font-weight: 800; color: var(--text-main); font-family: 'JetBrains Mono', monospace; line-height: 1.1;">
                ₹${formatMoney(currentVal)}
              </span>
              <span class="${netPnl >= 0 ? 'call-val' : 'put-val'}" style="font-size: 13px; font-weight: 800; padding: 3px 8px; border-radius: 6px; font-family: 'JetBrains Mono', monospace; background: ${netPnl >= 0 ? 'rgba(0, 210, 144, 0.15)' : 'rgba(255, 75, 75, 0.15)'}; border: 1px solid ${netPnl >= 0 ? 'rgba(0, 210, 144, 0.3)' : 'rgba(255, 75, 75, 0.3)'};">
                ${netPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(netPnl))} (${netPnl >= 0 ? '+' : ''}${investedCapital > 0 ? ((netPnl / investedCapital) * 100).toFixed(2) : '0.00'}%)
              </span>
            </div>
            <div style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
              Invested Capital: <strong style="color: var(--text-main);">₹${formatMoney(investedCapital)}</strong>
            </div>
          </div>

          <!-- Position Value & PnL Sparkline Graph -->
          ${sparklineHtml}

          <div class="pnl-legs">
            ${hasCall ? `
            <div class="pnl-leg">
              <div class="pnl-leg-title">
                <span class="call-val">${p.callStrike} CE</span>
                <span>${p.callLots} lot${p.callLots > 1 ? 's' : ''}</span>
              </div>
              <div style="font-size: 13px; font-weight: 700;">₹${callCurrentPrice.toFixed(2)}</div>
              <div style="font-size: 10px; color: var(--text-dim);">Entry: ₹${p.callEntry.toFixed(2)}</div>
              <div class="num ${callPnl >= 0 ? 'call-val' : 'put-val'}" style="font-size: 11px; font-weight: 700; margin-top: 2px;">
                ${callPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(callPnl))}
              </div>
            </div>` : ''}

            ${hasPut ? `
            <div class="pnl-leg">
              <div class="pnl-leg-title">
                <span class="put-val">${p.putStrike} PE</span>
                <span>${p.putLots} lot${p.putLots > 1 ? 's' : ''}</span>
              </div>
              <div style="font-size: 13px; font-weight: 700;">₹${putCurrentPrice.toFixed(2)}</div>
              <div style="font-size: 10px; color: var(--text-dim);">Entry: ₹${p.putEntry.toFixed(2)}</div>
              <div class="num ${putPnl >= 0 ? 'call-val' : 'put-val'}" style="font-size: 11px; font-weight: 700; margin-top: 2px;">
                ${putPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(putPnl))}
              </div>
            </div>` : ''}
          </div>

          ${p.target > 0 ? `
            <div class="pnl-target-box">
              <div style="display: flex; justify-content: space-between; font-size: 11px;">
                <span style="color: var(--text-muted);">Target: ₹${formatMoney(p.target)}</span>
                <span style="font-weight: 700; color: ${hit ? 'var(--call-green)' : 'var(--primary)'};">${progressPct}%</span>
              </div>
              <div class="pnl-progress-track">
                <div class="pnl-progress-bar" style="width: ${progressPct}%;"></div>
              </div>
            </div>
          ` : ''}
        ` : `
          <div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 13px;">
            Waiting for live price update…
          </div>
        `}
      </div>
    `;
  }).join('');

  host.innerHTML = html;
  priorChainScroll.forEach((scrollTop, id) => {
    const container = document.getElementById(id);
    if (container) container.scrollTop = scrollTop;
  });
  updatePnlSummary(totalUnrealizedPnl, totalInvested, visiblePositions.length, targetsHitCount);

  // Center each Position PnL chain on the live spot divider at most once an
  // hour. Normal quote polling preserves the user's current scroll position.
  requestAnimationFrame(() => {
    setTimeout(() => {
      pnlPositions.forEach(p => {
        const hasPositionLegs = p.isPack || (p.legs && p.legs.length)
          || Number(p.callStrike) > 0 || Number(p.putStrike) > 0;
        if (!hasPositionLegs) return;
        const scrollContainer = document.getElementById(`pnl-chain-scroll-${p.id}`);
        const spotMarker = scrollContainer?.querySelector('[data-pnl-spot-marker="true"]');
        const atmRow = scrollContainer?.querySelector('[data-current-atm-row="true"]');
        const centerTarget = spotMarker || atmRow;
        if (centerTarget && scrollContainer?.dataset.hasLiveRows === 'true'
            && scrollContainer.clientHeight > 0 && scrollContainer.getClientRects().length) {
          const cooldownKey = `tradex.pnlChainRecenterAt.v4.${p.id}`;
          const lastRecenter = Number(localStorage.getItem(cooldownKey) || 0);
          if (Date.now() - lastRecenter < PNL_CHAIN_RECENTER_COOLDOWN_MS) return;

          // Put the current underlying quote, between its neighboring strikes,
          // at the vertical center of this card's scroll viewport.
          const targetRect = centerTarget.getBoundingClientRect();
          const containerRect = scrollContainer.getBoundingClientRect();
          if (targetRect.height <= 0 || scrollContainer.scrollHeight <= scrollContainer.clientHeight) return;
          const targetCenter = (targetRect.top + targetRect.bottom) / 2;
          const delta = targetCenter - (containerRect.top + scrollContainer.clientHeight / 2);
          const maxScroll = scrollContainer.scrollHeight - scrollContainer.clientHeight;
          const previousScrollTop = scrollContainer.scrollTop;
          const nextScrollTop = Math.max(0, Math.min(maxScroll, previousScrollTop + delta));
          if (Math.abs(nextScrollTop - previousScrollTop) >= 2) {
            scrollContainer.scrollTop = nextScrollTop;
            localStorage.setItem(cooldownKey, String(Date.now()));
          }
        }
      });
    }, 80);
  });

  if (changed) {
    localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  }
}

function pnlPositionInvestment(position) {
  const unitSize = Number(position?.lot_size || position?.units || latestState?.market_lot_sizes?.[position?.index])
    || Number((cfg.indices || []).find(item => String(item.name).toUpperCase() === String(position?.index).toUpperCase())?.lot_size)
    || (String(position?.index).toUpperCase() === 'SENSEX' ? 20 : 65);
  if (Array.isArray(position?.legs) && position.legs.length) {
    return position.legs.reduce((sum, leg) => sum + (Number(leg.entryPrice) || 0) * (Number(leg.lots) || 0) * unitSize, 0);
  }
  return ((Number(position?.callEntry) || 0) * (Number(position?.callLots) || 0)
    + (Number(position?.putEntry) || 0) * (Number(position?.putLots) || 0)) * unitSize;
}

function realizedPnlTotal() {
  return closedPnlTrades.reduce((sum, trade) => sum + (Number(trade.realized_pnl) || 0), 0);
}

function openCapitalTotal() {
  return pnlPositions.reduce((sum, position) => sum + pnlPositionInvestment(position), 0);
}

function paperAvailableBalance() {
  return Math.max(0, paperAccountBalance - openCapitalTotal());
}

function getMarketPaperAvailableBalance(index) {
  const marketKey = String(index || '').toUpperCase();
  const market = walletSettings?.markets?.[marketKey];
  // Preserve account-wide behavior only while the wallet settings have not
  // loaded. Once a market wallet exists, its balance is isolated from every
  // other market and from the main wallet's remaining cash.
  if (!market) return Math.max(0, Number(paperAvailableBalance()) || 0);
  // The shared backend debits entry capital from this market wallet and
  // restores sale proceeds on exit. Do not subtract local positions again.
  return Math.max(0, Number(market.wallet_balance ?? market.budget_cap) || 0);
}

function getPairRecommendationBudget(index = getSelectedPairIndex()) {
  const availableFunds = getMarketPaperAvailableBalance(index);
  const budgets = readPairMarketBudgets();
  const raw = budgets[String(index || '').toUpperCase()];
  const value = Number(raw);
  return raw !== undefined && Number.isFinite(value) && value >= 0
    ? Math.min(value, availableFunds) : availableFunds;
}

let portfolioChartRange = ['1H', '1D', '1W', '1M', 'ALL'].includes(localStorage.getItem('tradex.portfolioPnlRange'))
  ? localStorage.getItem('tradex.portfolioPnlRange') : '1D';
let lastPortfolioChartValue = 0;
let portfolioPnlHistories = {};
try {
  portfolioPnlHistories = JSON.parse(localStorage.getItem('tradex.portfolioPnlHistories') || '{}') || {};
} catch (_) { portfolioPnlHistories = {}; }
if (!Array.isArray(portfolioPnlHistories.ALL)) {
  try {
    const legacyHistory = JSON.parse(localStorage.getItem('tradex.portfolioPnlHistory') || '[]');
    portfolioPnlHistories.ALL = Array.isArray(legacyHistory) ? legacyHistory : [];
  } catch (_) { portfolioPnlHistories.ALL = []; }
}
Object.keys(portfolioPnlHistories).forEach(key => {
  portfolioPnlHistories[key] = (Array.isArray(portfolioPnlHistories[key]) ? portfolioPnlHistories[key] : [])
    .filter(point => Number.isFinite(Number(point.t)) && Number.isFinite(Number(point.v)));
});

function savePortfolioPnlHistories() {
  try { localStorage.setItem('tradex.portfolioPnlHistories', JSON.stringify(portfolioPnlHistories)); } catch (_) {}
}

function setPortfolioChartRange(range) {
  portfolioChartRange = range;
  localStorage.setItem('tradex.portfolioPnlRange', range);
  document.querySelectorAll('[data-portfolio-range]').forEach(button => {
    button.classList.toggle('active', button.dataset.portfolioRange === range);
  });
  renderPortfolioChart(lastPortfolioChartValue, false, activePnlMarket);
}

function renderPortfolioChart(scopedPnl, sample = true, marketKey = activePnlMarket) {
  const host = document.getElementById('portfolioPnlChart');
  if (!host) return;
  document.querySelectorAll('[data-portfolio-range]').forEach(button => {
    button.classList.toggle('active', button.dataset.portfolioRange === portfolioChartRange);
  });
  lastPortfolioChartValue = Number(scopedPnl) || 0;
  const currentPnl = lastPortfolioChartValue;
  const historyKey = marketKey || 'ALL';
  const history = portfolioPnlHistories[historyKey] || (portfolioPnlHistories[historyKey] = []);
  const now = Date.now();
  const previous = history[history.length - 1];
  if (sample && !previous) {
    history.push({ t: now, v: currentPnl });
    savePortfolioPnlHistories();
  } else if (sample && previous) {
    if (now - Number(previous.t) >= 60000) {
      history.push({ t: now, v: currentPnl });
    } else if (Math.abs(Number(previous.v) - currentPnl) >= 0.01) {
      // Keep one point per minute while retaining the freshest P&L within it.
      previous.v = currentPnl;
    }
    if (history.length > 60000) portfolioPnlHistories[historyKey] = history.slice(-60000);
    savePortfolioPnlHistories();
  }
  const valueLabel = document.getElementById('portfolioChartValue');
  if (valueLabel) {
    valueLabel.textContent = `${currentPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(currentPnl))}`;
    valueLabel.style.color = currentPnl >= 0 ? 'var(--call-green)' : 'var(--put-red)';
  }
  const duration = ({ '1H': 3600000, '1D': 86400000, '1W': 604800000, '1M': 2592000000 })[portfolioChartRange];
  const cutoff = duration ? now - duration : 0;
  let points = history.filter(point => Number(point.t) >= cutoff);
  if (!points.length) points = [{ t: now, v: currentPnl }];
  if (points.length === 1) points = [points[0], { t: now, v: Number(points[0].v) }];
  const w = 1000, h = 190, left = 12, right = 12, top = 14, bottom = 22;
  const values = points.map(point => Number(point.v));
  const min = Math.min(0, ...values), max = Math.max(0, ...values);
  const span = max - min || 1;
  const xSpan = w - left - right;
  const ySpan = h - top - bottom;
  const tMin = Number(points[0].t), tMax = Number(points[points.length - 1].t) || tMin + 1;
  const coords = points.map(point => ({
    x: left + ((Number(point.t) - tMin) / (tMax - tMin || 1)) * xSpan,
    y: top + ((max - Number(point.v)) / span) * ySpan
  }));
  const path = coords.map((point, index) => `${index ? 'L' : 'M'} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ');
  const baseline = top + ((max - 0) / span) * ySpan;
  const color = currentPnl >= 0 ? '#10b981' : '#f43f5e';
  const grid = [0, .25, .5, .75, 1].map(fraction => {
    const y = top + fraction * ySpan;
    return `<line x1="${left}" y1="${y}" x2="${w-right}" y2="${y}" stroke="rgba(148,163,184,.13)"/><text x="${left}" y="${y-3}" fill="#64748b" font-size="10">₹${formatMoney(max - fraction * span)}</text>`;
  }).join('');
  const scopeLabel = historyKey === 'ALL'
    ? 'Overall markets'
    : (enabledPnlMarkets().find(item => item.key === historyKey)?.label || historyKey);
  host.innerHTML = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${esc(scopeLabel)} profit and loss for ${portfolioChartRange}">
    ${grid}<line x1="${left}" y1="${baseline}" x2="${w-right}" y2="${baseline}" stroke="rgba(148,163,184,.42)" stroke-dasharray="4 5"/>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="3" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${coords[coords.length-1].x}" cy="${coords[coords.length-1].y}" r="4" fill="${color}"/>
    <text x="${left}" y="${h-4}" fill="#64748b" font-size="10">${new Date(tMin).toLocaleString()}</text>
    <text x="${w-right}" y="${h-4}" fill="#64748b" font-size="10" text-anchor="end">${new Date(tMax).toLocaleString()}</text>
  </svg>`;
}

function updatePnlSummary(pnl, invested, activeCount, targetsCount) {
  const scopedOpen = pnlPositions.filter(pnlScopeMatches);
  const scopedClosed = closedPnlTrades.filter(pnlScopeMatches);
  const realized = scopedClosed.reduce((sum, trade) => sum + (Number(trade.realized_pnl) || 0), 0);
  const totalPnl = realized + (Number(pnl) || 0);
  const pnlEl = document.getElementById('sumTotalPnl');
  if (pnlEl) {
    pnlEl.textContent = `${totalPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(totalPnl))}`;
    pnlEl.className = `val ${totalPnl >= 0 ? 'call-val' : 'put-val'}`;
  }
  const invEl = document.getElementById('sumInvested');
  const scopedInvestment = scopedOpen.reduce((sum, position) => sum + pnlPositionInvestment(position), 0);
  if (invEl) invEl.textContent = `₹${formatMoney(scopedInvestment)}`;
  const availableEl = document.getElementById('sumAvailableBalance');
  if (availableEl) {
    const available = activePnlMarket === 'ALL'
      ? paperAvailableBalance()
      : getMarketPaperAvailableBalance(activePnlMarket);
    availableEl.textContent = `${available < 0 ? '−' : ''}₹${formatMoney(Math.abs(available))}`;
    availableEl.className = `val ${available < 0 ? 'put-val' : ''}`;
  }
  const countEl = document.getElementById('sumActivePositions');
  if (countEl) countEl.textContent = scopedOpen.length;
  const tradesCountEl = document.getElementById('sumTradesTaken');
  if (tradesCountEl) tradesCountEl.textContent = scopedOpen.length + scopedClosed.length;
  const targetEl = document.getElementById('sumTargetsReached');
  if (targetEl) targetEl.textContent = targetsCount;
  const chartTitle = document.querySelector('.portfolio-chart-heading h2');
  if (chartTitle) chartTitle.textContent = activePnlMarket === 'ALL'
    ? 'Overall Portfolio P&L'
    : `${enabledPnlMarkets().find(item => item.key === activePnlMarket)?.label || activePnlMarket} P&L`;
  renderPortfolioChart(totalPnl, true, activePnlMarket);
}

async function loadClosedTrades() {
  try {
    closedPnlTrades = await api('/api/trades/closed');
    if (!closedPnlTrades.length && !pnlPositions.length) {
      portfolioPnlHistories = {};
      savePortfolioPnlHistories();
      localStorage.removeItem('tradex.portfolioPnlHistory');
    }
    renderPnlMarketTabs();
    renderClosedTrades();
    renderPnl(false);
    renderPairs();
  } catch (err) {
    console.error('Could not load closed trades:', err);
    showToast('Could not load local trade history.', 'error');
  }
}

function renderClosedTrades() {
  const host = document.getElementById('pnlClosedTrades');
  if (!host) return;
  renderPnlMarketTabs();
  const scopedTrades = closedPnlTrades.filter(pnlScopeMatches);
  if (!scopedTrades.length) {
    host.innerHTML = `<div class="card" style="padding:18px; color:var(--text-muted);">No closed trades saved for ${activePnlMarket === 'ALL' ? 'the selected markets' : esc(enabledPnlMarkets().find(item => item.key === activePnlMarket)?.label || activePnlMarket)} yet.</div>`;
    return;
  }
  const dayKeyIST = timestamp => {
    const date = new Date(timestamp || '');
    if (!Number.isFinite(date.getTime())) return 'unknown';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const dayLabelIST = day => {
    if (day === 'unknown') return 'Date unavailable';
    const [year, month, date] = day.split('-').map(Number);
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    }).format(new Date(Date.UTC(year, month - 1, date, 12)));
  };
  const tradeCashFlow = trade => {
    const position = trade.position || {};
    const configuredLotSize = Number((cfg.indices || []).find(item =>
      String(item.name).toUpperCase() === String(position.index || '').toUpperCase())?.lot_size);
    const fallbackLotSize = Number(position.lot_size || position.units || configuredLotSize)
      || (String(position.index).toUpperCase() === 'SENSEX' ? 20 : 65);
    return (trade.exit_legs || []).reduce((flow, leg) => {
      const lots = Number(leg.lots) || 1;
      const lotSize = Number(leg.lotSize) || fallbackLotSize;
      const entry = Number(leg.entry_price ?? leg.entry) || 0;
      const exit = Number(leg.exit_price) || 0;
      flow.sent += entry * lots * lotSize;
      flow.received += exit * lots * lotSize;
      return flow;
    }, { sent: 0, received: 0 });
  };
  const durationLabel = (start, end) => {
    const elapsed = Math.max(0, Date.parse(end || '') - Date.parse(start || ''));
    if (!Number.isFinite(elapsed)) return '—';
    const minutes = Math.floor(elapsed / 60000);
    const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), mins = minutes % 60;
    return [days ? `${days}d` : '', hours ? `${hours}h` : '', `${mins}m`].filter(Boolean).join(' ');
  };
  const groupedTrades = new Map();
  scopedTrades.forEach(trade => {
    const day = dayKeyIST(trade.closed_at);
    if (!groupedTrades.has(day)) groupedTrades.set(day, []);
    groupedTrades.get(day).push(trade);
  });
  const sortedDays = [...groupedTrades.entries()].sort(([dayA], [dayB]) => {
    if (dayA === 'unknown') return 1;
    if (dayB === 'unknown') return -1;
    return dayB.localeCompare(dayA);
  });
  const renderTradeCard = trade => {
      const pos = trade.position || {};
      const legs = trade.exit_legs || [];
      const openedAt = trade.opened_at || pos.opened_at || pos.created_at || (Number(pos.id) ? new Date(Number(pos.id)).toISOString() : '');
      const closedAt = trade.closed_at || '';
      const openedLabel = openedAt ? new Date(openedAt).toLocaleString() : '—';
      const closedLabel = closedAt ? new Date(closedAt).toLocaleString() : '—';
      const entrySpot = Number(pos.entry_spot ?? pos.spot) || 0;
      const exitSpot = Number(trade.exit_spot ?? pos.exit_spot) || 0;
      const legsText = legs.map(leg => {
        const units = Number(leg.lotSize || pos.lot_size || pos.units) || 1;
        const lots = Number(leg.lots) || 1;
        const entry = Number(leg.entry_price ?? leg.entry) || 0;
        const exit = Number(leg.exit_price) || 0;
        const sidePnl = (exit - entry) * lots * units;
        const sidePnlClass = sidePnl >= 0 ? 'positive' : 'negative';
        const priceDifference = exit - entry;
        return `<div class="trade-history-leg"><div><strong>${esc(leg.strike)} ${esc(leg.side)}</strong><span class="trade-history-leg-diff ${sidePnlClass}" title="Sell minus buy price per option unit">${priceDifference >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(priceDifference))}</span><span>${lots} lot${lots === 1 ? '' : 's'}</span></div><div><span>Buy price</span><strong>₹${formatMoney(entry)}</strong><span>Sell price</span><strong>₹${formatMoney(exit)}</strong></div><small>Buy ₹${formatMoney(entry * lots * units)} · Sell ₹${formatMoney(exit * lots * units)}</small><div class="trade-history-side-pnl ${sidePnlClass}"><span>${esc(leg.side)} P&amp;L</span><strong>${sidePnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(sidePnl))}</strong></div></div>`;
      }).join('');
      const tradeId = encodeURIComponent(String(trade.position_id || pos.id || ''));
      const pnl = Number(trade.realized_pnl) || 0;
      return `<article class="trade-history-card">
        <div class="trade-history-card-head"><div><span class="pnl-badge">${esc(pos.index || 'Trade')}</span><h3>${esc(pos.strategy || 'Options position')}</h3><p>${esc(pos.expiry || 'Latest expiry')}${trade.exit_reason ? ` · ${esc(trade.exit_reason)}` : ''}</p></div><div class="trade-history-result ${pnl >= 0 ? 'positive' : 'negative'}">${pnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(pnl))}<small>Realized P&amp;L</small></div></div>
        <div class="trade-history-times"><div><span>Opened</span><strong>${esc(openedLabel)}</strong></div><div><span>Closed</span><strong>${esc(closedLabel)}</strong></div><div><span>Held</span><strong>${esc(durationLabel(openedAt, closedAt))}</strong></div></div>
        <div class="trade-history-entry-spot"><span>Entry spot <strong>${entrySpot > 0 ? `₹${formatMoney(entrySpot)}` : '—'}</strong></span><span>Exit spot <strong>${exitSpot > 0 ? `₹${formatMoney(exitSpot)}` : '—'}</strong></span></div>
        ${positionExtremesHtml(pos.max_profit_achieved, pos.max_drawdown)}
        <div class="trade-history-legs">${legsText || '<span>No leg details saved</span>'}</div>
        <div class="trade-history-footer"><span>Paper trade · Local history</span><button class="btn btn-sm btn-outline" onclick="deleteClosedTrade('${tradeId}')" title="Delete this local trade record">Delete Trade</button></div>
      </article>`;
  };
  host.innerHTML = `<div class="trade-history-days">${sortedDays.map(([day, trades]) => {
    const orderedTrades = [...trades].sort((a, b) => Date.parse(b.closed_at || '') - Date.parse(a.closed_at || ''));
    const totals = orderedTrades.reduce((sum, trade) => {
      const flow = tradeCashFlow(trade);
      sum.sent += flow.sent;
      sum.received += flow.received;
      sum.pnl += Number(trade.realized_pnl) || 0;
      return sum;
    }, { sent: 0, received: 0, pnl: 0 });
    const pnlClass = totals.pnl >= 0 ? 'positive' : 'negative';
    return `<section class="trade-history-day">
      <div class="trade-history-day-head"><div><h3>${esc(dayLabelIST(day))}</h3><span>${orderedTrades.length} closed trade${orderedTrades.length === 1 ? '' : 's'}</span></div>
        <strong class="trade-history-day-pnl ${pnlClass}">${totals.pnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(totals.pnl))}<small>Daily P&amp;L</small></strong>
      </div>
      <div class="trade-history-day-totals">
        <div><span>Invested</span><strong>₹${formatMoney(totals.sent)}</strong></div>
        <div><span>Returned</span><strong>₹${formatMoney(totals.received)}</strong></div>
        <div class="${pnlClass}"><span>Daily P&amp;L</span><strong>${totals.pnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(totals.pnl))}</strong></div>
      </div>
      <div class="trade-history-grid">${orderedTrades.map(renderTradeCard).join('')}</div>
    </section>`;
  }).join('')}</div>`;
}

async function resetTakenTrades() {
  const count = pnlPositions.length + closedPnlTrades.length;
  if (!count) { showToast('There are no taken trades to reset.', 'info'); return; }
  if (!window.confirm(`Permanently remove all ${count} active and closed paper trades from this device? Your account balance will stay unchanged.`)) return;
  try {
    const response = await fetch('/api/trades/closed', { method: 'DELETE', cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Trade history reset failed');
    applyWalletBalanceSnapshot(result.wallet_settings);
    pnlPositions = [];
    closedPnlTrades = [];
    syncedOpenPositionIds.clear();
    portfolioPnlHistories = {};
    localStorage.setItem('tradex.pnlPositions', '[]');
    savePortfolioPnlHistories();
    localStorage.removeItem('tradex.portfolioPnlHistory');
    renderPnl();
    renderClosedTrades();
    updatePnlSummary(0, 0, 0, 0);
    renderPairs();
    showToast('All active and closed trades were removed. Your balance is unchanged.', 'success');
  } catch (err) {
    showToast(`Could not reset trades: ${err.message}`, 'error');
  }
}

async function deleteClosedTrade(encodedId) {
  const positionId = decodeURIComponent(String(encodedId || ''));
  if (!positionId || !window.confirm('Delete this closed trade from local history? This cannot be undone.')) return;
  try {
    await fetch(`/api/trades/closed/${encodeURIComponent(positionId)}`, { method: 'DELETE', cache: 'no-store' }).then(async response => {
      const contentType = response.headers.get('content-type') || '';
      const body = contentType.includes('application/json')
        ? await response.json()
        : { error: (await response.text()).trim() || `HTTP ${response.status}` };
      if (!response.ok) throw new Error(body.error || 'Delete failed');
      return body;
    });
    closedPnlTrades = closedPnlTrades.filter(trade => String(trade.position_id || trade.position?.id) !== positionId);
    renderClosedTrades();
    renderPnl(false);
    renderPairs();
    showToast('Trade removed from local history.', 'success');
  } catch (err) {
    showToast(`Could not delete trade: ${err.message}`, 'error');
  }
}

async function exitPnlPosition(id, options = {}) {
  const positionKey = String(id);
  if (safeExitBusyPositions.has(positionKey)) return;
  const position = pnlPositions.find(item => String(item.id) === String(id));
  if (!position) return;
  position.opened_at = position.opened_at || position.created_at
    || (Number(position.id) ? new Date(Number(position.id)).toISOString() : new Date().toISOString());
  const lotSize = Number(position.lot_size || position.units || latestState?.market_lot_sizes?.[position.index])
    || Number((cfg.indices || []).find(x => String(x.name).toUpperCase() === String(position.index).toUpperCase())?.lot_size)
    || (String(position.index).toUpperCase() === 'SENSEX' ? 20 : 65);
  const sourceLegs = position.legs?.length
    ? position.legs.map(leg => ({ side: leg.type, strike: Number(leg.strike), entry: Number(leg.entryPrice), lots: Number(leg.lots), lotSize }))
    : [
        ...(Number(position.callStrike) > 0 ? [{ side: 'CE', strike: Number(position.callStrike), entry: Number(position.callEntry), lots: Number(position.callLots), lotSize }] : []),
        ...(Number(position.putStrike) > 0 ? [{ side: 'PE', strike: Number(position.putStrike), entry: Number(position.putEntry), lots: Number(position.putLots), lotSize }] : [])
      ];
  if (!sourceLegs.length) {
    showToast('This position has no valid legs to exit.', 'error');
    return;
  }
  const exitLegs = sourceLegs.map(leg => {
    const quote = pnlQuote(position, leg.strike, leg.side);
    const exitPrice = quote?.price > 0 ? quote.price : leg.entry;
    return { ...leg, entry_price: leg.entry, exit_price: exitPrice, price_source: quote?.source || 'Entry price fallback', pnl: (exitPrice - leg.entry) * leg.lots * leg.lotSize };
  });
  const realizedPnl = exitLegs.reduce((total, leg) => total + leg.pnl, 0);
  const exitSpot = pnlLiveSpot(position, false);
  const positionSnapshot = JSON.parse(JSON.stringify(position));
  if (exitSpot > 0) positionSnapshot.exit_spot = exitSpot;
  if (positionSnapshot.auto_entry === true) {
    positionSnapshot.auto_trade_cooldown_seconds = getAutoTradeCooldownSeconds();
  }
  safeExitBusyPositions.add(positionKey);
  try {
    const closeRequest = () => api('/api/trades/closed', {
      position_id: String(position.id),
      opened_at: position.opened_at,
      position: positionSnapshot,
      exit_spot: exitSpot > 0 ? exitSpot : null,
      exit_legs: exitLegs,
      realized_pnl: realizedPnl,
      exit_reason: options.reason || 'Manual exit'
    });
    // The in-memory Set only serializes this tab. Web Locks serialize close
    // requests across every TradeX tab in this browser profile.
    const result = navigator.locks?.request
      ? await navigator.locks.request(`tradex-close-${positionKey}`, closeRequest)
      : await closeRequest();
    applyWalletBalanceSnapshot(result.wallet_settings);
    // Another dashboard tab may have closed this position first. The API
    // returns that canonical close on duplicate requests so both tabs can
    // converge without repeated "already closed" errors.
    closedPnlTrades = closedPnlTrades.filter(trade => String(trade.position_id || trade.position?.id) !== positionKey);
    closedPnlTrades.unshift(result.trade);
    pnlPositions = pnlPositions.filter(item => String(item.id) !== String(id));
    const savedPosition = result.trade?.position || positionSnapshot;
    const savedPnl = Number(result.trade?.realized_pnl);
    const canonicalPnl = Number.isFinite(savedPnl) ? savedPnl : realizedPnl;
    if (!result.already_closed) {
      logActivity(`Paper trade exited: ${position.index} ${position.strategy || 'options position'}, ${exitLegs.map(leg => `${leg.strike} ${leg.side}`).join(' + ')}, ${options.reason || 'Manual exit'}, realized P&L ${canonicalPnl >= 0 ? '+' : '−'}₹${formatMoney(Math.abs(canonicalPnl))}.`);
    }
    rearmPairAutoEntryAfterExit(savedPosition);
    localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
    renderPnl();
    renderClosedTrades();
    await loadPaperAccount();
    // A closed trade changes realized P&L and therefore available paper funds.
    // Refresh the selected market's budget against that balance and return to
    // Terminal & Pairs after every manual or automatic exit.
    updateTerminalBalanceDisplay();
    renderPairs();
    showPageTab('terminal');
    if (!result.already_closed) showToast('Paper trade exited and saved to local trade history.', 'success');
  } catch (err) {
    // A different tab or an earlier request may already have persisted this
    // position's exit. The backend enforces one closed record per position id;
    // reconcile the stale local open card instead of retrying it every poll.
    if (/already been closed/i.test(String(err.message || ''))) {
      pnlPositions = pnlPositions.filter(item => String(item.id) !== positionKey);
      localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
      if (options.automatic) rearmPairAutoEntryAfterExit(position);
      renderPnl();
      await loadClosedTrades();
      updateTerminalBalanceDisplay();
      renderPairs();
      renderClosedTrades();
    } else showToast(`Could not save exit: ${err.message}`, 'error');
  } finally {
    safeExitBusyPositions.delete(positionKey);
  }
}

function openSafeExitSettings(id) {
  const position = pnlPositions.find(item => String(item.id) === String(id));
  if (!position) return;
  document.getElementById('safeExitPositionId').value = String(id);
  document.getElementById('safeExitModalTitle').textContent = position.safe_exit ? 'Edit Take Profit / Stop Loss' : 'Set Take Profit / Stop Loss';
  document.getElementById('safeExitTargetMin').value = position.safe_exit?.target_min ?? '';
  document.getElementById('safeExitTargetMax').value = position.safe_exit?.target_max ?? '';
  document.getElementById('safeExitStopLoss').value = position.safe_exit?.stop_loss ?? '';
  document.getElementById('safeExitError').textContent = '';
  document.getElementById('safeExitModal').classList.add('open');
}

function closeSafeExitSettings() {
  document.getElementById('safeExitModal').classList.remove('open');
}

function saveSafeExitSettings() {
  const id = document.getElementById('safeExitPositionId').value;
  const position = pnlPositions.find(item => String(item.id) === id);
  const error = document.getElementById('safeExitError');
  if (!position) return;
  const parse = elementId => {
    const raw = document.getElementById(elementId).value.trim();
    return raw === '' ? 0 : Number(raw);
  };
  const targetMin = parse('safeExitTargetMin');
  const targetMax = parse('safeExitTargetMax');
  const stopLoss = parse('safeExitStopLoss');
  if (![targetMin, targetMax, stopLoss].every(value => Number.isFinite(value) && value >= 0)
      || (targetMin > 0 && targetMax > 0 && targetMin > targetMax)
      || (targetMax === 0 && stopLoss === 0)) {
    error.textContent = 'Set a target maximum or stop loss. Target amounts must be positive and minimum cannot exceed maximum.';
    return;
  }
  position.safe_exit = { target_min: targetMin, target_max: targetMax, stop_loss: stopLoss };
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  closeSafeExitSettings();
  renderPnl();
  showToast('Take profit / stop loss saved for this open paper position.', 'success');
}

function maybeTriggerSafeExit(position, pnl) {
  const rules = position.safe_exit;
  if (!rules || safeExitBusyPositions.has(String(position.id))) return;
  const openedAt = Date.parse(position.opened_at || position.created_at || '');
  if (Number.isFinite(openedAt) && Date.now() - openedAt < getMinimumTradeHoldSeconds() * 1000) return;
  const target = Number(rules.target_max) || 0;
  const stop = Number(rules.stop_loss) || 0;
  const reason = target > 0 && pnl >= target ? `Safe exit target reached (₹${formatMoney(target)})`
    : stop > 0 && pnl <= -stop ? `Safe exit stop loss reached (₹${formatMoney(stop)})` : '';
  if (!reason) return;
  logActivity(`${position.index || 'Position'} safe exit triggered: ${reason}; live P&L ₹${formatMoney(pnl)}.`);
  showToast(`${position.index || 'Position'}: ${reason}. Exiting paper trade.`, target > 0 && pnl >= target ? 'success' : 'error');
  exitPnlPosition(position.id, { automatic: true, reason });
}

function positionSafeExitSummary(position) {
  const target = Number(position?.safe_exit?.target_max) || 0;
  const stop = Number(position?.safe_exit?.stop_loss) || 0;
  return `<div class="pnl-safe-exit-summary" aria-label="Configured automatic exit limits">
    ${target > 0 ? `<span class="pnl-safe-exit-target"><small>TP</small><strong>+₹${formatMoney(target)}</strong></span>` : ''}
    ${stop > 0 ? `<span class="pnl-safe-exit-stop"><small>SL</small><strong>−₹${formatMoney(stop)}</strong></span>` : ''}
    ${target <= 0 && stop <= 0 ? '<span class="pnl-safe-exit-empty">No TP / SL set</span>' : ''}
    <button type="button" class="btn btn-outline btn-sm safe-exit-button" onclick="openSafeExitSettings(${Number(position.id)})" aria-label="Edit take profit and stop loss for this open position">✎ Edit TP / SL</button>
  </div>`;
}

function openPnlModal() {
  document.getElementById('pnlFormError').textContent = '';
  const select = document.getElementById('pnlIndex');
  select.innerHTML = [['equity', 'Equity'], ['commodity', 'Commodity']].map(([category, label]) => {
    const entries = (cfg.indices || []).filter(item => (item.category || 'equity') === category && isInstrumentActive(item.name));
    return entries.length ? `<optgroup label="${label}">${entries.map(item => `<option value="${esc(item.name)}">${esc(item.display_name || item.name)}</option>`).join('')}</optgroup>` : '';
  }).join('');
  populatePnlExpiries();
  document.getElementById('pnlModal').classList.add('open');
}

function closePnlModal() {
  document.getElementById('pnlModal').classList.remove('open');
}

function populatePnlExpiries() {
  const name = document.getElementById('pnlIndex').value;
  const rows = latestState?.rows || [];
  const cache = Object.values(latestState?.last_option_prices || {});
  const expiries = [...new Set([
    ...rows.filter(x => x.index === name && x.expiry).map(x => String(x.expiry)),
    ...cache.filter(x => x.index === name && x.expiry).map(x => String(x.expiry))
  ])];
  const sel = document.getElementById('pnlExpiry');
  sel.innerHTML = expiries.map(x => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
  if (!expiries.length) sel.innerHTML = '<option value="">Latest available</option>';
}

async function savePnlPosition() {
  const val = id => document.getElementById(id).value.trim();
  const entrySpot = snapshotUnderlyingSpot(val('pnlIndex'));
  const item = {
    id: Date.now(),
    index: val('pnlIndex'),
    expiry: val('pnlExpiry'),
    isPack: true,
    strategy: 'Manual Options Position',
    lot_size: pnlLotSize({ index: val('pnlIndex') }),
    spot: entrySpot,
    entry_spot: entrySpot,
    callStrike: Number(val('pnlCallStrike')),
    callEntry: Number(val('pnlCallEntry')),
    callLots: Number(val('pnlCallLots')),
    putStrike: Number(val('pnlPutStrike')),
    putEntry: Number(val('pnlPutEntry')),
    putLots: Number(val('pnlPutLots')),
    target: Number(val('pnlTarget')),
    alerted: false
  };

  if (!item.index || !(item.callStrike > 0) || !(item.putStrike > 0) || !(item.callEntry > 0) || !(item.putEntry > 0)
      || !Number.isInteger(item.callLots) || item.callLots <= 0 || !Number.isInteger(item.putLots) || item.putLots <= 0) {
    document.getElementById('pnlFormError').textContent = 'Please provide valid strikes, positive entry prices and lot sizes.';
    return;
  }

  item.legs = [
    { key: 'CE', label: 'Call', strike: item.callStrike, type: 'CE', moneyness: 'MANUAL', entryPrice: item.callEntry, lots: item.callLots },
    { key: 'PE', label: 'Put', strike: item.putStrike, type: 'PE', moneyness: 'MANUAL', entryPrice: item.putEntry, lots: item.putLots }
  ].map(leg => ({ ...leg, invested: leg.entryPrice * leg.lots * item.lot_size }));
  item.opened_at = new Date().toISOString();
  const requiredCapital = pnlPositionInvestment(item);
  const marketAvailable = getMarketPaperAvailableBalance(item.index);
  if (requiredCapital > marketAvailable + 0.005) {
    document.getElementById('pnlFormError').textContent = `Not enough market-wallet balance. This position needs ₹${formatMoney(requiredCapital)}; available: ₹${formatMoney(marketAvailable)}.`;
    return;
  }

  try {
    await reservePaperPosition(item);
  } catch (error) {
    document.getElementById('pnlFormError').textContent = `Could not reserve market funds: ${error.message}`;
    return;
  }
  pnlPositions.push(item);
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  logActivity(`Paper trade entered: ${item.index} ${item.callStrike} CE + ${item.putStrike} PE, ${item.callLots}:${item.putLots} lots.`);
  closePnlModal();
  renderPnl();
  renderPairs();
  showToast('Options position saved!', 'success');
}

async function addPairToPnl(encodedIndex, encodedExpiry, callStrike, putStrike, callEntry, putEntry, callLots, putLots, lotSize, safeExit = null, walletAutoEntry = false) {
  const index = decodeURIComponent(encodedIndex);
  const expiry = decodeURIComponent(encodedExpiry);
  const rows = latestState?.rows || [];
  const indexConfig = (cfg.indices || []).find(item => String(item.name).toUpperCase() === index.toUpperCase()) || { name: index };
  const callRow = rows.find(row => String(row.index).toUpperCase() === index.toUpperCase() && Number(row.strike) === Number(callStrike) && (!expiry || String(row.expiry) === expiry));
  const putRow = rows.find(row => String(row.index).toUpperCase() === index.toUpperCase() && Number(row.strike) === Number(putStrike) && (!expiry || String(row.expiry) === expiry));
  const entrySpot = snapshotUnderlyingSpot(index);
  const position = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    opened_at: new Date().toISOString(),
    isPack: true,
    index,
    expiry,
    strategy: 'Affordable Symmetric Pair',
    auto_entry: walletAutoEntry === true,
    lot_size: Number(lotSize),
    spot: entrySpot,
    entry_spot: entrySpot,
    atm_strike: 0,
    target: 0,
    alerted: false,
    history: [],
    legs: [
      { key: 'CE', label: 'Call', strike: Number(callStrike), type: 'CE', moneyness: 'PAIR', entryPrice: Number(callEntry), lots: Number(callLots), invested: Number(callEntry) * Number(callLots) * Number(lotSize), groww_url: callRow?.chart_urls?.CE || callRow?.groww_ce_url || makeGrowUrl(indexConfig, expiry, callStrike, 'CE', rows) },
      { key: 'PE', label: 'Put', strike: Number(putStrike), type: 'PE', moneyness: 'PAIR', entryPrice: Number(putEntry), lots: Number(putLots), invested: Number(putEntry) * Number(putLots) * Number(lotSize), groww_url: putRow?.chart_urls?.PE || putRow?.groww_pe_url || makeGrowUrl(indexConfig, expiry, putStrike, 'PE', rows) }
    ]
  };
  const requiredCapital = pnlPositionInvestment(position);
  const available = getMarketPaperAvailableBalance(index);
  const selectedBudget = walletAutoEntry ? available : getPairRecommendationBudget(index);
  if (requiredCapital > available + 0.005 || requiredCapital > selectedBudget + 0.005) {
    showToast(`Adjusted pair needs ₹${formatMoney(requiredCapital)}; your recommendation budget is ₹${formatMoney(selectedBudget)} and available funds are ₹${formatMoney(available)}.`, 'error');
    return false;
  }
  if (safeExit && (Number(safeExit.target_max) > 0 || Number(safeExit.stop_loss) > 0)) position.safe_exit = safeExit;
  try {
    await reservePaperPosition(position);
  } catch (error) {
    showToast(`Could not enter ${index} paper trade: ${error.message}`, 'error');
    return false;
  }
  pnlPositions.push(position);
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  const entryMode = walletAutoEntry ? 'Automated paper trade entered' : 'Paper trade entered';
  const walletStrategy = String(walletSettings?.markets?.[index]?.strategy || 'wallet').toUpperCase();
  logActivity(`${entryMode}: ${index} ${callStrike} CE + ${putStrike} PE, ${callLots}:${putLots} lots${walletAutoEntry ? ` using ${walletStrategy}` : ''}.`);
  renderPnl();
  renderPairs();
  showPageTab('pnl');
  showToast(`Added ${index} ${callStrike} CE + ${putStrike} PE as one paper position.`, 'success');
  return true;
}

let editingPnlPositionId = null;
let editingPnlLegs = [];

function openEditPnlPosition(id) {
  const position = pnlPositions.find(item => String(item.id) === String(id));
  if (!position) return;
  editingPnlPositionId = position.id;
  if (position.legs?.length) {
    editingPnlLegs = position.legs.map(leg => ({ type: leg.type, strike: leg.strike, entry: leg.entryPrice, lots: leg.lots, target: leg }));
  } else {
    editingPnlLegs = [
      ...(Number(position.callStrike) > 0 ? [{ type: 'CE', strike: position.callStrike, entry: position.callEntry, lots: position.callLots, target: position }] : []),
      ...(Number(position.putStrike) > 0 ? [{ type: 'PE', strike: position.putStrike, entry: position.putEntry, lots: position.putLots, target: position }] : [])
    ];
  }
  document.getElementById('pnlEditError').textContent = '';
  document.getElementById('pnlEditLegFields').innerHTML = editingPnlLegs.map((leg, index) => `
    <div class="form-row" style="align-items:end;">
      <div class="form-group"><label>${esc(leg.strike)} ${esc(leg.type)} Entry Price (₹)</label><input class="form-control" id="pnlEditEntry${index}" type="number" min="0.01" step="any" value="${Number(leg.entry) || 0}"></div>
      <div class="form-group"><label>${esc(leg.strike)} ${esc(leg.type)} Lots</label><input class="form-control" id="pnlEditLots${index}" type="number" min="1" step="1" value="${Number(leg.lots) || 1}"></div>
    </div>
  `).join('');
  document.getElementById('pnlEditModal').classList.add('open');
}

function closeEditPnlPosition() {
  document.getElementById('pnlEditModal').classList.remove('open');
  editingPnlPositionId = null;
  editingPnlLegs = [];
}

async function saveEditedPnlPosition() {
  const position = pnlPositions.find(item => String(item.id) === String(editingPnlPositionId));
  if (!position) return closeEditPnlPosition();
  const lotSize = Number(position.lot_size || position.units || latestState?.market_lot_sizes?.[position.index]) || 1;
  const edits = editingPnlLegs.map((leg, index) => ({
    ...leg,
    entry: Number(document.getElementById(`pnlEditEntry${index}`).value),
    lots: Number(document.getElementById(`pnlEditLots${index}`).value)
  }));
  if (edits.some(leg => !(leg.entry > 0) || !Number.isInteger(leg.lots) || leg.lots < 1)) {
    document.getElementById('pnlEditError').textContent = 'Enter a positive entry price and a whole number of lots for every leg.';
    return;
  }
  const previousInvestment = pnlPositionInvestment(position);
  const proposedInvestment = edits.reduce((sum, leg) => sum + leg.entry * leg.lots * lotSize, 0);
  const availableIncludingCurrent = getMarketPaperAvailableBalance(position.index) + previousInvestment;
  if (proposedInvestment > availableIncludingCurrent + 0.005) {
    document.getElementById('pnlEditError').textContent = `Not enough available balance. This change needs ₹${formatMoney(proposedInvestment)}; maximum for this position is ₹${formatMoney(Math.max(0, availableIncludingCurrent))}.`;
    return;
  }
  const previousPosition = JSON.parse(JSON.stringify(position));
  edits.forEach(leg => {
    if (position.legs?.length) {
      leg.target.entryPrice = leg.entry;
      leg.target.lots = leg.lots;
      leg.target.invested = leg.entry * leg.lots * lotSize;
    } else if (leg.type === 'CE') {
      position.callEntry = leg.entry;
      position.callLots = leg.lots;
    } else {
      position.putEntry = leg.entry;
      position.putLots = leg.lots;
    }
  });
  try {
    await reservePaperPosition(position);
  } catch (error) {
    Object.assign(position, previousPosition);
    document.getElementById('pnlEditError').textContent = `Could not update reserved trade funds: ${error.message}`;
    return;
  }
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  closeEditPnlPosition();
  renderPnl();
  renderPairs();
  showToast('Position entry and lot sizes updated.', 'success');
}

async function removePnlPosition(id) {
  const position = pnlPositions.find(item => String(item.id) === String(id));
  if (!position) return;
  try {
    const response = await fetch(`/api/trades/open/${encodeURIComponent(String(id))}`, { method: 'DELETE', cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not release reserved funds');
    applyWalletBalanceSnapshot(result.wallet_settings);
  } catch (error) {
    showToast(`Could not remove position: ${error.message}`, 'error');
    return;
  }
  pnlPositions = pnlPositions.filter(x => x.id !== id);
  localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
  renderPnl();
  renderPairs();
  showToast('Position removed.', 'info');
}

// ==========================================================================
// Automation & Google Sheets Hub
// ==========================================================================
async function toggleScraping() {
  const btn = document.getElementById('scrapeBtn');
  if (btn) btn.disabled = true;

  try {
    const s = await api('/api/scraping', { enabled: !scrapingOn });
    scrapingOn = s.enabled;
    showToast(scrapingOn ? 'Webscraping engine started!' : 'Webscraping engine stopped.', scrapingOn ? 'success' : 'info');
    await poll();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function triggerScanAllCharts() {
  const btn = document.getElementById('scanChartsBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Scanning charts…';
  }
  try {
    await api('/api/scan_all_charts', {});
    showToast('Full strike chart sweep started in background!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '⚡ Sweep All Strike Charts';
    }
  }
}

function renderSheetsProgress(s) {
  const label = document.getElementById('sheetsProgressText');
  const count = document.getElementById('sheetsProgressCount');
  const bar = document.getElementById('sheetsProgressBar');
  if (!label || !bar) return;

  let pct = 0;
  if (s.sheets_error) {
    label.textContent = `Sync Error: ${s.sheets_error}`;
    if (count) count.textContent = '';
    bar.classList.remove('busy');
  } else if (s.sheets_write_started) {
    label.textContent = 'Pushing batch snapshot to Google Sheets now…';
    if (count) count.textContent = 'Writing…';
    pct = 100;
    bar.classList.add('busy');
  } else if (s.sheets_pending && s.sheets_next_write_at) {
    const remaining = Math.max(0, Math.ceil(s.sheets_next_write_at - Date.now() / 1000));
    const duration = Math.max(1, s.sheets_wait_seconds || 3);
    const elapsed = Math.max(0, duration - remaining);
    pct = Math.min(100, Math.round((elapsed / duration) * 100));
    label.textContent = remaining <= 3 ? `Writing to Sheets in ${remaining}s…` : `Next Sheets sync in ${remaining}s`;
    if (count) count.textContent = `${pct}%`;
    bar.classList.toggle('busy', remaining <= 3);
  } else if (s.sheets_last_write) {
    label.textContent = `Synced successfully · ${s.sheets_rows_written} rows written`;
    if (count) count.textContent = 'Ready';
    pct = 100;
    bar.classList.remove('busy');
  } else {
    label.textContent = s.scanning ? 'Collecting latest chart snapshots…' : 'Sheets sync idle';
    if (count) count.textContent = '';
    bar.classList.remove('busy');
  }
  bar.style.width = `${pct}%`;
}

// Configured Indices Manager
function renderIndicesList() {
  refreshIndexChooser();
  const list = document.getElementById('indicesList');
  if (!list) return;

  if (!cfg.indices?.length) {
    list.innerHTML = '<div style="color: var(--text-muted); padding: 12px;">No market sources configured yet.</div>';
    return;
  }

  list.innerHTML = cfg.indices.map((x, i) => `
    <div style="background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); padding: 12px 14px; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; gap: 12px;">
      <div>
        <div style="font-weight: 700; font-size: 14px; color: var(--text-main);">${esc(x.display_name || x.name)}</div>
        <div style="font-size: 11px; color: var(--text-dim); margin-top: 2px;">
          ${esc(x.category || 'equity')} · ${esc(x.url)} · ${x.category === 'commodity' ? `Multiplier: ${latestState?.market_lot_sizes?.[x.name] || x.lot_size}×` : `Lot: ${latestState?.market_lot_sizes?.[x.name] || x.lot_size || (x.name.toUpperCase() === 'SENSEX' ? 20 : 65)}`} · ${x.browser_rendered ? 'Chrome Engine' : 'Static HTML'}
        </div>
      </div>
      <div style="display: flex; gap: 6px;">
        <button class="btn btn-sm" onclick="editIndex(${i})">Edit</button>
        <button class="btn btn-sm btn-danger" onclick="removeIndex(${i})">Remove</button>
      </div>
    </div>
  `).join('');
}

function openIndexModal() {
  editingIndex = -1;
  document.getElementById('indexModalTitle').textContent = 'Add Market Source';
  ['idxName', 'idxDisplayName', 'idxUrl', 'idxExpiry', 'idxStrikes', 'idxUnderlyingSelector', 'idxRowSelector', 'selExpiry', 'selStrike', 'selCall', 'selPut'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  document.getElementById('idxCategory').value = 'equity';
  document.getElementById('idxBrowserRendered').checked = true;
  document.getElementById('indexFormError').textContent = '';
  document.getElementById('indexModal').classList.add('open');
}

function editIndex(i) {
  const x = cfg.indices[i];
  openIndexModal();
  editingIndex = i;
  document.getElementById('indexModalTitle').textContent = `Edit Index: ${x.name}`;
  document.getElementById('idxName').value = x.name || '';
  document.getElementById('idxDisplayName').value = x.display_name || x.name || '';
  document.getElementById('idxCategory').value = x.category || 'equity';
  document.getElementById('idxUrl').value = x.url || '';
  document.getElementById('idxRowSelector').value = x.row_selector || '';
  document.getElementById('idxUnderlyingSelector').value = x.underlying_selector || '';
  document.getElementById('idxExpiry').value = x.selected_expiry || '';
  document.getElementById('idxStrikes').value = (x.strikes || []).join(', ');
  document.getElementById('idxBrowserRendered').checked = !!x.browser_rendered;
  ['expiry', 'strike', 'call', 'put'].forEach(k => {
    const el = document.getElementById('sel' + k.charAt(0).toUpperCase() + k.slice(1));
    if (el) el.value = x.selectors?.[k] || '';
  });
}

function closeIndexModal() {
  document.getElementById('indexModal').classList.remove('open');
}

async function saveIndexForm() {
  const val = id => document.getElementById(id)?.value.trim() || '';
  const x = {
    name: val('idxName'),
    category: document.getElementById('idxCategory').value,
    display_name: val('idxDisplayName') || val('idxName'),
    url: val('idxUrl'),
    underlying_selector: val('idxUnderlyingSelector'),
    selected_expiry: val('idxExpiry'),
    strikes: val('idxStrikes').split(',').map(s => s.trim()).filter(Boolean),
    browser_rendered: document.getElementById('idxBrowserRendered').checked,
    row_selector: val('idxRowSelector'),
    exclude_illiquid: editingIndex >= 0 ? !!cfg.indices[editingIndex].exclude_illiquid : false,
    lot_size: editingIndex >= 0 ? Number(cfg.indices[editingIndex].lot_size) || (val('idxName').toUpperCase() === 'SENSEX' ? 20 : 65) : (val('idxCategory') === 'commodity' ? (val('idxName').toUpperCase() === 'GOLDM' ? 100 : (val('idxName').toUpperCase() === 'SILVERM' ? 5 : (val('idxName').toUpperCase() === 'CRUDEOILM' ? 10 : 1))) : (val('idxName').toUpperCase() === 'SENSEX' ? 20 : 65)),
    selectors: {
      expiry: val('selExpiry'),
      strike: val('selStrike'),
      call: val('selCall'),
      put: val('selPut')
    }
  };

  try {
    if (!x.name || !x.url) throw new Error('Index Name and URL are required.');
    if (editingIndex < 0) cfg.indices.push(x);
    else cfg.indices[editingIndex] = x;
    await api('/api/config', cfg);
    renderIndicesList();
    closeIndexModal();
    showToast('Index source saved!', 'success');
    poll();
  } catch (err) {
    document.getElementById('indexFormError').textContent = err.message;
  }
}

async function removeIndex(i) {
  if (!confirm(`Are you sure you want to remove ${cfg.indices[i].name}?`)) return;
  cfg.indices.splice(i, 1);
  await api('/api/config', cfg);
  renderIndicesList();
  showToast('Index removed.', 'info');
  poll();
}

// Google Sheets Modal
function openSheetsModal() {
  fillSheetsForm();
  fillPaperBalanceSettings();
  renderPairs();
  document.getElementById('sheetsModal').classList.add('open');
}

function closeSheetsModal() {
  document.getElementById('sheetsModal').classList.remove('open');
}

function fillSheetsForm() {
  const s = cfg.sheets || {};
  const en = document.getElementById('sheetsEnabled');
  if (en) en.checked = !!s.enabled;
  const idEl = document.getElementById('sheetId');
  if (idEl) idEl.value = s.spreadsheet_id || '';
  const wsEl = document.getElementById('sheetWorksheet');
  if (wsEl) wsEl.value = s.worksheet || 'Options';
  const credEl = document.getElementById('sheetCredentials');
  if (credEl) credEl.value = s.credentials_file || '';
}

async function loadPaperAccount() {
  try {
    const [account, wallets] = await Promise.all([api('/api/paper-account'), api('/api/wallet-settings')]);
    paperAccountBalance = Math.max(0, Number(account.balance) || 0);
    applyWalletBalanceSnapshot(wallets);
    await syncStoredOpenPositions();
    updatePnlSummary(0, 0, pnlPositions.length, 0);
    updateTerminalBalanceDisplay();
    renderPairs();
  } catch (err) {
    console.warn('Paper-trading balance could not be loaded:', err);
  }
}

async function loadOpenPaperPositions() {
  try {
    const serverPositions = await api('/api/trades/open');
    if (!Array.isArray(serverPositions)) return;
    const byId = new Map(pnlPositions.map(position => [String(position.id), position]));
    // The local ledger remains a migration source for positions made before
    // open trades were stored in SQLite. Server copies are authoritative for
    // positions created or edited after the shared ledger was introduced.
    serverPositions.forEach(position => byId.set(String(position.id), position));
    pnlPositions = [...byId.values()];
    localStorage.setItem('tradex.pnlPositions', JSON.stringify(pnlPositions));
    renderPnl();
  } catch (error) {
    console.warn('Open paper positions could not be loaded from the shared ledger:', error);
  }
}

function fillPaperBalanceSettings() {
  const input = document.getElementById('paperBalanceInput');
  if (input) input.value = paperAccountBalance;
  const balance = document.getElementById('paperBalanceInSettings');
  if (balance) balance.textContent = `₹${formatMoney(paperAccountBalance)}`;
  const available = document.getElementById('paperAvailableInSettings');
  if (available) {
    const amount = paperAvailableBalance();
    available.textContent = `${amount < 0 ? '−' : ''}₹${formatMoney(Math.abs(amount))}`;
  }
}

async function savePaperBalance() {
  const input = document.getElementById('paperBalanceInput');
  const balance = Number(input?.value);
  if (!Number.isFinite(balance) || balance < 0 || balance > 1_000_000_000_000_000) {
    showToast('Enter a valid balance of ₹0 or more.', 'error');
    return;
  }
  const button = document.getElementById('savePaperBalanceButton');
  if (button) { button.disabled = true; button.textContent = 'Saving…'; }
  try {
    const saved = await api('/api/paper-account', { balance });
    if (!saved.ok || Number(saved.balance) !== balance) throw new Error('The server did not confirm the new balance.');
    applyWalletBalanceSnapshot(saved.wallet_settings);
    paperAccountBalance = Number(saved.balance);
    updatePnlSummary(0, 0, pnlPositions.length, 0);
    fillPaperBalanceSettings();
    renderPairs();
    showToast(`Paper-trading balance saved: ₹${formatMoney(paperAccountBalance)}.`, 'success');
  } catch (err) {
    showToast(`Could not save balance: ${err.message}`, 'error');
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Save Balance'; }
  }
}

async function saveSheetsForm() {
  cfg.sheets = {
    enabled: document.getElementById('sheetsEnabled').checked,
    spreadsheet_id: document.getElementById('sheetId').value.trim(),
    worksheet: document.getElementById('sheetWorksheet').value.trim(),
    credentials_file: document.getElementById('sheetCredentials').value.trim()
  };
  try {
    await api('/api/config', cfg);
    closeSheetsModal();
    showToast('Google Sheets settings saved!', 'success');
  } catch (err) {
    alert(err.message);
  }
}

// ==========================================================================
// Activity Logs
// ==========================================================================
function filterLogs(level) {
  currentLogLevel = level;
  document.querySelectorAll('.log-filter-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.level === level);
  });
  renderLogs();
}

function renderLogs() {
  const list = document.getElementById('activityLogList');
  if (!list) return;

  let localLogs = [];
  try { localLogs = JSON.parse(localStorage.getItem('tradex.activityLogs') || '[]'); } catch (_) {}
  const logs = [...(latestState?.logs || []), ...(Array.isArray(localLogs) ? localLogs : [])]
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
  let filtered = logs;
  if (currentLogLevel !== 'all') {
    filtered = logs.filter(l => l.level === currentLogLevel);
  }

  if (!filtered.length) {
    list.innerHTML = '<div style="color: var(--text-dim); padding: 14px; text-align: center;">No activity logs recorded yet.</div>';
    return;
  }

  list.innerHTML = filtered.map(l => {
    const timeStr = new Date(l.time).toLocaleTimeString();
    return `
      <div class="log-entry">
        <span class="log-time">${esc(timeStr)}</span>
        <span class="log-badge ${esc(l.level)}">${esc(l.level)}</span>
        <span class="log-msg">${esc(l.message)}</span>
      </div>
    `;
  }).join('');
}

// ==========================================================================
// Master Polling Loop
// ==========================================================================
let lastSnapshotSaveTime = 0;

async function getFrontendState() {
  try {
    scraperAppConnected = true;
    return await api('/api/state');
  } catch (error) {
    scraperAppConnected = false;
    throw error;
  }
}

async function poll() {
  if (pollBusy) return;
  pollBusy = true;

  try {
    const s = await getFrontendState();

    // Persistence & Fallback: Throttle localStorage saving to once every 5 seconds to eliminate synchronous storage jank
    const now = Date.now();
    if (s.rows && s.rows.length) {
      if (now - lastSnapshotSaveTime > 5000) {
        lastSnapshotSaveTime = now;
        localStorage.setItem('tradex.lastSnapshotData', JSON.stringify({
          rows: s.rows,
          underlying_prices: s.underlying_prices,
          last_update: s.last_update
        }));
      }
    } else {
      // Keep the last in-memory view while scraping is paused. Read the saved
      // browser snapshot only once, instead of parsing it on every idle poll.
      if (!s.enabled && latestState?.rows?.length) {
        s.rows = latestState.rows;
        s.underlying_prices = s.underlying_prices || latestState.underlying_prices || {};
        s.last_update = s.last_update || latestState.last_update;
      } else if (!latestState?.rows?.length) {
        const backup = localStorage.getItem('tradex.lastSnapshotData');
        if (backup) {
        try {
          const parsed = JSON.parse(backup);
          if (parsed.rows?.length) {
            s.rows = parsed.rows;
            s.is_cached = true;
            if (!s.underlying_prices || !Object.keys(s.underlying_prices).length) {
              s.underlying_prices = parsed.underlying_prices || {};
            }
            if (!s.last_update) s.last_update = parsed.last_update;
          }
        } catch (_) {}
        }
      }
    }

    latestState = s;
    window.latestState = s;
    if (s.wallet_settings && typeof s.wallet_settings === 'object') {
      const previousWalletBalance = paperAccountBalance;
      const previousMarketBalances = Object.keys(walletSettings?.markets || {}).sort().map(name => [
        name, Number(walletSettings.markets[name]?.wallet_balance ?? walletSettings.markets[name]?.budget_cap) || 0
      ]);
      walletSettings = s.wallet_settings;
      const syncedAccountBalance = Number(s.wallet_settings.main_balance);
      if (Number.isFinite(syncedAccountBalance)) paperAccountBalance = Math.max(0, syncedAccountBalance);
      const currentMarketBalances = Object.keys(walletSettings?.markets || {}).sort().map(name => [
        name, Number(walletSettings.markets[name]?.wallet_balance ?? walletSettings.markets[name]?.budget_cap) || 0
      ]);
      if (Math.abs(previousWalletBalance - paperAccountBalance) > 0.005
          || JSON.stringify(previousMarketBalances) !== JSON.stringify(currentMarketBalances)) {
        updateTerminalBalanceDisplay();
      }
      void syncStoredOpenPositions();
    }
    restoreWalletCooldownsFromClosedTrades(closedPnlTrades);
    renderWalletCooldownStatus();
    applyMidpointAlertSettings(s.midpoint_alerts);
    if (s.workloads && JSON.stringify(s.workloads) !== JSON.stringify(tradeXWorkloads)) applyWorkloads(s.workloads);
    evaluateMidpointAlertFromState(s);

    // Update Scraping Button & Indicator
    const scraperStateChanged = scrapingOn !== !!s.enabled;
    scrapingOn = !!s.enabled;
    if (scraperStateChanged) resetWorkloadPolling();
    const scrapeBtn = document.getElementById('scrapeBtn');
    if (scrapeBtn) {
      scrapeBtn.textContent = scraperAppConnected
        ? (scrapingOn ? 'App Scraping · ON' : 'App Scraping · OFF')
        : (scrapingOn ? 'App Offline · Local Scraping ON' : 'App Offline · Local Scraping OFF');
      scrapeBtn.className = `backend-scrape-toggle ${scrapingOn ? 'is-on' : 'is-off'}`;
      scrapeBtn.setAttribute('aria-pressed', String(scrapingOn));
    }

    const dot = document.getElementById('headerStatusDot');
    const statusText = document.getElementById('headerStatusText');
    if (dot && statusText) {
      if (!scrapingOn) {
        dot.className = 'status-dot';
        statusText.textContent = 'Idle';
      } else if (s.scanning) {
        dot.className = 'status-dot active';
        statusText.textContent = s.scan_stage || 'Scraping live…';
      } else if (s.scan_stage?.startsWith('Waiting')) {
        dot.className = 'status-dot warning';
        statusText.textContent = 'Market Hours Pause';
      } else {
        dot.className = 'status-dot active';
        statusText.textContent = 'Live Streaming';
      }
    }

    // Top Bar Counts
    const contractCount = document.getElementById('topContractCount');
    if (contractCount) contractCount.textContent = `${s.rows?.length || 0} live strikes (ATM ±${s.live_strikes_each_side || 3})`;

    const lastSyncEl = document.getElementById('topLastSync');
    if (lastSyncEl) {
      const dt = s.last_update ? new Date(s.last_update) : null;
      lastSyncEl.textContent = dt && !isNaN(dt.getTime()) ? dt.toLocaleTimeString() : (s.last_update || '—');
    }

    // Keep hidden, data-heavy panels out of the hot polling render path.
    // Each view is refreshed when it becomes visible and then while active.
    const visibleTab = document.querySelector('.nav-tab.active')?.dataset.tab || 'terminal';
    if (visibleTab === 'terminal') {
      renderPairs();
      renderOptionsChain();
    } else if (tradeXWorkloads.sections.terminal
        && Object.values(getPairAlertConfigs()).some(settings => settings?.autoEnter === true)) {
      // Keep selected pair recommendations fresh while wallet auto-entry is
      // enabled, even when the user is viewing another section.
      renderPairs();
    }

    // Pair recommendation monitoring and the visible PnL view are independent:
    // rendering hidden pair recommendations must not prevent live PnL refreshes.
    if (visibleTab === 'pnl' && tradeXWorkloads.sections.pnl) {
      renderPnlFromPoll();
    } else if (visibleTab === 'automation') {
      renderSheetsProgress(s);
    } else if (visibleTab === 'logs') {
      renderLogs();
    }
    evaluateWalletAutoTrades(s);
    evaluateConfiguredPairAlerts(s);
    sampleRecentPairRequirementTracking(s);

    const bannerStatus = document.getElementById('scraperBannerStatus');
    if (bannerStatus) {
      bannerStatus.textContent = !s.enabled ? 'Scraper is currently paused.' : (s.scan_stage || 'Engine running');
    }
  } catch (err) {
    const dot = document.getElementById('headerStatusDot');
    const statusText = document.getElementById('headerStatusText');
    if (dot) dot.className = 'status-dot error';
    if (statusText) statusText.textContent = 'Offline';
  } finally {
    pollBusy = false;
  }
}

// Start
document.addEventListener('DOMContentLoaded', init);
