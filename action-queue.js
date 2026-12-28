'use strict';

const maxQueueSteps = 200;
const maxQueueMinutes = 1440;
const maxSavedQueues = 16;
const actionQueue = { targets: new Map(), steps: [], queues: [], status: { state: 'unavailable' } };
let queueCommandPending = false;
let queueCommandVersion = 0;
let queueStatusPending = false;
let queueStatusStale = false;
const validQueueStock = rows => rows == null || Array.isArray(rows) && rows.length > 0 && rows.length <= 20 &&
  rows.every(row => typeof row?.item === 'string' && Object.hasOwn(catalog.items, row.item) &&
    Number.isSafeInteger(row.value) && row.value >= 1 && row.value <= 1000000000);
const validQueueMinutes = value => Number.isInteger(value) && value >= 0 && value <= maxQueueMinutes;
const queueItemName = id => gameName(catalog.items[id]) ?? t('未知物品');
const queueToolSlotName = id => gameName(catalog.combatSlots?.[id]) ?? t('工具栏位');
const productGoal = type => type === 'item' || type === 'owned';
const materialGoal = type => type === 'spent' || type === 'remaining';
const gatheringCounts = {
  Fishing: ['成功钓鱼次数', '成功钓鱼 {value} 次'],
  Woodcutting: ['砍倒树木次数', '砍倒树木 {value} 次'],
  Mining: ['挖碎矿石次数', '挖碎矿石 {value} 次']
};
const recipeGoalAvailable = target => ['Artisan', 'Cooking', 'Firemaking', 'Herblore'].includes(target?.action.kind) ||
  Object.hasOwn(gatheringCounts, target?.skill);
function queueRecipeProgressPerCycle(target, model) {
  if (target?.skill === 'Fishing') return 1 - (model.fishing?.junkChance ?? 0);
  if (target?.skill === 'Mining') return model.mining?.breakRate ?? 0;
  if (target?.skill === 'Woodcutting') return 1;
  return model.successfulCycles(1);
}
function queueGoalItems(type, target) {
  return productGoal(type) ? target?.action.outputItems ?? [] :
    materialGoal(type) ? [...new Set(target?.action.costs?.map(([id]) => id) ?? [])] : [];
}
function validQueueGoal(goal, target) {
  if (!goal) return true;
  const { type, value, item } = goal;
  if (!Number.isInteger(value) || value < (type === 'remaining' ? 0 : 1) || value > (type === 'level' ? 120 : 1000000000)) return false;
  return type === 'level' || (type === 'recipes' && recipeGoalAvailable(target)) || queueGoalItems(type, target).includes(item);
}
function validQueueStep(step) {
  const target = actionQueue.targets.get(step.key);
  return target && validQueueMinutes(step.minutes) && validQueueGoal(step.goal, target);
}

function queueGoalLabel(step, showTime = false) {
  if (!step.goal) return step.minutes > 0 && showTime ? formatXpDuration(step.minutes / 60) :
    t(step.minutes === 0 ? '无时限' : '按时长');
  const labels = { level: '达到等级 {value}', item: '获得 {item} × {value}', owned: '拥有 {item} × {value}',
    spent: '花费 {item} × {value}', remaining: '{item} 剩余 {value} 或更少',
    recipes: gatheringCounts[actionQueue.targets.get(step.key)?.skill]?.[1] ?? '制作 {value} 次' };
  const { type, value, item } = step.goal;
  return t(labels[type] ?? '未知行动', { item: item ? queueItemName(item) : '', value: fullNumber(value) });
}

function queueTargets(catalog) {
  const targets = new Map();
  for (const action of catalog.xpActions ?? catalog.actions) {
    if (!action.recipe || action.recipe === 'CurrentHerd') continue;
    const key = action.kind === 'GrainMill' || action.kind === 'Agility' ? action.id : action.skill + ':' + action.recipe;
    if (!targets.has(key)) targets.set(key, { skill: action.skill, id: action.recipe, action,
      category: action.location ?? action.category, areaLabel: action.area,
      areaNames: action.areaNames, groups: action.requirementGroups,
      questOnly: questActionOnly(action)
    });
  }
  for (const enemy of catalog.combatTargets ?? []) {
    for (const area of enemy.areas) {
      targets.set('Combat:' + area.id + ':' + enemy.id, { skill: 'Combat', id: enemy.id, action: enemy,
        category: area.id, areaLabel: area.name, areaNames: area.names,
        groups: [...area.requirements, ...enemy.requirements] });
    }
  }
  const guide = catalog.questGuide;
  for (const [id, sources] of Object.entries(guide?.queueSources ?? {})) {
    for (const source of sources) {
      const area = guide.names[source.area];
      const category = source.area?.split(':').at(-1);
      const recipe = id.split(':').at(-1);
      if (source.skill === 'Agility') {
        // Agility keys are path-aware; attach quest info to every path of the course.
        for (const target of targets.values()) {
          if (target.skill === 'Agility' && target.id === recipe) target.questOnly ||= source.questOnly;
        }
        continue;
      }
      const key = id.startsWith('Combat:') ? 'Combat:' + category + ':' + recipe : id;
      const existing = targets.get(key);
      if (existing) {
        existing.questOnly ||= source.questOnly;
        continue;
      }
      const action = guide.names[source.target];
      if (!action) continue;
      targets.set(key, { skill: source.skill, id: recipe, action, category,
        areaLabel: area?.name, areaNames: area?.names, groups: source.requirementGroups, questOnly: source.questOnly });
    }
  }
  return targets;
}

function queueArea(target) {
  return localizedName(target.areaNames, target.areaLabel) ?? t('其他行动');
}

function queueSkillLabel(skill) {
  return skill === 'Combat' ? t('战斗') : skillName(skill, catalog.xpSkills);
}

function queueLabel(target, scope = 'full') {
  const skill = queueSkillLabel(target.skill);
  const area = target.areaLabel && queueArea(target);
  const title = gameName(target.action) ?? t('未知行动');
  let name = title;
  const embedded = area && [' · ', ' - '].find(separator => name.startsWith(area + separator));
  if (embedded) name = name.slice(area.length + embedded.length);
  const parts = scope === 'full' ? [skill, area, name] : scope === 'all' ? [area, name] : [name];
  return parts.filter((part, index) => part && parts.indexOf(part) === index).join(' · ');
}

function queueAccess(target, character = profile) {
  if (!target) return { state: 'locked', description: t('游戏数据中找不到此行动。') };
  if (!character?.characterId) return { state: 'unknown', description: t('读取角色存档后查看解锁条件') };
  const groups = requirementClauses(target.groups ?? []);
  const unmet = [];
  let uncertain = false;
  for (const clause of groups) {
    const checks = clause.map(req => questSourceRequirementMet(req, character));
    if (checks.includes(true)) continue;
    if (checks.includes(null)) uncertain = true;
    else unmet.push([...new Set(clause.map(questSourceRequirementText))].join(' / '));
  }
  if (character.excluded?.includes(target.action.id)) unmet.push(t('此行动已排除'));
  if (unmet.length) return { state: 'locked', description: [t('未解锁'), ...new Set(unmet)].join(' · ') };
  if (uncertain || (target.questOnly && !character.questProgress)) {
    return { state: 'unknown', description: t('部分解锁条件待确认') };
  }
  if (target.skill !== 'Combat' && !(character.levels?.[target.skill] > 0)) {
    return { state: 'unknown', description: t('存档缺少此技能的等级信息') };
  }
  return { state: 'unlocked', description: t('已满足解锁条件') };
}

function queueButton(text, action) {
  const button = create('button', t(text));
  button.type = 'button';
  button.addEventListener('click', action);
  return button;
}

