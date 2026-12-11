#!/usr/bin/env node
/**
 * Extracts compact per-repo `.agents/micro-skills.md` hints from local Antigravity
 * transcript retry pairs (failed command -> succeeding command within same turn & repo).
 *
 * Usage:
 *   node extract-micro-skills.mjs --repo "K:\src\Shadow Hearts Recomp" [--days 14] [--min-count 2] [--write]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const out = { repo: '', days: 14, minCount: 2, write: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo' && argv[i + 1]) out.repo = argv[++i];
    else if (a === '--days' && argv[i + 1]) out.days = Math.max(1, Number(argv[++i]) || 14);
    else if (a === '--min-count' && argv[i + 1]) out.minCount = Math.max(1, Number(argv[++i]) || 2);
    else if (a === '--write') out.write = true;
  }
  return out;
}

function unwrapCommandLine(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed;
    } catch {
      s = s.slice(1, -1);
    }
  }
  // Ignore huge multi-line inline scripts
  if (s.includes('\n') && s.length > 180) return '';
  return s.replace(/\s+/g, ' ').trim();
}

function normSlash(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function extractMicroSkills({ repo, days = 14, minCount = 2, brainDir }) {
  const repoFull = normSlash(path.resolve(repo));
  const root = brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const cutoff = Date.now() - days * 86400 * 1000;

  const transitions = new Map();
  let sessionsScanned = 0;

  for (const dir of fs.readdirSync(root)) {
    const tpath = path.join(root, dir, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tpath)) continue;
    try {
      if (fs.statSync(tpath).mtimeMs < cutoff) continue;
    } catch {
      continue;
    }
    const raw = fs.readFileSync(tpath, 'utf8');
    // Match exact normalized full repo path (forward or escaped backslashes)
    if (!normSlash(raw.replace(/\\\\/g, '/')).includes(repoFull)) continue;
    sessionsScanned++;

    let pendingCmds = [];
    let lastFailedCmd = '';

    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === 'USER_INPUT') {
        pendingCmds = [];
        lastFailedCmd = '';
      } else if (o.type === 'PLANNER_RESPONSE' && Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          if (tc.name === 'run_command') {
            const cl = unwrapCommandLine(tc.args?.CommandLine || '');
            if (cl) pendingCmds.push(cl);
          }
        }
      } else if (o.type === 'GENERIC' && pendingCmds.length > 0) {
        const c = String(o.content || '');
        const isCmdOutput = /Command exited with code -?\d+/.test(c);
        if (!isCmdOutput) continue; // Ignore update_focus/update_steps "OK" responses
        const cmd = pendingCmds.shift();
        const failed = /Command exited with code [1-9]|Command exited with code -/.test(c);
        const passed = /Command exited with code 0\b/.test(c);
        if (failed) {
          lastFailedCmd = cmd;
        } else if (passed && lastFailedCmd && lastFailedCmd !== cmd) {
          // Only pair related commands sharing the first token or same domain tool
          const h1 = lastFailedCmd.split(/\s+/)[0].toLowerCase();
          const h2 = cmd.split(/\s+/)[0].toLowerCase();
          if (h1 === h2 || (/(rg|select-string|git|grep)/.test(h1) && /(rg|select-string|git|grep)/.test(h2))) {
            const pair = `${lastFailedCmd.slice(0, 100)}  ==>  ${cmd.slice(0, 120)}`;
            transitions.set(pair, (transitions.get(pair) || 0) + 1);
          }
          lastFailedCmd = '';
        } else if (passed) {
          lastFailedCmd = '';
        }
      }
    }
  }

  const topFixes = [...transitions.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12);

  const md = [
    `# Micro-skills (${path.basename(repo)})`,
    `<!-- Gerado de ${sessionsScanned} sessões (últimos ${days} dias, minCount=${minCount}) -->`,
    '',
    ...(topFixes.length
      ? topFixes.map(([pair, count]) => `- (${count}x) Evitar \`${pair.split('  ==>  ')[0]}\` -> usar \`${pair.split('  ==>  ')[1]}\``)
      : ['- Nenhum padrão recorrente de retry encontrado nesta janela.']),
    '',
  ].join('\n');

  return { repo: repoFull, sessionsScanned, topFixesCount: topFixes.length, markdown: md };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.repo) {
    console.error('Uso: node extract-micro-skills.mjs --repo "<caminho>" [--days 14] [--min-count 2] [--write]');
    process.exit(2);
  }
  const res = extractMicroSkills(args);
  if (args.write) {
    const outPath = path.join(path.resolve(args.repo), '.agents', 'micro-skills.md');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, res.markdown, 'utf8');
    console.log(`Gravado em ${outPath} (${res.topFixesCount} padrões de ${res.sessionsScanned} sessões).`);
  } else {
    console.log(res.markdown);
  }
}
