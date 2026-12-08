import {EventEmitter} from 'node:events';
import {render} from 'ink';
import {runCli} from './startup.js';

EventEmitter.defaultMaxListeners = 100;

const argv = process.argv.slice(2);

if (argv[0] === '--follow' || argv[0] === '--follow-locked') {
  const {runFollow} = await import('./follow.js');
  process.exitCode = runFollow(argv.slice(1), {locked: argv[0] === '--follow-locked'});
} else void runCli({
  argv,
  cwd: process.cwd(),
  proc: process,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  render: (tree, options) => render(tree, options),
});