function queueForecast(steps, character, catalogue, targets, audit) {
  const actor = character && { ...character, stock: { ...character.stock }, currencies: { ...character.currencies },
    levels: { ...character.levels }, skillXp: { ...character.skillXp }, keep: [],
    equipped: { ...character.equipped }, skillToolbelt: { ...character.skillToolbelt } };
  let canProjectStock = Boolean(actor?.characterId);
  return steps.map(({ key, minutes, goal, loadout, skipWhenStock, masteryTask, masterySkill }) => {
    const target = targets.get(key);
    if (masteryTask && target && actor?.characterId && !actor.unverified &&
        actor.masteryTasks?.[masterySkill ?? target.skill]?.[masteryTask]?.complete === true) {
      return { seconds: 0, skipped: true, reason: '存档显示精通任务已完成，跳过' };
    }
    if (canProjectStock && skipWhenStock?.every(({ item, value }) => (actor.stock[item] ?? 0) >= value)) {
      return { seconds: 0, skipped: true, reason: '库存达标，跳过' };
    }
    const limit = minutes > 0 ? minutes * 60 : null;
    // The bridge checks absolute goals before equipping anything. A skipped
    // step must not change the inventory or equipment of the following step.
    if (canProjectStock && target && goal && (
      (goal.type === 'level' && actor.levels[target.skill] >= goal.value) ||
      (goal.type === 'owned' && (actor.stock[goal.item] ?? 0) >= goal.value) ||
      (goal.type === 'remaining' && (actor.stock[goal.item] ?? 0) <= goal.value))) {
      return { seconds: 0, skipped: true, reason: '开始前已达标' };
    }
    const fallback = !goal && limit !== null ? { seconds: limit, uncertain: true } :
      { reason: !goal ? '无时限' : '暂无法估算' };
    if (canProjectStock && target && loadout?.length) {
      const worn = new Map((actor.skillToolbelt[target.skill] ?? []).map(row => [row.slot, row]));
      const stock = { ...actor.stock };
      const unknown = !Object.hasOwn(actor.skillToolbelt, target.skill);
      if (unknown) { canProjectStock = false; return { ...fallback, reason: '无法确认原有工具栏配置' }; }
      for (const { slot, item } of loadout) {
        const definition = catalogue.skillToolSlots?.[target.skill]?.find(candidate => candidate.id === slot);
        const tool = item && catalogue.items[item]?.skillTool;
        if (definition && ((!meetsRequirements(definition.requirements, actor)) ||
            (item && (!tool || tool.slotType !== definition.type || !meetsRequirements(tool.requirements, actor))))) {
          canProjectStock = false;
          return { blocked: true, reason: '预计步骤配装尚未解锁', detail: catalogue.items[item]?.name ?? slot };
        }
        const old = worn.get(slot);
        if (old?.id === item) continue;
        const quantity = Math.floor(stock[item] ?? 0);
        if (item && (!quantity || [...worn.values()].some(row => row.id === item))) {
          canProjectStock = false;
          return { blocked: true, reason: '预计缺少步骤配装', detail: catalogue.items[item]?.name ?? item };
        }
        if (old) stock[old.id] = (stock[old.id] ?? 0) + old.quantity;
        if (!item) worn.delete(slot);
        else {
          const amount = catalogue.items[item]?.skillTool?.stackable ? quantity : 1;
          stock[item] -= amount;
          worn.set(slot, { slot, id: item, quantity: amount });
        }
      }
      actor.stock = stock;
      actor.skillToolbelt[target.skill] = [...worn.values()];
      actor.equipped[target.skill] = actor.skillToolbelt[target.skill].map(row => row.id);
    }
    if (canProjectStock) {
      const access = queueAccess(target, actor);
      if (access.state === 'locked') {
        canProjectStock = false;
        return { reason: '预计尚未解锁', detail: access.description, blocked: true };
      }
    }
    if (!goal && limit === null) {
      canProjectStock = false;
      return fallback;
    }
    if (!canProjectStock || !target?.action.costs || !(actor.levels[target.skill] > 0)) {
      canProjectStock = false;
      return fallback;
    }
    const { action, skill } = target;
    const projectedStock = actor.stock[goal?.item] ?? 0;
    const stock = goal?.type === 'remaining' ? Math.ceil(projectedStock) : Math.floor(projectedStock);
    const xpGoal = goal?.type === 'level' && xpGoalProgress(actor.levels[skill], actor.skillXp[skill], goal.value);
    let needed = goal?.type === 'owned' ? Math.max(0, goal.value - stock) : goal?.type === 'remaining' ?
      Math.max(0, stock - goal.value) : goal?.type === 'level' ? xpGoal?.remaining : goal?.value;
    const initialNeeded = needed;
    if (needed === 0) return { seconds: 0, skipped: true, reason: '开始前已达标' };
    let elapsed = 0;
    const budget = limit;
    const maxPhases = 128 + (actor.skillToolbelt[skill]?.length ?? 0);
    for (let phase = 0; phase < maxPhases; phase++) {
      const timeLeft = budget == null ? null : Math.max(0, budget - elapsed);
      const charges = (actor.skillToolbelt[skill] ?? []).flatMap(slot => {
        const effect = catalogue.items?.[slot.id]?.skillCharges;
        return effect && slot.quantity > 0 && effect.events.some(e => e.skill === skill) ? [{ slot, effect }] : [];
      });
      const boost = actor.bonfire?.seconds > 0 && catalogue.bonfires?.[actor.bonfire.id] &&
        ['Woodcutting', 'Mining', 'Fishing', 'Thieving', 'Artisan', 'Firemaking'].includes(action.kind);
      const skillPhaseModifiers = charges.flatMap(c => c.effect.modifiers);
      if (boost) skillPhaseModifiers.push(...catalogue.bonfires[actor.bonfire.id]);
      const model = productionCycle(action, { ...actor, skillPhaseModifiers }, catalogue, { includeRisky: true });
      if (!model?.durationForCycles) {
        canProjectStock = false;
        return fallback;
      }
      const { durationForCycles } = model;
      let { stockCycles } = model;
      let cycles;
      let rate;
      if (goal) {
        const material = materialGoal(goal.type) && model.inputs.find(input => !input.currency && input.id === goal.item);
        rate = goal.type === 'level' ? model.xpPerCycle :
          goal.type === 'recipes' ? queueRecipeProgressPerCycle(target, model) :
          materialGoal(goal.type) ? material?.quantity :
          model.drops.filter(drop => !drop.target && drop.id === goal.item).reduce((sum, drop) => sum + drop.quantity, 0);
        if (!Number.isFinite(needed) || !Number.isFinite(rate)) {
          canProjectStock = false;
          return { ...fallback, uncertain: true };
        }
        if (!(rate > 0)) {
          canProjectStock = false;
          return { blocked: true, reason: '预计当前行动无法推进目标' };
        }
        const attempts = goal.type === 'level' ? model.planXp?.(needed)?.attempts ?? needed / rate : needed / rate;
        cycles = Number.isFinite(attempts) ? Math.ceil(attempts - attempts * Number.EPSILON) : Infinity;
        if (material?.qty > 0) {
          const reachable = Math.floor(stock / material.qty) * material.qty >= initialNeeded;
          if (reachable) {
            // The last material batch is discrete even when preservation makes the average fractional.
            const targetKey = 'item:' + goal.item;
            stockCycles = Math.min(...[...model.inputStockCycles].map(([id, count]) =>
              id === targetKey ? Math.max(count, cycles) : count));
          }
        }
      } else {
        let lower = 0;
        let upper = 1;
        const fits = count => durationForCycles(count) <= timeLeft + timeLeft * Number.EPSILON * 4;
        while (fits(upper) && upper < Number.MAX_SAFE_INTEGER / 2) upper *= 2;
        while (upper - lower > 1) {
          const middle = Math.floor((lower + upper) / 2);
          if (fits(middle)) lower = middle;
          else upper = middle;
        }
        cycles = lower;
      }
      const requested = cycles;
      // Split at a completed action. A final partial charge still applies to that action.
      for (const charge of charges) {
        charge.rate = charge.effect.events.reduce((sum, e) => sum + chargeUsePerCycle(e, action, model), 0);
        if (charge.rate > 0) cycles = Math.min(cycles, Math.ceil(charge.slot.quantity / charge.rate));
      }
      if (boost && model.seconds > 0) cycles = Math.min(cycles, Math.ceil(actor.bonfire.seconds / model.seconds));
      if (model.xpPerCycle > 0 && actor.levels[skill] < XP_LEVEL_CAP && action.kind !== 'Hunting') {
        const next = xpGoalProgress(actor.levels[skill], actor.skillXp[skill], actor.levels[skill] + 1);
        const untilLevel = next && model.planXp?.(next.remaining)?.attempts;
        if (untilLevel > 0) cycles = Math.min(cycles, untilLevel);
      }
      const expected = Number.isFinite(cycles) ? durationForCycles(cycles) : Infinity;
      if (cycles > stockCycles || !Number.isFinite(expected) || (goal && timeLeft !== null && expected > timeLeft + timeLeft * Number.EPSILON * 4)) {
        canProjectStock = false;
        const stockBound = cycles > stockCycles ? durationForCycles(stockCycles) : Infinity;
        const seconds = Math.min(stockBound, timeLeft ?? Infinity);
        const shortage = stockBound <= (timeLeft ?? Infinity) && Number.isFinite(stockBound);
        const missing = shortage ? model.inputs.filter(input =>
          model.inputStockCycles.get((input.currency ? 'currency:' : 'item:') + input.id) < cycles).map(input => {
          const balance = (input.currency ? actor.currencies : actor.stock)[input.id] ?? 0;
          const needed = model.inputRequired(input.qty, Number.isFinite(cycles) ? cycles : 1);
          const difference = needed - balance;
          return { ...input, missing: Math.max(0, Math.ceil(difference - Math.max(needed, balance) * Number.EPSILON * 4)) };
        }) : [];
        if (audit && shortage) audit.shortageActor = actor;
        return { seconds: Number.isFinite(seconds) ? elapsed + seconds : undefined, blocked: shortage || Number.isFinite(expected), missing,
          reason: shortage ? '预计材料不足' : timeLeft !== null ? '预计到时仍未达标' : '暂无法估算' };
      }
      for (const input of model.inputs) {
        const balances = input.currency ? actor.currencies : actor.stock;
        balances[input.id] = Math.max(0, (balances[input.id] ?? 0) - input.quantity * cycles);
      }
      if (cycles === requested && goal?.type === 'remaining') actor.stock[goal.item] = Math.min(actor.stock[goal.item], goal.value);
      for (const drop of model.drops) {
        if (!drop.target) actor.stock[drop.id] = (actor.stock[drop.id] ?? 0) + drop.quantity * cycles;
      }
      actor.currencies.GoldPieces = (actor.currencies.GoldPieces ?? 0) + model.direct * cycles;
      const gained = model.xpForCycles(cycles);
      if (gained > 0 && actor.levels[skill] <= XP_LEVEL_CAP) {
        const progress = xpGoalProgress(actor.levels[skill], actor.skillXp[skill], actor.levels[skill]);
        actor.skillXp[skill] = progress.xp + gained;
        actor.levels[skill] = levelFor(actor.skillXp[skill]);
      }
      if (audit) {
        audit.xp += gained || 0;
        for (const drop of model.drops) {
          if (!drop.target && drop.quantity * cycles > 0 && !character.stock?.[drop.id]) audit.newItems.add(drop.id);
        }
        audit.stock = actor.stock;
        audit.gold = actor.currencies.GoldPieces;
      }
      elapsed += expected;
      if (actor.bonfire) actor.bonfire = { ...actor.bonfire, seconds: Math.max(0, actor.bonfire.seconds - expected) };
      if (charges.length) {
        actor.skillToolbelt[skill] = actor.skillToolbelt[skill].map(slot => {
          const charge = charges.find(c => c.slot === slot);
          if (!charge) return slot;
          const quantity = slot.quantity - cycles * charge.rate;
          return quantity > 1e-8 ? { ...slot, quantity } : null;
        }).filter(Boolean);
        actor.equipped[skill] = actor.skillToolbelt[skill].map(slot => slot.id);
      }
      if (cycles >= requested) {
        if (!goal && actor.bonfire) actor.bonfire.seconds = Math.max(0, actor.bonfire.seconds - (budget - elapsed));
        return { seconds: goal ? elapsed : budget };
      }
      if (goal) {
        needed -= goal.type === 'level' ? gained : rate * cycles;
        if (needed <= 1e-8) return { seconds: elapsed };
      }
    }
    canProjectStock = false;
    return { ...fallback, uncertain: true };
  });
}

function queueStatus(message = '', args = {}) {
  byId('queueStatus').hidden = !message;
  byId('queueStatus').textContent = t(message, args);
}

async function queueRequest(action, body) {
  const response = await fetch('action-runner/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Calculator-Action-Runner': '1' },
    body: body ? JSON.stringify(body) : undefined
  });
  return response.json();
}

function saveActionQueue() {
  const active = actionQueue.queues.find(row => row.id === actionQueue.selected);
  if (active) {
    active.name = byId('queueName').value.trim();
    active.repeat = byId('queueRepeat').checked;
  }
  const draft = JSON.stringify(actionQueue.steps);
  if (draft !== actionQueue.lastDraft) {
    actionQueue.undo = actionQueue.lastDraft;
    actionQueue.lastDraft = draft;
    if (byId('upgradeAnalysis').open) refreshUpgradeActions();
    byId('queueRepairNote').hidden = true;
  }
  byId('queueDraft').value = draft;
  byId('queueLibrary').value = JSON.stringify({ selected: actionQueue.selected, queues: actionQueue.queues });
  renderQueueLibrary();
  updateQueueTotal();
  queuePreferences();
}

function renderQueueLibrary() {
  const select = byId('queueSelect');
  select.replaceChildren(...actionQueue.queues.map((queue, index) =>
    new Option(queue.name || t('队列 {number}', { number: index + 1 }), queue.id)));
  select.value = actionQueue.selected;
  byId('queueCreate').disabled = queueBusy() || actionQueue.queues.length >= maxSavedQueues;
}

let pickedQueueSteps = new WeakSet();

function selectSavedQueue(queue) {
  pickedQueueSteps = new WeakSet();
  actionQueue.lastDraft = undefined;
  actionQueue.selected = queue.id;
  actionQueue.steps = queue.steps;
  byId('queueName').value = queue.name;
  byId('queueRepeat').checked = queue.repeat;
  saveActionQueue();
  renderActionQueue();
}

function appendQueuePlan(steps, { replace = false } = {}) {
  const previousCount = replace ? 0 : actionQueue.steps.length;
  if (queueBusy() || !steps.length || previousCount + steps.length > maxQueueSteps ||
      !steps.every(validQueueStep)) return false;
  const copies = steps.map(step => structuredClone(step));
  if (replace) actionQueue.steps.splice(0, actionQueue.steps.length, ...copies);
  else actionQueue.steps.push(...copies);
  saveActionQueue();
  renderActionQueue();
  byId('queueLink').click();
  return true;
}

function queuePlanControl(steps, label = '加入行动列队') {
  const controls = create('span', undefined, 'queue-plan-control');
  const skills = actionQueue.status.skills ?? catalog.queueSkills;
  const problem = !steps.length || !steps.every(step => validQueueStep(step) &&
    skills?.includes(actionQueue.targets.get(step.key)?.skill));
  const notice = create('small', problem ? t('这套方案含需手动执行的步骤。') : '', 'muted');
  const button = queueButton(label, () => {
    if (!appendQueuePlan(steps)) notice.textContent = t(queueBusy() ? '挂机中，队列已锁定。' : '队列最多可添加 200 步。');
  });
  button.disabled = problem;
  controls.append(button, notice);
  return controls;
}

