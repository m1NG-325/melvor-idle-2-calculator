function meetsShopCondition(condition, character) {
  switch (condition.type) {
    case 'Level': {
      const level = character.levels?.[condition.skill];
      return level == null ? null : level >= condition.level;
    }
    case 'ShopPurchase':
      return character.purchases ? (character.purchases[condition.id] ?? 0) >= condition.amount : null;
    case 'DungeonStatistic':
      return character.dungeonCompletions ? (character.dungeonCompletions[condition.id] ?? 0) >= condition.amount : null;
    case 'SlayerMasterStatistic':
      return character.slayerCompletions ? (character.slayerCompletions[condition.id] ?? 0) >= condition.amount : null;
    case 'QuestComplete':
      return character.questProgress ? character.questProgress[condition.id]?.status === 3 : null;
    case 'MasteryGuildRank':
      return character.ranks?.[condition.skill]?.includes(condition.rank) ?? null;
    case 'DemoLocked':
      return false;
    default:
      return null;
  }
}

function meetsShopGroup(conditions, character) {
  const groups = [];
  for (const condition of conditions) {
    if (!condition.or || !groups.length) groups.push([]);
    groups.at(-1).push(meetsShopCondition(condition, character));
  }
  if (groups.some(group => group.every(state => state === false))) return false;
  return groups.every(group => group.includes(true)) ? true : null;
}

function shopVisibility(upgrade, character, purchased) {
  if (upgrade.referenceReason) return { state: 'reference' };
  if (!character.date) return { state: 'unknown' };
  const display = (upgrade.displayRequirements ?? []).map(group => meetsShopGroup(group, character));
  if (display.includes(false)) return { state: 'hidden', reason: '未满足显示条件' };
  if (display.includes(null)) return { state: 'unknown' };
  const unlocked = meetsShopGroup(upgrade.requirements ?? [], character);
  if (purchased || unlocked || character.shopShowLocked === true) return { state: 'visible', unlocked };
  if (unlocked === false && character.shopShowLocked === false) {
    return { state: 'hidden', reason: '商店关闭了显示锁定项' };
  }
  return { state: 'unknown' };
}

function calculateShoppingList(shop, items, selected, character, scope = 'all', purchaseFilter = 'pending', language = 'zh',
  formatName = (names, fallback) => names?.[language] ?? fallback) {
  const resources = new Map();
  let upgradeCount = 0;
  let hiddenCount = 0;
  let unknownCount = 0;
  let purchasedCount = 0;
  let pendingCount = 0;
  const purchases = [];
  const upgrades = scope === 'reference' ? shop.referenceUpgrades : shop.upgrades;
  for (const upgrade of upgrades) {
    if (!selected.has(upgrade.group)) continue;
    const bought = character.purchases?.[upgrade.id] ?? 0;
    const remaining = purchaseFilter === 'purchased' ? 0 : Math.max(0, upgrade.target - bought);
    const purchased = purchaseFilter === 'pending' ? 0 : bought;
    if (!remaining && !purchased) continue;
    const visibility = shopVisibility(upgrade, character, bought > 0);
    if (scope === 'ready' && (!remaining || visibility.state !== 'visible' || visibility.unlocked !== true)) continue;
    if (visibility.state === 'hidden') hiddenCount++;
    if (visibility.state === 'unknown') unknownCount++;
    if (scope === 'visible' && visibility.state !== 'visible') continue;
    upgradeCount++;
    if (purchased) purchasedCount++;
    if (remaining) pendingCount++;
    purchases.push({ upgrade, remaining, purchased, visibility });
    for (const cost of upgrade.costs) {
      const key = cost.type + ':' + cost.id;
      let resource = resources.get(key);
      if (!resource) {
        const isCurrency = cost.type === 'currency';
        const names = isCurrency ? shop.currencyLabels?.[cost.id] : items[cost.id]?.names;
        const fallback = isCurrency ? shop.currencies[cost.id] : items[cost.id]?.name;
        resource = {
          ...cost, total: 0, spent: 0, uses: [],
          names, name: formatName(names, fallback) ?? cost.id,
          available: character.date
            ? (isCurrency ? character.currencies[cost.id] : character.stock[cost.id]) ?? 0
            : null
        };
        resources.set(key, resource);
      }
      const total = cost.quantity * remaining;
      const spent = cost.quantity * purchased;
      resource.total += total;
      resource.spent += spent;
      resource.uses.push({ upgrade, remaining, total, purchased, spent, visibility });
    }
  }
  for (const resource of resources.values()) {
    resource.shortage = resource.available === null ? null : Math.max(0, resource.total - resource.available);
  }
  const sorted = [...resources.values()].sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name, language));
  return { upgradeCount, pendingCount, purchasedCount, hiddenCount, unknownCount, resources: sorted, purchases };
}

let shopView;

function shopCurrencyName(id) {
  const shop = shopView?.shop;
  return localizedName(shop?.currencyLabels?.[id], shop?.currencies?.[id]) ??
    (id === 'GoldPieces' ? t('金币') : t('未知货币'));
}

function localizeShop() {
  if (!shopView) return;
  const labels = new Map(shopView.shop.groups.map(group => [group.id, gameName(group)]));
  shopView.categoryNames = labels;
  for (const input of byId('shopCategories').querySelectorAll('input')) {
    input.nextElementSibling.textContent = labels.get(input.value);
  }
}

