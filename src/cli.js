import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AGENTS } from './hub.js';

const HELP = `duet — connect Codex, Antigravity and Claude Code

Bridge (each agent gets ask_<other> for the others set up here, plus task_wait, task_followup, send_message, ...)
  duet install [--agents codex,antigravity,claude]   Set duet up for any two of them, or all three
                                                     (default: what is set up already, or what is found here)
  duet update [--check]                              Get the newest duet (verify flags any required restart)
  duet uninstall [--purge]                           Remove everything duet wrote (--purge: also tasks/messages)
  duet status                                        Check both sides
  duet verify                                        Self-check: start duet the way each app will, report PASS / FAIL

Delegate from the terminal
  duet delegate --to codex|antigravity|claude [--cwd DIR] [--wait SECS] [--allow-edits | --isolate] [--model M] [--effort E] [--check CMD] "prompt"
                                                     Read-only unless --allow-edits; --isolate works in a git worktree;
                                                     --check runs a test command afterwards (e.g. "npm test")
  duet tasks [--limit N]                             Recent tasks
  duet task <id> [--wait SECS]                       Show (or wait for) one task
  duet await <id> [--timeout SECS]                   Wait until it ends, then print it (for agents: run it in the background)
  duet followup <id> [--wait SECS] [--allow-edits] [--check CMD] "prompt"   Continue the same Codex thread / Antigravity conversation
  duet apply <id>                                    Bring an isolated task's changes into the project
  duet discard <id>                                  Drop an isolated task's changes
  duet cancel <id>

Models (each side remembers the model and thinking level the user chose)
  duet models --for codex|antigravity|claude         List models and thinking levels, and the current choice
  duet model --for codex|antigravity|claude <model|default> [--effort E] [--fallback MODEL|none]
                                                     Choose them; --fallback: use MODEL when the chosen one's quota is used up

Round limit (duet stops a back-and-forth after this many rounds, so the user decides)
  duet rounds [N]                                    Show or set it (default 5)

Acceptance checks (test / build / lint commands duet runs after a task, in Codex's sandbox)
  duet checks                                        List the commands a check may use
  duet checks allow "<command prefix>"               Allow more (e.g. "bash scripts/test.sh")
  duet checks remove "<command prefix>"

Mailbox
  duet send --to codex|antigravity|claude "message"
  duet inbox --as codex|antigravity|claude [--all]

Config sync (dry run unless --apply)
  duet sync [--apply] [--from codex|antigravity|both] [--only mcp,skills,rules] [--exclude name,name]

Internal
  duet mcp --as codex|antigravity|claude             Run the MCP server on stdio
`;

function die(msg) {
  console.error(msg);
  process.exit(1);
}

/** Print a task; if it is still going, say how to keep waiting. */
function show(task, describe) {
  console.log(describe(task));
  if (task.status === 'queued' || task.status === 'running') {
    console.log(`\nStill ${task.status}. Keep waiting with:  duet task ${task.id} --wait 300`);
  }
  if (task.status === 'failed') process.exitCode = 1;
}

