'use strict';

// Mastery Tasks: plans open Mastery Guild tasks in the skills the Action Queue can drive, and adds them to the queue.
// Each task maps to a final action plus a stop condition the game bridge supports (recipes made, items gained,
// level reached, or a time limit), with any missing materials planned through Production Chains.

const masteryView = { cache: new Map(), selected: new Set() };
// Estimated stop conditions (counts converted to items or minutes) get a small safety margin.
const MASTERY_MARGIN = 1.03;
// Materials are supplied for a few more attempts than the expected count, so bad luck with success, doubling or
// preservation rolls doesn't run the final step dry before its goal. Unused extras stay in the bank.
const MASTERY_SUPPLY_MARGIN = 1.05;
const MASTERY_SUPPLY_EXTRA = 2;
const MASTERY_CANDIDATE_LIMIT = 16;

const masteryKinds = {
  ThievingPickpocketTargetType: 'timed', AgilityCourseStatistic: 'timed',
  AgilityTechniqueLevel: 'timed', AstrologyEventStatistic: 'timed',
  WoodcuttingCutTree: 'gather', MiningMineRock: 'gather', FishingFishRecipe: 'gather',
  FiremakingBurnRecipe: 'make', CookRecipe: 'make', ArtisanCreateRecipe: 'make',
  ArtisanCreateRecipeGoalCategory: 'make', ArtisanCompleteStep: 'steps',
  HerbloreBrewPotionCategory: 'make', HerbloreBrewPotionGroup: 'make',
  ItemStatistic: 'item', ActionGainItem: 'item', Level: 'level', ActionGainItemValue: 'value'
};

const masteryManualReasons = {
  WoodcuttingDamageTree: '按概率触发，无法设定停止条件', WoodcuttingInstantCut: '按概率触发，无法设定停止条件',
  WoodcuttingDealDoubleDamage: '按概率触发，无法设定停止条件', MiningEarlyBreak: '按概率触发，无法设定停止条件',
  ArtisanPreserveItem: '按概率触发，无法设定停止条件', ArtisanSkipStep: '按概率触发，无法设定停止条件',
  PreserveCookingItem: '按概率触发，无法设定停止条件', PreserveHerbloreItem: '按概率触发，无法设定停止条件',
  PetUnlocked: '需要获得宠物',
  EquipmentItemEquipped: '需要装备物品', ToolbeltItemEquipped: '需要装备工具'
};

function masterySkills() {
  const skills = actionQueue.status.skills ?? catalog?.queueSkills ?? [];
  return Object.keys(catalog?.xpSkills ?? catalog?.mastery ?? {}).filter(skill => catalog.mastery[skill] && skills.includes(skill));
}

function masteryLabel(id, skill) {
  if (!id) return '';
  const trimmed = skill && id.startsWith(skill) && id.length > skill.length ? id.slice(skill.length) : id;
  return trimmed.replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
}

function masteryRecipeAction(skill, recipe) {
  return catalog.xpActions.find(action => action.skill === skill && action.recipe === recipe);
}

function masteryActionName(action) {
  if (!action) return t('未知行动');
  const name = gameName(action);
  const area = localizedName(action.areaNames, action.area);
  return action.skill === 'Fishing' && area && area !== name ? area + ' · ' + name : name;
}

function masterySubject(task) {
  const data = task.condition?.Data ?? {};
  return (data.Course ?? data.Technique ?? data.Event ?? data.Constellation ?? '').split(':').pop();
}

function masteryMaximum(task) {
  const data = task.condition?.Data;
  return task.goal ? task.max : data?.NumTechniques ?? data?.Count ?? data?.Level ?? task.target?.value;
}

function masteryGoalKey(task) {
  const subject = masterySubject(task);
  if (subject && masteryKinds[task.kind] === 'timed') return JSON.stringify([task.kind, subject]);
  return JSON.stringify([task.kind, task.target, subject]);
}

function masteryRemaining(task, state, character, skill) {
  const target = task.target ?? {};
  const progress = state?.progress ?? 0;
  if (task.kind === 'Level') {
    const goal = xpGoalProgress(character.levels?.[skill], character.skillXp?.[skill], target.level);
    return { remaining: goal?.remaining ?? 0, current: character.levels?.[skill] ?? 0, max: target.level, xp: true };
  }
  const max = masteryMaximum(task);
  return { remaining: Math.max(0, Math.ceil((max ?? 0) - progress)), current: progress, max };
}

