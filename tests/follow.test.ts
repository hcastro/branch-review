import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {buildFollowLaunch, parseFollowArgs, runFollow, syncReviewPane} from '../src/follow.js';
import {cleanupTempDirs, git, initRepo, makeTempDir, withEnv, writeExecutable} from './core-helpers.js';

afterEach(cleanupTempDirs);

const workspace = 'AAAAAAAA-1111-1111-1111-111111111111';
const otherWorkspace = 'BBBBBBBB-2222-2222-2222-222222222222';
const review = 'CCCCCCCC-3333-3333-3333-333333333331';
const sibling = 'CCCCCCCC-3333-3333-3333-333333333399';
type Location = {workspace_id: string; surface_id: string};
type Surface = {id: string; workspace_id: string; type: string; initial_command: string; render_health?: string};

function fakeCmux() {
  const calls: Array<{method: string; args: Record<string, unknown>}> = [];
  const surfaces = new Map<string, Surface>();
  const state: {focused?: Location; focusAfterRespawn?: Location; createReply?: unknown} = {};
  function cmux<T>(method: string, args: Record<string, unknown>): T {
    calls.push({method, args});
    if (method === 'surface.list') {
      const target = surfaces.get(String(args.surface_id));
      const workspaceId = args.workspace_id ?? target?.workspace_id ?? workspace;
      return {
        workspace_id: workspaceId,
        surfaces: [...surfaces.values()]
          .filter((surface) => surface.workspace_id === workspaceId)
          .map(({id, type, initial_command, render_health}) => ({id, type, initial_command, render_health})),
      } as T;
    }
    if (method === 'system.identify') return {focused: state.focused ?? null} as T;
    if (method === 'surface.focus') {
      state.focused = args as Location;
      return args as T;
    }
    if (method === 'surface.respawn') {
      const surface = surfaces.get(String(args.surface_id))!;
      expect(args.workspace_id).toBe(surface.workspace_id);
      expect(args.focus).toBe(false);
      surface.initial_command = String(args.command);
      surface.render_health = 'ready';
      if (state.focusAfterRespawn) state.focused = state.focusAfterRespawn;
      return {workspace_id: surface.workspace_id, surface_id: surface.id} as T;
    }
    if (method !== 'workspace.create' && method !== 'pane.create') throw new Error(`Unexpected method ${method}`);
    expect(args.focus).toBe(false);
    const id = `CCCCCCCC-3333-3333-3333-33333333333${surfaces.size + 1}`;
    const workspaceId = String(args.workspace_id ?? workspace).toUpperCase();
    surfaces.set(id, {id, workspace_id: workspaceId, type: 'terminal', initial_command: String(args.initial_command)});
    return (state.createReply ?? {workspace_id: workspaceId, surface_id: id}) as T;
  }
  return {cmux, calls, surfaces, state};
}

function conversation(workspaceId = workspace) {
  const fake = fakeCmux();
  const stateFile = path.join(makeTempDir('follow-'), 'state.json');
  const key = 'conversation';
  function sync(cwd = '/repo', base = 'main', cli = ['/usr/local/bin/node', '/opt/branch-review/cli.js'], toolPath = '/usr/bin') {
    const launch = buildFollowLaunch(key, cwd, base, cli, toolPath);
    return syncReviewPane({cmux: fake.cmux, launch, stateFile, workspace: workspaceId});
  }
  return {...fake, stateFile, sync};
}

it('reuses a live target across launch environments and switches worktrees and bases in place', () => {
  const {sync, calls, surfaces} = conversation(workspace.toLowerCase());

  expect(sync()).toBe('opened');
  expect(sync('/repo', 'main', ['/different/node', '/different/cli.js'], '/another/bin')).toBe('already watching');
  expect(sync('/repo.worktrees/feature')).toBe('switched');
  expect(sync('/repo.worktrees/feature', 'development')).toBe('switched');
  expect(sync('/repo.worktrees/feature', 'development')).toBe('already watching');
  expect([...surfaces.keys()]).toEqual([review]);
  expect(calls.filter(({method}) => method === 'surface.respawn')).toHaveLength(2);
});

