import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {followCommand, parseFollowArgs, syncReviewPane} from '../src/follow.js';
import {cleanupTempDirs, makeTempDir} from './core-helpers.js';

afterEach(cleanupTempDirs);

function fakeCmux() {
  const calls: string[] = [];
  const panes = new Map<string, {id: string; type: string; initial_command: string}>();
  function cmux<T>(method: string, args: Record<string, unknown>): T {
    calls.push(method);
    if (method === 'surface.list') return {surfaces: [...panes.values()]} as T;
    if (method === 'surface.respawn') {
      panes.get(String(args.surface_id))!.initial_command = String(args.command);
      return {} as T;
    }
    if (method !== 'workspace.create' && method !== 'pane.create') throw new Error(`Unexpected method ${method}`);
    expect(args.focus).toBe(false);
    const id = `surface-${panes.size + 1}`;
    panes.set(id, {id, type: 'terminal', initial_command: String(args.initial_command)});
    return {workspace_id: 'workspace', surface_id: id} as T;
  }
  return {cmux, calls, panes};
}

it('opens, reuses and switches a conversation review in the same terminal pane', () => {
  const {cmux, calls, panes} = fakeCmux();
  const stateFile = path.join(makeTempDir('follow-'), 'state.json');
  const cli = ['/usr/local/bin/node', '/opt/branch-review/cli.js'];
  const key = 'conversation';
  const original = followCommand(key, '/repo', undefined, cli, '/usr/bin');
  const replacement = followCommand(key, '/repo.worktrees/feature', 'development', cli, '/usr/bin');
  const sync = (command: string) => syncReviewPane({cmux, key, command, stateFile, workspace: 'workspace'});

  expect(sync(original)).toBe('opened');
  expect(sync(original)).toBe('already watching');
  expect(sync(replacement)).toBe('switched');
  expect(sync(replacement)).toBe('already watching');
  expect([...panes.keys()]).toEqual(['surface-1']);
  expect(panes.get('surface-1')?.initial_command).toBe(replacement);
  expect(calls).toEqual(['pane.create', 'surface.list', 'surface.list', 'surface.respawn', 'surface.list']);
});

it('leaves a repurposed pane alone and keeps two conversations independent', () => {
  const {cmux, calls, panes} = fakeCmux();
  const directory = makeTempDir('follow-');
  function sync(key: string) {
    return syncReviewPane({
      cmux, key, stateFile: path.join(directory, key), command: followCommand(key, '/repo', undefined, ['/bin/true'], '/usr/bin'),
    });
  }

  sync('first');
  sync('second');
  panes.get('surface-1')!.initial_command = 'another application';
  expect(sync('first')).toBe('opened');
  expect(sync('second')).toBe('already watching');
  expect(panes.get('surface-1')?.initial_command).toBe('another application');
  expect(calls).not.toContain('surface.respawn');
});

it('passes the checkout directory and comparison as literal shell arguments', () => {
  const root = makeTempDir('follow-quote-');
  const checkout = path.join(root, "a repo ' ` with \$(echo unsafe)");
  const base = "feat/'`\$(echo unsafe)";
  fs.mkdirSync(checkout);
  const toolPath = "/a repo ' with \$(echo unsafe):/usr/bin";
  const cli = [process.execPath, '-e', 'console.log(JSON.stringify([process.cwd(), process.env.PATH, ...process.argv.slice(1)]))', '--'];
  const result = spawnSync('/bin/sh', ['-c', followCommand('session', checkout, base, cli, toolPath)], {encoding: 'utf8'});

  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([fs.realpathSync(checkout), toolPath, 'HEAD', base, '--watch']);
});

it('uses the Codex thread and cmux workspace unless the caller gives explicit IDs', () => {
  const env = {CODEX_THREAD_ID: 'thread', CMUX_WORKSPACE_ID: 'workspace'};
  expect(parseFollowArgs([], env)).toMatchObject({directory: '.', session: 'thread', workspace: 'workspace'});
  expect(parseFollowArgs(['/repo', '--session', 'another', '--workspace', 'other', '--base', 'development'], env))
    .toEqual({directory: '/repo', session: 'another', workspace: 'other', base: 'development'});
  expect(() => parseFollowArgs([], {})).toThrow('needs --session ID or CODEX_THREAD_ID');
});
