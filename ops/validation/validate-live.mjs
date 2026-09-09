import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ROOT, powershell, psArgs, terminateProcessTree } from '../../src/core/processes.mjs';
const outDir = path.join(ROOT, '.validation');
await mkdir(outDir, { recursive: true });
const report = { started: new Date().toISOString() };
const stateFile=path.join(outDir,`window-state-${process.pid}.json`);
async function checkpoint(stage) { await writeFile(path.join(outDir,'live-progress.json'),JSON.stringify({...report,stage},null,2)); }
process.on('uncaughtException',async error=>{await writeFile(path.join(outDir,'live-fatal.json'),JSON.stringify({error:error.message}));process.exit(1);});
const port = Number(process.env.VALIDATION_PORT || 18767);
const existing = process.env.VALIDATION_EXISTING === '1';
const url = `http://127.0.0.1:${port}`;
let server, windowProcess, originalState;
const delay = ms => new Promise(r => setTimeout(r, ms));
async function call(name, args = {}, timeout = 15_000) {
  const response = await fetch(url + '/mcp', { method: 'POST', signal: AbortSignal.timeout(timeout),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await response.text(); const payload = JSON.parse(text.match(/^data: (.+)$/m)?.[1] || text);
  if (!payload.result || payload.result.isError) throw Error(payload.result?.content?.[0]?.text || 'MCP_CALL_FAILED');
  return payload.result;
}
async function value(name, args = {}) { return JSON.parse((await call(name, args)).content[0].text); }
async function state() {
  for(let i=0;i<100;i++){try{return JSON.parse(await readFile(stateFile,'utf8'));}catch{await delay(100);}}
  throw Error('Test window unavailable');
}
try {
  await checkpoint('starting');
  if (!existing) {
    server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], { cwd: ROOT, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, WINDOWS_COMPUTER_HTTP_PORT: String(port), WINDOWS_COMPUTER_AUDIT_DIR: path.join(outDir, 'audit') } });
  }
  let health;
  for (let i = 0; i < 150; i++) {
    try { health = await (await fetch(url + '/healthz', { signal: AbortSignal.timeout(1000) })).json(); if(health.ok) break; } catch {}
    await delay(200);
  }
  if (!health?.ok || health.version !== '1.1.1') throw Error('VALIDATION_SERVER_UNAVAILABLE');
  if (health.queues?.desktop?.concurrency !== 1 || health.queues?.command?.concurrency !== 3) throw Error('VALIDATION_QUEUE_CONCURRENCY');
  report.health_initial = health;
  await checkpoint('http-ready');
  report.baseline_desktop_probe = await new Promise(resolve => {
    const probe = spawn(powershell, [...psArgs, '-File', path.join(ROOT,'..','tmp','optimization-baseline','scripts','control.ps1'),'desktop_state','e30='], { windowsHide:true,stdio:['ignore','pipe','pipe'] });
    let data='',error='';probe.stdout.on('data',c=>data+=c);probe.stderr.on('data',c=>error+=c);
    probe.once('close',code=>resolve({code,available:data.includes('virtual_screen'),desktop_unavailable:error.includes('INTERACTIVE_SESSION_UNAVAILABLE')}));
  });
  await checkpoint('baseline-probed');
  try {
  originalState = await value('desktop_state');
  report.monitors = originalState.monitors;
  const durations = [], pids = new Set();
  for (let i = 0; i < 20; i++) {
    const start = performance.now(); await value('desktop_state'); durations.push(performance.now() - start);
    pids.add((await (await fetch(url + '/healthz')).json()).desktop_worker.pid);
  }
  durations.sort((a,b)=>a-b);
  report.performance = { samples: 20, median_ms: durations[10], p95_ms: durations[18], worker_pids: [...pids] };
  windowProcess = spawn(powershell, [...psArgs, '-File', path.join(ROOT,'fixtures','desktop-validation.ps1'), '-StateFile', stateFile], { windowsHide: true, stdio:'ignore' });
  await delay(1500);
  const testWindow=await state();
  const focused = await value('focus_window',{handle:testWindow.handle});
  if(!focused.focused) throw Error('TEST_WINDOW_FOCUS_FAILED');
  const windowImage = await call('screenshot',{handle:testWindow.handle,max_width:260});
  const metadata=JSON.parse(windowImage.content[0].text);
  if(metadata.width > 260 || metadata.scale_x > 1 || !windowImage.content.some(c=>c.type==='image')) throw Error('SCREENSHOT_MAPPING_FAILED');
  report.screenshot = metadata;
  await value('click_mouse',{x:metadata.region.x+100,y:metadata.region.y+100});
  await value('type_text',{text:'Windows control validation 123'});
  await value('press_keys',{keys:['CTRL','A']});
  await value('type_text',{text:'Validation passed 456'});
  await value('scroll_mouse',{delta:-120}); await delay(200);
  const negative=await state();
  await value('scroll_mouse',{delta:120}); await value('scroll_mouse',{delta:0}); await delay(200);
  const final=await state();
  report.input_observations={replacement_text:final.text==='Validation passed 456',ctrl_a_received:final.ctrl_a_received,negative_wheel:negative.wheel,final_wheel:final.wheel,ctrl_down:final.ctrl_down,shift_down:final.shift_down};
  if(final.text!=='Validation passed 456'||!final.ctrl_a_received||negative.wheel!==-120||final.wheel!==0||final.ctrl_down||final.shift_down) throw Error('DESKTOP_INPUT_VALIDATION_FAILED');
  report.desktop_input = { text_verified:true, positive_negative_zero_scroll:true, modifiers_released:true };
  const monitorImage=await call('screenshot',{monitor_index:0,max_width:320,max_height:200});
  report.monitor_screenshot=JSON.parse(monitorImage.content[0].text);
  const regionImage=await call('screenshot',{region:{x:metadata.region.x,y:metadata.region.y,width:100,height:80},max_width:50});
  report.region_screenshot=JSON.parse(regionImage.content[0].text);
  } catch(error) { report.desktop_error=error.message; }
  await checkpoint('desktop-finished');
  const command=await value('run_command',{command:"Write-Output 'validation-command-ok'",timeout_ms:5000});
  if(command.exit_code!==0||!command.stdout.includes('validation-command-ok')) throw Error('COMMAND_VALIDATION_FAILED');
  report.command=true;
  await checkpoint('command-finished');
  for(let i=0;i<150;i++){
    health=await(await fetch(url+'/healthz',{signal:AbortSignal.timeout(2000)})).json();if(health.chrome.status==='connected')break;await delay(200);
  }
  report.health_final=health;
  await checkpoint('chrome-connecting');
  try { const chrome=await call('chrome_devtools_list_pages',{},60_000);report.chrome_readonly={ok:!chrome.isError}; }
  catch { report.chrome_readonly={ok:false,reason:'Chrome read-only call unavailable or awaiting browser consent'}; }
  report.core_ok=true;
  report.ok=Boolean(report.desktop_input && report.chrome_readonly.ok);
} catch(error) { report.ok=false;report.error=error.message; }
finally {
  if(originalState){
    await value('focus_window',{handle:originalState.foreground_window.handle}).catch(()=>{});
    await value('move_mouse',originalState.cursor).catch(()=>{});
  }
  await terminateProcessTree(windowProcess);
  if(server)await terminateProcessTree(server);
  await writeFile(path.join(outDir,existing?'deployed-report.json':'live-report.json'),JSON.stringify(report,null,2));
}
process.exit(report.ok?0:1);