it('respawns a stopped review whose startup command still matches', () => {
  const {sync, calls, surfaces} = conversation();
  expect(sync()).toBe('opened');
  surfaces.get(review)!.render_health = 'shell_exited';
  expect(sync()).toBe('restarted');
  expect(calls.filter(({method}) => method === 'surface.respawn')).toHaveLength(1);
  expect(sync()).toBe('already watching');
});

it('upgrades a live review with the old command marker in place', () => {
  const {sync, surfaces} = conversation();
  expect(sync()).toBe('opened');
  const surface = surfaces.get(review)!;
  surface.initial_command = "/usr/bin/env BRANCH_REVIEW_FOLLOW_ID=conversation 'PATH=/usr/bin' /bin/sh -c 'cd /repo && exec /bin/true HEAD --watch'";
  expect(sync()).toBe('switched');
  expect(sync()).toBe('already watching');
  expect([...surfaces.keys()]).toEqual([review]);
});

it('finds an owned review moved to a new workspace and records the new location', () => {
  const {sync, stateFile, calls, surfaces} = conversation();
  expect(sync()).toBe('opened');
  surfaces.get(review)!.workspace_id = otherWorkspace;
  expect(sync()).toBe('already watching');
  expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({workspace_id: otherWorkspace, surface_id: review});
  expect(calls.at(-1)).toEqual({method: 'surface.list', args: {surface_id: review}});
  expect(sync('/new-repo')).toBe('switched');
  expect([...surfaces.keys()]).toEqual([review]);
});

it('restores focus if respawning takes focus from a sibling surface', () => {
  const {sync, state, calls} = conversation();
  expect(sync()).toBe('opened');
  state.focused = {workspace_id: workspace, surface_id: sibling};
  state.focusAfterRespawn = {workspace_id: workspace, surface_id: review};
  expect(sync('/new-repo')).toBe('switched');
  expect(state.focused).toEqual({workspace_id: workspace, surface_id: sibling});
  expect(calls.at(-1)?.method).toBe('surface.focus');
});

it.each([
  [otherWorkspace, workspace, review],
  [workspace, otherWorkspace, sibling],
  [workspace, workspace, sibling],
])('does not move focus when a respawn does not displace a sibling (%s, %s, %s)', (beforeWorkspace, afterWorkspace, afterSurface) => {
  const {sync, state, calls} = conversation();
  expect(sync()).toBe('opened');
  state.focused = {workspace_id: beforeWorkspace, surface_id: sibling};
  state.focusAfterRespawn = {workspace_id: afterWorkspace, surface_id: afterSurface};
  expect(sync('/new-repo')).toBe('switched');
  expect(state.focused).toEqual(state.focusAfterRespawn);
  expect(calls.some(({method}) => method === 'surface.focus')).toBe(false);
});

it.each([
  {workspace_id: otherWorkspace, surface_id: review},
  {workspace_id: workspace, surface_id: 'surface:1'},
  {workspace_id: 'workspace:1', surface_id: review},
  {workspace_id: workspace},
])('rejects a create reply with an unexpected location (%j)', (reply) => {
  const {sync, state, stateFile} = conversation();
  state.createReply = reply;
  expect(() => sync()).toThrow(/cmux pane.create/);
  expect(fs.existsSync(stateFile)).toBe(false);
});

it('leaves a repurposed pane alone and keeps two conversations independent', () => {
  const {cmux, calls, surfaces} = fakeCmux();
  const directory = makeTempDir('follow-');
  function sync(key: string) {
    return syncReviewPane({
      cmux, stateFile: path.join(directory, key), launch: buildFollowLaunch(key, '/repo', 'main', ['/bin/true'], '/usr/bin'),
    });
  }

  sync('first');
  expect(calls[0]).toMatchObject({method: 'workspace.create', args: {title: 'Branch Review', focus: false}});
  sync('second');
  surfaces.get(review)!.initial_command = 'another application';
  expect(sync('first')).toBe('opened');
  expect(sync('second')).toBe('already watching');
  expect(surfaces.get(review)?.initial_command).toBe('another application');
  expect(calls.some(({method}) => method === 'surface.respawn')).toBe(false);
});

