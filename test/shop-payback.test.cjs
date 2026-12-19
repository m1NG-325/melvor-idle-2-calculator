const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function shopContext(catalog) {
  const context = vm.createContext({ catalog });
  for (const file of ['rank.js', 'quests.js', 'shop.js']) {
    vm.runInContext(fs.readFileSync(require.resolve('../' + file), 'utf8'), context, { filename: file });
  }
  return context;
}

test('payback ranks only unlocked recipes affected by the selected upgrade and preserves the profile', () => {
  const catalog = {
    actions: ['Dock', 'River', 'Cliff', 'Locked'].map((recipe, i) => ({
      id: recipe, recipe, skill: 'Fishing', requirementGroups: [[{ type: 'Level', skill: 'Fishing', level: i + 1 }]]
    })),
    shopModifiers: { reel: ['River', 'Cliff', 'Locked'].map(recipe => ({ skill: 'Fishing', recipe })) }
  };
  const context = shopContext(catalog);
  context.evaluate = (action, actor) => ({
    activeNetPerHour: 100 + (actor.purchases.reel || 0) * (action.recipe === 'Cliff' ? 20 : 5),
    activeXpPerHour: 25
  });
  const actor = { levels: { Fishing: 3 }, purchases: {} };
  const upgrade = { id: 'reel', costs: [{ type: 'currency', id: 'GoldPieces', quantity: 100 }] };
  const { results } = context.shopPaybackOptions(upgrade, actor);
  assert.deepEqual(Array.from(results, row => [row.action.id, row.payback]), [['Cliff', 5], ['River', 20]]);
  assert.deepEqual(actor.purchases, {});
  upgrade.costs[0].id = 'SlayerCoins';
  assert.equal(context.shopPaybackOptions(upgrade, actor).results[0].payback, Infinity);
});

test('obtainable materials include stock and unlocked manual drops, and check container origins', () => {
  const { shopRowObtainable } = shopContext({ questGuide: { sources: {
    manual: [{ kind: 'drop', skill: 'Combat', requirementGroups: [[{ type: 'Level', skill: 'Slayer', level: 8 }]] }],
    ring: [{ kind: 'open', container: 'chest' }],
    loop: [{ kind: 'open', container: 'loop' }]
  } } });
  const actor = { levels: { Slayer: 7 }, stock: { bar: 104 } };
  const available = id => shopRowObtainable({ type: 'item', id, total: 100 }, false, actor);
  assert.equal(available('bar'), true);
  assert.equal(available('manual'), false);
  assert.equal(available('ring'), false);
  assert.equal(available('loop'), false);
  actor.stock.chest = 1;
  assert.equal(available('ring'), true);
  const purchase = { remaining: 1, upgrade: { costs: ['bar', 'manual'].map(id => ({ id, type: 'item', quantity: 100 })) } };
  assert.equal(shopRowObtainable(purchase, true, actor), false);
  actor.levels.Slayer++;
  assert.equal(shopRowObtainable(purchase, true, actor), true);
});
