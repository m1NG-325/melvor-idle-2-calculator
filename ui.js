'use strict';

const byId = id => document.getElementById(id);
const webMode = globalThis.calculatorWeb;
const gpOfflineHours = 24;
let numbers;
let decimals;
let fractionalXp;
const fullNumber = value => numbers.format(value);
const formatXp = value => value > 0 && value < 1 ? fractionalXp.format(value) : fullNumber(value);
const expectedQuantity = value => value > 0 && value < 0.01
  ? value.toLocaleString(uiLocale(), { maximumSignificantDigits: 2 }) : decimals.format(value);
const actionArea = action => localizedName(action.areaNames, action.area);
let catalog;
let profile;
let results = [];
let keptDrops = new Set();
let showCount = 15;
let profileRequest = 0;
let savePickerError;
let profileReading = false;
let savesRefreshing = false;
let autoSaveReadFailed = false;
let profileReadError;
const profileRenderErrors = new Set();
const profileSections = {
  settings: '技能修正', idle: '挂机收益', shop: '商店升级', experience: '经验收益',
  combat: '战斗收益', production: '连锁产线', queue: '行动列队', statistics: '数据统计', quests: '任务材料'
};
let runtimeStatus;
let updateActionPending = false;
let updateMessage;
let reportedBrowserError = false;

