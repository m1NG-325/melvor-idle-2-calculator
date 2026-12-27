const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { Script } = require('node:vm');
const { promisify } = require('node:util');
const { gzipSync, gunzipSync } = require('node:zlib');
const { findSteamGame, getBuild, readPackage } = require('./game-data.cjs');
const { gameAssemblyPath, queueRuntimes } = require('./game-runtime.cjs');
const { makeCatalog } = require('./catalog.cjs');
const { makeShopCatalog } = require('./shop-catalog.cjs');
const { addGameLabels } = require('./game-labels.cjs');
const { findSaves, readHeader, readProfile, readCharacterStatistics, readCharacterSnapshot } = require('./saves.cjs');
const { VERSION, RELEASES_URL, checkForUpdate, createLog } = require('./runtime.cjs');
const { compatibilityEntry, installUpdate, installedUpdates } = require('./updater.cjs');
const { createActionRunner } = require('./action-runner.cjs');
const { bridgeDigest, createGameBridge, directQueueSkills, hasBridgeAssembly, verifyBridgeRuntime } = require('./game-bridge.cjs');
const { accountOrigin, createDesktopAccount, readAccountJson } = require('./desktop-account.cjs');
const { createDesktopCredentialStore } = require('./desktop-credentials.cjs');
const { createDesktopStartup, acquireDesktopRun } = require('./desktop-startup.cjs');
const { createRemoteQueue } = require('./remote-queue.cjs');
const { createCharacterSync } = require('./character-sync.cjs');
const preferencesLimit = 512 * 1024;
const invalidSelectedSave = '无法读取选中的存档。请选择有效的 Melvor Idle 2 存档。';

