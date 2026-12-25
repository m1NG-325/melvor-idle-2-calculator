const test = require('node:test');
const assert = require('node:assert/strict');
const { indexProduction, planProduction } = require('../production.js');
const { productionCycle } = require('../rank.js');

function fixture() {
  const mine = (id, seconds) => ({
    id: 'Mining:' + id, recipe: id, skill: 'Mining', kind: 'Mining', cash: 0, baseXp: 5,
    seconds, steps: 1, requirementGroups: [], costs: [], currencyCosts: [],
    ore: [id, 1, 1], rewards: [['rare', 1, 0.1]]
  });
  const actions = [mine('copper', 1), mine('dragon', 2)];
  const catalog = { actions, xpActions: actions, items: { copper: { price: 1 }, dragon: { price: 10 }, rare: { price: 500 } } };
  const actor = { levels: { Mining: 99 }, stock: {}, currencies: {} };
  const plan = options => planProduction(catalog, actor, indexProduction(catalog), 'rare', 1, true, productionCycle, options);
  return { actor, actions, plan, catalog };
}

test('shopping and quantity plans value other products per hour, without selling reserved drops', () => {
  const { actor, plan } = fixture();
  const shopping = new Map([['rare', 2]]);
  actor.stock.rare = 1;
  const selected = plan({ shopping, allowPurchases: false });
  assert.equal(selected.steps[0].action.id, 'Mining:dragon');
  assert.equal(selected.steps[0].cycles, 10);
  assert.equal(plan({ targetQuantity: 2 })[0].steps[0].action.id, 'Mining:dragon');
  assert.equal(plan({ targetQuantity: 2, keptItems: new Set(['dragon']) })[0].steps[0].action.id, 'Mining:copper');
  assert.equal(plan({ targetQuantity: 2, focus: 'xp' })[0].steps[0].action.id, 'Mining:copper');
  actor.excluded = ['Mining:dragon'];
  assert.equal(plan({ shopping }).steps[0].action.id, 'Mining:copper');
});

test('timed plans only break profit ties with unsold drops and do not add them to GP', () => {
  const { actions, plan } = fixture();
  assert.equal(plan({})[0].steps[0].action.id, 'Mining:copper');
  actions[1].seconds = 1;
  const result = plan({})[0];
  assert.equal(result.steps[0].action.id, 'Mining:dragon');
  assert.equal(result.byproductSales, 0);
  assert.equal(result.net, result.quantity * 500);
});

test('nested ingredients use the same bonus choice and preserve the final recipe', () => {
  const { catalog, actions, actor } = fixture();
  actor.levels.Crafting = 50;
  catalog.items.bag = { price: 100 };
  actions.push({ id: 'Crafting:bag', recipe: 'bag', kind: 'Artisan', skill: 'Crafting', seconds: 10, steps: 1,
    baseXp: 2, cash: 0, requirementGroups: [], costs: [['rare', 2]], currencyCosts: [], rewards: [['bag', 1, 1]] });
  const [result] = planProduction(catalog, actor, indexProduction(catalog), 'bag', 0, false, productionCycle, {targetQuantity: 1});
  assert.deepEqual(result.steps.map(step => step.action.id), ['Mining:dragon', 'Crafting:bag']);
});
