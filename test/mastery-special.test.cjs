const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function setup(actions = []) {
  const catalog = { xpActions: actions, xpSkills: { Woodcutting: '', Astrology: '', Thieving: '', Agility: '' },
    mastery: { Thieving: {}, Agility: {}, Astrology: {} }, queueSkills: ['Agility', 'Thieving', 'Astrology'] };
  const ctx = vm.createContext({ catalog });
  for (const name of ['rank', 'action-queue', 'mastery']) {
    vm.runInContext(fs.readFileSync(require.resolve('../' + name + '.js'), 'utf8'), ctx);
  }
  return ctx;
}

test('mastery respects game order and matches both thieving area and target type', () => {
  const ctx = setup(['NPC', 'Stall', 'NPC'].map((recipeType, i) =>
    ({ skill: 'Thieving', recipe: String(i), category: i === 2 ? 'B' : 'A', recipeType })));
  assert.deepEqual([...ctx.masterySkills()], ['Astrology', 'Thieving', 'Agility']);
  const task = { kind: 'ThievingPickpocketTargetType', target: { location: 'A', targetType: 'NPC' } };
  assert.deepEqual(ctx.masteryCandidates(task, 'Thieving').map(a => a.recipe), ['0']);
  const model = { thieving: { completion: .25 }, seconds: 3, durationForCycles: n => n * 3 };
  assert.equal(ctx.masteryFinalSteps(task, 'Thieving', { id: 'x' }, model, 20, 1).steps[0].minutes, 4);
});

test('observation tasks share only the same event and count rolls instead of item stacks', () => {
  const ctx = setup();
  const task = (id, value) => ({ kind: 'AstrologyEventStatistic', target: { value },
    condition: { Data: { Event: 'MelvorBase:' + id } } });
  assert.equal(ctx.masteryGoalKey(task('a', 1)), ctx.masteryGoalKey(task('a', 4)));
  assert.notEqual(ctx.masteryGoalKey(task('a', 1)), ctx.masteryGoalKey(task('b', 1)));
  ctx.actionModifiers = () => () => 0;
  const action = { id: 'x', events: [{ id: 'a', item: 'dust', quantity: 100, chance: .05, requirements: [] }] };
  const model = { seconds: 3, durationForCycles: n => 3 * n };
  assert.equal(ctx.masteryFinalSteps(task('a', 4), 'Astrology', action, model, 3, 1, {}).steps[0].minutes, 3);
  assert.equal(ctx.masteryFinalSteps(task('b', 4), 'Astrology', action, model, 3, 1, {}), null);
});

test('technique thresholds use current XP and only the matching obstacles', () => {
  const ctx = setup();
  const task = { kind: 'AgilityTechniqueLevel', target: { level: 5 }, condition: { Data: { Technique: 'MelvorBase:Climbing' } } };
  const xp = ctx.secondaryThreshold(5, 600, 3.25, 3.25, 6);
  assert.equal(ctx.agilityTechniqueLevel(xp - 1), 4);
  assert.equal(ctx.agilityTechniqueLevel(xp), 5);
  const plan = ctx.masteryFinalSteps(task, 'Agility', { id: 'a', techniqueXp: 5 },
    { seconds: 30, durationForCycles: n => n * 30, agility: { techniqueHits: { Climbing: 2, Jumping: 10 } } },
    1, 1, { xpSkillState: { Agility: { Climbing: xp - 40 } } });
  assert.equal(plan.steps[0].minutes, 2);
});

test('mastery reads statistics even after the recipe view consumed the same cursor', () => {
  const { createRequire } = require('node:module');
  const file = require.resolve('../save-parser.cjs');
  const ctx = vm.createContext({ require: createRequire(file), module: {}, TextDecoder });
  vm.runInContext(fs.readFileSync(file, 'utf8') + '\nthis.Cursor = SaveCursor;', ctx);
  const int = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
  const str = s => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);
  const stat = 'MelvorBase:AstrologyTimesEventObserved';
  const event = 'MelvorBase:Starfall';
  const count = Buffer.alloc(8);
  count.writeDoubleLE(37);
  const data = Buffer.concat([int(1), count, str(event)]);
  const stats = new ctx.Cursor(Buffer.concat([int(1), str(stat), int(data.length), data]));
  stats.regions();
  const components = new Map([['Statistics', stats], ['MasteryGuild', new ctx.Cursor(Buffer.alloc(5))]]);
  const condition = { Type: 'MelvorBase:AstrologyEventStatistic', Data: { Event: event, Statistic: stat, Value: 35 } };
  const progress = {};
  ctx.readMastery(components, {}, { tasks: [{ id: 'a', condition, points: 1 }], ranks: [] }, [], [], [], progress);
  assert.equal(progress.a.progress, 37);
  assert.equal(progress.a.complete, true);
});
