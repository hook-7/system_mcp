import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../../src/core/processes.mjs';
import { checkTunnels } from './check-tunnels.mjs';
const url=`http://127.0.0.1:${process.env.WINDOWS_COMPUTER_HTTP_PORT || 8765}`;
const report={timestamp:new Date().toISOString()};
async function call(name,args={}){
  const response=await fetch(url+'/mcp',{method:'POST',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  const body=await response.text();const payload=JSON.parse(body.match(/^data: (.+)$/m)?.[1]||body);
  if(payload.result?.isError||!payload.result)throw Error(payload.result?.content?.[0]?.text||'MCP_ERROR');
  return payload.result;
}
await mkdir(path.join(ROOT,'.validation'),{recursive:true});
try{
  report.health=await(await fetch(url+'/healthz')).json();
  const states=[],pids=new Set();
  for(let i=0;i<20;i++){
    const start=performance.now();await call('desktop_state');states.push(performance.now()-start);
    pids.add((await(await fetch(url+'/healthz')).json()).desktop_worker.pid);
  }
  states.sort((a,b)=>a-b);report.performance={samples:20,median_ms:states[10],p95_ms:states[18],worker_pids:[...pids]};
  const capture=await call('screenshot',{max_width:1280,max_height:800});
  report.screenshot=JSON.parse(capture.content[0].text);
  const image=capture.content.find(c=>c.type==='image');
  await writeFile(path.join(ROOT,'.validation','deployed-desktop.png'),Buffer.from(image.data,'base64'));
  report.command=JSON.parse((await call('run_command',{command:"Write-Output 'production-verification-ok'",timeout_ms:5000})).content[0].text).exit_code===0;
  const tunnels=await checkTunnels({serverPid:report.health.pid});
  report.tunnels=tunnels.tunnels;
  report.ok=report.health.ok && report.command && tunnels.ok;
  if(!tunnels.ok)report.error=tunnels.error;
}catch(error){report.ok=false;report.error=error.message;}
await writeFile(path.join(ROOT,'.validation','deployed-report.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
process.exit(report.ok?0:1);
