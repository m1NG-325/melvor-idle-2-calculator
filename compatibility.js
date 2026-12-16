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
    incompatible: '当前运行文件未通过校验。仍可规划队列。若曾修改过运行文件，可用 Steam 验证完整性后重测。',
    unknown: '暂时无法确认运行文件。检查游戏是否安装完整，再点重新检测。',
    unavailable: '当前只可规划队列。执行需要支持的 Windows 游戏安装。'
  }[report?.queue] ?? (webMode ? '网页版可规划队列。实际执行取决于已绑定电脑的运行状态。' : '正在检查行动列队兼容性…');
  const localization = {
    installed: '当前已安装最新版工具汉化。',
    outdated: '检测到旧版汉化，可用一键汉化更新。',
    available: '可用一键汉化安装。',
    unsupported: '当前游戏文件暂不支持一键汉化。',
    'restart-required': '游戏已更新，重启工具后再检查一键汉化。',
    busy: '正在处理游戏文件，请稍候。',
    unavailable: '当前环境无法安装游戏汉化。'
  }[report?.localization] ?? (webMode ? '游戏汉化由本机 Windows 工具安装。' : '正在检查汉化状态…');
  byId('compatibilityRows').replaceChildren(...[
    ['存档读取', save], ['收益计算', calculations], ['行动列队', queue], ['游戏汉化', localization]
  ].map(([title, description]) => {
    const row = create('div');
    row.append(create('dt', t(title)), create('dd', t(description), 'muted'));
    return row;
  }));
}

function initCompatibility() {
  const dialog = byId('compatibilityDialog');
  const refresh = byId('compatibilityRefresh');
  const open = byId('compatibilityOpen');
  let changed = false;
  const renderButton = () => {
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
