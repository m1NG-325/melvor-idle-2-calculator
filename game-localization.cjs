const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pipeline } = require('node:stream/promises');
const { readBasePackageBytes, readPackedFile, withGamePack, basePackagePath, originalBasePackagePath } = require('./game-data.cjs');
const correctedFormatSources = require('./vendor/own-game-format-fixes.json');
const runtimeTexts = require('./vendor/own-game-runtime-texts.json');
const corrections = require('./vendor/game-zh-corrections.json');
const ownTranslations = require('./vendor/own-game-zh.json');
const { gameAssemblyPath, needsRuntimeLocalization, localizeRuntime } = require('./game-runtime.cjs');
const { readChineseNames } = require('./game-labels.cjs');

const englishLocalePath = 'Locale/en_GB.po';
const chineseLocalePath = 'Locale/zh_CN.po';
const marker = /^# Calculator-zh-CN (?:r\d+ )?[a-f0-9]{32}\r?\n/m;
const localizationRevision = 'r19';
const currentMarker = new RegExp('^# Calculator-zh-CN ' + localizationRevision + ' [a-f0-9]{32}\\r?\\n');
const cookingDifficultyTemplates = [
  '[color=#E9DFC1]Your [color=#FFD16D]Proficiency[/color]: 0[/color]',
  '[color=#E9DFC1]Your [color=#FFD16D]Proficiency[/color]: {0:N0}[/color]',
  '[color=#E9DFC1]Product [color=#FFD16D]Difficulty[/color]: 0[/color]',
  '[color=#E9DFC1]Product [color=#FFD16D]Difficulty[/color]: {0:N0}[/color]',
  '[color=#E9DFC1]Success Chance: 0.00%[/color]',
  '[color=#E9DFC1]Success Chance: {0:p2}[/color]'
];
const agilityObstacleTemplates = [
  '[b]Waiting[/b]', 'Success Chance: 0.00%', 'Success Chance: {0:P2}',
  'Damage on Fail: [b]1 - 0[/b]', 'Damage on Fail: [b]1 - {0:N0}[/b]'
];
const ranchStatusLabels = ['Happiness', 'Hunger', 'Comfort', 'Satisfaction'];
const ranchStatusTemplates = ranchStatusLabels.flatMap(label => [label + ': 0%', label + ': {0:P0}']);
const ranchTooltips = Object.keys(ownTranslations).filter(text =>
  /^(?:Happy Animals, happy farm\.|\[ul\](?:Keep your animals fed every hour\.|Equals the \[b\]Maintenance\[\/b\]|Animals have needs & wants))/.test(text));