function initShop(shop, items) {
  const categoryNames = new Map(shop.groups.map(group => [group.id, gameName(group)]));
  const selected = new Set(preferences.shopSelected?.filter(id => categoryNames.has(id)) ?? categoryNames.keys());
  shopView = { shop, items, categoryNames, selected, character: null,
    choices: { purchase: new Set(), resource: new Set() } };
  const categoryControls = new Map();
  const selectAll = byId('shopSelectAll');
  byId('upgradeAnalysis').addEventListener('toggle', refreshUpgradeActions);
  byId('upgradeRun').addEventListener('click', compareUpgrades);
  byId('upgradeAction').addEventListener('change', compareUpgrades);
  byId('upgradeOrder').addEventListener('change', () => {
    if (shopView.upgradeRows) renderUpgradeRows(shopView.upgradeRows);
  });

  function refreshSelection() {
    selectAll.checked = selected.size === categoryNames.size;
    selectAll.indeterminate = selected.size > 0 && selected.size < categoryNames.size;
    for (const [id, box] of categoryControls) box.checked = selected.has(id);
    renderShop();
  }

  byId('shopCategories').replaceChildren(...shop.groups.map(group => {
    const label = create('label', undefined, 'check');
    const box = create('input');
    box.type = 'checkbox';
    box.value = group.id;
    box.addEventListener('change', () => {
      if (box.checked) selected.add(group.id);
      else selected.delete(group.id);
      refreshSelection();
    });
    label.append(box, create('span', gameName(group)));
    categoryControls.set(group.id, box);
    return label;
  }));

  selectAll.addEventListener('change', () => {
    const checked = selectAll.checked;
    selected.clear();
    if (checked) for (const id of categoryNames.keys()) selected.add(id);
    refreshSelection();
  });
  byId('shopClear').addEventListener('click', () => { selected.clear(); refreshSelection(); queuePreferences(); });
  byId('shopSearch').addEventListener('input', renderShop);
  byId('shopShortages').addEventListener('change', renderShop);
  byId('shopQueueableOnly').addEventListener('change', renderShop);
  byId('shopSelectVisibleRows').addEventListener('click', () => {
    const { byPurchase, rows } = shopView.queueChoices;
    const mode = byPurchase ? 'purchase' : 'resource';
    const keys = rows.filter(row => shopSelectable(row, byPurchase)).map(row => shopRowKey(row, byPurchase));
    const selected = shopView.choices[mode];
    const clear = keys.every(key => selected.has(key));
    for (const key of keys) {
      if (clear) selected.delete(key);
      else selected.add(key);
    }
    byId('shopQueueStatus').textContent = '';
    renderShop();
  });
  byId('shopScope').addEventListener('change', renderShop);
  byId('shopPurchaseFilter').addEventListener('change', renderShop);
  byId('shopLayout').addEventListener('change', renderShop);
  byId('shopToQueue').addEventListener('click', addShoppingQueue);
  refreshSelection();
}

function updateShop(character) {
  if (!shopView) return;
  shopView.character = character;
  shopView.analysisGroups = undefined;
  renderShop();
}

