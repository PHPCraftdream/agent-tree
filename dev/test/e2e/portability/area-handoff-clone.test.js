import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const assets = fileURLToPath(new URL('../../../../skills/agent-new/assets/', import.meta.url));
const busyCodes = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const cleanupPause = new Int32Array(new SharedArrayBuffer(4));

// Built from ordinary string lines: embedded backend source has no host-template interpolation.
function fakeBackend(backendName) {
  return [
    "import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';",
    "import { dirname, join, relative, resolve, sep } from 'node:path';",
    "import { spawnSync } from 'node:child_process';",
    `export const name = ${JSON.stringify(backendName)};`,
    "export const permissionModel = 'sandbox';",
    "export const policyKeys = ['agent_engine','agent_push','initiative'];",
    "export const policyEnforced = ['agent_engine','agent_push'];",
    'export const envKeys = [];',
    'export function timeoutMs(){return 10000;}',
    'export function validateOpts(){}',
    'function markdownFiles(dir){',
    ' const out=[]; if(!existsSync(dir))return out;',
    ' for(const e of readdirSync(dir,{withFileTypes:true})){const p=join(dir,e.name);if(e.isDirectory())out.push(...markdownFiles(p));else if(e.isFile()&&e.name.endsWith(".md"))out.push(p);}',
    ' return out;',
    '}',
    'function noteFact(text){return (text.match(/Evidence token: ([A-Z0-9_]+)/)||[])[1]||null;}',
    'function fromCurrentCell(cwd){',
    ' const rows=markdownFiles(join(cwd,"notes")).map(p=>readFileSync(p,"utf8")).filter(t=>noteFact(t));',
    ' return rows.length===1?rows[0]:"";',
    '}',
    'function fromFirstTask(cwd,message){',
    ' const m=(message.match(/- notes\\/(\\.handoff\\/[^ ]+\\.md) \\(/)||[])[1];',
    ' return m&&existsSync(join(cwd,"notes",m))?readFileSync(join(cwd,"notes",m),"utf8"):"";',
    '}',
    'function fromOwnerMap(agentsRootAbs,cwd){',
    ' const address=relative(agentsRootAbs,cwd).split(sep).filter(Boolean); const parent=address.slice(0,-1);',
    ' const maps=markdownFiles(join(agentsRootAbs,...parent,"notes","area-handoffs"));',
    ' for(const map of maps){const bytes=readFileSync(map,"utf8");const href=(bytes.match(/^Specialist: \\[[^\\]]+\\]\\(([^)]+)\\)/m)||[])[1];if(!href)continue;',
    '  const dir=resolve(dirname(map),href);const rel=relative(agentsRootAbs,dir);if(rel===".."||rel.startsWith(".."+sep)||resolve(agentsRootAbs,rel)!==dir)continue;',
    '  const rows=markdownFiles(dir).map(p=>readFileSync(p,"utf8")).filter(t=>noteFact(t));if(rows.length===1)return rows[0];',
    ' } return "";',
    '}',
    'function cliEnv(caller){',
    ' const env={};for(const k of ["HOME","USERPROFILE","XDG_CONFIG_HOME","TMPDIR","TMP","TEMP","PATH","PATHEXT","SystemRoot","WINDIR","ComSpec","GIT_CONFIG_NOSYSTEM","GIT_CONFIG_GLOBAL","GIT_TERMINAL_PROMPT","AT39_ENGINE","AT39_PROJECT","AT39_AGENTS","AT39_OPERATION"])if(process.env[k]!==undefined)env[k]=process.env[k];',
    ' env.AGENT_TREE_CALLER=caller;return env;',
    '}',
    'export function call({message,cwd,agentsRootAbs,resumeSessionId}){',
    ' const text=String(message);const log=process.env.AT39_CALLS;',
    ' let context="";',
    ' if(text.includes("AT39_HANDOFF_FIRST_TASK"))context=fromFirstTask(cwd,text);',
    ' else if(text.includes("AT39_CLONE_QUESTION")&&name==="fake-b")context=fromOwnerMap(agentsRootAbs,cwd);',
    ' else context=fromCurrentCell(cwd);',
    ' const fact=noteFact(context);const sessionId=name+"-"+cwd.replace(/[^A-Za-z0-9_-]/g,"_");',
    ' if(log)appendFileSync(log,JSON.stringify({backend:name,message:text,observedFact:fact,resumeSessionId:resumeSessionId??null,sessionId,cwd})+"\\n");',
    ' if(text.includes("AT39_PARENT_INITIATIVE")){',
    '  if(name!=="fake-a")return {isError:true,result:"handoff initiation must use A"};',
    '  const args=[process.env.AT39_ENGINE,"delegate","area","root/lead/specialist","--handoff","--operation",process.env.AT39_OPERATION,"--topic","Timeout rule","--overview","Owns timeout behavior.","--boundaries","Timeout behavior only","--notes","selected.md","--role","Timeout specialist","--cwd",process.env.AT39_PROJECT,"--agents-root",process.env.AT39_AGENTS];',
    '  const out=spawnSync(process.execPath,args,{cwd:process.env.AT39_PROJECT,env:cliEnv("root/lead"),input:"AT39_HANDOFF_FIRST_TASK accept the selected note. AT39_PRIVATE_PROMPT_CANARY\\n",encoding:"utf8",windowsHide:true});',
    '  if(out.status!==5)return {isError:true,result:"delegate area handoff did not return pending exit 5: "+out.stderr};',
    '  return {isError:false,result:"Parent initiated handoff request",sessionId,costUsd:0,costAvailable:true};',
    ' }',
    ' if(text.includes("AT39_HANDOFF_FIRST_TASK")){',
    '  if(name!=="fake-a")return {isError:true,result:"first task must use A"};',
    '  const mapRoot=join(agentsRootAbs,"root","lead","notes","area-handoffs");',
    '  if(!fact||!text.includes("notes/.handoff/"))return {isError:true,result:"first task lacks selected note evidence"};',
    '  if(markdownFiles(join(cwd,"notes")).filter(p=>noteFact(readFileSync(p,"utf8"))).length!==1)return {isError:true,result:"recipient has extra fact note"};',
    '  if(markdownFiles(mapRoot).length)return {isError:true,result:"owner map appeared before task succeeded"};',
    '  const args=[process.env.AT39_ENGINE,"area","handoff","accept",process.env.AT39_OPERATION,"--cwd",process.env.AT39_PROJECT,"--agents-root",process.env.AT39_AGENTS];',
    '  const out=spawnSync(process.execPath,args,{cwd:process.env.AT39_PROJECT,env:cliEnv("root/lead/specialist"),encoding:"utf8",windowsHide:true});',
    '  if(out.status!==0)return {isError:true,result:"recipient acceptance failed: "+out.stderr};',
    '  if(markdownFiles(mapRoot).length)return {isError:true,result:"map appeared before first-task success"};',
    '  return {isError:false,result:"FIRST_TASK_OK",sessionId,costUsd:0,costAvailable:true};',
    ' }',
    ' if(text.includes("AT39_ROUTE")){if(name!=="fake-a"||!fact)return {isError:true,result:"selected handoff note unavailable to fake A"};return {isError:false,result:"Selected-note fact: "+fact,sessionId,costUsd:0,costAvailable:true};}',
    ' const aAnswer=(text.match(/Answer from specialist: Selected-note fact: ([A-Z0-9_]+)/)||[])[1];',
    ' if(aAnswer)return {isError:false,result:"Selected-note fact: "+aAnswer,sessionId,costUsd:0,costAvailable:true};',
    ' if(text.includes("AT39_CLONE_QUESTION")){if(name!=="fake-b"||!fact)return {isError:true,result:"selected clone copy was not read"};return {isError:false,result:"Restored note fact: "+fact,sessionId,costUsd:0,costAvailable:true};}',
    ' const bAnswer=(text.match(/Answer from specialist: Restored note fact: ([A-Z0-9_]+)/)||[])[1];',
    ' if(bAnswer&&name==="fake-b")return {isError:false,result:"Parent relayed selected-note fact: "+bAnswer,sessionId,costUsd:0,costAvailable:true};',

    ' return {isError:false,result:"FAKE_OK",sessionId,costUsd:0,costAvailable:true};',
    '}',
  ].join('\n');
}
const claudeFailClosed = [
  "export const name='claude';", "export const permissionModel='sandbox';",
  "export const policyKeys=['agent_engine','agent_push','initiative'];", "export const policyEnforced=['agent_engine','agent_push'];",
  'export const envKeys=[];', 'export function timeoutMs(){return 10000;}', 'export function validateOpts(){}',
  "export function call(){return {isError:true,result:'AT39 fail-closed default backend; network calls prohibited'};}",
].join('\n');
function isolatedEnv(base, extra = {}) {
  const env={HOME:join(base,'home'),USERPROFILE:join(base,'home'),XDG_CONFIG_HOME:join(base,'home','.config'),
    TMPDIR:join(base,'tmp'),TMP:join(base,'tmp'),TEMP:join(base,'tmp'),GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:join(base,'git-home','config'),GIT_TERMINAL_PROMPT:'0'};
  for(const name of process.platform==='win32'?['PATH','PATHEXT','SystemRoot','WINDIR','ComSpec']:['PATH']) {
    const key=Object.keys(process.env).find(candidate=>candidate.toLowerCase()===name.toLowerCase());if(key)env[key]=process.env[key];
  }
  return {...env,...extra};
}
function git(cwd,args,env) {
  const out=spawnSync('git',['-c','user.name=Agent Tree test','-c','user.email=at39@example.invalid','-c','commit.gpgsign=false',...args],{cwd,env,encoding:'utf8',windowsHide:true});
  assert.equal(out.status,0,`git ${args.join(' ')}\n${out.stderr}`);return out.stdout.trim();
}
function withPaths(args,cwd,agents) {
  const argv=[...args];if(!argv.includes('--cwd'))argv.push('--cwd',cwd);if(!argv.includes('--agents-root'))argv.push('--agents-root',agents);return argv;
}
function setup() {
  const base=mkdtempSync(join(tmpdir(),'agent-tree-at39-'));
  const project=join(base,'project'),agents=join(project,'.agents'),engine=join(base,'engine');
  for(const dir of [project,join(base,'home'),join(base,'tmp'),join(base,'git-home')])mkdirSync(dir,{recursive:true});
  writeFileSync(join(base,'git-home','config'),'');cpSync(assets,engine,{recursive:true});
  writeFileSync(join(engine,'backends','claude.js'),claudeFailClosed);
  writeFileSync(join(engine,'backends','fake-a.js'),fakeBackend('fake-a'));
  writeFileSync(join(engine,'backends','fake-b.js'),fakeBackend('fake-b'));
  writeFileSync(join(project,'.gitignore'),'.agents/_meta/*\n!.agents/_meta/config.json\n.codex/\n');
  const aLog=join(base,'backend-a-calls.jsonl');
  const run=(args,{caller,input='',cwd=project,agentsRoot=agents,log=aLog}={})=>{
    const env=isolatedEnv(base,{AT39_CALLS:log,AT39_ENGINE:join(engine,'agent-tree.js'),AT39_PROJECT:cwd,AT39_AGENTS:agentsRoot,AT39_OPERATION:'39000000-0000-4000-8000-000000000039'});
    if(caller)env.AGENT_TREE_CALLER=caller;
    return spawnSync(process.execPath,[join(engine,'agent-tree.js'),...withPaths(args,cwd,agentsRoot)],{cwd,env,input,encoding:'utf8',windowsHide:true});
  };
  return {base,project,agents,engine,aLog,run};
}
function ok(out,status=0){assert.equal(out.status,status,`${out.stdout}\n${out.stderr}`);return out;}
function markdownFiles(dir){
  if(!existsSync(dir))return[];
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{const p=join(dir,entry.name);return entry.isDirectory()?markdownFiles(p):entry.isFile()&&entry.name.endsWith('.md')?[p]:[];});
}
function clean(base){try{rmSync(base,{recursive:true,force:true});}catch(error){if(!busyCodes.has(error.code))throw error;Atomics.wait(cleanupPause,0,0,100);rmSync(base,{recursive:true,force:true});}}

