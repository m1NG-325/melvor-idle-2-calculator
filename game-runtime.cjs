const path = require('node:path');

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
const stock274 = '7008754a3b37326778812da123b7c0ffd0a30c757095621e76b7de4c088ba019';
const chinese274 = '1e4d3290e14d360db02511c3f5fe7609c77c799dcb75eb1bbfaadee293ba3b32';
const queueRuntimes = new Map([
  // Steam 27559172
  ['de76d7e447ca080229caeb2c31643b0693e57104bad68782e332354bc58080f8', 15514512],
  // Steam 27492932
  ['98092b71b548304091bd7b0a0e396ee245e0d99cda65c88206c4012703b72cb3', 15511952],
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

module.exports = { gameAssembly, runtimeFolder, gameAssemblyPath, queueRuntimes };
