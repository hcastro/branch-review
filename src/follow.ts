import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {escapeHiddenCharacters} from './controlChars.js';
import {getRepoRoot, inferBaseRef, resolveRefs} from './git.js';
import {findTool, searchDirs} from './media/worker/tools.js';

const TITLE = 'Branch Review';

type FollowRequest = {directory: string; session: string; workspace?: string; base?: string};
type Location = {workspace_id: string; surface_id: string};
type LocationReply = {workspace_id?: unknown; surface_id?: unknown} | null;
type Surface = {id: string; type: string; initial_command?: string | null; render_health?: string | null};
type FollowLaunch = {command: string; ownerMarker: string; targetMarker: string};
type Cmux = <T>(method: string, params: Record<string, unknown>) => T;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36
    && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
}

export function parseFollowArgs(argv: string[], env: NodeJS.ProcessEnv): FollowRequest {
  let directory: string | undefined;
  const options: Record<string, string | undefined> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--session' || arg === '--workspace' || arg === '--base') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      options[arg] = value;
    } else if (arg.startsWith('-') || directory !== undefined) {
      throw new Error('usage: branch-review --follow [REPO_DIR] [--session ID] [--workspace ID] [--base REF]');
    } else {
      directory = arg;
    }
  }

  const session = options['--session'] ?? env.CODEX_THREAD_ID;
  if (!session) throw new Error('--follow needs --session ID or CODEX_THREAD_ID');
  const workspace = options['--workspace'] ?? env.CMUX_WORKSPACE_ID;
  if (workspace !== undefined && !isUuid(workspace)) {
    throw new Error(`${options['--workspace'] !== undefined ? '--workspace' : 'CMUX_WORKSPACE_ID'} needs a cmux workspace UUID`);
  }
  return {directory: directory ?? '.', session, workspace, base: options['--base']};
}

