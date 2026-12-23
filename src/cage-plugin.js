// Claude Cage (0.2.8+) host plugin manifest generator, preview, safe install/remove,
// and read-only inspection. Never touches native Claude Code or non-duet plugins.
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, nodeBin, CLI_PATH, replacePath } from './paths.js';
import { loadState, saveState } from './state.js';

export const CAGE_PLUGIN_ID = 'duet-host-bridge';
export const CAGE_PLUGIN_MARKER = '.duet-managed';
export const CAGE_PLUGIN_VERSION = '0.9.0';
const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

/**
 * The first word in what a tool shows the model that makes Cage 0.2.8 refuse the whole plugin, or
 * null. Tools may describe only what they do: not name Cage, nor the kind of system it runs.
 */
export function reservedWord(tool) {
  const shown = [tool.name, tool.title, tool.description, tool.annotations?.title, JSON.stringify(tool.inputSchema), JSON.stringify(tool.outputSchema)].join(' ');
  return shown.match(/(?<![a-z0-9])(?:cage|guest|vm)(?![a-z0-9])|virtual machine|虚拟机|客机/i)?.[0].toLowerCase() || null;
}

export function cagePluginDirFor(profile = null) {
  if (profile) {
    return path.join(path.dirname(path.resolve(profile)), 'plugins', CAGE_PLUGIN_ID);
  }
  return paths.cagePluginDir;
}

/** Build the Cage 0.2.8 host plugin manifest (`plugin.json`). */
export function buildCagePluginManifest({ profile = null, version = CAGE_PLUGIN_VERSION } = {}) {
  const command = [
    nodeBin(),
    ...NODE_ARGS,
    CLI_PATH,
    'cage-mcp',
    '--project-dir',
    '${PROJECT_DIR}',
  ];
  if (profile) command.push('--profile', path.resolve(profile));
  return {
    name: CAGE_PLUGIN_ID,
    displayName: 'Duet Host Bridge',
    version,
    description: 'Project-scoped host MCP bridge connecting Claude Code in Cage to Codex and Antigravity via Duet (read-only by default).',
    engines: {
      cage: '>=0.2.8',
    },
    kind: 'host',
    permissions: ['files', 'commands'],
    categories: ['developer'],
    contributes: {
      mcpServers: [
        {
          id: 'duet',
          command,
        },
      ],
    },
  };
}

/** Read-only inspection of the installed Cage host plugin. */
export function inspectCagePlugin({ profile = null } = {}) {
  const dir = cagePluginDirFor(profile);
  const manifestPath = path.join(dir, 'plugin.json');
  const markerPath = path.join(dir, CAGE_PLUGIN_MARKER);
  const exists = fs.existsSync(manifestPath);
  const managed = fs.existsSync(markerPath);
  if (!exists) {
    return {
      installed: false,
      managed,
      dir,
      manifestPath,
      valid: false,
      pointsToCurrentCli: false,
      usesProjectDir: false,
      manifest: null,
      error: 'Cage host plugin is not installed.',
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return {
      installed: true,
      managed,
      dir,
      manifestPath,
      valid: false,
      pointsToCurrentCli: false,
      usesProjectDir: false,
      manifest: null,
      error: `Invalid JSON in ${manifestPath}: ${e.message}`,
    };
  }
  const server = Array.isArray(manifest?.contributes?.mcpServers)
    ? manifest.contributes.mcpServers.find((s) => s?.id === 'duet')
    : null;
  const cmd = Array.isArray(server?.command) ? server.command : [];
  const isHost = manifest?.kind === 'host';
  const usesCageMcp = cmd.includes('cage-mcp');
  const usesProjectDir = cmd.includes('${PROJECT_DIR}');
  const pointsToCurrentCli = cmd.includes(CLI_PATH);
  const valid = Boolean(isHost && server && usesCageMcp && usesProjectDir);
  let error = null;
  if (!isHost) error = 'Plugin manifest must declare kind: "host".';
  else if (!server) error = 'Plugin manifest is missing contributes.mcpServers entry id "duet".';
  else if (!usesCageMcp) error = 'Plugin command does not invoke restricted `cage-mcp` entrypoint.';
  else if (!usesProjectDir) error = 'Plugin command does not pass ${PROJECT_DIR} for project scoping.';
  else if (!pointsToCurrentCli) error = `Plugin points to another duet path (expected ${CLI_PATH}).`;

  return {
    installed: true,
    managed,
    dir,
    manifestPath,
    valid,
    pointsToCurrentCli,
    usesProjectDir,
    manifest,
    error,
  };
}

/** Dry-run preview of what installing the Cage host plugin will write (writes nothing). */
export function previewCagePlugin({ profile = null } = {}) {
  const dir = cagePluginDirFor(profile);
  const manifestPath = path.join(dir, 'plugin.json');
  const manifest = buildCagePluginManifest({ profile });
  const lines = [
    'Cage host plugin preview (no files written)',
    '',
    `Target directory: ${dir}`,
    `Manifest file:    ${manifestPath}`,
    'Execution kind:   host (runs on the host machine, scoped to ${PROJECT_DIR})',
    'Exposed tools:    ask_codex, ask_antigravity, task_wait, task_followup, task_cancel, task_list (project-scoped), project_status',
    'Blocked tools:    ask_claude, set_*_model, task_apply, task_discard, send_message, read_inbox, allow_edits=true, isolate=true, check, user_approval',
    '',
    'plugin.json:',
    JSON.stringify(manifest, null, 2),
    '',
    'Install with: node bin/duet.js cage-plugin install --yes',
  ];
  return { dir, manifestPath, manifest, text: lines.join('\n') };
}

/** Atomically write the managed Cage host plugin directory. */
export function installCagePlugin({ profile = null, log = console.log } = {}) {
  const dir = cagePluginDirFor(profile);
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, CAGE_PLUGIN_MARKER))) {
    throw new Error(`${dir} already exists and was not created by duet; move it away first.`);
  }
  const manifest = buildCagePluginManifest({ profile });
  const tmp = dir + '.duet-tmp';
  fs.rmSync(tmp, { recursive: true, force: true });
  ensureDir(tmp);
  fs.writeFileSync(
    path.join(tmp, CAGE_PLUGIN_MARKER),
    'This Cage host plugin is generated by duet. Edits are overwritten; run `duet cage-plugin remove` to remove it.\n',
  );
  fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  ensureDir(path.dirname(dir));
  replacePath(tmp, dir);

  const state = loadState();
  if (!state._corrupt) {
    state.claudeCode.cage.pluginInstalled = true;
    saveState(state);
  }
  log(`Cage host plugin: wrote ${dir} (kind=host, scoped to \${PROJECT_DIR})`);
  return { dir, manifestPath: path.join(dir, 'plugin.json'), manifest };
}

/** Safely remove the managed Cage host plugin directory (leaves foreign plugins untouched). */
export function removeCagePlugin({ profile = null, log = console.log } = {}) {
  const dir = cagePluginDirFor(profile);
  let removed = false;
  if (fs.existsSync(dir)) {
    if (!fs.existsSync(path.join(dir, CAGE_PLUGIN_MARKER))) {
      throw new Error(`${dir} was not created by duet; refusing to remove it.`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    removed = true;
    log(`Cage host plugin: removed ${dir}`);
  }
  const state = loadState();
  if (!state._corrupt) {
    state.claudeCode.cage.pluginInstalled = false;
    saveState(state);
  }
  return { dir, removed };
}
