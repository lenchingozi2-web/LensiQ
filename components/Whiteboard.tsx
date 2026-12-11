'use client';
import {useMemo,useState} from 'react';
import {lessonPoints,visibleFlowIndexes} from '@/lib/voice/lesson-presentation';
type WhiteboardProps={topic:string;markdown?:string;onConceptSelect?:(concept:string,index:number)=>void};
export default function Whiteboard({topic,markdown,onConceptSelect}:WhiteboardProps){
 const steps=useMemo(()=>lessonPoints(markdown??''),[markdown]);
 const [selected,setSelected]=useState(0);const [following,setFollowing]=useState(true);const [flow,setFlow]=useState(false);const [focusMode,setFocusMode]=useState(false);const [zoom,setZoom]=useState(1);
 const active=Math.max(0,Math.min(following?steps.length-1:selected,steps.length-1));
 const processFlow=steps.length>=4&&Boolean(markdown&&/(?:^|\n)\s*\d+[.)]\s/m.test(markdown));
 const fullOverview=processFlow?!focusMode:flow;
 const indexes=fullOverview?steps.map((_,index)=>index):visibleFlowIndexes(active);
 function browse(index:number){setFollowing(false);setSelected(Math.max(0,Math.min(index,steps.length-1)));}
 return <section className="relative h-full w-full overflow-hidden bg-[#070e18] text-white" aria-label="Interactive medical teaching board">
  <div className="pointer-events-none absolute inset-0 opacity-30 [background-image:linear-gradient(#ffffff0b_1px,transparent_1px),linear-gradient(90deg,#ffffff0b_1px,transparent_1px)] [background-size:42px_42px]"/>
  <header className="absolute inset-x-0 top-[4.8rem] z-10 flex items-center justify-between gap-3 border-b border-white/10 bg-[#0b1422]/90 px-4 py-2.5 backdrop-blur-lg sm:top-24 sm:px-8 sm:py-3">
   <div className="min-w-0"><p className="text-[9px] font-bold uppercase tracking-[.18em] text-[#ffd080]">{processFlow?'Process schematic':'Live concept board'}</p><h1 className="mt-1 truncate text-sm font-bold sm:text-xl">{topic||'Medical lesson'}</h1></div>
   <div className="flex shrink-0 gap-1"><button onClick={()=>processFlow?setFocusMode(!focusMode):setFlow(!flow)} aria-pressed={fullOverview} className="rounded-lg border border-white/15 px-2.5 py-2 text-[11px] font-semibold sm:px-3 sm:text-xs">{fullOverview?'Focus':'Flow'}</button><button onClick={()=>setZoom(z=>Math.max(.8,z-.1))} aria-label="Zoom out" className="rounded-lg border border-white/15 px-2.5 py-2 sm:px-3">−</button><button onClick={()=>setZoom(z=>Math.min(1.4,z+.1))} aria-label="Zoom in" className="rounded-lg border border-white/15 px-2.5 py-2 sm:px-3">+</button></div>
  </header>
  <div className="absolute inset-x-0 bottom-[15rem] sm:bottom-[9.8rem] top-[8.6rem] flex items-start justify-center overflow-y-auto overscroll-contain px-3 py-3 sm:top-40 sm:px-8 sm:py-4" style={{touchAction:'pan-y'}}>
   {steps.length===0?<h2 className="my-auto text-center text-2xl font-bold text-white/75 sm:text-4xl">{topic||'Live Class'}</h2>:<div className={fullOverview?'my-auto grid w-full max-w-5xl grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3 lg:grid-cols-4':'my-auto w-full max-w-3xl space-y-2.5'} style={{zoom}} aria-label={processFlow&&fullOverview?'Complete numbered process overview':fullOverview?'All lesson steps':'Current lesson steps'}>
    {indexes.map((index)=><div key={index+'-'+steps[index]} className="animate-[lab-reveal_300ms_ease-out_both]">
     <button type="button" onClick={()=>onConceptSelect?.(steps[index],index)} aria-current={index===active?'step':undefined} aria-label={`Ask about step ${index+1}: ${steps[index]}`} className={`flex min-h-[4.25rem] w-full items-start gap-2 rounded-xl border px-2.5 py-2.5 text-left transition hover:bg-white/10 sm:min-h-[4.75rem] sm:gap-3 sm:rounded-2xl sm:px-4 sm:py-3 ${index===active?'border-[#e8a23d]/60 bg-[#e8a23d]/[.10]':'border-white/10 bg-[#142235]/70'}`}>
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#e8a23d]/15 text-[10px] font-black tabular-nums text-[#ffd080] sm:h-7 sm:w-7 sm:text-xs">{index+1}</span>
      <span className={`min-w-0 text-xs font-semibold leading-snug sm:text-sm ${index===active?'text-white':'text-white/80'}`}>{steps[index]}</span>
     </button>
    </div>)}
   </div>}
  </div>
  {steps.length>0&&<nav aria-label="Concept navigation" className="absolute bottom-[11rem] left-4 right-4 z-10 mx-auto flex max-w-3xl items-center justify-between rounded-xl border border-white/10 bg-[#0b1422]/90 p-2 text-xs font-bold backdrop-blur-xl sm:bottom-24"><button onClick={()=>browse(active-1)} disabled={active===0} className="rounded-lg px-3 py-2 disabled:opacity-30">← Back</button>{following?<span className="text-white/55">Follow tutor · {active+1}</span>:<button onClick={()=>setFollowing(true)} className="rounded-lg bg-[#e8a23d]/15 px-3 py-2 text-[#ffd080]">Follow tutor ↗</button>}<button onClick={()=>browse(active+1)} disabled={active===steps.length-1} className="rounded-lg px-3 py-2 disabled:opacity-30">Next →</button></nav>}
 </section>;
}