function masteryDescription(task, skill) {
  const target = task.target ?? {};
  const max = masteryMaximum(task);
  const count = fullNumber(max ?? 0);
  const recipe = target.recipe && masteryActionName(masteryRecipeAction(skill, target.recipe));
  const group = masteryLabel(target.goalCategory ?? target.subcategory ?? target.category, skill);
  const item = target.item && queueItemName(target.item);
  const id = masterySubject(task);
  const subject = () => gameName(catalog.statisticSubjects?.[id]) || masteryLabel(id);
  switch (task.kind) {
    case 'ThievingPickpocketTargetType': {
      const area = masteryCandidates(task, skill)[0];
      const type = t({ NPC: '人物', Stall: '摊位', Chest: '宝箱', Heist: '盗窃行动' }[target.targetType]);
      return t('{area} · {type} · 成功 {count} 次', { area: localizedName(area?.areaNames, area?.area || target.location), type, count });
    }
    case 'AgilityCourseStatistic': return t('完成 {name} {count} 次', { name: masteryActionName(masteryRecipeAction(skill, id)), count });
    case 'AgilityTechniqueLevel': return t('{name}达到 {level} 级', { name: subject(), level: count });
    case 'AgilityNumTechniquesLevel': return t('{count} 项技巧达到 {level} 级', { count, level: target.level });
    case 'AstrologyEventStatistic': return t('观测 {name} {count} 次', { name: subject(), count });
    case 'AstrologyMajorNodeUnlockCount':
    case 'AstrologyMinorNodeUnlockCount':
    case 'ValueStatistic': {
      const major = (target.statistic || task.kind).includes('Major');
      const name = id ? masteryActionName(masteryRecipeAction(skill, id)) : t('所有星座');
      return t(major ? '{name} · 解锁 {count} 个主要节点' : '{name} · 解锁 {count} 个次要节点', { name, count });
    }
    case 'PetUnlocked': return t('获得宠物 {name}', { name: gameName(catalog.statisticSubjects?.[target.pet]) || target.pet });
    case 'ToolbeltItemEquipped': return t('装备工具 {item}', { item });
    case 'WoodcuttingCutTree': return t('砍伐 {name} {count} 次', { name: recipe, count });
    case 'MiningMineRock': return t('开采 {name} {count} 次', { name: recipe, count });
    case 'FishingFishRecipe': return t('在 {name} 钓鱼 {count} 次', { name: recipe, count });
    case 'FiremakingBurnRecipe': return t('燃烧 {name} {count} 次', { name: recipe, count });
    case 'CookRecipe':
      if (target.outputQuantity) return t('烹饪 {count} 个 {name}', { name: recipe || group, count });
      return recipe ? t('烹饪 {name} {count} 次', { name: recipe, count }) : t('烹饪 {group} {count} 次', { group, count });
    case 'ArtisanCreateRecipe':
    case 'ArtisanCreateRecipeGoalCategory':
      return t(target.outputQuantity ? '制作 {count} 件{group}' : '制作{group} {count} 次', { group: group || skillName(skill, catalog.xpSkills), count });
    case 'HerbloreBrewPotionCategory':
    case 'HerbloreBrewPotionGroup':
      return t('酿造 {count} 瓶{group}（{potency}）', { count, potency: masteryLabel(target.potency),
        group: masteryLabel(target.potionGroup ?? target.category) });
    case 'ArtisanCompleteStep': return t('在{group}中完成 {count} 个制作步骤', { group: group || skillName(skill, catalog.xpSkills), count });
    case 'ItemStatistic':
    case 'ActionGainItem': return t('获得 {count} 个 {item}', { item, count });
    case 'Level': return t('达到 {level} 级', { level: fullNumber(target.level) });
    case 'ActionGainItemValue': return t('获得价值 {count} GP 的物品', { count });
    case 'HuntingTrapAnimal': return t('捕获 {animal} {count} 次', { animal: masteryLabel(target.animal), count });
    case 'HuntingTrapAnimalLocation': return t('在 {location} 捕获 {count} 次', { location: masteryLabel(target.location), count });
    default: return [masteryLabel(task.kind), target.item && item, max && count].filter(Boolean).join(' · ');
  }
}

// Actions that progress a task.
function masteryCandidates(task, skill) {
  const target = task.target ?? {};
  const actions = catalog.xpActions.filter(action => action.skill === skill && action.recipe);
  const id = masterySubject(task);
  switch (task.kind) {
    case 'ThievingPickpocketTargetType':
      return actions.filter(a => a.category === target.location && a.recipeType === target.targetType);
    case 'AgilityCourseStatistic': return actions.filter(a => a.course === id);
    case 'AgilityTechniqueLevel': return actions.filter(a => a.techniqueXp > 0 && a.obstacleData?.some(o => o.technique === id));
    case 'AstrologyEventStatistic': return actions.filter(a => [...a.events ?? [], ...a.observations ?? []].some(e => e.id === id));
    case 'WoodcuttingCutTree': case 'MiningMineRock': case 'FishingFishRecipe': case 'FiremakingBurnRecipe':
      return actions.filter(action => action.recipe === target.recipe);
    case 'CookRecipe':
      return actions.filter(action => target.recipe ? action.recipe === target.recipe : action.subcategory === target.subcategory);
    case 'ArtisanCreateRecipe': case 'ArtisanCompleteStep':
      return actions.filter(action => (!target.recipe || action.recipe === target.recipe) &&
        (!target.category || action.category === target.category) &&
        (!target.subcategory || action.subcategory === target.subcategory));
    case 'ArtisanCreateRecipeGoalCategory':
      return actions.filter(action => action.goalCategories?.includes(target.goalCategory));
    // Brewing tasks count potions of one potency, from a potion group or a whole category.
    case 'HerbloreBrewPotionCategory': case 'HerbloreBrewPotionGroup':
      return target.potency && (target.potionGroup || target.category) ? actions.filter(action => action.potency === target.potency &&
        (target.potionGroup ? action.potionGroup === target.potionGroup : action.category === target.category)) : [];
    case 'ItemStatistic': case 'ActionGainItem':
      return actions.filter(action => action.outputItems?.includes(target.item));
    case 'Level': case 'ActionGainItemValue':
      return actions;
    default:
      return [];
  }
}

function masteryActor(character, useMasteryStock = true) {
  const xpBonuses = typeof xpView !== 'undefined' && xpView?.character ? experienceBonuses() : character.xpBonuses;
  return { ...character, useMasteryStock, keep: [], xpBonuses, stock: { ...character.stock }, currencies: { ...character.currencies } };
}

function masterySplitMinutes(key, seconds, margin = MASTERY_MARGIN) {
  const minutes = Math.max(1, Math.ceil(seconds * margin / 60));
  if (!Number.isFinite(minutes) || minutes > maxQueueSteps * maxQueueMinutes) return null;
  return Array.from({ length: Math.ceil(minutes / maxQueueMinutes) }, (_, part) =>
    ({ key, minutes: Math.min(maxQueueMinutes, minutes - part * maxQueueMinutes) }));
}

