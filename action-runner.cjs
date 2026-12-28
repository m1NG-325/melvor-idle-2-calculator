const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { directQueueSkills } = require('./game-bridge.cjs');

const restartErrors = ['restart-conflict', 'restart-save', 'restart-unresponsive', 'restart-multiple', 'restart-unverified', 'restart-window', 'restart-timeout', 'restart-failed'];
const connectionErrors = [...restartErrors, 'character-not-found', 'game-already-open', 'bridge-unavailable', 'bridge-build', 'bridge-package',
  'bridge-override-conflict', 'direct-link-failed', 'queue-no-space'];

function createActionRunner(bridge, targets, { wait = delay, checkEvery = 1500,
  characterTimeout = 90000, now = () => performance.now(), report = () => {}, toolSlots = {}, items = {},
  loadCheckpoint, saveCheckpoint, masteryComplete, resolveCharacter } = {}) {
  let controller;
  let queueTask;
  let restartTask;
  let equipmentPending = false;
  let checkpoint;
  let activePlan;
  let activeCharacterId;
  let resuming;
  let runStartedAt;
  let history = [];
  let masterySkipped = [];
  function record({ step, round, stepKey }, reason) {
    if (reason === 'skipped-mastery') masterySkipped.push(step);
    history = [...history.slice(-11), { step, round, stepKey, reason }];
  }
  let status = { state: 'idle', skills: directQueueSkills };
  function storeCheckpoint(value) {
    checkpoint = value;
    try { saveCheckpoint?.(value); } catch (error) {
      report('queue_checkpoint_error', { code: error?.code });
    }
  }
  const setStatus = (state, detail = {}) => {
    if (state !== status.state && !['running', 'paused', 'switching'].includes(state)) {
      report('queue_state', { state, step: detail.step, round: detail.round, code: detail.code, retries: detail.retries });
    }
    status = { state, skills: directQueueSkills, ...detail };
  };

  function normalizeSteps(steps, character) {
    if (typeof character !== 'string' || !character.trim() || character.length > 120 ||
        !Array.isArray(steps) || !steps.length || steps.length > 200) {
      throw new Error('invalid-queue');
    }
    return steps.map(step => {
      const definition = targets.get(step?.key);
      if (!definition || !Number.isInteger(step.minutes) || step.minutes < 0 || step.minutes > 1440) {
        throw new Error('invalid-queue');
      }
      let goal;
      if (step.goal != null) {
        const { type, value, item } = step.goal;
        const max = type === 'level' ? 120 : 1000000000;
        const items = type === 'item' || type === 'owned' ? definition.items :
          type === 'spent' || type === 'remaining' ? definition.materials : null;
        const itemGoal = ['item', 'owned', 'spent', 'remaining'].includes(type);
        const min = type === 'remaining' ? 0 : 1;
        if (!['level', 'item', 'owned', 'spent', 'remaining', 'recipes'].includes(type) ||
            !Number.isInteger(value) || value < min || value > max ||
            (type === 'recipes' && !definition.crafting && !['Fishing', 'Mining', 'Woodcutting'].includes(definition.skill)) ||
            (itemGoal && !items?.includes(item))) throw new Error('invalid-queue');
        goal = itemGoal ? { type, value, item } : { type, value };
      }
      let skipWhenStock;
      if (step.skipWhenStock != null) {
        if (!Array.isArray(step.skipWhenStock) || !step.skipWhenStock.length || step.skipWhenStock.length > 20) {
          throw new Error('invalid-queue');
        }
        skipWhenStock = step.skipWhenStock.map(entry => {
          if (typeof entry?.item !== 'string' || !Object.hasOwn(items, entry.item) ||
              !Number.isSafeInteger(entry.value) || entry.value < 1 || entry.value > 1000000000) {
            throw new Error('invalid-queue');
          }
          return { item: entry.item, value: entry.value };
        });
      }
      const { skill, target, path } = definition;
      let loadout;
      if (step.loadout != null) {
        const slots = toolSlots[skill] ?? [];
        if (!Array.isArray(step.loadout) || step.loadout.length > slots.length) throw new Error('invalid-queue');
        const selectedSlots = new Set();
        const selectedItems = new Set();
        loadout = step.loadout.map(entry => {
          const slot = slots.find(row => row.id === entry?.slot);
          const item = entry?.item;
          if (!slot || selectedSlots.has(slot.id) ||
              (item !== null && (typeof item !== 'string' || selectedItems.has(item) ||
                !Object.hasOwn(items, item) || items[item].skillTool?.slotType !== slot.type))) throw new Error('invalid-queue');
          selectedSlots.add(slot.id);
          if (item !== null) selectedItems.add(item);
          return { slot: slot.id, item };
        });
      }
      return { key: definition.key ?? step.key, skill, target, ...(path && { path }), minutes: step.minutes,
        ...(typeof step.masteryTask === 'string' && /^[\w-]{1,120}$/.test(step.masteryTask) && {
          masteryTask: step.masteryTask,
          ...(typeof step.masterySkill === 'string' && /^[\w-]{1,64}$/.test(step.masterySkill) && { masterySkill: step.masterySkill }),
          ...(step.masteryPrep === true && { masteryPrep: true })
        }),
        ...(goal && { goal }), ...(loadout?.length && { loadout }), ...(skipWhenStock && { skipWhenStock }) };
    });
  }

  try {
    const saved = loadCheckpoint?.();
    if (saved && /^[a-f0-9-]{36}$/i.test(saved.id) && /^[a-f0-9]{32}$/i.test(saved.characterId) &&
        Number.isSafeInteger(saved.index) && saved.index >= 0 && saved.index < saved.steps?.length &&
        Number.isSafeInteger(saved.round) && saved.round > 0) {
      const steps = normalizeSteps(saved.steps, saved.character);
      const [step] = normalizeSteps([saved.step], saved.character);
      if (step.key === steps[saved.index].key) {
        checkpoint = { ...saved, steps, step };
        setStatus('resume-available', { step: saved.index + 1, totalSteps: steps.length, round: saved.round,
          stepKey: step.key, resumeId: saved.id });
        if (Array.isArray(saved.masterySkipped)) masterySkipped = saved.masterySkipped.filter(Number.isSafeInteger).slice(-200);
        if (Array.isArray(saved.history)) history = saved.history.slice(-12);
      }
    }
  } catch { report('queue_checkpoint_invalid', {}); }

  async function run(steps, character, characterId, saveHash, repeat, signal, resume, restartGame) {
    const totalSteps = steps.length;
    let round = (resume?.round ?? 1) - 1;
    function verifiedComplete(step) {
      if (!step.masteryTask || !characterId || !masteryComplete) return false;
      try { return masteryComplete(characterId, step.masterySkill ?? step.skill, step.masteryTask) === true; }
      catch { return false; } // Never skip on a partial write or an unreadable save.
    }
    // Avoid launching the game at all when the remaining queue is already complete.
    const allDone = steps.slice(resume?.index ?? 0).every(verifiedComplete);
    setStatus('connecting', { totalSteps });
    if (!allDone && restartGame) {
      setStatus('restarting', { totalSteps });
      try {
        await bridge.restart(signal);
      } catch (error) {
        if (signal.aborted || connectionErrors.includes(error?.message)) throw error;
        throw new Error('restart-failed', { cause: error });
      }
    } else if (!allDone) await bridge.connect(signal);
    if (!allDone && resume && resolveCharacter) {
      // Closing the game may have just written a new save. Do not reuse a pre-exit hash.
      const fresh = resolveCharacter(characterId);
      if (!fresh) throw new Error('character-not-found');
      character = fresh.name ?? character;
      saveHash = fresh.saveHash;
    }
    let ranStep;
    do {
      round++;
      if (!resume) masterySkipped = [];
      ranStep = !allDone && (resume?.ranStep ?? false);
      for (let index = resume?.index ?? 0; index < steps.length; index++) {
        const step = resume?.step ?? steps[index];
        const resumedStepElapsed = Math.max(0, Number(resume?.stepElapsed) || 0);
        resume = undefined;
        const stepNumber = index + 1;
        const runStep = { step: stepNumber, totalSteps, round, stepKey: step.key, goalType: step.goal?.type };
        const lease = randomUUID();
        let mayOwnAction = false;
        let started = false;
        let characterDeadline;
        let latestProgress;
        let stepElapsed = 0;
        const timing = () => ({ stepElapsed: resumedStepElapsed + stepElapsed });
        let lastCheckpointAt = -Infinity;
        const checkpointId = randomUUID();
        async function sendWithRetry(operation, payload, duration) {
          const deadline = now() + 90000;
          for (let retries = 1; ; retries++) {
            try {
              return await bridge.send(operation, payload, signal);
            } catch (error) {
              const code = error?.code ?? error?.message;
              if (signal.aborted || !['bridge-unavailable', 'EACCES', 'EPERM', 'EBUSY', 'ENOENT'].includes(code) ||
                  bridge.connected?.() !== true) throw error;
              if (now() >= deadline || retries >= 15) {
                report('queue_connection_timeout', { operation, step: stepNumber, round, code, retries });
                throw new Error('bridge-unavailable', { cause: error });
              }
              if ([1, 5, 10].includes(retries)) report('queue_connection_retry', { operation, step: stepNumber, round, code, retries });
              setStatus('reconnecting', { ...runStep, ...latestProgress, ...timing(), duration, code, retries });
              await wait(Math.min(10000, 1000 * retries), undefined, { signal });
            }
          }
        }
        function saveProgress() {
          const value = { id: checkpointId, steps, character, characterId, repeat, index, round, step, ranStep, history, masterySkipped, ...timing() };
          if (latestProgress?.current !== undefined && ['item', 'spent', 'recipes'].includes(step.goal?.type)) {
            const remaining = Math.max(1, (latestProgress.target ?? step.goal.value) - latestProgress.current);
            value.step = { ...step, goal: { ...step.goal, value: remaining } };
          }
          if (latestProgress?.remaining > 0 && step.minutes > 0) {
            value.step = { ...value.step, minutes: Math.ceil(latestProgress.remaining / 60000) };
          }
          if (!resolveCharacter) value.saveHash = saveHash;
          storeCheckpoint(value);
          lastCheckpointAt = now();
        }
        function interrupted(state) {
          record(runStep, state);
          saveProgress();
          setStatus(state, { ...runStep, ...timing(), resumeId: checkpointId });
        }
        try {
          let nextMasteryCheck = -Infinity;
          function taskFinished() {
            if (!step.masteryTask || !characterId || !masteryComplete || now() < nextMasteryCheck) return false;
            nextMasteryCheck = now() + 15000;
            return verifiedComplete(step);
          }
          if (allDone || taskFinished()) {
            record(runStep, 'skipped-mastery');
            continue;
          }
          saveProgress();
          setStatus('switching', { ...runStep, ...timing() });
          while (true) {
            signal.throwIfAborted();
            if (characterDeadline !== undefined && now() >= characterDeadline) {
              interrupted('character-timeout');
              return;
            }
            mayOwnAction = true;
            const { key, masteryTask, masterySkill, masteryPrep, ...command } = step;
            const result = await sendWithRetry('start', { ...command, character, characterId, lease,
              ...(saveHash && { saveHash }) });
            if (result === 'started') {
              runStartedAt ??= Date.now();
              started = ranStep = true;
              break;
            }
            mayOwnAction = false;
            if (result === 'completed' || result === 'skipped-stock') {
              record(runStep, result === 'skipped-stock' || step.goal?.type === 'owned' ? 'skipped-stock' : 'goal-already-met');
              break;
            }
            setStatus(result, runStep);
            if (!['character-required', 'character-loading', 'character-mismatch', 'paused'].includes(result)) {
              interrupted(result);
              return;
            }
            if (result === 'paused') {
              characterDeadline = undefined;
              await wait(2000, undefined, { signal });
            } else {
              characterDeadline ??= now() + characterTimeout;
              const remaining = characterDeadline - now();
              await wait(Math.max(0, Math.min(2000, remaining)), undefined, { signal });
            }
          }
          if (!started) continue;
          const duration = step.minutes * 60000;
          let initial = ['item', 'spent', 'recipes'].includes(step.goal?.type) ? 0 : undefined;
          let lastSample = now();
          let lastTick = lastSample;
          let stalled = false;
          let activeElapsed = 0;
          setStatus('running', { ...runStep, ...timing(), duration, remaining: duration || -1 });
          while (true) {
            await wait(checkEvery, undefined, { signal });
            const next = await sendWithRetry('inspect', { lease }, duration);
            const progress = /^(running|paused):(-?\d+)(?::(\d+):(\d+))?(?:@(\d+))?$/.exec(next);
            if (progress) {
              if (progress[1] === 'running' && taskFinished()) {
                const stopped = await sendWithRetry('stop', { lease }, duration);
                mayOwnAction = stopped !== 'stopped' && stopped !== 'action-changed';
                if (stopped !== 'stopped') {
                  interrupted(stopped === 'action-changed' ? stopped : 'bridge-unavailable');
                  return;
                }
                record(runStep, 'mastery-complete');
                break;
              }
              const current = progress[3] == null ? undefined : Number(progress[3]);
              const target = progress[4] == null ? undefined : Number(progress[4]);
              const sampled = now();
              const remaining = Number(progress[2]);
              if (progress[5] !== undefined) stepElapsed = Number(progress[5]);
              else if (remaining >= 0) stepElapsed = Math.max(0, duration - remaining);
              else if (progress[1] === 'running' && status.state === 'running') stepElapsed += Math.round(sampled - lastSample);
              // Lack of drops is normal. Only flag a frozen game timer, never an unchanged item counter.
              if (progress[1] !== 'running' || status.state !== 'running' ||
                  (progress[5] === undefined && remaining < 0) || status.stepElapsed !== timing().stepElapsed ||
                  status.remaining !== remaining || status.current !== current) lastTick = sampled;
              const frozen = sampled - lastTick >= 60000;
              if (frozen !== stalled) report(frozen ? 'queue_clock_stalled' : 'queue_clock_resumed',
                { step: stepNumber, round });
              stalled = frozen;
              latestProgress = { current, target, remaining };
              if (sampled - lastCheckpointAt >= 15000 || (current !== undefined && current !== status.current &&
                  sampled - lastCheckpointAt >= 3000)) saveProgress();
              if (initial !== undefined && status.state === 'running' && progress[1] === 'running') {
                activeElapsed += remaining >= 0 && status.remaining >= remaining ?
                  status.remaining - remaining : Math.max(0, sampled - lastSample);
              }
              lastSample = sampled;
              initial ??= current;
              const completed = (current - initial) / (target - initial);
              const estimatedRemaining = completed > 0 && activeElapsed > 0 ?
                Math.max(0, Math.ceil(activeElapsed * (1 / completed - 1))) : undefined;
              setStatus(progress[1], { ...runStep, ...timing(), duration, remaining, initial, current, target, ...(stalled && { stalled }),
                ...(estimatedRemaining <= 365 * 86400000 && { estimatedRemaining }) });
              continue;
            }
            if (['completed', 'action-changed', 'goal-timeout', 'goal-product-unavailable'].includes(next)) mayOwnAction = false;
            if (next === 'completed') {
              record(runStep, step.goal ? 'goal-met' : 'time-complete');
              break;
            }
            interrupted(next);
            return;
          }
        } catch (error) {
          if (!signal.aborted) report('queue_step_error', { step: stepNumber, round,
            operation: started ? 'inspect' : 'start', code: /^[A-Z_]{2,24}$/.test(error?.code) ? error.code :
              connectionErrors.includes(error?.message) || error?.message === 'game-closed' ? error.message : 'unexpected' });
          if (!signal.aborted && (['bridge-unavailable', 'game-closed'].includes(error.message) || started)) {
            interrupted(['bridge-unavailable', 'game-closed'].includes(error.message) ? error.message : 'failed');
            return;
          }
          throw error;
        } finally {
          if (mayOwnAction) {
            if (signal.aborted) setStatus('cancelling', runStep);
            const keep = signal.reason?.keepAction === true;
            const result = await bridge.send('stop', keep ? { lease, keep } : { lease },
              AbortSignal.timeout(5000), 4500)
              .catch(() => 'bridge-unavailable');
            if (signal.aborted && result !== 'stopped' && result !== 'action-changed') {
              setStatus('cancel-unconfirmed', runStep);
            }
          }
          if (signal.aborted) {
            record(runStep, status.state === 'cancel-unconfirmed' ? 'cancel-unconfirmed' : 'cancelled');
            saveProgress();
            setStatus(status.state === 'cancel-unconfirmed' ? 'cancel-unconfirmed' : 'cancelled',
              { ...runStep, resumeId: checkpointId });
          }
        }
      }
    } while (repeat && ranStep);
    if (!signal.aborted) {
      storeCheckpoint(undefined);
      setStatus('completed', { totalSteps, round });
    }
  }

  function launch(steps, character, repeat, characterId, saveHash, resume, restartGame = false) {
    if (!resume) {
      history = [];
      masterySkipped = [];
      storeCheckpoint({ id: randomUUID(), steps, character, characterId, repeat,
        index: 0, round: 1, step: steps[0], ranStep: false, ...(!resolveCharacter && { saveHash }) });
    }
    runStartedAt = undefined;
    activeCharacterId = characterId;
    resuming = Boolean(resume);
    controller = new AbortController();
    activePlan = steps.map(({ key, minutes, goal, loadout, skipWhenStock, masteryTask, masterySkill, masteryPrep }) => ({
      key, minutes, goal, loadout, skipWhenStock,
      ...(masteryTask && { masteryTask }), ...(masterySkill && { masterySkill }), ...(masteryPrep && { masteryPrep })
    }));
    const { signal } = controller;
    queueTask = run(steps, character, characterId, saveHash, repeat === true, signal, resume, restartGame).catch(error => {
      if (status.state !== 'cancel-unconfirmed') {
        setStatus(signal.aborted ? 'cancelled' : connectionErrors.includes(error?.message) ? error.message : 'failed',
          checkpoint ? { step: checkpoint.index + 1, stepKey: checkpoint.step.key, totalSteps: steps.length,
            round: checkpoint.round, resumeId: checkpoint.id } : {});
      }
    }).finally(() => { controller = undefined; queueTask = undefined; activePlan = undefined; });
    return status;
  }

  return {
    status: (includePlan = false) => restartTask ? { state: 'restarting', skills: directQueueSkills } : {
      ...status, ...(masterySkipped.length && { masterySkipped: [...masterySkipped] }), ...(history.length && { history }),
      ...(!controller && checkpoint && { resumeId: checkpoint.id, resumeCharacterId: checkpoint.characterId,
        ...(includePlan && { resumeStep: { key: checkpoint.step.key, minutes: checkpoint.step.minutes,
          goal: checkpoint.step.goal, number: checkpoint.index + 1, total: checkpoint.steps.length } }) }),
      ...(includePlan && activePlan && { plan: activePlan, characterId: activeCharacterId, resuming }),
      ...(includePlan && runStartedAt && { runStartedAt })
    },
    active: () => Boolean(controller || restartTask || equipmentPending),
    restart: typeof bridge.restart === 'function' ? () => {
      if (restartTask || equipmentPending) throw new Error('busy');
      controller?.abort();
      restartTask = Promise.resolve(queueTask).then(() => bridge.restart(AbortSignal.timeout(100000)))
        .then(() => setStatus('game-restarted'), error => setStatus(restartErrors.includes(error.message) ? error.message : 'restart-failed'))
        .finally(() => { restartTask = undefined; });
    } : undefined,
    resume(id, requestedCharacter, restartGame = false) {
      if (controller || restartTask || equipmentPending) throw new Error('busy');
      if (!checkpoint || checkpoint.id !== id) throw new Error('queue-changed');
      if (restartGame && (status.state !== 'game-already-open' || !bridge.restart)) throw new Error('queue-changed');
      const { steps, character, repeat, characterId, saveHash } = checkpoint;
      if (requestedCharacter && characterId !== requestedCharacter) throw new Error('character-mismatch');
      const selected = resolveCharacter?.(characterId);
      if (resolveCharacter && !selected) throw new Error('character-not-found');
      return launch(steps, selected?.name ?? character, repeat, characterId,
        resolveCharacter ? selected.saveHash : saveHash, checkpoint, restartGame);
    },
    start(steps, character, repeat, characterId, saveHash) {
      if (controller || restartTask || equipmentPending) throw new Error('busy');
      return launch(normalizeSteps(steps, character), character, repeat, characterId, saveHash);
    },
    async slayerPreset(characterId, token = undefined) {
      // A read-only probe may share a running character, never a swap.
      if (restartTask || equipmentPending || (controller &&
          (token !== undefined || status.state !== 'running' || characterId !== activeCharacterId))) throw new Error('busy');
      if (token !== undefined && (typeof token !== 'string' || !/^[A-F0-9]{64}$/.test(token))) throw new Error('invalid-queue');
      if (!bridge.connected()) return { state: 'game-closed' };
      equipmentPending = true;
      try {
        const result = await bridge.send(token ? 'slayer-swap' : 'slayer-probe',
          { characterId, lease: randomUUID(), token }, AbortSignal.timeout(6000), 5000);
        if (!token && result?.startsWith('{')) return { state: 'ok', preset: JSON.parse(result) };
        return { state: result };
      } finally {
        equipmentPending = false;
      }
    },

    async equipCombat(equipment, characterId, saveHash) {
      if (controller || restartTask || equipmentPending) throw new Error('busy');
      if (!Array.isArray(equipment) || !equipment.length || equipment.length > 32 ||
          !equipment.every(row => typeof row?.slot === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(row.slot) &&
            (row.id === null || typeof row.id === 'string' && Object.hasOwn(items, row.id) &&
              Number.isSafeInteger(row.quantity) && row.quantity > 0 && row.quantity <= 2147483647)) ||
          new Set(equipment.map(row => row.slot)).size !== equipment.length) throw new Error('invalid-queue');
      equipmentPending = true;
      try {
        const signal = AbortSignal.timeout(90000);
        await bridge.connect(signal);
        const lease = randomUUID();
        const payload = { characterId, lease, equipment: equipment.map(({ slot, id, quantity }) => ({ slot, id, quantity })),
          ...(saveHash && { saveHash }) };
        for (;;) {
          const result = await bridge.send('equip-combat', payload, signal);
          if (!['character-required', 'character-loading'].includes(result)) return result;
          await wait(1200, undefined, { signal });
        }
      } finally {
        equipmentPending = false;
      }
    },
    cancel({ keepAction = false } = {}) {
      controller?.abort({ keepAction });
    }
  };
}

module.exports = { createActionRunner };