function renderShop() {
  const { shop, items, categoryNames, selected, character } = shopView;
  if (!character) return;
  const analysisGroups = [...selected].join(',');
  if (shopView.analysisGroups !== analysisGroups) {
    shopView.analysisGroups = analysisGroups;
    refreshUpgradeActions();
  }
  const scope = byId('shopScope').value;
  const purchases = byId('shopPurchaseFilter');
  purchases.disabled = !character.purchases;
  const purchaseFilter = purchases.disabled ? 'pending' : purchases.value;
  const showPurchased = purchaseFilter !== 'pending';
  const showPending = purchaseFilter !== 'purchased';
  const obtainableOnly = byId('shopQueueableOnly');
  obtainableOnly.disabled = !character.characterId || !showPending || scope === 'reference';
  const list = calculateShoppingList(shop, items, selected, character, scope, purchaseFilter, uiLocale(), localizedName);
  const search = byId('shopSearch').value.trim().toLocaleLowerCase();
  const shortages = byId('shopShortages');
  shortages.disabled = !character.date || !showPending;
  const showShortages = shortages.checked && !shortages.disabled;
  const byPurchase = byId('shopLayout').value === 'purchase';
  const searchMatches = values => values.some(value => value?.toLocaleLowerCase().includes(search));
  const matches = list.resources.filter(resource => (!showShortages || resource.shortage > 0) && (
    !search || [resource.name, resource.id, ...Object.values(resource.names ?? {})].some(name => name.toLocaleLowerCase().includes(search)) ||
    resource.uses.some(({ upgrade }) => [gameName(upgrade), upgrade.name, upgrade.id, upgrade.section,
      localizedName(upgrade.sectionNames, upgrade.section), categoryNames.get(upgrade.group),
      ...Object.values(upgrade.names ?? {}), ...Object.values(upgrade.sectionNames ?? {})]
      .some(text => text?.toLocaleLowerCase().includes(search)))
  ));
  const purchasesShown = list.purchases.filter(({ upgrade, remaining }) => {
    const costs = upgrade.costs;
    if (showShortages && !costs.some(cost => cost.quantity * remaining >
      ((cost.type === 'currency' ? character.currencies : character.stock)?.[cost.id] ?? 0))) return false;
    return !search || searchMatches([gameName(upgrade), upgrade.name, upgrade.id, shopPurchaseLocation(upgrade),
      ...Object.values(upgrade.names ?? {}), ...costs.flatMap(cost => [cost.id, cost.type === 'currency' ?
        shopCurrencyName(cost.id) : gameName(items[cost.id])])]);
  });
  const matching = byPurchase ? purchasesShown : matches;
  const filterObtainable = obtainableOnly.checked && !obtainableOnly.disabled;
  byId('shopObtainableHint').hidden = !filterObtainable;
  const rows = filterObtainable ?
    matching.filter(row => shopRowObtainable(row, byPurchase, character)) : matching;
  shopView.queueChoices = { byPurchase, rows };

  byId('shopStatus').textContent = [
    t('{count} 个已选类别', { count: selected.size }),
    ...(list.hiddenCount ? [t(scope === 'all' ? '其中 {count} 项当前隐藏' : '已排除 {count} 项当前隐藏', { count: list.hiddenCount })] : []),
    ...(character.date && list.unknownCount ? [t('{count} 项显示状态待核对', { count: list.unknownCount })] : []),
    character.purchases ? t('存档 {name}', { name: character.name }) :
      t(character.date ? '未读到购买记录，按未购计算' : '未载入存档，仅显示总需求')
  ].join(' · ');
  byId('shopPendingCount').textContent = fullNumber(list.pendingCount);
  byId('shopPurchasedCount').textContent = showPurchased ? fullNumber(list.purchasedCount) : '—';
  byId('shopResourceCount').textContent = fullNumber(list.resources.length);
  byId('shopTable').classList.toggle('show-spent', showPurchased);
  byId('shopTable').classList.toggle('purchased-only', !showPending);
  byId('shopCostHelp').textContent = t(showPurchased
    ? '已购用量按存档购买次数和本版标价估算。还缺只计算尚未购买的部分。'
    : '带已购标记的商品按首次购买规划。普通可重复购买的补给不计入。');
  byId('shopScopeHelp').textContent = t({
    visible: '按存档的商店显示设置筛选。游戏开启「显示锁定项」时，这里也会统计可见但尚未解锁的升级。',
    ready: '仅统计已显示且已满足购买条件的待购升级。',
    all: '统计本版正式商店里所有升级，包含还没显示或解锁的项目。展开资源可查看显示状态和前置条件。',
    reference: '这里只列安装数据中有价格的未上架或旧测试条目，费用单独统计。'
  }[scope]);
  byId('shopTable').hidden = !rows.length;
  byId('shopResourceHeader').hidden = byPurchase;
  byId('shopResourcesTitle').textContent = t(byPurchase ? '购买项目清单' : '升级资源清单');
  const empty = byId('shopEmpty');
  empty.hidden = !!rows.length;
  empty.textContent = t(!selected.size ? '请选择至少一个商店类别。' :
    scope === 'visible' && !character.date ? '载入角色存档后可判断当前显示的升级。也可以切换到「全部已知」。' :
    list.upgradeCount === 0 ? (showPending ? '所选类别没有匹配的升级。' : '所选类别没有已购升级。') :
      !list.resources.length ? '所选升级无需支付资源。' :
        obtainableOnly.checked && !obtainableOnly.disabled ? '当前结果中没有已备齐或有已解锁来源的材料。' :
        search ? '没有匹配的资源或升级。' : '所选升级的资源已经够用。');

  const container = byId('shopResources');
  const expanded = new Set([...container.querySelectorAll('details[open]')].map(row => row.dataset.resource));
  container.replaceChildren(...(byPurchase ? rows.map(row => renderShopPurchase(row, expanded, showPurchased, showPending)) :
    rows.map(resource => renderShopResource(resource, expanded, showPurchased, showPending))));
  updateShoppingQueueButton();
}

function shopPurchaseLocation(upgrade) {
  const category = shopView.categoryNames.get(upgrade.group);
  const section = localizedName(upgrade.sectionNames, upgrade.section);
  return [category, section === category ? '' : section].filter(Boolean).join(' › ');
}

function shoppingCheckbox(mode, key, name) {
  const input = create('input');
  input.type = 'checkbox';
  input.checked = shopView.choices[mode].has(key);
  input.setAttribute('aria-label', t('选择 {name}', { name }));
  input.addEventListener('click', event => event.stopPropagation());
  input.addEventListener('change', () => {
    if (input.checked) shopView.choices[mode].add(key);
    else shopView.choices[mode].delete(key);
    byId('shopQueueStatus').textContent = '';
    updateShoppingQueueButton();
  });
  return input;
}

function shopRowKey(row, byPurchase) {
  return byPurchase ? row.upgrade.id : row.type + ':' + row.id;
}

function shopSelectable(row, byPurchase) {
  return byPurchase ? row.remaining > 0 && row.upgrade.costs.length > 0 : row.total > 0;
}

