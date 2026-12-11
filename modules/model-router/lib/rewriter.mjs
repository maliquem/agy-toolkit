import { classifyTask } from './classifier.mjs';

const AGY_NON_SESSION_SUBCMDS = new Set([
  'acp',
  'agent',
  'agents',
  'changelog',
  'conversations',
  'help',
  'install',
  'mcp',
  'mic-serve',
  'models',
  'plugin',
  'plugins',
  'remote-control',
  'update',
  'usage',
]);

/**
 * Finds the end index of the current shell command (stopping at unquoted ;, &&, ||, |).
 */
function findCommandSegmentEnd(str) {
  let quote = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '|' || (ch === '&' && str[i + 1] === '&')) {
      return i;
    }
  }
  return str.length;
}

/**
 * Tokenizes a single CLI command segment preserving exact character spans so flags
 * inside quoted prompt values are never mistaken for CLI options.
 */
function scanCliTokens(segment) {
  const tokens = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++;
    if (i >= segment.length) break;
    const start = i;
    let value = '';
    const ch = segment[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < segment.length) {
        if (segment[i] === '\\' && q === '"' && i + 1 < segment.length) {
          value += segment[i + 1];
          i += 2;
          continue;
        }
        if (segment[i] === q) {
          i++;
          break;
        }
        value += segment[i++];
      }
    } else {
      while (i < segment.length && !/\s/.test(segment[i])) {
        if ((segment[i] === '"' || segment[i] === "'") && i > start) {
          const q = segment[i++];
          while (i < segment.length && segment[i] !== q) {
            if (segment[i] === '\\' && q === '"' && i + 1 < segment.length) {
              value += segment[i + 1];
              i += 2;
              continue;
            }
            value += segment[i++];
          }
          if (i < segment.length) i++;
        } else {
          value += segment[i++];
        }
      }
    }
    tokens.push({ start, end: i, raw: segment.slice(start, i), value });
  }
  return tokens;
}

/**
 * Rewrites `agy` session invocations (`-p`/`--prompt`/`-i`/`--prompt-interactive`)
 * in a shell command string to inject or replace `--model <chosen>` without touching
 * prompt bodies or chained commands.
 */
export function rewriteAgyCliCommand(commandLine, context = {}) {
  const cmd = String(commandLine || '');
  const agyStart = /(^|[;&|]\s*)(agy(?:\.exe)?)\s+/i.exec(cmd);
  if (!agyStart) return { changed: false };

  const agyIdx = agyStart[0].toLowerCase().lastIndexOf(agyStart[2].toLowerCase());
  const offset = agyStart.index + agyIdx;
  const tail = cmd.slice(offset);
  const segEnd = findCommandSegmentEnd(tail);
  const seg = tail.slice(0, segEnd);
  const afterSeg = tail.slice(segEnd);

  const tokens = scanCliTokens(seg);
  if (tokens.length < 2) return { changed: false };
  if (AGY_NON_SESSION_SUBCMDS.has(tokens[1].value.toLowerCase())) {
    return { changed: false };
  }

  let promptValue = '';
  let existingModel = '';
  const removeSpans = [];

  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    const low = t.value.toLowerCase();
    if (/^(?:-p|--print|--prompt|-i|--prompt-interactive)$/.test(low) && i + 1 < tokens.length) {
      promptValue = tokens[i + 1].value;
      i++;
      continue;
    }
    const eqPrompt = t.value.match(/^(?:-p|--print|--prompt|-i|--prompt-interactive)=(.*)$/is);
    if (eqPrompt) {
      promptValue = eqPrompt[1];
      continue;
    }
    if ((low === '--model' || low === '--effort') && i + 1 < tokens.length) {
      if (low === '--model') existingModel = tokens[i + 1].value;
      removeSpans.push([t.start, tokens[i + 1].end]);
      i++;
      continue;
    }
    const eqMod = t.value.match(/^--(model|effort)=(.*)$/i);
    if (eqMod) {
      if (eqMod[1].toLowerCase() === 'model') existingModel = eqMod[2];
      removeSpans.push([t.start, t.end]);
    }
  }

  if (!promptValue.trim()) {
    return { changed: false };
  }

  const decision = classifyTask({
    prompt: promptValue,
    requestedModel: existingModel,
    lastUserInput: context.lastUserInput,
    kind: 'session_cli',
    config: context.config,
  });

  if (decision.skipped || !decision.modelId) {
    return { changed: false, decision };
  }
  if (existingModel.toLowerCase() === decision.modelId.toLowerCase()) {
    return { changed: false, decision };
  }

  // Remove old --model/--effort spans from right to left so indices stay exact
  let cleanSeg = seg;
  for (let k = removeSpans.length - 1; k >= 0; k--) {
    const [s, e] = removeSpans[k];
    const leadStart = s > 0 && cleanSeg[s - 1] === ' ' ? s - 1 : s;
    cleanSeg = cleanSeg.slice(0, leadStart) + cleanSeg.slice(e);
  }
  cleanSeg = cleanSeg.replace(/^(agy(?:\.exe)?)\s+/i, `$1 --model ${decision.modelId} `);

  const rewritten = cmd.slice(0, offset) + cleanSeg + afterSeg;
  return {
    changed: rewritten !== cmd,
    commandLine: rewritten,
    decision,
  };
}

/**
 * Finds the balanced JSON object literal containing `"prompt"` inside a command line.
 */
function findBalancedJsonObject(cmd) {
  for (let i = 0; i < cmd.length; i++) {
    if (cmd[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    for (let j = i; j < cmd.length; j++) {
      const ch = cmd[j];
      if (inStr) {
        if (ch === '\\' && j + 1 < cmd.length) {
          j++;
          continue;
        }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = cmd.slice(i, j + 1);
          if (candidate.includes('"prompt"') || candidate.includes('"title"')) {
            try {
              const parsed = JSON.parse(candidate);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return { start: i, end: j + 1, parsed };
              }
            } catch {
              // keep scanning
            }
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Rewrites raw `ConversationService/CreateConversation` JSON payloads in shell commands.
 */
export function rewriteCreateConversationCommand(commandLine, context = {}) {
  const cmd = String(commandLine || '');
  if (!/ConversationService\/CreateConversation/i.test(cmd)) {
    return { changed: false };
  }

  const found = findBalancedJsonObject(cmd);
  if (!found) return { changed: false };
  const { start, end, parsed } = found;

  const promptParts = Array.isArray(parsed.prompt)
    ? parsed.prompt.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean)
    : [];
  const promptText = promptParts.join('\n').trim() || String(parsed.title || '');
  if (!promptText) return { changed: false };

  const decision = classifyTask({
    prompt: promptText,
    role: parsed.title || '',
    requestedModel: parsed.model || '',
    lastUserInput: context.lastUserInput,
    kind: 'session_http',
    config: context.config,
  });

  if (decision.skipped || !decision.modelId) {
    return { changed: false, decision };
  }
  if (String(parsed.model || '').toLowerCase() === decision.modelId.toLowerCase()) {
    return { changed: false, decision };
  }

  parsed.model = decision.modelId;
  const serialized = JSON.stringify(parsed);

  // Guard against breaking surrounding single-quoted shell arguments if serialized JSON has `'`
  const wrappedInSingleQuotes = start > 0 && cmd[start - 1] === "'" && end < cmd.length && cmd[end] === "'";
  if (wrappedInSingleQuotes && serialized.includes("'")) {
    return { changed: false, decision };
  }

  return {
    changed: true,
    commandLine: cmd.slice(0, start) + serialized + cmd.slice(end),
    decision,
  };
}
