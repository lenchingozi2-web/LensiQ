import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {stripTypeScriptTypes} from 'node:module';
import {medicalSpeech,prosodicSpeech,speechSentences,chunkMedicalSpeech} from '../lib/voice/medical-speech.ts';
import {parseTeachingPacket} from '../lib/live-class/visual-protocol.ts';
const read=path=>readFile(new URL(path,import.meta.url),'utf8');
async function load(path,deps={}){
 const source=(await readFile(new URL(path,import.meta.url),'utf8')).replace(/^import .*\n/gm,'');
 const key='__refine'+Math.random().toString(36).slice(2);globalThis[key]=deps;
 const result=await import('data:text/javascript;base64,'+Buffer.from(`const {${Object.keys(deps).join(',')}}=globalThis['${key}'];\n`+stripTypeScriptTypes(source)).toString('base64'));delete globalThis[key];return result;
}
test('speech pauses preserve decimal doses, abbreviations, question marks and deliberate ellipses',()=>{
 const text='Dr. Ngozi explains 1.5 mg. Why? Cells adapt... Then they recover.';
 assert.deepEqual(speechSentences(text),['Dr. Ngozi explains 1.5 mg.','Why?','Cells adapt...','Then they recover.']);
 const spoken=prosodicSpeech(text);assert.match(spoken,/1\.5 milligrams\. \.\.\. Why\? \.\.\. Cells adapt\.\.\. Then/);
 assert.doesNotMatch(spoken,/\.\.\. \.\.\./);assert.match(medicalSpeech('Wait… then continue.'),/Wait\.\.\./);
 const sentence='A single causal sentence '+ 'with a coherent mechanism '.repeat(25)+'ends here.';
 assert.deepEqual(chunkMedicalSpeech(sentence),[sentence]);
});
test('wrapped PDF sentences join only within the same cited page and retain independent bullets',async()=>{
 const {stitchWrappedFacts}=await load('../lib/rag/ingestor.ts');
 const fact=text=>({text,documentId:'d',sourceFile:'Lecture.pdf',pageNumber:3});
 const source=[fact('Endothelial gaps allow protein-rich fluid to escape from the circulation into'),fact('the surrounding tissue, producing inflammatory oedema.'),fact('• Independent bullet'),{...fact('another page must remain separate'),pageNumber:4}];
 const output=stitchWrappedFacts(source);assert.equal(output.length,3);assert.match(output[0].text,/into the surrounding/);assert.equal(source[0].text.endsWith('into'),true);assert.equal(output[0].pageNumber,3);
});
test('embedded PDF images and uploaded PPTX slide images become page-indexed teaching visuals',async()=>{
 const {extractSlideVisuals}=await import('../lib/curriculum/extract-slide-visuals.ts');
 const sharp=(await import('sharp')).default,JSZip=(await import('jszip')).default;
 const pdf=await readFile(new URL('./fixtures/embedded-lecture-image.pdf',import.meta.url));
 const pdfImages=await extractSlideVisuals(pdf,'embedded-lecture-image.pdf');
 assert.equal(pdfImages.length,1);assert.equal(pdfImages[0].pageNumber,1);assert.equal(pdfImages[0].contentType,'image/webp');
 assert.deepEqual(await sharp(pdfImages[0].buffer).metadata().then(({width,height,format})=>({width,height,format})),{width:360,height:240,format:'webp'});
 const repeatedPdf=await readFile(new URL('./fixtures/repeated-image.pdf',import.meta.url));
 const repeatedImages=await extractSlideVisuals(repeatedPdf,'repeated-image.pdf');
 assert.equal(repeatedImages.length,1);assert.equal(repeatedImages[0].pageNumber,1);assert.equal(repeatedImages[0].imageNumber,1);
 const png=await sharp({create:{width:300,height:180,channels:3,background:{r:35,g:125,b:165}}}).png().toBuffer();
 const svg=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="220"><rect width="360" height="220" fill="#1e5580"/><path d="M30 110h280" stroke="#fff" stroke-width="12"/></svg>');
 const deck=new JSZip();
 deck.file('ppt/presentation.xml','<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="1" r:id="rId1"/></p:sldIdLst></p:presentation>');
 deck.file('ppt/_rels/presentation.xml.rels','<Relationships><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>');
 deck.file('ppt/slides/slide1.xml','<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="r"><a:blip r:embed="rIdPicture"/><a:blip r:embed="rIdSecond"/><a:blip r:embed="rIdSvg"/></p:sld>');
 deck.file('ppt/slides/_rels/slide1.xml.rels','<Relationships><Relationship Id="rIdPicture" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/diagram.png"/><Relationship Id="rIdSecond" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/diagram2.png"/><Relationship Id="rIdSvg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/diagram.svg"/></Relationships>');
 deck.file('ppt/media/diagram.png',png);
 deck.file('ppt/media/diagram2.png',await sharp({create:{width:260,height:180,channels:3,background:{r:180,g:125,b:35}}}).png().toBuffer());
 deck.file('ppt/media/diagram.svg',svg);
 const pptx=await extractSlideVisuals(await deck.generateAsync({type:'nodebuffer'}),'lecture.pptx');
 assert.equal(pptx.length,3);assert.deepEqual(pptx.map(({pageNumber,imageNumber})=>({pageNumber,imageNumber})),[{pageNumber:1,imageNumber:1},{pageNumber:1,imageNumber:2},{pageNumber:1,imageNumber:3}]);assert.ok(pptx.every(image=>image.contentType==='image/webp'));
});
test('teaching cues validate and retain a bounded HTTPS gallery of uploaded slide images',()=>{
 const id='image-gallery',urls=['https://storage.example/one.webp?token=one','https://storage.example/two.webp?token=two'];
 const cue=parseTeachingPacket({type:'TEACHING_PACKET',session_id:'11111111-1111-4111-8111-111111111111',syllabus_id:'22222222-2222-4222-8222-222222222222',state_version:1,concept_node_id:'33333333-3333-4333-8333-333333333333',title:'Lecture images',visual_cues:[{id,mode:'source_diagram',title:'Lecture page',spoken_text:'Compare these images.',steps:[],asset_url:urls[0],asset_urls:urls,citations:[]}]}).visual_cues[0];
 assert.deepEqual(cue.asset_urls,urls);assert.throws(()=>parseTeachingPacket({type:'TEACHING_PACKET',session_id:'11111111-1111-4111-8111-111111111111',syllabus_id:'22222222-2222-4222-8222-222222222222',state_version:1,concept_node_id:'33333333-3333-4333-8333-333333333333',title:'Unsafe',visual_cues:[{id,mode:'source_diagram',title:'bad',spoken_text:'bad',steps:[],asset_urls:['javascript:alert(1)'],citations:[]}]}),/Unsafe visual asset URL/);
});
test('verified relevant 3D models take priority over competing simulation presets',async()=>{
 const assets=await load('../lib/voice/live-class-visuals.ts');
 const catalog=(await load('../lib/voice/live-class-model-catalog.ts',assets)).LIVE_CLASS_MODEL_CATALOG;
 const {matchCuratedClassVisual}=await load('../lib/live-class/model-matcher.ts',{LIVE_CLASS_MODEL_CATALOG:catalog,LIVE_CLASS_MOLECULE_CATALOG:[]});
 assert.equal(matchCuratedClassVisual('Competitive antagonism').mode,'anatomy_3d');
 const model=matchCuratedClassVisual('Programmed cell death','Caspases drive apoptosis and form apoptotic bodies.');
 assert.equal(model.mode,'anatomy_3d');assert.ok(catalog.some(asset=>asset.modelUrl===model.asset_url));
 assert.equal(matchCuratedClassVisual('A completely unrelated concept'),null);
});
test('an approved model cannot be narrated without exactly one displayed visual checkpoint',async()=>{
 const source=['A causes B.','B explains C.'];
 const {validateAuthoredLesson}=await load('../lib/live-class/lesson-author.ts',{
  cleanClinicalTitle:value=>value,parseTeachingPacket:value=>value,teachingLines:()=>source,
  matchCuratedClassVisual:()=>null,parseRetryAfterMs:()=>null,
 });
 const record={title:'Test concept',consolidated_notes:source.join(' ')};
 const plan={title:'Test concept',bank_question_id:'',beats:[
  {subtopic:'Follow the mechanism',speech:'A causes B because the first process changes the second, which explains why clinicians connect it with a later finding. Follow A into B, then see how that relationship clarifies C in context.',notes:['A causes B through a change in the first process, linking the mechanism to its later clinical finding.'],fact_ids:[0],use_model:true,activity:''},
  {subtopic:'Apply the distinction',speech:'B explains C because the downstream change alters the tissue response. Keep the direction of the mechanism in mind, since reversing it would change the interpretation of this clinical pattern.',notes:['B explains C because the downstream change alters the tissue response and guides interpretation.'],fact_ids:[1],use_model:false,activity:''},
 ]};
 assert.equal(validateAuthoredLesson(plan,record,null,true).beats.filter(beat=>beat.use_model).length,1);
 assert.throws(()=>validateAuthoredLesson({...plan,beats:plan.beats.map(beat=>({...beat,use_model:false}))},record,null,true),/exactly one relevant teaching beat/);
});
test('lesson notes can drive a concrete cause-and-effect sketch without changing the spoken explanation',async()=>{
 const {causalSketch}=await load('../lib/live-class/lesson-author.ts',{cleanClinicalTitle:value=>value,parseTeachingPacket:value=>value,teachingLines:()=>[],matchCuratedClassVisual:()=>null,parseRetryAfterMs:()=>null});
 assert.deepEqual(causalSketch('Membrane injury releases intracellular enzymes, which explains the rise in serum markers.'),['Membrane injury','releases','intracellular enzymes, which explains the rise in serum markers']);
 assert.equal(causalSketch('A source-qualified statement without a causal link.'),undefined);
});
test('lesson author validates complete process schema steps for any topic',async()=>{
 const {validateAuthoredLesson,teachingSchema}=await load('../lib/live-class/lesson-author.ts',{teachingLines:()=>[],parseTeachingPacket:value=>value,cleanClinicalTitle:value=>value,parseRetryAfterMs:()=>null,matchCuratedClassVisual:()=>null});
 const stages=['Exposure','Attachment','Colonisation','Tissue invasion','Host response','Clearance or persistence'];
 const beat={subtopic:'Stages of infection',speech:'The organism first enters the host, attaches to tissue and establishes colonisation. It may then invade, provoke a host response, and be cleared or persist, depending on the pathogen and the person.',notes:['Exposure can progress through attachment and colonisation to invasion and host response.'],fact_ids:[],use_model:false,activity:'',schema_steps:stages};
 const lesson=validateAuthoredLesson({title:'Infection process',beats:[beat,{...beat,subtopic:'Possible outcomes',schema_steps:[]}]},{title:'Infection process',consolidated_notes:'The full process has six stages.'});
 assert.deepEqual(lesson.beats[0].schema_steps,stages);
 const beatSchema=teachingSchema().properties.beats.items;assert.ok(beatSchema.required.includes('schema_steps'));assert.equal(beatSchema.properties.schema_steps.maxItems,10);
});
test('arbitrary authored process stages reach the whiteboard flow cue',async()=>{
 const stages=['Exposure','Attachment','Colonisation','Tissue invasion','Host response'];
 const {authorTeachingPacket}=await load('../lib/live-class/lesson-author.ts',{teachingLines:()=>['A pathogen moves through ordered stages before the host responds.'],parseTeachingPacket,cleanClinicalTitle:value=>value,parseRetryAfterMs:()=>null,matchCuratedClassVisual:()=>null});
 const beat={subtopic:'Infection progression',speech:'The organism first enters the host and attaches to tissue. It then establishes colonisation, may invade deeper structures, and triggers a host response that can clear or contain the infection.',notes:['Infection advances through attachment, colonisation, tissue invasion, and host response.'],fact_ids:[0],use_model:false,activity:'',schema_steps:stages};
 const plan={title:'Infection process',bank_question_id:'',beats:[beat,{...beat,subtopic:'Host response',schema_steps:[]} ]};
 const fetcher=async()=>new Response(JSON.stringify({candidates:[{content:{parts:[{text:JSON.stringify(plan)}]}}]}),{status:200,headers:{'content-type':'application/json'}});
 const packet=await authorTeachingPacket('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222',1,{id:'33333333-3333-4333-8333-333333333333',title:'Infection process',consolidated_notes:'A pathogen moves through ordered stages before the host responds.'},{env:{GEMINI_API_KEY:'test'},fetcher});
 assert.deepEqual(packet.visual_cues[0].mechanism_flow_arrows,stages);
});
test('course-only questions use medical knowledge while uploaded classes retain evidence grounding and ownership',async()=>{
 for(const mode of ['course','uploaded']){
  const sid='11111111-1111-4111-8111-111111111111', audible='22222222-2222-4222-8222-222222222222';
  const predicates=[],post=[];let prompt,input;
  const rows={live_class_sessions:{id:sid,course_name:'Pathology',status:'active'},live_class_lessons:{syllabus_id:'syllabus',current_node_id:'next-node',state_version:2,session_memory_json:{source_mode:mode}},syllabus_concept_nodes:{title:'Cell death',consolidated_notes:'Loss of membrane integrity.',source_citations_json:[]}};
  const admin={from(table){const q={select:()=>q,eq:(k,v)=>{predicates.push([table,k,v]);return q;},maybeSingle:async()=>({data:rows[table]}),update:()=>q,then:resolve=>Promise.resolve({data:null}).then(resolve)};return q;}};
  const client={auth:{getUser:async()=>({data:{user:{id:'owner'}}})},rpc:async()=>({data:[]})};
  const {POST}=await load('../app/api/live-class/answer/route.ts',{createClient:async()=>client,createAdminClient:()=>admin,classGatewayAllowed:async()=>true,after:fn=>post.push(fn),generateTeachingJson:async(p,i)=>{prompt=p;input=i;return{answer:'Membrane failure allows intracellular enzymes to escape, so tissue injury can be detected in blood.',notes:['Membrane disruption releases cellular enzymes into blood, linking tissue injury to a measurable laboratory marker.'],resume_bridge:'With that membrane distinction clear, let us connect it to cell death.'};}});
  const response=await POST(new Request('https://class.test/answer',{method:'POST',body:JSON.stringify({sessionId:sid,conceptNodeId:audible,spokenText:'We were discussing membrane injury.',question:'Why does fibrosis occur?'})}));
  assert.equal(response.status,200);const answer=await response.json();assert.equal(answer.sourceMode,mode);assert.ok(answer.resumeBridge);assert.equal(post.length,1);
  assert.equal(input.audible_passage,'We were discussing membrane injury.');assert.ok(predicates.some(([table,k,v])=>table==='syllabus_concept_nodes'&&k==='id'&&v===audible));assert.ok(predicates.some(([table,k,v])=>table==='syllabus_concept_nodes'&&k==='user_id'&&v==='owner'));
  assert.match(prompt,mode==='course'?/WITHOUT uploaded material/:/Ground answers in supplied lecture evidence/);
 }
});
test('Pre-Class uploads persist extracted embedded images as signed, page-labelled figures and clean every derived path',async()=>{
 const route=await read('../app/api/voice/materials/route.ts'),setup=await read('../components/PreClassSetup.tsx');
 assert.match(route,/extractSlideVisuals\(Buffer\.from\(await value\.arrayBuffer\(\)\), value\.name\)/);
 assert.match(route,/\/visuals\/page-\$\{String\(image\.pageNumber\)/);assert.match(route,/createSignedUrl\(imagePath, 2 \* 60 \* 60\)/);
 assert.match(route,/visualExtractionStatus/);assert.match(route,/paths: storedPaths/);
 assert.match(setup,/Page \{visual\.pageNumber\} · Figure \{visual\.imageNumber\}/);
 assert.match(setup,/uploadedPathsRef\.current\.set\(fileKey\(file\), Array\.isArray\(result\.paths\)/);
 assert.match(setup,/removedPathsRef\.current\.push\(\.\.\.\(uploadedPathsRef\.current\.get\(key\)\s*\?\?\s*\[\]\)\)/);
});
test('page-cited source diagrams beat curated assets and images can come from several cited pages',async()=>{
 const author=await read('../lib/live-class/lesson-author.ts'),compiler=await read('../lib/rag/syllabus-compiler.ts');
 assert.match(author,/hasSourceImages\?spec:null\)\|\|matchCuratedClassVisual\(clinicalTitle\)/);
 assert.doesNotMatch(author,/matchCuratedClassVisual\(clinicalTitle,record\.consolidated_notes/);
 assert.match(compiler,/const pageCitations=citations\.filter/);assert.match(compiler,/\.slice\(0,8\) as Array/);
 assert.match(compiler,/sourceUrls\.length>=4/);assert.match(compiler,/mode:'source_diagram'/);
});
test('process-flow cue distinguishes sequences from causes and renders readable labeled stages',async()=>{
 const id='11111111-1111-4111-8111-111111111111';
 const cue=parseTeachingPacket({type:'TEACHING_PACKET',session_id:id,syllabus_id:id,state_version:1,concept_node_id:id,title:'Flow',visual_cues:[{id:'flow',mode:'whiteboard',title:'Infection',spoken_text:'Infection progresses.',steps:[],mechanism_flow_kind:'sequence',mechanism_flow_arrows:['Exposure','Attachment','Invasion'],citations:[]}]}).visual_cues[0];
 const component=await read('../components/voice/DynamicWhiteboardStage.tsx'),author=await read('../lib/live-class/lesson-author.ts');
 assert.equal(cue.mechanism_flow_kind,'sequence');assert.match(author,/mechanism_flow_kind:isSequence\?\s*'sequence' as const:'causal' as const/);
 assert.match(component,/function FlowDiagram/);assert.match(component,/text-base font-bold leading-snug/);assert.match(component,/Stage \$\{index\+1\}/);
 assert.doesNotMatch(component,/fontSize="10"|grid-cols-2 gap-2 sm:grid-cols-3/);
});
test('tutor preparation identifies provider failures without weakening clinical validation',async()=>{
 const author=await read('../lib/live-class/lesson-author.ts'),route=await read('../app/api/live-class/orchestrate/route.ts'),voice=await read('../app/voice/page.tsx');
 for(const kind of ['provider_access','provider_rate_limited','lesson_validation','provider_unavailable'])assert.ok(author.includes("'"+kind+"'"));
 assert.match(route,/failureCode,retryable:failureCode==='provider_rate_limited'\|\|failureCode==='provider_unavailable'/);
 assert.match(route,/did not pass LenxiQ’s medical\/source checks/);assert.match(voice,/providerPreparationBlocked/);
 assert.match(voice,/Retry tutor preparation/);
});
test('cozy rhythmic ambience is selectable by default and loops as a static public audio asset',async()=>{
 const voice=await read('../app/voice/page.tsx');
 assert.match(voice,/id: 'cozy-beat'.*\/audio\/live-class-cozy-beat\.mp3/);
 assert.match(voice,/useState\('cozy-beat'\)/);assert.match(voice,/<audio ref=\{ambienceAudioRef\} loop/);
});
test('questions begin immediately while next-concept preparation is still pending',async()=>{
 const {DirectClassRuntime}=await load('../lib/voice/direct-class-runtime.ts',{chunkMedicalSpeech,parseTeachingPacket});
 const id='11111111-1111-4111-8111-111111111111';
 const packet={type:'TEACHING_PACKET',session_id:id,syllabus_id:id,concept_node_id:id,state_version:2,title:'Inflammation',visual_cues:[{id:'cue',mode:'whiteboard',title:'Inflammation',spoken_text:'Inflammation changes local vessels.',steps:['Vessels become more permeable.'],citations:[]}]};
 let next,finishAudio,answerStarted=false;const nextGate=new Promise(r=>next=r),state={state_version:2,cursor:0,phase:'TEACHING_NODE',current_node_id:id};
 const runtime=new DirectClassRuntime({request:async b=>b.action==='bootstrap'?{state:{...state,phase:'READY'}}:b.action==='start'?{state,packet}:await nextGate,
 play:async(_text,key,signal,onStarted)=>{onStarted?.();if(key.includes(':answer:')){answerStarted=true;return;}await new Promise((resolve,reject)=>{finishAudio=resolve;signal.addEventListener('abort',()=>reject(new DOMException('Interrupted','AbortError')),{once:true});});},onVisual:()=>{},onTranscript:()=>{}});
 await runtime.start(id,id);finishAudio();await new Promise(r=>setImmediate(r));
 const answer=runtime.answer('Why?',async()=>({answer:'Because inflammatory mediators create endothelial gaps.',notes:[],citations:[]}));
 await new Promise(r=>setImmediate(r));assert.equal(answerStarted,true);await answer;
 runtime.stop();next({state:{...state,phase:'COMPLETED'}});await runtime.idle();
});
