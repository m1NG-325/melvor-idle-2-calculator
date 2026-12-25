const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function choose(rows, random = true) {
  const catalog = { xpActions: rows.map(([recipe, seconds, profit, locked]) => ({
    id: 'Mining:' + recipe, recipe, skill: 'Mining', outputItems: ['Geode'], seconds, profit, locked
  })), queueSkills: ['Mining'] };
  const context = vm.createContext({
    catalog,
    productionCycle: action => ({
      seconds: action.seconds, inputs: [], durationForCycles: n => n * action.seconds,
      drops: [{ id: 'Geode', quantity: random ? 0.1 : 1, source: 'hit', random }]
    }),
    evaluate(action, actor, settingsCatalog, settings) {
      assert(random);
      assert(settings.keptDrops.has('Geode'));
      return { netPerHour: action.profit };
    }
  });
  for (const name of ['action-queue', 'mastery']) {
    vm.runInContext(fs.readFileSync(require.resolve('../' + name + '.js'), 'utf8'), context);
  }
  return vm.runInContext(`
    queueAccess = ({action}) => ({state: action.locked ? 'locked' : 'unlocked'});
    for (const action of catalog.xpActions) actionQueue.targets.set(action.id, { skill: 'Mining', action });
    planMasteryTask({kind:'ItemStatistic', target:{item:'Geode',value:15}}, 'Mining', {progress:13}, {});
  `, context);
}

test('rare mastery goals prefer hourly profit, keep the target, and skip locked actions', () => {
  const plan = choose([['Copper', 1, 100], ['Dragonite', 2, 300], ['Locked', 1, 500, true]]);
  assert.equal(plan.steps[0].key, 'Mining:Dragonite');
  assert.equal(plan.steps[0].goal.value, 2);
  assert.equal(plan.steps[0].goal.item, 'Geode');
  assert.equal(plan.seconds, 40);
  assert.equal(plan.profitPerHour, 300);
});

test('equal profits favor faster drops and guaranteed products still prioritize time', () => {
  assert.equal(choose([['Slow', 2, 50], ['Fast', 1, 50]]).action.recipe, 'Fast');
  assert.equal(choose([['Slow', 2, 100], ['Fast', 1, 50]], false).action.recipe, 'Fast');
});
