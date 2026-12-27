'use strict';

let dropChanceSource;
let dropChanceIndex;
let dropChanceMatches = [];
let dropPageSize = 1;
let dropPage = 0;
let restoredDropOffset;
let dropFilterKey;
let focusDropEstimate = false;

const dropChanceKind = source => source.enemy ? 'combat' :
  source.where.container ? 'container' : source.where.skill.toLowerCase();
const dropChanceHash = (item, index) => '#drop-chance/' + encodeURIComponent(item) + '/' + index;

function combatDropProbability(chance, kills) {
  if (!(chance > 0 && chance <= 1) || !Number.isSafeInteger(kills) || kills < 0) return undefined;
  if (kills === 0) return 0;
  return chance === 1 ? 1 : -Math.expm1(kills * Math.log1p(-chance));
}

function killsForDropProbability(chance, target) {
  if (!(chance > 0 && chance <= 1) || !(target > 0 && target < 1)) return undefined;
  if (chance === 1) return 1;
  const rolls = Math.max(1, Math.ceil(Math.log1p(-target) / Math.log1p(-chance)));
  if (!Number.isSafeInteger(rolls)) return;
  return rolls > 1 && combatDropProbability(chance, rolls - 1) >= target ? rolls - 1 : rolls;
}

function chanceForDropQuantity(chance, rolls, quantity) {
  if (quantity === 1) return combatDropProbability(chance, rolls);
  if (!(chance > 0 && chance <= 1) || !Number.isSafeInteger(rolls) || rolls < 0 ||
      !Number.isSafeInteger(quantity) || quantity < 1) return undefined;
  if (rolls < quantity) return 0;
  if (chance === 1) return 1;
  // For an odd number of fair trials the two halves are exactly symmetric.
  if (chance === 0.5 && rolls === 2 * quantity - 1) return 0.5;
  let term = rolls * Math.log1p(-chance);
  let sum = term;
  const logOdds = Math.log(chance) - Math.log1p(-chance);
  for (let k = 1; k < quantity; k++) {
    term += Math.log((rolls - k + 1) / k) + logOdds;
    const larger = Math.max(sum, term);
    sum = larger + Math.log1p(Math.exp(Math.min(sum, term) - larger));
  }
  const tail = -Math.expm1(sum);
  if (tail > 0.05) return tail;
  // When nearly all probability is below the target, sum the small upper tail directly.
  let mass = Math.exp(term + Math.log((rolls - quantity + 1) / quantity) + logOdds);
  let total = mass;
  const odds = chance / (1 - chance);
  for (let k = quantity; k < rolls && mass > 0; k++) {
    mass *= (rolls - k) / (k + 1) * odds;
    if (mass <= total * Number.EPSILON) break;
    total += mass;
  }
  return Math.min(1, total);
}

function rollsForDropQuantity(chance, confidence, quantity) {
  if (quantity === 1) return killsForDropProbability(chance, confidence);
  if (!(chance > 0 && chance <= 1) || !(confidence > 0 && confidence < 1) ||
      !Number.isSafeInteger(quantity) || quantity < 1) return undefined;
  let low = quantity - 1;
  let high = quantity;
  const reaches = rolls => chanceForDropQuantity(chance, rolls, quantity) >= confidence - Number.EPSILON * 4;
  while (!reaches(high)) {
    if (high === Number.MAX_SAFE_INTEGER) return undefined;
    high = Math.min(Number.MAX_SAFE_INTEGER, high * 2);
  }
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (reaches(mid)) high = mid;
    else low = mid;
  }
  return high;
}

function itemCombatDrop(item, where) {
  if (where.kind !== 'drop' || !where.target?.startsWith('Enemy:')) return;
  const enemy = catalog.combatTargets?.find(row => row.id === where.target.slice(6));
  const drop = enemy?.drops.find(row => row.id === item);
  if (!(drop?.chance > 0)) return;
  return { item, enemy, drop, where, area: where.area?.split(':').at(-1) };
}