async function chooseSaveFile() {
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Add-Type -AssemblyName System.Windows.Forms
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $dialog = New-Object System.Windows.Forms.OpenFileDialog
    try {
      $dialog.Filter = 'Melvor Idle 2 (*.sav)|*.sav'
      $dialog.CheckFileExists = $true
      $dialog.RestoreDirectory = $true
      if ($dialog.ShowDialog($owner) -eq [Windows.Forms.DialogResult]::OK) {
        [Console]::WriteLine($dialog.FileName)
      }
    } finally {
      $dialog.Dispose()
      $owner.Dispose()
    }
  `;
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(executable,
    ['-NoLogo', '-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, maxBuffer: 128 * 1024 });
  return stdout.trim();
}

function writeLocalJson(file, data) {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data), { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function readPreferences(preferencesFile) {
  try {
    if (fs.statSync(preferencesFile).size > preferencesLimit) return {};
    const data = JSON.parse(fs.readFileSync(preferencesFile, 'utf8'));
    return data?.version === 1 ? data : {};
  } catch {
    return {};
  }
}

async function writePreferences(request, response, json, preferencesFile, log, onSaved) {
  if (request.headers['content-type'] !== 'application/json') return json(response, {}, 415);
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > preferencesLimit) return json(response, {}, 413);
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data?.version !== 1) return json(response, {}, 400);
    writeLocalJson(preferencesFile, data);
    onSaved(data);
    response.writeHead(204).end();
  } catch {
    log.record('settings_write_failed');
    json(response, {}, 422);
  }
}

function compareGameContent(previous, current) {
  function index(c) {
    const fromRows = rows => Object.fromEntries((rows ?? []).map(row => [row.id, row]));
    return {
      '物品': c.items, '技能': c.xpSkills, '行动与配方': fromRows(c.xpActions),
      '怪物': fromRows(c.combatTargets), '商店加成': c.shopModifiers, '星象学加成': c.astrologyModifiers,
      '宠物加成': c.petModifiers, '精通任务': fromRows(Object.values(c.mastery ?? {}).flatMap(group => group.tasks))
    };
  }
  const before = index(previous);
  const changes = [];
  for (const [section, next] of Object.entries(index(current))) {
    const prior = before[section];
    if (!prior || !next) continue;
    const groups = { '新增': [], '移除': [], '变更': [] };
    for (const id of new Set([...Object.keys(prior), ...Object.keys(next)])) {
      const type = !Object.hasOwn(prior, id) ? '新增' : !Object.hasOwn(next, id) ? '移除' :
        JSON.stringify(prior[id]) !== JSON.stringify(next[id]) ? '变更' : null;
      if (!type) continue;
      const row = next[id] ?? prior[id];
      const name = typeof row === 'string' ? row : row?.name;
      groups[type].push(typeof name === 'string' && name !== id ? name + ' (' + id + ')' : id);
    }
    for (const [type, entries] of Object.entries(groups)) {
      if (entries.length) changes.push({ section, type, entries });
    }
  }
  return changes;
}

async function launch({ root = __dirname, args = process.argv.slice(2), updateNotice, pickSave = chooseSaveFile, reportAddress } = {}) {
  const log = createLog(root);
  const preferencesFile = path.join(root, 'calculator-settings.json');
  let queuePreferencesData = readPreferences(preferencesFile);
  const selectedSaveFile = path.join(root, 'calculator-selected-save.json');
  let selectedSave;
  try {
    const record = JSON.parse(fs.readFileSync(selectedSaveFile, 'utf8'));
    if (typeof record.file === 'string' && path.isAbsolute(record.file) && /\.sav$/i.test(record.file) &&
        typeof record.name === 'string' && /^[a-f0-9]{32}$/.test(record.characterId)) selectedSave = record;
  } catch { /* The user has not saved a file selection. */ }
  log.record('startup', { node: process.versions.node, platform: process.platform });
  const source = path.resolve(args.find(arg => !arg.startsWith('--')) ?? findSteamGame());
  const standalone = fs.statSync(source).isFile();
  const game = standalone ? path.dirname(source) : source;
  let checksumMismatch = false;
  let catalog;
  let shop;
  const executable = standalone ? source : path.join(game, 'Melvor2.exe');
  const installedBuild = standalone ? '未知' : getBuild(game);
  function contentCounts(source) {
    return { items: Object.keys(source.items).length, actions: source.xpActions.length,
      tasks: Object.values(source.mastery ?? {}).reduce((n, group) => n + group.tasks.length, 0) };
  }
  let previousContent;
  const snapshotFile = path.join(root, 'calculator-game-data.json.gz');
  let dataSource = standalone ? 'selected-file' : 'installed';
  try {
    const data = readPackage(executable, {
      onChecksumMismatch() {
        checksumMismatch = true;
        log.record('game_data_checksum_mismatch');
      }
    });
    catalog = makeCatalog(data);
    shop = makeShopCatalog(data);
    if (!Object.keys(catalog.items).length || !catalog.xpActions.length || !shop.groups.length) {
      throw new Error('游戏数据缺少必需内容 / Required game data is missing');
    }
    catalog.build = installedBuild;
    addGameLabels(game, installedBuild, catalog, shop, !standalone, executable);
    if (!standalone && !checksumMismatch) {
      const temporary = snapshotFile + '.' + randomBytes(8).toString('hex') + '.tmp';
      try {
        const cache = fs.statSync(snapshotFile, { throwIfNoEntry: false });
        const programTime = Math.max(...[__filename, require.resolve('./quest-catalog.cjs'), require.resolve('./catalog.cjs'),
          require.resolve('./shop-catalog.cjs'), require.resolve('./game-labels.cjs'), require.resolve('./vendor/game-names-zh.json')]
          .map(file => fs.statSync(file).mtimeMs));
        const gameTime = fs.statSync(executable).mtimeMs;
        let snapshotChanged = !cache || cache.mtimeMs < Math.max(programTime, gameTime);
        if (cache && cache.size < 12 * 1024 * 1024 && /^\d+$/.test(installedBuild)) {
            try {
              const snapshot = JSON.parse(gunzipSync(fs.readFileSync(snapshotFile), { maxOutputLength: 48 * 1024 * 1024 }));
              const prior = snapshot.catalog;
              if (/^\d+$/.test(prior.build) && prior.build !== installedBuild) {
                snapshotChanged = true;
                previousContent = { build: prior.build, ...contentCounts(prior), changes: compareGameContent(prior, catalog) };
              } else if (prior.build === installedBuild) previousContent = snapshot.previousContent ?? prior.previousContent;
            } catch { snapshotChanged = true; }
        }
        if (snapshotChanged) {
          fs.writeFileSync(temporary, gzipSync(JSON.stringify({ catalog, shop, previousContent })), { flag: 'wx' });
          fs.renameSync(temporary, snapshotFile);
        }
      } catch (error) { log.record('game_data_snapshot_unavailable', { code: error.code ?? 'write-failed' }); }
      finally { try { fs.unlinkSync(temporary); } catch { /* No snapshot was staged. */ } }
    }
  } catch (error) {
    log.record('game_data_load_failed', { phase: catalog ? 'shop' : 'package_or_catalog' });
    try {
      if (standalone || fs.statSync(snapshotFile).size > 12 * 1024 * 1024) throw error;
      const snapshot = JSON.parse(gunzipSync(fs.readFileSync(snapshotFile), { maxOutputLength: 48 * 1024 * 1024 }));
      if (!snapshot.catalog?.xpActions?.length || !snapshot.shop?.groups?.length) throw error;
      ({ catalog, shop } = snapshot);
      dataSource = 'last-readable-build';
    } catch {
      console.error('无法读取游戏数据。可将原版 Melvor2.exe 的备份拖到启动器上重试。');
      console.error('Could not load game data. Drag a backup of the original Melvor2.exe onto the launcher to try again.');
      throw error;
    }
  }
  catalog.dataSource = dataSource;
  catalog.checksumMismatch = checksumMismatch;
  const constellations = catalog.xpActions.filter(action => action.kind === 'Astrology');
  const saveOptions = [catalog.xpSkills, shop.levelSkills, catalog.mastery, constellations,
    (component, skill) => log.record('save_component_unreadable', { component, skill }), catalog.items];
  // Cache only a stable read. Manual selection and fallback annotations belong to the request.
  let cachedProfile;
  const fileStamp = file => {
    const s = fs.statSync(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  };
  const loadSaveProfile = file => {
    const stamp = fileStamp(file);
    if (cachedProfile?.file === file && cachedProfile.stamp === stamp) return { ...cachedProfile.data };
    const data = readProfile(file, ...saveOptions);
    if (fileStamp(file) !== stamp) throw new Error('save-changed');
    cachedProfile = { file, stamp, data };
    return { ...data };
  };
  log.record('game_data_loaded', { build: /^\d+$/.test(catalog.build) ? catalog.build : 'unknown',
    gpActions: catalog.actions.length, xpActions: catalog.xpActions.length, source: catalog.dataSource, checksumMismatch });
  const assets = {
    '': ['text/html', 'index.html'],
    'app.css': ['text/css', 'app.css'],
    'rank.js': ['text/javascript', 'rank.js'],
    'production.js': ['text/javascript', 'production.js'],
    'action-queue.js': ['text/javascript', 'action-queue.js'],
    'sharing.js': ['text/javascript', 'sharing.js'],
    'compatibility.js': ['text/javascript', 'compatibility.js'],
    'statistics.js': ['text/javascript', 'statistics.js'],
    'experience.js': ['text/javascript', 'experience.js'],
    'xp-progress.js': ['text/javascript', 'xp-progress.js'],
    'combat.js': ['text/javascript', 'combat.js'],
    'combat-model.js': ['text/javascript', 'combat-model.js'],
    'combat-training.js': ['text/javascript', 'combat-training.js'],
    'skill-training.js': ['text/javascript', 'skill-training.js'],
    'preferences.js': ['text/javascript', 'preferences.js'],
    'choices.js': ['text/javascript', 'choices.js'],
    'shop.js': ['text/javascript', 'shop.js'],
    'quests.js': ['text/javascript', 'quests.js'],
    'mastery.js': ['text/javascript', 'mastery.js'],
    'item-lookup.js': ['text/javascript', 'item-lookup.js'],
    'drop-chance.js': ['text/javascript', 'drop-chance.js'],
    'feedback-credits.js': ['text/javascript', 'feedback-credits.js'],
    'desktop-account.js': ['text/javascript', 'desktop-account.js'],
    'ui.js': ['text/javascript', 'ui.js'],
    'language.js': ['text/javascript', 'language.js'],
    'vendor/opencc/cn2t.js': ['text/javascript', 'vendor/opencc/cn2t.js']
  };
  if (updateNotice === 'installed' || root !== __dirname) {
    for (const [type, filename] of Object.values(assets)) {
      const file = path.join(__dirname, filename);
      const source = fs.readFileSync(file, 'utf8');
      if (!source.trim()) throw Error('empty-update-asset');
      if (type === 'text/javascript') new Script(source, { filename });
    }
  }
  const canInstall = process.platform === 'win32' && typeof fetch === 'function';
  const directTargets = new Map(catalog.xpActions.filter(action => directQueueSkills.includes(action.skill))
    .map(action => [action.id, { key: action.id, skill: action.skill, target: 'MelvorBase:' + action.recipe,
      ...(action.kind === 'Agility' && { path: 'MelvorBase:' + action.path }), items: action.outputItems,
      materials: action.costs?.map(([id]) => id), crafting: ['Artisan', 'Cooking', 'Firemaking', 'Herblore'].includes(action.kind) }]));
  for (const definition of directTargets.values()) {
    if (definition.skill !== 'Agility') continue;
    const oldKey = 'Agility:' + definition.target.slice('MelvorBase:'.length);
    if (!directTargets.has(oldKey)) directTargets.set(oldKey, definition);
  }
  catalog.queueSkills = directQueueSkills;
  const runtimes = new Map(queueRuntimes);
  const gameBridge = process.platform === 'win32' &&
    (!standalone || path.basename(source).toLowerCase() === 'melvor2.exe') &&
    hasBridgeAssembly()
    ? createGameBridge(game, { report: log.record, runtimes }) : undefined;
  const canCheckQueue = gameBridge && dataSource !== 'last-readable-build';
  let queueCompatibility = canCheckQueue ? 'checking' : 'unavailable';
  let lastSaveCheck = 'not-loaded';
  let runtimeCheck = {};
  let queueCheck;
  let nextRuntimeRetry = 0;
  function queueRuntimeStatus() {
    const build = currentGameBuild();
    if (gameBuildChanged(build)) return { build, compatibility: 'incompatible', buildChanged: true };
    // A failed startup check disables Start. Retry in the background without blocking status requests.
    if (['incompatible', 'unknown'].includes(queueCompatibility) && !queueCheck && Date.now() >= nextRuntimeRetry) {
      void checkQueueRuntime();
    }
    return { build, compatibility: queueCompatibility };
  }
  function currentGameBuild() {
    try { return standalone ? installedBuild : getBuild(game); }
    catch { return '未知'; }
  }
  function gameBuildChanged(current = currentGameBuild()) {
    return /^\d+$/.test(installedBuild) && /^\d+$/.test(current) && current !== installedBuild;
  }
  const currentQueueCompatibility = () => gameBuildChanged() ? 'incompatible' : queueCompatibility;
  function checkQueueRuntime() {
    if (!canCheckQueue || gameBuildChanged()) return Promise.resolve(currentQueueCompatibility());
    if (queueCheck) return queueCheck;
    const details = {};
    queueCheck = verifyBridgeRuntime(gameAssemblyPath(game), AbortSignal.timeout(10000), details, runtimes)
      .then(() => { queueCompatibility = 'compatible'; }, error => {
        details.reason ??= error.name === 'AbortError' ? 'timeout' :
          ['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code) ? error.code : 'read-error';
        queueCompatibility = error.message === 'bridge-build' ? 'incompatible' : 'unknown';
      })
      .then(currentQueueCompatibility)
      .finally(() => {
        runtimeCheck = details;
        nextRuntimeRetry = Date.now() + 30000;
        queueCheck = undefined;
      });
    return queueCheck;
  }
  if (canCheckQueue) void checkQueueRuntime();

  async function compatibilitySnapshot() {
    await checkQueueRuntime();
    const latestBuild = currentGameBuild();
    const changed = gameBuildChanged(latestBuild);
    const report = {
      installedBuild: latestBuild, catalogBuild: catalog.build, changed,
      source: catalog.dataSource, checksumMismatch: !!catalog.checksumMismatch,
      queue: changed ? 'incompatible' : queueCompatibility
    };
    const diagnostics = changed ? { reason: 'restart-required' } :
      !canCheckQueue ? { reason: gameBridge ? 'cached-data' : !hasBridgeAssembly() ? 'bridge-missing' : 'unsupported-install' } :
      runtimeCheck;
    log.record('compatibility_check', { ...report, save: lastSaveCheck, ...diagnostics });
    return { ...report, counts: contentCounts(catalog), previousContent, reason: diagnostics?.reason, runtimeSize: diagnostics?.runtimeSize };
  }

  async function diagnosticLog() {
    await compatibilitySnapshot();
    return log.download();
  }
  const checkpointFile = path.join(root, 'calculator-queue-checkpoint.json');
  const actionRunner = gameBridge && dataSource !== 'last-readable-build' ? createActionRunner(gameBridge, directTargets, {
    report: log.record, toolSlots: catalog.skillToolSlots, items: catalog.items, resolveCharacter: queueCharacter,
    masteryComplete(id, skill, task) {
      if (!catalog.mastery?.[skill]?.tasks.some(entry => entry.id === task)) return false;
      const file = characterFiles(id)[0];
      if (!file) return false;
      const data = loadSaveProfile(file);
      return data.characterId === id && !data.unverified && data.masteryTasks?.[skill]?.[task]?.complete === true;
    },
    loadCheckpoint() {
      if (!fs.existsSync(checkpointFile) || fs.statSync(checkpointFile).size > preferencesLimit) return;
      return JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
    },
    saveCheckpoint(value) {
      if (!value) return fs.rmSync(checkpointFile, { force: true });
      writeLocalJson(checkpointFile, value);
    }
  }) : undefined;
  const desktopCredentials = createDesktopCredentialStore();
  const desktopStartup = createDesktopStartup(root, source);
  const desktopAccount = createDesktopAccount(globalThis.fetch, () => {
    remoteQueue.disable();
    characterSync.disable();
  }, desktopCredentials);
  const characterSync = createCharacterSync({
    accountCookie: desktopAccount.cookie,
    readSnapshot(previous) {
      const id = queuePreferencesData.character;
      if (!/^[a-f0-9]{32}$/.test(id ?? '')) return;
      let failure;
      for (const file of characterFiles(id)) {
        try {
          const stat = fs.statSync(file);
          const stamp = JSON.stringify([id, file, stat.mtimeMs, stat.size]);
          if (stamp === previous) return { stamp };
          const snapshot = readCharacterSnapshot(file, ...saveOptions);
          if (snapshot.profile.characterId === id) return { stamp, snapshot };
        } catch (error) { failure = error; }
      }
      if (failure) throw failure;
    }
  });
  const remoteQueue = createRemoteQueue({
    compatibility: currentQueueCompatibility,
    runner: actionRunner, accountCookie: desktopAccount.cookie,
    syncSave: characterSync.syncOnce,
    installationFile: path.join(root, 'calculator-remote-installation.txt'),
    readQueues() {
      const id = queuePreferencesData.character;
      const characterId = /^[a-f0-9]{32}$/.test(id ?? '') && characterFiles(id).length ? id : undefined;
      let library;
      try { library = JSON.parse(queuePreferencesData.fields?.queueLibrary); } catch { /* A queue has not been saved. */ }
      const queues = (Array.isArray(library?.queues) ? library.queues : []).slice(0, 16).filter(queue =>
        typeof queue?.id === 'string' && /^[\w-]{1,48}$/.test(queue.id) && Array.isArray(queue.steps) &&
        queue.steps.length > 0 && queue.steps.length <= 200 && queue.steps.every(step =>
          directTargets.has(step?.key) && Number.isInteger(step.minutes) && step.minutes >= 0 && step.minutes <= 1440))
        .map(queue => ({ id: queue.id, name: typeof queue.name === 'string' ? queue.name.slice(0, 40) : '',
          steps: queue.steps, repeat: queue.repeat === true }));
      return { characterId, queues, manualSave: characterId && selectedSave?.characterId === characterId
        ? selectedSave.file : undefined };
    },
    readCharacter: queueCharacter
  });
  let update = { state: 'checking' };
  let updateCheck;
  let noticeReservation;
  let checkedAt = 0;
  let installation;
  let loggedClientErrors = 0;
  const token = randomBytes(20).toString('hex');
  const prefix = '/' + token + '/';
  const json = (response, body, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
  };

  function refreshUpdate() {
    if (updateCheck) return updateCheck;
    if (Date.now() - checkedAt < 8000) return;
    checkedAt = Date.now();
    updateCheck = checkForUpdate().then(result => {
      const changed = result.state !== update.state || result.latest !== update.latest || result.reason !== update.reason;
      if (changed) log.record('update_checked', { state: result.state, latest: result.latest, reason: result.reason });
      if (result.state !== 'unavailable' || update.state !== 'available') update = result;
    }).finally(() => { updateCheck = undefined; });
    return updateCheck;
  }

  function beginUpdate() {
    const report = progress => { installation = progress; };
    installUpdate(root, update.latest, VERSION, async directory => {
      const replacement = require(path.join(directory, 'start.cjs'));
      return replacement.launch({ root, args: [source, '--no-open', ...(args.includes('--background') ? ['--background'] : [])],
        updateNotice: 'installed', reportAddress });
    }, report).then(next => {
      closed = true;
      clearTimeout(retryRemote);
      remoteQueue.disable();
      characterSync.disable();
      log.record('update_installed', { latest: update.latest });
      report({ phase: 'ready', url: next.url });
      setTimeout(() => {
        actionRunner?.cancel();
        server.close();
      }, 120000).unref();
    }).catch(error => {
      const detail = /^[a-z0-9_-]{1,50}$/i.test(error.code ?? error.message) ? error.code ?? error.message : 'installer-error';
      log.record('update_failed', { phase: installation?.phase, code: detail });
      report({ phase: 'failed' });
    });
  }
  let saves = [];
  let savesByCharacter = new Map();
  let savePickerOpen = false;
  function characterFiles(characterId) {
    return [...new Set([selectedSave?.characterId === characterId ? selectedSave.file : undefined,
      savesByCharacter.get(characterId)].filter(Boolean))];
  }
  function queueCharacter(characterId) {
    const manual = selectedSave?.characterId === characterId ? selectedSave.file : undefined;
    for (const file of manual ? [manual] : characterFiles(characterId)) {
      try {
        const bytes = fs.readFileSync(file);
        const header = readHeader(bytes);
        if (!header.unverified && header.characterId === characterId) return {
          name: header.name, saveHash: manual ? createHash('sha256').update(bytes).digest('hex') : undefined
        };
      } catch { /* The selected save may have moved. */ }
    }
  }
  function readCharacter(response, characterId, read) {
    const manual = selectedSave?.characterId === characterId ? selectedSave.file : undefined;
    const files = characterFiles(characterId);
    let failure;
    for (const file of files) {
      let data;
      try {
        data = read(file);
      } catch (error) {
        failure = error;
        continue;
      }
      if (data.characterId !== characterId) continue;
      if (read === loadSaveProfile) {
        if (manual && file !== manual) data.saveFallback = true;
        lastSaveCheck = data.unverified ? 'unverified' : 'loaded';
        log.record('profile_loaded');
      }
      return json(response, data);
    }
    if (read === loadSaveProfile) lastSaveCheck = 'unavailable';
    if (failure) throw failure;
    return json(response, { error: '角色存档已变化，请重新读取存档。' }, files.length ? 409 : 404);
  }
  const server = http.createServer((request, response) => {
    response.on('error', () => log.record('response_failed'));
    void handleRequest(request, response).catch(error => {
      log.record('request_failed', { endpoint: 'handler', kind: error?.name ?? 'Error' });
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) response.destroy();
      else json(response, { error: '读取失败。请重试。' }, 500);
    });
  });
  server.on('error', error => log.record('server_error', { code: error.code }));
  async function handleRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    const host = '127.0.0.1:' + server.address().port;
    const pathname = request.url.split('?', 1)[0];
    if (request.headers.host !== host || !pathname.startsWith(prefix)) {
      json(response, { error: '页面不存在' }, 404);
      return;
    }
    const route = pathname.slice(prefix.length);
    if (route === 'compatibility/update' && request.method === 'POST') {
      if (request.headers.origin !== 'http://' + host || request.headers['x-calculator-update'] !== 'compatibility') {
        return json(response, { error: 'origin' }, 403);
      }
      if (!canCheckQueue || checksumMismatch || gameBuildChanged() || queueCompatibility !== 'incompatible' ||
          actionRunner?.active()) return json(response, { updated: false });
      try {
        const entry = await compatibilityEntry(VERSION, installedBuild, await bridgeDigest());
        if (entry && !gameBuildChanged() && !actionRunner?.active()) {
          await verifyBridgeRuntime(gameAssemblyPath(game), AbortSignal.timeout(10000), {}, new Map([[entry.sha256, entry.size]]));
          if (gameBuildChanged()) return json(response, { updated: false });
          runtimes.set(entry.sha256, entry.size);
          if (queueCheck) await queueCheck;
          return json(response, { updated: await checkQueueRuntime() === 'compatible' });
        }
        return json(response, { updated: false });
      } catch (error) {
        return json(response, { updated: false, unavailable: !['bridge-build','download-http-404'].includes(error.message) });
      }
    }
    if (route === 'compatibility/build' && request.method === 'GET') {
      return json(response, { changed: gameBuildChanged() });
    }
    if (route === 'compatibility' && request.method === 'GET') {
      return json(response, await compatibilitySnapshot());
    }
    if (route === 'feedback-credits' && request.method === 'GET') {
      const session = desktopAccount.cookie();
      if (!session) return json(response, { error: 'sign-in' }, 401);
      const upstream = await fetch(accountOrigin + '/api/feedback-credits', {
        headers: { Cookie: session }, redirect: 'error', signal: AbortSignal.timeout(8000)
      }).catch(() => null);
      if ([401, 403].includes(upstream?.status)) return json(response, { error: 'forbidden' }, upstream.status);
      const data = upstream?.ok ? await upstream.json().catch(() => null) : null;
      if (desktopAccount.cookie() !== session) return json(response, { error: 'sign-in' }, 401);
      return data ? json(response, data) : json(response, { error: 'unavailable' }, 503);
    }
    if (route === 'feedback') {
      const method = request.method;
      if (!['GET', 'POST'].includes(method) || (method === 'POST' || request.headers.origin) && request.headers.origin !== 'http://' + host ||
          request.headers['x-calculator-feedback'] !== '1') return json(response, {}, 403);
      const session = desktopAccount.cookie();
      if (!session) return json(response, { error: 'unauthenticated' }, 401);
      const data = method === 'POST' ? await readAccountJson(request) : undefined;
      const message = typeof data?.message === 'string' ? data.message.trim() : '';
      if (method === 'POST' && (!message || message.length > 4000)) return json(response, {}, 400);
      if (desktopAccount.cookie() !== session) return json(response, {}, 409);
      const attachedLog = method === 'POST' && data.includeLog === true ? (await diagnosticLog()).slice(-24000) : undefined;
      if (desktopAccount.cookie() !== session) return json(response, {}, 409);
      const upstream = await fetch(accountOrigin + '/api/feedback', {
        method, redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { ...(method === 'POST' && { Origin: accountOrigin, 'Content-Type': 'application/json' }),
          Cookie: session },
        body: method === 'GET' ? undefined : JSON.stringify({ message, version: VERSION, platform: 'desktop',
          log: attachedLog })
      });
      const result = await upstream.json().catch(() => null);
      if (desktopAccount.cookie() !== session) return json(response, {}, 409);
      return json(response, result ?? {}, upstream.status);
    }
    if (route === 'update/notice') {
      if (request.method !== 'POST' || request.headers.origin !== 'http://' + host ||
          request.headers['x-calculator-update'] !== 'notice') return json(response, {}, 403);
      const { version, action, claim } = await readAccountJson(request) ?? {};
      if (typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) {
        return json(response, { show: false }, 409);
      }
      const marker = path.join(root, '.update-notice-v' + version);
      if (action === 'confirm') {
        if (fs.existsSync(marker)) return json(response, { confirmed: true });
        if (noticeReservation?.version !== version || noticeReservation.claim !== claim) {
          return json(response, { confirmed: false }, 409);
        }
        try {
          fs.writeFileSync(marker, '', { flag: 'wx' });
        } catch (error) {
          if (error.code !== 'EEXIST') return json(response, { confirmed: false }, 503);
        }
        noticeReservation = undefined;
        return json(response, { confirmed: true });
      }
      if (action !== 'reserve' || update.state !== 'available' || version !== update.latest) {
        return json(response, { show: false }, 409);
      }
      if (fs.existsSync(marker)) return json(response, { show: false, shown: true });
      if (noticeReservation?.version === version && noticeReservation.expires > Date.now()) {
        return json(response, { show: false });
      }
      noticeReservation = { version, claim: randomBytes(16).toString('hex'), expires: Date.now() + 15000 };
      return json(response, { show: true, claim: noticeReservation.claim });
    }
    if (route.startsWith('character-sync/')) {
      if (request.headers['x-calculator-account'] !== '1' ||
          (request.method !== 'GET' || request.headers.origin) && request.headers.origin !== 'http://' + host) {
        return json(response, {}, 403);
      }
      const action = route.slice('character-sync/'.length);
      if (request.method === 'POST' && (action === 'enable' || action === 'disable')) {
        request.resume();
        characterSync[action]();
      } else if (request.method !== 'GET' || action !== 'status') return json(response, {}, 404);
      return json(response, characterSync.status());
    }
    if (route.startsWith('remote-queue/')) {
      if (request.headers['x-calculator-account'] !== '1' ||
          (request.method !== 'GET' || request.headers.origin) && request.headers.origin !== 'http://' + host) {
        return json(response, { state: 'failed' }, 403);
      }
      if (route === 'remote-queue/startup' && ['GET', 'POST'].includes(request.method)) {
        if (!desktopAccount.cookie()) return json(response, { state: 'sign-in' }, 401);
        const data = request.method === 'POST' ? await readAccountJson(request) : null;
        const mode = request.method === 'GET' ? 'status' : data?.mode;
        if (!['status', 'enable', 'disable'].includes(mode)) return json(response, { state: 'failed' }, 400);
        if (mode === 'enable') {
          const saved = await desktopCredentials.read().catch(() => null);
          if (!saved) return json(response, { state: 'remember-required' });
          if (remoteQueue.status() !== 'online') return json(response, { state: 'remote-required' });
        }
        return json(response, { state: await desktopStartup(mode) });
      }
      if (route === 'remote-queue/status' && request.method === 'GET') {
        return json(response, { state: remoteQueue.status() });
      }
      if (route === 'remote-queue/devices' && request.method === 'GET' || route === 'remote-queue/restore' && request.method === 'POST') {
        request.resume();
        void remoteQueue.devices(request.method === 'POST').then(devices =>
          json(response, { state: remoteQueue.status(), devices }))
          .catch(() => json(response, { state: remoteQueue.status() }, 503));
        return;
      }
      if (route === 'remote-queue/disable' && request.method === 'POST') {
        request.resume();
        await remoteQueue.disable(true, true);
        return json(response, { state: remoteQueue.status() });
      }
      if (route === 'remote-queue/enable' && request.method === 'POST') {
        void (async () => {
          const data = await readAccountJson(request);
          const name = typeof data?.name === 'string' ? data.name.trim() : '';
          if (name.length > 40) return json(response, { state: 'failed' }, 400);
          return json(response, { state: await remoteQueue.enable(name || undefined) });
        })().catch(() => json(response, { state: 'failed' }, 503));
        return;
      }
      return json(response, { state: 'failed' }, 404);
    }
    if (route.startsWith('account/')) {
      return desktopAccount(route.slice('account/'.length), host, request, response, json);
    }
    if (route.startsWith('action-runner/')) {
      if (!actionRunner) return json(response, { state: 'unavailable', compatibility: queueCompatibility, build: catalog.build });
      if (route === 'action-runner/status' && request.method === 'GET') {
        return json(response, { ...actionRunner.status(true), ...queueRuntimeStatus() });
      }
      if (request.method !== 'POST' || request.headers.origin !== 'http://' + host ||
          request.headers['x-calculator-action-runner'] !== '1') return json(response, { state: 'failed' }, 403);
      return (async () => {
        try {
          if (['action-runner/start', 'action-runner/resume', 'action-runner/equip-combat'].includes(route) &&
              await checkQueueRuntime() !== 'compatible') {
            return json(response, { ...actionRunner.status(true), state: 'bridge-build', ...queueRuntimeStatus() }, 409);
          }
          if (route === 'action-runner/cancel' || route === 'action-runner/cancel-keep') {
            actionRunner.cancel({ keepAction: route === 'action-runner/cancel-keep' });
          }
          else if (route === 'action-runner/slayer-probe' || route === 'action-runner/slayer-swap') {
            const data = await readAccountJson(request);
            const id = data?.characterId;
            if (typeof id !== 'string' || !/^[a-f0-9]{32}$/i.test(id) || !queueCharacter(id.toLowerCase()))
              throw new Error('character-not-found');
            const swap = route.endsWith('swap');
            if (swap && !data.token) throw new Error('invalid-queue');
            return json(response, await actionRunner.slayerPreset(id.toLowerCase(), swap ? data.token : undefined));
          }

          else if (route === 'action-runner/equip-combat') {
            const data = await readAccountJson(request);
            if (typeof data?.characterId !== 'string' || !/^[a-f0-9]{32}$/i.test(data.characterId)) throw new Error('character-not-found');
            const characterId = data.characterId.toLowerCase();
            const selected = queueCharacter(characterId);
            if (!selected) throw new Error('character-not-found');
            try {
              const state = await actionRunner.equipCombat(data.equipment, characterId, selected.saveHash);
              return json(response, { state });
            } catch (error) {
              if (error.message === 'game-already-open') return json(response, { state: 'game-already-open' }, 409);
              throw error;
            }
          }
          else if (route === 'action-runner/resume') {
            const data = await readAccountJson(request);
            if (typeof data?.characterId !== 'string' || !/^[a-f0-9]{32}$/i.test(data.characterId)) throw new Error('character-not-found');
            actionRunner.resume(data.resumeId, data.characterId.toLowerCase(), data.restartGame === true);
          }
          else if (route === 'action-runner/start') {
            const chunks = [];
            let length = 0;
            for await (const chunk of request) {
              length += chunk.length;
              if (length > preferencesLimit) return json(response, { state: 'invalid-queue' }, 413);
              chunks.push(chunk);
            }
            const { steps, characterId: requestedId, repeat } = JSON.parse(Buffer.concat(chunks).toString());
            if (typeof requestedId !== 'string' || !/^[a-f0-9]{32}$/i.test(requestedId)) {
              return json(response, { state: 'invalid-queue' }, 400);
            }
            const characterId = requestedId.toLowerCase();
            const selected = queueCharacter(characterId);
            if (!selected) return json(response, { state: 'character-not-found' }, 409);
            actionRunner.start(steps, selected.name, repeat, characterId, selected.saveHash);
          } else return json(response, { state: 'failed' }, 404);
          return json(response, { ...actionRunner.status(true), ...queueRuntimeStatus() });
        } catch (error) {
          const state = ['busy', 'invalid-queue', 'queue-changed', 'character-mismatch', 'character-not-found'].includes(error.message) ? error.message :
            error.name === 'AbortError' ? 'cancelled' : 'failed';
          return json(response, { state }, 409);
        }
      })();
    }
    if (route === 'preferences' && request.method === 'POST') return writePreferences(request, response, json,
      preferencesFile, log, data => { queuePreferencesData = data; });
    if (route === 'saves/choose' || route === 'saves/forget') {
      if (request.method !== 'POST' || request.headers.origin !== 'http://' + host ||
          request.headers['x-calculator-save-picker'] !== '1') return json(response, {}, 403);
      if (savePickerOpen) return json(response, { error: '存档选择窗口已打开。' }, 409);
      if (route === 'saves/forget') {
        try {
          fs.rmSync(selectedSaveFile, { force: true });
          selectedSave = undefined;
          return json(response, {});
        } catch {
          return json(response, { error: '无法保存手动存档设置。' }, 422);
        }
      }
      savePickerOpen = true;
      void (async () => {
        try {
          const file = await pickSave();
          if (!file) return json(response, {});
          let profile;
          try {
            if (!path.isAbsolute(file) || !/\.sav$/i.test(file) || !fs.statSync(file).isFile()) throw Error();
            profile = loadSaveProfile(file);
          } catch {
            return json(response, { error: invalidSelectedSave }, 422);
          }
          const { name, characterId } = profile;
          try {
            writeLocalJson(selectedSaveFile, { file, name, characterId });
          } catch {
            return json(response, { error: '无法保存手动存档设置。' }, 422);
          }
          selectedSave = { file, name, characterId };
          return json(response, { characterId });
        } catch {
          return json(response, { error: '无法打开存档选择窗口。' }, 422);
        } finally {
          savePickerOpen = false;
        }
      })();
      return;
    }
    if (route === 'update/install' && request.method === 'POST') {
      if (request.headers.origin !== 'http://' + host || request.headers['x-calculator-update'] !== 'install') {
        return json(response, {}, 403);
      }
      if (!canInstall || update.state !== 'available' ||
          (installation && installation.phase !== 'failed')) return json(response, {}, 409);
      beginUpdate();
      return json(response, installation ?? { phase: 'downloading' }, 202);
    }
    const profileRenderError = /^diagnostics\/profile-render\/(settings|idle|shop|experience|combat|production|queue|statistics|quests)\/(TypeError|RangeError|ReferenceError|SyntaxError|Error)$/.exec(route);
    if (profileRenderError && request.method === 'POST') {
      if (loggedClientErrors++ < 20) log.record('profile_render_error', { section: profileRenderError[1], kind: profileRenderError[2] });
      response.writeHead(204).end();
      return;
    }
    const browserError = /^diagnostics\/client-error(?:\/(language|rank|production|action-queue|statistics|ui|shop|quests|item-lookup|experience|xp-progress|combat|combat-model|combat-training|skill-training|mastery|drop-chance|compatibility|preferences|choices)\.js\/(\d{1,6})(?:\/(\d{1,6}))?)?$/.exec(route);
    if (browserError && request.method === 'POST') {
      const details = new URLSearchParams(request.url.slice(pathname.length));
      if (loggedClientErrors++ < 20) log.record('browser_error', {
        script: browserError[1], line: browserError[2] && Number(browserError[2]),
        column: browserError[3] && Number(browserError[3]),
        kind: /^(?:TypeError|ReferenceError|RangeError|SyntaxError|AbortError)$/.test(details.get('kind'))
          ? details.get('kind') : 'Error',
        stage: details.get('stage') === 'promise' ? 'promise' : 'script'
      });
      response.writeHead(204).end();
      return;
    }
    if (request.method !== 'GET') return json(response, { error: '页面不存在' }, 404);
    try {
      if (route === 'status' || route === 'update/check') {
        if (route === 'update/check') await refreshUpdate();
        return json(response, { version: VERSION, releases: RELEASES_URL, ...update, canInstall, installation, updateNotice });
      }
      if (route === 'preferences') return json(response, readPreferences(preferencesFile));
      if (route === 'diagnostics/log') {
        const contents = await diagnosticLog();
        response.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="Melvor-Idle-2-Calculator.log"'
        });
        return response.end(contents);
      }
      if (route === 'catalog') return json(response, catalog);
      if (route === 'shop') return json(response, shop);
      if (route === 'saves') {
        try {
          saves = findSaves();
        } catch (error) {
          if (!selectedSave) throw error;
          saves = [];
          log.record('save_scan_failed');
        }
        savesByCharacter = new Map();
        log.record('saves_scanned', { count: saves.length });
        const discovered = saves.map((file, index) => {
          try {
            const { name, characterId } = readHeader(fs.readFileSync(file));
            if (savesByCharacter.has(characterId)) return null;
            savesByCharacter.set(characterId, file);
            if (selectedSave?.characterId === characterId) return null;
            return { index, name, characterId };
          } catch {
            log.record('save_header_unreadable');
            return { index, unknown: true };
          }
        }).filter(Boolean);
        if (selectedSave) {
          const { name, characterId } = selectedSave;
          discovered.unshift({ name, characterId, manuallySelected: true });
        }
        return json(response, discovered);
      }
      const statisticsCharacter = /^statistics\/character\/([a-f0-9]{32})$/.exec(route)?.[1];
      if (statisticsCharacter) return readCharacter(response, statisticsCharacter, readCharacterStatistics);
      const character = /^profile\/character\/([a-f0-9]{32})$/.exec(route)?.[1];
      if (character) return readCharacter(response, character, loadSaveProfile);
      const legacyProfile = /^profile\/(\d+)$/.exec(route)?.[1];
      const saveFile = saves[Number(legacyProfile)];
      if (saveFile) {
        const data = loadSaveProfile(saveFile);
        lastSaveCheck = data.unverified ? 'unverified' : 'loaded';
        log.record('profile_loaded');
        return json(response, data);
      }
      if (Object.hasOwn(assets, route)) {
        const [type, file] = assets[route];
        const body = fs.readFileSync(path.join(__dirname, file));
        response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        response.end(body);
        return;
      }
      json(response, { error: '页面不存在' }, 404);
    } catch (error) {
      console.error(error.message);
      const endpoint = route.startsWith('profile/') ? 'profile' : route.startsWith('statistics/character/') ? 'statistics' : Object.hasOwn(assets, route) ? 'asset' :
        ['saves', 'shop', 'catalog'].includes(route) ? route : 'other';
      if (endpoint === 'profile') lastSaveCheck = 'read-error';
      log.record('request_failed', { endpoint, code: /^[A-Z_0-9]+$/.test(error.code ?? '') ? error.code : 'read_error' });
      if (endpoint === 'asset') {
        return json(response, { error: '无法读取计算器界面文件。若移动过文件夹，请退出旧计算器并从新目录重新启动；否则请检查解压是否完整。 / Cannot read interface files. Restart from the new folder or check the extracted files.' }, 503);
      }
      json(response, { error: '读取失败。可切换到手动设置。' }, 422);
    }
  }
  let closed = false;
  let retryRemote;
  async function restoreBackground(url) {
    if (closed) return;
    try {
      const origin = new URL(url).origin;
      const response = await fetch(new URL('account/restore', url), {
        method: 'POST', headers: { Origin: origin, 'X-Calculator-Account': '1' },
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok && response.status !== 401) throw new Error('background-restore-unavailable');
      if (!desktopAccount.cookie() || closed) return;
      const devices = await remoteQueue.devices(true);
      if (devices.some(device => device.local && !device.paused) && remoteQueue.status() === 'disabled') {
        retryRemote = setTimeout(() => void restoreBackground(url), 45000).unref();
      }
    } catch {
      if (!closed) retryRemote = setTimeout(() => void restoreBackground(url), 45000).unref();
    }
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const url = 'http://127.0.0.1:' + server.address().port + prefix;
      reportAddress?.(url);
      if (args.includes('--background')) retryRemote = setTimeout(() => void restoreBackground(url), 1000).unref();
      console.log('Melvor Idle 2 Calculator v' + VERSION);
      console.log('Steam build: ' + catalog.build + ' | Actions: ' + catalog.actions.length);
      if (checksumMismatch) {
        console.log('已读取校验值不同的游戏数据，收益按读到的配方估算。');
        console.log('Loaded game data with a different checksum. Estimates use the recipes that could be read.');
      }
      console.log(url);
      if (log.file) console.log('运行日志 / Runtime log: ' + log.file);
      console.log('请保留此窗口。按 Ctrl+C 退出。 / Keep this window open. Press Ctrl+C to exit.');
      void refreshUpdate();
      resolve({ url, close: () => new Promise(done => {
        closed = true;
        clearTimeout(retryRemote);
        remoteQueue.disable();
        characterSync.disable();
        actionRunner?.cancel();
        server.close(done);
      }) });
    });
  });
}

function openCalculator(url) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; Start-Process -FilePath $env:MELVOR_CALCULATOR_URL'], {
    env: { ...process.env, MELVOR_CALCULATOR_URL: url },
    windowsHide: true,
    stdio: 'ignore'
  });
  const showAddress = () => console.log('请在浏览器中打开上方地址。 / Open the address above in a browser.');
  child.once('error', showAddress);
  child.once('exit', code => { if (code !== 0) showAddress(); });
}

async function boot(args) {
  const run = await acquireDesktopRun(__dirname);
  if (run.existing) {
    if (!args.includes('--no-open')) openCalculator(run.existing);
    return;
  }
  const candidates = [...installedUpdates(__dirname, VERSION).map(({ directory }) => directory), __dirname];
  let updateNotice;
  let lastError;
  for (const directory of candidates) {
    try {
      const start = directory === __dirname ? launch : require(path.join(directory, 'start.cjs')).launch;
      const { url } = await start({ root: __dirname, args, updateNotice, reportAddress: run.report });
      if (!args.includes('--no-open')) {
        openCalculator(url);
      }
      return;
    } catch (error) {
      lastError = error;
      updateNotice = 'restored';
    }
  }
  run.release();
  console.error(lastError.message);
  const log = createLog();
  log.record('startup_failed', { code: /^[A-Z_0-9]+$/.test(lastError.code ?? '') ? lastError.code : 'startup_error' });
  if (log.file) console.error('运行日志 / Runtime log: ' + log.file);
  process.exitCode = 1;
}

if (require.main === module) void boot(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { launch, compareGameContent };
