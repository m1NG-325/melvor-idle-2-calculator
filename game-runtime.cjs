const path = require('node:path');
const { createHash } = require('node:crypto');
const { brotliDecompressSync } = require('node:zlib');
const ownTranslations = require('./vendor/own-game-zh.json');

const gameAssembly = 'GamesByMalcs.Melvor2';
const runtimeFolder = assembly => 'data_' + assembly + '_windows_x86_64';
const gameAssemblyPath = game => path.join(game, runtimeFolder(gameAssembly), gameAssembly + '.dll');
const runtimeSize = 11803536;
const priorLocalizedSize = 11793408;
const localizedSize = 11794432;
const currentRuntime = 'ad27d7141953bb76927f9e74992d629106455c7c017f3d0138ac8268ccf9796c';
const priorLocalizedRuntime = 'be3448992183315f9be43e2a91fdf3902a48bba5aaf58de8ae26aafd9596bb4b';
const localizedRuntime = '4a879988d738cfd907c13f6b9af4d57d95ab29822db640c5e9355a7dd5fcaf69';
const agilityLocalizedRuntime = 'd5df42e7c432c2517b1767e377c9e98eb97ed4b8b36b5e59cc8b8f13661be771';
const trackingLocalizedRuntime = '1fa2c53e323961940003f5f51c34e115f09c40f5e975fb2f199c846d1e40ae99';
const build27079290Size = 11856272;
const build27079290Runtime = '271ed922ff06cf5e73aa2f974ecf3672f1fabff145bea1d595e128d9dcefdde6';
const build27079290Localized = '117449674266c77c96984b4c70e9f814bd95c8a834747cea679eb148441f2534';
const build27079290Duration = '2cec56005e5fe63898d61fe01ab595cbfd0ce8730b75652c2213fcad44739bf3';
const build27079290DurationSize = 11847168;
const build27079290Tracking = '64941dc46fcf72d13d27f62cc2e542d1a4f1b00561808a92728a57697ab8a4d5';
const build27079290Ranching = 'd7ead5152b92d92ed3960eb3ba3a92db00f1e31a9ff94c299333845042ca3c15';
const build27079290TreeHealth = 'a9ff49ecebc4a84810545d15c3e1beef677b8a490e7b74d3e6aeb0ab0f3225e1';
const build27079290HuntingLayout = '32b46224c17ac521453a5ea080522241b081bf616c11a7e9b7bd55d2b7cce40a';
const ranchingRuntimeTexts = [
  ['Wants Pets', '想被抚摸'],
  ["Doesn't want Pets", '无需抚摸'],
  ['Sick', '生病'],
  ['Healthy', '健康'],
  ['Adult', '成年'],
  ['Infant', '幼崽'],
  ['Dead in\n{0:numbertime(ms):auto abbr noless:}', '寿命剩余\n{0:numbertime(ms):auto abbr noless:}'],
  ['Animals: {0:N0}/{1:N0}', '动物：{0:N0}/{1:N0}']
];
const stock274 = '7008754a3b37326778812da123b7c0ffd0a30c757095621e76b7de4c088ba019';
const chinese274 = '1e4d3290e14d360db02511c3f5fe7609c77c799dcb75eb1bbfaadee293ba3b32';
const queueRuntimes = new Map([
  [stock274, 15506832],
  [chinese274, 15497216],
  [build27079290Runtime, build27079290Size],
  [build27079290Localized, build27079290Size],
  [build27079290Duration, build27079290DurationSize],
  [build27079290Tracking, build27079290DurationSize],
  [build27079290Ranching, build27079290DurationSize],
  [build27079290TreeHealth, build27079290DurationSize],
  [build27079290HuntingLayout, build27079290DurationSize],
  ['0a5a9fff320aaaff781816dee0eee938d61d14982ba7f4523dd8ca31d95f27a9', 11732368],
  [currentRuntime, runtimeSize],
  [priorLocalizedRuntime, priorLocalizedSize],
  [localizedRuntime, localizedSize],
  [agilityLocalizedRuntime, localizedSize],
  [trackingLocalizedRuntime, localizedSize]
]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const localizableRuntimes = new Map([
  [stock274, queueRuntimes.get(stock274)],
  [build27079290Runtime, build27079290Size],
  [build27079290Localized, build27079290Size],
  [build27079290Duration, build27079290DurationSize],
  [build27079290Tracking, build27079290DurationSize],
  [build27079290Ranching, build27079290DurationSize],
  [build27079290TreeHealth, build27079290DurationSize]
]);
function needsRuntimeLocalization(original) {
  return [...localizableRuntimes.values()].includes(original.length) &&
    localizableRuntimes.get(digest(original)) === original.length;
}

function localizeRuntime(original) {
  if (![...localizableRuntimes.values()].includes(original.length)) return undefined;
  const hash = digest(original);
  if (localizableRuntimes.get(hash) !== original.length) return undefined;
  if (hash === stock274) return applyRuntimeDelta(original,
    require('./vendor/game-runtime-zh-duration-27435141.json').data, stock274, chinese274, queueRuntimes.get(chinese274));
  let localized = Buffer.from(original);
  if (hash === build27079290TreeHealth) return wrapHuntingCollectableNames(localized);
  if (hash === build27079290Runtime) {
    replaceRuntimeText(localized, '{0:N0} Skill XP', '{0:N0}技能经验值');
    if (digest(localized) !== build27079290Localized) throw Error('runtime-patch-invalid');
  }
  if (localized.length === build27079290Size) {
    localized = applyRuntimeDelta(localized, require('./vendor/game-runtime-zh-duration-27079290.json').data,
      build27079290Localized, build27079290Duration, build27079290DurationSize);
  }
  if (hash !== build27079290Tracking && hash !== build27079290Ranching) {
    replaceRuntimeText(localized, 'Select Tracking Period', '选择统计时段', '\u200b');
    if (digest(localized) !== build27079290Tracking) throw Error('runtime-patch-invalid');
  }
  if (hash !== build27079290Ranching) {
    for (const [source, translated] of ranchingRuntimeTexts) {
      replaceRuntimeText(localized, source, translated, '\u200b');
    }
    if (digest(localized) !== build27079290Ranching) throw Error('runtime-patch-invalid');
  }
  const treeHealthLabels = ['Tree Max HP (%)', 'Tree Max HP (Flat)', "Adjustment to the Tree's Max HP"];
  for (const source of treeHealthLabels) {
    replaceRuntimeText(localized, source, ownTranslations[source], '\u200b');
  }
  replaceTreeHealthMetadata(localized, treeHealthLabels);
  if (digest(localized) !== build27079290TreeHealth) throw Error('runtime-patch-invalid');
  return wrapHuntingCollectableNames(localized);
}

function wrapHuntingCollectableNames(localized) {
  // AddCollectableToList creates its labels in code. Change their wrap mode
  // from WORD to WORD_SMART so overlong terms wrap within the grid cell.
  const instruction = Buffer.from('6fdf1b000a25186a6fdd3e000a0d', 'hex');
  const offset = localized.indexOf(instruction);
  if (offset < 0 || localized.indexOf(instruction, offset + 1) !== -1) throw Error('runtime-patch-invalid');
  localized[offset + 6] = 0x19; // ldc.i4.3 replaces ldc.i4.2
  if (digest(localized) !== build27079290HuntingLayout) throw Error('runtime-patch-invalid');
  return localized;
}

function replaceTreeHealthMetadata(localized, labels) {
  // The exported stats metadata also carries these strings as length-prefixed UTF-16.
  const encode = (source, text) => Buffer.concat([
    Buffer.from([source.length * 2]),
    Buffer.from(text.padEnd(source.length, '\u200b'), 'utf16le')
  ]);
  const original = Buffer.concat(labels.map(source => encode(source, source)));
  const translated = Buffer.concat(labels.map(source => encode(source, ownTranslations[source])));
  const offset = localized.indexOf(original);
  if (offset < 0 || translated.length !== original.length || localized.indexOf(original, offset + 1) !== -1) {
    throw Error('runtime-patch-invalid');
  }
  translated.copy(localized, offset);
}

function replaceRuntimeText(localized, source, translated, padding = ' ') {
  const originalText = Buffer.from(source, 'utf16le');
  const matches = [];
  for (let offset = localized.indexOf(originalText); offset >= 0; offset = localized.indexOf(originalText, offset + originalText.length)) {
    if (offset > 0 && localized[offset - 1] === originalText.length + 1 && localized[offset + originalText.length] === 0) {
      matches.push(offset);
    }
  }
  if (!translated || translated.length > source.length || matches.length !== 1) throw Error('runtime-patch-invalid');
  const [offset] = matches;
  Buffer.from(translated.padEnd(source.length, padding), 'utf16le').copy(localized, offset);
  // A CLR user string containing a non-ASCII high byte requires the special-character flag.
  localized[offset + originalText.length] = 1;
}

function applyRuntimeDelta(original, encoded, fromHash, targetHash, targetSize) {
  const delta = Buffer.from(encoded, 'base64');
  function assert(valid) { if (!valid) throw new Error('runtime-patch-invalid'); }
  assert(delta.length >= 96 && delta.toString('ascii', 0, 8) === 'M2ZHDP02' &&
    delta.readBigUInt64LE(8) === BigInt(original.length) && delta.readBigUInt64LE(16) === BigInt(targetSize) &&
    delta.toString('hex', 24, 56) === fromHash && delta.toString('hex', 56, 88) === targetHash &&
    delta.readBigUInt64LE(88) === BigInt(delta.length - 96));
  const changes = brotliDecompressSync(delta.subarray(96), { maxOutputLength: 2 * targetSize });
  const target = Buffer.alloc(targetSize);
  let position = 0, written = 0;
  while (position < changes.length) {
    const operation = changes[position++];
    if (operation === 255) {
      assert(position === changes.length && written === target.length && digest(target) === targetHash);
      return target;
    }
    if (operation === 0) {
      const offset = Number(changes.readBigUInt64LE(position));
      const length = Number(changes.readBigUInt64LE(position + 8));
      position += 16;
      assert(length > 0 && offset + length <= original.length && written + length <= target.length);
      original.copy(target, written, offset, offset + length);
      written += length;
    } else if (operation === 1) {
      const length = changes.readUInt32LE(position);
      position += 4;
      assert(length > 0 && position + length <= changes.length && written + length <= target.length);
      changes.copy(target, written, position, position + length);
      position += length;
      written += length;
    } else if (operation === 2) {
      // A modified source range stores the byte differences modulo 256.
      const offset = Number(changes.readBigUInt64LE(position));
      const length = changes.readUInt32LE(position + 8);
      position += 12;
      assert(length > 0 && offset + length <= original.length && position + length <= changes.length &&
        written + length <= target.length);
      for (let index = 0; index < length; index++) {
        target[written + index] = (original[offset + index] + changes[position + index]) & 255;
      }
      position += length;
      written += length;
    } else assert(false);
  }
  throw new Error('runtime-patch-invalid');
}

module.exports = { gameAssembly, runtimeFolder, gameAssemblyPath, queueRuntimes, needsRuntimeLocalization, localizeRuntime };