const thievingRewardLabels = { Currency: '货币', Common: '普通', Rare: '稀有' };
const thievingRewardValues = ['0.00%', '{0:P2}'];
const availableAreaTexts = {
  '0 Available': '0 处可用',
  '{0:N0} Available': '{0:N0} 处可用',
  '0个可用': '0 处可用',
  '{0:N0}可用': '{0:N0} 处可用'
};
const expandedScenes = {
  enemy_history_panel: { Clear: '清除' },
  thieving_history_panel: { Clear: '清除' },
  combat_area_category_button: availableAreaTexts,
  select_combat_area_panel: availableAreaTexts,
  sacrificial_anvil_description: {
    'Gain 0.0x experience': '获得 0.0 倍经验',
    'Gain {0:F1}x experience': '获得 {0:F1} 倍经验',
    'Gain 0.0x item sale value': '获得 0.0 倍售价收益',
    'Gain {0:F1}x item sale value': '获得 {0:F1} 倍售价收益'
  },
  rare_events_widget_view: { 'Rare Events': '稀有事件' },
  hunting_animal_level_bonus_view: { 'Level 0': '等级 0', 'Level {0:N0}': '等级 {0:N0}' },
  hunting_animal_experience_view: { Lvl: '等级', XP: '经验' },
  tracker_experience_view: { 'Level 0': '等级 0', 'Level {0:n0}': '等级 {0:n0}', Level: '等级', '/hr': '/ 小时' },
  hunting_journal_view: { Journal: '日志', 'Rare Species': '稀有品种', Collectables: '收藏品' },
  hunting_journal_animal_view: { 'Best Trap': '最佳捕获' }
};
const combatDescriptionLabels = {
  combat_area_category_button: 'DescriptionLabel',
  select_combat_area_panel: 'CategoryDescription'
};
const formattedScenes = [
  ['interface_settings_view', ['Shop Category Order', 'Order skill categories in the Shop by the default skill order, or alphabetically']],
  ['cooking_difficulty_view', cookingDifficultyTemplates],
  ['agility_obstacle_view', agilityObstacleTemplates],
  ['current_constellation_view', [
    '+0.00 per Study', '+{0:N2} per Study',
    '[color=#b5b5b5]Next unlock at[/color] [b]0 Knowledge[/b]',
    '[color=#b5b5b5]Next unlock at[/color] [b]{0:N0} Knowledge[/b]'
  ]],
  ['thieving_recipe_view', [
    'Max Hit: [b]1 - 0[/b]', 'Max Hit: [b]1 - {0:N0}[/b]',
    ...['Perception', 'Fortune', 'Stealth'].flatMap(label => [label + ': [b]0[/b]', label + ': [b]{0:N0}[/b]']),
    'Success Chance: [b]0.00%[/b]', 'Success Chance: [b]{0:P2}[/b]', 'Skill XP'
  ]],
  ['grants_skill_xp_row', ['[b][color=green]+0[/color] Skill XP[/b]', '[b][color=green]+{0:N0}[/color] Skill XP[/b]']],
  ['combat_active_view', ['Select an Area to get started.']],
  ['combat_tutorial', ['Magic & Elements', 'Magic Elements']],
  ['bank_tag_view', ['Double', 'Select all highlighted Items in this Tab']],
  ['item_notification', ['0 in Bank', '{0:N0} in Bank']],
  ['ranching_enclosure_view', [...ranchStatusTemplates, 'Happiness', 'Hunger', 'Comfort', 'Satisfaction',
    'Eat in 6h', 'Treat in 6h', 'Produce in 6h', 'Maintenance', 'Enclosure Modifiers', ...ranchTooltips]],
  ['ranching_animal_breakdown', [...ranchStatusTemplates, 'Not Sick', 'Wants Pets', 'Dead in 8d',
    'Satisfaction Checklist', 'Modifiers for this Animal only:', 'Child animals have reduced XP & production.',
    'Global Modifiers:', 'More Options']],
  ['ranching_animal_details_view', ['Every 1h', 'Required Food', 'Every 24h']],
  ['mastery_guild_category_button', ['+2 Points per completion', '+{0:N0} Points per completion']],
  ['mastery_guild_category_select', ['Task Categories']],
  ['constellation_select_view', ['Show Star Minimaps']],
  ['view_thieving_drops_modal', Object.keys(thievingRewardLabels).flatMap(label =>
    thievingRewardValues.map(value => label + ' (' + value + ')'))],
  ...['header_experience_component_view', 'header_experience_component_view_combat', 'header_experience_component_view_left',
    'experience_stats_xp_view', 'skill_xp_panel', 'select_constellation_view'].map(scene => [scene, ['Skill XP']])
];
const sceneTextOverrides = {
  'Skill XP': '经验',
  '0 in Bank': '库存 0',
  '{0:N0} in Bank': '库存 {0:N0}',
  Happiness: '幸福度',
  Hunger: '饱食',
  Comfort: '舒适',
  Satisfaction: '满足度',
  'Eat in 6h': '进食6h',
  'Treat in 6h': '零食6h',
  'Produce in 6h': '6h后产出',
  'Not Sick': '健康',
  'Wants Pets': '求抚摸',
  'Dead in 8d': '8天寿尽',
  'Every 1h': '每1h',
  'Every 24h': '每24h',
  ...Object.fromEntries(ranchTooltips.map(text => [text, ownTranslations[text]
    .replace('动物开心，农场舒心。', '动物幸福度').replace(' :(', '').replace(' :D', '')])),
  ...Object.fromEntries(Object.entries(thievingRewardLabels).flatMap(([label, zh]) =>
    thievingRewardValues.map(value => [label + ' (' + value + ')', zh + ' ' + value]))),
  ...Object.fromEntries(['幸福', '饱食', '舒适', '满意'].flatMap((label, index) =>
    ['0%', '{0:P0}'].map(value => [ranchStatusLabels[index] + ': ' + value, label + ': ' + value])))
};
const displayFields = new Set([
  'TemplateString', 'Singular', 'Plural', 'Description', 'DisplayName', 'DisplayNameShort', 'Subtitle', 'Backstory',
  'BackstoryBBCode', 'CompletedDescription', 'DialogueText', 'CustomRewards', 'CustomDescription', 'ResistanceName',
  'ResistanceNameShort', 'SightingText', 'Observation', 'UnlockText', 'OverridePlantTerminology',
  'OverrideHarvestTerminology', 'OverrideIngredientError'
]);
const variables = value => [...value.matchAll(/\{([\w.]+)(?=[:,}])/g)].map(match => match[1]).sort().join('|');