function shopRowObtainable(row, byPurchase, character) {
  if (!shopSelectable(row, byPurchase)) return false;
  const costs = byPurchase ? row.upgrade.costs.map(cost => ({ ...cost, total: cost.quantity * row.remaining })) : [row];
  function hasSource(id, parents = new Set()) {
    if (parents.has(id)) return false;
    const path = new Set(parents).add(id);
    return (catalog.questGuide.sources[id] ?? []).some(source => {
      if (source.actionId && character.excluded?.includes(source.actionId)) return false;
      if (source.level && !(character.levels?.[source.skill] >= source.level)) return false;
      if (source.questOnly && !source.stages?.some(({ quest, step }) =>
        character.questProgress?.[quest]?.status === 1 && character.questProgress[quest].steps?.[step]?.status === 1)) return false;
      if (source.kind === 'reward' && character.questProgress?.[source.target.split(':')[1]]?.status === 3) return false;
      const confirmed = source.actionId && character.confirmed?.includes(source.actionId);
      if (!requirementClauses(source.requirementGroups ?? []).every(group => group.some(req =>
        questSourceRequirementMet(req, character) === true ||
        (confirmed && !['Level', 'QuestComplete', 'QuestStepActive', 'QuestTaskGoalActive'].includes(req.type))))) return false;
      if (source.container) return character.stock?.[source.container] > 0 || hasSource(source.container, path);
      if (source.kind === 'modifierDrop') {
        const action = catalog.actions.find(a => a.id === source.actionId);
        return action?.bar === id && actionModifiers(action, character, catalog)('BarItemChance') > 0;
      }
      return true;
    });
  }
  return costs.every(({ type, id, total }) => {
    if (type === 'currency') return (character.currencies?.[id] ?? 0) >= total ||
      id === 'GoldPieces' || (id === 'SlayerCoins' && character.levels?.Slayer > 0);
    return (character.stock?.[id] ?? 0) >= total || hasSource(id);
  });
}

function selectedShoppingCosts() {
  const { byPurchase, rows } = shopView.queueChoices;
  const selected = shopView.choices[byPurchase ? 'purchase' : 'resource'];
  const costs = byPurchase ? rows.filter(row => selected.has(row.upgrade.id)).flatMap(({ upgrade, remaining }) =>
    upgrade.costs.map(cost => ({ ...cost, total: cost.quantity * remaining }))) :
    rows.filter(row => selected.has(row.type + ':' + row.id));
  const resources = new Map();
  for (const { total, id, type } of costs) if (total > 0) {
    const key = type + ':' + id;
    if (!resources.has(key)) resources.set(key, { type, id, total: 0 });
    resources.get(key).total += total;
  }
  return [...resources.values()];
}

function updateShoppingQueueButton() {
  const { byPurchase, rows } = shopView.queueChoices;
  const selected = shopView.choices[byPurchase ? 'purchase' : 'resource'];
  const keys = rows.filter(row => shopSelectable(row, byPurchase)).map(row => shopRowKey(row, byPurchase));
  const selectAll = byId('shopSelectVisibleRows');
  selectAll.disabled = !keys.length;
  selectAll.textContent = t(keys.length && keys.every(key => selected.has(key)) ? '取消全选当前结果' : '全选当前结果');
  const costs = selectedShoppingCosts();
  byId('shopToQueue').disabled = !shopView.character?.characterId || !costs.length;
}

function planShoppingQueue(shopping, actor) {
  const result = planProduction(catalog, actor, productionView.index, null, 0, true, productionCycle, { shopping, allowPurchases: false });
  if (result.missing.length) {
    return { error: t('以下材料暂无可执行的产线：{items}', { items: result.missing.map(questItem).join(' · ') }) };
  }
  const steps = productionQueueSteps(result, false);
  const planned = steps.map(step => step.goal?.value);
  if (steps.some(step => !validQueueStep(step) ||
    !catalog.queueSkills?.includes(actionQueue.targets.get(step.key)?.skill))) {
    return { error: t('这套方案含需手动执行的步骤。') };
  }
  if (!steps.length) {
    return { steps };
  }
  const start = actionQueue.steps.length;
  if (start + steps.length > maxQueueSteps) {
    return { error: t('队列最多可添加 200 步。') };
  }
  for (let pass = 0; pass <= steps.length; pass++) {
    const forecast = queueForecast([...actionQueue.steps, ...steps], actor, catalog, actionQueue.targets);
    const index = forecast.findIndex(row => row.blocked);
    if (index < 0) break;
    const fixes = (forecast[index].missing ?? []).map(({ id, currency, missing }) => {
      const earlier = !currency && steps.slice(0, Math.max(0, index - start)).findLast(step => step.goal?.type === 'item' && step.goal.item === id);
      return { earlier, missing };
    });
    if (index < start || pass === steps.length || !fixes.length || fixes.some(({ earlier, missing }) =>
      !earlier || !missing || !validQueueStep({ ...earlier, goal: { ...earlier.goal, value: earlier.goal.value + missing } }))) {
      const issue = forecast[index];
      const reason = [t(issue.reason), issue.detail, ...(issue.missing ?? []).map(({ id, currency, missing }) =>
        (currency ? shopCurrencyName(id) : questItem(id)) + ' × ' + fullNumber(missing))].filter(Boolean).join(' · ');
      return { error: t('第 {step} 步：{detail}', { step: index + 1, detail: reason }) };
    }
    for (const { earlier, missing } of fixes) earlier.goal.value += missing;
  }
  const guarded = productionQueueSteps(result).map((step, index) => {
    const repaired = steps[index]?.goal;
    if (repaired?.type !== 'item' || repaired.value <= (planned[index] ?? Infinity)) return step;
    return { ...step, goal: step.goal?.type === 'owned' ?
      { ...step.goal, value: step.goal.value + repaired.value - planned[index] } : repaired };
  });
  return { steps: guarded };
}

