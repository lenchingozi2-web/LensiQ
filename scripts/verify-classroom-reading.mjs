// Render the production whiteboard and controls with real CSS on touch viewports.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const require=createRequire(import.meta.url), projectRequire=createRequire(resolve('package.json'));
const {build}=require('esbuild'),{chromium}=require('playwright');
const postcss=projectRequire('postcss'),tailwind=projectRequire('@tailwindcss/postcss');
const css=(await postcss([tailwind()]).process(await readFile('app/globals.css','utf8'),{from:resolve('app/globals.css')})).css;
const note='Loss of membrane integrity lets intracellular enzymes escape into blood, connecting cellular injury to a measurable laboratory marker.';
const harness=`import React from 'react';import{createRoot}from'react-dom/client';
 import{ClassroomViewport,ClassroomDock}from'${resolve('components/voice/ClassroomViewport.tsx')}';
 import Board from'${resolve('components/voice/DynamicWhiteboardStage.tsx')}';
 import Hold from'${resolve('components/voice/HoldToAsk.tsx')}';
 const cue={id:'cue',mode:'whiteboard',title:'Cell injury and membrane integrity',spoken_text:'A complete teaching explanation.',steps:[${JSON.stringify(note)}],citations:[]};
 createRoot(document.getElementById('root')).render(<ClassroomViewport active className="fixed inset-0 overflow-hidden bg-[#070b13] text-white"><header className="absolute top-0 p-4">LenxiQ · Live Class</header><Board cue={cue} steps={cue.steps} citations={[]}/><ClassroomDock><p>Tutor speaking</p><div className="flex flex-wrap gap-2"><button>Pause</button><button>Notes</button><button>Voice &amp; pace</button><Hold phase="idle" onHold={()=>{}}/></div></ClassroomDock></ClassroomViewport>);`;
const compiled=await build({stdin:{contents:harness,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"','process.env.NEXT_PUBLIC_SUPABASE_URL':'"https://hixvbcrrklyajhkyliay.supabase.co"'},nodePaths:[resolve('node_modules')],plugins:[{name:'isolated-graphics',setup(build){build.onResolve({filter:/^@\/components\/LiveClassVisualStage$/},()=>({path:'graphics',namespace:'fixture'}));build.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export default function Stage(){return null}',loader:'jsx'}));}}]});
let browser,server;
try{
 server=createServer((req,res)=>{res.setHeader('content-type','text/html');const wide=req.url.includes('desktop');res.end('<!doctype html><meta name="viewport" content="width='+(wide?'980,initial-scale=0.3673469388':'device-width,initial-scale=1')+'"><style>'+css+'</style><div id="root"></div><script>'+compiled.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')+'</script>');});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE?{executablePath:process.env.CHROMIUM_EXECUTABLE}:{})});
 for(const wide of [false,true]){
 const page=await browser.newPage({viewport:{width:360,height:800},screen:{width:360,height:800},isMobile:true,hasTouch:true});
 const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error('READING_BROWSER_ERROR',e.message);});await page.goto('http://127.0.0.1:'+server.address().port+(wide?'/desktop':'/phone'));
 await page.locator('.board-anchor').waitFor();await page.waitForTimeout(200);
 const metrics=await page.evaluate(()=>{const root=document.querySelector('[data-live-class]'),board=document.querySelector('.classroom-board-card'),note=document.querySelector('.board-anchor'),dock=document.querySelector('.classroom-dock'),hold=document.querySelector('[data-testid="hold-to-ask"]');const ratio=innerWidth/screen.width;const rect=el=>{const r=el.getBoundingClientRect();return{x:r.x/ratio,y:r.y/ratio,width:r.width/ratio,height:r.height/ratio}};return{root:rect(root),board:rect(board),dock:rect(dock),hold:rect(hold),font:parseFloat(getComputedStyle(note).fontSize)*Number(root.style.zoom)/ratio,viewHeight:visualViewport.height/ratio};});
 assert.ok(metrics.font>=17,JSON.stringify(metrics));assert.ok(metrics.board.y<220,JSON.stringify(metrics));assert.ok(metrics.board.x>=0&&metrics.board.x+metrics.board.width<=361,JSON.stringify(metrics));
 assert.ok(metrics.hold.width>240&&metrics.hold.y+metrics.hold.height<metrics.viewHeight,JSON.stringify(metrics));assert.deepEqual(errors,[]);
 console.log('PASS_'+(wide?'DESKTOP_SITE_PHONE':'NORMAL_PHONE')+'_READABLE_FULL_NOTES_AND_VISIBLE_CONTROLS',JSON.stringify(metrics));await page.close();
 }
}finally{await browser?.close();if(server)await new Promise(r=>server.close(r));}
