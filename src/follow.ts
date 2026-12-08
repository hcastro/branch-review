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
type Surface = {id: string; type: string; initial_command?: string | null};
type Cmux = <T>(method: string, params: Record<string, unknown>) => T;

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
  return {directory: directory ?? '.', session, workspace: options['--workspace'] ?? env.CMUX_WORKSPACE_ID, base: options['--base']};
}

function quote(word: string) {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

export function followCommand(key: string, cwd: string, base: string | undefined, cli: string[], toolPath: string) {
  const application = [...cli, 'HEAD', ...(base === undefined ? [] : [base]), '--watch'].map(quote).join(' ');
  return `${ownershipMarker(key)} ${quote(`PATH=${toolPath}`)} /bin/sh -c ${quote(`cd ${quote(cwd)} && exec ${application}`)}`;
}

function ownershipMarker(key: string) {
  return `/usr/bin/env BRANCH_REVIEW_FOLLOW_ID=${key}`;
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

function readLocation(file: string): Location | null {
  try {
    const data: Location = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof data?.workspace_id === 'string' && typeof data?.surface_id === 'string' ? data : null;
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

function getSurface(cmux: Cmux, location: Location) {
  try {
    const {surfaces} = cmux<{surfaces: Surface[]}>('surface.list', {workspace_id: location.workspace_id});
    return surfaces.find((surface) => surface.id === location.surface_id);
  } catch (error) {
    if (error instanceof WorkspaceClosed) return undefined;
    throw error;
  }
}

/** Controls only a terminal whose startup command marks it as this conversation's review. */
export function syncReviewPane({cmux, key, command, stateFile, workspace}: {
  cmux: Cmux; key: string; command: string; stateFile: string; workspace?: string;
}) {
  const previous = readLocation(stateFile);
  const surface = previous && getSurface(cmux, previous);
  if (previous && surface?.type === 'terminal' && surface.initial_command?.startsWith(`${ownershipMarker(key)} `)) {
    if (surface.initial_command === command) return 'already watching';
    cmux('surface.respawn', {...previous, command});
    return 'switched';
  }

  const location = workspace
    ? cmux<Location>('pane.create', {workspace_id: workspace, type: 'terminal', direction: 'right', focus: false, initial_command: command})
    : cmux<Location>('workspace.create', {name: TITLE, focus: false, initial_command: command});
  writeLocation(stateFile, location);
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

    const cwd = getRepoRoot(path.resolve(request.directory));
    const executable = findTool('cmux', env, cwd);
    if (!executable) throw new Error('--follow needs cmux on PATH');
    if (!findTool('delta', env, cwd)) throw new Error('--follow needs git-delta on PATH');
    resolveRefs(cwd, 'HEAD', request.base ?? inferBaseRef(cwd));

    // Only fixed shell syntax and quoted arguments go to cmux. Ref names
    // and paths from a checkout may contain invisible terminal controls.
    const toolPath = searchDirs(env.PATH, cwd).join(path.delimiter);
    const command = followCommand(key, cwd, request.base, cli, toolPath);
    if (escapeHiddenCharacters(command) !== command) throw new Error('the launch command contains hidden characters');
    const action = syncReviewPane({cmux: cmuxClient(executable, env), key, command, stateFile, workspace: request.workspace});
    process.stdout.write(`Branch Review ${action} · ${cwd}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof WorkspaceClosed ? 'cmux workspace closed or workspace ID is invalid' : (error as Error).message;
    process.stderr.write(`branch-review: ${escapeHiddenCharacters(message)}\n`);
    return 1;
  }
}
