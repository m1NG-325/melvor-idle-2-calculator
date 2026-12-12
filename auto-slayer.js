// 自动屠杀页：读取游戏里进行中的屠杀任务，按战斗三角给出应当使用的装备预设。
// 只有用户点按钮、或主动打开「自动切换」时才会真的切预设，切的是游戏自己的预设，
// 不直接写任何装备槽，因此预设内容不会被改动。
let autoSlayerData;
let autoSlayerPending = false;
let autoSlayerTimer;
let autoSlayerSwapPending = false;
let autoSlayerLastSwap = { name: null, at: 0 };
const autoSlayerVisible = () => !document.hidden && location.hash.split('/')[0] === '#auto-slayer';

const autoSlayerStyles = {
  Melee: { en: 'Melee', zh: '近战' },
  Ranged: { en: 'Ranged', zh: '远程' },
  Magic: { en: 'Magic', zh: '魔法' }
};

function autoSlayerStyleLabel(id) {
  const style = autoSlayerStyles[id];
  return style ? (uiLanguage === 'en' ? style.en : style.zh) : null;
}

function autoSlayerStyleList(styles) {
  return (styles ?? []).map(autoSlayerStyleLabel).filter(Boolean).join(' / ');
}

function autoSlayerSetStatus(message, args = {}, isError = false) {
  const node = byId('autoSlayerStatus');
  if (!node) return;
  node.textContent = t(message, args);
  node.classList.toggle('is-error', Boolean(isError));
}

function autoSlayerAutoEnabled() {
  return autoSlayerVisible() && Boolean(byId('autoSlayerAutoSwap')?.checked);
}

// 「该切了」的唯一判据：有克制建议，且建议的预设与当前预设不是同一个。
function autoSlayerNeedsSwap(data) {
  return Boolean(data?.ok) && Boolean(data.recommendedName) && data.current !== data.recommendedName;
}