// The final queue step(s) for a task on one action, or null when the task can't be expressed. Estimated stops carry
// a safety margin; pass margin 1 when only the exact materials are available, so the stop matches what they make.
function masteryFinalSteps(task, skill, action, model, remaining, margin = MASTERY_MARGIN, character) {
  const key = action.id;
  const target = actionQueue.targets.get(key);
  const items = queueGoalItems('item', target);
  const kind = masteryKinds[task.kind];
  if (kind === 'timed') {
    const id = masterySubject(task);
    let cycles = remaining;
    if (task.kind === 'ThievingPickpocketTargetType') cycles /= model.thieving?.completion;
    if (task.kind === 'AgilityTechniqueLevel') {
      const goal = secondaryThreshold(task.target.level, 600, 3.25, 3.25, 6);
      cycles = (goal - character.xpSkillState?.Agility?.[id]) / (model.agility?.techniqueHits[id] * action.techniqueXp);
    }
    if (task.kind === 'AstrologyEventStatistic') {
      const stat = actionModifiers(action, character, catalog);
      const events = [...action.events ?? [], ...action.observations ?? []];
      const chance = events.filter(e => e.id === id && meetsRequirements(e.requirements, character))
        .reduce((sum, e) => sum + (e.item ? probability(e.chance * (1 + stat('PercentEventChance', undefined, id)) +
          stat('FlatEventChance', undefined, id)) : e.chance), 0);
      cycles /= chance;
    }
    if (!Number.isFinite(cycles) || cycles <= 0) return null;
    const steps = masterySplitMinutes(key, model.durationForCycles(Math.ceil(cycles)), margin);
    if (!steps) return null;
    const seconds = steps.reduce((sum, step) => sum + step.minutes * 60, 0);
    return { attempts: Math.ceil(seconds / model.seconds), steps, seconds };
  }
  const drop = id => model.drops.filter(row => row.id === id).reduce((sum, row) => sum + row.quantity, 0);
  const success = model.successfulCycles?.(1) > 0 ? model.successfulCycles(1) : 1;
  const mainDrop = () => model.drops.filter(row => items.includes(row.id) && row.quantity > 0 &&
    !['special', 'junk', 'hit', 'event'].includes(row.source)).sort((a, b) => b.quantity - a.quantity)[0];
  // Estimated count: stop on the main product's expected total, or else after the expected time.
  const estimated = attempts => {
    const main = mainDrop();
    if (main) return [{ key, minutes: 0, goal: { type: 'item', item: main.id, value: Math.ceil(attempts * main.quantity * margin) } }];
    return masterySplitMinutes(key, model.durationForCycles(attempts), margin);
  };
  if (kind === 'gather') {
    const rate = queueRecipeProgressPerCycle(target, model);
    if (!recipeGoalAvailable(target) || !(rate > 0)) return null;
    const cycles = remaining / rate;
    return { attempts: Math.ceil(cycles - cycles * Number.EPSILON),
      steps: [{ key, minutes: 0, goal: { type: 'recipes', value: remaining } }] };
  }
  if (kind === 'make' || kind === 'steps') {
    const outputItem = action.rewards?.[0]?.[0];
    if (kind === 'make' && (task.target?.outputQuantity || task.kind.startsWith('HerbloreBrewPotion'))) {
      const perAttempt = drop(outputItem);
      if (!(perAttempt > 0)) return null;
      const attempts = Math.ceil(remaining / perAttempt);
      return { attempts, steps: items.includes(outputItem) ?
        [{ key, minutes: 0, goal: { type: 'item', item: outputItem, value: remaining } }] : estimated(attempts) };
    }
    // Use the step count after modifiers such as FlatSteps.
    const steps = model.craftingSteps?.steps ?? action.steps ?? 1;
    const recipes = kind === 'steps' ? Math.ceil(remaining / Math.max(1, steps)) : remaining;
    const attempts = Math.ceil(recipes / success);
    return { attempts, steps: recipeGoalAvailable(target) ?
      [{ key, minutes: 0, goal: { type: 'recipes', value: recipes } }] : estimated(attempts) };
  }
  if (kind === 'item') {
    const perAttempt = drop(task.target.item);
    if (!(perAttempt > 0)) return null;
    const attempts = Math.ceil(remaining / perAttempt);
    return { attempts, steps: items.includes(task.target.item) ?
      [{ key, minutes: 0, goal: { type: 'item', item: task.target.item, value: remaining } }] :
      masterySplitMinutes(key, model.durationForCycles(attempts), margin) };
  }
  if (kind === 'level') {
    const plan = model.planXp?.(remaining);
    if (!Number.isSafeInteger(plan?.attempts) || !(plan.attempts > 0)) return null;
    return { attempts: plan.attempts, steps: [{ key, minutes: 0, goal: { type: 'level', value: task.target.level } }] };
  }
  if (kind === 'value') {
    const value = model.drops.reduce((sum, row) => sum + row.quantity * (catalog.items[row.id]?.price ?? 0), 0);
    if (!(value > 0)) return null;
    const attempts = Math.ceil(remaining / value);
    return { attempts, steps: skill === 'Thieving' ?
      masterySplitMinutes(key, model.durationForCycles(attempts), margin) : estimated(attempts) };
  }
  return null;
}

// Random item objectives can share one drop table across many actions.
// Compare the value of the other drops. The requested item stays in the bank.
function masteryProfitOrder(options, task, character) {
  if (masteryKinds[task.kind] !== 'item' || options.length < 2) return false;
  const item = task.target.item;
  const randomOnly = options.every(({ model }) => {
    const drops = model.drops.filter(row => row.id === item && row.quantity > 0);
    return drops.length && drops.every(row => row.random) &&
      (drops.every(row => ['hit', 'special', 'event', 'collectable', 'junk'].includes(row.source)) ||
        drops.reduce((sum, row) => sum + row.quantity, 0) < 1);
  });
  if (!randomOnly) return false;
  const settings = { hours: 1, seconds: 3600, sell: true, sellSpecial: true,
    keptDrops: new Set([item]), includeRisky: true, ignoreStock: true };
  for (const option of options) {
    const profit = evaluate(option.action, character, catalog, settings)?.netPerHour;
    if (Number.isFinite(profit)) option.profitPerHour = profit;
  }
  return options.some(option => option.profitPerHour != null);
}

function compareMasteryOptions(a, b) {
  return (b.profitPerHour ?? -Infinity) - (a.profitPerHour ?? -Infinity) || a.seconds - b.seconds;
}

function masteryGuidance(task, skill, character) {
  if (task.kind === 'AgilityNumTechniquesLevel') {
    const names = catalog.xpSkillData.agilityTechniques.filter(row =>
      agilityTechniqueLevel(character.xpSkillState?.Agility?.[row.id] ?? 0, row.cap) < task.target.level)
      .map(row => gameName(catalog.statisticSubjects[row.id]) || row.id);
    return t('仍需训练：{names}', { names: names.join(' · ') });
  }
  if (skill !== 'Astrology') return;
  if (task.kind === 'ValueStatistic') return t('在游戏中解锁节点，各星座累计计算');
  if (!['AstrologyMajorNodeUnlockCount', 'AstrologyMinorNodeUnlockCount'].includes(task.kind)) return;
  const action = masteryRecipeAction(skill, masterySubject(task));
  if (!action) return;
  const access = queueAccess(actionQueue.targets.get(action.id), character);
  if (access.state !== 'unlocked') return access.description;
  const minor = action.minorNodes.filter(id => character.astrologyNodes?.includes(id)).length;
  const knowledge = character.astrologyKnowledge?.[action.recipe];
  const needed = task.kind === 'AstrologyMajorNodeUnlockCount' ? masteryMaximum(task) * action.nodesPerMajor : masteryMaximum(task);
  const next = action.nodeCosts?.[minor];
  return [t('次要节点 {current} / {goal}', { current: minor, goal: needed }),
    minor < needed && next && Number.isFinite(knowledge) &&
      t('知识 {current} · 下一节点 {next}', { current: fullNumber(Math.floor(knowledge)), next: fullNumber(next) }),
    t('请在游戏中解锁节点')].filter(Boolean).join(' · ');
}