function reportBrowserError(event) {
  if (webMode || reportedBrowserError) return;
  reportedBrowserError = true;
  const location = event?.filename && /\/([^/]+\.js)$/.exec(event.filename);
  const script = location?.[1];
  const name = (event.error ?? event.reason)?.name;
  const kind = ['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'AbortError'].includes(name) ? name : 'Error';
  const source = ['language.js', 'rank.js', 'production.js', 'action-queue.js', 'statistics.js', 'ui.js', 'shop.js', 'quests.js', 'item-lookup.js', 'experience.js', 'xp-progress.js', 'combat.js', 'combat-model.js', 'combat-training.js', 'skill-training.js', 'mastery.js', 'drop-chance.js', 'compatibility.js', 'preferences.js', 'choices.js'].includes(script)
    ? '/' + script + '/' + (event.lineno || 0) + '/' + (event.colno || 0) : '';
  fetch('diagnostics/client-error' + source + '?kind=' + kind + '&stage=' +
    (event.type === 'unhandledrejection' ? 'promise' : 'script'), { method: 'POST', keepalive: true }).catch(() => {});
}
window.addEventListener('error', reportBrowserError);
window.addEventListener('unhandledrejection', reportBrowserError);

function lookupItemLink(id, name) {
  const link = create('a', name, 'item-lookup-result-link');
  link.href = itemLookupHash(id);
  return link;
}

function create(tag, content, className) {
  const element = document.createElement(tag);
  if (content !== undefined) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function applyIdleDuration(input, value) {
  input.value = Math.min(Number(input.max), Math.max(Number(input.min), value));
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function parseDurationMinutes(text) {
  const value = text.toLowerCase().replace(/\s+/g, '');
  let minutes = 0, offset = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(天|小时|分钟|分|d|h|m)/g)) {
    if (match.index !== offset) return NaN;
    minutes += Number(match[1]) * ({ 天: 1440, d: 1440, 小时: 60, h: 60, 分钟: 1, 分: 1, m: 1 })[match[2]];
    offset += match[0].length;
  }
  return offset && offset === value.length ? minutes : NaN;
}

function initIdleDurations() {
  const selector = 'input[data-idle-duration], #queueMinutes, #queueEditMinutes, .queue-duration input, #dropChanceHours';
  function shortcut(event) {
    const input = event.target;
    if (!input.matches?.(selector) || input.disabled || input.readOnly || input.type !== 'number') return;
    if (event.type === 'focusin') {
      input.title = t('双击输入时长，例如 1h30m');
      return;
    }
    const typed = event.type === 'keydown';
    if (typed && (event.ctrlKey || event.metaKey || event.altKey || !/^[dhm]$/i.test(event.key))) return;
    const paste = event.clipboardData?.getData('text');
    if (paste != null && !/[dhm天时分]/i.test(paste)) return;
    event.preventDefault();
    const hours = input.matches('[data-idle-duration], #dropChanceHours');
    const text = paste ?? window.prompt(t('输入时长，例如 1h30m 或 90分钟'), input.value + (typed ? event.key : hours ? 'h' : 'm'));
    if (text == null) return;
    const value = parseDurationMinutes(text) / (hours ? 60 : 1);
    const probe = input.cloneNode();
    probe.value = String(value);
    if (!Number.isFinite(value) || !probe.validity.valid) {
      window.alert(t('时长格式错误或超出范围'));
      return;
    }
    input.value = probe.value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  for (const name of ['focusin', 'paste', 'keydown', 'dblclick']) document.addEventListener(name, shortcut);
  for (const input of document.querySelectorAll('[data-idle-duration]')) {
    const label = input.parentElement;
    const field = create('div', undefined, 'idle-duration-field');
    const controls = create('div', undefined, 'idle-duration-controls');
    label.before(field);
    label.htmlFor = input.id;
    field.append(label, controls);
    controls.append(input);
    function adjust(step) {
      const current = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : Number(input.defaultValue);
      const next = current + step;
      const minutes = Math.round(next * 60);
      applyIdleDuration(input, Math.abs(next * 60 - minutes) < 1e-9 ? minutes / 60 : Number(next.toPrecision(15)));
    }
    for (const step of [.5, -.5]) {
      const button = create('button');
      button.type = 'button';
      button.dataset.durationStep = step;
      button.addEventListener('click', () => adjust(step));
      controls.append(button);
    }
    input.addEventListener('keydown', event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      adjust(event.key === 'ArrowUp' ? .5 : -.5);
    });
    input.addEventListener('blur', () => {
      if (!input.checkValidity()) applyIdleDuration(input, Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : Number(input.defaultValue));
    });
  }
}

async function get(route, options) {
  if (webMode) return webMode.get(route);
  const response = await fetch(route, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

function manualProfile() {
  return { name: '', levels: { Woodcutting: 1 }, stock: {}, currencies: {}, keep: [], bonuses: {} };
}

function configureProfile(data, automatic = false) {
  recordQueueSnapshot(data);
  const edits = characterEdits(data);
  profile = { ...data, levels: { ...data.levels, ...edits.levels }, stock: { ...data.stock, ...edits.stock },
    bonuses: edits.bonuses, confirmed: [...edits.confirmed], excluded: [...edits.excluded],
    sacrificialAnvil: edits.sacrificialAnvil === true, astralOfferings: edits.astralOfferings === true };
  renderProfile(automatic, automatic);
  queuePreferences();
}

const deferredProfilePages = new Set();
function renderProfile(keepCount = false, automatic = false) {
  const previousErrors = new Set(profileRenderErrors);
  profileRenderErrors.clear();
  const sections = {
    settings: () => renderProfileSettings(automatic),
    idle: () => { if (!automatic || !byId('rankPage').hidden) calculate(keepCount); },
    shop: () => {
      if (automatic && byId('shopPage').hidden && shopView) {
        shopView.character = profile;
        shopView.analysisGroups = undefined;
        deferredProfilePages.add('shop');
      } else {
        deferredProfilePages.delete('shop');
        updateShop(profile);
      }
    },
    experience: () => updateExperience(profile, automatic),
    combat: () => updateCombat(profile),
    production: renderProduction,
    queue: refreshActionQueue,
    compatibility: renderCompatibility,
    statistics: () => { void renderStatistics(); },
    quests: () => { if (!byId('questsPage').hidden) renderQuest(); },
    drops: renderDropChance,
    mastery: () => { if (!byId('masteryPage').hidden) renderMastery(); }
  };
  for (const [section, render] of Object.entries(sections)) {
    try {
      render();
    } catch (error) {
      profileRenderErrors.add(section);
      if (!webMode && !previousErrors.has(section)) {
        const kind = ['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error';
        fetch('diagnostics/profile-render/' + section + '/' + kind, { method: 'POST', keepalive: true }).catch(() => {});
      }
    }
  }
  renderProfileNotice();
}

function renderProfileSettings(automatic) {
  const anvil = byId('sacrificialAnvil');
  const anvilStatus = byId('sacrificialAnvilStatus');
  const canUseAnvil = canUseSacrificialAnvil(catalog, profile);
  byId('sacrificialAnvilSettings').hidden = !catalog.sacrificialAnvil;
  anvil.checked = canUseAnvil && profile.sacrificialAnvil;
  anvil.disabled = !canUseAnvil;
  anvilStatus.hidden = canUseAnvil;
  anvilStatus.textContent = canUseAnvil ? '' : t('存档尚未解锁献祭砧台。');
  const offering = byId('astralOfferings');
  byId('astralOfferingsSettings').hidden = !catalog.astralOfferings;
  offering.disabled = !canUseAstralOfferings(catalog, profile);
  offering.checked = !offering.disabled && profile.astralOfferings;
  if (!automatic || !byId('levels').contains(document.activeElement)) {
    renderSkillSettings();
  }
  if (!automatic) byId('editStatus').textContent = '';
}

function renderSkillSettings() {
  byId('levels').replaceChildren(...Object.keys(catalog.skills).map(id => {
    const row = create('tr');
    const bonus = profile.bonuses?.[id] ?? {};
    row.append(create('th', skillName(id, catalog.skills)));
    for (const [key, title, value, min, max] of [
      ['level', '等级', profile.levels[id] ?? 0, 0, 99],
      ['interval', '间隔变化百分比', bonus.interval ?? 0, -90, 500],
      ['output', '产量变化百分比', bonus.output ?? 0, -99, 1000]
    ]) row.append(numberCell(skillName(id, catalog.skills) + ' · ' + t(title), id, key, value, min, max));

    const extra = {
      Thieving: ['stealth', '额外隐匿'],
      Cooking: ['proficiency', '额外熟练度'],
      Fishing: ['fishChance', '额外鱼获概率百分点']
    }[id];
    row.append(extra ? numberCell(t(extra[1]), id, extra[0], bonus[extra[0]] ?? 0, 0, 10000, t(extra[1])) : create('td', '—'));
    return row;
  }));
}

function numberCell(label, skill, key, value, min, max, placeholder) {
  const cell = create('td');
  const input = create('input');
  input.type = 'number';
  input.min = min;
  input.max = max;
  input.step = key === 'level' ? 1 : 'any';
  input.value = value;
  if (placeholder) cell.append(create('small', placeholder));
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => {
    if (!input.checkValidity() || input.value === '') {
      input.value = key === 'level' ? profile.levels[skill] ?? 0 : profile.bonuses[skill]?.[key] ?? 0;
      return;
    }
    if (key === 'level') characterEdits().levels[skill] = profile.levels[skill] = input.valueAsNumber;
    else (profile.bonuses[skill] ??= {})[key] = input.valueAsNumber;
    calculate();
    updateExperience(profile);
    renderProduction();
    queuePreferences();
  });
  cell.append(input);
  return cell;
}

function calculate(keepCount = false) {
  if (!profile || !byId('options').checkValidity()) return;
  const hours = byId('hours').valueAsNumber;
  const sell = byId('sell').checked;
  byId('sellFishingSpecial').disabled = !sell;
  const sellSpecial = byId('sellFishingSpecial').checked;
  const metric = byId('metric').value;
  const includeRisky = byId('includeRiskyThieving').checked;
  const useStock = byId('idleStock').checked;
  const actor = useStock ? profile : { ...profile, stock: {} };
  const options = { hours, offlineCap: gpOfflineHours, sell, sellSpecial, metric, keptDrops, includeRisky };
  results = rank(catalog, actor, options);
  scheduleIdlePlan(actor, options, useStock);
  const now = profile.date && new Date(profile.date).toLocaleString(uiLocale(), { hour12: false });
  const source = now ? t('存档 {name}', { name: profile.name }) + ' · ' + now : t('手动设置');
  byId('status').textContent = [
    source, t('仓库 {count} 种物品', { count: fullNumber(Object.keys(profile.stock).length) }),
    t('{count} 项正收益方案', { count: fullNumber(results.length) }),
    ...(includeRisky ? [t('有风险的扒窃收益未扣除死亡中断。')] : []),
    ...(hours > gpOfflineHours ? [t('离线最多结算 {time}', { time: formatDuration(gpOfflineHours) })] : [])
  ].join(' · ');
  byId('status').classList.remove('error');
  if (keepCount !== true) showCount = 15;
  renderResults();
}

let idlePlanCache;
let idlePlanTimer;
function scheduleIdlePlan(actor, options, useStock) {
  clearTimeout(idlePlanTimer);
  if (byId('rankPage').hidden) return;
  const panel = byId('idleBestPlan');
  panel.hidden = false;
  const hours = Math.min(options.hours, options.offlineCap);
  const { date, name, combat, ...loadout } = actor;
  const filtered = byId('idleScope').value === 'filtered';
  const key = JSON.stringify([loadout, hours, useStock, options.sell, options.sellSpecial, options.includeRisky, [...keptDrops].sort(),
    filtered && [byId('filter').value, byId('search').value], uiLocale()]);
  const matches = action => !filtered || idleActionMatches(action);
  const status = byId('idleBestPlanStatus');
  const list = byId('idleBestPlanSteps');
  const controls = byId('idleBestPlanQueue');
  const notice = byId('idleBestPlanQueueNotice');
  function render(plan, direct, filler) {
    const chain = plan && (!direct || plan.net + (filler?.net ?? 0) > direct.net);
    status.textContent = !chain && !direct ? t('在所选时长和库存下暂无可行方案。') : t(
      '{item} · 净收益 {gold} · 耗时 {time} · 材料成本 {materials}', {
        item: chain ? gameName(catalog.items[plan.item]) : gameName(direct.action),
        gold: formatGp(chain ? plan.net + (filler?.net ?? 0) : direct.net),
        time: formatDuration(chain ? plan.seconds / 3600 + (filler?.activeHours ?? 0) : direct.activeHours, true),
        materials: formatGp(chain ? plan.materials + plan.goldCost + (filler?.materialCost ?? 0) + (filler?.goldCost ?? 0) :
          direct.materialCost + direct.goldCost)
      });
    list.replaceChildren(...(chain ? [
      ...plan.steps.map(step => create('li', productionStepName(step) + ' · ' + formatDuration(step.seconds / 3600, true))),
      ...(filler ? [create('li', gameName(filler.action) + ' · ' + formatDuration(filler.activeHours, true))] : [])
    ] : []));
    controls.replaceChildren();
    notice.replaceChildren();
    if (actor.characterId && (chain || direct)) {
      const steps = chain ? productionQueueSteps(plan) : idleQueueSteps(direct);
      if (chain && steps.length && filler) steps.push(...idleQueueSteps(filler));
      const control = queuePlanControl(steps);
      notice.append(control.querySelector('small'));
      controls.append(control);
    }
  }
  if (idlePlanCache?.key === key) return render(idlePlanCache.plan, idlePlanCache.direct, idlePlanCache.filler);
  status.textContent = t('正在比较同等时长的方案…');
  list.replaceChildren();
  controls.replaceChildren();
  notice.replaceChildren();
  idlePlanTimer = setTimeout(() => {
    if (byId('rankPage').hidden) return;
    try {
      const direct = rank(catalog, actor, { ...options, metric: 'net' }).find(row => matches(row.action));
      const index = productionView.index;
      const plans = actor.characterId && options.sell ? planProduction(catalog, actor, index, null, hours, useStock, productionCycle,
        { sellByproducts: true, keptItems: keptDrops, sellFishingSpecial: options.sellSpecial })
        .filter(row => row.net > 0 && !keptDrops.has(row.item) && !actor.keep?.includes(row.item) &&
          matches(row.steps.at(-1).action)).slice(0, 6) : [];
      let plan, filler;
      for (const candidate of plans) {
        const remaining = hours - candidate.seconds / 3600;
        const stock = { ...actor.stock };
        for (const [id, amount] of candidate.bankUsed) stock[id] = Math.max(0, (stock[id] ?? 0) - Math.ceil(amount));
        const currencies = { ...actor.currencies, GoldPieces: Math.max(0, (actor.currencies?.GoldPieces ?? 0) - candidate.goldCost) };
        const next = remaining >= 1 / 60 ? rank(catalog, { ...actor, stock, currencies },
          { ...options, metric: 'net', hours: remaining }).find(row => matches(row.action)) : null;
        if (!plan || candidate.net + (next?.net ?? 0) > plan.net + (filler?.net ?? 0)) {
          plan = candidate;
          filler = next;
        }
      }
      idlePlanCache = { key, plan, direct, filler };
      render(plan, direct, filler);
    } catch (error) {
      console.error(error);
      status.textContent = t('暂时无法比较完整产线。');
    }
  }, 140);
}

function idleQueueSteps(result) {
  return [{ key: result.action.id, minutes: Math.max(1, Math.min(maxQueueMinutes, Math.ceil(result.activeHours * 60))) }];
}

function renderKeptDrops() {
  byId('keptDropCount').textContent = t('（{count} 种）', { count: fullNumber(keptDrops.size) });
  byId('keptDropList').replaceChildren(...[...keptDrops].map(id => {
    const name = gameName(catalog.items[id]) ?? t('未知物品');
    const button = create('button', name + ' ×');
    button.type = 'button';
    button.setAttribute('aria-label', t('恢复出售 {item}', { item: name }));
    button.title = t('恢复出售 {item}', { item: name });
    button.addEventListener('click', () => {
      keptDrops.delete(id);
      renderKeptDrops();
      byId('keptDropItem').focus();
      calculate(true);
      queuePreferences();
    });
    return button;
  }));
}

function keepDrop() {
  const input = byId('keptDropItem');
  const id = findItem(input.value);
  if (!id) {
    input.setCustomValidity(t('请选择有效物品。'));
    input.reportValidity();
    return;
  }
  keptDrops.add(id);
  input.value = '';
  renderKeptDrops();
  calculate(true);
  queuePreferences();
  input.focus();
}

function incomeSources(result) {
  const details = create('details', undefined, 'income-sources');
  details.append(create('summary', t('收益来源')));
  const labels = {
    product: '动作产物', hit: '敲击掉落', cut: '砍倒掉落', break: '碎裂掉落',
    common: '普通战利品', rare: '稀有战利品', completion: '完成奖励', fish: '鱼获', junk: '杂物', special: '钓鱼特殊物品',
    event: '事件掉落', collectable: '献祭收藏品', offering: '星界献祭'
  };
  const list = create('ul');
  if (result.directSources?.length) {
    for (const row of result.directSources) {
      const label = row.source === 'sacrifice' ? '献祭砧台折现' :
        row.source === 'sacrificeBonus' ? '献祭砧台额外金币' : '直接获得金币';
      list.append(create('li', t('{source} · {value} GP', {
        source: [row.target && gameName(row.target), t(label)].filter(Boolean).join(' · '), value: fullNumber(row.value)
      })));
    }
  } else if (result.direct) {
    const label = result.action.kind === 'Fishing' ? '杂物兑换金币' : '直接获得金币';
    list.append(create('li', t('{source} · {value} GP', { source: t(label), value: fullNumber(result.direct) })));
  }
  for (const row of result.drops) {
    list.append(create('li', t('{source} · {item} × {quantity} · {value}', {
      source: [gameName(row.target), t(labels[row.source])].filter(Boolean).join(' · '),
      item: gameName(catalog.items[row.id]) ?? t('未知物品'),
      quantity: expectedQuantity(row.quantity),
      value: row.sold ? t('{price} GP／件，共 {total} GP', {
        price: fullNumber(row.unitPrice), total: fullNumber(row.value)
      }) : t('保留，不计出售收入')
    })));
  }
  for (const row of result.inputs) {
    const item = row.currency ? shopCurrencyName(row.id) : gameName(catalog.items[row.id]) ?? t('未知物品');
    list.append(create('li', t('消耗 · {item} × {quantity} · {value}', {
      item, quantity: row.currency && row.id === 'GoldPieces' ? fullNumber(row.quantity) : decimals.format(row.quantity),
      value: row.currency && !row.unitPrice ? t('不折算为 GP') : '−' + formatGp(row.value)
    })));
  }
  details.append(list);
  if (profile?.characterId) details.append(queuePlanControl(idleQueueSteps(result)));
  return details;
}

function idleActionMatches(action) {
  if (!action) return false;
  const skill = byId('filter').value;
  const text = byId('search').value.trim().toLowerCase();
  return (!skill || skill === action.skill) &&
    (!text || [action.id, action.name, action.area, catalog.skills[action.skill], skillName(action.skill, catalog.skills),
      gameName(action), actionArea(action),
      ...Object.values(action.names ?? {}), ...Object.values(action.areaNames ?? {})]
      .some(value => value?.toLowerCase().includes(text)));
}

function renderResults() {
  const expanded = new Set([...byId('rows').querySelectorAll('details[open]')].map(item => item.dataset.action));
  const matches = results.filter(({ action }) => idleActionMatches(action));
  byId('empty').hidden = !!matches.length;
  byId('empty').textContent = t(results.length ? '当前筛选没有匹配项。' : '没有正收益方案。检查技能等级、库存或出售选项。');
  byId('ranking').hidden = !matches.length;
  byId('more').hidden = matches.length <= showCount;
  byId('rows').replaceChildren(...matches.slice(0, showCount).map(result => {
    const { action, net, payout, netPerHour, activeNetPerHour, limit, activeHours } = result;
    const row = create('tr');
    const plan = create('td', gameName(action));
    const line = [skillName(action.skill, catalog.skills), actionArea(action)].filter(Boolean).join(' · ');
    plan.append(' ', create('small', line, 'action-context'));
    const details = incomeSources(result);
    details.dataset.action = action.id;
    details.open = expanded.has(action.id);
    plan.append(details);
    row.append(plan, create('td', fullNumber(net), 'number gold'),
      create('td', fullNumber(payout), 'number'), create('td', fullNumber(netPerHour), 'number'),
      create('td', fullNumber(activeNetPerHour), 'number'),
      create('td', limit ? t('{time} · {item}用完', { time: formatDuration(activeHours), item: limitName(result) }) :
        formatDuration(activeHours)));
    return row;
  }));
}

function renderRuntimeStatus() {
  if (!runtimeStatus) return;
  const { state, version, latest, releases, canInstall, installation, updateNotice } = runtimeStatus;
  const labels = {
    checking: 'v{version} · 正在检查更新',
    current: 'v{version} · 没有可用更新',
    available: 'v{version} · 发现新版本 v{latest}',
    unavailable: 'v{version} · 暂时无法检查更新'
  };
  byId('versionStatus').textContent = t(labels[state], { version, latest });
  byId('releaseLink').hidden = state !== 'available';
  if (state === 'available') byId('releaseLink').href = releases;
  const button = byId('installUpdate');
  const phase = installation?.phase;
  const busy = ['downloading', 'verifying', 'installing'].includes(phase);
  button.hidden = state !== 'available' || !canInstall;
  button.disabled = !preferencesReady || busy || updateActionPending;
  button.textContent = t(phase === 'ready' ? '打开新版' : phase === 'failed' ? '重试更新' : '下载并更新');
  const progress = byId('updateProgress');
  progress.hidden = !busy;
  const ratio = phase === 'downloading' && installation.total > 0
    ? Math.min(1, installation.received / installation.total) : null;
  if (ratio == null) progress.removeAttribute('value');
  else progress.value = ratio;
  const messages = {
    downloading: ratio != null ? '正在下载更新… {percent}%' : '正在下载更新…',
    verifying: '正在校验更新包…', installing: '正在安装更新…',
    ready: '已安装，正在打开新版…', failed: '更新未完成，当前版本可继续使用。'
  };
  const message = updateMessage ?? messages[phase] ?? (updateNotice === 'installed' ? '已更新至 v{version}' :
    updateNotice === 'restored' ? '新版启动失败，已打开可用的上一版。' : '');
  const feedback = byId('updateFeedback');
  feedback.hidden = !message;
  feedback.textContent = message ? t(message, { version, percent: Math.round((ratio ?? 0) * 100) }) : '';
}

async function openUpdatedVersion() {
  const next = new URL(runtimeStatus.installation.url);
  if (next.protocol !== 'http:' || next.hostname !== '127.0.0.1' || !next.port ||
      !/^\/[a-f0-9]{40}\/$/.test(next.pathname)) throw Error('invalid-update-destination');
  if (!(await savePreferences())) {
    updateMessage = '新版已就绪。请保存设置后重试打开。';
    return;
  }
  next.hash = location.hash;
  next.searchParams.set('lang', uiLanguage);
  location.replace(next);
}

async function loadRuntimeStatus(attempt = 0) {
  try {
    runtimeStatus = await get('status');
    if (runtimeStatus.state === 'checking') {
      if (attempt < 10) setTimeout(() => loadRuntimeStatus(attempt + 1), 700);
      else runtimeStatus.state = 'unavailable';
    }
    renderRuntimeStatus();
    if (['downloading', 'verifying', 'installing'].includes(runtimeStatus.installation?.phase)) {
      setTimeout(loadRuntimeStatus, 400);
    } else if (runtimeStatus.installation?.phase === 'ready') {
      await openUpdatedVersion();
      renderRuntimeStatus();
    }
  } catch {
    if (runtimeStatus?.installation && attempt < 5) setTimeout(() => loadRuntimeStatus(attempt + 1), 700);
    else {
      if (runtimeStatus?.installation) runtimeStatus.installation = { phase: 'failed' };
      renderRuntimeStatus();
      reportBrowserError();
    }
  }
}

async function startUpdate() {
  if (updateActionPending || !runtimeStatus) return;
  updateActionPending = true;
  updateMessage = undefined;
  renderRuntimeStatus();
  try {
    if (runtimeStatus.installation?.phase === 'ready') {
      await openUpdatedVersion();
      return;
    }
    if (!(await savePreferences())) {
      updateMessage = '无法保存设置，更新尚未开始。';
      return;
    }
    const response = await fetch('update/install', { method: 'POST', headers: { 'X-Calculator-Update': 'install' } });
    if (!response.ok && response.status !== 409) throw Error('update-request-failed');
    runtimeStatus.installation = { phase: 'downloading' };
    await loadRuntimeStatus();
  } catch {
    runtimeStatus.installation = { phase: 'failed' };
  } finally {
    updateActionPending = false;
    renderRuntimeStatus();
  }
}

function compareNoticeVersions(left, right) {
  const [major, minor, patch] = left.split('.').map(Number);
  const [otherMajor, otherMinor, otherPatch] = right.split('.').map(Number);
  return major - otherMajor || minor - otherMinor || patch - otherPatch;
}

function releaseNoteLines(notes) {
  const heading = /^##\s+(简体中文|English|繁體中文)\s*$/gmi;
  const sections = [...notes.matchAll(heading)];
  const preferred = uiLanguage === 'en' ? 'English' : uiLanguage === 'zh-Hant' ? '繁體中文' : '简体中文';
  let index = sections.findIndex(row => row[1].toLowerCase() === preferred.toLowerCase());
  if (index < 0 && uiLanguage === 'zh-Hant') index = sections.findIndex(row => row[1] === '简体中文');
  if (index < 0 && sections.length) index = 0;
  const selected = index < 0 ? notes : notes.slice(sections[index].index + sections[index][0].length, sections[index + 1]?.index);
  return selected.split(/\r?\n/).map(line => line.trim().replace(/^(?:[-*+]\s+|\d+\.\s+|#+\s+)/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')).filter(Boolean);
}

function initUpdateNotices() {
  const dialog = byId('updateNoticeDialog');
  const noticeKey = 'melvor2-web-notice-version';
  const valid = value => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value);
  const current = webMode ? byId('webVersion').querySelector('span')?.textContent.slice(1) : null;
  const readNotice = () => {
    try { return localStorage.getItem(noticeKey); } catch { return null; }
  };
  const writeNotice = version => {
    try { localStorage.setItem(noticeKey, version); } catch { /* The current tab still tracks this notice. */ }
  };
  let seen = webMode && valid(readNotice()) ? readNotice() : current;
  if (webMode && !valid(readNotice()) && valid(current)) writeNotice(current);
  let checking = false;
  let checkAgain = false;
  let pendingConfirmation;
  let action;
  byId('updateNoticeClose').addEventListener('click', () => dialog.close());
  byId('updateNoticeAction').addEventListener('click', () => {
    dialog.close();
    action?.();
  });

  function show(version, notes, { reload = false, install = false, releases } = {}) {
    const available = reload || !webMode;
    byId('updateNoticeTitle').textContent = t(available ? '发现新版本 v{version}' : '已更新至 v{version}', { version });
    const lines = releaseNoteLines(notes);
    byId('updateNoticeNotes').replaceChildren(...lines.map(line => create('li', uiLanguage === 'zh-Hant' ? t(line) : line)));
    byId('updateNoticeEmpty').hidden = lines.length > 0;
    byId('updateNoticeReloadHint').hidden = !reload;
    const link = byId('updateNoticeRelease');
    link.hidden = !releases;
    if (releases) link.href = releases;
    const button = byId('updateNoticeAction');
    button.hidden = !(reload || install);
    button.textContent = t(reload ? '刷新网页' : '下载并更新');
    action = reload ? () => location.reload() : install ? startUpdate : undefined;
    dialog.showModal();
  }

  function offerWeb(version, notes) {
    const saved = readNotice();
    if (valid(saved) && (!seen || compareNoticeVersions(saved, seen) > 0)) seen = saved;
    if (document.hidden || document.querySelector('dialog[open]') || seen && compareNoticeVersions(version, seen) <= 0) return;
    const reload = compareNoticeVersions(version, current) > 0;
    show(version, notes, { reload,
      releases: 'https://github.com/m1NG-325/melvor-idle-2-calculator/releases/tag/v' + version });
    seen = version;
    writeNotice(version);
  }

  function desktopNotice(data) {
    return fetch('update/notice', { method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Calculator-Update': 'notice' }, body: JSON.stringify(data) });
  }

  async function confirmDesktopNotice() {
    if (!pendingConfirmation) return;
    try {
      const response = await desktopNotice({ action: 'confirm', ...pendingConfirmation });
      if (response.ok || response.status === 409) pendingConfirmation = undefined;
    } catch { /* Retain the claim and try again on the next check. */ }
  }

  async function check() {
    if (document.hidden || !preferencesReady) return;
    if (checking) {
      checkAgain = true;
      return;
    }
    checking = true;
    try {
      if (webMode) {
        if (!valid(current)) return;
        const response = await fetch('release.json', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (!response.ok) return;
        const { version, notes } = await response.json();
        if (!valid(version) || compareNoticeVersions(version, current) < 0 || typeof notes !== 'string' || !notes.trim()) return;
        const body = notes.slice(0, 24000);
        if (navigator.locks) await navigator.locks.request(noticeKey, { ifAvailable: true }, lock => lock && offerWeb(version, body));
        else offerWeb(version, body);
        return;
      }
      await confirmDesktopNotice();
      if (updateActionPending || ['downloading', 'verifying', 'installing', 'ready'].includes(runtimeStatus?.installation?.phase)) return;
      const status = await get('update/check');
      if (updateActionPending) return;
      runtimeStatus = status;
      renderRuntimeStatus();
      const { latest, notes, releases, canInstall } = status;
      if (status.state !== 'available' || !valid(latest) || latest === seen ||
          document.hidden || document.querySelector('dialog[open]')) return;
      const response = await desktopNotice({ action: 'reserve', version: latest });
      if (!response.ok) return;
      const reservation = await response.json();
      if (reservation.shown) seen = latest;
      if (!reservation.show || document.hidden || document.querySelector('dialog[open]')) return;
      show(latest, typeof notes === 'string' ? notes : '', { install: canInstall,
        releases: releases + '/tag/v' + latest });
      seen = latest;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      pendingConfirmation = { version: latest, claim: reservation.claim };
      await confirmDesktopNotice();
    } catch { /* Retry on the next check or when the window regains focus. */ }
    finally {
      checking = false;
      if (checkAgain) {
        checkAgain = false;
        void check();
      }
    }
  }

  void check();
  setInterval(check, 60000);
  window.addEventListener('focus', check);
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', check);
}

function limitName(row) {
  const id = row.limit;
  return gameName(catalog.items[id]) ?? shopCurrencyName(id);
}

function renderSaveRefreshStatus() {
  renderProfileNotice();
  if (webMode) return webMode.renderStatus();
  const status = byId('saveRefreshStatus');
  status.hidden = byId('save').value === '';
  status.textContent = t(autoSaveReadFailed ? '存档暂无法读取，15 秒后重试' :
    profile?.saveFallback ? '已切回自动识别的存档，每 15 秒刷新' : '存档每 15 秒刷新');
  const notice = byId('savePickerNotice');
  notice.hidden = !savePickerError;
  notice.textContent = savePickerError ? t(savePickerError) : '';
}

function renderProfileNotice() {
  const notice = byId('profileNotice');
  const panels = [...profileRenderErrors].map(section => t(profileSections[section])).join(' · ');
  const message = profileReadError
    ? [
      t(profileReadError),
      profile?.characterId && t('当前仍显示上次读取的角色：{name}。', { name: profile.name })
    ].filter(Boolean).join(' ')
    : panels ? t(profile?.characterId ? '角色已读取，部分板块显示失败：{panels}' : '部分板块显示失败：{panels}', { panels }) : '';
  const compatibility = profile?.unverified && t('新存档格式已读取可识别的数据，计算结果可能不完整。');
  notice.textContent = [message, compatibility].filter(Boolean).join(' ');
  notice.hidden = !notice.textContent;
}

function noteProfileReadFailure(error, automatic) {
  autoSaveReadFailed = true;
  profileReadError = typeof error?.message === 'string' && Object.hasOwn(english, error.message)
    ? error.message : '角色存档暂无法读取，请重试。';
  if (!automatic && !profile) configureProfile(manualProfile());
}

async function loadProfile(automatic = false) {
  const selected = byId('save').value;
  if (automatic && (!selected || profileReading || savesRefreshing)) return;
  const current = ++profileRequest;
  profileReading = true;
  try {
    const data = selected === '' ? manualProfile() : await get('profile/character/' + selected);
    if (current !== profileRequest) return;
    if (selected && data.characterId !== selected) throw new Error('角色存档已变化，请重新读取存档。');
    autoSaveReadFailed = false;
    profileReadError = undefined;
    if (automatic && data.characterId === profile?.characterId && data.date === profile.date &&
      data.saveFallback === profile.saveFallback) {
      if (profileRenderErrors.size) renderProfile(true, true);
      else if (statisticsState.failed) void renderStatistics();
      return;
    }
    configureProfile(data, automatic);
  } catch (error) {
    if (current !== profileRequest) return;
    noteProfileReadFailure(error, automatic);
  } finally {
    if (current === profileRequest) {
      profileReading = false;
      renderSaveRefreshStatus();
    }
  }
}

async function refreshSaves(preferredCharacter) {
  if (savesRefreshing) return;
  savesRefreshing = true;
  const select = byId('save');
  const selectedId = select.options.length && (!profileReadError || select.value)
    ? (select.value === '' ? 'manual' : select.selectedOptions[0]?.dataset.characterId)
    : profile?.characterId ?? preferences.character;
  const target = typeof preferredCharacter === 'string' ? preferredCharacter : selectedId;
  try {
    const saves = await get('saves');
    select.replaceChildren(...saves.map(({ index, name, unknown, characterId, manuallySelected }) => {
      const label = unknown ? t('存档 {count}（格式未知）', { count: index + 1 }) :
        manuallySelected ? t('{name}（手动选择）', { name }) : name;
      const option = new Option(label,
        characterId ?? 'unknown-' + index);
      if (unknown) {
        option.dataset.unknown = index + 1;
        option.disabled = true;
      }
      if (characterId) option.dataset.characterId = characterId;
      if (manuallySelected) option.dataset.selectedFileName = name;
      return option;
    }), new Option(t('手动设置'), ''));
    const previous = target && Array.from(select.options).find(option => option.dataset.characterId === target);
    if (target === 'manual') select.value = '';
    else if (previous) select.value = previous.value;
    else select.value = Array.from(select.options).find(option => !option.disabled).value;
    byId('forgetSaveFile').hidden = !saves.some(save => save.manuallySelected);
    await loadProfile();
  } catch (error) {
    if (!select.options.length) select.add(new Option(t('手动设置'), ''));
    noteProfileReadFailure(error, false);
  } finally {
    savesRefreshing = false;
    renderSaveRefreshStatus();
  }
}

async function changeSelectedSave(operation) {
  const choose = byId('chooseSaveFile');
  const forget = byId('forgetSaveFile');
  if (savesRefreshing || choose.disabled) return;
  const reload = byId('reload');
  reload.disabled = true;
  choose.disabled = forget.disabled = true;
  savePickerError = undefined;
  renderSaveRefreshStatus();
  try {
    const response = await fetch('saves/' + operation, {
      method: 'POST', headers: { 'X-Calculator-Save-Picker': '1' }
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    if (operation === 'forget' || result.characterId) await refreshSaves(result.characterId);
  } catch (error) {
    savePickerError = Object.hasOwn(english, error.message) ? error.message : '无法打开存档选择窗口。';
  } finally {
    reload.disabled = false;
    choose.disabled = forget.disabled = false;
    renderSaveRefreshStatus();
  }
}

function findItem(text = byId('item').value) {
  const value = text.trim();
  if (Object.hasOwn(catalog.items, value)) return value;
  const choice = suggestionKey(byId('items').options, value);
  if (choice) return choice;
  const separator = value.lastIndexOf(' · ');
  if (separator === -1) return;
  const id = value.slice(separator + 3);
  if (Object.hasOwn(catalog.items, id) && hasGameLabel(catalog.items[id], value.slice(0, separator))) return id;
}

function editItem() {
  const id = findItem();
  const quantity = byId('quantity');
  if (!id || quantity.value === '' || !quantity.checkValidity()) {
    byId('editStatus').textContent = t('请选择有效物品并输入非负整数。');
    return;
  }
  characterEdits().stock[id] = profile.stock[id] = quantity.valueAsNumber;
  byId('editStatus').textContent = t(profile.keep.includes(id)
    ? '{item}可用数量设为 {value}，仓库锁定设置仍生效。' : '{item}可用数量设为 {value}。', {
    item: gameName(catalog.items[id]), value: fullNumber(quantity.valueAsNumber)
  });
  calculate();
  updateShop(profile);
  updateExperience(profile);
  updateCombat(profile);
  renderProduction();
  queuePreferences();
}

function findAction(text = byId('action').value) {
  const value = text.trim();
  const choice = suggestionKey(byId('actions').options, value);
  if (choice) return catalog.actions.find(action => action.id === choice);
  const separator = value.lastIndexOf(' · ');
  const id = separator === -1 ? value : value.slice(separator + 3);
  const action = catalog.actions.find(entry => entry.id === id);
  if (action && (separator === -1 || hasGameLabel(action, value.slice(0, separator)))) return action;
}

function setAction(include) {
  const action = findAction();
  if (!action) {
    byId('editStatus').textContent = t('请选择一个已有动作。');
    return;
  }
  profile.confirmed = profile.confirmed.filter(id => id !== action.id);
  profile.excluded = profile.excluded.filter(id => id !== action.id);
  (include ? profile.confirmed : profile.excluded).push(action.id);
  characterEdits().confirmed = profile.confirmed;
  characterEdits().excluded = profile.excluded;
  byId('editStatus').textContent = t(include ? '{name}已确认解锁，仍按等级、库存和扒窃安全条件计算。' : '{name}已排除。', {
    name: gameName(action)
  });
  calculate();
  updateExperience(profile);
  renderProduction();
  queuePreferences();
}

function comparisonTable(headings, rows) {
  const table = create('table', undefined, 'insight-table');
  const header = table.createTHead().insertRow();
  for (const name of headings) header.append(create('th', t(name)));
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value ?? '—');
  }
  return table;
}

function initMobileNavigation() {
  const query = matchMedia('(max-width: 780px)');
  const navigation = document.querySelector('.side-panel > .page-nav');
  const sidebar = navigation.parentElement;
  const links = [...navigation.querySelectorAll('a')];
  const primary = new Set(['rankLink', 'queueLink', 'combatLink']);
  const groups = [
    ['挂机管理', ['rank', 'queue', 'combat']],
    ['成长规划', ['xp', 'shop', 'mastery', 'quests']],
    ['资源规划', ['production', 'itemLookup', 'dropChance']],
    ['其他', ['statistics', 'feedbackCredits']]
  ].map(([name, ids]) => {
    const section = create('details', undefined, 'nav-section');
    section.open = true;
    const heading = create('summary', name);
    heading.dataset.navGroup = name;
    section.append(heading);
    const members = ids.map(id => byId(id + 'Link'));
    for (const link of members) link.addEventListener('click', () => { section.open = true; });
    return { section, members };
  });
  for (const [selector, icon] of [['#upgradeAnalysis summary', 'shopLink'], ['#queueReport summary', 'statisticsLink'],
    ['#dropRanking h3', 'dropChanceLink'], ['.queue-run-header h2', 'queueLink']]) {
    document.querySelector(selector).prepend(byId(icon).querySelector('svg').cloneNode(true));
  }
  const pages = byId('mobilePages');
  const more = byId('mobilePagesOpen');
  const toolbox = byId('mobileTools');
  const workspaceTools = byId('workspaceTools');
  const otherPages = byId('mobileOtherPages');
  function fitLayout() {
    if (query.matches) {
      navigation.prepend(...links.filter(link => primary.has(link.id)));
      for (const { section, members } of groups) {
        const secondary = members.filter(link => !primary.has(link.id));
        if (!secondary.length) {
          section.remove();
          continue;
        }
        section.append(...secondary);
        otherPages.append(section);
      }
      toolbox.append(workspaceTools);
    } else {
      if (pages.open) pages.close();
      if (toolbox.open) toolbox.close();
      for (const { section, members } of groups) {
        section.append(...members);
        section.querySelector('summary').textContent = t(section.querySelector('summary').dataset.navGroup);
        if (members.some(link => link.getAttribute('aria-current') === 'page')) section.open = true;
        navigation.insertBefore(section, more);
      }
      sidebar.append(workspaceTools);
    }
  }
  for (const [dialog, opener, closer] of [
    [pages, more, byId('mobilePagesClose')],
    [toolbox, byId('mobileToolsOpen'), byId('mobileToolsClose')]
  ]) {
    opener.addEventListener('click', () => dialog.showModal());
    closer.addEventListener('click', () => dialog.close());
  }
  for (const link of links) link.addEventListener('click', event => {
    if (!query.matches || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (pages.open) pages.close();
    requestAnimationFrame(() => {
      window.scrollTo(0, 0);
      const heading = byId(link.id.replace(/Link$/, 'Page'))?.querySelector('h1');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
    });
  });
  query.addEventListener('change', fitLayout);
  fitLayout();
}

async function init() {
  initMobileNavigation();
  preferences = await get('preferences').catch(() => ({}));
  uiLanguage = requestedLanguage ?? supportedLanguage(preferences.language) ?? uiLanguage;
  experienceSection = preferences.fields?.xpSection === 'combat' ? 'combat' : 'skills';
  if (!location.hash && ['#combat', '#shop', '#quests', '#mastery', '#experience', '#ranking-page', '#production', '#statistics', '#action-queue', '#item-lookup', '#feedback-credits'].includes(preferences.page)) {
    history.replaceState(null, '', preferences.page);
  }
  initTheme();
  const pagePositions = new Map();
  let displayedPage;
  function showPage() {
    const requested = { '#shop': 'shop', '#quests': 'quests', '#mastery': 'mastery', '#experience': 'xp', '#combat': 'combat', '#production': 'production',
      '#statistics': 'statistics', '#action-queue': 'queue', '#item-lookup': 'itemLookup', '#drop-chance': 'dropChance',
      '#feedback-credits': 'feedbackCredits' }[location.hash.split('/')[0]] ?? 'rank';
    const page = requested === 'feedbackCredits' && !feedbackCredits ? 'rank' : requested;
    const switching = displayedPage && displayedPage !== page;
    if (switching) pagePositions.set(displayedPage, window.scrollY);
    displayedPage = page;
    const wasShop = !byId('shopPage').hidden;
    showExperienceSection();
    for (const key of ['rank', 'xp', 'shop', 'combat', 'quests', 'mastery', 'production', 'statistics', 'queue', 'itemLookup', 'dropChance', 'feedbackCredits']) {
      byId(key + 'Page').hidden = key !== page;
      const link = byId(key + 'Link');
      if (key === page) {
        link.setAttribute('aria-current', 'page');
        byId('activePage').textContent = t({ rank: '挂机收益', xp: '经验收益', shop: '商店升级', combat: '战斗收益',
          quests: '任务材料', mastery: '精通任务', production: '连锁产线', statistics: '数据统计', queue: '行动列队', itemLookup: '物品检索',
          dropChance: '掉落估算', feedbackCredits: '反馈鸣谢' }[page]);
      } else link.removeAttribute('aria-current');
    }
    byId('mobilePagesOpen').classList.toggle('current', !['rank', 'queue', 'combat'].includes(page));
    const section = byId(page + 'Link')?.closest('.nav-section');
    if (section) section.open = true;
    if (page === 'shop' && deferredProfilePages.delete('shop')) updateShop(profile);
    if (page === 'xp' && experienceSection === 'combat') updateCombatTraining();
    if (page === 'xp' && experienceSection === 'skills') renderExperience();
    if (wasShop !== (page === 'shop') && byId('upgradeAnalysis').open) refreshUpgradeActions();
    if (page === 'itemLookup') syncItemLookupHash();
    if (page === 'dropChance') syncDropChanceHash();
    if (page === 'feedbackCredits') {
      renderFeedbackCredits();
      refreshFeedbackCredits();
    }
    if (page === 'rank' && profile && productionView) calculate(true);
    if (page === 'combat') scheduleCombatRecommendation();
    combatView?.resetSlayer?.();
    if (combatView) renderCombatGear();
    if (page === 'mastery') renderMastery();
    if (switching) window.scrollTo(0, location.hash.includes('/') ? 0 : pagePositions.get(page) ?? 0);
  }
  for (const [id, section] of [['xpSkillsButton', 'skills'], ['xpCombatButton', 'combat']]) {
    byId(id).addEventListener('click', () => {
      experienceSection = section;
      showExperienceSection();
      updateCombatTraining();
      if (section === 'skills') renderExperience();
      queuePreferences();
    });
  }
  function localizeControls() {
    applyLanguage();
    for (const heading of document.querySelectorAll('[data-nav-group]')) heading.textContent = t(heading.dataset.navGroup);
    if (lastQueueReport) renderQueueReport(profile?.characterId);
    for (const option of byId('save').querySelectorAll('[data-selected-file-name]')) {
      option.textContent = t('{name}（手动选择）', { name: option.dataset.selectedFileName });
    }
    for (const button of document.querySelectorAll('[data-duration-step]')) {
      button.title = t(Number(button.dataset.durationStep) > 0 ? '增加 30 分钟' : '减少 30 分钟');
      button.setAttribute('aria-label', button.title);
    }
    renderSaveRefreshStatus();
    renderTheme();
    renderRuntimeStatus();
    numbers = new Intl.NumberFormat(uiLocale(), { maximumFractionDigits: 0 });
    decimals = new Intl.NumberFormat(uiLocale(), { maximumFractionDigits: 2 });
    fractionalXp = new Intl.NumberFormat(uiLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    showPage();
    if (!catalog) return;
    byId('source').textContent = t('Steam 构建 {build} · {count} 项动作', {
      build: t(catalog.build), count: fullNumber(catalog.actions.length)
    });
    const dataNotes = [];
    if (catalog.dataSource === 'selected-file') dataNotes.push(t('正在使用手动选择的游戏文件。'));
    if (catalog.dataSource === 'last-readable-build') dataNotes.push(t('当前游戏数据暂无法读取，暂按上次可用数据估算。'));
    if (catalog.checksumMismatch) dataNotes.push(t('游戏数据校验值不同。收益按可读取的配方估算。'));
    byId('dataNotice').textContent = dataNotes.join(' ');
    byId('dataNotice').hidden = !dataNotes.length;
    for (const option of byId('save').options) {
      if (option.value === '') option.text = t('手动设置');
      else if (option.dataset.unknown) option.text = t('存档 {count}（格式未知）', { count: +option.dataset.unknown });
    }
    for (const option of byId('filter').options) {
      if (option.value) option.text = skillName(option.value, catalog.skills);
    }
    const itemFields = [byId('item'), byId('keptDropItem')].map(input => [input, findItem(input.value)]);
    const actionField = byId('action');
    const actionId = findAction(actionField.value)?.id;
    const itemOptions = localizedSuggestions(Object.entries(catalog.items).map(([id, item]) => ({
      key: id, name: gameName(item) ?? t('未知物品'), aliases: ['MelvorBase:' + id, ...Object.values(item.names ?? {})]
    })));
    const actionOptions = localizedSuggestions(catalog.actions.map(action => ({
      key: action.id, name: [skillName(action.skill, catalog.skills), gameName(action), actionArea(action)].filter(Boolean).join(' · '),
      aliases: [action.recipe, ...Object.values(action.names ?? {})]
    })));
    byId('items').replaceChildren(...itemOptions);
    byId('actions').replaceChildren(...actionOptions);
    for (const [input, id] of [...itemFields, [actionField, actionId]]) {
      const options = input === actionField ? actionOptions : itemOptions;
      const selected = options.find(option => option.dataset.key === id);
      if (selected) input.value = selected.value;
    }
    renderKeptDrops();
    localizeExperience();
    localizeShop();
    localizeCombat();
    localizeQuests();
    localizeItemLookup();
    localizeProduction();
    localizeActionQueue();
    if (profile) renderProfile(true);
    else void renderStatistics();
  }
  applyAccountLanguage = language => {
    uiLanguage = language;
    const url = new URL(location.href);
    url.searchParams.set('lang', uiLanguage);
    history.replaceState(null, '', url);
    localizeControls();
    queuePreferences();
    window.dispatchEvent(new Event('calculator-language'));
  };
  byId('language').addEventListener('change', event => {
    applyAccountLanguage(supportedLanguage(event.currentTarget.value) ?? 'en');
    accountPreferenceChanged('language', uiLanguage);
  });
  byId('installUpdate')?.addEventListener('click', startUpdate);
  window.addEventListener('hashchange', () => {
    showPage();
    if (!byId('questsPage').hidden) renderQuest();
    renderProduction();
    void renderStatistics();
    queuePreferences();
  });
  window.addEventListener('feedback-credits-access', showPage);
  void refreshFeedbackCredits(true);
  for (const event of ['input', 'change', 'toggle']) document.addEventListener(event, queuePreferences, true);
  window.addEventListener('pagehide', savePreferences);
  localizeControls();
  if (!webMode) {
    loadRuntimeStatus();
  }
  try {
    catalog = await get('catalog');
    initStatistics();
    initProduction(catalog);
    initExperience(catalog);
    initCombat(catalog);
    initQuests(catalog.questGuide);
    initMastery();
    initItemLookup();
    initDropChance();
    const shopLoad = get('shop').then(shop => {
      initShop(shop, catalog.items);
      if (profile) updateShop(profile);
    }).catch(error => {
      if (webMode) throw error;
      byId('shopStatus').textContent = t('商店数据读取失败。请重新启动计算器。');
    });
    const filter = byId('filter');
    for (const [id, name] of Object.entries(catalog.skills)) filter.append(new Option(name, id));
    restorePreferences();
    // Remember browsing only within this tab. Never copy search history to a synced account.
    const browseKey = 'calculator-browse-' + catalog.build;
    const browseFields = ['itemLookupSearch', 'dropChanceSearch', 'dropChanceSourceType', 'dropUnlocked'];
    try {
      const saved = JSON.parse(sessionStorage.getItem(browseKey));
      if (saved && performance.getEntriesByType('navigation')[0]?.type === 'reload') {
        for (const id of browseFields) {
          const input = byId(id);
          if (input.type === 'checkbox') input.checked = saved[id] === true;
          else if (typeof saved[id] === 'string' && (!input.options || [...input.options].some(o => o.value === saved[id]))) {
            input.value = saved[id].slice(0, 256);
          }
        }
        if (Number.isSafeInteger(saved.item) && saved.item >= 0) restoredItemOffset = saved.item;
        if (Number.isSafeInteger(saved.drop) && saved.drop >= 0) restoredDropOffset = saved.drop;
      }
    } catch { /* Browser storage can be disabled. */ }
    window.addEventListener('pagehide', () => {
      try {
        const saved = { item: itemLookupOffset, drop: dropPage * dropPageSize };
        for (const id of browseFields) {
          const input = byId(id);
          saved[id] = input.type === 'checkbox' ? input.checked : input.value;
        }
        sessionStorage.setItem(browseKey, JSON.stringify(saved));
      } catch { /* Browsing state is optional. */ }
    });
    profile ??= manualProfile();
    initActionQueue(catalog);
    initQueueSharing();
    initBankLayoutSharing();
    initCompatibility();
    initIdleDurations();
    localizeControls();
    for (const input of document.querySelectorAll('[data-suggestions]')) initSuggestions(input);
    const keptDropItem = byId('keptDropItem');
    keptDropItem.addEventListener('input', () => keptDropItem.setCustomValidity(''));
    keptDropItem.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.defaultPrevented) keepDrop();
    });
    byId('keepDrop').addEventListener('click', keepDrop);
    byId('options').addEventListener('submit', event => { event.preventDefault(); calculate(); });
    byId('options').addEventListener('change', calculate);
    byId('options').addEventListener('input', calculate);
    byId('sacrificialAnvil').addEventListener('change', event => {
      if (!profile || !canUseSacrificialAnvil(catalog, profile)) return;
      characterEdits().sacrificialAnvil = profile.sacrificialAnvil = event.currentTarget.checked;
      renderProfile(true);
      queuePreferences();
    });
    byId('astralOfferings').addEventListener('change', event => {
      if (!profile || !canUseAstralOfferings(catalog, profile)) return;
      characterEdits().astralOfferings = profile.astralOfferings = event.currentTarget.checked;
      renderProfile(true);
      queuePreferences();
    });
    for (const button of document.querySelectorAll('[data-hours]')) {
      button.addEventListener('click', () => applyIdleDuration(byId('hours'), Number(button.dataset.hours)));
    }
    for (const id of ['filter', 'search', 'idleScope']) {
      byId(id).addEventListener('input', () => { showCount = 15; calculate(true); });
    }
    byId('more').addEventListener('click', () => { showCount += 30; renderResults(); });
    byId('save').addEventListener('change', () => loadProfile());
    byId('reload').addEventListener('click', refreshSaves);
    if (!webMode) {
      byId('chooseSaveFile').hidden = false;
      byId('chooseSaveFile').addEventListener('click', () => changeSelectedSave('choose'));
      byId('forgetSaveFile').addEventListener('click', () => changeSelectedSave('forget'));
    }
    byId('item').addEventListener('input', () => {
      const id = findItem();
      if (id && profile) byId('quantity').value = profile.stock[id] ?? 0;
    });
    byId('setItem').addEventListener('click', editItem);
    byId('confirmAction').addEventListener('click', () => setAction(true));
    byId('excludeAction').addEventListener('click', () => setAction(false));
    if (webMode) await shopLoad;
    await refreshSaves();
    if (!webMode) await shopLoad;
    preferencesReady = true;
    initUpdateNotices();
    startAccountPreferences();
    renderRuntimeStatus();
    if (webMode) webMode.enableImport();
    else setInterval(() => loadProfile(true), 15000);
  } catch {
    if (webMode) webMode.initFailed();
    else byId('empty').textContent = t('初始化失败。请检查启动窗口。');
  }
}

const feedbackAccountChangeKey = 'melvor2-feedback-account-change';

function notifyFeedbackAccountChange() {
  try { localStorage.setItem(feedbackAccountChangeKey, crypto.randomUUID()); } catch { /* The current tab still receives the event. */ }
  window.dispatchEvent(new Event(feedbackAccountChangeKey));
}

function initFeedback() {
  const dialog = byId('feedbackDialog');
  const status = byId('feedbackStatus');
  const accessStatus = byId('feedbackAccessStatus');
  const signIn = byId('feedbackSignIn');
  const button = byId('feedbackSubmit');
  const form = byId('feedbackForm');
  const history = byId('feedbackHistory');
  const records = byId('feedbackRecords');
  const notice = byId('feedbackHistoryStatus');
  const refresh = byId('feedbackRefresh');
  const endpoint = webMode ? 'api/feedback' : 'feedback';
  const headers = { 'X-Calculator-Feedback': '1' };
  let dialogSession;
  let historyRequest;
  let displayed = '';

  function clearHistory() {
    historyRequest?.abort();
    historyRequest = undefined;
    records.replaceChildren();
    displayed = '';
    refresh.disabled = false;
  }

  function requireSignIn() {
    clearHistory();
    form.hidden = history.hidden = true;
    signIn.hidden = false;
    accessStatus.textContent = t('登录后可提交反馈和查看回复。');
  }

  const when = timestamp => new Date(timestamp).toLocaleString(uiLocale());
  function showRecords(rows) {
    const snapshot = JSON.stringify(rows);
    if (snapshot !== displayed) {
      displayed = snapshot;
      records.replaceChildren(...rows.map(row => {
        const item = create('li', undefined, 'feedback-record');
        item.append(create('small', [when(row.received), t(row.platform === 'desktop' ? '桌面版' : '网页版'),
          row.version && 'v' + row.version].filter(Boolean).join(' · '), 'muted'), create('p', row.message));
        if (row.reply) {
          const reply = create('div', undefined, 'feedback-record-reply');
          reply.append(create('strong', t('维护者回复')), create('p', row.reply));
          if (row.replied) reply.append(create('small', when(row.replied), 'muted'));
          item.append(reply);
        } else item.append(create('small', t('等待回复'), 'muted'));
        return item;
      }));
    }
    notice.textContent = rows.length ? '' : t('暂无反馈记录。');
  }

  async function loadHistory(showLoading = false) {
    if (!dialog.open) return;
    historyRequest?.abort();
    const controller = new AbortController();
    historyRequest = controller;
    if (showLoading && !displayed) notice.textContent = t('正在读取反馈记录…');
    refresh.disabled = true;
    try {
      const response = await fetch(endpoint, { headers, cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]) });
      if (historyRequest !== controller) return;
      if (response.status === 401) return requireSignIn();
      if (!response.ok) throw Error('feedback-history');
      const { records: rows } = await response.json();
      if (!Array.isArray(rows)) throw Error('feedback-history');
      if (historyRequest === controller) {
        accessStatus.textContent = '';
        signIn.hidden = true;
        form.hidden = history.hidden = false;
        if (history.open) showRecords(rows);
      }
    } catch {
      if (historyRequest === controller) {
        (history.hidden ? accessStatus : notice).textContent = t('反馈记录暂时无法读取，请稍后重试。');
      }
    } finally {
      if (historyRequest === controller) {
        historyRequest = undefined;
        refresh.disabled = false;
      }
    }
  }

  byId('feedbackLogField').hidden = Boolean(webMode);
  byId('feedbackOpen').addEventListener('click', () => {
    dialogSession = new AbortController();
    accessStatus.textContent = t('正在读取反馈记录…');
    dialog.showModal();
    void loadHistory(true);
  });
  byId('feedbackClose').addEventListener('click', () => dialog.close());
  signIn.addEventListener('click', () => {
    const accountDialog = byId(webMode ? 'webAccountDialog' : 'desktopAccountDialog');
    dialog.close();
    accountDialog.addEventListener('close', () => byId('feedbackOpen').click(), { once: true });
    byId(webMode ? 'webAccount' : 'desktopAccount').click();
  });
  history.addEventListener('toggle', () => {
    if (history.hidden) return;
    clearHistory();
    if (history.open) void loadHistory(true);
  });
  refresh.addEventListener('click', () => {
    clearHistory();
    void loadHistory(true);
  });

  function revalidateFeedback(accountChanged = false) {
    if (!dialog.open) return;
    clearHistory();
    form.hidden = history.hidden = signIn.hidden = true;
    if (accountChanged) {
      dialogSession?.abort();
      dialogSession = new AbortController();
      form.reset();
      button.disabled = false;
      status.textContent = '';
    }
    if (!document.hidden) {
      accessStatus.textContent = t('正在读取反馈记录…');
      void loadHistory(true);
    }
  }
  window.addEventListener(feedbackAccountChangeKey, () => revalidateFeedback(true));
  window.addEventListener('storage', event => {
    if (event.key === feedbackAccountChangeKey) revalidateFeedback(true);
  });
  document.addEventListener('visibilitychange', () => revalidateFeedback());
  dialog.addEventListener('close', () => {
    dialogSession?.abort();
    clearHistory();
    form.hidden = history.hidden = signIn.hidden = true;
    form.reset();
    status.textContent = '';
    button.disabled = false;
    notice.textContent = '';
  });
  setInterval(() => {
    if (!document.hidden && !history.hidden && history.open && !historyRequest) void loadHistory();
  }, 15000);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const message = byId('feedbackText').value.trim();
    if (!message || button.disabled || form.hidden) return;
    const { signal } = dialogSession;
    button.disabled = true;
    status.textContent = t('正在提交反馈…');
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(webMode ? { message, platform: 'web',
          version: byId('webVersion')?.querySelector('span')?.textContent.slice(1) } :
          { message, includeLog: byId('feedbackLog').checked }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(14000)])
      });
      if (signal.aborted) return;
      if (response.status === 401) return requireSignIn();
      if (response.ok) {
        form.reset();
        if (!history.open) history.open = true;
        else void loadHistory(true);
      }
      status.textContent = t(response.ok ? '反馈已提交。' : response.status === 429 ? '提交过于频繁，请稍后重试。' : '反馈未提交，请稍后重试。');
    } catch {
      if (!signal.aborted) status.textContent = t('反馈未提交，请稍后重试。');
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  });
}

initFeedback();
if (webMode) void init().catch(() => webMode.initFailed());
else init();