const queueBusy = () => ['connecting', 'switching', 'running', 'paused', 'reconnecting', 'cancelling', 'restarting',
  'character-required', 'character-loading', 'character-mismatch', 'busy'].includes(actionQueue.status.state);
function queueCanRun(step) {
  const target = actionQueue.targets.get(step.key);
  // The game checks unlocks at the start of each step, after earlier steps may have met them.
  return actionQueue.status.compatibility !== 'incompatible' && validQueueStock(step.skipWhenStock) &&
    validQueueStep(step) && profile?.characterId && !profile.unverified && actionQueue.status.skills?.includes(target?.skill);
}

function selectedQueueTarget() {
  const input = byId('queueAction');
  const options = byId('queueActions').options;
  const direct = suggestionKey(options, input.value);
  if (direct) return direct;
  const matches = suggestionMatches(options, input.value, 2);
  if (matches.length === 1 && input.value.trim()) return matches[0].dataset.key;
}

function syncQueueGoalFields(prefix, selectedTarget, locked = false) {
  const field = suffix => byId(prefix + suffix);
  const condition = field('Goal');
  condition.disabled = locked;
  const gather = gatheringCounts[selectedTarget?.skill]?.[0];
  for (const option of condition.options) {
    if (option.value === 'recipes') option.text = t(gather ?? '配方制作次数');
    option.disabled = Boolean(selectedTarget) && (option.value === 'recipes' ? !recipeGoalAvailable(selectedTarget) :
      (productGoal(option.value) || materialGoal(option.value)) && !queueGoalItems(option.value, selectedTarget).length);
  }
  if (condition.selectedOptions[0]?.disabled) condition.value = 'time';
  const goal = condition.value;
  const goalItem = field('GoalItem');
  const goalValue = field('GoalValue');
  const items = queueGoalItems(goal, selectedTarget);
  const itemOptions = items.map(id => ({ id, name: queueItemName(id) }));
  const optionKey = JSON.stringify(itemOptions);
  if (goalItem.dataset.options !== optionKey) {
    const previous = goalItem.value;
    goalItem.replaceChildren(...itemOptions.map(option => new Option(option.name, option.id)));
    if (items.includes(previous)) goalItem.value = previous;
    goalItem.dataset.options = optionKey;
  }
  field('GoalItemField').hidden = !productGoal(goal) && !materialGoal(goal);
  goalItem.disabled = locked || field('GoalItemField').hidden;
  field('GoalItemLabel').textContent = t(materialGoal(goal) ? '目标材料' : '目标物品');
  field('GoalValueField').hidden = goal === 'time' || goal === 'none';
  goalValue.disabled = locked || field('GoalValueField').hidden;
  field('GoalValueLabel').textContent = t(goal === 'level' ? '目标等级' : goal === 'recipes' ?
    (gather ?? '制作次数') : '目标数量');
  goalValue.max = goal === 'level' ? 120 : 1000000000;
  goalValue.min = goal === 'remaining' ? 0 : 1;
  if (goal === 'level') {
    const level = profile?.characterId ? profile.levels?.[selectedTarget?.skill] : null;
    const next = Number.isInteger(level) && level > 0 ? Math.min(120, level < XP_LEVEL_CAP ? level + 1 : level) : 1;
    if (goalValue.dataset.levelManual !== 'true') goalValue.value = next;
    goalValue.dataset.levelManual ??= 'false';
  } else if (goalValue.dataset.levelManual !== undefined) {
    goalValue.value = 1;
    delete goalValue.dataset.levelManual;
  }
  field('MinutesField').hidden = goal === 'none';
  field('Minutes').disabled = locked || goal === 'none';
  field('Minutes').min = goal === 'time' ? 1 : 0;
  field('MinutesLabel').textContent = t(goal === 'time' ? '挂机时长（分钟）' : '最长等待（分钟，0 为不限时）');
}

function queueUpgradeState(character) {
  const keys = ['purchases', 'equipped', 'skillToolbelt', 'astrologyNodes', 'unlockedPets', 'ranks'];
  return Object.fromEntries(keys.map(key => [key, character?.[key]]));
}

function queuePlanKey(steps) {
  return JSON.stringify(steps.map(({ key, minutes, goal, loadout, skipWhenStock, masteryTask, masterySkill, masteryPrep }) => [masteryTask, masterySkill, masteryPrep,
    key, minutes, goal ? [goal.type, goal.value, goal.item] : null,
    (loadout ?? []).map(({ slot, item }) => [slot, item]), skipWhenStock ?? []
  ]));
}

function queueEstimatedSeconds(estimate) {
  if (estimate.skipped) return 0;
  return estimate.reason ? undefined : estimate.seconds;
}

function queueLimitedTiming(steps, estimates, currentStep = 0, elapsed = 0) {
  let total = 0, remaining = 0, count = 0, unknown = false;
  for (const [index, step] of steps.entries()) {
    if (!step.goal && !(step.minutes > 0)) continue;
    const limit = step.minutes > 0 ? step.minutes * 60 : Infinity;
    const duration = Number.isFinite(estimates[index]) ? Math.min(estimates[index], limit) : limit;
    if (!Number.isFinite(duration)) { unknown = true; continue; }
    count++;
    total += duration;
    if (index >= currentStep) remaining += Math.max(0, duration - (index === currentStep ? elapsed : 0));
  }
  return { total, remaining, count, unknown };
}

function renderQueueRoundTiming(steps, matchesDisplayedRows) {
  const run = actionQueue.status;
  const active = queueBusy() && Number.isInteger(run.step) && run.step > 0 && run.step <= steps.length;
  const container = byId('queueRoundTiming');
  container.hidden = !active;
  if (!active) { actionQueue.roundForecast = undefined; return; }
  const key = (run.round ?? 1) + ':' + queuePlanKey(steps);
  const upgrades = queueUpgradeState(profile);
  const upgradeKey = JSON.stringify(upgrades);
  let plan = actionQueue.roundForecast;
  if (plan?.key !== key) {
    const initialProfile = actionQueue.forecastProfile?.characterId === profile?.characterId ? actionQueue.forecastProfile : profile;
    const forecast = matchesDisplayedRows ? actionQueue.forecast : queueForecast(steps, initialProfile, catalog, actionQueue.targets);
    plan = actionQueue.roundForecast = { key, profile: initialProfile, upgradeKey: JSON.stringify(queueUpgradeState(initialProfile)),
      estimates: forecast.map(queueEstimatedSeconds), previous: [],
      full: forecast.map(queueEstimatedSeconds) };
  }
  const stepElapsed = (run.stepElapsed ?? 0) / 1000;
  const index = run.step - 1;
  if (plan.upgradeKey !== upgradeKey && plan.profile?.characterId === profile?.characterId) {
    const updated = queueForecast(steps, { ...plan.profile, ...upgrades }, catalog, actionQueue.targets);
    for (let i = index; i < steps.length; i++) {
      const next = queueEstimatedSeconds(updated[i]);
      const previous = plan.full[i];
      if (next === previous || (Number.isFinite(next) && Number.isFinite(previous) && Math.abs(next - previous) < 1)) continue;
      if (!Object.hasOwn(plan.previous, i)) plan.previous[i] = plan.estimates[i] ?? null;
      plan.estimates[i] = i === index && Number.isFinite(next) && previous > 0
        ? stepElapsed + Math.max(0, plan.estimates[i] - stepElapsed) * next / previous : next;
      plan.full[i] = next;
    }
    plan.upgradeKey = upgradeKey;
  }
  const { total, remaining, count, unknown } = queueLimitedTiming(steps, plan.estimates, index, stepElapsed);
  const bar = byId('queueRoundProgress');
  bar.setAttribute('aria-label', t('有时限步骤进度'));
  bar.hidden = !count && !unknown;
  if (count) bar.value = total ? Math.max(0, 1 - remaining / total) : 1;
  else bar.removeAttribute('value');
  const timing = count ? t('本轮有时限总时长 {total} · 剩余 {remaining}', {
    total: formatXpDuration(total / 3600), remaining: formatXpDuration(remaining / 3600)
  }) : t(unknown ? '有时限步骤的耗时暂无法估算' : '本轮没有有时限的步骤');
  byId('queueRoundTimingText').textContent = [timing, count && unknown ? t('部分步骤耗时未定') : ''].filter(Boolean).join(' · ');
}

