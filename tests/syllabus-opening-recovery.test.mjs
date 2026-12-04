import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {inPool,retryStep} from '../lib/rag/compile-pool.ts';
import {parseRetryAfterMs} from '../lib/http/retry-after.ts';

async function fixture(lessonResponse){
 const calls=[],states=[],stored=new Map();let stateIndex=0;
 const node={id:'concept',title:'Autonomic pharmacology',node_type:'concept',consolidated_notes:'Ganglia use acetylcholine at nicotinic receptors.'};
 const client={from:table=>{
  const query={select:()=>query,eq:()=>query,order:()=>query,
   maybeSingle:async()=>({data:{status:'ready',active_generation:1,expires_at:'2099-01-01'}}),
   range:async()=>({data:table==='syllabus_concept_nodes'?[node]:[]})};
  return query;
 }};
 const deps={inPool,retryStep,parseRetryAfterMs,isTeachable:()=>true,createClient:()=>client,
  useState:initial=>{const index=stateIndex++;states[index]=initial;return [initial,value=>{states[index]=typeof value==='function'?value(states[index]):value;}];},
  useRef:current=>({current}),useCallback:value=>value,useEffect:()=>{},useSyncExternalStore:(_subscribe,snapshot)=>snapshot(),
  identifyStudyDocumentFile:async file=>file,uploadStudyDocumentToSignedUrl:async()=>({error:null}),
  sessionStorage:{getItem:key=>stored.get(key),setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)},
  fetch:async(url,init)=>{
   const body=JSON.parse(init.body);calls.push({url,...body});
   if(url.endsWith('ingest-batch'))return Response.json(body.action==='prepare'?{syllabusId:'saved',uploads:[{documentId:'doc'}]}:{});
   if(body.action==='prepare')return Response.json({documents:[{id:'doc',indexed:true}],published:true});
   if(body.action==='lesson')return lessonResponse(calls.filter(call=>call.action==='lesson').length);
   throw new Error('Unexpected request '+body.action);
  },
 };
 const source=(await readFile(new URL('../hooks/useHybridStudyRAG.ts',import.meta.url),'utf8')).replace(/^import .*\n/gm,'');
 const key='__opening'+Math.random().toString(36).slice(2);globalThis[key]=deps;
 const mod=await import('data:text/javascript;base64,'+Buffer.from(`const {${Object.keys(deps).join(',')}}=globalThis['${key}'];\n`+stripTypeScriptTypes(source)).toString('base64'));
 delete globalThis[key];
 return{rag:mod.useHybridStudyRAG(),calls,states};
}
const file={name:'Pharm Notes.txt',size:300,type:'text/plain'};
test('a rejected opening retries from the indexed source without uploads or optional vector work',async()=>{
 const f=await fixture(attempt=>attempt===1?Response.json({error:'Explanation incomplete'},{status:503}):Response.json({teachingReady:true}));
 assert.equal(await f.rag.uploadAndCompile([file]),'saved');
 assert.equal(f.calls.filter(call=>call.action==='lesson').length,2);
 assert.equal(f.calls.filter(call=>call.url.endsWith('ingest-batch')&&call.action==='prepare').length,1);
 assert.ok(!f.calls.some(call=>['node','parse'].includes(call.action)));
 assert.ok(f.states.includes('ready'));
});
test('persistent failure stays resumable and never marks an unverified lesson ready',async()=>{
 const f=await fixture(()=>Response.json({error:'Explanation incomplete'},{status:503}));
 await assert.rejects(()=>f.rag.uploadAndCompile([file]),/Explanation incomplete/);
 assert.equal(f.calls.filter(call=>call.action==='lesson').length,2);
 assert.ok(f.states.includes('error'));
 assert.ok(!f.states.includes('ready'));
 assert.ok(f.states.includes('saved'));
});
test('provider retry-after prevents an immediate opening retry',async()=>{
 const f=await fixture(()=>Response.json({error:'Please resume shortly'},{status:503,headers:{'retry-after':'60'}}));
 await assert.rejects(()=>f.rag.uploadAndCompile([file]),/resume shortly/);
 assert.equal(f.calls.filter(call=>call.action==='lesson').length,1);
 assert.ok(!f.states.includes('ready'));
});