function translatedText(key, dictionary) {
  const translation = Object.hasOwn(corrections, key) ? corrections[key]
    : Object.hasOwn(dictionary, key) ? dictionary[key] : undefined;
  const format = Object.hasOwn(correctedFormatSources, key) ? correctedFormatSources[key] : key;
  return translation && variables(format) === variables(translation) ? localizeFormatChoices(translation) : undefined;
}

function localizeFormatChoices(translation) {
  return translation.replaceAll('cond:<0?Decreased|>=0?Increased', 'cond:<0?降低|>=0?提高');
}

function poText(entry, field) {
  const match = entry.match(new RegExp('^' + field + ' ("[^\\n]*")(?:\\r?\\n("[^\\n]*"(?:\\r?\\n"[^\\n]*")*))?', 'm'));
  if (!match) return '';
  return JSON.parse(match[1]) + (match[2]?.split(/\r?\n/).map(line => JSON.parse(line)).join('') ?? '');
}

function officialLocaleEntries(source) {
  const entries = new Map();
  for (const entry of source.split(/\r?\n(?:[ \t]*\r?\n)+/)) {
    if (/^#,.*\bfuzzy\b/m.test(entry)) continue;
    try {
      const key = poText(entry, 'msgid');
      if (!key) continue;
      const translation = poText(entry, 'msgstr') || poText(entry, 'msgstr\\[0\\]');
      // Numeric-only formats can change precision between builds. Only accept an
      // exact format match, never an untranslated English label.
      if (!/\p{Script=Han}/u.test(translation) &&
          !(key === translation && key.includes('{') && !/[a-z]/i.test(key.replace(/\{[^{}]+\}/g, '')))) continue;
      entries.set(JSON.stringify([poText(entry, 'msgctxt'), key]), translation);
    } catch { /* Ignore malformed optional translations. */ }
  }
  return entries;
}

function translateLocale(original, dictionary, id, additional = runtimeTexts, official = new Map()) {
  let count = 0;
  const existing = new Set();
  const locale = original.replace(marker, '').split(/(\r?\n(?:[ \t]*\r?\n)+)/).map(entry => {
    try {
      const key = poText(entry, 'msgid');
      if (!key) return entry;
      const identity = JSON.stringify([poText(entry, 'msgctxt'), key]);
      existing.add(identity);
      const localized = Object.hasOwn(corrections, key) ? corrections[key] : official.get(identity);
      const translation = localized && variables(key) === variables(localized) ? localized : translatedText(key, dictionary);
      if (!translation) return entry;
      // The English catalog can mark a stale msgstr fuzzy after a key changes.
      // Clear that flag only when replacing it with a validated exact-key translation.
      const reviewed = entry.replace(/^#,[^\n]*\bfuzzy\b[^\n]*\n/gm, line => {
        const flags = line.slice(2).split(',').map(flag => flag.trim()).filter(flag => flag && flag !== 'fuzzy');
        return flags.length ? '#, ' + flags.join(', ') + '\n' : '';
      });
      const plural = localized ? translation : translatedText(poText(entry, 'msgid_plural'), dictionary);
      const result = reviewed.replace(/^(msgstr(?:\[(\d+)\])?) "[^\n]*"(?:(?:\r?\n)"[^\n]*")*/gm,
        (_, field, index) => field + ' ' + JSON.stringify(localizeFormatChoices(index && index !== '0' && plural ? plural : translation)));
      if (result !== entry) count++;
      return result;
    } catch {
      return entry;
    }
  }).join('');
  const extra = [];
  for (const [key, plural, context] of additional) {
    const identity = JSON.stringify([context, key]);
    if (!Object.hasOwn(dictionary, key) && !official.has(identity)) continue;
    const localized = Object.hasOwn(corrections, key) ? corrections[key] : official.get(identity);
    const translation = localized && variables(key) === variables(localized) ? localized : translatedText(key, dictionary);
    if (!translation || existing.has(identity)) continue;
    existing.add(identity);
    const fields = context ? ['msgctxt ' + JSON.stringify(context)] : [];
    fields.push('msgid ' + JSON.stringify(key));
    if (plural) {
      fields.push('msgid_plural ' + JSON.stringify(plural), 'msgstr[0] ' + JSON.stringify(localizeFormatChoices(translation)),
        'msgstr[1] ' + JSON.stringify(translatedText(plural, dictionary) ?? localizeFormatChoices(translation)));
    } else fields.push('msgstr ' + JSON.stringify(localizeFormatChoices(translation)));
    extra.push(fields.join('\n'));
  }
  return { bytes: Buffer.from('# Calculator-zh-CN ' + localizationRevision + ' ' + id + '\n' + locale + '\n\n' + extra.join('\n\n') + '\n'),
    count: count + extra.length };
}