function updateQueueTotal() {
  const steps = actionQueue.steps;
  const valid = steps.length && steps.every(validQueueStep);
  const selected = selectedQueueTarget();
  const busy = queueBusy();
  syncQueueGoalFields('queue', actionQueue.targets.get(selected), busy);
  const draft = queueStepFromForm(selected);
  byId('queueAppend').disabled = busy || Boolean(selected && !validQueueStep(draft));
  for (const id of ['queueSelect', 'queueName', 'queueDelete', 'queueRepeat', 'queueClear',
    'queueSkill', 'queueCategory', 'queueAction', 'queueQuestActions']) byId(id).disabled = busy;
  byId('queueCreate').disabled = busy || actionQueue.queues.length >= maxSavedQueues;
  for (const control of byId('queueSteps').querySelectorAll('button, input')) {
    control.disabled = busy || (control.matches('.queue-handle') && steps.length < 2) ||
      control.dataset.unavailable === 'true';
  }
  byId('queueComposer').hidden = busy;
  if (busy) {
    cancelQueueDrag?.();
    if (byId('queueEditDialog').open) byId('queueEditDialog').close();
  }
  const access = selected && queueAccess(actionQueue.targets.get(selected));
  const hint = byId('queueSelectionAccess');
  hint.hidden = access?.state !== 'locked';
  hint.textContent = hint.hidden ? '' : access.description;
  hint.dataset.access = access?.state ?? '';
  const start = byId('queueStart');
  start.disabled = busy || queueStatusStale || (steps.length ? !valid || !steps.every(queueCanRun) : !queueCanRun(draft));
  const reason = !start.disabled || busy || queueStatusStale || byId('queueNative').hidden ||
    actionQueue.status.compatibility === 'incompatible' ? '' :
    profile?.unverified ? '存档格式尚未验证，暂时无法挂机。请检查工具更新。' :
    !profile?.characterId ? '请先选择角色存档，再开始挂机。' :
    steps.length ? '请检查队列中第 {step} 步的行动和结束条件。' : '请选择可执行的行动并设置结束条件。';
  const hintStart = byId('queueStartHint');
  hintStart.hidden = !reason;
  hintStart.textContent = start.title = reason ? t(reason, { step: Math.max(1, steps.findIndex(s => !queueCanRun(s)) + 1) }) : '';
  byId('queueFallbackControls').hidden = byId('queueNative').hidden || busy || !steps.length || byId('queueRepeat').checked;
  byId('queueTotal').hidden = !valid;
  const key = JSON.stringify([steps, uiLanguage]);
  if (actionQueue.forecastKey !== key || (!busy && actionQueue.forecastProfile !== profile)) {
    actionQueue.forecastKey = key;
    actionQueue.forecastProfile = profile;
    actionQueue.audit = { newItems: new Set(), xp: 0 };
    actionQueue.forecast = queueForecast(steps, profile, catalog, actionQueue.targets, actionQueue.audit);
  }
  const forecast = actionQueue.forecast;
  renderQueuePlanning(busy, steps, forecast);
  renderQueueBatch();
  const runSteps = actionQueue.status.plan ?? steps;
  const matchesRun = runSteps === steps || queuePlanKey(runSteps) === queuePlanKey(steps);
  renderQueueRoundTiming(runSteps, matchesRun);
  const round = matchesRun && actionQueue.roundForecast;
  const groups = [
    ['queuePreflightIssues', '预计会中断', estimate => estimate.blocked],
    ['queuePreflightSkipped', '预计跳过', estimate => estimate.skipped],
    ['queuePreflightUncertain', '条件待确认', estimate => !estimate.blocked && !estimate.skipped &&
      (estimate.uncertain || Boolean(estimate.reason && estimate.reason !== '无时限'))]
  ];
  let displayed = false;
  for (const [id, heading, accepts] of groups) {
    const list = byId(id);
    const rows = forecast.flatMap((estimate, index) => accepts(estimate) ? [create('li', t('第 {step} 步：{detail}', {
      step: index + 1,
      detail: [estimate.reason && t(estimate.reason), estimate.detail, ...(estimate.missing ?? []).map(input => {
        const name = input.currency ? shopCurrencyName(input.id) : gameName(catalog.items[input.id]) ?? input.id;
        return input.missing ? name + ' × ' + fullNumber(input.missing) : name;
      })].filter(Boolean).join(' · ') || t('暂无法估算')
    }))] : []);
    list.parentElement.hidden = !rows.length;
    list.parentElement.querySelector('strong').textContent = t(heading);
    list.replaceChildren(...rows);
    displayed ||= Boolean(rows.length);
  }
  const preflight = byId('queuePreflight');
  preflight.hidden = !steps.length || !profile?.characterId;
  const issues = forecast.filter(estimate => estimate.blocked).length;
  if (!busy && issues && preflight.dataset.issueCount !== String(issues)) preflight.open = true;
  preflight.dataset.issueCount = String(issues);
  const skipped = forecast.filter(estimate => estimate.skipped).length;
  byId('queuePreflightBadge').textContent = t(issues ? '预计中断 {count} 处'
    : skipped ? '预计跳过 {count} 步' : displayed ? '有步骤待确认' : '未发现中断风险',
    { count: fullNumber(issues || skipped) });
  const result = byId('queuePreflightResult');
  result.hidden = displayed;
  result.textContent = t('按当前存档，未发现会中断的步骤。');
  for (const row of byId('queueSteps').rows) {
    const index = Number(row.dataset.queueIndex);
    const estimate = forecast[index];
    const seconds = round?.estimates[index] ?? estimate?.seconds;
    const duration = Number.isFinite(seconds) ? formatXpDuration(seconds / 3600) : '';
    const cell = row.querySelector('.queue-eta');
    if (round && round.previous[index] !== undefined) {
      const old = round.previous[index] === null ? t('暂无法估算') : formatXpDuration(round.previous[index] / 3600);
      const next = round.estimates[index];
      const label = Number.isFinite(next) ? formatXpDuration(next / 3600) : t('暂无法估算');
      if (cell.textContent !== old + label) cell.replaceChildren(create('del', old), create('span', label));
    } else {
      const text = [duration, estimate?.reason && t(estimate.reason)].filter(Boolean).join(' · ');
      if (cell.textContent !== text) cell.textContent = text;
    }
  }
  if (valid) {
    const estimates = round ? round.estimates : forecast.map(queueEstimatedSeconds);
    const { total, count, unknown } = queueLimitedTiming(steps, estimates);
    const timing = count ? t('每轮有时限总时长 {duration}', { duration: formatXpDuration(total / 3600) }) :
      t(unknown ? '有时限步骤的耗时暂无法估算' : '本轮没有有时限的步骤');
    byId('queueTotal').textContent = [timing, count && unknown ? t('部分步骤耗时未定') : ''].filter(Boolean).join(' · ');
  }
}

function queueStepFromForm(key = selectedQueueTarget(), prefix = 'queue') {
  const type = byId(prefix + 'Goal').value;
  const minutes = byId(prefix + 'Minutes').valueAsNumber;
  const step = { key, minutes: type === 'none' ? 0 : type === 'time' && minutes === 0 ? NaN : minutes };
  if (type !== 'time' && type !== 'none') {
    step.goal = { type, value: byId(prefix + 'GoalValue').valueAsNumber };
    if (productGoal(type) || materialGoal(type)) step.goal.item = byId(prefix + 'GoalItem').value;
  }
  return step;
}

function queuePlannedRemaining(run, plan) {
  if (!plan || !Number.isInteger(run.step) || run.step < 1 ||
      (run.characterId && plan.profile?.characterId !== run.characterId)) return;
  const index = run.step - 1;
  const duration = plan.estimates[index];
  if (!(duration > 0 && Number.isFinite(duration))) return;
  const elapsed = Math.max(0, run.stepElapsed ?? 0) / 1000;
  return Math.max(0, duration - elapsed);
}

function queueRunMessage({ state, step, remaining, current, target, goalType, estimatedRemaining, code, retries, stalled }, plannedSeconds) {
  const messages = {
    connecting: '正在启动并连接游戏。',
    reconnecting: '第 {step} 步暂未收到游戏回应，正在重连。',
    'resume-available': '上一轮挂机停在第 {step} 步。',
    'game-closed': '游戏已关闭，队列停在第 {step} 步。',
    switching: '正在启动第 {step} 步。',
    running: step ? '第 {step} 步进行中。' : '正在挂机。',
    paused: '游戏已暂停，队列正在等待继续。',
    cancelling: '正在等待游戏确认停止。',
    'cancel-unconfirmed': '队列已终止，未能确认游戏行动是否已停止。请查看游戏。',
    'action-in-use': '此行动已在游戏中运行。请先在游戏中停止，再启动队列。',
    'character-required': '请在工具启动的游戏里打开所选角色。',
    'character-loading': '游戏正在载入所选角色。',
    'character-not-found': '找不到所选角色的本地存档。请在游戏中导入后重试。',
    'character-load-failed': '游戏未能载入所选存档，请检查游戏中的提示。',
    'character-timeout': '等待角色载入超时，队列已停止。',
    'save-copy-mismatch': '游戏载入的存档与手动选择的文件不一致。请导入选中的文件后重试。',
    'cloud-save-newer': '游戏有更新的云存档。请先在游戏中载入最新存档，再让工具重新读取。',
    'character-mismatch': '游戏中打开的角色与工具所选角色不同。',
    'game-already-open': '游戏已单独打开。可重启游戏并继续队列。',
    'bridge-unavailable': '游戏连接未响应。请检查游戏是否已启动。',
    'bridge-build': '游戏运行文件与行动列队组件不兼容，队列未启动。',
    'bridge-package': '计算器的行动列队组件校验失败。请重新下载计算器。',
    'bridge-override-conflict': '当前汉化或模组加载器使用了独立的游戏入口。行动列队已停止，游戏文件和汉化设置保持原样。',
    'direct-link-failed': '无法准备游戏文件。请检查游戏文件完整性和临时目录权限，详情见运行日志。',
    'queue-no-space': '磁盘空间不足，无法创建队列临时文件。请清理游戏盘和系统临时目录所在磁盘。',
    'action-changed': '游戏中的第 {step} 步已停止或被切换。',
    'game-error': '游戏未能执行第 {step} 步。',
    'loadout-unavailable': '第 {step} 步无法读取游戏工具栏。',
    'loadout-locked': '第 {step} 步的工具栏位或装备尚未解锁，或装备与栏位不匹配。',
    'loadout-missing': '第 {step} 步缺少指定装备或药水，请检查仓库。',
    'loadout-failed': '第 {step} 步换装未完成，请检查工具栏和仓库空位。',
    locked: '游戏判定第 {step} 步尚未解锁。',
    materials: '第 {step} 步缺少开工材料，补齐后可继续。',
    'hunting-trap': '第 {step} 步无法开始狩猎。请在游戏中检查陷阱设置和库存。',
    'goal-timeout': '第 {step} 步已到最长等待时间，目标尚未达成。',
    'goal-product-unavailable': '第 {step} 步在游戏当前的奖励模式下无法产出目标物品，队列已停止。',
    unsupported: '第 {step} 步暂不支持直接控制。',
    completed: '队列已完成。',
    cancelled: '队列已取消。',
    restarting: '正在重启游戏…', 'game-restarted': '游戏已重启。',
    'restart-multiple': '检测到多个游戏窗口。请保存并退出多余的游戏，再继续上一轮挂机。',
    'restart-unverified': '无法确认正在运行的游戏来自当前安装。请手动保存并退出游戏，再继续上一轮挂机。',
    'restart-unresponsive': '游戏窗口未响应，未强制关闭。请等待游戏恢复后再继续。',
    'restart-conflict': '检测到存档冲突。请在游戏中核对本地与云端进度后再继续。',
    'restart-save': '重启时游戏报告保存失败。请先确认存档已保存，再继续上一轮挂机。',
    'restart-window': '游戏未接受关闭请求。请手动保存并退出游戏，再继续上一轮挂机。',
    'restart-timeout': '等待游戏退出超时。请检查游戏内的确认提示，退出后继续上一轮挂机。',
    'restart-failed': '无法重启游戏。请在电脑上检查游戏窗口。',
    failed: '队列执行失败。',
    busy: '已经有队列正在运行。',
    'queue-changed': '队列或角色已变化，请刷新后重试。',
    'invalid-queue': '队列包含无法直接执行的步骤。'
  };
  const messagesShown = [messages[state] && t(messages[state], { step })];
  if (state === 'reconnecting' && retries) messagesShown.push(t('已重试 {count} 次（{code}）', { count: retries, code }));
  if (stalled) messagesShown.push(t('游戏计时已停滞超过 1 分钟，请检查游戏窗口。恢复计时后会自动继续。'));
  const hasGoal = Boolean(goalType || target != null);
  if (['running', 'paused'].includes(state) && remaining != null) {
    if (remaining >= 0) messagesShown.push(t(hasGoal ? '最长等待还剩 {time}' : '剩余 {time}', {
      time: formatXpDuration(remaining / 3600000)
    }));
    if (hasGoal) messagesShown.push(estimatedRemaining != null ?
      t('预计还需 {time}', { time: formatXpDuration(estimatedRemaining / 3600000) }) :
      plannedSeconds > 0 ? t('按计划预计还需 {time}', { time: formatXpDuration(plannedSeconds / 3600) }) :
      plannedSeconds === 0 ? t('已超过计划用时，等待目标进度变化') : t('暂无预估，等待目标进度变化'));
    else if (remaining === -1) messagesShown.push(t('无时限'));
  }
  if (current != null && target != null) messagesShown.push(t('目标进度 {current} / {target}', { current, target }));
  return messagesShown.filter(Boolean).join(' · ');
}

function queueRecoveryHint(status, { online = true, stale = false, wrongCharacter = false } = {}) {
  if (!online) return t('电脑当前离线，无法确认游戏是否仍在行动。电脑重新连接后可检查进度。');
  if (stale) return t('队列状态暂未确认。等待连接恢复后再操作。');
  const advice = {
    'restart-timeout': '请检查是否有云存档冲突或保存提示。确认存档后正常退出游戏，再继续原队列。',
    'bridge-unavailable': '先检查游戏是否仍在行动，再核对目标进度后继续，避免重复执行。',
    'resume-available': '检查存档和队列进度后，可从中断的步骤继续。',
    'game-closed': '请让工具重新打开游戏，再从中断的步骤继续。',
    'action-changed': '请检查游戏当前行动、仓库空间和原步骤的剩余材料。',
    materials: '补齐该步骤的材料后，重新读取存档，再继续队列。',
    'inventory-full': '清出仓库空间后，重新读取存档，再继续队列。',
    'bank-full': '清出仓库空间后，重新读取存档，再继续队列。',
    locked: '完成该步骤的解锁条件后，重新读取存档，再继续队列。',
    'goal-timeout': '请核对目标剩余数量和最长等待时间。',
    'loadout-missing': '请确认装备和药水仍在对应角色的仓库中。',
    'bridge-build': '请重新启动工具并在行动队列查看游戏构建校验结果。'
  }[status?.state];
  if (!advice) return '';
  return [t(advice), wrongCharacter ? t('请选择上一轮挂机使用的角色') :
    status.resumeId ? t('有可继续的挂机记录。') : t('当前没有可继续的挂机记录。')].join(' · ');
}

