const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { accountOrigin } = require('./desktop-account.cjs');

function readRemoteInstallation(file) {
  try {
    const id = fs.readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
      throw new Error('invalid-remote-installation');
    }
    return id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = randomUUID();
  try {
    fs.writeFileSync(file, id + '\n', { flag: 'wx' });
    return id;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readRemoteInstallation(file);
  }
}

function createRemoteQueue({ runner, compatibility = () => undefined, readQueues, readCharacter, syncSave, accountCookie, installationFile, fetchRemote = globalThis.fetch, interval = 4000 }) {
  const pauseFile = installationFile && installationFile + '.paused';
  let device;
  let timer;
  let enabling = false;
  let generation = 0;
  let state = 'disabled';

  async function api(route, body, credentials, signal) {
    const response = await fetchRemote(accountOrigin + '/api/remote/' + route, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(10000),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...credentials },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  function localQueues() {
    const { characterId, queues, manualSave } = readQueues();
    return { characterId, queues: (runner ? queues : []).map(queue => ({ ...queue,
      revision: createHash('sha256').update(JSON.stringify([characterId, queue.steps, queue.repeat,
        ...(manualSave ? [manualSave] : [])]))
        .digest('hex').slice(0, 32)
    })) };
  }

  function execute(command, signal) {
    if (!Number.isSafeInteger(command.expires) || command.expires <= Date.now()) return 'expired';
    if (command.kind === 'sync-save') return syncSave?.(signal) ?? 'failed';
    if (!runner || (command.kind !== 'stop' && compatibility() === 'incompatible')) return 'failed';
    if (command.kind === 'restart') {
      if (!runner.restart) return 'failed';
      try { runner.restart(); return 'accepted'; }
      catch (error) { return error.message === 'busy' ? 'busy' : 'failed'; }
    }
    if (command.kind === 'stop') {
      runner.cancel();
      return 'accepted';
    }
    if (command.kind === 'resume') {
      if (!runner.resume) return 'failed';
      const { characterId } = localQueues();
      if (!characterId) return 'character-unavailable';
      try { runner.resume(command.queue, characterId); return 'accepted'; }
      catch (error) {
        if (['character-not-found', 'character-mismatch'].includes(error.message)) return 'character-unavailable';
        return ['busy', 'queue-changed'].includes(error.message) ? error.message : 'failed';
      }
    }
    if (command.kind !== 'start') return 'failed';
    const { characterId, queues } = localQueues();
    const queue = queues.find(item => item.id === command.queue && item.revision === command.revision);
    if (!queue) return 'queue-changed';
    const selected = readCharacter(characterId);
    if (!selected) return 'character-unavailable';
    try {
      runner.start(queue.steps, selected.name, queue.repeat, characterId, selected.saveHash);
      return 'accepted';
    } catch (error) {
      return ['busy', 'invalid-queue'].includes(error.message) ? error.message : 'failed';
    }
  }

  function schedule(connection, ms) {
    if (device !== connection) return;
    timer = setTimeout(() => void poll(connection), ms);
    timer.unref();
  }

  async function poll(connection) {
    try {
      const { characterId, queues } = localQueues();
      const { state: runnerState, step, stepKey, remaining, current, target, goalType, estimatedRemaining, resumeId, code, retries, history } =
        runner?.status() ?? { state: 'unavailable' };
      const result = await api('poll', {
        queues: queues.map(({ id, name, revision }) => ({ id, name, revision })),
        ready: /^[a-f0-9]{32}$/.test(characterId ?? ''),
        busy: runner?.active() ?? false, reliableDelivery: true,
        ...(syncSave && { syncSave: true }),
        ...(runner?.restart && { restart: true }),
        run: { state: runnerState, step, stepKey, remaining, current, target, goalType, estimatedRemaining, resumeId, code, retries, history, compatibility: compatibility() }, ack: connection.ack
      }, connection.headers, AbortSignal.any([connection.abort.signal, AbortSignal.timeout(10000)]));
      if (device !== connection) return;
      if (result.status === 401) {
        disable(false);
        state = 'unbound';
        return;
      }
      if (result.status !== 200 || !result.data) throw new Error('remote-unavailable');
      state = 'online';
      connection.ack = undefined;
      const { command } = result.data;
      if (command) {
        const now = Date.now();
        for (const [id, entry] of connection.completed) if (entry.expires <= now) connection.completed.delete(id);
        let entry = connection.completed.get(command.id);
        if (!entry) {
          entry = { expires: command.expires, result: await execute(command, connection.abort.signal) };
          if (device !== connection) return;
          connection.completed.set(command.id, entry);
        }
        connection.ack = { id: command.id, result: entry.result };
      }
      schedule(connection, interval);
    } catch {
      if (device !== connection) return;
      state = 'offline';
      schedule(connection, Math.max(interval, 5000));
    }
  }

  function disable(disconnect = true, paused = false) {
    if (paused && pauseFile) {
      try { fs.writeFileSync(pauseFile, 'paused\n'); } catch { /* The account also records the pause. */ }
    }
    generation++;
    clearTimeout(timer);
    const connection = device;
    device = undefined;
    state = 'disabled';
    connection?.abort.abort();
    if (disconnect && connection) return api('disconnect', { paused }, connection.headers).catch(() => {});
  }

  async function enable(name = 'Windows') {
    if (!runner && !syncSave) return 'unavailable';
    if (device) return state;
    if (enabling) return 'connecting';
    const cookie = accountCookie();
    if (!cookie) return 'sign-in';
    enabling = true;
    const started = ++generation;
    try {
      const installation = installationFile ? readRemoteInstallation(installationFile) : undefined;
      const item = await api('devices', { name, installation }, { Cookie: cookie, Origin: accountOrigin });
      if (item.status !== 201 || typeof item.data?.token !== 'string') {
        return item.status === 401 ? 'sign-in' : item.data?.error === 'device-limit' ? 'device-limit' : 'unavailable';
      }
      const connection = { headers: { Authorization: 'Bearer ' + item.data.token }, abort: new AbortController(), completed: new Map() };
      if (started !== generation) {
        void api('disconnect', { paused: false }, connection.headers).catch(() => {});
        return state;
      }
      device = connection;
      if (pauseFile) {
        try { fs.unlinkSync(pauseFile); } catch { /* Missing or read-only local marker. */ }
      }
      state = 'connecting';
      void poll(connection);
      return state;
    } catch {
      return 'unavailable';
    } finally {
      enabling = false;
    }
  }

  async function devices(restore = false) {
    const cookie = accountCookie();
    if (!cookie) return [];
    const started = generation;
    const result = await api('devices', undefined, { Cookie: cookie });
    if (started !== generation || accountCookie() !== cookie) return [];
    if (result.status !== 200 || !Array.isArray(result.data)) throw new Error('remote-unavailable');
    const installation = installationFile && fs.existsSync(installationFile) ? readRemoteInstallation(installationFile) : undefined;
    const entries = result.data.map(row => ({
      id: row.id, name: row.name, online: row.online, paused: row.paused,
      local: !!installation && row.installation === installation
    }));
    const local = entries.find(row => row.local);
    if (restore && local && !local.paused && state === 'disabled' && !(pauseFile && fs.existsSync(pauseFile))) {
      await enable(local.name);
    }
    return entries;
  }

  return { enable, disable, devices, status: () => runner || syncSave ? enabling ? 'connecting' : state : 'unavailable' };
}

module.exports = { createRemoteQueue };