function translateCookingDifficultyScene(source, dictionary) {
  return translateFormattedScene(source, dictionary, cookingDifficultyTemplates);
}

function localizedSceneReplacements(exe, dictionary) {
  const scenes = withGamePack(exe, ({ entries }) => [...entries.keys()]);
  const sceneDictionary = { ...dictionary, ...sceneTextOverrides };
  const bankDictionary = { ...sceneDictionary, Double: '双击' };
  const replacements = formattedScenes.flatMap(([name, templates]) => {
    const scene = scenes.find(entry => entry.endsWith('-' + name + '.scn'));
    const result = scene && translateFormattedScene(readPackedFile(exe, scene),
      name === 'bank_tag_view' ? bankDictionary : sceneDictionary, templates, ownTranslations);
    return result ? [[scene, result]] : [];
  });
  for (const [name, translations] of Object.entries(expandedScenes)) {
    const scene = scenes.find(entry => entry.endsWith('-' + name + '.scn'));
    if (!scene) continue;
    const original = readPackedFile(exe, scene);
    const result = expandSceneTranslations(original, translations);
    const wrapped = combatDescriptionLabels[name] && wrapCombatDescription(result?.bytes ?? original, combatDescriptionLabels[name]);
    if (wrapped) replacements.push([scene, { bytes: wrapped, count: (result?.count ?? 0) + 1 }]);
    else if (result) replacements.push([scene, result]);
  }
  const shopScene = scenes.find(entry => entry.endsWith('-shop_purchase_view.scn'));
  const shopDescription = shopScene && wrapShopDescription(readPackedFile(exe, shopScene));
  if (shopDescription) replacements.push([shopScene, shopDescription]);
  return replacements;
}

function packedSceneBodyOffset(source) {
  if (source.length < 100 || source.toString('ascii', 0, 4) !== 'RSRC' ||
      source.toString('ascii', source.length - 4) !== 'RSRC' ||
      source.readUInt32LE(4) !== 0 || source.readUInt32LE(12) !== 4 ||
      source.readUInt32LE(20) !== 6) return null;
  let offset = 24;
  const word = () => {
    const value = source.readUInt32LE(offset);
    offset += 4;
    return value;
  };
  const string = () => {
    const length = word();
    const end = offset + length;
    if (!length || end > source.length - 4 || source[end - 1] !== 0) throw new RangeError('Invalid scene string');
    const value = source.toString('utf8', offset, end - 1);
    offset = end;
    return value;
  };
  try {
    if (string() !== 'PackedScene' || word() !== 0 || word() !== 0) return null;
    const flags = word();
    if (flags & ~7) return null;
    offset += 8 + 11 * 4;
    for (let count = word(); count > 0; count--) string();
    for (let count = word(); count > 0; count--) {
      string();
      string();
      if (flags & 2) offset += 8;
    }
    let body = 0;
    for (let count = word(); count > 0; count--) {
      string();
      const next = word();
      if (word() !== 0 || next <= body) return null;
      body = next;
    }
    if (body < offset) return null;
    offset = body;
    return string() === 'PackedScene' ? body : null;
  } catch {
    return null;
  }
}