// Plan one task from the given character state. Returns the best plan, or the reason it can't be automated.
function planMasteryTask(task, skill, state, character, models = new Map()) {
  const amount = masteryRemaining(task, state, character, skill);
  // Tasks with no countable amount (a pet, an equipped item, an unlock) are only done when the save says so.
  const measurable = task.kind === 'Level' || amount.max > 0;
  if (state?.complete || (measurable && !(amount.remaining > 0))) return { status: 'complete', amount };
  if (!masteryKinds[task.kind]) {
    const guidance = masteryGuidance(task, skill, character);
    if (guidance) return { status: 'manual', amount, guided: true, reason: guidance };
    return { status: 'manual', amount, reason: t(masteryManualReasons[task.kind] ?? '队列无法执行这类任务') };
  }
  const skills = actionQueue.status.skills ?? catalog.queueSkills;
  const modelFor = action => {
    if (!models.has(action.id)) models.set(action.id, productionCycle(action, character, catalog, { includeRisky: true }) ?? null);
    return models.get(action.id);
  };
  let locked;
  let exceedsLimit = false;
  const options = [];
  for (const action of masteryCandidates(task, skill)) {
    const target = actionQueue.targets.get(action.id);
    if (!target || !skills?.includes(target.skill)) continue;
    const access = queueAccess(target, character);
    if (access.state !== 'unlocked') {
      locked ??= access.description;
      continue;
    }
    const model = modelFor(action);
    if (!model || !(model.seconds > 0)) continue;
    const final = masteryFinalSteps(task, skill, action, model, amount.remaining, MASTERY_MARGIN, character);
    if (!final?.steps?.length) {
      if (final?.attempts > 0 && model.durationForCycles(final.attempts) * MASTERY_MARGIN > maxQueueSteps * maxQueueMinutes * 60) exceedsLimit = true;
      continue;
    }
    options.push({ action, model, ...final, seconds: final.seconds ?? model.durationForCycles(final.attempts) });
  }
  if (!options.length) {
    if (exceedsLimit) return { status: 'manual', amount, guided: true, reason: t('预计超过队列步数上限，请先分段训练或提高效率') };
    return { status: locked ? 'locked' : 'manual', amount, reason: locked ?? t('没有可执行此任务的行动') };
  }
  const byProfit = masteryProfitOrder(options, task, character);
  options.sort(compareMasteryOptions);
  let best;
  let shortage;
  let tried = 0;
  for (const option of options) {
    if (!byProfit && tried >= MASTERY_CANDIDATE_LIMIT) break;
    // The final action time is a lower bound on the plan including preparation.
    if (best && compareMasteryOptions(option, best) >= 0) break;
    const { model, attempts } = option;
    const costsFor = count => model.inputs.map(input => ({ ...input, required: Math.ceil(model.inputRequired(input.qty, count) - 1e-9) }));
    const costs = costsFor(attempts);
    // Skip quickly when an input is short in the bank and nothing can make it.
    const useStock = character.useMasteryStock !== false;
    const unobtainable = costs.filter(cost => !cost.currency && (!useStock || (character.stock?.[cost.id] ?? 0) < cost.required) &&
      !productionView.index.producers.get(cost.id)?.length);
    if (unobtainable.length) {
      // Show how many the task needs and how many are banked, since the bank often holds plenty but not enough.
      const count = value => Math.ceil(value).toLocaleString(uiLocale());
      if (!shortage || option.seconds < shortage.seconds) shortage = { ...option, missing: unobtainable.map(cost =>
        t('{item}（需要 {need}，库存 {have}）', { item: queueItemName(cost.id), need: count(cost.required),
          have: count(character.stock?.[cost.id] ?? 0) })) };
      continue;
    }
    tried++;
    const money = costs.filter(cost => cost.currency && (character.currencies?.[cost.id] ?? 0) < cost.required);
    const supply = list => {
      const shopping = new Map(list.filter(cost => !cost.currency).map(cost => [cost.id, cost.required]));
      const materials = shopping.size ? planProduction(catalog, character, productionView.index, null, 0, useStock, productionCycle,
        { shopping, allowPurchases: false }) : { steps: [], missing: [], bankUsed: new Map() };
      return { shopping, materials };
    };
    // Plan the materials with a safety margin; fall back to the exact amount when the margin can't be supplied.
    let { shopping, materials } = supply(costsFor(Math.ceil(attempts * MASTERY_SUPPLY_MARGIN) + MASTERY_SUPPLY_EXTRA));
    let finalSteps = option.steps;
    if (materials.missing.length) {
      // Without the margin, stop at the task's own expected output rather than the margin-inflated estimate, and
      // supply what reaching that stop takes: rounding it up to a whole item can need a little more than the task.
      finalSteps = masteryFinalSteps(task, skill, option.action, model, amount.remaining, 1, character)?.steps ?? option.steps;
      const stop = finalSteps.at(-1)?.goal;
      const perAttempt = stop?.type === 'item' ?
        model.drops.filter(row => row.id === stop.item).reduce((sum, row) => sum + row.quantity, 0) : 0;
      const needed = perAttempt > 0 ? Math.max(attempts, Math.ceil(stop.value / perAttempt - 1e-9)) : attempts;
      ({ shopping, materials } = supply(costsFor(needed)));
    }
    const missing = [...materials.missing.map(queueItemName), ...money.map(cost => shopCurrencyName(cost.id))];
    const seconds = option.seconds + materials.steps.reduce((sum, step) => sum + (step.seconds ?? 0), 0);
    if (missing.length) {
      if (!shortage || seconds < shortage.seconds) shortage = { ...option, seconds, missing };
      continue;
    }
    const prep = materials.steps.length ? productionQueueSteps(materials) : [];
    const steps = [...prep, ...finalSteps].map((step, index) => task.id ? {
      ...step, masteryTask: task.id, masterySkill: skill, ...(index < prep.length && { masteryPrep: true })
    } : step);
    if (!steps.length || !steps.every(step => validQueueStep(step) && skills?.includes(actionQueue.targets.get(step.key)?.skill))) continue;
    const candidate = { ...option, seconds, steps, materials, shopping };
    if (!best || compareMasteryOptions(candidate, best) < 0) best = candidate;
  }
  if (best) {
    const reason = [best.model.risky && t('有受伤风险，请检查生命值和食物'),
      best.steps.at(-1).minutes > 0 && t('按时长估算，结束后请核对进度')].filter(Boolean).join(' · ');
    return { status: 'ready', amount, ...best, reason };
  }
  if (shortage) return { status: 'materials', amount, ...shortage, reason: t('缺少材料：{items}', { items: shortage.missing.join(' · ') }) };
  return { status: 'manual', amount, reason: t('没有可执行此任务的行动') };
}

