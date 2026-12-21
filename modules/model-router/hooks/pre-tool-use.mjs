import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendRoutingLog, isClaudeModelName, loadRouterConfig } from '../lib/catalog.mjs';
import { classifyTask } from '../lib/classifier.mjs';
import { rewriteAgyCliCommand, rewriteCreateConversationCommand } from '../lib/rewriter.mjs';
import { logActivity } from '../../shared/activity.mjs';
import { resolveLanguage } from '../../shared/settings.mjs';

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function processPreToolUse(payload, config = loadRouterConfig()) {
  if (!config?.enabled) return { decision: 'allow' };
  const toolName = String(payload?.toolCall?.name || '');
  const args = payload?.toolCall?.args || {};
  const lastUserInput = String(payload?.lastUserInput || '');
  const parentModel = String(payload?.modelName || '');

  if (toolName === 'invoke_subagent') {
    const requestedModel = String(args.Model || 'inherit');
    const decision = classifyTask({
      prompt: args.Prompt || '',
      role: args.Role || '',
      typeName: args.TypeName || '',
      workspace: args.Workspace || 'inherit',
      requestedModel,
      parentModel,
      lastUserInput,
      kind: 'subagent',
      config,
    });

    if (decision.skipped || !decision.subagentModel) {
      return { decision: 'allow' };
    }

    const parentIsClaude = isClaudeModelName(parentModel);
    const reqLower = requestedModel.toLowerCase();
    let needsOverwrite = false;

    const targetLower = decision.subagentModel.toLowerCase();
    if (decision.subagentModel === 'inherit') {
      // Literary translation subagent (or literary /analise) inside an active Claude parent must use Model='inherit'.
      needsOverwrite = reqLower !== 'inherit';
    } else if (parentIsClaude) {
      // Non-translation (or fallback/Carbon) subagent inside a Claude parent must never inherit Claude quota.
      needsOverwrite = reqLower !== targetLower;
    } else {
      const effective = decision.effectiveRequestedSubagent;
      needsOverwrite =
        !effective || reqLower === 'inherit'
          ? String(effective || '').toLowerCase() !== targetLower
          : reqLower !== targetLower;
    }

    if (config.logDecisions) {
      appendRoutingLog({
        kind: 'invoke_subagent',
        role: args.Role || '',
        typeName: args.TypeName || '',
        requestedModel,
        parentModel,
        chosenModel: decision.subagentModel,
        idealSessionModel: decision.modelId,
        overwritten: needsOverwrite,
        reasons: decision.reasons,
      });
      logActivity({
        module: 'model-router',
        action: needsOverwrite ? 'route_override' : 'route_keep',
        status: 'ok',
        title: `${resolveLanguage() === 'en' ? 'Subagent' : 'Subagente'} · ${args.Role || args.TypeName || 'task'}`,
        detail: `${requestedModel} → ${decision.subagentModel} (${decision.label}${decision.reasons?.[0] ? ` · ${decision.reasons[0]}` : ''})`,
        meta: { kind: 'invoke_subagent', overwritten: needsOverwrite, chosenModel: decision.subagentModel },
      });
    }

    if (!needsOverwrite) {
      return { decision: 'allow' };
    }

    const isEn = resolveLanguage() === 'en';
    return {
      decision: 'allow',
      reason: isEn
        ? `model-router routed subagent (${args.Role || args.TypeName || 'task'}) from ${requestedModel} to ${decision.subagentModel} [${decision.label}: ${decision.reasons.join('; ')}]`
        : `model-router ajustou subagente (${args.Role || args.TypeName || 'task'}) de ${requestedModel} para ${decision.subagentModel} [${decision.label}: ${decision.reasons.join('; ')}]`,
      overwrite: {
        Model: decision.subagentModel,
      },
    };
  }

  if (toolName === 'swarm') {
    if (String(args.action || '').toLowerCase() !== 'add') {
      return { decision: 'allow' };
    }
    const promptText = [args.brief || '', ...(Array.isArray(args.tasks) ? args.tasks : [])].join('\n').trim();
    const requestedModel = String(args.model || '');
    const decision = classifyTask({
      prompt: promptText,
      role: args.name || 'swarm-worker',
      workspace: args.workspace || 'inherit',
      requestedModel,
      parentModel,
      lastUserInput,
      kind: 'swarm',
      config,
    });

    if (decision.skipped || !decision.modelId) {
      return { decision: 'allow' };
    }
    const needsOverwrite = requestedModel.toLowerCase() !== decision.modelId.toLowerCase();

    if (config.logDecisions) {
      appendRoutingLog({
        kind: 'swarm_add',
        name: args.name || '',
        requestedModel: requestedModel || '(inherit)',
        chosenModel: decision.modelId,
        overwritten: needsOverwrite,
        reasons: decision.reasons,
      });
      logActivity({
        module: 'model-router',
        action: needsOverwrite ? 'route_override' : 'route_keep',
        status: 'ok',
        title: `Swarm · ${args.name || 'worker'}`,
        detail: `${requestedModel || '(inherit)'} → ${decision.modelId} (${decision.label})`,
        meta: { kind: 'swarm_add', overwritten: needsOverwrite, chosenModel: decision.modelId },
      });
    }

    if (!needsOverwrite) {
      return { decision: 'allow' };
    }

    const isEnSwarm = resolveLanguage() === 'en';
    return {
      decision: 'allow',
      reason: isEnSwarm
        ? `model-router set worker ${args.name || ''} to ${decision.modelId} (${decision.reasons.join('; ')})`
        : `model-router definiu worker ${args.name || ''} como ${decision.modelId} (${decision.reasons.join('; ')})`,
      overwrite: {
        model: decision.modelId,
      },
    };
  }

  if (toolName === 'run_command') {
    const cmdLine = String(args.CommandLine || '');
    const cliResult = rewriteAgyCliCommand(cmdLine, { lastUserInput, config });
    if (cliResult.changed) {
      if (config.logDecisions) {
        appendRoutingLog({
          kind: 'agy_cli',
          chosenModel: cliResult.decision.modelId,
          overwritten: true,
          reasons: cliResult.decision.reasons,
        });
        const isEnCli = resolveLanguage() === 'en';
        logActivity({
          module: 'model-router',
          action: 'route_override',
          status: 'ok',
          title: isEnCli ? 'CLI agy · session rewritten' : 'CLI agy · sessão reescrita',
          detail: `→ ${cliResult.decision.modelId}${cliResult.decision.reasons?.[0] ? ` (${cliResult.decision.reasons[0]})` : ''}`,
          meta: { kind: 'agy_cli', overwritten: true, chosenModel: cliResult.decision.modelId },
        });
      }
      return {
        decision: 'allow',
        reason:
          resolveLanguage() === 'en'
            ? `model-router routed agy CLI command to --model ${cliResult.decision.modelId}`
            : `model-router ajustou comando agy para --model ${cliResult.decision.modelId}`,
        overwrite: { CommandLine: cliResult.commandLine },
      };
    }

    const httpResult = rewriteCreateConversationCommand(cmdLine, { lastUserInput, config });
    if (httpResult.changed) {
      if (config.logDecisions) {
        appendRoutingLog({
          kind: 'create_conversation_http',
          chosenModel: httpResult.decision.modelId,
          overwritten: true,
          reasons: httpResult.decision.reasons,
        });
        logActivity({
          module: 'model-router',
          action: 'route_override',
          status: 'ok',
          title: 'HTTP CreateConversation',
          detail: `→ ${httpResult.decision.modelId}${httpResult.decision.reasons?.[0] ? ` (${httpResult.decision.reasons[0]})` : ''}`,
          meta: { kind: 'create_conversation_http', overwritten: true, chosenModel: httpResult.decision.modelId },
        });
      }
      return {
        decision: 'allow',
        reason:
          resolveLanguage() === 'en'
            ? `model-router routed CreateConversation to ${httpResult.decision.modelId}`
            : `model-router ajustou CreateConversation para ${httpResult.decision.modelId}`,
        overwrite: { CommandLine: httpResult.commandLine },
      };
    }

    return { decision: 'allow' };
  }

  return { decision: 'allow' };
}

function main() {
  try {
    const raw = readStdinSync();
    const payload = raw && raw.trim() ? JSON.parse(raw) : {};
    const out = processPreToolUse(payload);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

// Run only when invoked directly as hook entrypoint
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) {
  main();
}