function itemOtherDrop(item, where) {
  if (!where.chances || !(where.container || where.skill === 'Fishing' || where.skill === 'Thieving')) return;
  const chance = -Math.expm1(Object.values(where.chances).reduce((log, odds) => log + Math.log1p(-odds), 0));
  if (chance > 0) return { item, where, chance };
}

function openDropChance(source) {
  const sources = dropChanceIndex?.get(source.item);
  const index = sources?.findIndex(entry => entry.where === source.where) ?? -1;
  if (index < 0) return;
  byId('dropChanceSearch').value = '';
  byId('dropChanceSourceType').value = dropChanceKind(source);
  selectDropChanceItem(source.item, index);
}

function selectDropChanceItem(item, index) {
  const hash = dropChanceHash(item, index);
  focusDropEstimate = true;
  if (location.hash === hash) syncDropChanceHash();
  else location.hash = hash;
}

function syncDropChanceHash() {
  if (!dropChanceIndex || byId('dropChancePage').hidden) return;
  const [, encoded, index] = location.hash.split('/');
  let item;
  try { item = encoded && decodeURIComponent(encoded); } catch { /* A malformed item link has no selection. */ }
  const sources = dropChanceIndex.get(item);
  if (sources) {
    const selected = sources[Number(index)] ?? sources[0];
    if (dropChanceSource !== selected) configureDropChance(selected);
  } else if (encoded) {
    dropChanceSource = undefined;
    byId('dropChanceEstimate').hidden = true;
    byId('dropChanceEmpty').hidden = false;
  }
  renderDropChanceItems();
  renderDropChance();
  if (focusDropEstimate && dropChanceSource) byId('dropChanceTarget').focus();
  focusDropEstimate = false;
}

function renderDropChanceItems() {
  if (!dropChanceIndex || byId('dropChancePage').hidden) return;
  dropModelCache.clear();
  const query = normalizedSuggestion(byId('dropChanceSearch').value);
  const type = byId('dropChanceSourceType').value;
  const key = JSON.stringify([type, query, uiLanguage]);
  if (key !== dropFilterKey) dropPage = 0;
  dropFilterKey = key;
  dropChanceMatches = [];
  for (const { id, item, aliases } of itemLookupIndex) {
    const sources = dropChanceIndex.get(id);
    const matchesItem = !query || aliases.some(alias => alias.includes(query));
    const index = sources?.findIndex(source => (!type || dropChanceKind(source) === type) &&
      (matchesItem || [
        source.where.container, source.enemy?.id, source.where.actionId,
        questSourceLabel(source.where), ...Object.values(catalog.items[source.where.container]?.names ?? {})
      ].some(label => label && normalizedSuggestion(label).includes(query)))) ?? -1;
    if (index >= 0) dropChanceMatches.push({ id, label: gameName(item) ?? id, aliases, index });
  }
  const sort = new Intl.Collator(uiLocale(), { numeric: true });
  dropChanceMatches.sort((a, b) => Number(b.aliases.includes(query)) - Number(a.aliases.includes(query)) ||
    sort.compare(a.label, b.label));
  byId('dropChanceClearSearch').hidden = !query;
  renderDropPage();
}

function dropResultLink(label, chance, container) {
  const link = create('a', undefined, 'item-lookup-result-link');
  link.append(create('span', label), create('small', dropPercent(chance), 'item-lookup-value'));
  if (container) link.append(create('small', container, 'drop-container-name'));
  link.title = [label, container].filter(Boolean).join(' · ');
  return link;
}

