'use strict';

const queueSharePrefix = 'M2Q1:';
const maxQueueShareLength = 524288;
const maxBankLayoutLength = 131072;
const shareItemId = /^[\w.-]+(?::[\w.-]+)*$/;
const shareGoalTypes = new Set(['level', 'recipes', 'item', 'owned', 'spent', 'remaining']);

function sharedQueuePlan(plan, includeLoadout = true) {
  if (!plan || typeof plan.repeat !== 'boolean' || !Array.isArray(plan.steps) ||
      !plan.steps.length || plan.steps.length > 200) throw new Error('invalid-share');
  const id = value => typeof value === 'string' && value.length <= 160 && shareItemId.test(value);
  const amount = value => Number.isInteger(value) && value >= 1 && value <= 1000000000;
  const entries = (rows, max, normalize) => {
    if (!Array.isArray(rows) || !rows.length || rows.length > max) throw new Error('invalid-share');
    return rows.map(normalize);
  };
  const steps = plan.steps.map(step => {
    if (!id(step?.key) || !Number.isInteger(step.minutes) || step.minutes < 0 || step.minutes > 1440)
      throw new Error('invalid-share');
    const clean = { key: step.key, minutes: step.minutes };
    if (step.goal != null) {
      const { type, value, item } = step.goal;
      const needsItem = type !== 'level' && type !== 'recipes';
      if (!shareGoalTypes.has(type) || !(amount(value) || (type === 'remaining' && value === 0)) ||
          (type === 'level' && value > 120) || (needsItem && !id(item))) throw new Error('invalid-share');
      clean.goal = { type, value, ...(needsItem && { item }) };
    }
    if (includeLoadout && (step.loadout?.length || step.loadout != null && !Array.isArray(step.loadout))) {
      clean.loadout = entries(step.loadout, 32, row => {
        if (!id(row?.slot) || (row.item !== null && !id(row.item))) throw new Error('invalid-share');
        return { slot: row.slot, item: row.item };
      });
      if (new Set(clean.loadout.map(row => row.slot)).size !== clean.loadout.length) throw new Error('invalid-share');
    }
    if (step.masteryTask != null) {
      if (typeof step.masteryTask !== 'string' || !/^[\w-]{1,120}$/.test(step.masteryTask) ||
          (step.masterySkill != null && (typeof step.masterySkill !== 'string' || !/^[\w-]{1,64}$/.test(step.masterySkill)))) throw new Error('invalid-share');
      clean.masteryTask = step.masteryTask;
      if (step.masterySkill) clean.masterySkill = step.masterySkill;
      if (step.masteryPrep === true) clean.masteryPrep = true;
    }
    if (step.skipWhenStock != null) {
      clean.skipWhenStock = entries(step.skipWhenStock, 20, row => {
        if (!id(row?.item) || !amount(row.value)) throw new Error('invalid-share');
        return { item: row.item, value: row.value };
      });
    }
    return clean;
  });
  return { repeat: plan.repeat, steps };
}

function encodeQueueShare(plan, { includeLoadout = true } = {}) {
  const bytes = new TextEncoder().encode(JSON.stringify(sharedQueuePlan(plan, includeLoadout)));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const code = queueSharePrefix + btoa(binary).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
  if (code.length > maxQueueShareLength) throw new Error('invalid-share');
  return code;
}

function decodeQueueShare(code) {
  const trimmed = code.trim();
  if (trimmed.length > maxQueueShareLength || !/^M2Q1:[\w-]+$/.test(trimmed)) throw new Error('invalid-share');
  const binary = atob(trimmed.slice(queueSharePrefix.length).replaceAll('-', '+').replaceAll('_', '/'));
  return sharedQueuePlan(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(binary, character => character.charCodeAt(0)))));
}

function bankLayoutCode(value) {
  if (typeof value !== 'string') return '';
  const code = value.trim();
  return code.length <= maxBankLayoutLength && /^[a-z\d._:+/=-]+$/i.test(code) ? code : '';
}

