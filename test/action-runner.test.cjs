const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { createActionRunner } = require('../action-runner.cjs');
const { createGameBridge, prepareLinkedGame, directQueueSkills } = require('../game-bridge.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('queue falls back to a temporary copy only for link failures', async () => {
  const { stageForQueue } = require('../game-bridge.cjs');
  const signal = new AbortController().signal;
  const failures = [];
  const result = await stageForQueue('game', signal, (_, info) => failures.push(info.method), async (_, opts) => {
    if (failures.length < 2) throw Object.assign(new Error(), { code: failures.length ? 'EPERM' : 'EXDEV' });
    assert.equal(opts.root, os.tmpdir());
    return 'ready';
  });
  assert.deepEqual(failures, ['hardlink', 'symlink']);
  assert.equal(result, 'ready');
  let attempts = 0;
  await assert.rejects(stageForQueue('game', signal, () => {}, async () => {
    attempts++;
    throw new Error('bridge-override-conflict');
  }), /bridge-override-conflict/);
  assert.equal(attempts, 1);
});

const targets = new Map([
  ['Woodcutting:YewTree', { skill: 'Woodcutting', target: 'MelvorBase:YewTree' }],
  ['Fishing:ShallowPools', { skill: 'Fishing', target: 'MelvorBase:ShallowPools' }]
]);
const steps = [...targets.keys()].map(key => ({ key, minutes: 10 }));

test('a running queue permits Slayer reads for its own character but blocks preset and gear changes', async () => {
  let finish;
  const id = 'a'.repeat(32);
  const runner = createActionRunner({ connected: () => true, connect: async () => {}, async send(op) {
    if (op === 'slayer-probe') return '{"task":"Golbin","reason":"missing"}';
    return op === 'start' ? 'started' : 'completed';
  } }, targets, { wait: () => new Promise(resolve => { finish = resolve; }) });
  runner.start([steps[0]], 'Player', false, id);
  await turn();
  assert.equal((await runner.slayerPreset(id)).preset.task, 'Golbin');
  await assert.rejects(runner.slayerPreset('b'.repeat(32)), /busy/);
  await assert.rejects(runner.slayerPreset(id, 'A'.repeat(64)), /busy/);
  await assert.rejects(runner.equipCombat([], id), /busy/);
  finish();
  await turn();
  assert.equal(runner.status().state, 'completed');
});

test('Slayer presets require a connected game, serialize with queues and reject malformed swaps', async () => {
  let online = false;
  const calls = [];
  const runner = createActionRunner({ connected: () => online, send: async (op, payload) => {
    calls.push([op, payload.characterId, payload.token]);
    return op === 'slayer-probe' ? '{"reason":"matched"}' : 'changed';
  } }, targets);
  const id = 'a'.repeat(32), token = 'B'.repeat(64);
  assert.equal((await runner.slayerPreset(id)).state, 'game-closed');
  online = true;
  await assert.rejects(runner.slayerPreset(id, 'bad'), /invalid-queue/);
  const probe = runner.slayerPreset(id);
  assert.throws(() => runner.start(steps, 'Test'), /busy/);
  assert.equal((await probe).preset.reason, 'matched');
  assert.equal((await runner.slayerPreset(id, token)).state, 'changed');
  assert.deepEqual(calls, [['slayer-probe', id, undefined], ['slayer-swap', id, token]]);
});

test('equipping validates the loadout, waits for the selected save and blocks queue starts while pending', async () => {
  const requests = [];
  const runner = createActionRunner({ connect: async () => {}, send: async (name, payload) => {
    requests.push({ name, payload });
    return requests.length === 1 ? 'character-loading' : 'equipped';
  } }, targets, { items: { IronSword: {} }, wait: async () => {} });
  const id = '1'.repeat(32);
  await assert.rejects(runner.equipCombat([{ slot: 'Weapon', id: 'MissingItem', quantity: 1 }], id), /invalid-queue/);
  const equipment = [{ slot: 'Weapon', id: 'IronSword', quantity: 1 }];
  const result = runner.equipCombat(equipment, id, 'hash');
  assert.throws(() => runner.start(steps, 'Player', false), /busy/);
  assert.equal(await result, 'equipped');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].name, 'equip-combat');
  assert.equal(requests[0].payload.characterId, id);
  assert.deepEqual(requests[0].payload.equipment, equipment);
  assert.equal(requests[0].payload.lease, requests[1].payload.lease);
  assert.equal(runner.active(), false);
});

