const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { setImmediate: turn } = require('node:timers/promises');
const { estimateCombat } = require('../combat.js');
const { compareGameContent } = require('../start.cjs');
const { createActionRunner } = require('../action-runner.cjs');
const { saveProblem, markStage, reclaimStages } = require('../game-bridge.cjs');
const { compatibilityEntry } = require('../updater.cjs');
const { RELEASES_URL } = require('../runtime.cjs');

test('fractional drop averages use the right phase without relaxing whole-kill thresholds', () => {
  const { combatDropHours } = require('../drop-chance.js');
  const first = {hours:1, killsPerHour:2.8};
  const horizon = {phases:[first, {hours:1, killsPerHour:0.5}]};
  assert.equal(combatDropHours(horizon, 2.5), 2.5 / 2.8);
  assert.equal(combatDropHours({phases:[first]}, 2.5), 2.5 / 2.8);
  assert.equal(combatDropHours({phases:[first]}, 3), undefined);
  assert.ok(Math.abs(combatDropHours(horizon, 3) - 1.4) < 1e-12);
  assert.equal(combatDropHours(horizon, 4), undefined);
});

test('combat doubling uses completed kills in each supply phase and separate burial bonuses', () => {
  const target = {gold:10,drops:[{id:'Bone',buriable:true,perKill:1},{id:'Gem',perKill:0.5}]};
  const actor = {killsPerHour:5,supplies:[],attributes:{}};
  const result = estimateCombat(target, {}, {...actor, hours:1, collect:true,
    attributes:{loot:{CurrencyDoublingChance:0.5,ItemDoublingChance:1,BuriableDoublingChance:0.25}},
    supplies:[{id:'Buff',available:1,perHour:2,optional:true}],nextStage:()=>actor});
  assert.equal(result.kills,5);
  assert.equal(result.direct,60);
  assert.deepEqual(result.drops.map(d=>d.quantity),[5.5,3.5]);
});

test('equal counts still detect replacement and price changes', () => {
  const changes = compareGameContent({items:{a:{price:1},b:{price:2}}},{items:{a:{price:3},c:{price:2}}});
  assert.deepEqual(changes.map(row => row.entries),[['c'],['b'],['a']]);
});

test('save messages distinguish actual failures from unrelated network problems', () => {
  assert.equal(saveProblem('Cloud Save Failed'),'restart-save');
  assert.equal(saveProblem('Cloud Save Conflict'),'restart-conflict');
  assert.equal(saveProblem('Cloud configuration failed'),undefined);
});

test('resume refreshes a manual save hash after game shutdown', async () => {
  let hash = 'before';
  const calls = [];
  const runner = createActionRunner({connect:async()=>{throw Error('game-already-open')},
    restart:async()=>{hash='after'},send:async(op,payload)=>{
      if (op==='start') { calls.push(payload.saveHash); return 'started'; }
      return 'completed';
    }},new Map([['fish',{skill:'Fishing',target:'Test'}]]),
    {wait:async()=>{},resolveCharacter:()=>({name:'Player',saveHash:hash})});
  runner.start([{key:'fish',minutes:1}], 'Player',false,'a'.repeat(32),'before');
  await turn();
  runner.resume(runner.status().resumeId,'a'.repeat(32),true);
  await turn();
  assert.deepEqual(calls,['after']);
});

test('release compatibility entries must match tool, bridge, build and release digest', async () => {
  const version = '1.3.3', build = '12345', bridge = 'b'.repeat(64);
  const entry = {build,size:2000,sha256:'a'.repeat(64)};
  const bytes = Buffer.from(JSON.stringify({version,bridgeSha256:bridge,runtimes:[entry]}));
  const name = 'queue-compatibility.json';
  const asset = {name,state:'uploaded',size:bytes.length,browser_download_url:RELEASES_URL+'/download/v'+version+'/'+name,
    digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
  const download = async (url,opts)=>opts.api ? JSON.stringify({tag_name:'v'+version,assets:[asset]}) : bytes;
  assert.deepEqual(await compatibilityEntry(version,build,bridge,download),{size:2000,sha256:entry.sha256});
  assert.equal(await compatibilityEntry(version,'123',bridge,download),undefined);
  assert.equal(await compatibilityEntry(version,build,'c'.repeat(64),download),undefined);
  asset.digest = '';
  await assert.rejects(compatibilityEntry(version,build,bridge,download),/invalid-release-digest/);
});

test('stage cleanup ignores live processes, unknown files and unmarked directories', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'calculator-test-stage-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const directory = await fs.mkdtemp(path.join(root,'melvor-queue-direct-'));
  const marker = path.join(directory,'.calculator-stage.json');
  const binary = path.join(directory,'Melvor2.exe');
  const runtime = path.join(directory,require('../game-runtime.cjs').runtimeFolder('CalculatorQueueBridge'));
  await fs.mkdir(runtime);
  await fs.writeFile(binary,'test');
  await fs.writeFile(path.join(runtime,'CalculatorQueueBridge.dll'),'test');
  const cleanup = ()=>reclaimStages(root,()=>{});
  await cleanup();
  await fs.access(binary);
  const dead = require('node:child_process').spawnSync(process.execPath,['-v'],{windowsHide:true}).pid;
  await markStage(directory,dead);
  await fs.utimes(marker,0,0);
  await cleanup();
  await fs.access(binary);
  const saved = JSON.parse(await fs.readFile(marker,'utf8'));
  await fs.writeFile(marker,JSON.stringify({...saved,owner:dead}));
  await fs.utimes(marker,0,0);
  const extra = path.join(directory,'important.txt');
  await fs.writeFile(extra,'keep');
  await cleanup();
  await fs.access(binary);
  await fs.unlink(extra);
  await cleanup();
  await assert.rejects(fs.access(directory),{code:'ENOENT'});
});
