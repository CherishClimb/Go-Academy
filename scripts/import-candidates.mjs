#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importCandidatePack } from '../src/lib/candidateImport.ts';

const usage = `Usage (Node 24+):
  node scripts/import-candidates.mjs <candidates.json> [output.json] [--to-play B|W] [--force]

Default output: public/packs/my-originals/candidates.json
--to-play sets a fallback only for entries without toPlay.
Existing output files are preserved unless --force is given.
No manifest, UI, Firebase, or input file is modified.`;

async function main(args) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(usage + '\n');
    return;
  }
  const paths = [];
  let defaultToPlay;
  let force = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--force') force = true;
    else if (arg === '--to-play') {
      defaultToPlay = args[++index];
      if (!['B', 'W'].includes(defaultToPlay)) throw new Error('--to-play requires B or W');
    } else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
    else paths.push(arg);
  }
  if (paths.length < 1 || paths.length > 2) throw new Error(usage);
  const inputPath = resolve(paths[0]);
  const outputPath = paths[1] ? resolve(paths[1])
    : fileURLToPath(new URL('../public/packs/my-originals/candidates.json', import.meta.url));
  if (inputPath.toLowerCase() === outputPath.toLowerCase()) throw new Error('Input and output paths must differ');
  const input = JSON.parse((await readFile(inputPath, 'utf8')).replace(/^\uFEFF/, ''));
  const pack = importCandidatePack(input, { defaultToPlay });
  const json = JSON.stringify(pack, null, 2) + '\n';
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, json, { encoding: 'utf8', flag: force ? 'w' : 'wx' });
  process.stdout.write(`Imported ${pack.puzzles.length} draft candidate(s) -> ${outputPath}\n`);
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`Import failed: ${error.message}\n`);
  process.exitCode = 1;
});
