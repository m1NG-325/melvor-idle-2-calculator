const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function recommend(stock) {
  const ctx = vm.createContext({ stock, setTimeout, performance, catalog: {},
    trainingEquipment: () => ({ options: new Map(), owned: {} }),
    trainingRequirementsMet: groups => !groups.includes('locked'),
    combatAttributes: (_, actor, target, area) => ({
      perHour: actor.combat.speed * area.rate, currentHp: 100, maxHp: 100,
      enemy: { maxHit: actor.combat.maxHit, turnsPerKill: 1, damagePerTurn: 0 }
    })
  });
  vm.runInContext(fs.readFileSync(require.resolve('../combat.js'), 'utf8'), ctx);
  return vm.runInContext(`
    combatView = { items: {} };
    combatSupplies = stage => ({ entries: [{ id: 'Ammo', available: stock, perHour: stage.killsPerHour }] });
    combatGearSeeds = function* () {
      yield { speed: 200, maxHit: 100, equipment: [{ slot: 'Weapon', id: 'unsafe' }] };
      yield { speed: 80, maxHit: 10, equipment: [{ slot: 'Weapon', id: 'safe' }] };
    };
    findSlayerGear({ combat: { speed: 40, maxHit: 10, equipment: [] } },
      { gold: 1, drops: [], areas: [{ rate: 10, requirements: ['locked'] }, { rate: 1 }, { rate: 2 }] },
      20, () => true)
  `, ctx);
}

test('Slayer selects the fastest survivable unlocked route with sufficient supplies', async () => {
  const { result } = await recommend(20);
  assert.equal(result.area.rate, 2);
  assert.equal(result.actor.combat.speed, 80);
  assert.equal(result.estimate.activeHours, 0.125);
  assert.equal(result.estimate.kills, 20);
});

test('Slayer rejects a loadout that runs out of ammo one kill short', async () => {
  assert.equal((await recommend(19)).result, undefined);
});
