const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: turn } = require('node:timers/promises');
const { createActionRunner } = require('../action-runner.cjs');
const { createGameBridge, prepareLinkedGame, directQueueSkills } = require('../game-bridge.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const targets = new Map([
  ['Woodcutting:YewTree', { skill: 'Woodcutting', target: 'MelvorBase:YewTree' }],
  ['Fishing:ShallowPools', { skill: 'Fishing', target: 'MelvorBase:ShallowPools' }]
]);
const steps = [...targets.keys()].map(key => ({ key, minutes: 10 }));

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

// A fake game for "close the game during long steps": a clock that waits advance, and a log of bridge calls.
function closingGame({ inspect, block, start } = {}) {
  const game = { clock: 0, calls: [], open: true };
  game.wait = async (ms, _value, { signal } = {}) => {
    signal?.throwIfAborted();
    if (block?.(ms)) {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    game.clock += ms;
  };
  game.bridge = {
    connect: async () => { game.calls.push({ operation: 'connect' }); game.open = true; },
    close: async () => { game.calls.push({ operation: 'close' }); game.open = false; },
    connected: () => game.open,
    async send(operation, payload) {
      assert(game.open, operation + ' sent while the game was closed');
      game.calls.push({ operation, payload, at: game.clock });
      if (operation === 'start') return start?.(payload, game) ?? 'started';
      if (operation === 'stop') return 'stopped';
      return inspect(payload, game);
    }
  };
  return game;
}

test('closing the game during a long timed step reopens it before the time runs out', async () => {
  let starts = 0;
  const game = closingGame({ inspect: (_payload, { calls, clock }) => {
    starts = calls.filter(row => row.operation === 'start').length;
    if (starts > 1) return 'completed';
    return 'running:' + (3600000 - clock) + '@' + clock;
  } });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, 'pinned-save', { closeGame: true });
  await turn();
  const operations = game.calls.map(row => row.operation);
  assert.deepEqual(operations.slice(0, 2), ['connect', 'start']);
  assert(operations.includes('close'));
  const [first, second] = game.calls.filter(row => row.operation === 'start');
  assert.equal(first.payload.saveHash, 'pinned-save');
  assert.equal(second.payload.saveHash, undefined);
  // Reopened about 10% (at least 3 minutes) before the end, with only that time left on the step.
  assert(second.payload.minutes >= 3 && second.payload.minutes <= 7, 'minutes left: ' + second.payload.minutes);
  assert(!game.calls.some(row => row.operation === 'stop' && row.at < second.at), 'the timed action was stopped before closing');
  assert.equal(runner.status().state, 'completed');
});

test('an item goal becomes a bank total before closing, so offline progress counts toward it', async () => {
  const targets = new Map([['Woodcutting:YewTree', { skill: 'Woodcutting', target: 'MelvorBase:YewTree', items: ['YewLog'] }]]);
  const game = closingGame({ inspect: ({ lease }, { calls, clock }) => {
    const start = calls.findLast(row => row.operation === 'start' && row.payload.lease === lease);
    if (start.payload.goal.type === 'owned' && start.payload.goal.value === 1000000000) return 'running:-1:500:1000000000@0';
    if (start.payload.goal.type === 'owned') return 'completed';
    return 'running:-1:' + Math.floor(clock / 6000) + ':1000@' + clock; // one log every 6 seconds
  } });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 0, goal: { type: 'item', item: 'YewLog', value: 1000 } }],
    'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  const starts = game.calls.filter(row => row.operation === 'start');
  const release = game.calls.find(row => row.operation === 'stop');
  assert.equal(release.payload.keep, true);
  assert.deepEqual(starts.map(row => row.payload.goal.type), ['item', 'owned', 'owned']);
  // 500 in the bank plus the 990 logs still needed when the game closed.
  assert.deepEqual(starts[2].payload.goal, { type: 'owned', item: 'YewLog', value: 500 + 990 });
  assert.equal(runner.status().state, 'completed');
});

