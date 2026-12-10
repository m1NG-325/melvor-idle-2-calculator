const assert = require('node:assert/strict');
const test = require('node:test');
const { combatAttributes } = require('../combat-model.js');

// A sword that always hits for a fixed amount, against an enemy with the given health, Ward and Armour.
const player = (stat, value) => ({ LocalContext: { Component: { Entity: 'MelvorBase:Combat', Component: 'Player' } },
  Stat: { Name: stat }, Value: value });
function attacksPerKill({ hp, ward, armour = 0, hit = 100, pattern = false, damagePerSecond = 0, healingPerSecond = 0 }) {
  const items = { Sword: { weapon: { Type: 'MelvorBase:Sword', DamageType: 'MelvorBase:Normal' },
    stats: { Stats: [{ Stat: 'MelvorBase:Interval', Value: 1000 }] },
    bonuses: [player('FlatMaxHit', hit - 22), player('MinHitBasedOnMaxHit', 1), player('FlatHitChance', 1)],
    ...(pattern && { attacks: [{ chance: 1, hits: [{ count: 1, damage: [{ type: 'normal' }] }] }] }) } };
  const model = { items, weaponTypes: { Sword: { stances: ['Stab'] } },
    stances: { Stab: { style: 'Melee', accuracy: 'Acc', evasion: 'Eva', bonuses: [] } },
    styles: { Melee: { MaxHitFormula: { Type: 'MelvorBase:StrengthBonus', Data: { Levels: [], StrengthBonusStat: 'Str' } },
      AttackIntervalStat: 'Interval', MaxHitpointsLevel: 'Hitpoints', EvasionLevels: [], AccuracyRatingLevels: [] } },
    prayers: {}, sets: [], savedBonuses: { ShopPurchase: {}, AstrologyNode: {}, Pet: {} }, triangle: [],
    attributes: { Interval: {}, Str: {}, Acc: {}, Eva: {} } };
  const character = { levels: { Hitpoints: 10 }, stock: {}, combat: { equipment: [{ slot: 'Weapon', id: 'Sword', quantity: 1 }] } };
  const target = { stances: [['Stab']], levels: { Hitpoints: hp / 10 },
    stats: { Stats: [{ Stat: 'MelvorBase:MaximumWard', Value: ward }, { Stat: 'MelvorBase:Armour', Value: armour }] } };
  return combatAttributes(model, character, target, null, {}, {},
    { forecast: damagePerSecond || healingPerSecond ?
      { enemyDamagePerMs: damagePerSecond / 1000, enemyHealingPerMs: healingPerSecond / 1000 } : undefined }).attacksPerKill;
}

test('Ward slows kills by scaling damage until it breaks, and never counts as extra health', () => {
  assert.equal(attacksPerKill({ hp: 600, ward: 0 }), 6);
  // 100 Ward costs about 50 extra hits of rising damage before the 6 full hits.
  const warded = attacksPerKill({ hp: 600, ward: 100 });
  assert(warded > 6 && warded < 600 / 100 + 100, 'attacks per kill: ' + warded);
});

test('a target that dies before its Ward breaks takes the hits needed at each Ward level', () => {
  // Hits deal 1, 1, 2, 3, 4… as the Ward drops, so 10 health needs about five hits.
  const attacks = attacksPerKill({ hp: 10, ward: 100 });
  assert(attacks >= 4.5 && attacks <= 5, 'attacks per kill: ' + attacks);
});

test('damage over time adds to the whole-encounter rate instead of counting the Ward phase twice', () => {
  const plain = attacksPerKill({ hp: 1000, ward: 16 });
  const withDot = attacksPerKill({ hp: 1000, ward: 16, damagePerSecond: 1 });
  assert(withDot < plain && withDot > plain * 0.9, plain + ' vs ' + withDot);
});

test('pattern attacks apply Ward before Armour, like ordinary attacks', () => {
  const ordinary = attacksPerKill({ hp: 600, ward: 100, armour: 90 });
  const pattern = attacksPerKill({ hp: 600, ward: 100, armour: 90, pattern: true });
  assert.equal(attacksPerKill({ hp: 600, ward: 0, armour: 90, pattern: true }), attacksPerKill({ hp: 600, ward: 0, armour: 90 }));
  assert(Math.abs(pattern - ordinary) / ordinary < 0.02, ordinary + ' vs ' + pattern);
});

test('healing only has to be outpaced after the Ward breaks', () => {
  // 100-damage hits each second against 20 HP/s of healing: slow while the Ward is up, 80 HP/s after it breaks.
  const healed = attacksPerKill({ hp: 600, ward: 100, healingPerSecond: 20 });
  const plain = attacksPerKill({ hp: 600, ward: 100 });
  assert(healed > plain && Number.isFinite(healed), plain + ' vs ' + healed);
  // Healing faster than the hits after the Ward breaks can never be outpaced.
  assert.equal(attacksPerKill({ hp: 600, ward: 100, healingPerSecond: 150 }), null);
});

test('damage over time shortens fights that end before the Ward breaks, with patterns too', () => {
  for (const pattern of [false, true]) {
    const plain = attacksPerKill({ hp: 600, ward: 100, pattern });
    const withDot = attacksPerKill({ hp: 600, ward: 100, pattern, damagePerSecond: 100 });
    assert(withDot < plain * 0.75, pattern + ': ' + plain + ' vs ' + withDot);
  }
});

test('a small health remainder after the Ward still dies to a full hit, even against healing', () => {
  // 100-damage hits against 300 HP / 10 Ward and 20 HP/s healing leave about 20 HP after the Ward breaks.
  const attacks = attacksPerKill({ hp: 300, ward: 10, healingPerSecond: 20 });
  assert(Number.isFinite(attacks) && attacks > 3 && attacks < 30, 'attacks per kill: ' + attacks);
});
