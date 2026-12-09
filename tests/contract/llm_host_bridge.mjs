// SYNTHETIC — JSON-lines bridge used by test_llm_host_ipc.py to drive llm-host over Node IPC.
import { spawn } from 'node:child_process';
import readline from 'node:readline';

function option(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const shell = option('shell');
const main = option('main');
if (!shell || !main) {
  console.error('usage: llm_host_bridge.mjs --shell <causerie-binary> --main <llm-host-main.js>');
  process.exit(2);
}

const child = spawn(shell, [main], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

let open = true;
child.on('message', (message) => emit({ type: 'ipc', message }));
child.on('error', (error) => emit({ type: 'spawn-error', message: String(error.message || error) }));
child.on('exit', (code, signal) => {
  if (!open) return;
  open = false;
  emit({ type: 'exit', code, signal });
  process.exit(0);
});
child.stdout.on('data', (chunk) => emit({ type: 'child-stdout', text: chunk.toString() }));
child.stderr.on('data', (chunk) => emit({ type: 'child-stderr', text: chunk.toString() }));

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let command;
  try {
    command = JSON.parse(line);
  } catch (error) {
    emit({ type: 'bridge-error', message: `invalid JSON input: ${error.message}` });
    return;
  }
  if (command.cmd === 'send') {
    if (!child.connected) {
      emit({ type: 'bridge-error', message: 'child IPC channel is not connected' });
      return;
    }
    child.send(command.message, (error) => {
      if (error) emit({ type: 'bridge-error', message: String(error.message || error) });
    });
  } else if (command.cmd === 'kill') {
    child.kill(command.signal || 'SIGTERM');
  } else if (command.cmd === 'close') {
    open = false;
    child.kill('SIGTERM');
    setTimeout(() => process.exit(0), 250).unref();
  } else {
    emit({ type: 'bridge-error', message: `unknown command ${command.cmd}` });
  }
});

process.on('SIGTERM', () => {
  child.kill('SIGTERM');
  process.exit(0);
});