function renderQueueHistory(history) {
  const panel = byId('queueRunHistory');
  panel.hidden = !history?.length;
  const list = byId('queueRunHistoryRows');
  const signature = JSON.stringify([uiLanguage, actionQueue.targets.size, history ?? []]);
  if (list.dataset.history === signature) return;
  list.dataset.history = signature;
  list.replaceChildren(...(history ?? []).slice().reverse().map(row => {
    const target = actionQueue.targets.get(row.stepKey);
    const reason = {
      'skipped-mastery': '存档显示精通任务已完成，跳过', 'mastery-complete': '精通任务已完成，提前结束',
      'skipped-stock': '库存达标，跳过', 'goal-already-met': '开始前已达标',
      'goal-met': '已达到结束条件', 'time-complete': '已到挂机时长'
    }[row.reason];
    const title = t('第 {round} 轮 · 第 {step} 步', row);
    return create('li', [title, target && queueLabel(target), reason ? t(reason) :
      queueRunMessage({ state: row.reason, step: row.step }) || t('队列执行失败。')].filter(Boolean).join(' · '));
  }));
}

function showQueueRun() {
  const available = !webMode && Boolean(actionQueue.status.skills?.length);
  byId('queueNative').hidden = !available;
  byId('queueWebNote').hidden = !webMode;
  byId('queueBridgeUnavailable').hidden = webMode || available || actionQueue.status.state !== 'unavailable';
  for (const id of ['queueCancel', 'queueCancelKeep']) {
    byId(id).hidden = webMode || !queueBusy();
    byId(id).disabled = queueCommandPending || ['cancelling', 'restarting'].includes(actionQueue.status.state);
  }
  const status = actionQueue.status;
  byId('queueStart').hidden = queueBusy();
  byId('queueResume').hidden = queueBusy() || !status.resumeId;
  const compatibility = {
    checking: '正在检查行动列队兼容性…',
    compatible: '游戏构建 {build} · 行动列队运行文件已通过校验',
    incompatible: status.buildChanged ? '请重启工具读取新构建。校验通过后才能执行队列。' : '游戏构建 {build} · 运行文件与当前工具不匹配，请检查工具更新或打开兼容性检查重新检测',
    unknown: '游戏构建 {build} · 暂无法确认行动列队兼容性',
    unavailable: '游戏构建 {build} · 当前只可规划队列'
  }[status.compatibility];
  const compatibilityLine = byId('queueCompatibility');
  compatibilityLine.hidden = webMode || !compatibility;
  compatibilityLine.textContent = compatibility ? t(compatibility, { build: status.build ?? '—' }) : '';
  if (!webMode) {
    const skipped = byId('queueMasterySkipped');
    skipped.hidden = !status.masterySkipped?.length;
    skipped.textContent = skipped.hidden ? '' : t('精通任务已完成，已跳过第 {steps} 步', { steps: status.masterySkipped.join(', ') });
    renderQueueHistory(status.history);
    trackQueueReport(status);
  }
  const wrongCharacter = status.resumeCharacterId && status.resumeCharacterId !== profile?.characterId;
  if (!webMode) {
    const recovery = byId('queueRecovery');
    const hint = queueRecoveryHint(status, { stale: queueStatusStale, wrongCharacter });
    const saved = status.resumeStep;
    const plan = !queueStatusStale && !wrongCharacter && !queueBusy() && status.resumeId && saved &&
      t('断点记录 · 第 {step}/{total} 步 · {goal}', { step: saved.number, total: saved.total, goal: queueGoalLabel(saved, true) });
    recovery.textContent = [plan, hint].filter(Boolean).join(' · ');
    recovery.hidden = !recovery.textContent;
  }
  byId('queueResume').textContent = t(status.state === 'game-already-open' ? '重启游戏并继续队列' : '继续上一轮挂机');
  byId('queueResume').disabled = status.compatibility === 'incompatible' || !status.resumeId || Boolean(wrongCharacter) || !!profile?.unverified || queueBusy() || queueStatusStale || queueCommandPending;
  byId('queueResume').title = t(wrongCharacter ? '请选择上一轮挂机使用的角色' :
    status.state === 'game-already-open' ? '重启游戏并继续队列' :
    status.resumeId ? '从上次中断的步骤继续' : '暂无可继续的挂机记录');
  updateQueueTotal();
  const message = queueStatusStale ? t('暂时无法读取挂机状态，正在重试。') :
    queueRunMessage(status, queuePlannedRemaining(status, actionQueue.roundForecast));
  const target = actionQueue.targets.get(status.stepKey ?? status.plan?.[status.step - 1]?.key);
  const step = !queueStatusStale && queueBusy() && status.step && status.totalSteps;
  const statusLabel = step ? t('第 {round} 轮 · 第 {step} / {total} 步', {
    round: status.round ?? 1, step: status.step, total: status.totalSteps
  }) : '';
  const notice = byId('queueStatus');
  notice.hidden = !message;
  const text = [statusLabel, target && (step || status.resumeId) && queueLabel(target), message].filter(Boolean).join(' · ');
  if (notice.textContent !== text) notice.textContent = text;
  const progress = byId('queueProgress');
  progress.hidden = !step;
  progress.setAttribute('aria-label', t('当前行动进度'));
  const goalRange = status.target - status.initial;
  const fraction = status.current != null ? (goalRange ? (status.current - status.initial) / goalRange : null) :
    !status.goalType && status.duration > 0 && status.remaining >= 0 ? 1 - status.remaining / status.duration : null;
  if (Number.isFinite(fraction)) progress.value = Math.max(0, Math.min(1, fraction));
  else progress.removeAttribute('value');
  for (const row of byId('queueSteps').rows) {
    const index = Number(row.dataset.queueIndex);
    const active = Boolean(step && status.totalSteps === actionQueue.steps.length && status.step === index + 1 &&
      actionQueue.steps[index]?.key === status.stepKey);
    row.classList.toggle('queue-current', active);
    if (active) row.setAttribute('aria-current', 'step');
    else row.removeAttribute('aria-current');
  }
}

async function pollQueueRun() {
  if (queueCommandPending || queueStatusPending) return;
  queueStatusPending = true;
  const version = queueCommandVersion;
  try {
    const status = await get('action-runner/status', { signal: AbortSignal.timeout(3000) });
    if (version !== queueCommandVersion) return;
    queueStatusStale = false;
    actionQueue.status = status;
  } catch {
    if (version !== queueCommandVersion || queueStatusStale) return;
    queueStatusStale = true;
  } finally {
    queueStatusPending = false;
  }
  // A rendering error must not be mistaken for a disconnected desktop service.
  showQueueRun();
}

function refreshActionQueue() {
  for (const option of byId('queueActions').options) {
    const access = queueAccess(actionQueue.targets.get(option.dataset.key));
    option.dataset.suggestionHint = access.description;
    option.dataset.access = access.state;
  }
  for (const row of byId('queueSteps').rows) {
    const message = row.querySelector('[data-queue-restriction]');
    if (!message) continue;
    const access = queueAccess(actionQueue.targets.get(actionQueue.steps[row.dataset.queueIndex]?.key));
    message.hidden = access.state !== 'locked';
    message.textContent = message.hidden ? '' : access.description;
    message.dataset.access = access.state;
  }
  updateQueueTotal();
}

let cancelQueueDrag;

function queueToolSlots(target) {
  return target && catalog.queueSkills?.includes(target.skill)
    ? catalog.skillToolSlots?.[target.skill] ?? [] : [];
}

function addQueueStockRow(entry = {}) {
  const rows = byId('queueEditStockRows');
  if (rows.children.length >= 20) return;
  const row = create('div', undefined, 'inputs');
  const itemLabel = create('label', t('物品'));
  const item = create('select');
  item.dataset.stockItem = '';
  item.required = true;
  item.append(new Option('—', ''), ...Object.keys(catalog.items).sort((a, b) =>
    queueItemName(a).localeCompare(queueItemName(b), uiLocale())).map(id => new Option(queueItemName(id), id)));
  item.value = entry.item ?? '';
  const countLabel = create('label', t('目标数量'));
  const value = create('input');
  value.dataset.stockValue = '';
  Object.assign(value, { type: 'number', min: 1, max: 1000000000, step: 1, required: true, value: entry.value ?? 1 });
  itemLabel.append(item);
  countLabel.append(value);
  row.append(itemLabel, countLabel, queueButton('移除', () => row.remove()));
  rows.append(row);
}

function openQueueStepEditor(step, editLoadout = false) {
  const target = actionQueue.targets.get(step.key);
  if (queueBusy() || !target) return;
  actionQueue.editing = step;
  actionQueue.editLoadout = editLoadout;
  byId('queueEditHeading').textContent = t(editLoadout ? '步骤装备与药水' : '修改结束条件');
  byId('queueEditAction').textContent = queueLabel(target);
  const fields = byId('queueEditGoalFields');
  fields.hidden = editLoadout;
  const stockEditor = byId('queueEditStock');
  stockEditor.hidden = editLoadout;
  stockEditor.open = !editLoadout && Boolean(step.skipWhenStock?.length);
  byId('queueEditStockRows').replaceChildren();
  if (!editLoadout) for (const entry of step.skipWhenStock ?? []) addQueueStockRow(entry);
  byId('queueEditLoadout').hidden = !editLoadout;
  if (editLoadout) {
    for (const field of fields.querySelectorAll('input, select')) field.disabled = true;
    renderQueueToolSlots(step, target);
    byId('queueEditSave').disabled = false;
    byId('queueEditDialog').showModal();
    return;
  }
  const select = byId('queueEditGoal');
  select.replaceChildren(...[...byId('queueGoal').options].map(option => new Option(option.text, option.value)));
  select.value = step.goal?.type ?? (step.minutes === 0 ? 'none' : 'time');
  if (!select.value) select.value = 'time';
  const goalValue = byId('queueEditGoalValue');
  goalValue.value = step.goal?.value ?? 1;
  if (step.goal?.type === 'level') goalValue.dataset.levelManual = 'true';
  else delete goalValue.dataset.levelManual;
  byId('queueEditMinutes').value = step.goal ? step.minutes ?? 0 : step.minutes || 10;
  syncQueueStepEditor();
  if (step.goal?.item && [...byId('queueEditGoalItem').options].some(option => option.value === step.goal.item)) {
    byId('queueEditGoalItem').value = step.goal.item;
    syncQueueStepEditor();
  }
  byId('queueEditDialog').showModal();
}

