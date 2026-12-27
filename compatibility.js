'use strict';

let compatibilityReport;

function renderCompatibility() {
  const dialog = byId('compatibilityDialog');
  if (!dialog.open || !catalog) return;
  const report = compatibilityReport;
  const build = report?.installedBuild ?? catalog.build;
  byId('compatibilityBuild').textContent = report?.changed ?
    t('当前已安装构建 {installed} · 工具正在使用构建 {loaded} 的数据', { installed: build, loaded: catalog.build }) :
    t('游戏数据构建 {build}', { build });
  const save = profile?.characterId ?
    profile.unverified ? '已读取可识别的数据。这个存档格式尚未验证，结果可能不完整。' :
      profileReadError ? '这次读取失败，仍在显示上次读到的角色。请重新读取或手动选存档。' : '当前角色存档已读取。' :
    profileReadError ? '最近一次读取失败。可重新读取或手动选存档。' : '还未载入角色存档。可先用手动设置试算。';
  const calculations = report?.changed ? '游戏已更新。可以继续用已载入的数据试算。重启工具后会尝试读取新构建。' :
    catalog.dataSource === 'last-readable-build' ? '当前计算使用上次可读取的游戏数据，新内容可能缺失。' :
      catalog.checksumMismatch ? '游戏数据可读取，但完整性校验有差异。结果可能不完整。' :
        webMode ? '计算使用网页当前的数据版本。' : '游戏数据已读取，可以正常计算。';
  const queue = report?.changed ? '请重启工具读取新构建。校验通过后才能执行队列。' : {
    compatible: profile?.unverified ? '存档格式尚未验证，暂时无法挂机。请检查工具更新。' :
      profile?.characterId && !profileReadError ? '游戏运行文件和当前存档均已通过队列校验。' :
        '游戏运行文件已通过队列校验。执行前仍要选择有效存档。',
    incompatible: '运行文件与当前工具不匹配。请确认工具已更新，若修改过游戏文件，可用 Steam 验证后重新检测。仍不通过时，请反馈游戏构建号和工具版本。',
    unknown: '暂时无法确认运行文件。检查游戏是否安装完整，再点重新检测。',
    unavailable: '当前只可规划队列。执行需要支持的 Windows 游戏安装。'
  }[report?.queue] ?? (webMode ? '网页版可规划队列。实际执行取决于已绑定电脑的运行状态。' : '正在检查行动列队兼容性…');
  const advice = {
    'size-mismatch': '运行文件大小与支持的版本不同，请检查工具更新。',
    'hash-mismatch': '运行文件大小匹配但内容不同，请核对游戏版本和模组。',
    ENOENT: '缺少运行文件，请用 Steam 验证游戏完整性。',
    EACCES: '读取被拒绝，请检查游戏目录权限。', EPERM: '读取被拒绝，请检查游戏目录权限。',
    EBUSY: '文件正被占用，请等待更新完成再检测。', timeout: '读取超时，请稍后重新检测。',
    'bridge-missing': '队列组件缺失，请重新解压完整工具包。',
    'cached-data': '正在使用缓存，请检查游戏安装并重启计算器。',
    'restart-required': '游戏已更新，请重启计算器后重新检测。'
  }[report?.reason];
  const counts = report?.counts;
  const previous = report?.previousContent;
  const summary = '物品 {items} · 行动 {actions} · 精通任务 {tasks}';
  const content = [t(calculations)];
  if (counts) content.push(t(summary, counts));
  if (counts && previous) {
    const changes = {};
    for (const key of ['items', 'actions', 'tasks']) {
      const delta = counts[key] - previous[key];
      changes[key] = delta > 0 ? '+' + delta : String(delta);
    }
    content.push(t('与构建 {build} 相比', { build: previous.build }) + ' ' + t(summary, changes));
  }
  byId('compatibilityRows').replaceChildren(...[
    ['存档读取', save], ['收益计算', content.join(' · ')], ['行动列队', advice ? t(advice) + ' (' + report.reason + ')' : queue]
  ].map(([title, description]) => {
    const row = create('div');
    row.append(create('dt', t(title)), create('dd', t(description), 'muted'));
    if (title === '收益计算' && Array.isArray(previous?.changes) && previous.changes.length) {
      const details = create('details');
      details.append(create('summary', t('查看游戏数据变化')));
      for (const { section, type, entries } of previous.changes) {
        const group = create('details');
        group.append(create('summary', t(section) + ' · ' + t(type) + ' (' + entries.length + ')'));
        group.addEventListener('toggle', () => {
          if (group.open && !group.querySelector('p')) {
            const names = create('p', entries.join('、'));
            names.style.overflowWrap = 'anywhere';
            group.append(names);
          }
        });
        details.append(group);
      }
      row.lastElementChild.append(details);
    }
    return row;
  }));
}

function initCompatibility() {
  const dialog = byId('compatibilityDialog');
  const refresh = byId('compatibilityRefresh');
  const open = byId('compatibilityOpen');
  const update = create('button');
  const notice = create('p', '', 'muted');
  update.type = 'button';
  update.hidden = notice.hidden = true;
  refresh.after(update, notice);
  update.addEventListener('click', async () => {
    update.disabled = true;
    notice.hidden = false;
    notice.textContent = t('正在检查兼容清单…');
    try {
      const result = await get('compatibility/update', { method: 'POST', headers: { 'X-Calculator-Update': 'compatibility' },
        signal: AbortSignal.timeout(75000) });
      notice.textContent = t(result.updated ? '本次运行已应用兼容清单。' :
        result.unavailable ? '兼容清单读取失败，请稍后重试。' : '暂无匹配的兼容清单。');
      await check();
    } catch { notice.textContent = t('兼容清单读取失败，请稍后重试。'); }
    finally { update.disabled = false; }
  });
  let changed = false;
  const renderButton = () => {
    update.textContent = t('检查兼容清单');
    update.hidden = webMode || changed || compatibilityReport?.queue !== 'incompatible' ||
      compatibilityReport.checksumMismatch || compatibilityReport.source !== 'installed';
    open.textContent = t(changed ? '兼容性检查 · 游戏已更新' : '兼容性检查');
    open.toggleAttribute('data-game-updated', changed);
  };
  async function checkBuild() {
    if (document.hidden) return;
    try {
      changed = (await get('compatibility/build', { signal: AbortSignal.timeout(3000) })).changed === true;
      renderButton();
    } catch { /* The manual report has its own retry control. */ }
  }
  async function check() {
    renderCompatibility();
    if (webMode || refresh.disabled) return;
    refresh.disabled = true;
    try {
      compatibilityReport = await get('compatibility', { signal: AbortSignal.timeout(15000) });
      changed = compatibilityReport.changed;
      renderButton();
      renderCompatibility();
    } catch {
      byId('compatibilityBuild').textContent = t('兼容状态读取失败，请重试。');
    } finally {
      refresh.disabled = false;
    }
  }
  open.addEventListener('click', () => { dialog.showModal(); void check(); });
  byId('compatibilityClose').addEventListener('click', () => dialog.close());
  refresh.addEventListener('click', () => void check());
  window.addEventListener('calculator-language', () => { renderButton(); renderCompatibility(); });
  if (!webMode) {
    window.addEventListener('focus', checkBuild);
    setInterval(checkBuild, 60000);
    void checkBuild();
  }
}