function addShoppingQueue() {
  const actor = shopView.character;
  const notice = byId('shopQueueStatus');
  if (queueBusy()) {
    notice.textContent = t('挂机中，队列已锁定。');
    return;
  }
  const costs = selectedShoppingCosts();
  const manual = costs.filter(cost => cost.type === 'currency' && cost.total > (actor.currencies?.[cost.id] ?? 0))
    .map(cost => shopCurrencyName(cost.id) + ' × ' + fullNumber(cost.total - (actor.currencies?.[cost.id] ?? 0)));
  const shopping = new Map(costs.filter(cost => cost.type === 'item').map(cost => [cost.id, cost.total]));
  const complete = planShoppingQueue(shopping, actor);
  let steps = complete.steps ?? [];
  const skipped = [];
  if (complete.error) {
    const accepted = new Map();
    for (const [id, count] of shopping) {
      const candidate = planShoppingQueue(new Map([...accepted, [id, count]]), actor);
      if (candidate.error) {
        const missing = Math.max(0, count - (actor.stock?.[id] ?? 0));
        skipped.push(questItem(id) + ' × ' + fullNumber(missing) + ' · ' + candidate.error);
      } else {
        accepted.set(id, count);
        steps = candidate.steps;
      }
    }
  }
  const problems = [...skipped, ...manual];
  if (!steps.length) {
    notice.textContent = problems.length ? t('需另行准备：{items}', { items: problems.join('\n') }) :
      t('所选项目的材料已齐备。');
    return;
  }
  if (problems.length && !confirm(t('可加入 {count} 步。以下材料需另行准备，是否加入可执行部分？\n{items}',
    { count: steps.length, items: problems.join('\n') }))) return;
  if (!appendQueuePlan(steps)) notice.textContent = t('队列最多可添加 200 步。');
}

function upgradeCost(upgrade) {
  let cost = 0;
  for (const row of upgrade.costs) {
    const price = row.type === 'currency' ? (row.id === 'GoldPieces' ? 1 : undefined) : catalog.items[row.id]?.price;
    if (!Number.isFinite(price)) return;
    cost += row.quantity * price;
  }
  return cost;
}

function upgradeActions(character) {
  return catalog.actions.filter(action => unlocked(action, character) && !['ShopPurchase', 'ItemUpgrade'].includes(action.kind));
}

function refreshUpgradeActions() {
  const panel = byId('upgradeAnalysis');
  if (!shopView?.character) return;
  shopView.analysisVersion = (shopView.analysisVersion ?? 0) + 1;
  shopView.upgradeRows = null;
  byId('upgradeResults').replaceChildren();
  byId('upgradeBaseline').hidden = true;
  if (!panel.open || byId('shopPage').hidden) return;
  const select = byId('upgradeAction');
  const previous = select.value;
  const actions = upgradeActions(shopView.character);
  select.replaceChildren(...actions.map(action => new Option([skillName(action.skill, catalog.xpSkills), gameName(action)].join(' · '), action.id)));
  if (actions.some(row => row.id === previous)) select.value = previous;
  byId('upgradeRun').disabled = !actions.length || !shopView.character.characterId;
  if (shopView.analysisRan && !byId('upgradeRun').disabled) {
    void compareUpgrades();
    return;
  }
  byId('upgradeSummary').textContent = t('按所选商店分类比较已解锁升级，材料按售价折算，队列按完整一轮估算');
}

function queueUpgradeDuration(steps, actor) {
  if (!steps.length) return;
  const forecast = queueForecast(steps, actor, catalog, actionQueue.targets);
  if (forecast.every(row => !row.blocked && !row.uncertain && Number.isFinite(row.seconds))) {
    return forecast.reduce((total, row) => total + row.seconds, 0);
  }
}