test('real CLI handoff routes through a specialist and restores selected memory from an isolated clone',t=>{
  const {base,project,agents,engine,aLog,run}=setup();t.after(()=>clean(base));
  const operation='39000000-0000-4000-8000-000000000039';
  ok(run(['new','root','--role','Owner','--backend','fake-a','--model','fixture','--depth-max','4','--fanout-max','6','--budget','100']));
  ok(run(['new','root/lead','--role','Senior','--backend','fake-a','--model','fixture']));
  const source=join(agents,'root','lead','notes','selected.md');
  const original='## Selected timeout rule\nTimeout is 37 seconds. Evidence token: AT39_SECRET_FACT.\n';
  writeFileSync(source,original);writeFileSync(join(agents,'root','lead','notes','unselected.md'),'Decoy token: AT39_DECOY_FACT.\n');
  ok(run(['config','set','--cell-commits','off','--prompt-retention','local']));
  const started=ok(run(['send','root/lead'],{input:'AT39_PARENT_INITIATIVE resolve this timeout problem by requesting a specialist.\n'}));
  assert.match(started.stdout,/Parent initiated handoff request/);
  const canary='AT39_PRIVATE_PROMPT_CANARY';
  assert.ok(markdownFiles(join(agents,'_meta','root','lead','prompt-journal')).some(p=>readFileSync(p,'utf8').includes(canary)),'parent-triggered first-task canary persisted privately');
  const ownerMap=join(agents,'root','lead','notes','area-handoffs',operation+'.md');
  assert.equal(existsSync(join(agents,'root','lead','specialist')),false);
  assert.equal(existsSync(ownerMap),false,'owner map unavailable before accepted successful first task');
  ok(run(['area','approve','root/lead/specialist','--handoff',operation],{caller:'root'}));
  assert.equal(existsSync(ownerMap),true);
  const selectedCopy=join(agents,'root','lead','specialist','notes','.handoff',operation,'selected.md');
  assert.deepEqual(readFileSync(selectedCopy,'utf8'),original);
  assert.equal(existsSync(join(dirname(selectedCopy),'unselected.md')),false);
  ok(run(['area','handoff','accept',operation],{caller:'root/lead/specialist'}));
  const ownerBytes=readFileSync(ownerMap,'utf8');
  const address=ownerBytes.match(/^Specialist: \[([^\]]+)\]\(/m)?.[1];assert.equal(address,'root/lead/specialist');
  const retryCount=readFileSync(aLog,'utf8').trim().split(/\r?\n/).length;
  ok(run(['area','approve','root/lead/specialist','--handoff',operation],{caller:'root'}));
  assert.equal(readFileSync(aLog,'utf8').trim().split(/\r?\n/).length,retryCount,'completed retry does not repeat backend actions');
  const liveRoute=ok(run(['relay','root/lead','--to','specialist'],{input:'AT39_ROUTE What timeout rule applies?\n'}));
  assert.match(liveRoute.stdout,/Selected-note fact: AT39_SECRET_FACT/);

  ok(run(['profile','export','--apply','--agents-root',agents,'--confirm-root',agents]));
  const gitEnv=isolatedEnv(base);
  git(project,['init','-q'],gitEnv);git(project,['add','-A'],gitEnv);git(project,['commit','-q','-m','portable handoff'],gitEnv);
  assert.doesNotMatch(git(project,['log','--all','-p','--','.agents/'],gitEnv),new RegExp(canary));
  const absent=spawnSync('git',['-c','user.name=Agent Tree test','-c','user.email=at39@example.test','-c','commit.gpgsign=false','grep','--cached','-n',canary,'--'],{cwd:project,env:gitEnv,encoding:'utf8',windowsHide:true});
  assert.equal(absent.status,1);assert.equal(absent.stdout,'');assert.equal(absent.stderr,'');
  const clone=join(base,'restored-clone');git(base,['clone','--no-hardlinks','--quiet',project,clone],gitEnv);
  const cloneAgents=join(clone,'.agents'),cloneMap=join(cloneAgents,'root','lead','notes','area-handoffs',operation+'.md');
  assert.deepEqual(readdirSync(join(cloneAgents,'_meta')).sort(),['config.json'],'a clean clone carries only the tracked format fence under _meta');assert.equal(existsSync(join(clone,'.codex')),false);
  assert.deepEqual(readFileSync(cloneMap,'utf8'),ownerBytes);
  const cloneAddress=readFileSync(cloneMap,'utf8').match(/^Specialist: \[([^\]]+)\]\(/m)?.[1];assert.equal(cloneAddress,address);
  const link=readFileSync(cloneMap,'utf8').match(/^Specialist: \[[^\]]+\]\(([^)]+)\)/m)?.[1];assert.ok(link);
  const selectedDir=resolve(dirname(cloneMap),link);
  assert.ok(relative(cloneAgents,selectedDir).startsWith(`root${sep}lead${sep}specialist${sep}notes`),'owner-map link resolves inside clone specialist cell');
  const cloneNote=join(selectedDir,'selected.md');assert.deepEqual(readFileSync(cloneNote,'utf8'),original);
  assert.deepEqual(readFileSync(source,'utf8'),original,'original note unchanged before source isolation');
  rmSync(project,{recursive:true,force:true});assert.equal(existsSync(project),false,'source repository and private storage removed before clone work');

  const bLog=join(base,'backend-b-clone-only.jsonl');
  const cloneRun=(args,options={})=>run(args,{cwd:clone,agentsRoot:cloneAgents,log:bLog,input:options.input||'',caller:options.caller});
  ok(cloneRun(['profile','restore','--apply','--agents-root',cloneAgents,'--confirm-root',cloneAgents]));
  for(const who of ['root/lead','root/lead/specialist']){
    ok(cloneRun(['profile','configure',who,'--backend','fake-b','--model','fixture-b','--depth-max','4','--fanout-max','6','--budget','100']));
    ok(cloneRun(['session','new',who,'main','--memory']));
  }
  const bRows=()=>readFileSync(bLog,'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const starts=bRows().filter(row=>row.message.includes('brand-new session'));
  const specialistStart=starts.find(row=>row.message.includes('of "root/lead/specialist"'));
  const parentStart=starts.find(row=>row.message.includes('of "root/lead"'));
  assert.equal(starts.length,2);assert.equal(specialistStart.resumeSessionId,null);assert.equal(parentStart.resumeSessionId,null);
  const clonedAddress=readFileSync(cloneMap,'utf8').match(/^Specialist: \[([^\]]+)\]\(/m)?.[1];
  const shortName=clonedAddress.slice(clonedAddress.lastIndexOf('/')+1);
  const question='AT39_CLONE_QUESTION What timeout value governs this behavior?';
  const routed=ok(cloneRun(['relay','root/lead','--to',shortName,'--session','main'],{input:question}));
  assert.match(routed.stdout,/Parent relayed selected-note fact: AT39_SECRET_FACT/);
  const childCall=bRows().find(row=>row.cwd===join(cloneAgents,'root','lead','specialist')&&row.message.includes('AT39_CLONE_QUESTION'));
  const parentCall=bRows().find(row=>row.cwd===join(cloneAgents,'root','lead')&&row.message.includes('Answer from specialist: Restored note fact:'));
  assert.equal(childCall.observedFact,'AT39_SECRET_FACT');assert.equal(childCall.resumeSessionId,specialistStart.sessionId);
  assert.equal(childCall.message.includes('AT39_SECRET_FACT'),false);assert.ok(childCall.message.includes(question));
  assert.match(parentCall.message,/Restored note fact: AT39_SECRET_FACT/);assert.equal(parentCall.resumeSessionId,parentStart.sessionId);
  assert.ok(bRows().every(row=>row.backend==='fake-b'&&row.cwd.startsWith(cloneAgents)));
  assert.doesNotMatch(readFileSync(bLog,'utf8'),/AT39_PARENT_INITIATIVE|AT39_HANDOFF_FIRST_TASK|AT39_PRIVATE_PROMPT_CANARY|AT39_ROUTE/);
  assert.deepEqual(readFileSync(cloneNote,'utf8'),original,'clone note preserves source bytes without source storage');
});