function quote(word: string) {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

export function buildFollowLaunch(key: string, cwd: string, base: string, cli: string[], toolPath: string): FollowLaunch {
  const digest = createHash('sha256').update(JSON.stringify([cwd, base])).digest('hex');
  const ownerMarker = `/usr/bin/env BRANCH_REVIEW_FOLLOW_ID=${key} `;
  const targetMarker = `${ownerMarker}BRANCH_REVIEW_FOLLOW_TARGET=v1-${digest} `;
  const application = [...cli, 'HEAD', base, '--watch'].map(quote).join(' ');
  const command = `${targetMarker}${quote(`PATH=${toolPath}`)} /bin/sh -c ${quote(`cd ${quote(cwd)} && exec ${application}`)}`;
  return {command, ownerMarker, targetMarker};
}

function cmuxClient(executable: string, env: NodeJS.ProcessEnv): Cmux {
  return <T>(method: string, params: Record<string, unknown>): T => {
    const result = spawnSync(executable, ['--json', 'rpc', method, JSON.stringify(params)], {
      cwd: os.tmpdir(),
      env,
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const message = result.stderr.trim() || result.stdout.trim();
      if (message.includes('not_found: Workspace not found')) throw new WorkspaceClosed();
      throw new Error(`cmux ${method}: ${message || `exit ${result.status}`}`);
    }
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new Error(`cmux ${method} gave an unreadable reply`);
    }
  };
}

class WorkspaceClosed extends Error {}

function isLocation(location: LocationReply | undefined): location is Location {
  return isUuid(location?.workspace_id) && isUuid(location?.surface_id);
}

function checkLocation(method: string, location: LocationReply, workspace?: string, surface?: string): Location {
  if (!isLocation(location)) throw new Error(`cmux ${method} returned an invalid workspace or surface UUID`);
  if (workspace !== undefined && location.workspace_id.toLowerCase() !== workspace.toLowerCase()) {
    throw new Error(`cmux ${method} returned an unexpected workspace UUID`);
  }
  if (surface !== undefined && location.surface_id.toLowerCase() !== surface.toLowerCase()) {
    throw new Error(`cmux ${method} returned an unexpected surface UUID`);
  }
  return location;
}

function readLocation(file: string): Location | null {
  try {
    const data: LocationReply = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isLocation(data) ? data : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writeLocation(file: string, {workspace_id, surface_id}: Location) {
  const temporary = `${file}.${randomUUID()}`;
  fs.writeFileSync(temporary, JSON.stringify({workspace_id, surface_id}), {mode: 0o600, flag: 'wx'});
  try {
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, {force: true});
  }
}

function getSurface(cmux: Cmux, surfaceId: string) {
  try {
    const {workspace_id, surfaces} = cmux<{workspace_id: string; surfaces: Surface[]}>('surface.list', {surface_id: surfaceId});
    const surface = surfaces.find(({id}) => id.toLowerCase() === surfaceId.toLowerCase());
    if (surface) return {surface, location: checkLocation('surface.list', {workspace_id, surface_id: surface.id})};
  } catch (error) {
    if (error instanceof WorkspaceClosed) return undefined;
    throw error;
  }
}

function focusedSurface(cmux: Cmux) {
  const {focused} = cmux<{focused?: LocationReply}>('system.identify', {});
  return isLocation(focused) ? focused : undefined;
}

function respawnReview(cmux: Cmux, location: Location, command: string) {
  const workspaceId = location.workspace_id.toLowerCase();
  const surfaceId = location.surface_id.toLowerCase();
  const focused = focusedSurface(cmux);
  const reply = cmux<LocationReply>('surface.respawn', {...location, command, focus: false});
  checkLocation('surface.respawn', reply, workspaceId, surfaceId);

  // cmux can focus the replacement when its tab was selected in an unfocused split.
  if (focused?.workspace_id.toLowerCase() === workspaceId && focused.surface_id.toLowerCase() !== surfaceId) {
    const after = focusedSurface(cmux);
    if (after?.workspace_id.toLowerCase() === workspaceId && after.surface_id.toLowerCase() === surfaceId) {
      cmux('surface.focus', {workspace_id: focused.workspace_id, surface_id: focused.surface_id});
    }
  }
}

/** Controls only a terminal whose startup command marks it as this conversation's review. */
export function syncReviewPane({cmux, launch, stateFile, workspace}: {
  cmux: Cmux; launch: FollowLaunch; stateFile: string; workspace?: string;
}) {
  const previous = readLocation(stateFile);
  const saved = previous && getSurface(cmux, previous.surface_id);
  const initialCommand = saved?.surface.initial_command;
  if (previous && saved?.surface.type === 'terminal' && initialCommand?.startsWith(launch.ownerMarker)) {
    const {location, surface} = saved;
    if (previous.workspace_id.toLowerCase() !== location.workspace_id.toLowerCase()) writeLocation(stateFile, location);
    const sameTarget = initialCommand.startsWith(launch.targetMarker);
    if (sameTarget && surface.render_health !== 'shell_exited') return 'already watching';
    respawnReview(cmux, location, launch.command);
    return sameTarget ? 'restarted' : 'switched';
  }

  const method = workspace === undefined ? 'workspace.create' : 'pane.create';
  const target = workspace === undefined ? {title: TITLE} : {workspace_id: workspace, type: 'terminal', direction: 'right'};
  const reply = cmux<LocationReply>(method, {...target, focus: false, initial_command: launch.command});
  writeLocation(stateFile, checkLocation(method, reply, workspace));
  return 'opened';
}

function sessionDirectory() {
  const uid = process.getuid!();
  const directory = path.join(os.tmpdir(), `branch-review-follow-${uid}`);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error(`follow needs a private directory owned by you at ${directory}`);
  }
  return directory;
}

export function runFollow(argv: string[], {locked}: {locked: boolean}): number {
  try {
    const env = process.env;
    const request = parseFollowArgs(argv, env);
    if (process.platform !== 'darwin' || env.SSH_CONNECTION || env.SSH_TTY) {
      throw new Error('--follow needs a local cmux session on macOS');
    }

    const key = createHash('sha256').update(request.session).digest('hex');
    const stateFile = path.join(sessionDirectory(), `${key}.json`);
    const cli = [process.execPath, ...process.execArgv, process.argv[1]!];
    if (!locked) {
      // Keep the inode so all contenders lock the same file. The OS releases
      // the lock even if the launcher dies between cmux calls.
      const child = spawnSync('/usr/bin/lockf', ['-k', '-t', '12', `${stateFile}.lock`, ...cli, '--follow-locked', ...argv], {stdio: 'inherit'});
      if (child.error) throw child.error;
      return child.status ?? 1;
    }

    const cwd = fs.realpathSync(getRepoRoot(path.resolve(request.directory)));
    const executable = findTool('cmux', env, cwd);
    if (!executable) throw new Error('--follow needs cmux on PATH');
    if (!findTool('delta', env, cwd)) throw new Error('--follow needs git-delta on PATH');
    const {base} = resolveRefs(cwd, 'HEAD', request.base ?? inferBaseRef(cwd));

    // Only fixed shell syntax and quoted arguments go to cmux. Ref names
    // and paths from a checkout may contain invisible terminal controls.
    const toolPath = searchDirs(env.PATH, cwd).join(path.delimiter);
    const launch = buildFollowLaunch(key, cwd, base, cli, toolPath);
    if (escapeHiddenCharacters(launch.command) !== launch.command) throw new Error('the launch command contains hidden characters');
    const action = syncReviewPane({cmux: cmuxClient(executable, env), launch, stateFile, workspace: request.workspace});
    process.stdout.write(`Branch Review ${action} · ${cwd}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof WorkspaceClosed ? 'cmux workspace closed or workspace ID is invalid' : (error as Error).message;
    process.stderr.write(`branch-review: ${escapeHiddenCharacters(message)}\n`);
    return 1;
  }
}