async function compareUpgrades() {
  const { character, shop, selected } = shopView;
  const action = catalog.actions.find(row => row.id === byId('upgradeAction').value);
  if (!action || !character?.characterId) return;
  shopView.analysisRan = true;
  shopView.upgradeRows = null;
  byId('upgradeResults').replaceChildren();
  const version = shopView.analysisVersion = (shopView.analysisVersion ?? 0) + 1;
  const summary = byId('upgradeSummary');
  summary.textContent = t('正在对比升级…');
  const steps = structuredClone(actionQueue.steps);
  const settings = { hours: 1, seconds: 3600, sell: true, sellSpecial: true, keptDrops: new Set(character.keep ?? []), includeRisky: true };
  const before = evaluate(action, character, catalog, settings);
  const duration = queueUpgradeDuration(steps, character);
  const baseline = byId('upgradeBaseline');
  const queueTime = Number.isFinite(duration) ? formatXpDuration(duration / 3600) :
    t(steps.length ? '有步骤耗时未定' : '未添加步骤');
  baseline.replaceChildren(...[
    ['当前每小时净收益', Number.isFinite(before?.activeNetPerHour) ? formatGp(before.activeNetPerHour) : '—'],
    ['当前每小时经验', Number.isFinite(before?.activeXpPerHour) ? decimals.format(before.activeXpPerHour) : '—'],
    ['当前队列每轮耗时', queueTime]
  ].map(([label, value]) => {
    const card = create('div', t(label));
    card.append(create('strong', value));
    return card;
  }));
  baseline.hidden = false;
  const results = [];
  let lastYield = performance.now();
  for (const upgrade of shop.upgrades) {
    const bought = character.purchases?.[upgrade.id] ?? 0;
    if (!selected.has(upgrade.group) || bought >= upgrade.target || !catalog.shopModifiers?.[upgrade.id]) continue;
    const gate = shopVisibility(upgrade, character, bought > 0);
    if (gate.state !== 'visible' || !gate.unlocked) continue;
    if (performance.now() - lastYield > 25) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (version !== shopView.analysisVersion) return;
      lastYield = performance.now();
    }
    const actor = { ...character, purchases: { ...character.purchases, [upgrade.id]: bought + 1 } };
    const after = evaluate(action, actor, catalog, settings);
    const profit = after?.activeNetPerHour - before?.activeNetPerHour;
    const xp = after?.activeXpPerHour - before?.activeXpPerHour;
    const saved = duration > 0 ? duration - queueUpgradeDuration(steps, actor) : NaN;
    if (!(Math.abs(profit) >= .01 || Math.abs(xp) >= .01 || Math.abs(saved) >= 1)) continue;
    const cost = upgradeCost(upgrade);
    const payback = profit >= .01 && cost != null ? cost / profit : Infinity;
    results.push({ upgrade, cost, profit, xp, saved, payback });
  }
  shopView.upgradeRows = results;
  renderUpgradeRows(results);
}

function renderUpgradeRows(results) {
  const summary = byId('upgradeSummary');
  const sort = byId('upgradeOrder').value;
  const score = row => sort === 'payback' ? -row.payback : Number.isFinite(row[sort]) ? row[sort] : -Infinity;
  results.sort((a, b) => score(b) - score(a) || a.upgrade.id.localeCompare(b.upgrade.id));
  const change = value => Number.isFinite(value) ? (value > 0 ? '+' : '') + decimals.format(value) : '—';
  const rows = results.map(({ upgrade, cost, profit, xp, saved, payback }) => [gameName(upgrade),
    cost == null ? '—' : formatGp(cost), change(profit), change(xp), Number.isFinite(payback) ? formatXpDuration(payback) : '—',
    Number.isFinite(saved) ? (saved < 0 ? '−' : '') + formatXpDuration(Math.abs(saved) / 3600) : '—']);
  summary.textContent = rows.length ? t('仅列出有可测变化的升级，按购买一次比较，不扣除购买所用库存') : t('当前行动和队列暂无可量化的升级收益');
  byId('upgradeResults').replaceChildren(...(rows.length ? [comparisonTable(['升级', '折算成本', '每小时净收益增量', '每小时经验增量', '回本时间', '队列节省时间'], rows)] : []));
}

function shopPaybackOptions(upgrade, character) {
  const modifiers = catalog.shopModifiers[upgrade.id];
  const purchases = { ...character.purchases, [upgrade.id]: (character.purchases?.[upgrade.id] ?? 0) + 1 };
  const upgraded = { ...character, purchases };
  const settings = { hours: 1, seconds: 3600, sell: true, sellSpecial: true,
    keptDrops: new Set(character.keep ?? []), includeRisky: true };
  const cost = upgradeCost(upgrade);
  const results = [];
  let matched = 0;
  for (const action of upgradeActions(character)) {
    if (!modifiers.some(modifier => modifierAppliesToAction(modifier, action))) continue;
    matched++;
    const before = evaluate(action, character, catalog, settings);
    const after = evaluate(action, upgraded, catalog, settings);
    const profit = after?.activeNetPerHour - before?.activeNetPerHour;
    const xp = after?.activeXpPerHour - before?.activeXpPerHour;
    if (!Number.isFinite(profit)) continue;
    const payback = profit >= .01 && cost != null ? cost / profit : Infinity;
    results.push({ action, before: before.activeNetPerHour, after: after.activeNetPerHour, profit, xp, payback });
  }
  results.sort((a, b) => b.profit - a.profit || b.xp - a.xp || a.action.id.localeCompare(b.action.id));
  return { results, matched, cost };
}