function renderDropPage() {
  const list = byId('dropChanceSearchResults');
  const compact = matchMedia('(max-width: 780px)').matches;
  const finder = list.closest('.drop-chance-finder');
  const status = byId('dropChanceSearchStatus');
  // Reserve the localized count line even on the very first visit.
  if (!status.textContent) status.textContent = ' ';
  const header = list.getBoundingClientRect().top - finder.getBoundingClientRect().top + finder.scrollTop;
  const pager = byId('dropPager');
  pager.hidden = false;
  const footer = pager.offsetHeight + parseFloat(getComputedStyle(pager).marginTop) +
    parseFloat(getComputedStyle(finder).paddingBottom) + 4;
  const available = compact ? innerHeight * .3 : finder.parentElement.clientHeight - header - footer;
  const sample = create('li');
  const type = byId('dropChanceSourceType').value;
  sample.append(dropResultLink('Mg', 0, type === 'container' ? 'Mg' : ''));
  list.append(sample);
  const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
  const height = sample.getBoundingClientRect().height + gap;
  sample.remove();
  const size = Math.max(1, Math.floor((available + gap) / Math.max(1, height)));
  if (size !== dropPageSize) {
    const first = dropPage * dropPageSize;
    const selected = dropChanceMatches.findIndex(entry => entry.id === dropChanceSource?.item);
    dropPage = Math.floor((selected >= first && selected < first + dropPageSize ? selected : first) / size);
    dropPageSize = size;
  }
  if (restoredDropOffset != null && dropChanceMatches.length) {
    dropPage = Math.floor(restoredDropOffset / dropPageSize);
    restoredDropOffset = undefined;
  }
  const count = dropChanceMatches.length;
  const pages = Math.max(1, Math.ceil(count / dropPageSize));
  dropPage = Math.min(pages - 1, Math.max(0, dropPage));
  const first = dropPage * dropPageSize;
  const end = Math.min(first + dropPageSize, count);
  byId('dropPager').hidden = pages === 1;
  byId('dropPrevious').disabled = dropPage === 0;
  byId('dropNext').disabled = dropPage === pages - 1;
  byId('dropChanceSearchStatus').textContent = count ?
    t('第 {start}–{end} 项，共 {count} 项', { start: first + 1, end, count: fullNumber(count) }) :
    t(byId('dropChanceClearSearch').hidden ? '当前游戏数据没有此类别的可估算来源。' : '没有找到符合条件的掉落物品。');
  list.replaceChildren(...dropChanceMatches.slice(first, end).map(({ id, label, index }) => {
    const row = create('li');
    const sources = dropChanceIndex.get(id);
    if (dropChanceSource?.item === id && (!type || type === dropChanceKind(dropChanceSource))) {
      index = sources.indexOf(dropChanceSource);
    }
    const source = sources[index];
    const container = type === 'container' ? questItem(source.where.container) : '';
    const link = dropResultLink(label, sourceProbability(source), container);
    link.title += ' · ' + questSourceLabel(source.where);
    link.href = dropChanceHash(id, index);
    if (dropChanceSource?.item === id) link.setAttribute('aria-current', 'true');
    link.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      selectDropChanceItem(id, index);
    });
    row.append(link);
    return row;
  }));
}

function configureDropChance(source) {
  dropChanceSource = source;
  byId('dropChanceEmpty').hidden = true;
  byId('dropChanceEstimate').hidden = false;
  byId('dropChanceCombatNote').hidden = !source.enemy;
  const sources = dropChanceIndex.get(source.item);
  const select = byId('dropChanceSourceChoice');
  select.replaceChildren(...sources.map((entry, index) => new Option(questSourceLabel(entry.where), index)));
  select.selectedIndex = sources.indexOf(source);
  byId('dropChanceSourceField').hidden = sources.length < 2;
  byId('dropChanceSingleSource').hidden = sources.length > 1;
  byId('dropChanceCombatControls').hidden = !source.enemy;
  byId('dropChanceOtherControls').hidden = !!source.enemy;
  resetDropFields();
  byId('dropChanceRateMode').value = 'loadout';
  byId('dropChanceRate').value = '';
  const areas = byId('dropChanceArea');
  areas.replaceChildren(...(source.enemy?.areas ?? []).map(area => new Option(gameName(area) ?? area.id, area.id)));
  if (source.enemy?.areas.some(area => area.id === source.area)) areas.value = source.area;
}

