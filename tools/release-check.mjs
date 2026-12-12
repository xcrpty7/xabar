// Проверка перед выпуском: node tools/release-check.mjs
// 1) все файлы приложения есть в наборе service worker, и все файлы набора существуют
//    (иначе установка нового SW падает и пользователи молча остаются на старой версии);
// 2) если файлы приложения изменились с последнего коммита — VERSION в sw.js поднят
//    (иначе установленные приложения так и будут отдавать старый набор из кэша).
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const sw = readFileSync(join(root, 'sw.js'), 'utf8');
const assets = [...sw.match(/const ASSETS = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const version = (src) => src.match(/const VERSION = (\d+);/)?.[1] ?? src.match(/const CACHE = '([^']+)'/)?.[1];

const walk = (dir) => readdirSync(join(root, dir)).flatMap((f) => (statSync(join(root, dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
const app = ['manifest.webmanifest', ...['js', 'css', 'vendor', 'icons'].flatMap(walk)].filter((f) => !f.endsWith('.md'));
const errors = [];
for (const f of app) if (!assets.includes(f)) errors.push(`нет в ASSETS: ${f}`);
for (const f of assets) if (f !== './' && !existsSync(join(root, f))) errors.push(`в ASSETS, но файла нет: ${f}`);

const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
const changed = git('diff', '--name-only', 'HEAD').split('\n').filter((f) => f && (f === 'index.html' || app.includes(f)));
const before = version(git('show', 'HEAD:sw.js'));
if (changed.length && version(sw) === before) errors.push(`файлы изменились (${changed.join(', ')}), а VERSION в sw.js тот же: ${before}`);

if (errors.length) {
  console.error('✘ выпускать нельзя:\n  ' + errors.join('\n  '));
  process.exit(1);
}
console.log(`✔ набор SW: ${assets.length} файлов, VERSION ${version(sw)} (было ${before}), изменено файлов приложения: ${changed.length}`);
