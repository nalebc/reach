// Account meters, from the same native sources the agents use. Never return credentials.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const percent = n => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : null;
const date = x => typeof x === 'number' ? x * 1000 : (Date.parse(x) || null);
// The same points the phone uses (src/usage.ts): amber from 80%, red from 95%.
const severity = n => n >= 95 ? 'critical' : n >= 80 ? 'warning' : 'normal';
export function codexUsage(data, now = Date.now()) {
  if (!data) return { available: false, windows: [], error: 'Codex usage is temporarily unavailable.' };
  const snapshots = Object.values(data.rateLimitsByLimitId || {});
  if (!snapshots.length && data.rateLimits) snapshots.push(data.rateLimits);
  const windows = [];
  for (const s of snapshots) for (const [key, w] of [['primary', s.primary], ['secondary', s.secondary]]) {
    if (!w || percent(w.usedPercent) === null) continue;
    const period = w.windowDurationMins === 10080 ? 'Weekly' : w.windowDurationMins === 300 ? '5 hours' : w.windowDurationMins ? `${w.windowDurationMins / 60} hours` : key === 'primary' ? 'Current limit' : 'Additional limit';
    windows.push({ id: `${s.limitId || 'codex'}:${key}`, label: s.limitName ? `${s.limitName} · ${period}` : period, usedPercent: percent(w.usedPercent), resetsAt: date(w.resetsAt), severity: severity(w.usedPercent) });
  }
  // Meters in a shape Reach doesn't read are unknown, never "plenty left".
  if (!windows.length) return { available: false, windows: [], error: 'Codex usage could not be read.' };
  return { available: true, windows, updatedAt: now, plan: data.rateLimits?.planType || null,
    credits: data.rateLimits?.credits ? { unlimited: !!data.rateLimits.credits.unlimited, balance: data.rateLimits.credits.balance } : null };
}
export function claudeUsage(data, now = Date.now()) {
  const labels = { session: 'Current session', weekly_all: 'All models · weekly', weekly_scoped: 'Weekly', spend: 'Usage credits' };
  if (!data || typeof data !== 'object') return { available: false, windows: [], error: 'Claude usage could not be read.' };
  let windows = (Array.isArray(data.limits) ? data.limits : []).filter(r => r && typeof r === 'object').filter(r => percent(r.percent) !== null).map((r, i) => ({
    id: `${r.kind}:${i}`, label: r.scope?.model?.display_name ? `${r.scope.model.display_name} · weekly` : labels[r.kind] || r.group || 'Usage',
    usedPercent: percent(r.percent), resetsAt: date(r.resets_at), severity: r.severity || severity(r.percent),
    // One model's own limit: that model is out, not Claude.
    ...(r.scope?.model ? { scoped: true } : {}),
  }));
  if (!windows.length) windows = Object.entries({ five_hour: 'Current session', seven_day: 'All models · weekly', seven_day_opus: 'Opus · weekly', seven_day_sonnet: 'Sonnet · weekly' })
    .filter(([k]) => percent(data[k]?.utilization) !== null).map(([id, label]) => ({ id, label, usedPercent: data[id].utilization, resetsAt: date(data[id].resets_at), severity: severity(data[id].utilization), ...(id.startsWith('seven_day_') ? { scoped: true } : {}) }));
  if (!windows.length) return { available: false, windows: [], error: 'Claude usage could not be read.' };
  return { available: true, windows, updatedAt: now, ...(data.spend ? { spend: { enabled: data.spend.enabled, used: data.spend.used, limit: data.spend.limit } } : {}) };
}
export function createClaudeAccountUsage({ run = exec, fetcher = fetch, read = fs.readFile, home = os.homedir(), env = process.env, platform = process.platform, now = Date.now } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  let cached, pending, checked = 0;
  return async () => {
    if (cached && now() - checked < 60000) return cached;
    if (pending) return pending;
    pending = (async () => {
      try {
        const dir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR || paths.join(home, '.claude');
        let credentials;
        if (platform === 'darwin') {
          const custom = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
          const suffix = custom ? `-${crypto.createHash('sha256').update(custom.normalize('NFC')).digest('hex').slice(0,8)}` : '';
          const { stdout } = await run('/usr/bin/security', ['find-generic-password', '-a', env.USER || os.userInfo().username, '-w', '-s', `Claude Code-credentials${suffix}`], { timeout: 5000, maxBuffer: 1024 * 1024 });
          credentials = JSON.parse(stdout);
        } else credentials = JSON.parse(await read(paths.join(dir, '.credentials.json'), 'utf8'));
        const token = credentials.claudeAiOauth?.accessToken;
        if (!token) throw new Error('unavailable');
        // Claude Code renews its sign-in only while it runs; Reach never
        // rotates it (a race would sign Claude Code out). Expired, it says so.
        const expires = credentials.claudeAiOauth?.expiresAt;
        if (Number.isFinite(expires) && expires <= now()) throw Object.assign(new Error('expired'), { expired: true });
        const response = await fetcher('https://api.anthropic.com/api/oauth/usage', { headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' }, redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (!response.ok) throw new Error('unavailable');
        cached = claudeUsage(await response.json(), now());
      } catch (e) {
        // The last meters stay, but not a window whose reset has passed: it
        // was used up and is no more, so it can't keep the phone saying out
        // (Oct 14: Claude's sign-in lapses while Claude Code isn't running).
        const kept = (cached?.windows || []).filter((w) => !w.resetsAt || w.resetsAt > now());
        cached = { ...(cached || {}), windows: kept, available: false, error: e?.expired
          ? 'Claude’s sign-in renews the next time Claude Code runs. Start or continue a Claude chat to refresh usage.'
          : 'Claude usage could not be refreshed. Open Claude to check usage or refresh its sign-in.' };
      } finally { checked = now(); pending = null; }
      return cached;
    })();
    return pending;
  };
}

function antigravityGroupShortName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  if (/^gemini\b/i.test(raw)) return 'Gemini';
  if (/^claude\s+and\s+gpt\b/i.test(raw)) return 'Claude & GPT';
  return raw.replace(/\s+models?$/i, '').trim();
}

function antigravityWindowPeriod(bucket) {
  const win = String(bucket?.window || '').toLowerCase();
  if (win === '5h') return '5 hours';
  if (win === 'weekly') return 'Weekly';
  if (win === 'daily') return 'Daily';
  const name = String(bucket?.name || '').replace(/\s*limit\s*remaining\s*$/i, '').trim();
  if (/five\s+hour/i.test(name)) return '5 hours';
  if (/weekly/i.test(name)) return 'Weekly';
  return name || 'Usage';
}

export function antigravityUsage(data, now = Date.now()) {
  if (!data || typeof data !== 'object') {
    return { available: false, windows: [], error: 'Antigravity usage could not be read.' };
  }
  const groups = Array.isArray(data?.command?.data?.groups)
    ? data.command.data.groups
    : Array.isArray(data?.groups)
      ? data.groups
      : [];
  const windows = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (!group || typeof group !== 'object') continue;
    const groupName = antigravityGroupShortName(group.name);
    const isPrimary = gi === 0 || /^gemini\b/i.test(String(group.name || ''));
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi];
      if (!b || typeof b !== 'object') continue;
      const remaining = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction) && b.remaining_fraction >= 0 && b.remaining_fraction <= 1
        ? b.remaining_fraction
        : null;
      if (remaining === null) continue;
      const usedPercent = Math.max(0, Math.min(100, Math.round((1 - remaining) * 1000) / 10));
      const period = antigravityWindowPeriod(b);
      windows.push({
        id: String(b.id || `antigravity:${gi}:${bi}`),
        label: groupName ? `${groupName} · ${period}` : period,
        usedPercent,
        resetsAt: b.reset_time ? date(b.reset_time) : null,
        severity: severity(usedPercent),
        ...(!isPrimary ? { scoped: true } : {}),
      });
    }
  }
  if (!windows.length) {
    return { available: false, windows: [], error: 'Antigravity usage could not be read.' };
  }
  return { available: true, windows, updatedAt: now };
}