async function inspectBankLayoutCode(value) {
  const code = bankLayoutCode(value);
  if (!code) throw new Error('invalid-bank-layout');
  if (!/^e[A-Za-z0-9+/]+={0,2}$/.test(code)) return null;
  let binary;
  try { binary = atob(code); } catch { return null; }
  const cmf = binary.charCodeAt(0);
  if (cmf !== 0x78) return null;
  const flags = binary.charCodeAt(1);
  if ((cmf * 256 + flags) % 31 !== 0 || (flags & 0x20)) throw new Error('invalid-bank-layout');
  const reader = new Blob([Uint8Array.from(binary, character => character.charCodeAt(0))]).stream()
    .pipeThrough(new DecompressionStream('deflate')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > 1024 * 1024) throw new Error('invalid-bank-layout');
      json += decoder.decode(chunk.value, { stream: true });
    }
    json += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const layout = JSON.parse(json);
  if (!Number.isInteger(layout?.Version) || typeof layout.DisplayName !== 'string' ||
      !Array.isArray(layout.BankTabsInOrder) || !Array.isArray(layout.ItemsInOrder) ||
      layout.BankTabsInOrder.length > 200 || layout.ItemsInOrder.length > 10000 ||
      !layout.BankTabsInOrder.every(tab => typeof tab?.Label === 'string') ||
      !layout.ItemsInOrder.every(item => typeof item?.Id === 'string' && Number.isInteger(item.BankTabIndex))) {
    throw new Error('invalid-bank-layout');
  }
  return { name: layout.DisplayName.slice(0, 40), itemCount: layout.ItemsInOrder.length,
    tabs: layout.BankTabsInOrder.map(tab => tab.Label.slice(0, 80)) };
}

async function copySharingField(field, notice) {
  if (!field.value) return;
  try {
    await navigator.clipboard.writeText(field.value);
    notice.textContent = t('已复制');
  } catch {
    field.focus();
    field.select();
    notice.textContent = t('请手动复制已选中的代码。');
  }
}