let dropActor, dropModelCache = new Map();
const dropPercent = chance => new Intl.NumberFormat(uiLocale(), { style: 'percent', maximumSignificantDigits: 4 }).format(chance);

function resetDropFields() {
  for (const id of ['dropChanceRollRate', 'dropChanceRollCount']) delete byId(id).dataset.manual;
  byId('dropReset').hidden = true;
}

function dropModel(action) {
  if (!action || !profile?.characterId) return;
  if (!dropModelCache.has(action.id)) {
    const dropOdds = new Map();
    const model = evaluate(action, profile, catalog, { seconds: 3600, hours: 1, production: true, includeRisky: true, dropOdds });
    dropModelCache.set(action.id, model && { ...model, dropOdds });
  }
  return dropModelCache.get(action.id);
}

function sourceProbability(source) {
  const { where, item } = source;
  if (source.enemy) return source.drop.chance;
  const odds = where.actionId && dropModel(questActions.get(where.actionId))?.dropOdds;
  if (!odds) return source.chance;
  if (where.skill === 'Fishing') return odds.get(where.kind + ':' + item) ?? source.chance;
  if (where.completion) return odds.get('completion:' + item) ?? source.chance;
  return -Math.expm1(Object.entries(where.chances).reduce((log, [key, base]) =>
    log + Math.log1p(-(odds.get(key + ':' + item) ?? base)), 0));
}

function dropActionRate(action, where) {
  const model = dropModel(action);
  if (!(model?.seconds > 0)) return;
  const frequency = where.completion ? model.thieving?.completion : model.thieving?.success ?? 1;
  if (frequency > 0) return 3600 * frequency / model.seconds;
}

function renderDropResults({ chance, rolls, quantity, hits = quantity, container, combat, hoursFor }) {
  const odds = rolls == null || !quantity ? undefined :
    chance === 0 ? 0 : chanceForDropQuantity(chance, rolls, hits);
  const average = quantity > 0 && hits > 0 && chance > 0 ? hits / chance : undefined;
  const averageHours = average && hoursFor ? hoursFor(average) : null;
  const cards = [
    [quantity ? t('至少获得 {count} 件的概率', { count: fullNumber(quantity) }) : t('请输入 1 到 100 的整数'),
      odds == null ? '—' : chance < 1 && odds > 0.9999 ? '>' + dropPercent(0.9999) : dropPercent(odds)],
    [t(combat ? '预计击杀数' : container ? '计划开箱数' : '计划次数'), rolls == null ? '—' : fullNumber(rolls)],
    [t('平均所需次数（不保证）'), average ? decimals.format(average) : '—'],
    ...(hoursFor ? [[t('按平均次数估算用时'), Number.isFinite(averageHours) ? formatXpDuration(averageHours) : '—']] : []),
    [t(combat ? '单次击杀掉落概率' : '单次获得概率'), dropPercent(chance)]
  ];
  byId('dropChanceMetrics').replaceChildren(...cards.map(([title, value]) => {
    const row = create('div');
    row.append(create('dt', title), create('dd', value));
    return row;
  }));
  const guide = byId('dropChanceGuide');
  guide.hidden = !quantity || !(chance > 0);
  if (guide.hidden) return;
  const headings = ['拿到的把握', container ? '共需箱数' : combat ? '共需击杀数' : '共需次数',
    container ? '还需多开' : combat ? '还需多击杀' : '还需多做'];
  if (hoursFor) headings.push(container ? '刷齐全部箱子用时' : '预计总用时');
  const rows = [0.5, 0.9, 0.95, 0.99].map(level => {
    const needed = rollsForDropQuantity(chance, level, hits);
    const row = [dropPercent(level), needed == null ? '—' : fullNumber(needed),
      needed == null || rolls == null ? '—' : rolls >= needed ? t('计划已足够') : '+' + fullNumber(needed - rolls)];
    if (hoursFor) {
      const hours = needed && hoursFor(needed);
      row.push(hours != null ? formatXpDuration(hours) :
        combat && needed ? t('当前补给或离线上限内无法达到') : '—');
    }
    return row;
  });
  byId('dropChanceMilestones').replaceChildren(comparisonTable(headings, rows));
}

