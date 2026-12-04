import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { chunkMedicalSpeech } from '../lib/voice/medical-speech.ts';
import { parseTeachingPacket } from '../lib/live-class/visual-protocol.ts';

const source = (await readFile(new URL('../lib/voice/direct-class-runtime.ts', import.meta.url), 'utf8')).replace(/^import .*\n/gm, '');
globalThis.__directRuntimeDeps = { chunkMedicalSpeech, parseTeachingPacket };
const { DirectClassRuntime } = await import('data:text/javascript;base64,' + Buffer.from('const {chunkMedicalSpeech,parseTeachingPacket}=globalThis.__directRuntimeDeps;\n' + stripTypeScriptTypes(source)).toString('base64'));
delete globalThis.__directRuntimeDeps;
const ids = ['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
const tick = () => new Promise(resolve => setImmediate(resolve));
const state = (version=2, cursor=0, phase='TEACHING_NODE') => ({ state_version: version, cursor, phase, current_node_id: ids[2] });
const packet = (segment=0, total=1) => ({ type:'TEACHING_PACKET',session_id:ids[0],syllabus_id:ids[1],concept_node_id:ids[2],state_version:2,title:'Inflammation',segment_index:segment,segment_count:total,
  visual_cues:[0,1].map(i=>({id:'cue-'+segment+'-'+i,mode:'whiteboard',title:'Inflammation',spoken_text:`Explanation ${segment}, teaching point ${i}.`,steps:['Point '+i],citations:[]})) });
function fixture(requestOverride, extraDeps={}) {
  const requests=[], audio=[], visuals=[], transcripts=[], errors=[];
  let finish;
  const runtime = new DirectClassRuntime({
    request: async body => { requests.push(body); if(requestOverride) { const value=await requestOverride(body);if(value)return value; }
      return body.action==='bootstrap'?{state:state(1,0,'READY')} : body.action==='start'?{state:state(),packet:packet()} : {state:state(3,1,'COMPLETED')}; },
    play: (text,key,signal,onStarted) => new Promise((resolve,reject)=>{audio.push({text,key,signal});finish=resolve;onStarted?.();
      signal.addEventListener('abort',()=>reject(new DOMException('Paused','AbortError')),{once:true});}),
    onVisual:(cue,index)=>visuals.push({cue,index}), onTranscript:(role,text)=>transcripts.push({role,text}), onError:error=>errors.push(error), ...extraDeps,
  });
  return {runtime,requests,audio,visuals,transcripts,errors,finish:()=>finish()};
}
test('entry resolves while audio continues; each completed cue advances once', async()=>{
  const f=fixture();await f.runtime.start(ids[0],ids[1]);assert.equal(f.audio.length,1);
  f.finish();await tick();assert.equal(f.audio.length,2);assert.equal(f.visuals.at(-1).index,1);
  f.finish();await f.runtime.idle();assert.equal(f.requests.filter(r=>r.action==='next').length,1);
  assert.equal(f.runtime.state.phase,'COMPLETED');assert.equal(f.transcripts.length,2);f.runtime.stop();
});
test('a question aborts lesson speech, speaks an answer alone, restores the same passage and resumes', async()=>{
  const f=fixture();await f.runtime.start(ids[0],ids[1]);const original=f.audio[0].key;
  f.runtime.interrupt();await f.runtime.idle();assert.ok(f.audio[0].signal.aborted);assert.deepEqual(f.runtime.position,{cue:0,chunk:0});
  const answer=f.runtime.answer('Why?',async()=>({answer:'Because the local vessels become more permeable.',notes:['Permeability increases'],citations:[]}));
  await tick();assert.equal(f.visuals.at(-1).cue.mode,'whiteboard_scratchpad');assert.match(f.audio.at(-1).key,/:answer:/);
  f.finish();await answer;await tick();assert.equal(f.audio.at(-1).key,original);assert.equal(f.visuals.at(-1).cue.mode,'whiteboard');
  assert.deepEqual(f.requests.map(r=>r.action),['bootstrap','start']);assert.equal(f.errors.length,0);f.runtime.stop();await f.runtime.idle();
});
test('pause and resume keep the current chunk; cancellation never advances the lesson', async()=>{
  const f=fixture();await f.runtime.start(ids[0],ids[1]);const key=f.audio[0].key;f.runtime.pause();await f.runtime.idle();
  assert.equal(f.audio.length,1);f.runtime.resume();await tick();assert.equal(f.audio.at(-1).key,key);
  assert.equal(f.errors.length,0);assert.equal(f.runtime.position.cue,0);f.runtime.stop();await f.runtime.idle();
});
test('failure preparing a later segment preserves delivered progress for a bounded explicit retry', async()=>{
  let attempt=0;
  const f=fixture(body=>{if(body.action==='start')return {state:state(),packet:packet(0,2)};if(body.action==='segment') { if(++attempt===1)throw new Error('Provider busy');return {state:state(),packet:packet(1,2)}; }});
  await f.runtime.start(ids[0],ids[1]);f.finish();await tick();f.finish();await f.runtime.idle();
  assert.equal(f.errors[0],'Provider busy');assert.equal(attempt,1);assert.equal(f.runtime.position.cue,2);
  f.runtime.resume();await tick();assert.equal(attempt,2);assert.equal(f.runtime.packet.segment_index,1);assert.match(f.audio.at(-1).text,/Explanation 1/);
  f.runtime.stop();await f.runtime.idle();
});
test('pause during a server transition adopts the returned state without starting a parallel loop', async()=>{
  let deliverNext;const gate=new Promise(resolve=>deliverNext=resolve);
  const f=fixture(async body=>{if(body.action==='next') {await gate;return {state:state(3,1),packet:{...packet(),state_version:3}};}});
  await f.runtime.start(ids[0],ids[1]);f.finish();await tick();f.finish();await tick();
  f.runtime.pause();deliverNext();await f.runtime.idle();assert.equal(f.audio.length,2);assert.equal(f.runtime.state.state_version,3);
  f.runtime.resume();await tick();assert.equal(f.audio.length,3);f.runtime.stop();await f.runtime.idle();
});
test('ending during startup discards a late response and never starts audio', async()=>{
  let release;const gate=new Promise(resolve=>release=resolve);
  const f=fixture(async body=>{if(body.action==='bootstrap'){await gate;return {state:state(1,0,'READY')};}});
  const start=f.runtime.start(ids[0],ids[1]);await tick();f.runtime.stop();release();await start;
  assert.equal(f.audio.length,0);assert.equal(f.requests.length,1);
});
test('an answer failure releases the interruption and continues the saved lesson', async()=>{
  const f=fixture();await f.runtime.start(ids[0],ids[1]);
  await assert.rejects(f.runtime.answer('Why?',async()=>{throw new Error('Unavailable');}),/Unavailable/);await tick();
  assert.equal(f.audio.length,2);assert.equal(f.audio[0].key,f.audio[1].key);assert.equal(f.requests.length,2);
  f.runtime.stop();await f.runtime.idle();
});

test('one-segment lookahead starts during speech, is reused, and never advances the delivered cursor early', async()=>{
 const f=fixture(body=>{if(body.action==='start')return {state:state(),packet:packet(0,2)};if(body.action==='segment')return {state:state(),packet:packet(1,2)};if(body.action==='prepare_next')return {state:state()};},{prepareAhead:true});
 await f.runtime.start(ids[0],ids[1],'course');await tick();
 assert.equal(f.requests[0].sourceMode,'course');assert.equal(f.requests.filter(r=>r.action==='segment').length,1);assert.equal(f.runtime.packet.segment_index,0);
 f.finish();await tick();f.finish();await tick();
 assert.equal(f.runtime.packet.segment_index,1);assert.equal(f.requests.filter(r=>r.action==='segment').length,1);assert.equal(f.requests.filter(r=>r.action==='prepare_next').length,1);
 f.runtime.stop();await f.runtime.idle();
});
test('answer voice finishes before its contextual bridge and the interrupted passage resumes',async()=>{
 const f=fixture();await f.runtime.start(ids[0],ids[1]);
 const answer=f.runtime.answer('Why?',async()=>({answer:'Because fluid escapes through endothelial gaps in the local vessels.',notes:['Fluid leaves the vessels.'],citations:[],resumeBridge:'That movement of fluid connects directly to the swelling we were explaining.'}));
 await tick();assert.match(f.audio.at(-1).key,/:answer:/);f.finish();await tick();assert.match(f.audio.at(-1).key,/:bridge:/);f.finish();await answer;await tick();assert.equal(f.audio.at(-1).key,f.audio[0].key);
 f.runtime.stop();await f.runtime.idle();
});
test('a fresh interruption cancels an answer without resuming over the microphone',async()=>{
 const f=fixture();await f.runtime.start(ids[0],ids[1]);f.runtime.interrupt();await f.runtime.idle();
 const answer=f.runtime.answer('Explain again?',async()=>({answer:'A clarification.',notes:['Clarification'],citations:[]}));
 await tick();f.runtime.interrupt();await assert.rejects(answer,/Paused/);await tick();
 assert.ok(f.audio.at(-1).signal.aborted);assert.equal(f.audio.length,2);f.runtime.stop();
});