function initBankLayoutSharing() {
  const dialog = byId('bankLayoutsDialog');
  const select = byId('bankLayoutsSelect');
  const name = byId('bankLayoutName');
  const code = byId('bankLayoutCode');
  const library = byId('bankLayoutLibrary');
  const notice = byId('bankLayoutStatus');
  const summary = byId('bankLayoutPreviewSummary');
  const tabs = byId('bankLayoutPreviewTabs');
  const preview = byId('bankLayoutPreviewResult');
  const file = byId('bankLayoutFile');
  const save = byId('bankLayoutSave');
  const remove = byId('bankLayoutRemove');
  let records = [];
  let revision = 0;
  let pending = false;
  try {
    const saved = JSON.parse(library.value);
    if (Array.isArray(saved)) records = saved.filter(row => typeof row?.name === 'string' && bankLayoutCode(row.code))
      .slice(0, 20).map(row => ({ name: row.name.slice(0, 40), code: bankLayoutCode(row.code) }));
  } catch { /* No bank layouts have been saved. */ }

  function render(index = -1) {
    select.replaceChildren(new Option(t('新配置'), ''), ...records.map((row, i) => new Option(row.name, String(i))));
    select.value = index < 0 ? '' : String(index);
    remove.disabled = index < 0 || pending;
    save.disabled = pending;
    save.textContent = t(index < 0 ? '另存配置码' : '更新所选配置');
    updateCodeActions();
  }
  function persist(index) {
    library.value = records.length ? JSON.stringify(records) : '';
    render(index);
    return savePreferences();
  }
  function updateCodeActions() {
    const valid = Boolean(bankLayoutCode(code.value));
    for (const id of ['bankLayoutCopy', 'bankLayoutDownload', 'bankLayoutPreview']) byId(id).disabled = !valid;
  }
  async function inspect() {
    const request = ++revision;
    const value = code.value;
    try {
      const layout = await inspectBankLayoutCode(value);
      if (request !== revision || code.value !== value) return false;
      if (layout && !name.value.trim()) name.value = layout.name;
      summary.textContent = layout ? t('{tabs} 个仓库标签 · {items} 个物品位置', {
        tabs: fullNumber(layout.tabs.length), items: fullNumber(layout.itemCount)
      }) : t('云端配置码可在游戏内读取预览。');
      tabs.replaceChildren(...(layout?.tabs ?? []).map((label, index) =>
        create('li', label || t('仓库标签 {number}', { number: index + 1 }))));
      tabs.hidden = !tabs.childElementCount;
      preview.hidden = false;
      return true;
    } catch {
      if (request === revision && code.value === value) {
        notice.textContent = t('无法读取这个仓库配置，请重新复制完整的游戏原生码。');
        preview.hidden = true;
      }
      return false;
    }
  }
  function editedCode() {
    revision++;
    notice.textContent = '';
    preview.hidden = true;
    updateCodeActions();
  }
  byId('bankLayoutsOpen').addEventListener('click', () => {
    render(select.value === '' ? -1 : Number(select.value));
    dialog.showModal();
  });
  byId('bankLayoutsClose').addEventListener('click', () => dialog.close());
  select.addEventListener('change', () => {
    const row = select.value === '' ? undefined : records[Number(select.value)];
    name.value = row?.name ?? '';
    code.value = row?.code ?? '';
    editedCode();
    render(row ? Number(select.value) : -1);
    if (row) void inspect();
  });
  code.addEventListener('input', editedCode);
  byId('bankLayoutPreview').addEventListener('click', () => { notice.textContent = ''; void inspect(); });
  byId('bankLayoutOpenFile').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const selected = file.files[0];
    file.value = '';
    if (!selected) return;
    try {
      if (selected.size > maxBankLayoutLength + 4) throw new Error('invalid-bank-layout');
      const data = bankLayoutCode((await selected.text()).replace(/^\uFEFF/, ''));
      if (!data) throw new Error('invalid-bank-layout');
      render(-1);
      name.value = '';
      code.value = data;
      editedCode();
      void inspect();
    } catch {
      notice.textContent = t('无法读取这个仓库配置，请重新复制完整的游戏原生码。');
    }
  });
  byId('bankLayoutDownload').addEventListener('click', () => {
    const value = bankLayoutCode(code.value);
    if (!value) return;
    const link = create('a');
    link.href = URL.createObjectURL(new Blob([value], { type: 'text/plain;charset=utf-8' }));
    link.download = (name.value.trim().replace(/[\\/:*?"<>|]/g, '_') || 'bank-layout') + '.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  byId('bankLayoutCopy').addEventListener('click', () => {
    const value = bankLayoutCode(code.value);
    if (!value) return;
    code.value = value;
    void copySharingField(code, notice);
  });
  save.addEventListener('click', async () => {
    if (pending) return;
    const value = bankLayoutCode(code.value);
    if (!value) {
      notice.textContent = t('请填写配置名称并粘贴游戏原生配置码。');
      return;
    }
    const index = select.value === '' ? records.length : Number(select.value);
    pending = save.disabled = remove.disabled = true;
    try {
      if (!await inspect()) return;
      if (!name.value.trim()) {
        notice.textContent = t('请填写配置名称并粘贴游戏原生配置码。');
        return;
      }
      const next = [...records];
      next[index] = { name: name.value.trim().slice(0, 40), code: value };
      if (next.length > 20 || next.reduce((size, row) => size + row.code.length, 0) > maxBankLayoutLength) {
        notice.textContent = t('配置库空间不足，请先移除一项。');
        return;
      }
      const previous = records;
      records = next;
      if (await persist(index)) notice.textContent = t('配置码已保存在本机工具。');
      else {
        records = previous;
        library.value = previous.length ? JSON.stringify(previous) : '';
        render(index < previous.length ? index : -1);
        notice.textContent = t('无法保存仓库配置，请重试。');
      }
    } finally {
      pending = false;
      save.disabled = false;
      remove.disabled = select.value === '';
    }
  });
  remove.addEventListener('click', async () => {
    if (pending || select.value === '') return;
    const index = Number(select.value);
    const previous = records;
    records = records.filter((_, i) => i !== index);
    pending = true;
    try {
      if (await persist(-1)) {
        name.value = code.value = '';
        editedCode();
        notice.textContent = t('已移除工具里的配置码。');
      } else {
        records = previous;
        library.value = JSON.stringify(previous);
        render(index);
        notice.textContent = t('无法保存仓库配置，请重试。');
      }
    } finally {
      pending = false;
      render(select.value === '' ? -1 : Number(select.value));
    }
  });
  window.addEventListener('calculator-language', () => render(select.value === '' ? -1 : Number(select.value)));
  render();
}

function initQueueSharing() {
  const dialog = byId('queueShareDialog');
  const exported = byId('queueShareExport');
  const input = byId('queueShareImport');
  const includeLoadout = byId('queueShareLoadout');
  const notice = byId('queueShareStatus');
  const result = byId('queueShareResult');
  let imported;
  function resetPreview() {
    imported = undefined;
    result.hidden = true;
    notice.textContent = '';
  }
  function supported(step) {
    const target = actionQueue.targets.get(step.key);
    return validQueueStep(step) && validQueueStock(step.skipWhenStock) &&
      (actionQueue.status.skills ?? catalog.queueSkills)?.includes(target.skill) &&
      (step.loadout ?? []).every(({ slot, item }) =>
        queueToolSlots(target).some(option => option.id === slot &&
          (item === null || catalog.items[item]?.skillTool?.slotType === option.type)));
  }
  function renderExport() {
    exported.value = '';
    if (actionQueue.steps.length) {
      try { exported.value = encodeQueueShare({ repeat: byId('queueRepeat').checked, steps: actionQueue.steps },
        { includeLoadout: includeLoadout.checked }); }
      catch { notice.textContent = t('当前队列包含无法分享的步骤。'); }
    }
    byId('queueShareCopy').disabled = !exported.value;
  }
  byId('queueShareOpen').addEventListener('click', () => {
    resetPreview();
    includeLoadout.checked = false;
    byId('queueShareName').value = '';
    renderExport();
    dialog.showModal();
  });
  includeLoadout.addEventListener('change', renderExport);
  byId('queueShareClose').addEventListener('click', () => dialog.close());
  byId('queueShareCopy').addEventListener('click', () => void copySharingField(exported, notice));
  input.addEventListener('input', resetPreview);
  byId('queueSharePreview').addEventListener('click', () => {
    resetPreview();
    let plan;
    try { plan = decodeQueueShare(input.value); }
    catch {
      notice.textContent = t('分享码无效或版本不支持。');
      return;
    }
    const usable = plan.steps.every(supported);
    const forecast = usable && profile?.characterId ? queueForecast(plan.steps, profile, catalog, actionQueue.targets) : [];
    byId('queueShareSteps').replaceChildren(...plan.steps.map((step, i) => {
      const target = actionQueue.targets.get(step.key);
      const estimate = forecast[i];
      const status = !supported(step) ? t('当前版本不支持此步骤') : estimate?.reason ? t(estimate.reason) :
        Number.isFinite(estimate?.seconds) ? formatXpDuration(estimate.seconds / 3600) : '';
      const detail = target && queueGoalLabel(step, true);
      const missing = estimate?.missing?.filter(row => row.missing > 0).map(row =>
        (row.currency ? shopCurrencyName(row.id) : queueItemName(row.id)) + ' × ' + fullNumber(row.missing));
      const row = create('li', [target ? queueLabel(target) : step.key, detail, status, missing?.join('、')]
        .filter(Boolean).join(' · '));
      if (step.loadout?.length) row.append(create('small', step.loadout.map(({ slot, item }) =>
        queueToolSlotName(slot) + ' · ' + (item === null ? t('卸下') : queueItemName(item))).join(' / '), 'muted'));
      return row;
    }));
    notice.textContent = [
      t('共 {count} 步', { count: fullNumber(plan.steps.length) }),
      plan.repeat && t('完成后从头循环'),
      !usable ? t('有步骤无法安全导入，请用相同版本检查分享码。') :
        profile?.characterId ? t('以上按新队列估算。追加后会重新检查整个队列。') : t('载入存档后可检查解锁条件和库存。')
    ].filter(Boolean).join(' · ');
    if (usable) imported = plan;
    byId('queueShareAppend').disabled = !usable || queueBusy() || actionQueue.steps.length + plan.steps.length > maxQueueSteps;
    byId('queueShareSave').disabled = !usable || queueBusy() || actionQueue.queues.length >= maxSavedQueues;
    result.hidden = false;
  });
  byId('queueShareAppend').addEventListener('click', () => {
    if (!imported || !imported.steps.every(supported) || !appendQueuePlan(imported.steps)) {
      notice.textContent = t('队列正在运行、空间不足或步骤已失效。');
      return;
    }
    dialog.close();
  });
  byId('queueShareSave').addEventListener('click', () => {
    if (!imported || queueBusy() || actionQueue.queues.length >= maxSavedQueues || !imported.steps.every(supported)) {
      notice.textContent = t('队列正在运行、空间不足或步骤已失效。');
      return;
    }
    const entry = { id: 'share-' + crypto.randomUUID(),
      name: byId('queueShareName').value.trim() || t('导入的队列'), ...imported };
    actionQueue.queues.push(entry);
    selectSavedQueue(entry);
    dialog.close();
  });
}

if (typeof module !== 'undefined') module.exports = { encodeQueueShare, decodeQueueShare, bankLayoutCode, inspectBankLayoutCode };
