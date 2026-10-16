import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PROJECT_ROOT } from '../../src/paths.mjs';

const base = `http://127.0.0.1:${process.env.WINDOWS_COMPUTER_HTTP_PORT || 8765}`;
const directory = path.join(PROJECT_ROOT, '.validation', 'vnc-live');
await mkdir(directory, { recursive: true });
const report = { transport: 'local-http-mcp', client_import_verified: false, checks: [], screenshots: [] };
const client = new Client({ name: 'remote-vnc-live-validation', version: '1.0.0' });
let pageId, frame;
function texts(result) { return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n'); }
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 45000 });
  assert.ok(!result.isError, `${name}: ${texts(result)}`);
  if (name.startsWith('vnc_') && result.content.some(item => item.type === 'image')) frame = JSON.parse(result.content.find(item => item.type === 'text').text);
  return result;
}
async function inspect(expression) {
  const result = await call('chrome_devtools_evaluate_script', { pageId, function: expression });
  const json = texts(result).match(/```json\s*([\s\S]*?)\s*```/);
  assert.ok(json, 'Expected CDP fixture assertion JSON'); return JSON.parse(json[1]);
}
async function save(name, result) {
  const image = result.content.find(item => item.type === 'image'); assert.ok(image);
  await writeFile(path.join(directory, name), Buffer.from(image.data, 'base64')); report.screenshots.push(name);
}
const html = `<!doctype html><meta charset="utf-8"><title>System MCP VNC validation</title>
<style>body{margin:0;background:#edf3fb;color:#15375b;font:22px sans-serif}h1{margin:24px 60px;font-size:30px}p{margin:10px 60px}textarea{position:absolute;left:60px;top:140px;width:650px;height:120px;font-size:22px}button{position:absolute;left:60px;top:300px;width:240px;height:50px;font-size:20px}#drag{position:absolute;left:60px;top:385px;background:#147f75;color:white;width:150px;height:60px;display:grid;place-items:center;touch-action:none;user-select:none}#scroll{position:absolute;left:60px;top:500px;width:650px;height:170px;overflow:auto;background:white;border:2px solid #456}#scroll div{height:1200px;background:linear-gradient(#d1f3ed,#c3d5ff)}#result{position:absolute;left:60px;top:730px}</style>
<h1>Remote VNC / MCP validation</h1><p>Disposable test page: screenshot, Unicode, click, scroll, drag</p>
<textarea id="text" aria-label="VNC test text"></textarea><button id="button">Click test</button><div id="drag">Drag test</div><div id="scroll"><div>Scroll test<br>向下滚动</div></div><p id="result">Ready</p>
<script>window.testState={clicks:0,moves:0,wheels:[]};document.addEventListener('wheel',e=>testState.wheels.push({target:e.target.id,dy:e.deltaY,dx:e.deltaX}),{passive:true});document.querySelector('#button').onclick=()=>{testState.clicks++;document.querySelector('#result').textContent='Click verified'};let dragging=false;const d=document.querySelector('#drag');d.onpointerdown=e=>{dragging=true;d.setPointerCapture(e.pointerId)};d.onpointermove=e=>{if(dragging){testState.moves++;d.style.left=(e.clientX-75)+'px'}};d.onpointerup=()=>{dragging=false;document.querySelector('#result').textContent='Drag verified'}</script>`;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  const tools = await client.listTools();
  report.tools = tools.tools.filter(tool => tool.name.startsWith('vnc_')).map(tool => tool.name); assert.equal(report.tools.length, 9);
  const initial = JSON.parse(texts(await call('vnc_status'))); report.initial_state = initial.status;
  const created = await call('chrome_devtools_new_page', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html), isolatedContext: 'system-mcp-vnc-validation' });
  const selected = texts(created).split('\n').find(line => line.includes('[selected]'));
  pageId = Number(selected?.match(/^(\d+):/)?.[1]); assert.ok(pageId);
  const fixture = await inspect(`() => { const pos = id => { const r=document.getElementById(id).getBoundingClientRect(); return {x:Math.round(screenX+(outerWidth-innerWidth)/2+r.x+r.width/2),y:Math.round(screenY+outerHeight-innerHeight+r.y+r.height/2)}; }; return {text:pos('text'),button:pos('button'),drag:pos('drag'),scroll:pos('scroll'),platform:navigator.platform,title:document.title}; }`);
  assert.match(fixture.platform, /Linux/); report.remote_platform = fixture.platform;
  await save('01-connected.png', await call('vnc_screenshot')); report.dimensions = { width: frame.width, height: frame.height }; report.checks.push('native-remote-screenshot');
  await call('vnc_move_mouse', { screenshot_id: frame.screenshot_id, ...fixture.text });
  await call('vnc_click', { screenshot_id: frame.screenshot_id, ...fixture.text });
  const input = 'English abc 123; 中文输入，标点！\n第二行: VNC + MCP = OK';
  await call('vnc_type_text', { text: input });
  assert.equal(await inspect(`() => document.getElementById('text').value`), input); report.checks.push('unicode-multiline-paste');
  await call('vnc_press_keys', { keys: ['CTRL', 'A'], return_screenshot: false });
  await call('vnc_type_text', { text: input });
  assert.equal(await inspect(`() => document.getElementById('text').value`), input); report.checks.push('keyboard-chord');
  await call('vnc_click', { screenshot_id: frame.screenshot_id, ...fixture.button });
  assert.equal(await inspect(`() => window.testState.clicks`), 1); report.checks.push('coordinate-click');
  await call('vnc_press_keys', { keys: ['ENTER'] });
  assert.equal(await inspect(`() => window.testState.clicks`), 2); report.checks.push('enter-key');
  await call('vnc_scroll', { screenshot_id: frame.screenshot_id, ...fixture.scroll, delta_y: 480 });
  const scrollState = await inspect(`() => ({top:document.getElementById('scroll').scrollTop,wheels:window.testState.wheels})`);
  assert.ok(scrollState.top > 0, JSON.stringify(scrollState)); report.checks.push('scroll');
  await call('vnc_drag', { screenshot_id: frame.screenshot_id, from_x: fixture.drag.x, from_y: fixture.drag.y,
    to_x: fixture.drag.x + 200, to_y: fixture.drag.y, duration_ms: 350 });
  assert.ok(await inspect(`() => window.testState.moves > 0 && parseInt(document.getElementById('drag').style.left) > 200`)); report.checks.push('drag');
  await save('02-input-verified.png', await call('vnc_screenshot'));
  await call('vnc_press_keys', { keys: ['CTRL', 'L'] }); await call('vnc_press_keys', { keys: ['ESCAPE'] }); report.checks.push('browser-chrome-keys');
  const stale = frame.screenshot_id;
  await call('vnc_disconnect'); await call('vnc_screenshot');
  const refused = await client.callTool({ name: 'vnc_click', arguments: { screenshot_id: stale, ...fixture.button } });
  assert.equal(refused.isError, true); assert.match(texts(refused), /VNC_SCREENSHOT_STALE/);
  assert.equal(await inspect(`() => window.testState.clicks`), 2); report.checks.push('reconnect-no-input-replay');
  const auditPath = process.env.WINDOWS_COMPUTER_AUDIT_DIR || path.join(process.env.LOCALAPPDATA, 'OpenAI', 'windows-computer-control');
  const audit = await readFile(path.join(auditPath, 'audit.jsonl'), 'utf8');
  assert.ok(!audit.includes(input)); assert.ok(!audit.includes(JSON.stringify(input))); report.checks.push('audit-no-plaintext');
  report.ok = true;
} catch (error) {
  report.ok = false; report.error = error.message; process.exitCode = 1;
  if (pageId) { try { await save('failure.png', await call('vnc_screenshot')); } catch {} }
}
finally {
  if (pageId) {
    try { await call('chrome_devtools_close_page', { pageId }); report.test_page_closed = true; }
    catch { report.test_page_closed = false; report.ok = false; process.exitCode = 1; }
  }
  try { await call('vnc_disconnect'); } catch {}
  await client.close();
  await writeFile(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