test('cancelling while the game is closed leaves the action running and keeps a checkpoint', async () => {
  let disk;
  const game = closingGame({
    inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock,
    block: ms => ms > 30 * 60000
  });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock,
    saveCheckpoint: value => { disk = value; } });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  assert.equal(runner.status().state, 'offline');
  assert(runner.status().reopenAt > Date.now());
  runner.cancel();
  await turn();
  await turn();
  assert.equal(runner.status().state, 'cancelled-offline');
  assert.equal(game.calls.at(-1).operation, 'close');
  assert.deepEqual(disk.options, { closeGame: true });
  assert(disk.step.minutes < 60);
});

test('the game stays open for short steps, crafting-count goals, and when the option is off', async () => {
  const run = async (step, options) => {
    const game = closingGame({ inspect: (_payload, { clock }) => clock > 120000 ? 'completed' :
      'running:' + (step.minutes * 60000 - clock) + ':' + Math.floor(clock / 60000) + ':1000@' + clock });
    const runner = createActionRunner(game.bridge, new Map([[step.key, { skill: 'Smithing', target: 'MelvorBase:CopperBar',
      crafting: true, items: ['CopperBar'] }]]), { wait: game.wait, now: () => game.clock });
    runner.start([step], 'Player', false, undefined, undefined, options);
    await turn();
    assert.equal(runner.status().state, 'completed');
    return game.calls.some(row => row.operation === 'close');
  };
  const key = 'Smithing:CopperBar';
  assert.equal(await run({ key, minutes: 8 }, { closeGame: true }), false);
  assert.equal(await run({ key, minutes: 600, goal: { type: 'recipes', value: 1000 } }, { closeGame: true }), false);
  assert.equal(await run({ key, minutes: 600 }, {}), false);
  assert.equal(await run({ key, minutes: 600 }, { closeGame: true }), true);
});

test('a goal reached while the game was closed stops the action it carried', async () => {
  const targets = new Map([['Woodcutting:YewTree', { skill: 'Woodcutting', target: 'MelvorBase:YewTree', items: ['YewLog'] }]]);
  const game = closingGame({
    start: payload => payload.goal?.type === 'owned' && payload.goal.value < 1000000000 ? 'completed' : 'started',
    inspect: ({ lease }, { calls, clock }) => {
      const start = calls.findLast(row => row.operation === 'start' && row.payload.lease === lease);
      if (start.payload.goal?.type === 'owned') return 'running:-1:500:1000000000@0';
      return 'running:-1:' + Math.floor(clock / 6000) + ':1000@' + clock;
    } });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 0, goal: { type: 'item', item: 'YewLog', value: 1000 } }],
    'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  const reopened = game.calls.findLastIndex(row => row.operation === 'connect');
  const after = game.calls.slice(reopened + 1);
  // The owned goal was already met, so the queue claims the running action without a goal and stops it.
  assert.deepEqual(after.map(row => row.operation), ['start', 'start', 'stop']);
  assert.equal(after[1].payload.goal, undefined);
  assert.deepEqual(after[2].payload, { lease: after[1].payload.lease });
  assert.equal(runner.status().state, 'completed');
});

