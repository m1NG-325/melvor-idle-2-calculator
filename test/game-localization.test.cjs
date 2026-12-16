const assert = require('node:assert/strict');
const { test } = require('node:test');
const { translateLocale, officialLocaleEntries, translateBasePackage } = require('../game-localization.cjs');
const dictionary = require('../vendor/own-game-zh.json');

test('27435141 updates fuzzy English labels and precision only with verified replacements', () => {
  const original = '#, fuzzy, c-format\nmsgid "Full Cut Rewards"\nmsgstr "On Cut Rewards"\n\n' +
    '#, fuzzy\nmsgid "{0:P4}"\nmsgstr "{0:P0}"\n\n#, fuzzy\nmsgid "Unknown {0}"\nmsgstr "Old"';
  const official = officialLocaleEntries('msgid "{0:P4}"\nmsgstr "{0:P4}"\n\nmsgid "Unknown {0}"\nmsgstr "缺少参数"');
  const text = translateLocale(original, {}, '1'.repeat(32), [], official).bytes.toString();
  assert.ok(text.includes('#, c-format\nmsgid "Full Cut Rewards"\nmsgstr "砍倒后获得"'));
  assert.ok(text.includes('msgstr "{0:P4}"'));
  assert.ok(text.includes('#, fuzzy\nmsgid "Unknown {0}"'));
});

test('the grain correction supersedes the official mistranslation in both the locale and item display data', () => {
  const po = 'msgid "Grain"\nmsgid_plural "Grain"\nmsgstr[0] "胭脂虫"\nmsgstr[1] "胭脂虫"';
  const official = officialLocaleEntries(po);
  const options = { Grain: official.get(JSON.stringify(['', 'Grain'])) };
  const locale = translateLocale(po, options, '0'.repeat(32), [], official).bytes.toString();
  assert.match(locale, /msgstr\[0\] "谷物"\nmsgstr\[1\] "谷物"/);
  const { bytes } = translateBasePackage(Buffer.from('{"Id":"Grain","DisplayName":{"Singular":"Grain","Plural":"Grain"}}'), options);
  assert.deepEqual(JSON.parse(bytes), { Id: 'Grain', DisplayName: { Singular: '谷物', Plural: '谷物' } });
});

test('shop modifier translations keep SmartFormat operators while localizing their output', () => {
  const source = '{Value:0%} {Value:cond:<0?Decreased|>=0?Increased} chance';
  const translated = '{Value:cond:<0?Decreased|>=0?Increased}获得概率{Value:0%}';
  const data = Buffer.from(JSON.stringify({ TemplateString: source }));
  const { bytes } = translateBasePackage(data, { [source]: translated });
  assert.equal(JSON.parse(bytes).TemplateString, '{Value:cond:<0?降低|>=0?提高}获得概率{Value:0%}');
});

test('official translations take priority in their original context, with safe supplemental fallbacks', () => {
  const source = 'msgctxt "attack"\nmsgid "Guard"\nmsgstr "Guard"\n\n' +
    'msgid "Guard"\nmsgstr "Guard"\n\nmsgid "XP {0}"\nmsgstr "XP {0}"';
  const official = officialLocaleEntries('msgctxt "attack"\nmsgid "Guard"\nmsgstr "格挡"\n\n' +
    '#, fuzzy\nmsgid "Guard"\nmsgstr "旧译文"\n\nmsgid "XP {0}"\nmsgstr "缺失参数"');
  const { bytes } = translateLocale(source, { Guard: '守卫', 'XP {0}': '经验 {0}' }, '0'.repeat(32), [], official);
  assert.match(bytes.toString(), /msgctxt "attack"\nmsgid "Guard"\nmsgstr "格挡"/);
  assert.match(bytes.toString(), /msgid "Guard"\nmsgstr "守卫"/);
  assert.match(bytes.toString(), /msgstr "经验 \{0\}"/);
});

test('the game locale includes settings labels omitted from the original translation file', () => {
  const locale = translateLocale('', dictionary, 'a'.repeat(32)).bytes.toString('utf8');
  for (const label of ['Always show Item Stats in tooltips', 'Show found items in openable item drops',
    'Queue Mastery Guild Task Notifications', 'Guild notification click behaviour', 'Dismiss current', 'Dismiss all',
    'Use Gray for Unmet Conditions', 'Anti-Aliasing (MSAA)']) {
    assert.match(dictionary[label], /\p{Script=Han}/u);
    assert.ok(locale.includes('msgid ' + JSON.stringify(label) + '\nmsgstr ' + JSON.stringify(dictionary[label])), label);
  }
});