function expandSceneTranslations(source, translations) {
  // Only the final resource can grow without moving a resource directory offset.
  const body = packedSceneBodyOffset(source);
  if (body === null) return null;
  const chunks = [];
  let cursor = 0;
  let count = 0;
  for (let offset = body; offset + 8 < source.length - 4; offset++) {
    if (source.readUInt32LE(offset) !== 5) continue;
    const length = source.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    if (!length || end > source.length - 4 || source[end - 1] !== 0) continue;
    const original = source.toString('utf8', offset + 8, end - 1);
    const key = original.trimEnd();
    if (!Object.hasOwn(translations, key) || Buffer.byteLength(original) + 1 !== length) continue;
    const translation = translations[key];
    if (translation === original || variables(key) !== variables(translation)) continue;
    const value = Buffer.from(translation + '\0');
    const size = Buffer.alloc(4);
    size.writeUInt32LE(value.length);
    chunks.push(source.subarray(cursor, offset + 4), size, value);
    cursor = end;
    offset = end - 1;
    count++;
  }
  return count ? { bytes: Buffer.concat([...chunks, source.subarray(cursor)]), count } : null;
}

function wrapCombatDescription(source, label) {
  const body = packedSceneBodyOffset(source);
  if (body === null) return null;
  const word = offset => source.readUInt32LE(offset);
  // The _bundled dictionary serializes names, variants, then the node table.
  const field = key => {
    const end = source.indexOf(key + '\0', body);
    const start = end - 8;
    if (start < body || word(start) !== 5 || word(start + 4) !== key.length + 1) throw new RangeError('Unknown scene layout');
    return start;
  };
  try {
    const namesStart = field('names') + 14;
    const variantsStart = field('variants');
    const variants = variantsStart + 17;
    const nodeCount = field('node_count');
    const nodeTable = field('nodes') + 14;
    if (word(namesStart) !== 34 || word(variants) !== 30 ||
        word(nodeCount + 19) !== 3 || word(nodeTable) !== 32) return null;
    const names = [];
    let cursor = namesStart + 8;
    for (let count = word(namesStart + 4); count > 0; count--) {
      const length = word(cursor);
      if (!length || cursor + 4 + length > variantsStart || source[cursor + 3 + length] !== 0) return null;
      names.push(source.toString('utf8', cursor + 4, cursor + 3 + length));
      cursor += 4 + length;
    }
    if (cursor !== variantsStart || nodeCount <= variants || nodeTable <= nodeCount) return null;
    const nodeEnd = nodeTable + 8 + 4 * word(nodeTable + 4);
    let property = null;
    cursor = nodeTable + 8;
    for (let count = word(nodeCount + 23); count > 0; count--) {
      if (cursor + 24 >= nodeEnd || nodeEnd > source.length - 4) return null;
      const target = names[word(cursor + 8)] === 'Label' && names[word(cursor + 12) & 0x3ffff] === label;
      const properties = word(cursor + 20);
      cursor += 24;
      if (cursor + 8 * properties >= nodeEnd) return null;
      for (let i = 0; i < properties; i++, cursor += 8) {
        if (target && names[word(cursor)] === 'autowrap_mode') property = cursor + 4;
      }
      cursor += 4 + 4 * word(cursor);
    }
    if (cursor !== nodeEnd || property === null) return null;
    const bytes = Buffer.from(source);
    const variantCount = word(variants + 4);
    if (word(property) === variantCount - 1 && word(nodeCount - 8) === 3 && word(nodeCount - 4) === 3) return null;
    const smartWrap = Buffer.alloc(8);
    smartWrap.writeUInt32LE(3, 0); // Godot binary integer variant.
    smartWrap.writeUInt32LE(3, 4); // AUTOWRAP_WORD_SMART.
    bytes.writeUInt32LE(variantCount, property);
    bytes.writeUInt32LE(variantCount + 1, variants + 4);
    return Buffer.concat([bytes.subarray(0, nodeCount), smartWrap, bytes.subarray(nodeCount)]);
  } catch {
    return null;
  }
}

