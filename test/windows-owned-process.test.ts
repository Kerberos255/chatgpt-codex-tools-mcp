import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw e;
  }
}
async function eventually(check: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let tries=0; tries<65; tries++) {
    if (await check()) return;
    await delay(75);
  }
  assert.fail(message);
}
async function port(): Promise<number> {
  const finder = createServer().listen(0,"127.0.0.1");
  await once(finder,"listening");
  const address = finder.address();
  assert.ok(address && typeof address==="object");
  const done=once(finder,"close");
  finder.close();
  await done;
  return address.port;
}

test("Win32 owned exec: native console shutdown and forced service termination kill only managed trees", {skip: process.platform!=="win32",timeout:40_000}, async () => {
  const fixture = mkdtempSync(join(tmpdir(),"ctm-win-job-fixture-"));
  const serverFile=fileURLToPath(new URL("../dist/server.js",import.meta.url));
  const fixtureSource=fileURLToPath(new URL("./fixtures/win-console-job.cs",import.meta.url));
  const compiler=join(process.env.SystemRoot!,"Microsoft.NET","Framework","v4.0.30319","csc.exe");
  const harnessFile=join(fixture,"fixture.exe");
  const compilation=spawnSync(compiler,["/nologo","/out:"+harnessFile,fixtureSource],{encoding:"utf8",windowsHide:true});
  assert.equal(compilation.status,0,compilation.stderr+compilation.stdout);
  const unrelated=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{windowsHide:true,stdio:"ignore"});
  try {
    const childScript = join(fixture,"process.cjs");
    writeFileSync(childScript, [
      'const {spawn} = require("node:child_process");',
      'const args = process.argv.slice(2);',
      'const grand = spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], {windowsHide:true, detached:true, stdio:"ignore"});',
      'grand.unref();',
      'console.log(JSON.stringify({parent:process.pid,grand:grand.pid,args:args.slice(1)}));',
      'console.error("stderr-marker-猫");',
      'if(args[0]==="finite") process.exitCode=22; else setTimeout(()=>{},15000);',
    ].join("\n"));
    for (const mode of ["break","force"] as const) {
      const endpoint = "http://127.0.0.1:"+await port();
      const instance=spawn(harnessFile,[process.execPath,serverFile],{windowsHide:true,env:{
        ...process.env,CTM_CONFIG_PATH:join(fixture,"absent.json"),HOST:"127.0.0.1",
        PORT:new URL(endpoint).port,CTM_ALLOWED_ROOTS:fixture,CTM_ACCESS_MODE:"full",
        CTM_HTTP_GUARD:"",CTM_HTTP_ALLOWED_HOSTS:"",CTM_HTTP_ALLOWED_ORIGINS:"",
        CTM_WEB_TOOLS:"0",CTM_SQLITE_TOOLS:"0",CTM_SQLITE_ALLOWED_DBS:"",
        CTM_UI_INSPECT:"0",CTM_UI_ACT:"0",
      }});
      const exited=once(instance,"close");
      let flow="";
      let diag="";
      instance.stdout.on("data", c=>{flow+=c;});
      instance.stderr.on("data", c=>{diag+=c;});
      const makeClient=async ()=>{
        const client=new Client({name:"windows-owned-exec-fixture",version:"1"});
        await client.connect(new StreamableHTTPClientTransport(new URL(endpoint+"/mcp")));
        return client;
      };
      let client: Client|undefined;
      try {
        await eventually(async ()=> {try {return (await fetch(endpoint+"/healthz",{signal:AbortSignal.timeout(200)})).ok;} catch{return false;}},"private server ready: "+diag);
        client=await makeClient();
        const call=async (name: string,args: Record<string,unknown>)=>{
          const answer=await client!.callTool({name,arguments:args});
          assert.ok(!answer.isError,JSON.stringify(answer.content));
          return answer.structuredContent!;
        };
        const {workspaceId}=await call("open_workspace",{path:fixture});
        const args=['', 'cat-猫', 'two words', 'literal"quote', 'trailing\\', 'combined \\"猫\\', '&|<>'];
        const launch=async (kind: "live"|"finite") => {
          const started=await call("exec",{action:"start",workspaceId,command:"node",args:[childScript,kind,...args]});
          const read=await call("exec",{action:"read",processId:started.process_id,untilText:"stderr-marker-猫",waitMs:4500});
          assert.equal(read.matchedText,true,JSON.stringify(read));
          const output=await call("exec",{action:"read",processId:started.process_id,untilText:"\"parent\"",waitMs:4500});
          assert.equal(output.matchedText,true,JSON.stringify(output));
          const report=JSON.parse(String(output.stdout).trim()) as {parent:number;grand:number;args:string[]};
          assert.deepEqual(report.args,args);
          return {id:started.process_id,...report};
        };
        if (mode==="break") {
          const finite=await launch("finite");
          const finished=await call("exec",{action:"read",processId:finite.id,waitMs:5000});
          assert.equal(finished.running,false);
          assert.equal(finished.exitCode,22);
          await eventually(()=>!isAlive(finite.parent)&&!isAlive(finite.grand),"normal command exit left job members alive");
        }
        const proc=await launch("live");
        assert.ok(isAlive(proc.parent) && isAlive(proc.grand),"command and grandchild must both be running before shutdown");
        await client.close();
        client=await makeClient();
        assert.ok((await client.listTools()).tools.some(t=>t.name==="files"));
        assert.equal((await call("exec",{action:"read",processId:proc.id})).running,true,"reconnect must not terminate owned jobs");
        await client.close();
        client=undefined;
        instance.stdin.end(mode+"\n");
        const [fixtureExit]=await exited;
        assert.equal(fixtureExit,0,diag+" "+flow);
        assert.match(flow,new RegExp("exit="+(mode==="break"?"0":"91")));
        await eventually(()=>!isAlive(proc.parent)&&!isAlive(proc.grand),mode+" left a managed job member alive");
        assert.ok(unrelated.pid && isAlive(unrelated.pid),"unrelated process must survive "+mode);
      } finally {
        await client?.close().catch(()=>{});
        if (!instance.stdin.writableEnded) instance.stdin.end("force\n");
        await exited;
      }
    }
  } finally {
    unrelated.kill();
    rmSync(fixture,{recursive:true,force:true});
  }
});