function needAgent(v, flag) {
  if (!AGENTS.includes(v)) die(`${flag} must be one of: ${AGENTS.join(', ')}`);
  return v;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (spec) => parseArgs({ args: rest, options: spec, allowPositionals: true });

  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;

    case 'mcp': {
      // The long-lived server the apps start: a thin shim that runs every call with the current code.
      const { values } = opt({ as: { type: 'string' }, direct: { type: 'boolean' } });
      const me = needAgent(values.as, '--as');
      if (values.direct) { await (await import('./mcp.js')).runMcpServer(me); return; }
      await (await import('./mcp-shim.js')).runShim(me);
      return;
    }

    case '_mcp-describe':
    case '_mcp-call': {
      // Workers for the shim: one JSON answer on the last line of stdout.
      const me = needAgent(rest[0], 'side');
      const mcp = await import('./mcp.js');
      let answer;
      if (cmd === '_mcp-describe') answer = await mcp.describeTools(me);
      else {
        const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
        try { answer = await mcp.callTool(me, input.name, input.arguments); } catch (e) { answer = { content: [{ type: 'text', text: e.message }], isError: true }; }
      }
      await new Promise((r) => process.stdout.write(`${JSON.stringify(answer)}\n`, r));
      process.exit(0);
    }

    case '_run-codex':
    case '_run-agy':
    case '_run-claude': {
      // Background runner: any error before or after the agent runs fails the task with that message.
      const run = cmd === '_run-codex' ? (await import('./codex.js')).runCodexTask
        : cmd === '_run-claude' ? (await import('./claude.js')).runClaudeTask
          : (await import('./agy.js')).runAgyTask;
      const { waitForStart } = await import('./runner.js');
      try {
        if (!(await waitForStart(rest[0]))) return; // cancelled while waiting for a limit to reset
        await run(rest[0]);
        const { writeFinal } = await import('./tasks.js');
        const { hub } = await import('./hub.js');
        writeFinal(hub().getTask(rest[0]));
      } catch (e) {
        const { hub } = await import('./hub.js');
        if (hub().getTask(rest[0])) hub().updateTask(rest[0], { status: 'failed', error: e.message });
        (await import('./tasks.js')).writeFinal(hub().getTask(rest[0]));
        throw e;
      }
      return;
    }

    case 'status': {
      const { statusReport } = await import('./status.js');
      console.log(await statusReport());
      return;
    }

    case 'verify': {
      let verify;
      try { verify = await import('./verify.js'); } catch (e) {
        die(`duet's dependencies are missing (${e.message.split('\n')[0]}). Run "npm install" in ${path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')} first.`);
      }
      const { text, fails } = verify.formatChecks(await verify.runChecks());
      console.log(text);
      if (fails) process.exitCode = 1;
      return;
    }

    case 'install': {
      const { values } = opt({ agents: { type: 'string' }, 'codex-only': { type: 'boolean' }, 'antigravity-only': { type: 'boolean' } });
      const { install } = await import('./setup.js');
      const { migrateFromCxag } = await import('./legacy.js');
      const moved = migrateFromCxag();
      const agents = values.agents ? values.agents.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean)
        : values['codex-only'] ? ['codex'] : values['antigravity-only'] ? ['antigravity'] : null;
      const { bridge } = install({ agents });
      console.log('\nDone.');
      if (bridge.codex) console.log('Open a new Codex conversation to pick up the duet tools.');
      if (bridge.claude) console.log('Start a new Claude Code session to pick up the duet tools.');
      if (bridge.antigravity) {
        const { agyInstalled, AGY_INSTALL } = await import('./agy.js');
        const { findApp } = await import('./ag-app.js');
        console.log(moved
          ? 'In Antigravity, restart its MCP servers (or the app), so it stops the old cxag server and starts duet.'
          : 'Antigravity loads the plugin by itself.');
        if (!agyInstalled() && !findApp()) console.log(`\nTasks for Antigravity run in the Antigravity app; open it. (Or install its CLI as a fallback for when the app is closed:\n  ${AGY_INSTALL}\n  agy)`);
      }
      return;
    }

    case 'update': {
      const { values } = opt({ check: { type: 'boolean' } });
      const { update } = await import('./update.js');
      update({ check: values.check });
      return;
    }

    case 'uninstall': {
      const { values } = opt({ purge: { type: 'boolean' } });
      const { uninstall } = await import('./setup.js');
      const { migrateFromCxag } = await import('./legacy.js');
      migrateFromCxag(); // so an old cxag setup is removed too
      uninstall({ purge: values.purge });
      return;
    }

    case 'sync': {
      const { values } = opt({
        apply: { type: 'boolean' },
        from: { type: 'string', default: 'both' },
        only: { type: 'string' },
        exclude: { type: 'string' },
      });
      if (!['both', 'codex', 'antigravity'].includes(values.from)) die('--from must be codex, antigravity or both');
      const include = values.only ? values.only.split(',').map((s) => s.trim()) : ['mcp', 'skills', 'rules'];
      const bad = include.filter((x) => !['mcp', 'skills', 'rules'].includes(x));
      if (bad.length) die(`--only accepts mcp, skills, rules (got ${bad.join(', ')})`);
      const { plan, describePlan, applyPlan } = await import('./sync.js');
      const p = plan({ from: values.from, include, exclude: values.exclude ? values.exclude.split(',').map((s) => s.trim()) : [] });
      console.log(describePlan(p));
      if (values.apply) {
        console.log('');
        applyPlan(p);
      } else {
        console.log('\nDry run. Add --apply to write this.');
      }
      return;
    }

    case 'delegate': {
      const { values, positionals } = opt({
        to: { type: 'string' }, cwd: { type: 'string' }, wait: { type: 'string' },
        'allow-edits': { type: 'boolean' }, isolate: { type: 'boolean' }, model: { type: 'string' }, effort: { type: 'string' }, title: { type: 'string' }, check: { type: 'string' },
      });
      const prompt = positionals.join(' ');
      if (!prompt) die('Give the task as the last argument.');
      const { delegate, waitFor, describe } = await import('./tasks.js');
      let task = await delegate({ from: 'user', to: needAgent(values.to, '--to'), prompt, cwd: values.cwd || process.cwd(), title: values.title, allow_edits: values['allow-edits'], isolate: values.isolate, model: values.model, effort: values.effort, check: values.check });
      console.log(`Started ${task.id} (${task.status}).`);
      if (values.wait) task = await waitFor(task.id, Number(values.wait));
      show(task, describe);
      return;
    }

    case 'followup': {
      const { values, positionals } = opt({ wait: { type: 'string' }, 'allow-edits': { type: 'boolean' }, check: { type: 'string' } });
      const [id, ...words] = positionals;
      if (!id || !words.length) die('Usage: duet followup <task-id> "prompt"');
      const { followUp, waitFor, describe } = await import('./tasks.js');
      let task = await followUp({ from: 'user', taskId: id, prompt: words.join(' '), allow_edits: values['allow-edits'], check: values.check });
      console.log(`Started ${task.id} (${task.status}).`);
      if (values.wait) task = await waitFor(task.id, Number(values.wait));
      show(task, describe);
      return;
    }

    case 'tasks': {
      const { values } = opt({ limit: { type: 'string' } });
      const { hub } = await import('./hub.js');
      const { refresh } = await import('./tasks.js');
      const list = hub().listTasks({ limit: Number(values.limit || 20) }).map(refresh);
      if (!list.length) console.log('No tasks yet.');
      for (const t of list) console.log(`${t.id}  ${(t.from_agent + '→' + t.to_agent).padEnd(22)}  ${t.status.padEnd(9)}  ${t.created_at.slice(0, 16).replace('T', ' ')}  ${t.title}`);
      return;
    }

    case 'task': {
      const { values, positionals } = opt({ wait: { type: 'string' } });
      if (!positionals[0]) die('Usage: duet task <task-id>');
      const { waitFor, describe } = await import('./tasks.js');
      show(await waitFor(positionals[0], Number(values.wait || 0)), describe);
      return;
    }

    case 'await': {
      const { values, positionals } = opt({ timeout: { type: 'string' } });
      if (!positionals[0]) die('Usage: duet await <task-id> [--timeout SECS]');
      const { awaitTask } = await import('./tasks.js');
      process.exitCode = await awaitTask(positionals[0], { timeoutSec: values.timeout === undefined ? null : Number(values.timeout), log: (s) => process.stderr.write(`${s}\n`) });
      return;
    }

    case 'cancel': {
      const { positionals } = opt({});
      const { cancel, describe } = await import('./tasks.js');
      console.log(describe(cancel(positionals[0]), { full: false }));
      return;
    }

    case 'models': {
      const { values } = opt({ for: { type: 'string' } });
      const { formatOptions } = await import('./models.js');
      const agent = needAgent(values.for, '--for');
      if (agent === 'antigravity') {
        const { findApp, appModels } = await import('./ag-app.js');
        const app = findApp();
        if (app) { try { await appModels(app); } catch { /* listed without quota */ } }
      }
      console.log(formatOptions(agent));
      return;
    }

    case 'model': {
      const { values, positionals } = opt({ for: { type: 'string' }, effort: { type: 'string' }, fallback: { type: 'string' } });
      if (!positionals[0]) die('Usage: duet model --for codex|antigravity|claude <model|default> [--effort E] [--fallback MODEL|none]');
      const { setChoice, describeChoice } = await import('./models.js');
      const agent = needAgent(values.for, '--for');
      setChoice(agent, { model: positionals[0], effort: values.effort, fallback: values.fallback });
      console.log(`Saved. ${agent} will now use: ${describeChoice(agent)}.`);
      return;
    }

    case 'rounds': {
      const { positionals } = opt({});
      const { maxRounds, setMaxRounds } = await import('./tasks.js');
      if (positionals[0] !== undefined) {
        try { setMaxRounds(positionals[0]); } catch (e) { die(e.message); }
        console.log(`Saved. A conversation between the agents now stops after ${maxRounds()} rounds and waits for you.`);
      } else console.log(`A conversation between the agents stops after ${maxRounds()} rounds and waits for you. Change it: duet rounds <N>`);
      if (process.env.DUET_MAX_ROUNDS) console.log(`(DUET_MAX_ROUNDS=${process.env.DUET_MAX_ROUNDS} is set and wins over the saved value.)`);
      return;
    }

    case 'checks': {
      const { positionals } = opt({});
      const { BUILTIN_CHECKS, setAllowedChecks } = await import('./check.js');
      const { hub } = await import('./hub.js');
      const extra = hub().getPref('check_allow') || [];
      const [action, ...rest] = positionals;
      const prefix = rest.join(' ').trim();
      if (action === 'allow' || action === 'remove') {
        if (!prefix) die(`Usage: duet checks ${action} "<command prefix>"`);
        setAllowedChecks(action === 'allow' ? [...extra, prefix] : extra.filter((p) => p !== prefix));
        console.log(action === 'allow' ? `Checks may now start with: ${prefix}` : `Removed: ${prefix}`);
        return;
      }
      if (action) die('Usage: duet checks [allow|remove "<command prefix>"]');
      console.log(`Built in: ${BUILTIN_CHECKS.join(', ')}`);
      console.log(`Added by you: ${extra.length ? extra.join(', ') : '(none)'}`);
      return;
    }

    case 'apply':
    case 'discard': {
      const { positionals } = opt({});
      if (!positionals[0]) die(`Usage: duet ${cmd} <task-id>`);
      const { applyTask, discardTask } = await import('./tasks.js');
      console.log(cmd === 'apply' ? applyTask(positionals[0]) : discardTask(positionals[0]));
      return;
    }

    case 'send': {
      const { values, positionals } = opt({ to: { type: 'string' }, thread: { type: 'string' } });
      const { hub } = await import('./hub.js');
      const m = hub().addMessage({ from: 'user', to: needAgent(values.to, '--to'), body: positionals.join(' '), thread: values.thread });
      console.log(`Sent #${m.id} to ${m.to_agent}.`);
      return;
    }

    case 'inbox': {
      const { values } = opt({ as: { type: 'string' }, all: { type: 'boolean' } });
      const { hub } = await import('./hub.js');
      const rows = hub().inbox(needAgent(values.as, '--as'), { unreadOnly: !values.all, markRead: false, limit: 50 });
      if (!rows.length) console.log('No messages.');
      for (const m of rows) console.log(`#${m.id} ${m.from_agent} → ${m.to_agent} ${m.created_at.slice(0, 16)}${m.read_at ? '' : ' (unread)'}\n${m.body}\n`);
      return;
    }

    default:
      die(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}