function renderOtherDropChance(source, quantity) {
  const { where } = source;
  const chance = sourceProbability(source);
  const container = !!where.container;
  const stealing = where.skill === 'Thieving';
  const count = byId('dropChanceRollCount');
  const rate = byId('dropChanceRollRate');
  const action = where.actionId && questActions.get(where.actionId);
  const automaticRate = action && dropActionRate(action, where);
  const banked = container && profile?.characterId ? profile.stock?.[where.container] ?? 0 : null;
  if (!rate.dataset.manual) rate.value = automaticRate > 0 ? String(Number(automaticRate.toFixed(6))) : '';
  const options = rate.dataset.manual ? (rate.checkValidity() ? rate.valueAsNumber : null) : automaticRate;
  if (!count.dataset.manual) count.value = String(Math.min(10000000, banked ?? (options > 0 ? floorActionValue(options) : 100)));
  byId('dropReset').hidden = !(rate.dataset.manual || count.dataset.manual);
  byId('dropChanceRollCountLabel').firstElementChild.textContent = t(container ? '开箱次数' : where.completion ? '完成轮数' : stealing ? '成功扒窃次数' : '钓鱼次数');
  byId('dropChanceRollRateLabel').firstElementChild.textContent =
    t(container ? '每小时获得的箱数（选填）' : where.completion ? '每小时完成轮数（选填）' : stealing ? '每小时成功扒窃次数（选填）' : '每小时钓鱼次数（选填）');
  const text = [
    container ? t('按开箱表估算。若需先刷箱，请从容器的获取来源查看。') :
      t(dropModel(action) ? '按存档中的配装和加成估算' : '使用基础掉率，暂无存档速度'),
    !container && !count.dataset.manual && options > 0 && t('次数按 1 小时折算'),
    !container && !count.dataset.manual && !(options > 0) && t('暂以 100 次为例'),
    container && banked == null && !count.dataset.manual && t('暂以 100 次为例'),
    where.completion && t('每完成一整轮才判定一次奖励，耗时未计死亡或补给中断。'),
    !where.completion && stealing && t('按成功扒窃次数计算，未计死亡或补给中断'),
    (rate.dataset.manual || count.dataset.manual) && t('已手动调整')
  ].filter(Boolean).join(' · ');
  const minimum = Number.isSafeInteger(where.min) && where.min > 0 ? where.min : 1;
  const hits = Math.ceil(quantity / minimum);
  byId('dropChanceRateHint').textContent = [text, quantity > 1 && t('按每次掉落至少 {count} 件保守估算。', {
    count: fullNumber(minimum)
  })].filter(Boolean).join(' · ');
  renderDropResults({ chance, quantity, hits, container, rolls: count.checkValidity() ? count.valueAsNumber : undefined,
    hoursFor: options > 0 ? needed => needed / options : null });
}

function combatDropHours(horizon, needed) {
  if (!horizon || horizon.unknown || !(needed > 0)) return;
  let elapsed = 0;
  let completed = 0;
  for (const phase of horizon.phases) {
    if (phase.lethalHit) break;
    const progress = phase.hours * phase.killsPerHour;
    // A mean can be fractional. Rounding down before choosing a phase can
    // move the result into the next phase and interpolate backwards.
    const end = completed + progress;
    const tolerance = Math.min(1e-7, Math.abs(end) * Number.EPSILON * 2);
    if (phase.killsPerHour > 0 && end + tolerance >= needed) {
      return elapsed + Math.min(phase.hours, Math.max(0, needed - completed) / phase.killsPerHour);
    }
    completed += progress;
    elapsed += phase.hours;
  }
}