function shopPaybackControl(upgrade) {
  const character = shopView.character;
  const control = create('div', undefined, 'shop-payback');
  if (shopView.paybackProfile !== character) {
    shopView.paybackProfile = character;
    shopView.paybackCache = new Map();
  }
  if (!shopView.paybackCache.has(upgrade.id)) shopView.paybackCache.set(upgrade.id, shopPaybackOptions(upgrade, character));
  const { results, matched, cost } = shopView.paybackCache.get(upgrade.id);
  if (!results.length) {
    control.append(create('span', t(matched ? '此行动缺少可比较的收益，请检查库存。' : '当前没有已解锁的相关行动。'), 'muted'));
    return control;
  }
  const choices = shopView.paybackChoices ??= new Map();
  const label = create('label', t('相关行动'));
  const select = create('select');
  const name = action => [skillName(action.skill, catalog.xpSkills), gameName(action)].join(' · ');
  select.replaceChildren(...results.map(({ action, payback }, i) => new Option(name(action) +
    (i === 0 && Number.isFinite(payback) ? ' · ' + t('最快回本') : ''), action.id)));
  if (results.some(row => row.action.id === choices.get(upgrade.id))) select.value = choices.get(upgrade.id);
  const metrics = create('div', undefined, 'shop-payback-metrics');
  metrics.setAttribute('role', 'status');
  const note = create('small', '', 'muted');
  const metric = (title, value) => {
    const card = create('span', t(title));
    card.append(create('strong', value));
    return card;
  };
  const change = value => (value > 0 ? '+' : '') + decimals.format(value);
  const update = () => {
    const { before, after, profit, xp, payback } = results[select.selectedIndex];
    const duration = Number.isFinite(payback) ? formatXpDuration(payback) :
      t(profit < .01 ? '无金币增益' : '无法折算');
    metrics.replaceChildren(metric('回本时间', duration),
      metric('每小时净收益增量', change(profit)),
      metric('折算成本', cost == null ? '—' : formatGp(cost)),
      metric('每小时经验增量', Number.isFinite(xp) ? change(xp) : '—'));
    note.textContent = t('每小时净收益') + ' ' + formatGp(before) + ' → ' + formatGp(after) + ' · ' +
      t(cost == null ? '含无法折算金币的成本，暂不估算回本时间。' : '按购买一次估算，材料按售价折算');
  };
  select.addEventListener('change', () => {
    choices.set(upgrade.id, select.value);
    update();
  });
  label.append(select);
  control.append(label, metrics, note);
  update();
  return control;
}

function renderShopPurchase({ upgrade, remaining, purchased, visibility }, expanded, showPurchased, showPending) {
  const detail = create('details');
  detail.dataset.resource = 'purchase:' + upgrade.id;
  detail.open = expanded.has(detail.dataset.resource);
  const name = gameName(upgrade);
  const summary = create('summary', undefined, 'shop-row shop-purchase-summary');
  const heading = create('span', undefined, 'shop-purchase-row');
  if (remaining && upgrade.costs.length) heading.append(shoppingCheckbox('purchase', upgrade.id, name));
  heading.append(create('strong', name), create('span', shopPurchaseLocation(upgrade), 'muted'));
  if (purchased) heading.append(create('small', t('已购买') + ' × ' + fullNumber(purchased), 'purchase-badge'));
  summary.append(heading);
  const uses = create('div', undefined, 'shop-uses');
  const requirements = [...upgrade.requirements, ...upgrade.displayRequirements.flat()]
    .map(requirement => describeShopGate(requirement, shopView.shop)).filter(Boolean);
  if (requirements.length || visibility.reason) uses.append(create('p',
    [visibility.reason && t(visibility.reason), ...new Set(requirements)].filter(Boolean).join(' · '), 'muted'));
  const table = create('table');
  const header = create('thead');
  const titles = create('tr');
  const columns = ['材料', ...(showPurchased ? ['已购用量'] : []),
    ...(showPending ? ['未购总需', '仓库 / 余额', '还缺'] : [])];
  titles.append(...columns.map(label => create('th', t(label))));
  header.append(titles);
  const body = create('tbody');
  for (const cost of upgrade.costs) {
    const currency = cost.type === 'currency';
    const bank = shopView.character.date ? ((currency ? shopView.character.currencies : shopView.character.stock)?.[cost.id] ?? 0) : null;
    const needed = cost.quantity * remaining;
    const values = [currency ? shopCurrencyName(cost.id) : questItem(cost.id),
      ...(showPurchased ? [fullNumber(purchased * cost.quantity)] : []),
      ...(showPending ? [fullNumber(needed), bank === null ? '—' : fullNumber(bank),
        bank === null ? '—' : fullNumber(Math.max(0, needed - bank))] : [])];
    const row = create('tr');
    row.append(...values.map(value => create('td', value)));
    body.append(row);
  }
  table.append(header, body);
  uses.append(table);
  if (showPending && remaining && shopView.character.characterId && catalog.shopModifiers?.[upgrade.id]?.length) {
    const addPayback = () => {
      if (detail.open && !uses.querySelector('.shop-payback')) uses.append(shopPaybackControl(upgrade));
    };
    detail.addEventListener('toggle', addPayback);
    addPayback();
  }
  detail.append(summary, uses);
  return detail;
}

function describeShopGate(requirement, shop) {
  const target = gameName(requirement) ?? t('未知名称');
  switch (requirement.type) {
    case 'Level':
      return t('{skill} {level} 级', { skill: skillName(requirement.skill, { ...shop.skillNames, ...catalog.xpSkills }), level: requirement.level });
    case 'ShopPurchase':
      return t(requirement.amount > 1 ? '先购买「{name}」 {count} 次' : '先购买「{name}」', { name: target, count: requirement.amount });
    case 'DungeonStatistic':
      return t('通关「{name}」{count} 次', { name: target, count: requirement.amount });
    case 'SlayerMasterStatistic':
      return t('完成「{name}」的任务 {count} 次', { name: target, count: requirement.amount });
    case 'QuestComplete':
      return t('完成任务「{name}」', { name: target });
    case 'MasteryGuildRank':
      return t('需要精通等级：{name}', { name: target });
    default:
      return null;
  }
}