it('passes the checkout directory and comparison as literal shell arguments', () => {
  const root = makeTempDir('follow-quote-');
  const checkout = path.join(root, "a repo ' ` with \$(echo unsafe)");
  const base = "feat/'`\$(echo unsafe)";
  fs.mkdirSync(checkout);
  const toolPath = "/a repo ' with \$(echo unsafe):/usr/bin";
  const cli = [process.execPath, '-e', 'console.log(JSON.stringify([process.cwd(), process.env.PATH, ...process.argv.slice(1)]))', '--'];
  const {command} = buildFollowLaunch('session', checkout, base, cli, toolPath);
  const result = spawnSync('/bin/sh', ['-c', command], {encoding: 'utf8'});

  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([fs.realpathSync(checkout), toolPath, 'HEAD', base, '--watch']);
});

it('uses the Codex thread and cmux workspace unless the caller gives explicit IDs', () => {
  const env = {CODEX_THREAD_ID: 'thread', CMUX_WORKSPACE_ID: workspace};
  expect(parseFollowArgs([], env)).toMatchObject({directory: '.', session: 'thread', workspace});
  expect(parseFollowArgs(['/repo', '--session', 'another', '--workspace', otherWorkspace, '--base', 'development'], env))
    .toEqual({directory: '/repo', session: 'another', workspace: otherWorkspace, base: 'development'});
  expect(() => parseFollowArgs([], {})).toThrow('needs --session ID or CODEX_THREAD_ID');
});

it('rejects malformed workspace selectors before launching cmux', () => {
  expect(() => parseFollowArgs(['--session', 'thread', '--workspace', 'workspace:1'], {})).toThrow('workspace UUID');
  expect(() => parseFollowArgs([], {CODEX_THREAD_ID: 'thread', CMUX_WORKSPACE_ID: `${workspace}\n`})).toThrow('workspace UUID');
  expect(() => parseFollowArgs([], {CODEX_THREAD_ID: 'thread', CMUX_WORKSPACE_ID: ''})).toThrow('workspace UUID');
  expect(parseFollowArgs(['--workspace', workspace], {CODEX_THREAD_ID: 'thread', CMUX_WORKSPACE_ID: 'invalid'}).workspace).toBe(workspace);
});

it.skipIf(process.platform !== 'darwin')('launches the resolved inferred and explicit base through cmux', () => {
  const cwd = initRepo({}, 'feature');
  git(cwd, 'update-ref', 'refs/remotes/origin/development', 'HEAD');
  const tmp = makeTempDir('follow-launch-');
  const rpc = path.join(tmp, 'request.json');
  const alias = path.join(tmp, 'checkout');
  fs.symlinkSync(cwd, alias, 'dir');
  writeExecutable(path.join(tmp, 'cmux'), [
    '#!/bin/sh',
    'printf "%s" "$4" > "$BRANCH_REVIEW_TEST_RPC"',
    `printf '%s' '${JSON.stringify({workspace_id: workspace, surface_id: review})}'`,
  ].join('\n'));
  writeExecutable(path.join(tmp, 'delta'), '#!/bin/sh\nexit 0\n');
  withEnv({
    PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}`,
    TMPDIR: tmp, BRANCH_REVIEW_TEST_RPC: rpc, CMUX_WORKSPACE_ID: undefined, SSH_CONNECTION: undefined, SSH_TTY: undefined,
  }, () => {
    expect(runFollow([alias, '--session', 'inferred'], {locked: true})).toBe(0);
    const inferred: string = JSON.parse(fs.readFileSync(rpc, 'utf8')).initial_command;
    expect(inferred).toContain(`'\\''${cwd}'\\''`);
    expect(inferred).toContain("'\\''origin/development'\\''");
    expect(runFollow([cwd, '--session', 'explicit', '--base', 'development'], {locked: true})).toBe(0);
    const explicit: string = JSON.parse(fs.readFileSync(rpc, 'utf8')).initial_command;
    expect(explicit).toContain("'\\''origin/development'\\''");
    expect(explicit.split(' ', 3)[2]).toBe(inferred.split(' ', 3)[2]);
  });
});