function rankDropSource(source, index, quantity, confidence) {
  const { where, enemy } = source;
  const chance = sourceProbability(source);
  const minimum = !enemy && Number.isSafeInteger(where.min) && where.min > 0 ? where.min : 1;
  const rolls = rollsForDropQuantity(chance, confidence, Math.ceil(quantity / minimum));
  const result = { source, index, chance, rolls };
  if (!rolls) return result;
  const current = source === dropChanceSource;
  const custom = byId(enemy ? 'dropChanceRate' : 'dropChanceRollRate');
  const manual = current && (enemy ? byId('dropChanceRateMode').value === 'manual' : Boolean(custom.dataset.manual));
  if (!where.container && manual && custom.checkValidity() && custom.valueAsNumber > 0) {
    result.rate = custom.valueAsNumber;
    result.hours = rolls / result.rate;
  }
  if (where.container) {
    result.unlocked = profile?.stock?.[where.container] > 0;
    result.reason = t('需 {count} 个箱子', { count: fullNumber(rolls) });
    return result;
  }
  if (!profile?.characterId) return result;
  if (enemy) {
    const location = current ? byId('dropChanceArea').value : source.area;
    const area = enemy.areas.find(row => row.id === location) ?? enemy.areas[0];
    const cap = byId('combatCap').valueAsNumber;
    if (!area || !(cap > 0)) return result;
    const { estimate, attributes } = evaluateCombatGear({ target: enemy, area,
      options: { hours: cap, cap, collect: false, sell: false, keep: new Set() } }, profile);
    result.unlocked = attributes && trainingRequirementsMet([...(area.requirements ?? []), ...(enemy.requirements ?? [])],
      profile, attributes.style, catalog);
    if (manual) return result;
    if (!result.unlocked) return result;
    result.hours = combatDropHours(estimate, rolls);
    result.rate = attributes?.perHour;
    if (estimate && !result.hours) result.reason = t('补给、风险或时限受限');
  } else {
    const action = questActions.get(where.actionId);
    result.unlocked = action && unlocked(action, profile);
    if (manual) return result;
    if (result.unlocked) result.rate = dropActionRate(action, where);
    if (result.rate > 0) result.hours = rolls / result.rate;
  }
  return result;
}

function renderDropRanking(sources, quantity, confidence) {
  const panel = byId('dropRanking');
  panel.hidden = !quantity || sources.length < 2;
  if (panel.hidden) return;
  const filter = byId('dropUnlocked');
  filter.disabled = !profile?.characterId;
  const ranked = sources.map((source, index) => rankDropSource(source, index, quantity, confidence))
    .filter(row => filter.disabled || !filter.checked || row.unlocked)
    .sort((a, b) => (a.hours ?? Infinity) - (b.hours ?? Infinity) || (a.rolls ?? Infinity) - (b.rolls ?? Infinity));
  const percent = new Intl.NumberFormat(uiLocale(), { style: 'percent', maximumSignificantDigits: 4 });
  const rows = ranked.map(({ source, index, chance, rate, hours, rolls, reason, unlocked }) => {
    const link = create('a', questSourceLabel(source.where));
    link.href = dropChanceHash(source.item, index);
    if (source === dropChanceSource) link.setAttribute('aria-current', 'true');
    const note = !source.where.container && unlocked === false ? t('尚未解锁') : reason;
    return [link, percent.format(chance), rate > 0 ? decimals.format(rate) : '—', rolls ? fullNumber(rolls) : '—',
      hours > 0 ? formatXpDuration(hours) : note ?? '—'];
  });
  byId('dropRanks').replaceChildren(rows.length ? comparisonTable(['获取来源', '单次获得概率', '每小时次数', '所需次数', '预计耗时'], rows)
    : t('暂无已确认解锁的来源'));
}