function renderQueueToolSlots(step, target) {
  const slots = queueToolSlots(target);
  const owned = new Set(Object.keys(profile?.stock ?? {}).filter(id => profile.stock[id] > 0));
  for (const entry of profile?.skillToolbelt?.[target.skill] ?? []) owned.add(entry.id);
  const selected = new Map(step.loadout?.map(entry => [entry.slot, entry.item]) ?? []);
  byId('queueEditToolSlots').replaceChildren(...slots.map(slot => {
    const selectedItem = selected.get(slot.id);
    const ids = [...owned].filter(id => catalog.items[id]?.skillTool?.slotType === slot.type);
    if (selectedItem && !ids.includes(selectedItem)) ids.push(selectedItem);
    ids.sort((left, right) => queueItemName(left).localeCompare(queueItemName(right), uiLocale()));
    const label = create('label', queueToolSlotName(slot.id));
    const picker = create('select');
    picker.dataset.toolSlot = slot.id;
    picker.replaceChildren(new Option(t('保持当前'), ''), new Option(t('卸下'), '-'),
      ...ids.map(id => new Option(queueItemName(id), id)));
    picker.value = selected.has(slot.id) ? selectedItem ?? '-' : '';
    label.append(picker);
    return label;
  }));
}

function syncQueueStepEditor() {
  if (actionQueue.editLoadout) return;
  const key = actionQueue.editing?.key;
  syncQueueGoalFields('queueEdit', actionQueue.targets.get(key));
  byId('queueEditSave').disabled = queueBusy() || !validQueueStep(queueStepFromForm(key ?? '', 'queueEdit'));
}

function liftQueueRow(event, row, handle, move) {
  if (cancelQueueDrag || handle.disabled || !event.isPrimary || event.button !== 0) return;
  const body = row.parentElement;
  const { pointerId } = event;
  const bounds = row.getBoundingClientRect();
  const offsetX = event.clientX - bounds.left;
  const offsetY = event.clientY - bounds.top;
  const index = Number(row.dataset.queueIndex);
  const overlay = create('table', undefined, 'production-table queue-drag-preview');
  const preview = row.cloneNode(true);
  overlay.inert = true;
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.width = bounds.width + 'px';
  const columns = overlay.createTBody();
  [...row.cells].forEach((cell, i) => {
    preview.cells[i].style.width = cell.getBoundingClientRect().width + 'px';
  });
  columns.append(preview);
  let destination = index;
  let lastY = event.clientY;
  let pointer = event;
  let frame = 0;
  function positionPreview() {
    overlay.style.transform = `translate(${pointer.clientX - offsetX}px, ${pointer.clientY - offsetY}px)`;
  }
  function positionSlot(direction) {
    const sibling = direction > 0 ? 'nextElementSibling' : 'previousElementSibling';
    for (let next = row[sibling]; next; next = row[sibling]) {
      const box = next.getBoundingClientRect();
      const middle = box.top + box.height / 2;
      if (direction * (pointer.clientY - middle) < -1) break;
      if (direction > 0) next.after(row);
      else next.before(row);
      destination += direction;
    }
  }
  function autoScroll() {
    const margin = 48;
    const { top, bottom } = body.getBoundingClientRect();
    const y = pointer.clientY;
    const delta = y < margin && top < 0 ? Math.max(-16, y - margin) :
      y > innerHeight - margin && bottom > innerHeight ? Math.min(16, y - innerHeight + margin) : 0;
    if (delta) {
      const before = scrollY;
      window.scrollBy(0, delta);
      if (scrollY !== before) positionSlot(Math.sign(delta));
    }
    frame = requestAnimationFrame(autoScroll);
  }
  function onMove(next) {
    if (next.pointerId !== pointerId) return;
    pointer = next;
    positionPreview();
    if (next.clientY !== lastY) positionSlot(Math.sign(next.clientY - lastY));
    lastY = next.clientY;
  }
  function finish(commit) {
    cancelQueueDrag = null;
    listeners.abort();
    cancelAnimationFrame(frame);
    if (body.hasPointerCapture(pointerId)) body.releasePointerCapture(pointerId);
    overlay.remove();
    row.classList.remove('queue-drag-slot');
    if (destination !== index) {
      const original = body.rows[index];
      if (destination > index) original.before(row);
      else original.after(row);
      if (commit) move(destination);
    }
  }
  const listeners = new AbortController();
  const { signal } = listeners;
  cancelQueueDrag = () => finish(false);
  body.setPointerCapture(pointerId);
  document.body.append(overlay);
  row.classList.add('queue-drag-slot');
  positionPreview();
  frame = requestAnimationFrame(autoScroll);
  body.addEventListener('pointermove', onMove, { signal });
  body.addEventListener('pointerup', next => {
    if (next.pointerId === pointerId) finish(true);
  }, { signal });
  for (const type of ['pointercancel', 'lostpointercapture']) body.addEventListener(type, next => {
    if (next.target === body && next.pointerId === pointerId) finish(false);
  }, { signal });
  document.addEventListener('keydown', next => {
    if (next.key === 'Escape') finish(false);
  }, { signal });
}

