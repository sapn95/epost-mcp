// Minimal MCP client over stdio, so tests drive the server exactly as a real
// client would rather than importing its internals.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const ENTRY = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

export async function startServer(env = {}, { timeout = 15000 } = {}) {
  // A state file of its own for every server, in a directory nothing else
  // lives in. This used to be /dev/null, on the idea that nothing is kept
  // there. The server does more with the path than write to it: it sets the
  // mode of the file it saved, and at the time also of the directory around
  // it. As root, in a container say, that was a chmod of /dev and of
  // /dev/null, and the machine was broken for every other process on it.
  const scratch = mkdtempSync(join(tmpdir(), 'epost-test-state-'));
  const child = spawn(process.execPath, [ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      // Never let a test reach the real service or a real browser.
      EPOST_SWISSID_USER: 'test@example.invalid',
      EPOST_API_PASSWORD: 'test-password',
      EPOST_STATE: join(scratch, 'state.json'),
      ...env,
    },
  });
  // Removed once the server has gone, so that it cannot write the file again
  // afterwards and leave the directory behind.
  child.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });

  const pending = new Map();
  let id = 1;
  readline.createInterface({ input: child.stdout }).on('line', line => {
    line = line.trim();
    if (!line) return;
    let m;
    try { m = JSON.parse(line); } catch { return; }
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); p(m); }
  });

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const i = id++;
    pending.set(i, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
    // unref: a pending timeout must not hold the test runner's event loop open
    setTimeout(() => reject(new Error(`${method} timed out after ${timeout}ms`)), timeout).unref();
  });

  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  return {
    init,
    stderr: () => stderr,
    async tools() { return (await rpc('tools/list')).result.tools; },
    async call(name, args = {}) {
      const r = await rpc('tools/call', { name, arguments: args });
      const t = (r.result?.content || []).map(c => c.text).join('\n');
      let parsed;
      try { parsed = JSON.parse(t); } catch { parsed = t; }
      return { raw: t, isError: !!r.result?.isError, ...(typeof parsed === 'object' && parsed !== null ? { data: parsed } : { data: {} }), parsed };
    },
    // The same call from a client that will not wait for the answer. It goes
    // out now, and what this returns tells the server that it was given up on,
    // as the SDK's client does after sixty seconds unless it is told otherwise.
    impatient(name, args = {}) {
      const i = id++;
      const say = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
      say({ id: i, method: 'tools/call', params: { name, arguments: args } });
      return () => say({ method: 'notifications/cancelled', params: { requestId: i, reason: 'Request timed out' } });
    },
    stop() { child.stdin.end(); child.kill(); },
    // Go away the way a real client does: close the pipe and send no signal.
    // Resolves with how long the server took to leave and its exit code, or
    // with left:false after `wait` ms, having then killed it.
    disconnect(wait = 8000) {
      const t = Date.now();
      return new Promise(resolve => {
        const giveUp = setTimeout(() => { child.kill(); resolve({ left: false, ms: Date.now() - t }); }, wait);
        child.on('exit', code => { clearTimeout(giveUp); resolve({ left: true, code, ms: Date.now() - t }); });
        child.stdin.end();
      });
    },
  };
}