function wrapShopDescription(source) {
  // A PackedScene property points into a shared variant table. Repoint only
  // Description.autowrap_mode on the verified layout, leaving other nodes alone.
  const sourceHash = '99fc8d3ba9dd8658c8fdf3de700073ccc9944f595a764be65f759e28d0d92053';
  if (crypto.createHash('sha256').update(source).digest('hex') !== sourceHash) return null;
  const bytes = Buffer.from(source);
  bytes.writeUInt32LE(4, 7703); // Variant 4 is Godot's AUTOWRAP_WORD_SMART (3).
  return { bytes, count: 1 };
}

function translateFormattedScene(source, dictionary, templates, fallback = dictionary) {
  if (source.toString('ascii', 0, 4) !== 'RSRC') return null;
  const bytes = Buffer.from(source);
  let count = 0;
  // These labels format their values before Godot's automatic translation.
  // Rewrite only complete, same-length scene strings so resource offsets stay valid.
  for (const key of templates) {
    const original = Buffer.from(key);
    const text = [translatedText(key, dictionary), translatedText(key, fallback)]
      .find(value => value && value !== key && Buffer.byteLength(value) <= original.length);
    if (!text) continue;
    const translation = Buffer.from(text);
    for (let offset = source.indexOf(original); offset >= 0; offset = source.indexOf(original, offset + original.length)) {
      if (offset < 8 || source[offset + original.length] !== 0 ||
          source.readUInt32LE(offset - 8) !== 5 || source.readUInt32LE(offset - 4) !== original.length + 1) continue;
      bytes.fill(0x20, offset, offset + original.length);
      translation.copy(bytes, offset);
      count++;
    }
  }
  return count ? { bytes, count } : null;
}

function translateBasePackage(bytes, dictionary) {
  const source = bytes.toString('utf8');
  const tokens = /"(?:[^"\\]|\\.)*"/gs;
  const directValue = /\s*:\s*("(?:[^"\\]|\\.)*")/ys;
  const textArray = /\s*:\s*(\[(?:\s|,|"(?:[^"\\]|\\.)*")*\])/ys;
  const chunks = [];
  let cursor = 0;
  let count = 0;
  const replace = (literal, end) => {
    const key = JSON.parse(literal);
    const translation = translatedText(key, dictionary);
    if (!translation || translation === key) return;
    chunks.push(source.slice(cursor, end - literal.length), JSON.stringify(translation));
    cursor = end;
    count++;
  };
  for (const token of source.matchAll(tokens)) {
    if (token.index < cursor) continue;
    const field = token[0].slice(1, -1);
    const start = token.index + token[0].length;
    if (displayFields.has(field)) {
      directValue.lastIndex = start;
      const match = directValue.exec(source);
      if (match) replace(match[1], directValue.lastIndex);
    } else if (field === 'CustomConditions') {
      textArray.lastIndex = start;
      const match = textArray.exec(source);
      if (!match) continue;
      const arrayStart = textArray.lastIndex - match[1].length;
      for (const item of match[1].matchAll(tokens)) {
        replace(item[0], arrayStart + item.index + item[0].length);
      }
    }
  }
  chunks.push(source.slice(cursor));
  return { bytes: Buffer.from(chunks.join('')), count };
}

