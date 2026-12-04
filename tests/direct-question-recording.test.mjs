import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { chunkMedicalSpeech } from '../lib/voice/medical-speech.ts';
import { parseTeachingPacket } from '../lib/live-class/visual-protocol.ts';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
const packet={type:'TEACHING_PACKET',session_id:ids[0],syllabus_id:ids[1],concept_node_id:ids[2],state_version:2,title:'Inflammation',visual_cues:[{id:'cue',mode:'whiteboard',title:'Inflammation',spoken_text:'Local vessels become more permeable.',steps:['Vascular permeability'],citations:[]}]};
const runtimeText=(await readFile(new URL('../lib/voice/direct-class-runtime.ts',import.meta.url),'utf8')).replace(/^import .*\n/gm,'');
globalThis.__questionDeps={chunkMedicalSpeech,parseTeachingPacket};
const {DirectClassRuntime}=await import('data:text/javascript;base64,'+Buffer.from('const {chunkMedicalSpeech,parseTeachingPacket}=globalThis.__questionDeps;\n'+stripTypeScriptTypes(runtimeText)).toString('base64'));
delete globalThis.__questionDeps;
const hookText=(await readFile(new URL('../hooks/useDirectDeepgramClass.ts',import.meta.url),'utf8')).replace(/^import .*\n/gm,'');
async function setup(t,{permission}={}){
  const requests=[],states=[],effects=[],audio=[],captures=[];let stopped=0;
  const stream={getTracks:()=>[{stop:()=>stopped++}]};
  class AudioMock extends EventTarget {
    src='';paused=true;currentTime=0;duration=30;muted=false;
    constructor(){super();audio.push(this);}
    async play(){this.paused=false;queueMicrotask(()=>this.dispatchEvent(new Event('playing')));}
    pause(){this.paused=true;}
  }
  class RecorderMock extends EventTarget {
    static isTypeSupported(){return true;}
    mimeType='audio/webm';state='inactive';
    constructor(){super();captures.push(this);}
    start(){this.state='recording';}
    stop(){this.state='inactive';this.ondataavailable?.({data:new Blob(['recorded speech'],{type:this.mimeType})});this.dispatchEvent(new Event('stop'));}
  }
  t.mock.method(globalThis,'fetch',async(path,init)=>{
    const body=init.body instanceof FormData?init.body:JSON.parse(init.body);requests.push({path,body});
    if(path.endsWith('/speak'))return new Response(new Blob(['mp3'],{type:'audio/mpeg'}),{headers:{'content-type':'audio/mpeg'}});
    if(path.endsWith('/transcribe'))return Response.json({transcript:'Why does swelling occur?'});
    if(path.endsWith('/answer'))return Response.json({answer:'Fluid leaves the vessels and collects within the tissue.',notes:['Fluid accumulates'],citations:[]});
    return Response.json({state:{state_version:body.action==='bootstrap'?1:2,phase:body.action==='bootstrap'?'READY':'TEACHING_NODE',cursor:0,current_node_id:ids[2]},...(body.action==='start'?{packet}:{})});
  });
  const oldNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{mediaDevices:{getUserMedia:()=>permission??Promise.resolve(stream)}}});
  t.after(()=>Object.defineProperty(globalThis,'navigator',oldNavigator));
  const globals={Audio:globalThis.Audio,MediaRecorder:globalThis.MediaRecorder,window:globalThis.window,document:globalThis.document};
  Object.assign(globalThis,{Audio:AudioMock,MediaRecorder:RecorderMock,window:new EventTarget(),document:Object.assign(new EventTarget(),{hidden:false})});
  t.after(()=>Object.assign(globalThis,globals));
  globalThis.__recordingDeps={DirectClassRuntime,useRef:value=>({current:value}),useCallback:fn=>fn,useEffect:fn=>effects.push(fn),useState:value=>{let current=value;return[value,next=>{current=typeof next==='function'?next(current):next;states.push(current);}];}};
  const loaded=await import('data:text/javascript;base64,'+Buffer.from('const {DirectClassRuntime,useRef,useCallback,useEffect,useState}=globalThis.__recordingDeps;\n'+stripTypeScriptTypes(hookText)+'\n// '+Math.random()).toString('base64'));
  delete globalThis.__recordingDeps;
  const hook=loaded.useDirectDeepgramClass({sessionId:ids[0],syllabusId:ids[1],conversationId:null,courseName:'Pathology',pace:0.94,onVisual:()=>{},onTranscript:()=>{}});
  await hook.start({sessionId:ids[0],syllabusId:ids[1]});await tick();
  t.after(()=>hook.stop());
  return{hook,requests,states,audio,captures,stream,getStopped:()=>stopped};
}
test('holding records until release, sends one question, and resumes at a complete passage boundary',async t=>{
  const f=await setup(t);const first=f.audio[0];first.currentTime=4;
  await f.hook.hold(true);await tick();assert.equal(f.captures[0].state,'recording');
  assert.equal(f.requests.filter(r=>r.path.endsWith('/transcribe')).length,0);
  const actualNow=Date.now;t.mock.method(Date,'now',()=>actualNow()+500);
  const released=f.hook.hold(false);await tick();await tick();
  assert.equal(f.captures[0].state,'inactive');assert.equal(f.requests.filter(r=>r.path.endsWith('/transcribe')).length,1);
  assert.equal(f.requests.filter(r=>r.path.endsWith('/answer')).length,0);
  assert.ok(f.states.includes('Why does swelling occur?'));
  const confirmed=f.hook.askText('Which vessels leak?');await tick();await tick();
  assert.equal(f.requests.find(r=>r.path.endsWith('/answer')).body.question,'Which vessels leak?');
  first.dispatchEvent(new Event('ended'));await released;await confirmed;await tick();
  first.dispatchEvent(new Event('loadedmetadata'));assert.equal(first.currentTime,0);
  assert.equal(f.getStopped(),1);assert.equal(first.playbackRate,0.94);assert.ok(f.states.includes('listening'));assert.ok(f.states.includes('processing'));
});
test('pointer cancellation discards recorded audio and does not transcribe',async t=>{
  const f=await setup(t);await f.hook.hold(true);await f.hook.hold(false,true);await tick();
  assert.equal(f.requests.filter(r=>r.path.endsWith('/transcribe')).length,0);assert.equal(f.getStopped(),1);
});
test('release while microphone permission is pending never starts a late recording',async t=>{
  let allow;const permission=new Promise(resolve=>allow=resolve);const f=await setup(t,{permission});
  const pressed=f.hook.hold(true);const released=f.hook.hold(false);allow(f.stream);await pressed;await released;
  assert.equal(f.captures.length,0);assert.equal(f.requests.filter(r=>r.path.endsWith('/transcribe')).length,0);assert.equal(f.getStopped(),1);
});
