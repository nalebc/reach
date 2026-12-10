import test from 'node:test';
import assert from 'node:assert/strict';
import { detectAgents } from '../server/agent-sessions/index.mjs';

test('optional discovery distinguishes installed apps and CLIs from missing ones', async () => {
  const calls = [];
  const list = await detectAgents({
    platform: 'darwin', env: { SHELL: '/bin/zsh' }, home: '/synthetic',
    exists: file => file === '/Applications/Antigravity.app',
    run: async (bin, args) => { calls.push([bin, args]); return { stdout: args.at(-1) === 'command -v cursor-agent' ? '/bin/cursor-agent' : '' }; },
  });
  // An app is found where it lives; a CLI by asking the owner's own shell.
  assert.equal(list.find(a => a.agent === 'antigravity').installed, true);
  assert.equal(list.find(a => a.agent === 'cursor').installed, true);
  assert.deepEqual(calls, [['/bin/zsh', ['-lc', 'command -v cursor-agent']]]);
  // Neither on this computer: said so, never an error.
  const none = await detectAgents({
    platform: 'darwin', env: { SHELL: '/bin/zsh' }, home: '/synthetic',
    exists: () => false, run: async () => ({ stdout: '' }),
  });
  assert.deepEqual(none.map(a => [a.agent, a.installed]), [['antigravity', false], ['cursor', false]]);
});

test('Windows discovery uses its executable locator and never launches a Unix shell', async () => {
  const calls = [];
  const list = await detectAgents({
    known: [{ agent: 'cursor', name: 'Cursor', cli: 'cursor-agent' }],
    platform: 'win32', env: {}, home: 'C:/Users/test', exists: () => false,
    run: async (bin, args) => { calls.push([bin, args]); return { stdout: 'C:\\bin\\cursor-agent.cmd' }; },
  });
  assert.deepEqual(calls, [['where.exe', ['cursor-agent']]]); assert.equal(list[0].installed, true);
});

test('a missing Codex binary prompts installation; a failed connection prompts retry', async () => {
  const { createAgentSessions } = await import('../server/agent-sessions/index.mjs');
  let reason = Object.assign(Error('Codex is not installed on this computer.'), { code: 'AGENT_NOT_INSTALLED' });
  let fresh;
  const adapter = createAgentSessions({
    codex: { health: async () => { throw reason; } },
    claude: { health: async () => ({ agent: 'claude', installed: false, signedIn: false }) },
    claudeApp: async () => ({ installed: false, signedIn: false }),
    detect: async (options) => { fresh = options.fresh; return []; },
  });
  try {
    const missing = (await adapter.health({ fresh: true }))[0];
    assert.equal(missing.installed, false); assert.equal(missing.error, undefined); assert.equal(fresh, true);
    reason = Error('App connection timed out');
    assert.equal((await adapter.health())[0].error, 'App connection timed out');
  } finally { adapter.close(); }
});