async function swapAutoSlayer(reason = 'manual') {
  const data = autoSlayerData;
  if (!autoSlayerNeedsSwap(data) || autoSlayerSwapPending) return false;
  const target = data.recommendedName;
  const now = Date.now();
  // 同一目标 15 秒内只自动尝试一次：被游戏拒绝时不会变成死循环。
  if (reason === 'auto' && autoSlayerLastSwap.name === target && now - autoSlayerLastSwap.at < 15000) return false;
  autoSlayerSwapPending = true;
  autoSlayerLastSwap = { name: target, at: now };
  renderAutoSlayer();
  autoSlayerSetStatus('正在切换到预设 {name}…', { name: target });
  try {
    const response = await fetch('slayer/swap-loadout/' + data.recommended, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json();
    if (!result?.ok) {
      const reasons = {
        busy: '游戏正在切换装备，稍后再试。',
        'no-loadouts': '游戏里没有装备预设。',
        'no-such-loadout': '找不到对应的装备预设，预设可能被删除了。',
        rejected: '游戏拒绝了这次切换，可能需要先脱离战斗。',
        'action-changed': '角色未载入或已切换，请刷新后重试。'
      };
      autoSlayerSetStatus(reasons[result?.reason] ?? '切换失败。', {}, true);
      return false;
    }
    // 切换带动画，后端只表示「已受理」；轮询到 current 真的变成目标才算完成。
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const probed = await get('slayer/probe', { signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (!probed?.ok) continue;
      autoSlayerData = probed;
      renderAutoSlayer();
      if (probed.current === target) {
        autoSlayerSetStatus('已切换到预设 {name}', { name: probed.current });
        return true;
      }
    }
    autoSlayerSetStatus('切换已受理，但还没确认完成；下次刷新会再核对。');
    return true;
  } catch (error) {
    autoSlayerSetStatus(error?.name === 'TimeoutError' ? '切换超时，游戏可能未响应。' : '切换失败，请确认游戏已连接。', {}, true);
    return false;
  } finally {
    autoSlayerSwapPending = false;
    renderAutoSlayer();
    scheduleAutoSlayer();
  }
}

async function refreshAutoSlayer() {
  if (autoSlayerPending || autoSlayerSwapPending || !autoSlayerVisible()) return;
  autoSlayerPending = true;
  const button = byId('autoSlayerRefresh');
  if (button) button.disabled = true;
  autoSlayerSetStatus('正在读取屠杀状态…');
  try {
    const data = await get('slayer/probe', { signal: AbortSignal.timeout(10000) });
    autoSlayerData = data;
    renderAutoSlayer();
    if (!data?.ok) {
      const reasons = {
        'game-closed': '还没接管游戏，请先在行动列队页启动游戏。',
        'no-task': '当前角色没有进行中的屠杀任务。',
        'no-combat': '游戏战斗数据尚未就绪。',
        'action-changed': '角色未载入或已切换，请稍后再试。',
        'unknown-enemy-style': '目标战斗类型无法识别，给不出克制建议。',
        'no-loadout-for-style': '没有与克制类型匹配的装备预设。'
      };
      autoSlayerSetStatus(reasons[data?.reason] ?? '暂时无法读取屠杀状态。', {}, true);
    } else if (autoSlayerAutoEnabled() && autoSlayerNeedsSwap(data)) {
      // 自动模式：目标换了就切，不等用户点按钮。
      void swapAutoSlayer('auto');
    } else {
      autoSlayerSetStatus('已读取 · 角色 {name}', { name: data.character ?? '—' });
    }
  } catch (error) {
    autoSlayerData = undefined;
    renderAutoSlayer();
    autoSlayerSetStatus(error?.name === 'TimeoutError' ? '读取超时，游戏可能未响应。' : '读取失败，请确认游戏已连接。', {}, true);
  } finally {
    autoSlayerPending = false;
    if (button) button.disabled = false;
    if (!autoSlayerSwapPending) scheduleAutoSlayer();
  }
}

function renderAutoSlayer() {
  const data = autoSlayerData;
  const result = byId('autoSlayerResult');
  const empty = byId('autoSlayerEmpty');
  if (!result || !empty) return;
  const swapButton = byId('autoSlayerSwap');
  if (!data?.ok) {
    result.hidden = true;
    empty.hidden = false;
    if (swapButton) {
      swapButton.disabled = true;
      swapButton.textContent = t('切换到克制预设');
    }
    return;
  }
  result.hidden = false;
  empty.hidden = true;

  const task = byId('autoSlayerTask');
  if (task) {
    if (data.task) {
      const progress = Number.isFinite(data.task.progress) && Number.isFinite(data.task.length) && data.task.length > 0
        ? ' · ' + data.task.progress + ' / ' + data.task.length : '';
      const rows = [
        ['目标', (data.task.name ?? '—') + progress],
        ['战斗类型', autoSlayerStyleList(data.enemyStyles) || '—']
      ];
      task.replaceChildren(...rows.map(([label, value]) => {
        const row = create('div', undefined, 'auto-slayer-row');
        row.append(create('strong', t(label)), create('span', value));
        return row;
      }));
    } else {
      task.replaceChildren(create('p', t('当前没有进行中的屠杀任务。'), 'muted'));
    }
  }

  const advice = byId('autoSlayerAdvice');
  if (advice) {
    if (data.counterStyle) {
      const enemy = autoSlayerStyleList(data.enemyStyles) || '—';
      const counter = autoSlayerStyleLabel(data.counterStyle) ?? data.counterStyle;
      const box = create('div', undefined, 'auto-slayer-recommend');
      box.append(create('p', t('目标 {enemy} → 用 {counter} 克制', { enemy, counter })));
      if (data.current === data.recommendedName) {
        box.append(create('strong', t('当前已在使用：{name}', { name: data.current ?? '—' })));
      } else {
        box.append(create('strong', t('应切换到：{name}', { name: data.recommendedName ?? '—' })));
        if (data.current) box.append(create('p', t('当前预设：{name}', { name: data.current }), 'muted'));
      }
      advice.replaceChildren(box);
    } else {
      advice.replaceChildren(create('p', t(data.reason === 'no-loadout-for-style'
        ? '没有与克制类型匹配的装备预设，请先在游戏里准备对应预设。'
        : '暂时无法给出克制建议。'), 'muted'));
    }
  }

  const loadouts = byId('autoSlayerLoadouts');
  if (loadouts) {
    const rows = (data.loadouts ?? []).map(slot => {
      const row = create('div', undefined, 'auto-slayer-row');
      if (slot.current) row.classList.add('is-current');
      if (slot.index === data.recommended) row.classList.add('is-recommended');
      const tags = [];
      if (slot.current) tags.push(t('当前'));
      if (slot.index === data.recommended) tags.push(t('建议'));
      const style = autoSlayerStyleLabel(slot.style);
      row.append(create('strong', slot.name ?? t('预设 {index}', { index: (slot.index ?? 0) + 1 })));
      row.append(create('span', [style ?? '—', ...tags].join(' · ')));
      return row;
    });
    loadouts.replaceChildren(...(rows.length ? rows : [create('p', t('没有读取到装备预设。'), 'muted')]));
  }

  if (swapButton) {
    const needed = autoSlayerNeedsSwap(data);
    swapButton.disabled = autoSlayerSwapPending || !needed;
    swapButton.textContent = autoSlayerSwapPending ? t('正在切换…')
      : needed ? t('切换到 {name}', { name: data.recommendedName ?? '' }) : t('已在使用克制预设');
  }
}

function scheduleAutoSlayer() {
  clearTimeout(autoSlayerTimer);
  // 自动切换开着时必须持续轮询，否则目标换了也发现不了。
  if (!autoSlayerAutoEnabled()) return;
  autoSlayerTimer = setTimeout(() => {
    if (location.hash.split('/')[0] === '#auto-slayer') void refreshAutoSlayer();
  }, 15000);
}

function initAutoSlayer() {
  byId('autoSlayerRefresh')?.addEventListener('click', () => { void refreshAutoSlayer(); });
  byId('autoSlayerSwap')?.addEventListener('click', () => { void swapAutoSlayer('manual'); });
  const autoSwap = byId('autoSlayerAutoSwap');
  if (autoSwap) {
    autoSwap.checked = false;
    const stopIfHidden = () => {
      if (autoSlayerVisible()) return;
      clearTimeout(autoSlayerTimer);
      autoSwap.checked = false;
    };
    window.addEventListener('hashchange', stopIfHidden);
    document.addEventListener('visibilitychange', stopIfHidden);
    autoSwap.addEventListener('change', () => {
      clearTimeout(autoSlayerTimer);
      if (autoSwap.checked) void refreshAutoSlayer();
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  if (!byId('autoSlayerPage')) return;
  initAutoSlayer();
  if (location.hash.split('/')[0] === '#auto-slayer') void refreshAutoSlayer();
});