test('a timed step that ran out while the game was closed stops the action it carried', async () => {
  const game = closingGame({ inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock });
  // The machine slept: the game reopens 20 minutes later than planned.
  const wait = (ms, value, options) => game.wait(ms > 30 * 60000 ? ms + 20 * 60000 : ms, value, options);
  const runner = createActionRunner(game.bridge, targets, { wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  const reopened = game.calls.findLastIndex(row => row.operation === 'connect');
  const after = game.calls.slice(reopened + 1);
  assert.deepEqual(after.map(row => row.operation), ['start', 'stop']);
  assert.equal(after[0].payload.goal, undefined);
  assert.deepEqual(after[1].payload, { lease: after[0].payload.lease });
  assert.equal(runner.status().state, 'completed');
});

test('stopping the carried action waits while the reopened game is still loading the save', async () => {
  let loading = 0;
  const game = closingGame({
    // The first starts after reopening find the save still loading.
    start: (_payload, { calls }) => calls.some(row => row.operation === 'close') && loading++ < 2 ? 'character-loading' : 'started',
    inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock });
  // The machine slept, so the step's time ran out before the game reopened.
  const wait = (ms, value, options) => game.wait(ms > 30 * 60000 ? ms + 20 * 60000 : ms, value, options);
  const runner = createActionRunner(game.bridge, targets, { wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  const reopened = game.calls.findLastIndex(row => row.operation === 'connect');
  const after = game.calls.slice(reopened + 1);
  assert.deepEqual(after.map(row => row.operation), ['start', 'start', 'start', 'stop']);
  assert.deepEqual(after[3].payload, { lease: after[2].payload.lease });
  assert.equal(runner.status().state, 'completed');
});

test('a carried action the reopened game never loads ends the queue without claiming it stopped', async () => {
  const game = closingGame({
    start: (_payload, { calls }) => calls.some(row => row.operation === 'close') ? 'character-loading' : 'started',
    inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock });
  // The machine slept, so the step's time ran out before the game reopened.
  const wait = (ms, value, options) => game.wait(ms > 30 * 60000 ? ms + 20 * 60000 : ms, value, options);
  const runner = createActionRunner(game.bridge, targets, { wait, now: () => game.clock });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  const reopened = game.calls.findLastIndex(row => row.operation === 'connect');
  assert(!game.calls.slice(reopened + 1).some(row => row.operation === 'stop'));
  assert.equal(runner.status().state, 'character-timeout');
});

test('cancelling while the game is closed saves the time left after the offline stretch', async () => {
  let disk;
  const game = closingGame({
    inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock,
    block: ms => ms > 30 * 60000
  });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock,
    saveCheckpoint: value => { disk = value; } });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  assert.equal(runner.status().state, 'offline');
  game.clock += 40 * 60000;
  runner.cancel();
  await turn();
  await turn();
  assert.equal(runner.status().state, 'cancelled-offline');
  // About 19 minutes are left: 60 minus the minute measured, the autosave wait and 40 minutes closed.
  assert(disk.step.minutes >= 18 && disk.step.minutes <= 20, 'minutes saved: ' + disk.step.minutes);
  assert(disk.stepElapsed >= 40 * 60000, 'elapsed saved: ' + disk.stepElapsed);
});

test('if the game fails to reopen, the checkpoint keeps only the time left of a timed step', async () => {
  let disk;
  const game = closingGame({ inspect: (_payload, { clock }) => 'running:' + (3600000 - clock) + '@' + clock });
  const connect = game.bridge.connect;
  // The player opened the game themself while the queue had it closed.
  game.bridge.connect = async () => {
    if (game.calls.some(row => row.operation === 'close')) throw new Error('game-already-open');
    return connect();
  };
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock,
    saveCheckpoint: value => { disk = value; } });
  runner.start([{ key: 'Woodcutting:YewTree', minutes: 60 }], 'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  assert.equal(runner.status().state, 'game-already-open');
  // The game was closed until shortly before the step's end, so only a few minutes remain.
  assert(disk.step.minutes >= 1 && disk.step.minutes <= 10, 'minutes saved: ' + disk.step.minutes);
});

test('a spending goal larger than the bank keeps the game open', async () => {
  const targets = new Map([['Firemaking:YewLog', { skill: 'Firemaking', target: 'MelvorBase:YewLog', materials: ['YewLog'] }]]);
  const game = closingGame({ inspect: ({ lease }, { calls, clock }) => {
    const start = calls.findLast(row => row.operation === 'start' && row.payload.lease === lease);
    if (start.payload.goal.type === 'remaining') return 'running:-1:500:0@0'; // only 500 logs in the bank
    if (start.payload.goal.value < 1000) return 'completed';
    return 'running:-1:' + Math.floor(clock / 6000) + ':1000@' + clock;
  } });
  const runner = createActionRunner(game.bridge, targets, { wait: game.wait, now: () => game.clock });
  runner.start([{ key: 'Firemaking:YewLog', minutes: 0, goal: { type: 'spent', item: 'YewLog', value: 1000 } }],
    'Player', false, undefined, undefined, { closeGame: true });
  await turn();
  assert(!game.calls.some(row => row.operation === 'close'));
  const starts = game.calls.filter(row => row.operation === 'start');
  assert.deepEqual(starts.map(row => row.payload.goal.type), ['spent', 'remaining', 'spent']);
  assert.equal(starts[2].payload.goal.value, 990);
  assert.equal(runner.status().state, 'completed');
});