// Remove what a ready plan takes from the bank, so the next task in a batch plans from what's left.
function spendMasteryPlan(character, plan) {
  if (character.useMasteryStock === false) return;
  const take = (id, quantity) => { character.stock[id] = Math.max(0, (character.stock[id] ?? 0) - quantity); };
  for (const [id, quantity] of plan.materials?.bankUsed ?? []) take(id, quantity);
  for (const [id, quantity] of plan.shopping ?? []) take(id, quantity);
}

function masteryRows(skill) {
  const key = skill + '|' + uiLanguage;
  const cached = masteryView.cache.get(key);
  // Bank, level and bonus edits change the profile in place, so compare those too.
  const useStock = byId('masteryUseStock').checked;
  const inputs = JSON.stringify([useStock, profile.stock, profile.currencies, profile.levels, profile.bonuses, profile.keep]);
  if (cached?.profile === profile && cached.inputs === inputs) return cached.rows;
  const character = masteryActor(profile, useStock);
  const models = new Map();
  const progress = profile.masteryTasks?.[skill] ?? {};
  const rows = (catalog.mastery[skill]?.tasks ?? []).map(task => {
    const plan = planMasteryTask(task, skill, progress[task.id], character, models);
    return { task, plan, text: masteryDescription(task, skill) };
  });
  masteryView.cache.set(key, { profile, inputs, rows });
  return rows;
}

function initMastery() {
  const saved = preferences.fields?.masterySkill;
  if (typeof saved === 'string') byId('masterySkill').dataset.saved = saved;
  renderMasteryDifficulties();
  for (const id of ['masterySkill', 'masteryDifficulty', 'masterySort', 'masteryShowManual', 'masteryUseStock']) byId(id).addEventListener('input', () => {
    if (id === 'masterySkill') masteryView.selected.clear();
    byId('masteryQueueNote').hidden = true;
    renderMastery();
    queuePreferences();
  });
  byId('masterySelectReady').addEventListener('click', () => {
    for (const row of masteryVisibleRows()) if (row.plan.status === 'ready') masteryView.selected.add(row.task.id);
    renderMastery();
  });
  byId('masteryClearSelection').addEventListener('click', () => {
    masteryView.selected.clear();
    renderMastery();
  });
  byId('masteryAddSelected').addEventListener('click', () => addSelectedMasteryTasks(false));
  byId('masteryReplaceSelected').addEventListener('click', () => addSelectedMasteryTasks(true));
  byId('masterySelectRank').addEventListener('click', selectMasteryForRank);
}

function renderMasteryRanks(skill, ready) {
  const info = masteryRankInfo(skill);
  const select = byId('masteryRankTarget');
  const current = select.value;
  const name = rank => rank ? gameName(rank) ?? masteryLabel(rank.id) : '—';
  const options = info.ranks.filter(rank => rank.points > info.earned).map(rank => new Option(
    t('{rank}（需 {points} 点，还差 {need} 点）', { rank: name(rank), points: fullNumber(rank.points), need: fullNumber(rank.points - info.earned) }),
    rank.id));
  select.replaceChildren(...options);
  if (options.some(option => option.value === current)) select.value = current;
  byId('masteryRankControls').hidden = !options.length || !ready;
  return info.next ? t('当前等级：{rank} · 下一等级 {next} 需 {points} 点', {
    rank: name(info.current), next: name(info.next), points: fullNumber(info.next.points) }) :
    t('当前等级：{rank}（已满级）', { rank: name(info.current) });
}

function masteryVisibleRows() {
  const skill = byId('masterySkill').value;
  if (!skill || !profile?.characterId) return [];
  const difficulty = byId('masteryDifficulty').value;
  const showManual = byId('masteryShowManual').checked;
  const sort = byId('masterySort').value;
  const rows = masteryRows(skill).filter(row => row.plan.status !== 'complete' &&
    (!difficulty || row.task.tier === difficulty) &&
    (showManual || ['ready', 'materials'].includes(row.plan.status)));
  const order = { ready: 0, materials: 1, locked: 2, manual: 3 };
  const hours = row => row.plan.seconds > 0 ? row.plan.seconds / 3600 : Infinity;
  const done = row => row.plan.amount.max > 0 ? row.plan.amount.current / row.plan.amount.max : 0;
  const score = {
    rate: row => -(row.task.points / hours(row)),
    time: row => hours(row),
    progress: row => -done(row)
  }[sort] ?? (row => hours(row));
  return rows.sort((a, b) => order[a.plan.status] - order[b.plan.status] || score(a) - score(b) || a.task.points - b.task.points);
}