function renderDropChance() {
  if (byId('dropChancePage').hidden) return;
  if (dropActor !== profile) {
    if (dropActor?.characterId !== profile?.characterId) resetDropFields();
    dropActor = profile;
    dropModelCache.clear();
    renderDropPage();
  }
  if (!dropChanceSource) return;
  const sources = dropChanceIndex.get(dropChanceSource.item);
  byId('dropChanceTarget').textContent = questItem(dropChanceSource.item);
  byId('dropChanceSingleSource').textContent = sources.length === 1 ? questSourceLabel(dropChanceSource.where) : '';
  const containerId = dropChanceSource.where.container;
  const containerInfo = byId('dropChanceContainerInfo');
  containerInfo.hidden = !containerId;
  if (containerId) {
    const link = create('a', t('查看宝箱获取来源'));
    link.href = itemLookupHash(containerId);
    const owned = profile?.characterId ? create('small', t('仓库已有 {count} 个', {
      count: fullNumber(profile.stock?.[containerId] ?? 0)
    }), 'muted') : '';
    containerInfo.replaceChildren(link, owned);
  }
  const count = byId('dropChanceQuantity');
  const quantity = count.checkValidity() ? count.valueAsNumber : undefined;
  renderDropRanking(sources, quantity, 0.9);
  for (const [index, option] of [...byId('dropChanceSourceChoice').options].entries()) {
    option.text = questSourceLabel(sources[index].where);
  }
  if (!dropChanceSource.enemy) return renderOtherDropChance(dropChanceSource, quantity);
  const { enemy, drop } = dropChanceSource;
  const areas = byId('dropChanceArea');
  const area = enemy.areas.find(row => row.id === areas.value);
  for (const option of areas.options) option.text = gameName(enemy.areas.find(row => row.id === option.value)) ?? option.value;
  byId('dropChanceArea').parentElement.hidden = enemy.areas.length < 2;
  const rateInput = byId('dropChanceRate');
  const hours = byId('dropChanceHours');
  const manual = byId('dropChanceRateMode').value === 'manual';
  byId('dropChanceManual').hidden = !manual;
  const attrs = !manual && area &&
    combatAttributes(combatView.model, profile, enemy, area, combatView.spells, combatView.supplyRules, { quick: true });
  const autoRate = attrs?.perHour > 0 && Number.isFinite(attrs.perHour) ? attrs.perHour : undefined;
  const rate = manual ? rateInput.checkValidity() ? rateInput.valueAsNumber : undefined : autoRate;
  const unlocked = attrs && trainingRequirementsMet([...area.requirements, ...enemy.requirements], profile, attrs.style, catalog);
  const cap = byId('combatCap').valueAsNumber;
  const estimate = duration => evaluateCombatGear({ target: enemy, area,
    options: { hours: duration, cap, collect: false, sell: false, keep: new Set() } }, profile).estimate;
  const auto = !manual && unlocked && autoRate && cap > 0 && hours.checkValidity() ? estimate(hours.valueAsNumber) : null;
  const usable = auto && !auto.unknown && !auto.phases.some(phase => phase.lethalHit);
  byId('dropChanceRateHint').textContent = manual ?
    t(rate > 0 ? '正在使用手动输入的击杀速度。' : '请输入每小时击杀数。') :
    autoRate ? [
      t('当前配装约每小时击杀 {rate} 次', {
        rate: new Intl.NumberFormat(uiLocale(), { maximumSignificantDigits: 5 }).format(autoRate)
      }),
      !unlocked ? t('当前角色尚未解锁该战斗地点或目标。') :
        auto && !usable ? t('自动估算存在补给或生存风险，可切换手动输入。') :
        auto?.limit && t('预计补给或生命值将在 {time} 后限制继续战斗。', { time: formatXpDuration(auto.activeHours) })
    ].filter(Boolean).join(' · ') : t('暂无可用的配装估算，可切换为手动输入。');
  const kills = manual && rate > 0 && hours.checkValidity() ? completedCombatCount(rate * hours.valueAsNumber) : usable ? auto.kills : undefined;
  const doubling = attrs?.loot?.[drop.buriable ? 'BuriableDoublingChance' : 'ItemDoublingChance'];
  if (doubling > 0) byId('dropChanceRateHint').textContent += ' · ' +
    t('数量翻倍概率 {chance}，不改变单次掉落率。', { chance: dropPercent(doubling) });
  if (quantity > 1) byId('dropChanceRateHint').textContent += ' · ' + t('按每次命中获得 1 件保守估算。');
  let horizon;
  const hoursFor = usable ? needed => {
    horizon ??= auto.plannedHours >= cap ? auto : estimate(cap);
    return combatDropHours(horizon, needed);
  } : manual && rate > 0 ? needed => needed / rate : null;
  renderDropResults({ chance: drop.chance, rolls: kills, quantity, combat: true, hoursFor });
}

