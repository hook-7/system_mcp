import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SkillRegistry } from '../../src/core/skill-registry.mjs';
import { PROJECT_ROOT, SKILLS_DIR } from '../../src/paths.mjs';
import { checkTunnels } from './check-tunnels.mjs';

const base = `http://127.0.0.1:${process.env.VALIDATION_PORT || process.env.WINDOWS_COMPUTER_HTTP_PORT || 8765}`;
const authHeader = process.env.WINDOWS_COMPUTER_BEARER_TOKEN ? { Authorization: `Bearer ${process.env.WINDOWS_COMPUTER_BEARER_TOKEN}` } : {};
let id = 0;
async function request(method, params = {}) {
  const response = await fetch(base + '/mcp', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...authHeader },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })
  });
  const text = await response.text();
  const payload = JSON.parse(text.match(/^data: (.+)$/m)?.[1] || text);
  assert.ok(response.ok && !payload.error, JSON.stringify(payload.error));
  return payload.result;
}
const report = { timestamp: new Date().toISOString(), transport: 'local-http', client_import_verified: false };
try {
  const expected = await new SkillRegistry({ root: SKILLS_DIR }).load();
  report.health = await (await fetch(base + '/healthz', { signal: AbortSignal.timeout(5000) })).json();
  assert.equal(report.health.ok, true);
  report.tools = (await request('tools/list')).tools.map(tool => tool.name);
  assert.equal(report.tools.filter(name => !name.startsWith('chrome_devtools_')).length, 33);
  report.skills = (await request('skills/list')).skills;
  assert.deepEqual(report.skills, expected.list().skills);
  for (const skill of report.skills) {
    assert.deepEqual((await request('skills/get', { uri: skill.uri })).skill, skill);
    for (const resource of skill.resources) {
      assert.deepEqual(await request('resources/read', { uri: resource.uri }), expected.read(resource.uri));
    }
  }
  const tunnels = await checkTunnels({ serverPid: report.health.pid });
  report.tunnels = tunnels.tunnels;
  assert.equal(tunnels.ok, true, tunnels.error);
  report.ok = true;
} catch (error) { report.ok = false; report.error = error.message; process.exitCode = 1; }
const dir = path.join(PROJECT_ROOT, '.validation'); await mkdir(dir, { recursive: true });
await writeFile(path.join(dir, 'discovery-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: report.ok, version: report.health?.version, tools: report.tools?.length,
  skills: report.skills?.map(skill => skill.frontmatter.name), tunnels: report.tunnels, error: report.error }));
