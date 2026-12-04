// pages/ のHTML内のインラインスクリプトと .js の構文を node --check で検査する
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = new URL('../pages/', import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), 'kf-check-'));
let failed = 0;

function check(label, code) {
  const file = join(tmp, `${label.replace(/[^\w.-]/g, '_')}.js`);
  writeFileSync(file, code);
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`NG  ${label}\n${(r.stderr || '').split('\n').slice(0, 6).join('\n')}`);
  } else {
    console.log(`OK  ${label}`);
  }
}

for (const ent of readdirSync(dir, { withFileTypes: true })) {
  if (!ent.isFile()) continue;
  const name = ent.name;
  if (!name.endsWith('.html') && !name.endsWith('.js')) continue;
  const src = readFileSync(join(dir, name), 'utf8');
  if (name.endsWith('.html')) {
    const scripts = [...src.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    scripts.forEach((code, i) => code.trim() && check(`${name}#script${i + 1}`, code));
  } else if (name.endsWith('.js')) {
    check(name, src);
  }
}

rmSync(tmp, { recursive: true, force: true });
if (failed) { console.error(`\n${failed} 件の構文エラー`); process.exit(1); }