function initDropChance() {
  dropChanceIndex = new Map();
  for (const id of Object.keys(questGuide.sources)) {
    const sources = questSourcesFor(id).map(where => itemCombatDrop(id, where) ?? itemOtherDrop(id, where)).filter(Boolean);
    if (sources.length) dropChanceIndex.set(id, sources);
  }
  byId('dropUnlocked').addEventListener('change', renderDropChance);
  for (const [id, delta] of [['dropPrevious', -1], ['dropNext', 1]]) {
    byId(id).addEventListener('click', () => {
      dropPage += delta;
      renderDropPage();
      byId('dropChanceSearchResults').scrollTop = 0;
    });
  }
  const search = byId('dropChanceSearch');
  search.addEventListener('input', event => { if (!event.isComposing) renderDropChanceItems(); });
  search.addEventListener('compositionend', renderDropChanceItems);
  byId('dropChanceClearSearch').addEventListener('click', () => {
    search.value = '';
    renderDropChanceItems();
    search.focus();
  });
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || !dropChanceMatches.length) return;
    event.preventDefault();
    const { id, index } = dropChanceMatches[dropPage * dropPageSize];
    selectDropChanceItem(id, index);
  });
  let frame;
  const resizeList = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (!byId('dropChancePage').hidden) renderDropPage();
    });
  };
  window.addEventListener('resize', resizeList);
  const observer = new ResizeObserver(resizeList);
  observer.observe(byId('dropChanceSearchStatus'));
  observer.observe(byId('dropChanceSearchResults').closest('.drop-chance-layout'));
  byId('dropChanceSourceType').addEventListener('change', () => {
    renderDropChanceItems();
    const type = byId('dropChanceSourceType').value;
    if (type && dropChanceSource && dropChanceKind(dropChanceSource) !== type) {
      const first = dropChanceMatches[0];
      if (first) selectDropChanceItem(first.id, first.index);
      else {
        dropChanceSource = undefined;
        byId('dropChanceEstimate').hidden = true;
        byId('dropChanceEmpty').hidden = false;
      }
    }
  });
  byId('dropChanceSourceChoice').addEventListener('change', event => {
    if (!dropChanceSource) return;
    location.hash = dropChanceHash(dropChanceSource.item, event.target.selectedIndex);
  });
  byId('dropReset').addEventListener('click', () => {
    resetDropFields();
    renderDropChance();
  });
  for (const id of ['dropChanceRollCount', 'dropChanceRollRate']) {
    const field = byId(id);
    field.addEventListener('input', () => { field.dataset.manual = '1'; });
    field.addEventListener('blur', () => {
      if (!field.value && !field.validity.badInput) {
        delete field.dataset.manual;
        renderDropChance();
      }
    });
  }
  for (const id of ['dropChanceArea', 'dropChanceHours', 'dropChanceRateMode', 'dropChanceRate',
    'dropChanceQuantity', 'dropChanceRollCount', 'dropChanceRollRate']) {
    byId(id).addEventListener('input', renderDropChance);
  }
  syncDropChanceHash();
}

if (typeof module !== 'undefined') module.exports = { combatDropHours, combatDropProbability, killsForDropProbability,
  chanceForDropQuantity, rollsForDropQuantity };
