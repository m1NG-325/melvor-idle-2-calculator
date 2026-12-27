const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

test('fishing mastery plans the exact remaining catches regardless of output multipliers', () => {
  const context = vm.createContext({
    fullNumber: String,
    t: (text, args) => text.replace('{value}', args?.value ?? '')
  });
  for (const file of ['action-queue.js', 'mastery.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const result = vm.runInContext(`
    const key = 'Fishing:ShallowPools';
    const action = { id: key, kind: 'Fishing', outputItems: ['RawShrimp'] };
    const target = { skill: 'Fishing', action };
    const task = { kind: 'FishingFishRecipe' };
    actionQueue.targets.set(key, target);
    const model = { drops: [{ id: 'RawShrimp', quantity: 1.5, source: 'fish' }], fishing: { junkChance: 0.2 } };
    const remaining = masteryRemaining({ ...task, target: { value: 150 } }, { progress: 130 }, {}, 'Fishing').remaining;
    const full = masteryFinalSteps(task, 'Fishing', action, model, 150);
    const left = masteryFinalSteps(task, 'Fishing', action, model, remaining);
    const boosted = masteryFinalSteps(task, 'Fishing', action, {
      ...model, drops: [{ id: 'RawShrimp', quantity: 2.3, source: 'fish' }]
    }, remaining);
    JSON.stringify({ full, left, boosted, valid: validQueueStep(left.steps[0]), label: queueGoalLabel(left.steps[0]) });
  `, context);
  const { full, left, boosted, valid, label } = JSON.parse(result);
  assert.deepEqual(full.steps[0], { key: 'Fishing:ShallowPools', minutes: 0, goal: { type: 'recipes', value: 150 } });
  assert.equal(full.attempts, 188);
  assert.equal(left.steps[0].goal.value, 20);
  assert.equal(left.attempts, 25);
  assert.deepEqual(boosted, left);
  assert.equal(valid, true);
  assert.equal(label, '成功钓鱼 20 次');
  const gathering = vm.runInContext(`
    const tree = { id: 'Woodcutting:YewTree', kind: 'Woodcutting', outputItems: ['YewLogs'] };
    const rock = { id: 'Mining:IronOre', kind: 'Mining', outputItems: ['IronOre'] };
    actionQueue.targets.set(tree.id, { skill: 'Woodcutting', action: tree });
    actionQueue.targets.set(rock.id, { skill: 'Mining', action: rock });
    JSON.stringify([
      masteryFinalSteps({ kind: 'WoodcuttingCutTree' }, tree.skill, tree, model, 100),
      masteryFinalSteps({ kind: 'MiningMineRock' }, rock.skill, rock, { ...model, mining: { breakRate: .25 } }, 100)
    ]);
  `, context);
  const [wood, mining] = JSON.parse(gathering);
  assert.deepEqual(wood.steps[0].goal, { type: 'recipes', value: 100 });
  assert.deepEqual(mining.steps[0].goal, { type: 'recipes', value: 100 });
  assert.equal(mining.attempts, 400);
});

test('skipped steps never add time or uncertainty to a round', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), context);
  const skipped = context.queueEstimatedSeconds({ seconds: 0, skipped: true, reason: '库存达标，跳过' });
  const round = context.queueLimitedTiming([{ minutes: 60 }, { minutes: 0, goal: {} }, { minutes: 5 }],
    [skipped, skipped, 300], 2, 30);
  assert.equal(round.total, 300);
  assert.equal(round.remaining, 270);
  assert.equal(round.unknown, false);
});

test('queue forecast uses the selected tool and detects a missing tool before a step', () => {
  const context = vm.createContext({
    t: key => key,
    requirementClauses: groups => groups,
    meetsRequirements: () => true,
    productionCycle: (_action, profile) => ({
      durationForCycles: count => count * (profile.equipped.Fishing?.includes('FastPole') ? 2 : 4),
      fishing: { junkChance: 0 }, inputs: [], drops: [], stockCycles: Infinity, direct: 0, xpForCycles: () => 0
    })
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), context);
  const result = vm.runInContext(`
    const key = 'Fishing:ShallowPools';
    const targets = new Map([[key, {skill: 'Fishing', groups: [], action: {kind: 'Fishing', costs: []}}]]);
    const catalogue = {items: {FastPole: {skillTool: {slotType: 'Pole'}}},
      skillToolSlots: {Fishing: [{id: 'Pole', type: 'Pole', requirements: []}]}};
    const actor = {characterId: 'test', levels: {Fishing: 99}, stock: {FastPole: 1},
      equipped: {Fishing: []}, skillToolbelt: {Fishing: []}};
    const step = {key, minutes: 0, goal: {type: 'recipes', value: 30}};
    const equipped = {...step, loadout: [{slot: 'Pole', item: 'FastPole'}]};
    JSON.stringify({ original: queueForecast([step], actor, catalogue, targets),
      withTool: queueForecast([equipped, step], actor, catalogue, targets),
      missing: queueForecast([equipped], {...actor, stock: {}}, catalogue, targets) });
  `, context);
  const payload = JSON.parse(result);
  assert.equal(payload.original[0].seconds, 120);
  assert.deepEqual(payload.withTool.map(estimate => estimate.seconds), [60, 60]);
  assert.equal(payload.missing[0].blocked, true);
});

test('queue preflight distinguishes a goal with zero output from a material shortage', () => {
  const context = vm.createContext({
    t: key => key,
    requirementClauses: groups => groups,
    productionCycle: () => ({
      durationForCycles: count => count * 2,
      inputs: [{ id: 'ore', qty: 1, quantity: 1 }],
      inputStockCycles: new Map([['item:ore', 3]]),
      stockCycles: 3,
      drops: [],
      inputRequired: (qty, count) => qty * count
    })
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), context);
  const serialized = vm.runInContext(`
    const target = {skill: 'Smithing', action: {costs: [['ore', 1]]}};
    const actor = {characterId: 'test', levels: {Smithing: 1}, stock: {ore: 3}};
    JSON.stringify(queueForecast([{key: 'forge', minutes: 0, goal: {type: 'item', item: 'bar', value: 1}}],
      actor, {}, new Map([['forge', target]]))[0]);
  `, context);
  assert.deepEqual(JSON.parse(serialized), { blocked: true, reason: '预计当前行动无法推进目标' });
});
test('queue consumes finite potions across phases and later steps without modifying the save', () => {
  const ctx = vm.createContext({ t: key => key, requirementClauses: groups => groups,
    chargeUsePerCycle: () => 1, meetsRequirements: () => true,
    productionCycle: (action, actor) => ({
      durationForCycles: n => n * (actor.skillPhaseModifiers.length ? 1 : 2),
      fishing: {junkChance:0}, inputs:[], drops:[], stockCycles:Infinity, direct:0, xpForCycles: () => 0
    }) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), ctx);
  const result = vm.runInContext(`
    const key = 'Fishing:ShallowPools';
    const targets = new Map([[key, {skill:'Fishing', groups:[], action:{kind:'Fishing',costs:[]}}]]);
    const data = {items:{Boost:{skillCharges:{events:[{skill:'Fishing'}], modifiers:[{}]}}}};
    const actor = {characterId:'test',levels:{Fishing:99},stock:{},equipped:{Fishing:['Boost']},
      skillToolbelt:{Fishing:[{id:'Boost',quantity:10}]}};
    const plan = [20,10].map(value => ({key,minutes:0,goal:{type:'recipes',value}}));
    [...queueForecast(plan,actor,data,targets).map(row => row.seconds), actor.skillToolbelt.Fishing[0].quantity];
  `, ctx);
  assert.deepEqual([...result], [30,20,10]);
});

test('duration shortcuts require complete units', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');
  const parse = vm.runInNewContext(ui.slice(ui.indexOf('function parseDurationMinutes'), ui.indexOf('function initIdleDurations')) + 'parseDurationMinutes');
  for (const text of ['1h30m','1小时 30分钟','90m','1.5h']) assert.equal(parse(text),90);
  assert.equal(parse('1d'),1440);
  for (const bad of ['1h-30m','30','1h!','']) assert.ok(Number.isNaN(parse(bad)));
});
test('forecast recalculates on level up and skips verified completed mastery only', () => {
  const ctx = vm.createContext({ t: key => key, requirementClauses: groups => groups,
    productionCycle: (action, actor) => ({
      durationForCycles: n => n * (actor.levels.Fishing === 1 ? 4 : 2),
      fishing: {junkChance:0}, inputs:[], drops:[], stockCycles:Infinity, direct:0,
      xpForCycles: n => n*10, xpPerCycle:10, planXp: xp => ({attempts:Math.ceil(xp/10)})
    }) });
  for (const script of ['xp-progress.js','action-queue.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', script), 'utf8'), ctx);
  }
  const result = vm.runInContext(`
    const key = 'Fishing:ShallowPools';
    const targets = new Map([[key, {skill:'Fishing', groups:[], action:{kind:'Fishing',costs:[]}}]]);
    const actor = {characterId:'test',levels:{Fishing:1},skillXp:{Fishing:73},stock:{},
      masteryTasks:{Fishing:{TestTask:{complete:true}}}};
    const plan = [{key,minutes:1,masteryTask:'TestTask'},{key,minutes:0,goal:{type:'recipes',value:5}}];
    [...queueForecast(plan,actor,{},targets).map(row => row.seconds),
      queueForecast(plan,{...actor,unverified:true},{},targets)[0].seconds,actor.levels.Fishing];
  `, ctx);
  assert.deepEqual([...result],[0,12,60,1]);
});

test('preflight skips absolute goals before loadout and keeps fractional stock below the target', () => {
  const ctx = vm.createContext({t: key => key, requirementClauses: groups => groups, meetsRequirements: () => true,
    productionCycle: (_action, actor) => ({
      durationForCycles: n => n * (actor.equipped.Fishing.length ? 1 : 5),
      inputs:[], drops:[{id:'Fish',quantity:1}], stockCycles:Infinity, direct:0, xpForCycles: () => 0
    }) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), ctx);
  const result = vm.runInContext(`
    const key = 'Fishing:River';
    const targets = new Map([[key, {skill:'Fishing', groups:[], action:{kind:'Fishing',costs:[]}}]]);
    const actor = {characterId:'test',levels:{Fishing:5},stock:{Fish:1.6,Pole:1},equipped:{Fishing:[]},skillToolbelt:{Fishing:[]}};
    const loadout = [{slot:'Rod',item:'Pole'}];
    const plan = [{key,minutes:0,loadout,goal:{type:'owned',item:'Fish',value:1}},
      {key,minutes:0,loadout,goal:{type:'level',value:5}},
      {key,minutes:0,goal:{type:'owned',item:'Fish',value:2}}];
    queueForecast(plan,actor,{items:{Pole:{}}},targets).map(row=>row.seconds);
  `, ctx);
  assert.deepEqual([...result],[0,0,5]);
});

test('an expired charge cannot make a five-unit goal reachable from two batches of two', () => {
  const ctx = vm.createContext({t: key=>key,requirementClauses: groups=>groups,chargeUsePerCycle:()=>1,
    productionCycle: (_action, actor) => {
      const stockCycles = Math.floor(actor.stock.Ore/2);
      return {durationForCycles: n=>n, inputs:[{id:'Ore',qty:2,quantity:2}], drops:[], stockCycles,
        inputStockCycles:new Map([['item:Ore',stockCycles]]),inputRequired:(qty,n)=>qty*n,direct:0,xpForCycles:()=>0};
    }});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'action-queue.js'), 'utf8'), ctx);
  const row = vm.runInContext(`
    const targets = new Map([['forge',{skill:'Smithing',groups:[],action:{kind:'Artisan',costs:[['Ore',2]]}}]]);
    const data = {items:{Boost:{skillCharges:{events:[{skill:'Smithing'}], modifiers:[]}}}};
    const actor = {characterId:'test',levels:{Smithing:5},stock:{Ore:5},skillToolbelt:{Smithing:[{id:'Boost',quantity:1}]}};
    queueForecast([{key:'forge',minutes:0,goal:{type:'spent',item:'Ore',value:5}}],actor,data,targets)[0];
  `, ctx);
  assert.equal(row.blocked,true);
  assert.equal(row.missing[0].missing,1);
});