export function createAntigravityAccountUsage({
  resolveCli,
  run = exec,
  env = process.env,
  now = Date.now,
} = {}) {
  let cached = null;
  let pending = null;
  let checked = 0;
  return async ({ fresh = false } = {}) => {
    if (!fresh && cached && now() - checked < 60000) return cached;
    if (pending) return pending;
    pending = (async () => {
      try {
        const cli = typeof resolveCli === 'function' ? await resolveCli() : null;
        if (!cli) {
          cached = { available: false, windows: [], error: 'Antigravity CLI (agy) is not installed.' };
          return cached;
        }
        const { stdout } = await run(cli, ['usage', '--json'], { timeout: 10000, maxBuffer: 1024 * 1024, env });
        const raw = String(stdout || '').trim();
        const jsonStart = raw.indexOf('{');
        const parsed = jsonStart >= 0 ? JSON.parse(raw.slice(jsonStart)) : null;
        if (parsed?.status && parsed.status !== 'SUCCESS' && !parsed?.command?.data?.groups?.length) {
          const msg = String(parsed.error || '');
          const signedOut = /sign\s*in|log\s*in|unauthenticated|auth/i.test(msg);
          throw Object.assign(new Error('unavailable'), { signedOut });
        }
        cached = antigravityUsage(parsed, now());
      } catch (e) {
        const kept = (cached?.windows || []).filter((w) => !w.resetsAt || w.resetsAt > now());
        cached = {
          ...(cached || {}),
          windows: kept,
          available: false,
          ...(e?.signedOut ? { signedOut: true } : {}),
          error: e?.signedOut
            ? 'Antigravity is signed out. Run `agy login` on this computer to refresh usage.'
            : 'Antigravity usage could not be refreshed. Run `agy usage` to check your account.',
        };
      } finally {
        checked = now();
        pending = null;
      }
      return cached;
    })();
    return pending;
  };
}