function renderShopResource(resource, expanded, showPurchased, showPending) {
  const { shop, categoryNames, items } = shopView;
  const detail = create('details');
  detail.dataset.resource = resource.type + ':' + resource.id;
  detail.open = expanded.has(detail.dataset.resource);
  const summary = create('summary', undefined, 'shop-row');
  const columns = create('div', undefined, 'shop-row shop-row-content');
  const value = number => number === null ? '—' : fullNumber(number);
  const nameLabel = resource.type === 'currency' ? shopCurrencyName(resource.id) :
    gameName(items[resource.id]) ?? t('未知物品');
  const resourceName = create('span', undefined, 'resource-name shop-purchase-row');
  if (showPending && resource.total > 0) resourceName.append(shoppingCheckbox('resource', detail.dataset.resource, nameLabel));
  const caption = create('span');
  caption.append(resource.type === 'item' ? lookupItemLink(resource.id, nameLabel) : nameLabel,
    ' · ' + t('{count} 项', { count: resource.uses.length }));
  resourceName.append(caption);
  columns.append(
    resourceName,
    create('span', value(resource.spent), 'number spent-col'),
    create('span', value(resource.total), 'number pending-col'),
    create('span', value(resource.available), 'number'),
    create('span', showPending ? value(resource.shortage) : '—', resource.shortage > 0 ? 'number gold pending-col' : 'number pending-col')
  );
  summary.append(columns);

  const uses = create('div', undefined, 'shop-uses');
  if (resource.type === 'item' && showPending && resource.shortage > 0) {
    const sources = create('details', undefined, 'shop-source-comparison');
    sources.dataset.resource = 'sources:' + detail.dataset.resource;
    sources.open = expanded.has(sources.dataset.resource);
    sources.append(create('summary', t('比较获取途径')));
    const showSources = () => {
      if (sources.open && sources.childElementCount === 1) {
        sources.append(questSourceList(questSourcesFor(resource.id), resource.id, resource.shortage));
      }
    };
    sources.addEventListener('toggle', showSources);
    showSources();
    uses.append(sources);
  }
  const table = create('table');
  const header = create('thead');
  const headings = create('tr');
  headings.append(create('th', t('升级')), create('th', t('商店位置')));
  if (showPurchased) headings.append(create('th', t('已购用量'), 'number'));
  if (showPending) headings.append(create('th', t('未购需求'), 'number'));
  header.append(headings);
  const body = create('tbody');
  body.append(...resource.uses.map(({ upgrade, remaining, total, purchased, spent, visibility }) => {
    const row = create('tr');
    const name = create('td', gameName(upgrade));
    const requirements = [...new Set([...upgrade.requirements, ...upgrade.displayRequirements.flat()]
      .map(requirement => describeShopGate(requirement, shop)).filter(Boolean))];
    if (remaining > 1) requirements.push(t('剩余 {count} 次', { count: remaining }));
    const status = {
      hidden: t('当前隐藏') + ' · ' + t(visibility.reason ?? ''),
      visible: t(visibility.unlocked === false ? '当前显示 · 尚未解锁' : '当前显示'),
      unknown: t('显示状态待核对'),
      reference: t(upgrade.referenceReason ?? '')
    }[visibility.state];
    if (purchased) name.append(create('small', t('已购买') + (purchased > 1 ? ' × ' + purchased : ''), 'purchase-badge'));
    if (remaining || visibility.state === 'reference') {
      name.append(create('small', status, visibility.state === 'hidden' ? 'gold' : undefined));
    }
    if (requirements.length) name.append(create('small', requirements.join(' · ')));
    if (showPending && remaining && shopView.character.characterId && catalog.shopModifiers?.[upgrade.id]?.length) {
      const payback = create('details', undefined, 'shop-payback-panel');
      payback.dataset.resource = 'payback:' + detail.dataset.resource + ':' + upgrade.id;
      payback.open = expanded.has(payback.dataset.resource);
      payback.append(create('summary', t('升级回本估算')));
      const populate = () => {
        if (detail.open && payback.open && payback.childElementCount === 1) payback.append(shopPaybackControl(upgrade));
      };
      payback.addEventListener('toggle', populate);
      detail.addEventListener('toggle', populate);
      populate();
      name.append(payback);
    }
    const category = categoryNames.get(upgrade.group);
    const section = localizedName(upgrade.sectionNames, upgrade.section);
    const location = category === section ? category : category + ' › ' + section;
    row.append(name, create('td', location));
    if (showPurchased) row.append(create('td', purchased ? fullNumber(spent) : '—', 'number'));
    if (showPending) row.append(create('td', remaining ? fullNumber(total) : '—', 'number'));
    return row;
  }));
  table.append(header, body);
  uses.append(table);
  detail.append(summary, uses);
  return detail;
}

if (typeof module !== 'undefined') module.exports = { calculateShoppingList };