// Plan a batch of tasks in order from one shrinking bank, so later tasks don't count on materials earlier ones use.
function planMasteryBatch(skill, chosen) {
  const character = masteryActor(profile, byId('masteryUseStock').checked);
  const progress = profile.masteryTasks?.[skill] ?? {};
  const models = new Map();
  const steps = [];
  const skipped = [];
  const covered = [];
  let seconds = 0;
  let preparation = 0;
  // Tasks with the same goal (e.g. cook 250 and cook 2,000 Shrimp) count the same work, so an earlier task's
  // amount already counts toward a later one.
  const queued = new Map();
  for (const row of chosen) {
    const { task } = row;
    if (task.kind === 'AgilityTechniqueLevel') {
      const xp = character.xpSkillState?.Agility?.[masterySubject(task)] ?? 0;
      if (agilityTechniqueLevel(xp) >= task.target.level) {
        covered.push(row);
        continue;
      }
    }
    const shared = masteryGoalKey(task);
    let state = progress[task.id];
    if (!['Level', 'AgilityTechniqueLevel'].includes(task.kind) && queued.has(shared)) state = { ...state, progress: (state?.progress ?? 0) + queued.get(shared) };
    const plan = planMasteryTask(task, skill, state, character, models);
    if (plan.status === 'complete') {
      covered.push(row);
      continue;
    }
    if (plan.status !== 'ready') {
      skipped.push(row);
      continue;
    }
    steps.push(...plan.steps);
    seconds += plan.seconds;
    preparation += plan.materials?.steps.reduce((sum, step) => sum + (step.seconds ?? 0), 0) ?? 0;
    covered.push({ ...row, plan });
    spendMasteryPlan(character, plan);
    if (task.kind === 'AgilityTechniqueLevel') {
      const xp = secondaryThreshold(task.target.level, 600, 3.25, 3.25, 6);
      character.xpSkillState = { ...character.xpSkillState, Agility: {
        ...character.xpSkillState.Agility, [masterySubject(task)]: xp
      } };
    }
    queued.set(shared, (queued.get(shared) ?? 0) + plan.amount.remaining);
  }
  return { steps, skipped, covered, seconds, preparation, points: covered.reduce((sum, row) => sum + row.task.points, 0) };
}

// Mastery Guild rank thresholds: a rank needs ceil(total task points × its percent), as in the game.
function masteryRankInfo(skill) {
  const data = catalog.mastery[skill];
  const total = data.tasks.reduce((sum, task) => sum + task.points, 0);
  // Points come from the tasks the game itself marks complete.
  const progress = profile.masteryTasks?.[skill] ?? {};
  const earned = data.tasks.filter(task => progress[task.id]?.complete).reduce((sum, task) => sum + task.points, 0);
  const ranks = [...(data.ranks ?? [])].sort((a, b) => a.percent - b.percent)
    .map(rank => ({ ...rank, points: Math.ceil(total * rank.percent) }));
  const current = ranks.filter(rank => earned >= rank.points).at(-1);
  return { total, earned, ranks, current, next: ranks.find(rank => earned < rank.points) };
}

// Pick the ready tasks that reach the point target in the least total time. Tasks with the same goal are nested
// (finishing "cook 2,000" also finishes "cook 250"), so each goal is a ladder that is climbed from the bottom.
function chooseMasteryForRank(skill, need) {
  const order = masteryVisibleRows();
  const ready = order.filter(row => row.plan.status === 'ready' && row.plan.seconds > 0);
  const excluded = new Set();
  let result;
  for (let pass = 0; pass < 10; pass++) {
    const ladders = new Map();
    for (const row of ready) {
      if (excluded.has(row.task.id)) continue;
      const key = row.task.kind === 'Level' ? 'Level' : masteryGoalKey(row.task);
      if (!ladders.has(key)) ladders.set(key, []);
      ladders.get(key).push(row);
    }
    const lists = [...ladders.values()];
    for (const list of lists) list.sort((a, b) => a.plan.amount.remaining - b.plan.amount.remaining || a.plan.seconds - b.plan.seconds);
    const cost = (list, depth) => depth ? list[depth - 1].plan.seconds : 0;
    const gain = (list, from, to) => list.slice(from, to).reduce((sum, row) => sum + row.task.points, 0);
    const total = depths => lists.reduce((sum, list, i) => sum + cost(list, depths[i]), 0);
    const score = depths => lists.reduce((sum, list, i) => sum + gain(list, 0, depths[i]), 0);
    // Greedy by points per extra hour; at every step also note the cheapest single move that would finish.
    let depths = lists.map(() => 0);
    let points = 0;
    const finishes = [];
    while (points < need) {
      let best;
      let finish;
      lists.forEach((list, i) => {
        for (let to = depths[i] + 1; to <= list.length; to++) {
          const extra = Math.max(1, cost(list, to) - cost(list, depths[i]));
          const added = gain(list, depths[i], to);
          if (!best || added / extra > best.ratio) best = { i, to, ratio: added / extra };
          if (points + added >= need && (!finish || extra < finish.extra)) finish = { i, to, extra };
        }
      });
      if (finish) finishes.push(depths.map((depth, i) => i === finish.i ? finish.to : depth));
      if (!best) break;
      depths = depths.map((depth, i) => i === best.i ? best.to : depth);
      points = score(depths);
    }
    if (points >= need) finishes.push(depths);
    let chosen = finishes.length ? finishes.reduce((a, b) => total(b) < total(a) ? b : a) : depths;
    // Drop the most expensive top rung while the target is still met.
    for (let trimmed = true; trimmed && finishes.length;) {
      trimmed = false;
      let drop;
      chosen.forEach((depth, i) => {
        if (!depth) return;
        const lower = chosen.map((value, j) => j === i ? value - 1 : value);
        const saving = total(chosen) - total(lower);
        if (score(lower) >= need && (!drop || saving > drop.saving)) drop = { lower, saving };
      });
      if (drop) {
        chosen = drop.lower;
        trimmed = true;
      }
    }
    const ids = new Set(lists.flatMap((list, i) => list.slice(0, chosen[i]).map(row => row.task.id)));
    // Check the pick as a real batch (shared bank, shared counters); leave out tasks that run short and retry.
    const batch = planMasteryBatch(skill, order.filter(row => ids.has(row.task.id)));
    result = { ids, ...batch, reached: batch.points >= need };
    if (!batch.skipped.length) break;
    for (const row of batch.skipped) excluded.add(row.task.id);
  }
  if (result) result.ids = new Set(result.covered.map(row => row.task.id));
  return result;
}

function selectMasteryForRank() {
  const skill = byId('masterySkill').value;
  const notice = byId('masteryQueueNote');
  const info = masteryRankInfo(skill);
  const rank = info.ranks.find(row => row.id === byId('masteryRankTarget').value);
  if (!rank) return;
  const need = rank.points - info.earned;
  const pick = chooseMasteryForRank(skill, need);
  masteryView.selected = new Set(pick?.ids ?? []);
  notice.textContent = !pick?.ids.size ? t('所选任务都无法加入队列。') : pick.reached ?
    t('已选择 {count} 项任务，共 {points} 点，约需 {time}。可追加到队列或替换当前队列。', {
      count: fullNumber(pick.ids.size), points: fullNumber(pick.points), time: formatXpDuration(pick.seconds / 3600) }) :
    t('可加入队列的任务最多只能获得 {points} 点，距离该等级还差 {need} 点。已选择全部可加入的任务。', {
      points: fullNumber(pick.points), need: fullNumber(need - pick.points) });
  notice.hidden = false;
  renderMastery();
}

