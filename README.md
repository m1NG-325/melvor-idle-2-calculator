# Melvor Idle 2 Calculator · 梅尔沃放置 2 计算器

[下载桌面版 / Download](https://github.com/m1NG-325/melvor-idle-2-calculator/releases/latest) · [网页版体验版 / Web Preview](https://melvor2calc.pages.dev/)

## 简体中文

- **挂机收益和连锁产线**：比较金币收益，查看产线每一步的材料、产量和耗时
- **战斗和经验收益**：估算战利品、补给消耗和到目标等级的时间，比较练级配装
- **自动屠杀**：读取当前的屠杀任务，按战斗三角推荐并一键切换装备预设（桌面版）
- **商店、任务和数据统计**：查升级和任务缺什么、去哪拿，并查看角色行动记录
- **物品检索**：用中英文搜索物品，查看获取来源和用途
- **行动列队**：保存行动队列并设置结束条件，开始挂机时自动载入所选角色
- **一键汉化与账号**：安装自制简体中文，同步主题和语言，可选角色同步、远程挂机及重启游戏

Windows 桌面版需要 [Node.js LTS](https://nodejs.org/en/download)，安装时保留 Add to PATH 选项。解压后运行 `Start-GP-Calculator.cmd`，找不到角色时可手动选择 `.sav` 文件。网页版体验版可直接导入存档

支持简体中文、繁體中文和 English。繁體轉換使用 [OpenCC JS](https://github.com/nk2028/opencc-js)

## English

- **Idle gains and production chains** — Compare GP and see the inputs, outputs, and time for each step
- **Combat and XP gains** — Estimate loot, supplies, and time to a target level, and compare training loadouts
- **Auto Slayer** — Read the current slayer task, recommend a loadout by the combat triangle, and switch to it in one click (desktop)
- **Shop, quests, and stats** — Find missing materials and where to get them, and review your character’s activity
- **Item Lookup** — Search in English or Chinese to find item sources and uses
- **Action Queue** — Save queues, set end conditions, and automatically load the selected character
- **Chinese patch and Account** — Install our Simplified Chinese patch, sync appearance settings, and opt in to character sync, remote queues, or game restart

The Windows app requires [Node.js LTS](https://nodejs.org/en/download). Keep Add to PATH selected during installation. Extract the ZIP and run `Start-GP-Calculator.cmd`. If your character doesn’t appear, choose the `.sav` file manually. You can also import saves in the web preview

Available in English, Simplified Chinese, and Traditional Chinese. Traditional Chinese conversion uses [OpenCC JS](https://github.com/nk2028/opencc-js)

## 自动屠杀 / Auto Slayer

前提：桌面版已接管游戏，且桥接组件重新编译过（本次新增了 `slayer-probe` / `slayer-swap` 两个操作，见 `game-bridge.cs`）。

- **预设命名**：本页按**装备预设的名字**判断它属于哪种战斗类型，所以请在游戏里把预设命名为包含「近战 / 远程 / 魔法」或 `Melee / Ranged / Magic`，例如「近战-双手剑」「远程-弓」「魔法-火」。名字里没有这些词的预设会被当作「类型未知」，不会进入推荐。
- **克制规则**：用敌人第一个战斗类型做判断 —— 近战→魔法、远程→近战、魔法→远程；推荐的是第一套匹配该类型的预设。
- **默认只读**：进页面只读取任务与预设，要点「切换到克制预设」才会换装；「自动切换预设」默认关闭，打开后仅在停留本页时每 15 秒检查一次。
- **不改预设内容**：切换调用游戏自己的 `LoadoutComponent.SwapToLoadout`，不写任何装备槽。

Prerequisite: the desktop app has taken over the game, and the bridge has been rebuilt (this change adds the `slayer-probe` / `slayer-swap` operations in `game-bridge.cs`).

- **Loadout naming**: styles are matched from the **loadout name**, so name your in-game loadouts with `Melee / Ranged / Magic` (or 近战 / 远程 / 魔法), e.g. "Ranged - Bow". Loadouts without those words are treated as unknown and never recommended.
- **Combat triangle**: the enemy's first style decides the counter — melee→magic, ranged→melee, magic→ranged; the first matching loadout is recommended.
- **Read-only by default**: opening the page only reads; switching requires the button, and "Auto switch loadout" is off unless you enable it (checked every 15s while the page is open).
- **Presets are untouched**: switching goes through the game's own `LoadoutComponent.SwapToLoadout`; no equipment slots are written directly.