async function stageLocalizedExe(exe, destination, replacements) {
  const layout = withGamePack(exe, pack => {
    const { entries, directory, directoryStart, directoryEntriesEnd, read, size, peOffset, packSection, packOffset, packEnd, dataStart } = pack;
    const optionalHeader = peOffset + 24;
    const header = read(optionalHeader, 152);
    const certificateOffset = header.readUInt32LE(144);
    const certificateSize = header.readUInt32LE(148);
    const oldFooter = read(packEnd - 12, 12);
    if (header.readUInt16LE(0) !== 0x20b ||
        oldFooter.toString('ascii', 8) !== 'GDPC' || oldFooter.readBigUInt64LE() !== BigInt(packEnd - 12 - packOffset) ||
        (packEnd !== size && (certificateOffset !== packEnd || certificateOffset + certificateSize !== size))) {
      throw new Error('unsupported');
    }
    const originalBaseEntry = entries.get(basePackagePath);
    if (originalBaseEntry === undefined) throw new Error('unsupported');
    const extraEntries = [];
    if (!entries.has(originalBasePackagePath)) {
      const name = Buffer.from(originalBasePackagePath);
      const nameLength = Math.ceil((name.length + 1) / 4) * 4;
      const alias = Buffer.alloc(4 + nameLength + 36);
      alias.writeUInt32LE(nameLength);
      name.copy(alias, 4);
      directory.copy(alias, 4 + nameLength, originalBaseEntry, originalBaseEntry + 36);
      directory.writeUInt32LE(directory.readUInt32LE(0) + 1);
      extraEntries.push(alias);
    }
    let newDirectoryStart = directoryStart;
    const chunks = [];
    for (const [name, bytes] of replacements) {
      const entry = entries.get(name);
      if (entry === undefined || directory.readUInt32LE(entry + 32) !== 0) throw new Error('unsupported');
      const padding = Buffer.alloc((16 - bytes.length % 16) % 16);
      directory.writeBigUInt64LE(BigInt(newDirectoryStart - dataStart), entry);
      directory.writeBigUInt64LE(BigInt(bytes.length), entry + 8);
      crypto.createHash('md5').update(bytes).digest().copy(directory, entry + 16);
      chunks.push(bytes, padding);
      newDirectoryStart += bytes.length + padding.length;
    }
    const packSize = newDirectoryStart + directory.length + extraEntries.reduce((total, entry) => total + entry.length, 0) - packOffset;
    const footer = Buffer.alloc(12);
    footer.writeBigUInt64LE(BigInt(packSize));
    footer.write('GDPC', 8);
    const sectionSize = Buffer.alloc(4);
    sectionSize.writeUInt32LE(packSize + footer.length);
    const directoryOffset = Buffer.alloc(8);
    directoryOffset.writeBigUInt64LE(BigInt(newDirectoryStart - packOffset));
    return { directoryStart, chunks: [...chunks, directory.subarray(0, directoryEntriesEnd), ...extraEntries,
      directory.subarray(directoryEntriesEnd), footer], patches: [
      [optionalHeader + 64, Buffer.alloc(4)],   // PE checksum
      [optionalHeader + 144, Buffer.alloc(8)], // Original Authenticode signature only covers the unmodified EXE
      [packSection + 16, sectionSize],
      [packOffset + 32, directoryOffset]
    ] };
  });
  await pipeline(fs.createReadStream(exe, { end: layout.directoryStart - 1 }), fs.createWriteStream(destination, { flags: 'wx' }));
  const handle = await files.open(destination, 'r+');
  try {
    let position = layout.directoryStart;
    for (const bytes of layout.chunks) {
      if ((await handle.write(bytes, 0, bytes.length, position)).bytesWritten !== bytes.length) throw new Error('incomplete-write');
      position += bytes.length;
    }
    for (const [offset, bytes] of layout.patches) {
      if ((await handle.write(bytes, 0, bytes.length, offset)).bytesWritten !== bytes.length) throw new Error('incomplete-write');
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (const [name, bytes] of replacements) {
    if (!readPackedFile(destination, name).equals(bytes)) throw new Error('verification-failed');
  }
}

async function gameIsOpen() {
  const { stdout } = await promisify(execFile)('tasklist.exe', [
    '/FI', 'IMAGENAME eq Melvor2.exe', '/FO', 'CSV', '/NH'
  ], { windowsHide: true, timeout: 5000 });
  return /^"Melvor2\.exe"/im.test(stdout);
}

function createGameLocalization(exe, log, isOpen = gameIsOpen) {
  let busy = false;
  const localePath = () => withGamePack(exe, ({ entries }) => entries.has(chineseLocalePath) &&
    readPackedFile(exe, 'project.binary').includes(Buffer.from(chineseLocalePath)) ? chineseLocalePath : englishLocalePath);
  const getLocale = resource => readPackedFile(exe, resource).toString('utf8');
  const assembly = gameAssemblyPath(path.dirname(exe));
  function status() {
    if (busy) return 'busy';
    try {
      const locale = getLocale(localePath());
      if (currentMarker.test(locale) && !needsRuntimeLocalization(fs.readFileSync(assembly))) return 'installed';
      return marker.test(locale) ? 'outdated' : 'available';
    } catch {
      return 'unsupported';
    }
  }

  async function install() {
    if (busy) return { state: 'busy' };
    busy = true;
    let temporary;
    let runtimeStage;
    let runtimeRollback;
    const unchanged = (before, now) =>
      before.ino === now.ino && before.size === now.size && before.mtimeMs === now.mtimeMs;
    try {
      if (await isOpen()) return { state: 'game-open' };
      const before = await files.stat(exe);
      const selectedLocale = localePath();
      const original = getLocale(selectedLocale);
      const runtimeBefore = await files.stat(assembly);
      const originalRuntime = await files.readFile(assembly);
      const runtime = localizeRuntime(originalRuntime);
      if (currentMarker.test(original) && !runtime) return { state: 'installed' };
      const id = crypto.randomBytes(16).toString('hex');
      const own = ownTranslations;
      let official = new Map();
      let names = new Map();
      try {
        official = officialLocaleEntries(getLocale(chineseLocalePath));
        names = readChineseNames(exe);
      } catch { /* Older versions may ship no Chinese catalog. */ }
      const dictionary = { ...own, ...Object.fromEntries([...names].flatMap(([key, { name }]) =>
        variables(key) === variables(name) ? [[key, name]] : [])) };
      const locale = translateLocale(original, own, id, runtimeTexts, official);
      const originalData = readBasePackageBytes(exe);
      const data = translateBasePackage(originalData, dictionary);
      if (!locale.count && !data.count) return { state: 'unsupported' };
      temporary = path.join(path.dirname(exe), '.calculator-zh-stage-' + id + '.tmp');
      const replacements = [[selectedLocale, locale.bytes], [basePackagePath, data.bytes]];
      let sceneCount = 0;
      for (const [scene, translated] of localizedSceneReplacements(exe, dictionary)) {
        replacements.push([scene, translated.bytes]);
        sceneCount += translated.count;
      }
      await stageLocalizedExe(exe, temporary, replacements);
      if (runtime) {
        runtimeStage = assembly + '.' + id + '.tmp';
        runtimeRollback = assembly + '.' + id + '.rollback.tmp';
        await files.writeFile(runtimeStage, runtime, { flag: 'wx', flush: true });
        await files.writeFile(runtimeRollback, originalRuntime, { flag: 'wx', flush: true });
      }
      if (await isOpen()) return { state: 'game-open' };
      const [now, runtimeNow] = await Promise.all([files.stat(exe), files.stat(assembly)]);
      if (!unchanged(before, now) || !unchanged(runtimeBefore, runtimeNow)) throw new Error('game-changed');
      if (runtimeStage) await files.rename(runtimeStage, assembly);
      try {
        await files.rename(temporary, exe);
      } catch (error) {
        if (runtimeRollback) {
          try {
            await files.rename(runtimeRollback, assembly);
          } catch {
            log.record('game_localization_rollback_failed');
          }
        }
        throw error;
      }
      log.record('game_localization_installed', { messages: locale.count, dataFields: data.count, runtime: !!runtime });
      return { state: 'installed', count: locale.count + data.count + sceneCount };
    } catch (error) {
      log.record('game_localization_failed', { code: error.code ?? error.message });
      if (error.code === 'ENOSPC') return { state: 'no-space' };
      return { state: error.message === 'unsupported' ? 'unsupported' : 'failed' };
    } finally {
      if (temporary) await files.rm(temporary, { force: true }).catch(() => {});
      if (runtimeStage) await files.rm(runtimeStage, { force: true }).catch(() => {});
      if (runtimeRollback) await files.rm(runtimeRollback, { force: true }).catch(() => {});
      busy = false;
    }
  }

  return { status, install };
}

module.exports = { createGameLocalization, translateLocale, officialLocaleEntries, translateBasePackage, translateCookingDifficultyScene, localizedSceneReplacements };