test('a queue blocked by an independently opened game can resume after an explicit restart', async () => {
  const calls = [];
  const runner = createActionRunner({
    async connect() { throw new Error('game-already-open'); },
    async restart() { calls.push('restart'); },
    async send(operation) { calls.push(operation); return operation === 'start' ? 'started' : 'completed'; }
  }, targets, { wait: async () => {} });
  runner.start(steps.slice(0, 1), 'Player', false);
  await turn();
  assert.equal(runner.status().state, 'game-already-open');
  assert.deepEqual(calls, []);
  runner.resume(runner.status().resumeId, undefined, true);
  await turn();
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(calls, ['restart', 'start', 'inspect']);
});

test('a blocked game restart preserves the exact checkpoint and allows a manual retry', async () => {
  for (const reason of ['restart-timeout', 'restart-unverified', 'restart-window', 'restart-multiple', 'unexpected']) {
    let opened = true;
    const calls = [];
    const runner = createActionRunner({
      async connect() { if (opened) throw new Error('game-already-open'); },
      async restart() { throw new Error(reason); },
      async send(operation) { calls.push(operation); return operation === 'start' ? 'started' : 'completed'; }
    }, targets, { wait: async () => {} });
    runner.start(steps.slice(0, 1), 'Player', false);
    await turn();
    const { resumeId } = runner.status();
    runner.resume(resumeId, undefined, true);
    assert.equal(runner.status().state, 'restarting');
    await turn();
    assert.equal(runner.status().state, reason === 'unexpected' ? 'restart-failed' : reason);
    assert.equal(runner.status().resumeId, resumeId);
    assert.deepEqual(calls, []);
    opened = false;
    runner.resume(resumeId);
    await turn();
    assert.equal(runner.status().state, 'completed');
    assert.deepEqual(calls, ['start', 'inspect']);
  }
});

