const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

test('mastery shares ingredients across tasks and can prepare from scratch without changing the save', () => {
  const mine = { id: 'Mining:ore', skill: 'Mining', recipe: 'ore', kind: 'Mining', cash: 0,
    seconds: 2, baseXp: 1, steps: 1, costs: [], currencyCosts: [], requirementGroups: [],
    rewards: [], ore: ['ore', 1, 1], outputItems: ['ore'] };
  const craft = { id: 'Smithing:bar', skill: 'Smithing', recipe: 'bar', outputItems: ['bar'] };
  const catalog = { actions: [mine], xpActions: [mine, craft], queueSkills: ['Mining', 'Smithing'],
    items: { ore: { price: 1 }, bar: { price: 5 } } };
  const context = vm.createContext({ catalog, productionCycle(action, ...args) {
    if (action === mine) return require('../rank.js').productionCycle(action, ...args);
    return { seconds: 1, durationForCycles: n => n, inputs: [{ id: 'ore', qty: 1 }],
      inputRequired: (qty, n) => qty * n, drops: [{ id: 'bar', quantity: 1 }] };
  } });
  for (const file of ['action-queue', 'production', 'mastery']) {
    vm.runInContext(fs.readFileSync(require.resolve('../' + file + '.js'), 'utf8'), context);
  }
  const plan = vm.runInContext(`
    queueAccess = () => ({ state: 'unlocked' });
    productionView = { index: indexProduction(catalog) };
    for (const action of catalog.xpActions) actionQueue.targets.set(action.id, { skill: action.skill, action });
    const task = { id: 'MakeBars', kind: 'ItemStatistic', target: { item: 'bar', value: 100 } };
    const save = { levels: { Mining: 99, Smithing: 99 }, stock: { ore: 50, bar: 500 } };
    const run = actor => planMasteryTask(task, 'Smithing', {}, actor);
    const actor = masteryActor(save);
    const first = run(actor);
    spendMasteryPlan(actor, first);
    ({ first, second: run(actor), fresh: run(masteryActor(save, false)), save });
  `, context);
  assert.equal(plan.first.steps[0].masteryPrep, true);
  assert.equal(plan.first.steps[0].masterySkill, 'Smithing');
  assert.equal(plan.first.steps.at(-1).masteryPrep, undefined);
  assert(plan.first.steps.every(step => step.masteryTask === 'MakeBars'));
  const need = plan.first.shopping.get('ore');
  assert.equal(plan.first.materials.steps[0].cycles, need - 50);
  assert.equal(plan.second.materials.steps[0].cycles, need);
  assert.equal(plan.fresh.materials.steps[0].cycles, need);
  assert.equal(plan.first.steps[0].goal.type, 'owned');
  assert.equal(plan.fresh.steps[0].goal.type, 'item');
  assert.equal(plan.fresh.steps[0].skipWhenStock, undefined);
  assert.equal(plan.first.steps.at(-1).goal.value, 100);
  assert.equal(plan.save.stock.ore, 50);
});
