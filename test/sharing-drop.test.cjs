const assert = require('node:assert/strict');
const test = require('node:test');
const { encodeQueueShare, decodeQueueShare, bankLayoutCode } = require('../sharing.js');
const { inspectBankLayoutCode } = require('../sharing.js');
const { deflateSync } = require('node:zlib');
const { combatDropProbability, killsForDropProbability, chanceForDropQuantity, rollsForDropQuantity } = require('../drop-chance.js');

test('queue sharing preserves conditions without exposing queue or character information', () => {
  const step = {
    key: 'Smithing:RuneBar', minutes: 10, goal: { type: 'recipes', value: 25 },
    loadout: [{ slot: 'Utility', item: null }],
    skipWhenStock: [{ item: 'RuneBar', value: 40 }]
  };
  const code = encodeQueueShare({
    id: 'private-queue', characterId: 'private-character', name: '私人队列',
    repeat: true, steps: [{ ...step, account: 'private-account' }]
  });
  assert.match(code, /^M2Q1:[\w-]+$/);
  assert.deepEqual(decodeQueueShare(code), { repeat: true, steps: [step] });
  const { loadout, ...withoutLoadout } = step;
  assert.deepEqual(decodeQueueShare(encodeQueueShare({ repeat: true, steps: [step] }, { includeLoadout: false })),
    { repeat: true, steps: [withoutLoadout] });
  assert.throws(() => decodeQueueShare(code.replace('M2Q1', 'M2Q2')));
  assert.throws(() => decodeQueueShare('M2Q1:A'));
  assert.throws(() => encodeQueueShare({ repeat: false, steps: [{ ...step, minutes: -1 }] }));
  assert.throws(() => encodeQueueShare({ repeat: false, steps: [{ ...step, goal: { type: 'level', value: 121 } }] }));
});

test('bank layout sharing passes through supported native code characters', () => {
  assert.equal(bankLayoutCode(' dGVzdA==\n'), 'dGVzdA==');
  assert.equal(bankLayoutCode('ABCD-1234'), 'ABCD-1234');
  assert.equal(bankLayoutCode('<a>'), '');
  assert.equal(bankLayoutCode('A'.repeat(131073)), '');
});

test('native bank layouts preview names, tabs and positions and reject damaged payloads', async () => {
  const layout = { Version: 1, DisplayName: '矿石与配方', BankTabsInOrder: [{ Label: '开采' }, { Label: '装备' }],
    ItemsInOrder: [{ Id: 'TinOre', BankTabIndex: 0 }] };
  const packed = deflateSync(JSON.stringify(layout));
  const code = packed.toString('base64');
  assert.deepEqual(await inspectBankLayoutCode(code), { name: '矿石与配方', itemCount: 1, tabs: ['开采', '装备'] });
  assert.equal(await inspectBankLayoutCode('CLOUD-EXAMPLE'), null);
  await assert.rejects(inspectBankLayoutCode(packed.subarray(0, -4).toString('base64')));
  await assert.rejects(inspectBankLayoutCode(deflateSync(' '.repeat(1024 * 1024 + 1)).toString('base64')));
});

test('drop probability handles guaranteed drops, tiny rates and complete kills', () => {
  assert.equal(combatDropProbability(1, 0), 0);
  assert.equal(combatDropProbability(1, 1), 1);
  assert.equal(combatDropProbability(0.5, 2), 0.75);
  assert.equal(combatDropProbability(0.5, 1.5), undefined);
  assert.equal(killsForDropProbability(1, 0.90), 1);
  assert.equal(killsForDropProbability(0.5, 0.90), 4);
  const kills = killsForDropProbability(1e-8, 0.90);
  assert(combatDropProbability(1e-8, kills) >= 0.90);
  assert(combatDropProbability(1e-8, kills - 1) < 0.90);
});

test('exact probability thresholds do not cost an extra roll or overflow safe counts', () => {
  assert.equal(killsForDropProbability(.25, .578125), 3);
  assert.equal(killsForDropProbability(.3, .51), 2);
  assert.equal(killsForDropProbability(1e-20, .95), undefined);
});

test('fair drops reach exactly 50% after an odd number of trials', () => {
  for (let quantity = 1; quantity <= 100; quantity++) {
    const rolls = 2 * quantity - 1;
    assert.equal(chanceForDropQuantity(0.5, rolls, quantity), 0.5);
    assert.equal(rollsForDropQuantity(0.5, 0.5, quantity), rolls);
  }
  const huge = rollsForDropQuantity(3e-16, 0.5, 2);
  assert.ok(Number.isSafeInteger(huge) && huge > 2 ** 52);
  assert.equal(rollsForDropQuantity(1e-20, 0.5, 2), undefined);
});

test('drop probability matches independent success-count recursion', () => {
  for (const p of [.001, .01, .05, .1, .2, .3, .5, .8, .9, .99, 1]) {
    const mass = [1, ...Array(100).fill(0)];
    for (let n = 1; n <= 100; n++) {
      for (let k = n; k >= 0; k--) mass[k] = mass[k] * (1 - p) + (mass[k - 1] ?? 0) * p;
      let expected = 0;
      for (let k = n; k > 0; k--) {
        expected += mass[k];
        assert.ok(Math.abs(chanceForDropQuantity(p, n, k) - expected) < 1e-10);
      }
    }
  }
});

test('multi-drop estimates retain minute probabilities and find the first qualifying roll count', () => {
  const p = 1e-8;
  for (const [rolls, expected] of [[3, p ** 3], [4, 4 * p ** 3 * (1 - p) + p ** 4]]) {
    assert.ok(Math.abs(chanceForDropQuantity(p, rolls, 3) / expected - 1) < 1e-12);
  }
  assert.equal(rollsForDropQuantity(0.5, 0.5, 2), 3);
  const rolls = rollsForDropQuantity(0.00001, 0.95, 100);
  assert.ok(chanceForDropQuantity(0.00001, rolls, 100) >= 0.95);
  assert.ok(chanceForDropQuantity(0.00001, rolls - 1, 100) < 0.95);
});