function addSelectedMasteryTasks(replace, selection) {
  if (queueBusy()) return;
  const skill = byId('masterySkill').value;
  const notice = byId('masteryQueueNote');
  const visible = masteryVisibleRows();
  const visibleIds = new Set(visible.map(row => row.task.id));
  const chosen = selection ?? [...visible, ...masteryRows(skill).filter(row => !visibleIds.has(row.task.id))]
    .filter(row => masteryView.selected.has(row.task.id));
  const batch = planMasteryBatch(skill, chosen);
  const { steps, skipped, covered, points, seconds, preparation } = batch;
  if (!steps.length && !selection) {
    notice.textContent = t('所选任务都无法加入队列。');
    notice.hidden = false;
    return;
  }
  const dialog = byId('masteryQueuePreview');
  const originalQueue = actionQueue.steps;
  const originalKey = queuePlanKey(originalQueue);
  const forecast = queueForecast(replace ? steps : [...originalQueue, ...steps], profile, catalog, actionQueue.targets);
  byId('masteryPreviewSummary').textContent = t('{count} 项任务 · {points} 点 · 备料 {prepare} · 行动 {action}', {
    count: covered.length, points, prepare: formatXpDuration(preparation / 3600),
    action: formatXpDuration(Math.max(0, seconds - preparation) / 3600)
  });
  byId('masteryPreviewTasks').replaceChildren(...[
    ...covered.map(row => row.text + ' · ' + t('{value} 点', { value: row.task.points })),
    ...skipped.map(row => t('无法加入：{name}', { name: row.text }))
  ].map(text => create('li', text)));
  const before = originalQueue.length;
  const after = replace ? steps.length : before + steps.length;
  const bounds = t(replace ? '将替换当前队列（{before} 步 → {after} 步）' :
    '将追加到当前队列（{before} 步 → {after} 步）', { before, after });
  const preview = [bounds, t('包含 {count} 个计划步骤', { count: steps.length })];
  if (covered.some(row => row.plan.model?.risky)) preview.push(t('有受伤风险，请检查生命值和食物'));
  if (covered.some(row => row.plan.steps.at(-1).minutes > 0)) preview.push(t('按时长估算，结束后请核对进度'));
  if (forecast.some(row => row.blocked)) preview.push(t('开工检查发现可能中断的步骤，入队后请核对。'));
  const invalid = !steps.every(validQueueStep);
  if (invalid) preview.push(t('这套方案含需手动执行的步骤。'));
  if (after > maxQueueSteps) preview.push(t('队列最多可添加 200 步。'));
  const effect = byId('masteryPreviewQueue');
  effect.textContent = preview.join(' · ');
  effect.toggleAttribute('data-replace', replace);
  const describe = step => {
    const target = actionQueue.targets.get(step.key);
    const action = target ? queueLabel(target) : t('未知行动');
    const detail = queueGoalLabel(step, true);
    return create('li', [action, detail].filter(Boolean).join(' · '));
  };
  byId('masteryPreviewPrevious').hidden = !replace || !before;
  byId('masteryPreviewPrevious').open = false;
  byId('masteryPreviewPreviousSteps').replaceChildren(...(replace ? originalQueue.map(describe) : []));
  byId('masteryPreviewSteps').replaceChildren(...steps.map(describe));
  byId('masteryPreviewPlan').open = true;
  const characterId = profile?.characterId;
  const confirm = byId('masteryPreviewConfirm');
  confirm.disabled = !steps.length || invalid || after > maxQueueSteps;
  if (!steps.length) effect.textContent = t('所选任务都无法加入队列。');
  const stock = byId('masteryPreviewStock');
  stock.checked = byId('masteryUseStock').checked;
  stock.onchange = () => {
    if (queueBusy() || profile?.characterId !== characterId || byId('masterySkill').value !== skill ||
        actionQueue.steps !== originalQueue || queuePlanKey(originalQueue) !== originalKey) {
      dialog.close();
      notice.textContent = t('队列或角色已变化，请刷新后重试。');
      notice.hidden = false;
      return;
    }
    byId('masteryUseStock').checked = stock.checked;
    queuePreferences();
    addSelectedMasteryTasks(replace, chosen);
  };
  dialog.onclose = () => {
    stock.onchange = null;
    renderMastery();
  };
  confirm.textContent = t(replace ? '确认替换' : '确认入队');
  byId('masteryPreviewCancel').onclick = () => dialog.close();
  confirm.onclick = () => {
    dialog.close();
    if (profile?.characterId !== characterId || actionQueue.steps !== originalQueue ||
        queuePlanKey(originalQueue) !== originalKey || !appendQueuePlan(steps, { replace })) {
      notice.textContent = t('队列或角色已变化，请刷新后重试。');
      notice.hidden = false;
      return;
    }
    masteryView.selected.clear();
    notice.hidden = true;
  };
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('.mastery-preview-body').scrollTop = 0;
}

function renderMasterySkills() {
  const select = byId('masterySkill');
  const current = select.value || select.dataset.saved || '';
  const skills = masterySkills();
  const options = skills.map(skill => {
    const tasks = catalog.mastery[skill].tasks;
    const progress = profile?.masteryTasks?.[skill];
    const open = progress ? tasks.filter(task => !progress[task.id]?.complete).length : null;
    const name = skillName(skill, catalog.xpSkills);
    return new Option(open == null ? name : t('{skill}（{count} 项未完成）', { skill: name, count: fullNumber(open) }), skill);
  });
  select.replaceChildren(...options);
  select.value = skills.includes(current) ? current : skills[0] ?? '';
}

function renderMasteryDifficulties() {
  const difficulty = byId('masteryDifficulty');
  const current = difficulty.value;
  const categories = new Map((catalog.masteryCategories ?? []).map(category => [category.id, category]));
  difficulty.replaceChildren(new Option(t('全部'), ''), ...[...categories.values()].map(category =>
    new Option(gameName(category), category.id)));
  difficulty.value = categories.has(current) ? current : '';
  return categories;
}