test('a stopped queue can be resumed after restarting the tool and uses the current save', async () => {
  const characterId = '1'.repeat(32);
  let disk;
  const options = {
    resolveCharacter: id => id === characterId ? { name: 'Player', saveHash: 'fresh-save' } : undefined,
    loadCheckpoint: () => disk && JSON.parse(disk),
    saveCheckpoint: value => { disk = value && JSON.stringify(value); }
  };
  let waitCalls = 0;
  const first = createActionRunner({ connect: async () => {}, send: async operation =>
    operation === 'start' ? 'started' : operation === 'stop' ? 'stopped' : 'running:275000' }, targets, {
    ...options, wait: async (_ms, _value, { signal }) => {
      if (++waitCalls > 1) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  });
  first.start(steps.slice(0, 1), 'Player', false, characterId, 'prior-save');
  await turn();
  first.cancel();
  await turn();
  assert.equal(first.status().state, 'cancelled');
  assert.equal(JSON.parse(disk).step.minutes, 5);
  assert(!disk.includes('prior-save'));
  const calls = [];
  const second = createActionRunner({ connect: async () => {}, send: async (operation, details) => {
    if (operation !== 'start') return 'completed';
    calls.push(details);
    return 'started';
  } }, targets, { ...options, wait: async () => {} });
  assert.equal(second.status().state, 'resume-available');
  assert.equal(second.status(true).resumeStep.minutes, 5);
  assert.equal(second.status(true).resumeStep.number, 1);
  assert.throws(() => second.resume(second.status().resumeId, '2'.repeat(32)), /character-mismatch/);
  second.resume(second.status().resumeId, characterId);
  await turn();
  assert.equal(calls[0].minutes, 5);
  assert.equal(calls[0].saveHash, 'fresh-save');
  assert.equal(second.status().state, 'completed');
  assert.equal(disk, undefined);
});

test('transient failures on start and inspection retry under the original lease', async () => {
  const leases = [];
  const retries = [];
  let starts = 0;
  let inspections = 0;
  const bridge = {
    connect: async () => {},
    connected: () => true,
    async send(operation, { lease }) {
      leases.push(lease);
      if (operation === 'start') {
        if (++starts === 1) throw new Error('bridge-unavailable');
        return 'started';
      }
      assert.equal(operation, 'inspect');
      if (++inspections === 1) throw Object.assign(new Error(), { code: 'EBUSY' });
      return 'completed';
    }
  };
  const runner = createActionRunner(bridge, targets, {
    wait: async () => {}, report: (event, data) => { if (event === 'queue_connection_retry') retries.push(data.operation); }
  });
  runner.start(steps.slice(0, 1), 'Player', false);
  await turn();
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(retries, ['start', 'inspect']);
  assert.equal(new Set(leases).size, 1);
});

test('queue loadouts preserve unequip and reject a tool in the wrong slot', async () => {
  const started = [];
  const bridge = { connect: async () => {}, send: async (operation, data) => {
    if (operation !== 'start') return 'completed';
    started.push(data.loadout);
    return 'started';
  } };
  const runner = createActionRunner(bridge, targets, {
    wait: async () => {},
    toolSlots: { Woodcutting: [{ id: 'Tool', type: 'Axe' }, { id: 'Potion', type: 'Potion' }] },
    items: { TreeAxe: { skillTool: { slotType: 'Axe' } } }
  });
  assert.throws(() => runner.start([{ ...steps[0], loadout: [{ slot: 'Potion', item: 'TreeAxe' }] }], 'Player', false), /invalid-queue/);
  const loadout = [{ slot: 'Potion', item: null }, { slot: 'Tool', item: 'TreeAxe' }];
  runner.start([{ ...steps[0], loadout }], 'Player', false);
  await turn();
  assert.deepEqual(started, [loadout]);
});

test('a blocked queue resumes at the failed step and rejects a stale checkpoint', async () => {
  const attempted = [];
  const bridge = { connect: async () => {}, send: async (operation, { target }) => {
    if (operation === 'inspect') return 'completed';
    attempted.push(target);
    return attempted.length === 2 ? 'materials' : 'started';
  } };
  const runner = createActionRunner(bridge, targets, { wait: async () => {} });
  runner.start(steps, 'Player', false);
  await turn();
  assert.equal(runner.status().state, 'materials');
  assert.equal(runner.status().step, 2);
  const { resumeId } = runner.status();
  assert.throws(() => runner.resume('stale'), /queue-changed/);
  runner.resume(resumeId);
  await turn();
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(attempted, ['MelvorBase:YewTree', 'MelvorBase:ShallowPools', 'MelvorBase:ShallowPools']);
});

test('the game bridge rejects an unrecognized assembly even when its size matches', async t => {
  const game = await fs.mkdtemp(path.join(os.tmpdir(), 'melvor-bridge-runtime-test-'));
  t.after(() => fs.rm(game, { recursive: true, force: true }));
  const runtime = path.join(game, 'data_GamesByMalcs.Melvor2_windows_x86_64');
  await fs.mkdir(runtime);
  const assembly = path.join(runtime, 'GamesByMalcs.Melvor2.dll');
  await fs.writeFile(assembly, Buffer.alloc(11732368));

  await assert.rejects(createGameBridge(game).connect(new AbortController().signal), { message: 'bridge-build' });
});

test('the runner waits for the selected character, then starts and stops each action by ID', async () => {
  const commands = [];
  const waited = [];
  const bridge = {
    connect: async () => {},
    send: async (operation, params) => {
      commands.push([operation, params]);
      if (commands.length === 1) return 'character-mismatch';
      if (commands.length === 2) return 'character-loading';
      return operation === 'start' ? 'started' : 'completed';
    }
  };
  const runner = createActionRunner(bridge, targets, { wait: async duration => waited.push(duration) });
  assert.throws(() => runner.start([{ key: 'Ranching:Chicken', minutes: 10 }], 'Player', false), /invalid-queue/);
  runner.start(steps, 'Player', false);
  await turn();
  assert.deepEqual(commands.map(([operation, { target, character }]) => [operation, target, character]), [
    ['start', 'MelvorBase:YewTree', 'Player'], ['start', 'MelvorBase:YewTree', 'Player'],
    ['start', 'MelvorBase:YewTree', 'Player'], ['inspect', undefined, undefined],
    ['start', 'MelvorBase:ShallowPools', 'Player'], ['inspect', undefined, undefined]
  ]);
  assert.deepEqual(waited, [2000, 2000, 1500, 1500]);
  assert.equal(runner.status().state, 'completed');
});

for (const [options, expectedKeep] of [[undefined, undefined], [{ keepAction: true }, true]]) {
  test(expectedKeep ? 'explicitly keeping an action releases its lease without stopping it' :
    'cancelling stops only the owned action after the game confirms the stop', async () => {
    let activeLease;
    const commands = [];
    const bridge = {
      connect: async () => {},
      send: async (operation, { lease, keep }, signal) => {
        signal.throwIfAborted();
        commands.push(operation);
        if (operation === 'start') {
          activeLease = lease;
          return 'started';
        }
        assert.equal(operation, 'stop');
        assert.equal(lease, activeLease);
        assert.equal(keep, expectedKeep);
        activeLease = null;
        return 'stopped';
      }
    };
    const runner = createActionRunner(bridge, targets);
    runner.start(steps, 'Player', false);
    await turn();
    runner.cancel(options);
    await turn();
    assert.deepEqual(commands, ['start', 'stop']);
    assert.equal(activeLease, null);
    assert.equal(runner.status().state, 'cancelled');
  });
}

test('restarting drains the current queue and blocks another queue until the game reconnects', async () => {
  const calls = [];
  let finishRestart;
  const runner = createActionRunner({
    connect: async () => {},
    send: async operation => {
      calls.push(operation);
      return operation === 'start' ? 'started' : 'stopped';
    },
    restart: () => {
      calls.push('restart');
      return new Promise(resolve => { finishRestart = resolve; });
    }
  }, targets);
  runner.start(steps, 'Player', false);
  await turn();
  runner.restart();
  assert.equal(runner.status().state, 'restarting');
  assert.throws(() => runner.restart(), /busy/);
  assert.throws(() => runner.start(steps, 'Player', false), /busy/);
  await turn();
  assert.deepEqual(calls, ['start', 'stop', 'restart']);
  finishRestart();
  await turn();
  assert.equal(runner.status().state, 'game-restarted');
});

test('loading times out before the next start and retains the selected save fingerprint', async () => {
  let clock = 0;
  const requests = [];
  const runner = createActionRunner({
    connect: async () => {},
    send: async (operation, params) => {
      requests.push({ operation, saveHash: params.saveHash });
      return 'character-loading';
    }
  }, targets, { now: () => clock, characterTimeout: 3000, wait: async ms => { clock += ms; } });
  const saveHash = 'c'.repeat(64);
  runner.start(steps, 'Player', false, 'a'.repeat(32), saveHash);
  await turn();
  assert.equal(runner.status().state, 'character-timeout');
  assert.equal(runner.active(), false);
  assert.deepEqual(requests, [{ operation: 'start', saveHash }, { operation: 'start', saveHash }]);
});

test('remaining and elapsed time come from the game and stay visible while it is paused', async () => {
  const replies = ['started', 'paused:550000@50000', 'running:540000@60000', 'completed', 'locked'];
  const snapshots = [];
  const bridge = { connect: async () => {}, send: async () => replies.shift() };
  const runner = createActionRunner(bridge, targets, {
    wait: async () => snapshots.push(runner.status())
  });
  runner.start(steps, 'Player', false);
  await turn();
  assert.deepEqual(snapshots.map(({ state, step, remaining }) => [state, step, remaining]), [
    ['running', 1, 600000], ['paused', 1, 550000], ['running', 1, 540000]
  ]);
  assert.deepEqual(snapshots.map(({ stepElapsed }) => stepElapsed), [0, 50000, 60000]);
  assert.equal(runner.status().state, 'locked');
  assert.equal(replies.length, 0);
});

test('a truly paused game retries the same queue step once processing resumes', async () => {
  const replies = ['paused', 'started', 'running:590000', 'completed'];
  const requests = [];
  const snapshots = [];
  const runner = createActionRunner({
    connect: async () => {},
    send: async (operation, payload) => {
      requests.push([operation, payload.lease]);
      return replies.shift();
    }
  }, targets, { wait: async () => snapshots.push(runner.status().state) });
  runner.start([steps[0]], 'Player', false);
  await turn();
  assert.deepEqual(snapshots, ['paused', 'running', 'running']);
  assert.deepEqual(requests.map(([operation]) => operation), ['start', 'start', 'inspect', 'inspect']);
  assert.equal(new Set(requests.map(([, lease]) => lease)).size, 1);
  assert.equal(runner.status().state, 'completed');
});

test('goal mode validates the expected product and stops at the time limit', async () => {
  const targets = new Map([['Woodcutting:YewTree',
    { skill: 'Woodcutting', target: 'MelvorBase:YewTree', items: ['YewLog'] }]]);
  const snapshots = [];
  const commands = [];
  const bridge = { connect: async () => {}, send: async (operation, payload) => {
    commands.push({ operation, payload });
    return operation === 'start' ? 'started' : commands.length === 2 ? 'running:540000:4:8' : 'goal-timeout';
  } };
  const runner = createActionRunner(bridge, targets, { wait: async () => snapshots.push(runner.status()) });
  const step = { ...steps[0], goal: { type: 'item', item: 'YewLog', value: 8 } };
  assert.throws(() => runner.start([{ ...step, goal: { ...step.goal, item: 'OakLog' } }], 'Player'), /invalid-queue/);
  runner.start([step], 'Player', true);
  await turn();
  assert.deepEqual(commands[0].payload.goal, step.goal);
  assert.equal(snapshots.at(-1).current, 4);
  assert.equal(snapshots.at(-1).estimatedRemaining, 60000);
  assert.equal(snapshots.at(-1).initial, 0);
  assert.equal(snapshots.at(-1).round, 1);
  assert.equal(snapshots.at(-1).totalSteps, 1);
  assert.equal(snapshots.at(-1).stepKey, step.key);
  assert.deepEqual(commands.map(row => row.operation), ['start', 'inspect', 'inspect']);
  assert.equal(runner.status().state, 'goal-timeout');
});

test('queue accepts crafting, stock and spending goals, including zero remaining', async () => {
  const key = 'Smithing:CopperBar';
  const targets = new Map([[key, { skill: 'Smithing', target: 'MelvorBase:CopperBar',
    crafting: true, items: ['CopperBar'], materials: ['CopperOre'] }]]);
  const sent = [];
  const runner = createActionRunner({ connect: async () => {}, send: async (operation, payload) => {
    if (operation === 'start') sent.push(payload);
    return operation === 'start' ? 'started' : 'completed';
  } }, targets, { wait: async () => {} });
  const goals = [{ type: 'recipes', value: 2 }, { type: 'owned', item: 'CopperBar', value: 12 },
    { type: 'spent', item: 'CopperOre', value: 2 }, { type: 'remaining', item: 'CopperOre', value: 0 }];
  assert.throws(() => runner.start([{ key, minutes: 1, goal: { type: 'spent', item: 'CopperBar', value: 4 } }],
    'Player', false), /invalid-queue/);
  runner.start([...goals.map(goal => ({ key, minutes: 1, goal })), { key, minutes: 0 }], 'Player', false);
  await turn();
  assert.deepEqual(sent.map(row => row.goal), [...goals, undefined]);
  assert.equal(sent.at(-1).minutes, 0);
  assert.equal(runner.status().state, 'completed');
});

test('a fishing completion goal waits for the game counter before advancing', async () => {
  const fishing = 'Fishing:ShallowPools';
  const replies = ['started', 'running:-1:130:150', 'running:-1:149:150', 'completed', 'started', 'completed'];
  const starts = [];
  const samples = [];
  const runner = createActionRunner({ connect: async () => {}, send: async (operation, payload) => {
    if (operation === 'start') starts.push(payload);
    return replies.shift();
  } }, targets, { wait: async () => {
    const current = runner.status();
    if (current.stepKey === fishing && current.current !== undefined) samples.push([current.current, starts.length]);
  } });
  runner.start([{ key: fishing, minutes: 0, goal: { type: 'recipes', value: 150 } }, steps[0]], 'Player', false);
  await turn();
  assert.deepEqual(starts[0].goal, { type: 'recipes', value: 150 });
  assert.deepEqual(samples, [[130, 1], [149, 1]]);
  assert.equal(starts[1].skill, 'Woodcutting');
  assert.equal(runner.status().state, 'completed');
});

test('a completed product target advances to the next condition and uses a new lease', async () => {
  const chicken = 'Hunting:WildChicken';
  const bar = 'Smithing:AdamantiteBar';
  assert(directQueueSkills.includes('Hunting'));
  const targets = new Map([
    [chicken, { skill: 'Hunting', target: 'MelvorBase:WildChicken', items: ['RawChicken'] }],
    [bar, { skill: 'Smithing', target: 'MelvorBase:AdamantiteBar', crafting: true, materials: ['AdamantiteOre'] }]
  ]);
  const replies = ['started', 'running:595000:2:3', 'completed', 'completed'];
  const requests = [];
  const progress = [];
  const runner = createActionRunner({ connect: async () => {}, send: async (operation, request) => {
    requests.push({ operation, request });
    return replies.shift();
  } }, targets, { wait: async () => progress.push(runner.status()) });
  runner.start([
    { key: chicken, minutes: 0, goal: { type: 'item', item: 'RawChicken', value: 3 } },
    { key: bar, minutes: 10, goal: { type: 'remaining', item: 'AdamantiteOre', value: 1946 } }
  ], 'Player', false);
  await turn();
  assert.equal(progress.at(-1).current, 2);
  assert.equal(progress.at(-1).target, 3);
  assert.deepEqual(requests.map(({ operation }) => operation), ['start', 'inspect', 'inspect', 'start']);
  assert.equal(requests[0].request.minutes, 0);
  assert.equal(requests[0].request.skill, 'Hunting');
  assert.equal(requests[0].request.target, 'MelvorBase:WildChicken');
  assert.notEqual(requests[0].request.lease, requests.at(-1).request.lease);
  assert.equal(runner.status().state, 'completed');
});

test('a game-side unlock failure or manual action change stops the queue', async () => {
  for (const [replies, state] of [[['locked'], 'locked'], [['started', 'action-changed'], 'action-changed'],
    [['goal-product-unavailable'], 'goal-product-unavailable'], [['started', 'goal-product-unavailable'], 'goal-product-unavailable']]) {
    const bridge = {
      connect: async () => {},
      send: async () => {
        assert(replies.length > 0);
        return replies.shift();
      }
    };
    const runner = createActionRunner(bridge, targets, { wait: async () => {} });
    runner.start(steps, 'Player', true);
    await turn();
    assert.equal(runner.status().state, state);
    assert.equal(replies.length, 0);
  }
});

test('the managed runtime is staged with the first-party assembly without changing installed settings', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'melvor-bridge-fixture-'));
  const game = path.join(root, 'install');
  const runtime = path.join(game, 'data_GamesByMalcs.Melvor2_windows_x86_64');
  const gameAssembly = 'GamesByMalcs.Melvor2';
  const bridge = 'CalculatorQueueBridge';
  const runtimeId = '.NETCoreApp,Version=v10.0/win-x64';
  const module = path.join(root, bridge + '.dll');
  try {
    await fs.mkdir(runtime, { recursive: true });
    await fs.mkdir(path.join(game, 'Languages'));
    const overrides = '[internationalization]\nlocale/translations=PackedStringArray("res://Locale/zh_CN.po")\n';
    await Promise.all([
      fs.writeFile(path.join(game, 'Melvor2.exe'), 'original executable'),
      fs.writeFile(path.join(game, 'override.cfg'), overrides),
      fs.writeFile(path.join(game, 'Languages', 'zh_CN.json'), '{"language":"zh_CN"}'),
      fs.writeFile(path.join(game, 'Melvor2.pck'), 'external localization pack'),
      fs.writeFile(path.join(runtime, gameAssembly + '.dll'), 'original assembly'),
      fs.writeFile(path.join(runtime, gameAssembly + '.runtimeconfig.json'), '{}'),
      fs.writeFile(path.join(runtime, gameAssembly + '.deps.json'),
        JSON.stringify({ runtimeTarget: { name: runtimeId }, targets: { [runtimeId]: {} }, libraries: {} })),
      fs.writeFile(module, 'first-party bridge')
    ]);
    const linked = [];
    const stage = await prepareLinkedGame(game, { assemblyFile: module, link: async (from, to) => {
      linked.push([from, to]);
      await fs.copyFile(from, to);
    } });
    const { directory, executable } = stage;
    assert.equal(linked[0][0], path.join(await fs.realpath(game), 'Melvor2.exe'));
    assert.equal(linked.length, 6);
    assert.equal(await fs.readFile(executable, 'utf8'), 'original executable');
    assert.equal(await fs.readFile(path.join(game, 'override.cfg'), 'utf8'), overrides);
    const stagedOverrides = await fs.readFile(path.join(directory, 'override.cfg'), 'utf8');
    assert(stagedOverrides.startsWith(overrides));
    assert.match(stagedOverrides, /CalculatorQueueBridge/);
    assert.equal(await fs.readFile(path.join(directory, 'Languages', 'zh_CN.json'), 'utf8'), '{"language":"zh_CN"}');
    assert.equal(await fs.readFile(path.join(directory, 'Melvor2.pck'), 'utf8'), 'external localization pack');
    const stagedRuntime = path.join(directory, 'data_CalculatorQueueBridge_windows_x86_64');
    const metadata = JSON.parse(await fs.readFile(path.join(stagedRuntime, bridge + '.deps.json'), 'utf8'));
    assert.deepEqual(metadata.targets[runtimeId][bridge + '/1.0.0'].runtime, { [bridge + '.dll']: {} });
    await stage.cleanup();
    const packaged = await prepareLinkedGame(game, { link: fs.copyFile });
    try {
      const { data, sha256 } = require('../vendor/calculator-queue-bridge.json');
      const bytes = await fs.readFile(path.join(packaged.directory, 'data_CalculatorQueueBridge_windows_x86_64', bridge + '.dll'));
      assert.deepEqual(bytes, Buffer.from(data, 'base64'));
      assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), sha256);
    } finally { await packaged.cleanup(); }
    assert.equal(await fs.readFile(path.join(game, 'Languages', 'zh_CN.json'), 'utf8'), '{"language":"zh_CN"}');
    await fs.writeFile(path.join(game, 'override.cfg'), '[dotnet]\nproject/assembly_name="TranslationLoader"\n');
    await assert.rejects(prepareLinkedGame(game, { assemblyFile: module }), /bridge-override-conflict/);
    await fs.writeFile(path.join(game, 'override.cfg'), overrides);
    const attempted = [];
    await assert.rejects(prepareLinkedGame(game, { assemblyFile: module, link: async (from, to) => {
      attempted.push([from, to]);
      throw Object.assign(new Error('links unavailable'), { code: 'EPERM' });
    } }), { code: 'EPERM' });
    assert.equal(attempted.length, 1);
    assert.equal(attempted[0][0], path.join(await fs.realpath(game), 'Melvor2.exe'));
    await assert.rejects(fs.stat(attempted[0][1]), { code: 'ENOENT' });
    assert.deepEqual((await fs.readdir(root)).sort(), [bridge + '.dll', 'install'].sort());
  } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('melvor-bridge-fixture-')) {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test('queue stock conditions are validated, carried to the bridge and skip without a busy loop', async () => {
  const sent = [];
  const runner = createActionRunner({
    connect: async () => {},
    send: async (op, data) => { sent.push({ op, data }); return 'skipped-stock'; }
  }, targets, { items: { Ore: {}, Bars: {} } });
  const skipWhenStock = [{ item: 'Ore', value: 100 }, { item: 'Bars', value: 5 }];
  assert.throws(() => runner.start([{ ...steps[0], skipWhenStock: [{ item: 'Unknown', value: 1 }] }], 'Player', true), /invalid-queue/);
  runner.start(steps.map(step => ({ ...step, skipWhenStock })), 'Player', true);
  await turn();
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(sent.map(({ op, data }) => [op, data.skipWhenStock]), [['start', skipWhenStock], ['start', skipWhenStock]]);
  assert.deepEqual(runner.status().history.map(({ step, reason }) => [step, reason]), [[1, 'skipped-stock'], [2, 'skipped-stock']]);
});

test('resume checks live stock again and retains the earlier interruption in history', async () => {
  let current = 'materials';
  const runner = createActionRunner({
    connect: async () => {},
    send: async () => current
  }, targets, { items: { Ore: {} } });
  const skipWhenStock = [{ item: 'Ore', value: 50 }];
  runner.start([{ ...steps[0], skipWhenStock }], 'Player', false);
  await turn();
  assert.equal(runner.status().state, 'materials');
  current = 'skipped-stock';
  runner.resume(runner.status().resumeId);
  await turn();
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(runner.status().history.map(row => row.reason), ['materials', 'skipped-stock']);
});
test('persistent bridge errors leave a resumable checkpoint after bounded retries', async () => {
  let starts = 0;
  const runner = createActionRunner({ connect: async () => {}, connected: () => true,
    async send(op) {
      if (op === 'stop') return 'stopped';
      starts++;
      throw new Error('bridge-unavailable');
    } }, targets, { wait: async () => {}, now: () => 0 });
  runner.start(steps.slice(0, 1), 'Player', false);
  await turn();
  assert.equal(starts, 15);
  assert.ok(runner.status().resumeId);
  assert.equal(runner.active(), false);
});

test('frozen timer warns once and clears after a game tick', async () => {
  let time = 0;
  const events = [];
  const replies = ['started','running:600000@0','running:600000@0','running:599000@1000','completed'];
  const runner = createActionRunner({ connect: async () => {}, send: async () => replies.shift() },
    targets, { wait: async () => { time += 61000; }, now: () => time, report: event => events.push(event) });
  runner.start(steps.slice(0,1), 'Player', false);
  await turn();
  assert.deepEqual(events.filter(event => event.startsWith('queue_clock')), ['queue_clock_stalled','queue_clock_resumed']);
});

test('verified mastery completion stops only its own lease and skips later timed segments', async () => {
  let time = 0;
  const calls = [];
  const runner = createActionRunner({ connect: async () => {}, async send(op, args) {
    calls.push([op,args.lease]);
    return op === 'start' ? 'started' : op === 'stop' ? 'stopped' : 'running:580000';
  } }, targets, { wait: async () => { time += 20000; if (time > 60000) throw new Error('timeout'); },
    now: () => time, masteryComplete: (id,skill,task) => id === 'a'.repeat(32) && skill === 'Fishing' && task === 'FishTask1' && time >= 15000 });
  const step = {...steps[1], masteryTask:'FishTask1'};
  runner.start([step,step], 'Player', false, 'a'.repeat(32));
  await turn();
  assert.deepEqual(calls.map(entry => entry[0]), ['start','inspect','stop']);
  assert.equal(calls[0][1], calls[2][1]);
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(runner.status().history.map(row => row.reason), ['mastery-complete', 'skipped-mastery']);
});

test('completed mastery skips cross-skill preparation and counted goals but not a manual duplicate', async () => {
  const id = 'b'.repeat(32);
  const calls = [];
  const runner = createActionRunner({ connect: async () => {}, async send(op, data) {
    calls.push([op, data.skill]);
    assert(!('masteryTask' in data || 'masterySkill' in data || 'masteryPrep' in data));
    return 'completed';
  } }, targets, { masteryComplete: (actor, skill, task) => {
    if (task === 'Unreadable') throw new Error('save-changed');
    return actor === id && skill === 'Cooking' && task === 'CookFish';
  } });
  const counted = { ...steps[1], minutes: 0, goal: { type: 'recipes', value: 10 } };
  const task = { masterySkill: 'Cooking', masteryTask: 'CookFish' };
  runner.start([{ ...counted, ...task, masteryPrep: true }, { ...steps[0], ...task, goal: { type: 'level', value: 70 } },
    counted, { ...counted, ...task, masteryTask: 'Unreadable' }], 'Player', false, id);
  await turn();
  assert.deepEqual(calls, [['start', 'Fishing'], ['start', 'Fishing']]);
  assert.deepEqual(runner.status().masterySkipped, [1, 2]);
  assert.equal(runner.status().state, 'completed');
});

test('an entirely completed repeating mastery plan never launches the game and reports every skipped step', async () => {
  let connects = 0;
  const runner = createActionRunner({ connect: async () => { connects++; } }, targets, { masteryComplete: () => true });
  const plan = Array.from({ length: 38 }, () => ({ ...steps[1], masteryTask: 'Fish', masterySkill: 'Fishing' }));
  runner.start(plan, 'Player', true, 'a'.repeat(32));
  await turn();
  assert.equal(connects, 0);
  assert.equal(runner.status().state, 'completed');
  assert.deepEqual(runner.status().masterySkipped, plan.map((_, i) => i + 1));
});