function renderActionQueue() {
  cancelQueueDrag?.();
  const { steps, targets } = actionQueue;
  byId('queueStepsWrap').hidden = !steps.length;
  byId('queueEmpty').hidden = !!steps.length;
  byId('queueClear').hidden = !steps.length;
  const body = byId('queueSteps');
  body.replaceChildren(...steps.map((step, index) => {
    const row = create('tr');
    row.setAttribute('role', 'row');
    row.dataset.queueIndex = index;
    const title = targets.has(step.key) ? queueLabel(targets.get(step.key)) : t('未知行动');
    const target = create('td', title, 'queue-step-name');
    const pick = create('input', undefined, 'queue-pick');
    pick.type = 'checkbox';
    pick.setAttribute('aria-label', t('选择第 {number} 步', { number: index + 1 }));
    pick.checked = pickedQueueSteps.has(step);
    pick.addEventListener('change', () => {
      if (pick.checked) pickedQueueSteps.add(step);
      else pickedQueueSteps.delete(step);
      renderQueueBatch();
    });
    if (step.masteryTask) {
      const badge = create('span', t(step.masteryPrep ? '精通备料' : '精通任务'), 'queue-mastery-badge');
      badge.classList.toggle('is-prep', Boolean(step.masteryPrep));
      const skill = step.masterySkill ?? targets.get(step.key)?.skill;
      const task = catalog.mastery?.[skill]?.tasks?.find(row => row.id === step.masteryTask);
      if (task) badge.title = masteryDescription(task, skill);
      target.prepend(badge);
    }
    target.prepend(pick);
    const message = create('small', '', 'production-restriction queue-restriction');
    message.dataset.queueRestriction = '';
    target.append(message);
    for (const { slot, item } of step.loadout ?? []) {
      target.append(create('small', t('{slot} · {item}', { slot: queueToolSlotName(slot), item: item ? queueItemName(item) : t('卸下') }), 'queue-restriction muted'));
    }
    const edit = create('button', queueGoalLabel(step), 'queue-goal-button');
    edit.type = 'button';
    edit.addEventListener('click', () => openQueueStepEditor(step));
    edit.dataset.unavailable = String(!targets.has(step.key));
    edit.title = t('修改结束条件');
    edit.setAttribute('aria-label', t('修改第 {number} 步的结束条件', { number: index + 1 }));
    const condition = create('td', undefined, 'queue-step-goal');
    condition.append(edit);
    const duration = create('input');
    Object.assign(duration, { type: 'number', min: step.goal ? 0 : 1, max: maxQueueMinutes, step: 1,
      required: true, value: step.minutes ?? '' });
    duration.setAttribute('aria-label', t('第 {number} 步的挂机分钟数', { number: index + 1 }));
    duration.addEventListener('input', () => {
      if (queueBusy()) return;
      step.minutes = duration.validity.valid ? duration.valueAsNumber : null;
      saveActionQueue();
    });
    const time = create('td', undefined, 'queue-duration');
    if (step.minutes !== 0) {
      const caption = create('span', t('挂机时长（分钟）'), 'queue-card-caption muted');
      caption.setAttribute('aria-hidden', 'true');
      time.append(caption, duration);
    } else {
      time.append(create('span', '—', 'muted queue-no-limit'));
    }
    const estimate = create('small', '', 'queue-eta');
    const controls = create('td', undefined, 'queue-row-controls');
    if (queueToolSlots(targets.get(step.key)).length) {
      const gear = queueButton('步骤装备与药水', () => openQueueStepEditor(step, true));
      gear.className = 'queue-loadout';
      gear.title = t('步骤装备与药水');
      gear.setAttribute('aria-label', gear.title);
      gear.dataset.configured = String(Boolean(step.loadout?.length));
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('aria-hidden', 'true');
      const shape = document.createElementNS(icon.namespaceURI, 'path');
      shape.setAttribute('d', 'm8 4-5 3 2 5 3-1v9h8v-9l3 1 2-5-5-3c-1 3-7 3-8 0Z');
      icon.append(shape);
      gear.replaceChildren(icon);
      controls.append(gear);
    }
    const handle = create('button', '☰', 'queue-handle');
    handle.type = 'button';
    handle.title = t('拖动排序，也可使用上下方向键');
    handle.setAttribute('aria-label', handle.title);
    handle.disabled = steps.length < 2;
    const move = destination => {
      if (queueBusy() || !steps[destination] || destination === index) return;
      steps.splice(destination, 0, steps.splice(index, 1)[0]);
      saveActionQueue();
      renderActionQueue();
      body.rows[destination]?.querySelector('.queue-handle')?.focus();
    };
    handle.addEventListener('keydown', event => {
      if (cancelQueueDrag || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      move(index + (event.key === 'ArrowUp' ? -1 : 1));
    });
    handle.addEventListener('pointerdown', event => liftQueueRow(event, row, handle, move));
    const remove = queueButton('移除', () => {
      if (queueBusy()) return;
      steps.splice(index, 1);
      saveActionQueue();
      renderActionQueue();
      (body.rows[Math.min(index, steps.length - 1)]?.querySelector('.queue-remove') ?? byId('queueAction')).focus();
    });
    remove.className = 'queue-remove';
    remove.title = t('移除');
    remove.setAttribute('aria-label', remove.title);
    remove.textContent = '×';
    controls.append(handle, remove);
    const estimatedTime = create('td', undefined, 'queue-step-estimate');
    const timeCaption = create('span', t('预计耗时'), 'queue-card-caption muted');
    timeCaption.setAttribute('aria-hidden', 'true');
    estimatedTime.append(timeCaption, estimate);
    row.append(target, condition, time, estimatedTime, controls);
    for (const cell of row.cells) cell.setAttribute('role', 'cell');
    return row;
  }));
  refreshActionQueue();
  showQueueRun();
}

function localizeQueueTargets(category = byId('queueCategory').value) {
  const showQuests = byId('queueQuestActions').checked;
  const input = byId('queueAction');
  const previous = [...byId('queueActions').options].find(option => option.value === input.value)?.dataset.key;
  const targets = [...actionQueue.targets].filter(([, target]) =>
    target.skill === byId('queueSkill').value && (showQuests || !target.questOnly));
  const categories = new Map(targets.map(([, target]) => [target.category ?? 'other', queueArea(target)]));
  const ordered = orderedActionCategories(categories, catalog, byId('queueSkill').value,
    questOnlyCategories(targets.map(([, target]) => [target.category ?? 'other', target.questOnly])));
  const groupOrder = new Map(ordered.map(([id], index) => [id, index]));
  const select = byId('queueCategory');
  select.replaceChildren(new Option(t('全部分类'), 'all'), ...ordered.map(([id, label]) => new Option(label, id)));
  select.value = categories.has(category) ? category : 'all';
  const options = localizedSuggestions(targets
    .filter(([, target]) => select.value === 'all' || (target.category ?? 'other') === select.value)
    .sort(([, a], [, b]) => groupOrder.get(a.category ?? 'other') - groupOrder.get(b.category ?? 'other')).map(([key, target]) => ({
    key, name: queueLabel(target, select.value), aliases: [target.id, gameName(target.action),
      ...(target.skill === 'Woodcutting' && target.id === 'YewTree' ? ['紫杉树', '紫杉樹'] : []),
      ...Object.values(target.action.names ?? {}), ...Object.values(target.areaNames ?? {})]
  })));
  byId('queueActions').replaceChildren(...options);
  const selected = options.find(option => option.dataset.key === previous);
  input.value = selected?.value ?? '';
  input.setCustomValidity('');
  refreshActionQueue();
}

function localizeActionQueue(skill = byId('queueSkill').value, category = byId('queueCategory').value) {
  const select = byId('queueSkill');
  const available = new Set([...actionQueue.targets.values()].map(target => target.skill));
  const skills = [...new Set(['Combat', ...Object.keys(catalog.xpSkills), ...available])].filter(id => available.has(id));
  select.replaceChildren(...skills.map(id => new Option(queueSkillLabel(id), id)));
  if (skills.includes(skill)) select.value = skill;
  renderQueueLibrary();
  localizeQueueTargets(category);
  renderActionQueue();
}

let queueSnapshot;
let queueSession;
let lastQueueReport;

function recordQueueSnapshot(data) {
  queueSnapshot = data;
  if (queueSession?.ended && data.characterId === queueSession.before.characterId &&
      Date.parse(data.date) >= queueSession.ended) finishQueueReport(data);
  if (queueSession && data.characterId === queueSession.before.characterId) queueSession.latest = data;
  if (lastQueueReport) renderQueueReport(data.characterId);
}

function trackQueueReport(status) {
  if (queueStatusStale) return;
  if (queueSession?.ended && queueBusy()) {
    lastQueueReport.expired = true;
    queueSession = undefined;
    renderQueueReport(queueSnapshot?.characterId);
  }
  if (queueSession && status.runStartedAt && queueSession.runStartedAt &&
      status.runStartedAt !== queueSession.runStartedAt) queueSession = undefined;
  if (!queueSession && status.state === 'running' && queueSnapshot?.characterId &&
      status.characterId === queueSnapshot.characterId) {
    const before = queueSnapshot;
    const audit = { newItems: new Set(), xp: 0 };
    const plan = status.plan ?? actionQueue.steps;
    const forecast = queueForecast(plan, { ...profile, ...before }, catalog, actionQueue.targets, audit);
    const started = status.runStartedAt ?? Date.now() - (status.stepElapsed ?? 0);
    const partial = Date.parse(before.date) > started;
    const complete = !partial && status.step === 1 && status.round === 1 && !status.resuming && plan.length &&
      forecast.every(row => !row.blocked && !row.uncertain && Number.isFinite(row.seconds));
    queueSession = { before, latest: before, started, partial, runStartedAt: status.runStartedAt, audit: complete ? audit : null,
      steps: plan.length,
      seconds: forecast.reduce((total, row) => total + (row.seconds ?? 0), 0) };
  }
  if (!queueSession || queueBusy() || queueSession.ended) return;
  const session = queueSession;
  session.ended = Date.now();
  session.state = status.state;
  session.finished = status.state === 'completed' ? session.steps : Math.max(0, (status.step ?? 1) - 1);
  if (status.state !== 'completed' || status.round !== 1) session.audit = null;
  finishQueueReport(session.latest);
  void loadProfile(true);
  setTimeout(() => {
    if (queueSession === session) {
      queueSession = undefined;
      lastQueueReport.expired = true;
      renderQueueReport(queueSnapshot?.characterId);
    }
  }, 60000);
}

function finishQueueReport(after) {
  const session = queueSession;
  const pending = !(Date.parse(after.date) >= session.ended);
  lastQueueReport = { ...session, after, pending };
  if (!pending) queueSession = undefined;
  renderQueueReport(queueSnapshot?.characterId);
}

function renderQueueReport(id) {
  const panel = byId('queueReport');
  const { before, after, started, ended, state, audit, seconds, pending } = lastQueueReport;
  panel.hidden = before.characterId !== id;
  if (panel.hidden) return;
  const elapsed = Math.max(0, ended - started) / 1000;
  const observed = lastQueueReport.partial ? (ended - Date.parse(before.date)) / 1000 : elapsed;
  const compared = pending ? null : audit;
  const summary = [t(state === 'completed' ? '队列已完成' : '队列已停止'), formatXpDuration(elapsed / 3600),
    t('完成 {count} / {total} 步', { count: lastQueueReport.finished, total: lastQueueReport.steps }),
    lastQueueReport.partial && t('中途开始记录，收益仅统计首次读取存档之后的变化'),
    pending && t(lastQueueReport.expired ? '未读到结束后的存档，数据仅供参考' : '等待新存档，暂显示最近一次读取的数据'),
    compared && elapsed > 0 && seconds > 0 && t('实测耗时为预估的 {ratio}%', { ratio: decimals.format(elapsed / seconds * 100) })];
  byId('queueReportInfo').textContent = summary.filter(Boolean).join(' · ');
  const rows = [];
  function add(name, actual, expected) {
    const delta = actual - expected;
    const rate = (amount, duration) => Number.isFinite(amount) && duration > 0 ? decimals.format(amount * 3600 / duration) : '—';
    rows.push([name, Number.isFinite(expected) ? fullNumber(Math.round(expected)) : '—', fullNumber(Math.round(actual)),
      Number.isFinite(delta) ? (Math.round(delta) > 0 ? '+' : '') + fullNumber(Math.round(delta)) : '—',
      !pending && Number.isFinite(delta) && expected ? decimals.format(100 * delta / Math.abs(expected)) + '%' : '—',
      rate(expected, seconds), pending ? '—' : rate(actual, observed)]);
  }
  const gold = actor => actor.currencies?.GoldPieces ?? 0;
  const xp = actor => Object.values(actor.skillXp ?? {}).reduce((sum, value) => sum + value, 0);
  add(t('金币'), gold(after) - gold(before), compared?.gold - gold(before));
  add(t('经验总计'), xp(after) - xp(before), compared?.xp);
  for (const item of new Set([...Object.keys(before.stock), ...Object.keys(after.stock), ...Object.keys(compared?.stock ?? {})])) {
    const balance = before.stock[item] ?? 0;
    const actual = (after.stock[item] ?? 0) - balance;
    const expected = compared?.stock ? (compared.stock[item] ?? 0) - balance : undefined;
    if (actual || Math.round(expected)) {
      const link = create('a', queueItemName(item));
      link.href = itemLookupHash(item);
      add(link, actual, expected);
    }
  }
  byId('queueReportRows').replaceChildren(comparisonTable(['项目', '预计变化', '存档变化', '偏差', '偏差率', '预估／小时', '实测／小时'], rows));
}

function renderQueueBatch() {
  const size = actionQueue.steps.length;
  const count = byId('queueSteps').querySelectorAll('.queue-pick:checked').length;
  const all = byId('queuePickAll');
  byId('queueBatch').hidden = queueBusy() || (!size && !actionQueue.undo);
  all.disabled = !size;
  all.checked = size > 0 && size === count;
  all.indeterminate = count > 0 && count < size;
  byId('queueDuplicate').disabled = !count || size + count > maxQueueSteps;
  byId('queueRemoveSelected').disabled = !count;
  byId('queueUndo').disabled = !actionQueue.undo;
  byId('queuePicked').textContent = size + count > maxQueueSteps ? t('队列最多可添加 200 步。') :
    count ? t('已选 {count} 步', { count }) : '';
}

function initQueueBatch() {
  byId('queuePickAll').addEventListener('change', event => {
    pickedQueueSteps = new WeakSet(event.target.checked ? actionQueue.steps : []);
    for (const pick of byId('queueSteps').querySelectorAll('.queue-pick')) pick.checked = event.target.checked;
    renderQueueBatch();
  });
  function edit(mode) {
    if (queueBusy()) return;
    const steps = actionQueue.steps;
    const selected = steps.filter(step => pickedQueueSteps.has(step));
    if (mode === 'undo' && actionQueue.undo) steps.splice(0, steps.length, ...JSON.parse(actionQueue.undo));
    else if (!selected.length) return;
    else if (mode === 'copy' && steps.length + selected.length <= maxQueueSteps) steps.push(...structuredClone(selected));
    else if (mode === 'remove') {
      for (let index = steps.length - 1; index >= 0; index--) {
        if (pickedQueueSteps.has(steps[index])) steps.splice(index, 1);
      }
    } else return;
    pickedQueueSteps = new WeakSet();
    saveActionQueue();
    if (mode === 'undo') actionQueue.undo = undefined;
    renderActionQueue();
  }
  byId('queueDuplicate').onclick = () => edit('copy');
  byId('queueRemoveSelected').onclick = () => edit('remove');
  byId('queueUndo').onclick = () => edit('undo');
  byId('queueFree').addEventListener('input', updateQueueTotal);
  byId('queueRepair').onclick = () => {
    if (queueBusy()) return;
    const note = byId('queueRepairNote');
    const plan = repairQueueMaterials(actionQueue.steps, profile);
    if (plan.steps) {
      actionQueue.steps.splice(0, actionQueue.steps.length, ...plan.steps);
      saveActionQueue();
      renderActionQueue();
    }
    note.textContent = plan.message;
    note.hidden = false;
  };
}

function repairQueueMaterials(original, character) {
  const steps = [...original];
  const seen = new Map();
  const failed = { message: t('无法自动补齐全部缺口，请展开开工检查，手动处理后重试') };
  // Always recheck the full draft. A production step may consume stock reserved for another step.
  for (let pass = 0; pass <= maxQueueSteps - original.length; pass++) {
    const audit = { newItems: new Set(), xp: 0 };
    const forecast = queueForecast(steps, character, catalog, actionQueue.targets, audit);
    const index = forecast.findIndex(row => row.blocked);
    if (index < 0) {
      const count = steps.length - original.length;
      const partial = forecast.some(row => !row.skipped && (row.uncertain || row.reason));
      return { steps, message: t(partial ? '已插入 {count} 个备料步骤，仍有步骤无法确认，请检查' :
        '已插入 {count} 个备料步骤，可撤销', { count }) };
    }
    const shortages = forecast[index].missing;
    const actor = audit.shortageActor;
    if (!actor || !shortages?.length || shortages.some(row => row.currency || !(row.missing > 0))) return failed;
    const shopping = new Map(shortages.map(row => [row.id, Math.ceil(actor.stock[row.id] ?? 0) + row.missing]));
    const signature = JSON.stringify([steps[index].key, shortages.map(row => [row.id, row.missing, actor.stock[row.id]])]);
    if (seen.get(steps[index]) === signature) return failed;
    seen.set(steps[index], signature);
    const plan = planProduction(catalog, actor, productionView.index, null, 0, true, productionCycle,
      { shopping, allowPurchases: false });
    if (plan.missing.length) return failed;
    const extra = productionQueueSteps(plan, false);
    if (!extra.length || extra.some(step => !validQueueStep(step) ||
        !catalog.queueSkills?.includes(actionQueue.targets.get(step.key)?.skill))) return failed;
    if (steps.length + extra.length > maxQueueSteps) return { message: t('队列最多可添加 200 步。') };
    steps.splice(index, 0, ...extra);
  }
  return failed;
}

function renderQueuePlanning(busy, steps, forecast) {
  const panel = byId('queuePlanning');
  panel.hidden = busy || !profile?.characterId || !steps.length;
  if (panel.hidden) return;
  const input = byId('queueFree');
  if (input.dataset.character !== profile.characterId) {
    input.dataset.character = profile.characterId;
    input.value = '';
  }
  const count = actionQueue.audit.newItems.size;
  const warning = byId('queueCapacity');
  const short = input.checkValidity() && input.valueAsNumber < count;
  warning.classList.toggle('production-restriction', short);
  warning.textContent = [short && t('仓库空位可能不足'), t('预计新增最多 {count} 种物品', { count }),
    forecast.some(row => row.blocked || row.uncertain || row.seconds == null) && t('仅统计可预估的步骤')].filter(Boolean).join(' · ');
  byId('queueRepair').hidden = !forecast.some(row => row.missing?.some(item => !item.currency && item.missing > 0));
}

function initActionQueue(catalog) {
  actionQueue.targets = queueTargets(catalog);
  initQueueBatch();
  const oldAgilityKeys = new Map();
  for (const [key, target] of actionQueue.targets) {
    const oldKey = 'Agility:' + target.id;
    if (target.skill === 'Agility' && !oldAgilityKeys.has(oldKey)) oldAgilityKeys.set(oldKey, key);
  }
  const readSteps = steps => Array.isArray(steps) ? steps.slice(0, maxQueueSteps).filter(step =>
    typeof step?.key === 'string' && (step.minutes === null || validQueueMinutes(step.minutes)))
    .map(({ key, minutes, goal, loadout, skipWhenStock, masteryTask, masterySkill, masteryPrep }) => ({
      ...(typeof masteryTask === 'string' && /^[\w-]{1,120}$/.test(masteryTask) && {
        masteryTask, ...(typeof masterySkill === 'string' && /^[\w-]{1,64}$/.test(masterySkill) && { masterySkill }),
        ...(masteryPrep === true && { masteryPrep })
      }),
      key: actionQueue.targets.has(key) ? key : oldAgilityKeys.get(key) ?? key, minutes, ...(goal && { goal }),
      ...(skipWhenStock && validQueueStock(skipWhenStock) && { skipWhenStock }),
      ...(Array.isArray(loadout) && { loadout: loadout.slice(0, 32).filter(row =>
        typeof row?.slot === 'string' && (row.item === null || typeof row.item === 'string')) }) })) : [];
  let library;
  try {
    library = JSON.parse(byId('queueLibrary').value);
  } catch { /* Older installations have one draft. */ }
  const loaded = Array.isArray(library?.queues) ? library.queues.slice(0, maxSavedQueues) : [];
  const ids = new Set();
  for (const row of loaded) {
    if (typeof row?.id !== 'string' || !row.id || ids.has(row.id)) continue;
    ids.add(row.id);
    actionQueue.queues.push({ id: row.id, name: typeof row.name === 'string' ? row.name.slice(0, 40) : '',
      repeat: row.repeat === true, steps: readSteps(row.steps) });
  }
  if (!actionQueue.queues.length) {
    let draft;
    try { draft = JSON.parse(byId('queueDraft').value); } catch { /* Empty draft. */ }
    actionQueue.queues.push({ id: 'initial', name: byId('queueName').value,
      repeat: byId('queueRepeat').checked, steps: readSteps(draft) });
  }
  selectSavedQueue(actionQueue.queues.find(row => row.id === library?.selected) ?? actionQueue.queues[0]);
  localizeActionQueue(preferences.fields?.queueSkill, preferences.fields?.queueCategory);
  byId('queueSelect').addEventListener('change', event => {
    if (queueBusy()) return;
    const queue = actionQueue.queues.find(row => row.id === event.currentTarget.value);
    if (queue) selectSavedQueue(queue);
  });
  byId('queueCreate').addEventListener('click', () => {
    if (queueBusy() || actionQueue.queues.length >= maxSavedQueues) return;
    let index = actionQueue.queues.length + 1;
    while (actionQueue.queues.some(row => row.id === 'queue-' + index)) index++;
    const queue = { id: 'queue-' + index, name: '', repeat: false, steps: [] };
    actionQueue.queues.push(queue);
    selectSavedQueue(queue);
    byId('queueName').focus();
  });
  byId('queueDelete').addEventListener('click', () => {
    if (queueBusy()) return;
    const index = actionQueue.queues.findIndex(queue => queue.id === actionQueue.selected);
    if (index < 0) return;
    const queue = actionQueue.queues[index];
    const name = queue.name || t('队列 {number}', { number: index + 1 });
    if (!window.confirm(t('删除队列「{name}」？', { name }))) return;
    actionQueue.queues.splice(index, 1);
    if (!actionQueue.queues.length) actionQueue.queues.push({ id: 'initial', name: '', repeat: false, steps: [] });
    selectSavedQueue(actionQueue.queues[Math.min(index, actionQueue.queues.length - 1)]);
    byId('queueSelect').focus();
  });
  byId('queueName').addEventListener('input', saveActionQueue);
  byId('queueRepeat').addEventListener('change', () => {
    saveActionQueue();
    renderActionQueue();
  });
  byId('queueClear').addEventListener('click', () => {
    if (queueBusy()) return;
    actionQueue.steps.length = 0;
    saveActionQueue();
    renderActionQueue();
    byId('queueAction').focus();
  });
  byId('queueSkill').addEventListener('change', () => {
    delete byId('queueGoalValue').dataset.levelManual;
    localizeQueueTargets('all');
  });
  byId('queueCategory').addEventListener('change', () => localizeQueueTargets());
  byId('queueQuestActions').addEventListener('change', () => localizeQueueTargets());
  byId('queueMinutes').addEventListener('input', updateQueueTotal);
  for (const prefix of ['queue', 'queueEdit']) {
    byId(prefix + 'GoalValue').addEventListener('input', event => {
      if (byId(prefix + 'Goal').value === 'level') event.target.dataset.levelManual = 'true';
    });
  }
  for (const id of ['queueGoal', 'queueGoalItem', 'queueGoalValue']) byId(id).addEventListener('input', updateQueueTotal);
  const input = byId('queueAction');
  input.addEventListener('input', () => {
    input.setCustomValidity('');
    updateQueueTotal();
  });
  byId('queueAdd').addEventListener('submit', async event => {
    event.preventDefault();
    if (queueBusy()) return;
    const key = selectedQueueTarget();
    if (!key) {
      input.setCustomValidity(t('请从搜索结果中选择一个行动。'));
      input.reportValidity();
      return;
    }
    const step = queueStepFromForm(key);
    if (!validQueueStep(step)) return;
    if (actionQueue.steps.length >= maxQueueSteps) {
      queueStatus('队列最多可添加 200 步。');
      return;
    }
    actionQueue.steps.push(step);
    input.value = '';
    delete byId('queueGoalValue').dataset.levelManual;
    input.focus();
    saveActionQueue();
    renderActionQueue();
  });
  const editor = byId('queueEditDialog');
  byId('queueEditStockAdd').addEventListener('click', () => addQueueStockRow());
  byId('queueEditCancel').addEventListener('click', () => editor.close());
  byId('queueEditForm').addEventListener('input', syncQueueStepEditor);
  byId('queueEditForm').addEventListener('submit', event => {
    event.preventDefault();
    const index = actionQueue.steps.indexOf(actionQueue.editing);
    if (queueBusy() || index < 0) return;
    let step;
    if (actionQueue.editLoadout) {
      step = { ...actionQueue.editing };
      const loadout = [...byId('queueEditToolSlots').querySelectorAll('select')].filter(select => select.value)
        .map(select => ({ slot: select.dataset.toolSlot, item: select.value === '-' ? null : select.value }));
      if (loadout.length) step.loadout = loadout;
      else delete step.loadout;
    } else {
      step = queueStepFromForm(actionQueue.editing.key, 'queueEdit');
      if (!validQueueStep(step)) return;
      if (actionQueue.editing.loadout) step.loadout = actionQueue.editing.loadout;
      const conditions = [...byId('queueEditStockRows').children].map(row => ({
        item: row.querySelector('[data-stock-item]').value,
        value: row.querySelector('[data-stock-value]').valueAsNumber
      }));
      if (conditions.length && validQueueStock(conditions)) step.skipWhenStock = conditions;
    }
    if (actionQueue.editing.masteryTask) {
      const { masteryTask, masterySkill, masteryPrep } = actionQueue.editing;
      Object.assign(step, { masteryTask, masterySkill, masteryPrep });
    }
    if (pickedQueueSteps.has(actionQueue.editing)) pickedQueueSteps.add(step);
    actionQueue.steps[index] = step;
    editor.close();
    saveActionQueue();
    renderActionQueue();
    byId('queueSteps').rows[index]?.querySelector(actionQueue.editLoadout ? '.queue-loadout' : '.queue-goal-button')?.focus();
  });
  if (webMode) return;
  const fallback = byId('queueFallbackAction');
  const updateFallbackChoices = () => {
    const previous = fallback.value;
    const candidates = [...actionQueue.targets.values()].filter(target =>
      !target.questOnly && queueCanRun({ key: target.action.id, minutes: 0 }) && queueAccess(target).state === 'unlocked');
    fallback.replaceChildren(new Option(t('无备用行动'), ''),
      ...candidates.map(target => new Option(queueLabel(target), target.action.id)));
    if (candidates.some(target => target.action.id === previous)) fallback.value = previous;
  };
  updateFallbackChoices();
  fallback.addEventListener('focus', updateFallbackChoices);
  byId('queueStart').addEventListener('click', () => {
    const steps = actionQueue.steps;
    const repeat = steps.length > 0 && byId('queueRepeat').checked;
    if (steps.length && !repeat && fallback.value) {
      if (steps.length >= maxQueueSteps) {
        alert(t('队列最多可添加 200 步。'));
        return;
      }
      void startQueue([...steps, { key: fallback.value, minutes: 0 }], false);
    } else void startQueue(steps.length ? steps : [queueStepFromForm()], repeat);
  });
  byId('queueCancel').addEventListener('click', () => {
    if (queueBusy() && !queueCommandPending) void sendQueueCommand('cancel');
  });
  byId('queueCancelKeep').addEventListener('click', () => {
    if (queueBusy() && !queueCommandPending) void sendQueueCommand('cancel-keep');
  });
  byId('queueResume').addEventListener('click', () => {
    if (!byId('queueResume').disabled && profile?.characterId) {
      const restartGame = actionQueue.status.state === 'game-already-open';
      if (restartGame && !confirm(t('让游戏正常退出，再由工具启动并继续队列？'))) return;
      void sendQueueCommand('resume', { resumeId: actionQueue.status.resumeId, characterId: profile.characterId,
        ...(restartGame && { restartGame }) });
    }
  });
  if (!byId('queuePage').hidden) void pollQueueRun();
  setInterval(() => { if (!byId('queuePage').hidden || queueBusy()) void pollQueueRun(); }, 700);
}

async function startQueue(steps, repeat) {
  if (queueBusy() || queueStatusStale || !steps.length || !steps.every(queueCanRun)) return;
  const warning = queueForecast(steps, profile, catalog, actionQueue.targets).findIndex(estimate => estimate.blocked);
  if (warning >= 0 && !confirm(t('开工检查预计第 {step} 步会中断。仍要开始吗？', { step: warning + 1 }))) return;
  actionQueue.status = { state: 'switching', skills: actionQueue.status.skills, step: 1, plan: steps };
  await sendQueueCommand('start', { steps, character: profile.name, characterId: profile.characterId, repeat });
  return true;
}

async function sendQueueCommand(command, payload) {
  queueCommandVersion++;
  queueCommandPending = true;
  showQueueRun();
  try {
    const status = await queueRequest(command, payload);
    actionQueue.status = Array.isArray(status.skills) ? status : { ...actionQueue.status, ...status };
    queueStatusStale = false;
  } catch {
    // The command may have reached the runner. Let its next status determine whether editing is safe.
    queueStatusStale = true;
  } finally {
    queueCommandPending = false;
  }
  showQueueRun();
}