test('the owned dictionary translates the active English locale and preserves unmatched entries', () => {
  const input = [
    'msgid ""\nmsgstr ""\n"Language: en_GB\\n"',
    '#: example\nmsgctxt "weapon"\nmsgid "Steel Dagger"\nmsgid_plural "Steel Daggers"\nmsgstr[0] "Steel Dagger"\nmsgstr[1] "Steel Daggers"',
    'msgid ""\n"Charge "\n"{Value:F0}"\nmsgstr "原值 " \n"{Value:F0}"',
    'msgid "New item"\nmsgstr "New item"',
    'msgid "Bonus {Value}"\nmsgstr "加成 {Value}"'
  ].join('\n\n');
  const { bytes, count } = translateLocale(input, {
    'Steel Dagger': '钢制匕首',
    'Charge {Value:F0}': '充能 {Value:F0}',
    'Bonus {Value}': '不兼容的译文'
  }, '0'.repeat(32));
  const result = bytes.toString();
  assert.equal(count, 2);
  assert.match(result, /msgctxt "weapon"\nmsgid "Steel Dagger"\nmsgid_plural "Steel Daggers"\nmsgstr\[0\] "钢制匕首"\nmsgstr\[1\] "钢制匕首"/);
  assert.match(result, /msgstr "充能 \{Value:F0\}"/);
  assert.match(result, /msgid "New item"\nmsgstr "New item"/);
  assert.match(result, /msgid "Bonus \{Value\}"\nmsgstr "加成 \{Value\}"/);
  assert.match(result, /"Language: en_GB\\n"/);
});

test('game data translation only replaces display text and preserves mechanical identifiers', () => {
  const data = { Objects: { Item: [{ Id: 'Axe', DisplayName: { Singular: 'Axe' }, Description: 'Equip for {Skill}',
    Reward: { Item: 'Axe', Quantity: 2 }, TemplateString: '{Skill}: {Value}' }] } };
  const { bytes, count } = translateBasePackage(Buffer.from(JSON.stringify(data)), {
    Axe: '斧头', 'Equip for {Skill}': '装备到{Skill}栏', '{Skill}: {Value}': '错误模板'
  });
  assert.equal(count, 2);
  assert.deepEqual(JSON.parse(bytes).Objects.Item[0], {
    Id: 'Axe', DisplayName: { Singular: '斧头' }, Description: '装备到{Skill}栏',
    Reward: { Item: 'Axe', Quantity: 2 }, TemplateString: '{Skill}: {Value}'
  });
  const largeInteger = '{"Description":"Axe", "Quantity":9223372036854775807}';
  assert.equal(translateBasePackage(Buffer.from(largeInteger), { Axe: '斧头' }).bytes.toString(),
    '{"Description":"斧头", "Quantity":9223372036854775807}');
});

test('damage range translation uses the two arguments that the game supplies', () => {
  const source = '{0:N0}-{0:N0} Damage';
  const bytes = translateLocale('msgid "' + source + '"\nmsgstr "' + source + '"',
    { [source]: '{0:N0}-{1:N0} 伤害' }, '0'.repeat(32)).bytes;
  assert.match(bytes.toString(), /msgstr "\{0:N0\}-\{1:N0\} 伤害"/);
});

test('quest requirements translate display arrays without changing mechanical conditions', () => {
  const text = 'Must be able to defeat a [color=#FFD16D]Combat Level 15[/color] [u]Dungeon Boss[/u] multiple times';
  const requirements = { CustomConditions: [text, 'Untranslated note'], Conditions: [text] };
  const original = { VisualOnlyRequiredRequirements: requirements, Id: text };
  const { bytes, count } = translateBasePackage(Buffer.from(JSON.stringify(original)), dictionary);
  assert.equal(count, 1);
  assert.deepEqual(JSON.parse(bytes), {
    VisualOnlyRequiredRequirements: { ...requirements, CustomConditions: [dictionary[text], 'Untranslated note'] },
    Id: text
  });
});

test('missing runtime messages are added once for each context and plural forms keep their own translation', () => {
  const po = 'msgid "Dismiss"\nmsgstr "Dismiss"\n';
  const extra = [['Dismiss', '', ''], ['Dismiss', '', 'Notification'], ['Task', 'Tasks', '']];
  const { bytes, count } = translateLocale(po, { Dismiss: '关闭', Task: '任务', Tasks: '多项任务' }, '0'.repeat(32), extra);
  const result = bytes.toString();
  assert.equal(count, 3);
  assert.equal([...result.matchAll(/^msgid "Dismiss"/gm)].length, 2);
  assert.match(result, /msgctxt "Notification"\nmsgid "Dismiss"\nmsgstr "关闭"/);
  assert.match(result, /msgid_plural "Tasks"\nmsgstr\[0\] "任务"\nmsgstr\[1\] "多项任务"/);
});

test('only the current runtime patch is shipped and its hashes match queue verification', () => {
  const { queueRuntimes, localizeRuntime } = require('../game-runtime.cjs');
  const vendor = require('node:path').join(__dirname, '../vendor');
  const patches = require('node:fs').readdirSync(vendor).filter(name => name.startsWith('game-runtime-zh-duration-'));
  assert.deepEqual(patches, ['game-runtime-zh-duration-27435141.json']);
  const delta = Buffer.from(require('../vendor/' + patches[0]).data, 'base64');
  assert.equal(delta.toString('ascii', 0, 8), 'M2ZHDP02');
  assert.equal(queueRuntimes.get(delta.toString('hex', 24, 56)), Number(delta.readBigUInt64LE(8)));
  assert.equal(queueRuntimes.get(delta.toString('hex', 56, 88)), Number(delta.readBigUInt64LE(16)));
  assert.equal(localizeRuntime(Buffer.alloc(11856272)), undefined);
});
