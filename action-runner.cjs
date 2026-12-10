const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { directQueueSkills } = require('./game-bridge.cjs');

function createActionRunner(bridge, targets, { wait = delay, checkEvery = 1500,
  characterTimeout = 90000, now = () => performance.now(), report = () => {}, toolSlots = {}, items = {},
  loadCheckpoint, saveCheckpoint, resolveCharacter,
  // "Close the game during long steps": measure for a minute, close only when more than 10 minutes remain,
  // reopen about 10% (at least 3 minutes) before the estimated end, and never stay closed past the
  // game's 24-hour offline cap.
  measureBeforeClose = 60000, closeMinRemaining = 10 * 60000, autosaveWait = 25000,
  reopenLeadMin = 3 * 60000, reopenLeadShare = 0.1, maxClosed = 20 * 3600000 } = {}) {
  let controller;
  let queueTask;
  let restartTask;
  let checkpoint;
  let activePlan;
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
            (type === 'recipes' && !definition.crafting) || (itemGoal && !items?.includes(item))) throw new Error('invalid-queue');
        goal = itemGoal ? { type, value, item } : { type, value };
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
        ...(goal && { goal }), ...(loadout?.length && { loadout }) };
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
        checkpoint = { ...saved, steps, step, options: saved.options?.closeGame === true ? { closeGame: true } : undefined };
        setStatus('resume-available', { step: saved.index + 1, totalSteps: steps.length, round: saved.round,
          stepKey: step.key, resumeId: saved.id });
      }
    }
  } catch { report('queue_checkpoint_invalid', {}); }

  async function run(steps, character, characterId, saveHash, repeat, signal, resume, restartGame, options) {
    const totalSteps = steps.length;
    const closeGame = options?.closeGame === true && typeof bridge.close === 'function';
    // A pinned save stops matching once the game has saved and closed, so only send it until the first close.
    let activeSaveHash = saveHash;
    let round = (resume?.round ?? 1) - 1;
    setStatus('connecting', { totalSteps });
    if (restartGame) await bridge.restart(signal);
    else await bridge.connect(signal);
    let ranStep;
    do {
      round++;
      ranStep = resume?.ranStep ?? false;
      for (let index = resume?.index ?? 0; index < steps.length; index++) {
        let step = resume?.step ?? steps[index];
        let elapsedBefore = Math.max(0, Number(resume?.stepElapsed) || 0);
        resume = undefined;
        const stepNumber = index + 1;
        const checkpointId = randomUUID();
        // Steps whose progress can't be measured after a restart stay with the game open.
        let keepOpen = !closeGame || step.goal?.type === 'recipes';
        // Set after reopening: the game may still be running the action from before it closed, without a lease.
        let carried = false;
        stepAttempts: while (true) {
          const runStep = { step: stepNumber, totalSteps, round, stepKey: step.key, goalType: step.goal?.type };
          let lease = randomUUID();
          let mayOwnAction = false;
          let started = false;
          let offline = false;
          let closedAt;
          let characterDeadline;
          let latestProgress;
          let stepElapsed = 0;
          let nextAttempt;
          const timing = () => ({ stepElapsed: elapsedBefore + stepElapsed });
          let lastCheckpointAt = -Infinity;
          async function sendWithRetry(operation, payload, duration) {
            for (let retries = 1; ; retries++) {
              try {
                return await bridge.send(operation, payload, signal);
              } catch (error) {
                const code = error?.code ?? error?.message;
                if (signal.aborted || !['bridge-unavailable', 'EACCES', 'EPERM', 'EBUSY', 'ENOENT'].includes(code) ||
                    bridge.connected?.() !== true) throw error;
                if ([1, 5, 15].includes(retries)) report('queue_connection_retry', { operation, step: stepNumber, round, code, retries });
                setStatus('reconnecting', { ...runStep, ...latestProgress, ...timing(), duration, code, retries });
                await wait(Math.min(10000, 1000 * retries), undefined, { signal });
              }
            }
          }
          function saveProgress() {
            const value = { id: checkpointId, steps, character, characterId, repeat, index, round, step, ranStep, ...timing(),
              ...(options && { options }) };
            if (latestProgress?.current !== undefined && ['item', 'spent', 'recipes'].includes(step.goal?.type)) {
              const remaining = Math.max(1, (latestProgress.target ?? step.goal.value) - latestProgress.current);
              value.step = { ...step, goal: { ...step.goal, value: remaining } };
            }
            if (latestProgress?.remaining > 0 && step.minutes > 0) {
              value.step = { ...value.step, minutes: Math.ceil(latestProgress.remaining / 60000) };
            }
            if (!resolveCharacter) value.saveHash = activeSaveHash;
            storeCheckpoint(value);
            lastCheckpointAt = now();
          }
          function interrupted(state) {
            saveProgress();
            setStatus(state, { ...runStep, ...timing(), resumeId: checkpointId });
          }
          // Claim the action the game carried through the restart, without a goal, and stop it. Right after reopening
          // the save may still be loading, so wait for it like a normal start. False if the character never loaded.
          async function stopCarried() {
            const { key, goal, loadout, ...command } = step;
            const claim = randomUUID();
            let deadline;
            while (true) {
              signal.throwIfAborted();
              const result = await sendWithRetry('start', { ...command, minutes: 1, character, characterId, lease: claim });
              if (result === 'started') {
                await sendWithRetry('stop', { lease: claim });
                break;
              }
              // Anything else means the carried action isn't running (or was already replaced).
              if (!['character-required', 'character-loading', 'paused'].includes(result)) break;
              if (result !== 'paused') {
                deadline ??= now() + characterTimeout;
                if (now() >= deadline) return false;
              }
              await wait(2000, undefined, { signal });
            }
            carried = false;
            return true;
          }
          // Let the game carry the step on through offline progress, then reopen it shortly before the step ends.
          async function runClosed(left) {
            const { key, ...command } = step;
            let resumeStep = step;
            if (step.goal?.type === 'item' || step.goal?.type === 'spent') {
              // Progress on these goals is only counted while the game runs. Switch to a bank-total goal that
              // survives a restart: release the action without stopping it, then claim it again with an absolute
              // goal to read the current bank count.
              const still = Math.max(1, (latestProgress.target ?? step.goal.value) - (latestProgress.current ?? 0));
              const absolute = step.goal.type === 'item' ?
                { type: 'owned', item: step.goal.item, value: 1000000000 } : { type: 'remaining', item: step.goal.item, value: 0 };
              await sendWithRetry('stop', { lease, keep: true });
              mayOwnAction = false;
              lease = randomUUID();
              mayOwnAction = true;
              const probe = await sendWithRetry('start', { ...command, goal: absolute, character, characterId, lease,
                ...(activeSaveHash && { saveHash: activeSaveHash }) });
              const reading = probe === 'started' &&
                /^(?:running|paused):-?\d+:(\d+):\d+(?:@\d+)?$/.exec(await sendWithRetry('inspect', { lease }));
              if (!reading) {
                // Couldn't switch; continue the remaining goal with the game open.
                if (probe !== 'started') mayOwnAction = false;
                keepOpen = true;
                nextAttempt = probe === 'completed' ? null : { ...step, goal: { ...step.goal, value: still } };
                return;
              }
              const bank = Number(reading[1]);
              if (step.goal.type === 'spent' && bank < still) {
                // The bank can't cover the rest, and a bank-total goal would count running out as done.
                keepOpen = true;
                nextAttempt = { ...step, goal: { ...step.goal, value: still } };
                return;
              }
              resumeStep = { ...step, goal: step.goal.type === 'item' ?
                { type: 'owned', item: step.goal.item, value: bank + still } :
                { type: 'remaining', item: step.goal.item, value: Math.max(0, bank - still) } };
            }
            const timeLimit = step.minutes > 0 ? latestProgress.remaining : undefined;
            step = resumeStep;
            latestProgress = { remaining: latestProgress.remaining };
            saveProgress();
            // The game saves locally every 10 seconds; make sure the save already holds the running step.
            setStatus('closing', { ...runStep, ...timing() });
            await wait(autosaveWait, undefined, { signal });
            try {
              await bridge.close(signal);
            } catch (error) {
              if (signal.aborted) throw error;
              keepOpen = true;
              nextAttempt = resumeStep;
              return;
            }
            mayOwnAction = false;
            offline = true;
            activeSaveHash = undefined;
            closedAt = now();
            const lead = Math.max(reopenLeadMin, left * reopenLeadShare);
            const sleep = Math.min(maxClosed, Math.max(0, left - autosaveWait - lead));
            setStatus('offline', { ...runStep, ...timing(), reopenAt: Date.now() + sleep, closedFor: sleep });
            await wait(sleep, undefined, { signal });
            stepElapsed += Math.round(now() - closedAt);
            offline = false;
            setStatus('reopening', { ...runStep, ...timing() });
            try {
              await bridge.connect(signal);
            } catch (error) {
              if (signal.aborted) throw error;
              // The goal progress read before closing is stale, but the time left is known: keep it, so resuming runs
              // only what remains of a timed step.
              latestProgress = timeLimit !== undefined ? { remaining: Math.max(60000, timeLimit - (now() - closedAt)) } : undefined;
              interrupted(['game-already-open', 'bridge-build', 'direct-link-failed'].includes(error.message) ?
                error.message : 'bridge-unavailable');
              return 'failed';
            }
            carried = true;
            if (timeLimit !== undefined) {
              const minutes = Math.ceil((timeLimit - (now() - closedAt) - autosaveWait) / 60000);
              if (minutes <= 0) {
                // The timed part of the step ran out while the game was closed.
                if (!step.goal && !(await stopCarried())) {
                  setStatus('character-timeout', { step: stepNumber });
                  return 'failed';
                }
                nextAttempt = step.goal ? { ...resumeStep, minutes: 1 } : null;
                return;
              }
              resumeStep = { ...resumeStep, minutes: Math.min(1440, minutes) };
            }
            nextAttempt = resumeStep;
          }
          try {
            saveProgress();
            setStatus('switching', { ...runStep, ...timing() });
            while (true) {
              signal.throwIfAborted();
              if (characterDeadline !== undefined && now() >= characterDeadline) {
                setStatus('character-timeout', { step: stepNumber });
                return;
              }
              mayOwnAction = true;
              const { key, ...command } = step;
              const result = await sendWithRetry('start', { ...command, character, characterId, lease,
                ...(activeSaveHash && { saveHash: activeSaveHash }) });
              if (result === 'started') {
                started = ranStep = true;
                carried = false;
                break;
              }
              mayOwnAction = false;
              if (result === 'completed') {
                // Reached offline: the bridge didn't take the action over, so it would otherwise keep running.
                if (carried && !(await stopCarried())) {
                  setStatus('character-timeout', { step: stepNumber });
                  return;
                }
                break;
              }
              setStatus(result, runStep);
              if (!['character-required', 'character-loading', 'character-mismatch', 'paused'].includes(result)) {
                if (['materials', 'locked', 'hunting-trap', 'action-in-use',
                  'loadout-unavailable', 'loadout-locked', 'loadout-missing', 'loadout-failed'].includes(result)) interrupted(result);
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
            if (!started) break stepAttempts;
            const duration = step.minutes * 60000;
            let initial = ['item', 'spent', 'recipes'].includes(step.goal?.type) ? 0 : undefined;
            let lastSample = now();
            const startedAt = lastSample;
            let activeElapsed = 0;
            setStatus('running', { ...runStep, ...timing(), duration, remaining: duration || -1 });
            while (true) {
              await wait(checkEvery, undefined, { signal });
              const next = await sendWithRetry('inspect', { lease }, duration);
              const progress = /^(running|paused):(-?\d+)(?::(\d+):(\d+))?(?:@(\d+))?$/.exec(next);
              if (progress) {
                const current = progress[3] == null ? undefined : Number(progress[3]);
                const target = progress[4] == null ? undefined : Number(progress[4]);
                const sampled = now();
                const remaining = Number(progress[2]);
                if (progress[5] !== undefined) stepElapsed = Number(progress[5]);
                else if (remaining >= 0) stepElapsed = Math.max(0, duration - remaining);
                else if (progress[1] === 'running' && status.state === 'running') stepElapsed += Math.round(sampled - lastSample);
                latestProgress = { current, target, remaining };
                if (sampled - lastCheckpointAt >= 15000) saveProgress();
                if (initial !== undefined && status.state === 'running' && progress[1] === 'running') {
                  activeElapsed += remaining >= 0 && status.remaining >= remaining ?
                    status.remaining - remaining : Math.max(0, sampled - lastSample);
                }
                lastSample = sampled;
                initial ??= current;
                const completed = (current - initial) / (target - initial);
                const estimatedRemaining = completed > 0 && activeElapsed > 0 ?
                  Math.max(0, Math.ceil(activeElapsed * (1 / completed - 1))) : undefined;
                setStatus(progress[1], { ...runStep, ...timing(), duration, remaining, initial, current, target,
                  ...(estimatedRemaining <= 365 * 86400000 && { estimatedRemaining }) });
                if (!keepOpen && progress[1] === 'running' && sampled - startedAt >= measureBeforeClose) {
                  const left = step.goal ? (remaining >= 0 ? Math.min(remaining, estimatedRemaining ?? Infinity) : estimatedRemaining)
                    : (remaining >= 0 ? remaining : undefined);
                  if (left > closeMinRemaining) {
                    if (await runClosed(left) === 'failed') return;
                    break;
                  }
                }
                continue;
              }
              if (['completed', 'action-changed', 'goal-timeout', 'goal-product-unavailable'].includes(next)) mayOwnAction = false;
              if (next === 'completed') break;
              if (['action-changed', 'goal-timeout', 'goal-product-unavailable', 'game-error'].includes(next)) interrupted(next);
              else setStatus(next, runStep);
              return;
            }
          } catch (error) {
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
              if (offline && closedAt !== undefined) {
                // Count the time the game has been running the step offline.
                const closedFor = Math.max(0, Math.round(now() - closedAt));
                stepElapsed += closedFor;
                if (latestProgress?.remaining > 0) latestProgress.remaining = Math.max(60000, latestProgress.remaining - closedFor);
              }
              saveProgress();
              // Cancelled while the game was closed: the action keeps going the next time the game opens.
              setStatus(status.state === 'cancel-unconfirmed' ? 'cancel-unconfirmed' : offline ? 'cancelled-offline' : 'cancelled',
                { ...runStep, resumeId: checkpointId });
            }
          }
          if (!nextAttempt) break stepAttempts; // undefined: step finished; null: it finished while the game was closed
          elapsedBefore += stepElapsed;
          step = nextAttempt;
        }
      }
    } while (repeat && ranStep);
    if (!signal.aborted) {
      storeCheckpoint(undefined);
      setStatus('completed', { totalSteps, round });
    }
  }

  function launch(steps, character, repeat, characterId, saveHash, resume, restartGame = false, options) {
    if (!resume) storeCheckpoint({ id: randomUUID(), steps, character, characterId, repeat,
      index: 0, round: 1, step: steps[0], ranStep: false, ...(!resolveCharacter && { saveHash }), ...(options && { options }) });
    controller = new AbortController();
    activePlan = steps.map(({ key, minutes, goal, loadout }) => ({ key, minutes, goal, loadout }));
    const { signal } = controller;
    queueTask = run(steps, character, characterId, saveHash, repeat === true, signal, resume, restartGame, options).catch(error => {
      const known = ['game-already-open', 'bridge-unavailable', 'bridge-build', 'bridge-package',
        'bridge-override-conflict', 'direct-link-failed'];
      if (!['cancel-unconfirmed', 'cancelled-offline'].includes(status.state)) {
        setStatus(signal.aborted ? 'cancelled' : known.includes(error.message) ? error.message : 'failed',
          checkpoint ? { step: checkpoint.index + 1, stepKey: checkpoint.step.key, totalSteps: steps.length,
            round: checkpoint.round, resumeId: checkpoint.id } : {});
      }
    }).finally(() => { controller = undefined; queueTask = undefined; activePlan = undefined; });
    return status;
  }

  return {
    status: (includePlan = false) => restartTask ? { state: 'restarting', skills: directQueueSkills } :
      !controller && checkpoint ? { ...status, resumeId: checkpoint.id, resumeCharacterId: checkpoint.characterId } :
        includePlan && activePlan ? { ...status, plan: activePlan } : status,
    active: () => Boolean(controller || restartTask),
    restart: typeof bridge.restart === 'function' ? () => {
      if (restartTask) throw new Error('busy');
      controller?.abort();
      restartTask = Promise.resolve(queueTask).then(() => bridge.restart(AbortSignal.timeout(100000)))
        .then(() => setStatus('game-restarted'), () => setStatus('restart-failed'))
        .finally(() => { restartTask = undefined; });
    } : undefined,
    resume(id, requestedCharacter, restartGame = false) {
      if (controller || restartTask) throw new Error('busy');
      if (!checkpoint || checkpoint.id !== id) throw new Error('queue-changed');
      if (restartGame && (status.state !== 'game-already-open' || !bridge.restart)) throw new Error('queue-changed');
      const { steps, character, repeat, characterId, saveHash, options } = checkpoint;
      if (requestedCharacter && characterId !== requestedCharacter) throw new Error('character-mismatch');
      const selected = resolveCharacter?.(characterId);
      if (resolveCharacter && !selected) throw new Error('character-not-found');
      return launch(steps, selected?.name ?? character, repeat, characterId,
        resolveCharacter ? selected.saveHash : saveHash, checkpoint, restartGame, options);
    },
    start(steps, character, repeat, characterId, saveHash, options = {}) {
      if (controller || restartTask) throw new Error('busy');
      return launch(normalizeSteps(steps, character), character, repeat, characterId, saveHash, undefined, false,
        options.closeGame === true ? { closeGame: true } : undefined);
    },
    cancel({ keepAction = false } = {}) {
      controller?.abort({ keepAction });
    }
  };
}

module.exports = { createActionRunner };