function renderMasterySelection() {
  const count = masteryView.selected.size;
  const disabled = !count || queueBusy();
  const add = byId('masteryAddSelected');
  const replace = byId('masteryReplaceSelected');
  add.disabled = replace.disabled = disabled;
  add.textContent = t('追加到当前队列（{count}）', { count: fullNumber(count) });
  replace.textContent = t('替换当前队列');
}

function renderMasterySharedActions(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.plan.status !== 'ready' || !row.plan.action) continue;
    const key = row.plan.action.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const shared = [...groups.values()].filter(group => group.length > 1)
    .sort((a, b) => b.length - a.length);
  byId('masterySharedActions').hidden = !shared.length;
  byId('masterySharedRows').replaceChildren(...shared.map(group => {
    const item = create('li');
    item.append(create('strong', masteryActionName(group[0].plan.action)));
    const tasks = create('ul');
    tasks.append(...group.map(row => {
      const remaining = row.plan.amount.remaining;
      const kind = masteryKinds[row.task.kind];
      const unit = row.task.kind === 'AgilityTechniqueLevel' ? '还差 {count} 级' : kind === 'item' ? '还需获得 {count} 件' :
        kind === 'value' ? '还需获得价值 {count} GP 的产物' :
          kind === 'level' ? '还差 {count} XP' : '还需计数 {count} 次';
      return create('li', row.text + ' · ' + t(unit, { count: fullNumber(remaining) }));
    }));
    item.append(tasks);
    return item;
  }));
}

function renderMastery() {
  if (!catalog?.mastery || byId('masteryPage').hidden) return;
  renderMasterySkills();
  const categories = renderMasteryDifficulties();
  const status = byId('masteryStatus');
  const table = byId('masteryTable');
  const body = byId('masteryRows');
  const summary = byId('masterySummary');
  const skill = byId('masterySkill').value;
  status.textContent = !profile?.characterId ? t('读取角色存档后可规划精通任务。') :
    !profile.masteryTasks ? t('请重新启动计算器以读取任务进度。') : !skill ? t('当前没有可由队列执行的技能。') : '';
  status.hidden = !status.textContent;
  byId('masteryOverview').hidden = byId('masteryList').hidden = !status.hidden;
  if (status.textContent) {
    table.hidden = true;
    byId('masteryActions').hidden = byId('masteryRankControls').hidden = true;
    return;
  }
  const all = masteryRows(skill);
  const open = all.filter(row => row.plan.status !== 'complete');
  const rows = masteryVisibleRows();
  const ready = rows.filter(row => row.plan.status === 'ready');
  renderMasterySharedActions(ready);
  const manual = open.filter(row => ['manual', 'locked'].includes(row.plan.status));
  const tasks = catalog.mastery[skill].tasks;
  const earned = masteryRankInfo(skill).earned;
  const total = tasks.reduce((sum, task) => sum + task.points, 0);
  summary.textContent = t('已获 {earned} / {total} 点 · 未完成 {open} 项 · 可加入队列 {ready} 项 · 需手动或未解锁 {manual} 项', {
    earned: fullNumber(earned), total: fullNumber(total), open: fullNumber(open.length),
    ready: fullNumber(open.filter(row => row.plan.status === 'ready').length), manual: fullNumber(manual.length)
  });
  byId('masteryRankSummary').textContent = renderMasteryRanks(skill, ready.length);
  for (const id of [...masteryView.selected]) if (!all.some(row => row.task.id === id && row.plan.status === 'ready')) masteryView.selected.delete(id);
  const guide = byId('masteryGuide');
  const difficulty = byId('masteryDifficulty').value;
  const guided = open.filter(row => row.plan.guided && (!difficulty || row.task.tier === difficulty));
  guide.hidden = !guided.length || byId('masteryShowManual').checked;
  if (!guide.hidden) {
    guide.querySelector('summary').textContent = t('手动任务指引（{count} 项）', { count: guided.length });
    guide.querySelector('ul').replaceChildren(...guided.map(({ text, plan }) =>
      create('li', text + ' (' + plan.amount.current + ' / ' + plan.amount.max + ') · ' + plan.reason)));
  }
  table.hidden = !rows.length;
  byId('masteryEmpty').hidden = !!rows.length;
  byId('masteryActions').hidden = !ready.length && !masteryView.selected.size;
  renderMasterySelection();
  body.replaceChildren(...rows.map(row => {
    const { task, plan } = row;
    const tr = create('tr', undefined, 'mastery-' + plan.status);
    const pick = create('td');
    if (plan.status === 'ready') {
      const box = create('input');
      box.type = 'checkbox';
      box.checked = masteryView.selected.has(task.id);
      box.setAttribute('aria-label', t('选择 {task}', { task: row.text }));
      box.addEventListener('change', () => {
        if (box.checked) masteryView.selected.add(task.id);
        else masteryView.selected.delete(task.id);
        renderMasterySelection();
      });
      pick.append(box);
    }
    const name = create('td');
    name.append(create('strong', row.text), create('small', gameName(categories.get(task.tier)) ?? masteryLabel(task.tier), 'muted'));
    const amount = plan.amount;
    const progressText = amount.xp ? t('当前 {level} 级', { level: fullNumber(amount.current) }) :
      amount.max ? fullNumber(Math.min(amount.current, amount.max)) + ' / ' + fullNumber(amount.max) : '—';
    const detail = create('td');
    if (plan.action) {
      detail.append(create('span', masteryActionName(plan.action)));
      const prep = plan.materials?.steps?.length ?? 0;
      const parts = [formatXpDuration(plan.seconds / 3600), prep && t('含备料 {count} 步', { count: fullNumber(prep) })].filter(Boolean);
      if (plan.status === 'ready' && Number.isFinite(plan.profitPerHour)) {
        parts.push(t('每小时净收益') + ' ' + formatGp(plan.profitPerHour));
      }
      detail.append(create('small', parts.join(' · '), 'muted'));
    }
    if (plan.reason) detail.append(create('small', plan.reason, 'production-restriction'));
    const enqueue = create('td', undefined, 'mastery-row-action');
    if (plan.status === 'ready') enqueue.append(queuePlanControl(plan.steps));
    const rate = plan.seconds > 0 ? task.points / (plan.seconds / 3600) : null;
    tr.append(pick, name, create('td', fullNumber(task.points), 'number'), create('td', progressText, 'number'), detail,
      create('td', rate == null ? '—' : decimals.format(rate), 'number'), enqueue);
    return tr;
  }));
}
