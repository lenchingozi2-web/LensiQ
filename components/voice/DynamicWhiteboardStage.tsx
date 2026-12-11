'use client';

import { useEffect, useRef, type ComponentProps } from 'react';
import LiveClassVisualStage from '@/components/LiveClassVisualStage';
import { getLiveClassModelCatalogEntry, getLiveClassMoleculeCatalogEntry } from '@/lib/voice/live-class-model-catalog';
import type { PhysiologyPreset } from '@/components/PhysiologySimulator';
import type { VisualCue, Citation } from '@/lib/live-class/visual-protocol';
import type { VisualContext } from '@/lib/voice/live-class-visuals';

type Existing=ComponentProps<typeof LiveClassVisualStage>;
type Props=Existing&{cue:VisualCue|null;steps:string[];citations:Citation[];cueIndex?:number;cueCount?:number};
export default function DynamicWhiteboardStage({cue,steps,citations,cueIndex=0,cueCount=0,...original}:Props){
  const boardRef=useRef<HTMLElement>(null);
  useEffect(()=>{const board=boardRef.current;if(board)board.scrollTop=0;},[cue?.id,steps.length]);
  if(!cue)return <LiveClassVisualStage {...original}/>;
  const sourceAssets=[...new Set((cue.asset_urls?.length?cue.asset_urls:[cue.asset_url]).filter((url):url is string=>typeof url==='string'&&/^https:\/\//i.test(url)))].slice(0,4);
  if(cue.mode==='anatomy_3d'&&cue.asset_url&&getLiveClassModelCatalogEntry(cue.asset_url)){
    const context:VisualContext={type:'model',modelUrl:cue.asset_url,title:cue.title,structureId:original.selectedStructure||cue.structure_id};
    return <LiveClassVisualStage {...original} visualContext={context}/>;
  }
  if(cue.mode==='molecule_3d'&&cue.asset_url){
    const asset=getLiveClassMoleculeCatalogEntry(cue.asset_url);
    if(asset){
      const context:VisualContext={
        type:'molecule',modelUrl:asset.modelUrl,pdbId:asset.pdbId,ligand:asset.ligand,
        note:asset.note,title:cue.title,
      };
      return <LiveClassVisualStage {...original} visualContext={context}/>;
    }
  }
  const allowedPresets:PhysiologyPreset[]=['cardiac_output','mean_arterial_pressure','alveolar_ventilation',
    'acid_base_balance','anion_gap','drug_half_life','competitive_antagonism','oxygen_content','renal_clearance'];
  if(cue.mode==='physiology_sim'&&cue.structure_id&&allowedPresets.includes(cue.structure_id as PhysiologyPreset)){
    const context:VisualContext={type:'simulation',preset:cue.structure_id as PhysiologyPreset,title:cue.title};
    return <LiveClassVisualStage {...original} visualContext={context}/>;
  }
  if(cue.mode==='source_diagram'&&sourceAssets.length){
    return <div className="flex h-full w-full flex-col items-center justify-center gap-3 overflow-auto bg-[#070b13] p-8" aria-label={cue.title}>
      {/* Signed, user-owned study diagrams are displayed only after validated server-side cue selection. */}
      <div className={`grid w-full max-w-6xl gap-4 ${sourceAssets.length>1?'grid-cols-1 md:grid-cols-2':'grid-cols-1'}`}>
        {sourceAssets.map((url,index)=>/\.pdf(?:[?#]|$)/i.test(url)
          ?<iframe key={url} title={`${cue.title} — page ${index+1}`} src={url} className="h-[75dvh] w-full rounded-xl border border-white/10 bg-white" />
          :<div key={url} className="flex min-h-0 items-center justify-center rounded-xl border border-white/10 bg-black/20 p-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={url} alt={`${cue.title} — extracted image ${index+1}`} className="max-h-[68dvh] max-w-full rounded-lg object-contain" />
          </div>)}
      </div>
      <p className="text-sm font-bold text-white/75">{cue.title}</p>
    </div>;
  }
  return <section ref={boardRef} className="classroom-board flex h-full w-full flex-col items-center justify-start overflow-y-auto overscroll-contain bg-[radial-gradient(circle_at_50%_20%,rgba(25,55,77,.6),#070b13_75%)] px-3 pt-24 text-white sm:px-12 sm:pt-32"
    style={{paddingBottom:'calc(var(--class-dock-height, 160px) + 24px)'}} aria-label={cue.mode==='whiteboard_scratchpad'?'Student question whiteboard':'Live progressive medical whiteboard'}>
    <div className="classroom-board-card w-full max-w-4xl shrink-0 rounded-2xl border border-white/15 bg-[#0d1827]/85 p-3 shadow-2xl sm:rounded-[1.8rem] sm:p-8">
      <p className="text-xs font-black uppercase tracking-[.18em] text-[#ffd080]">
        {cue.mode==='whiteboard_scratchpad'?'Your question · tutor scratchpad':'Live whiteboard'}
      </p>
      {cueCount>1&&cue.mode!=='whiteboard_scratchpad'&&<p className="mt-2 text-xs tabular-nums text-white/50" aria-label="Teaching progression">Teaching point {cueIndex+1} of {cueCount}</p>}
      <h2 className="classroom-board-title mt-2 text-xl font-black leading-tight sm:mt-3 sm:text-4xl">{cue.title}</h2>
      <p className="mt-3 text-sm leading-6 text-white/70">{cue.mode==='whiteboard_scratchpad'?'Answer to your question':'Key notes'}</p>
      <div className="mt-5 space-y-3" aria-live="polite">
        {cue.comparison_table&&<div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{cue.comparison_table.columns.map((c,i)=><th key={i} className="p-2 text-amber-200">{c}</th>)}</tr></thead><tbody>{cue.comparison_table.rows.map((r,i)=><tr key={i}>{r.map((v,j)=><td key={j} className="border-t border-white/10 p-2">{v}</td>)}</tr>)}</tbody></table></div>}
        {Boolean(cue.mechanism_flow_arrows?.length)&&<div className="w-full max-w-5xl rounded-2xl border border-sky-200/20 bg-sky-400/[.06] p-2.5 sm:p-4" aria-label="Causal relationship sketch">
          {cue.mechanism_flow_arrows?.length===3?<div className="flex w-full min-w-0 items-center justify-center gap-1 sm:gap-3">
            <span className="min-w-0 flex-1 rounded-xl border border-sky-200/30 bg-sky-300/10 px-2 py-2 text-center text-[11px] font-semibold leading-snug text-sky-50 sm:px-4 sm:py-3 sm:text-sm">{cue.mechanism_flow_arrows[0]}</span>
            <svg className="h-12 w-14 shrink-0 overflow-visible sm:h-16 sm:w-28" viewBox="0 0 144 64" role="img" aria-label={cue.mechanism_flow_arrows[1]}>
              <defs><marker id={'arrow-'+cue.id} markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L0,6 L7,3 z" fill="#7dd3fc" /></marker></defs>
              <text x="72" y="18" textAnchor="middle" fill="#fde68a" fontSize="10" fontWeight="700">{cue.mechanism_flow_arrows[1]}</text>
              <path d="M8 38 H132" stroke="#7dd3fc" strokeWidth="2" markerEnd={'url(#arrow-'+cue.id+')'} />
            </svg>
            <span className="min-w-0 flex-1 rounded-xl border border-sky-200/30 bg-sky-300/10 px-2 py-2 text-center text-[11px] font-semibold leading-snug text-sky-50 sm:px-4 sm:py-3 sm:text-sm">{cue.mechanism_flow_arrows[2]}</span>
          </div>:<div className="grid w-full grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">{cue.mechanism_flow_arrows?.map((label,index)=><div key={index} className="flex min-h-[3.5rem] min-w-0 items-start gap-2 rounded-xl border border-sky-200/25 bg-sky-300/[.07] px-2.5 py-2 sm:min-h-[4.25rem] sm:px-3 sm:py-3"><span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sky-300/15 text-[10px] font-black text-sky-100">{index+1}</span><span className="min-w-0 text-[11px] leading-snug text-sky-50 sm:text-sm">{label}</span></div>)}</div>}
        </div>}
        {!cue.comparison_table&&cue.steps.map((step,index)=>(
          <button type="button" key={index+'-'+step.slice(0,30)} onClick={()=>original.onConceptSelect?.(step,index)} className={'board-anchor block w-full rounded-r-xl border-l-2 px-4 py-3 text-left text-base leading-7 transition hover:bg-white/10 sm:text-xl '+(cue.steps.includes(step)?'border-amber-300 bg-amber-300/[.07] text-white':'border-white/15 bg-white/[.02] text-white/85')} aria-current={cue.steps.includes(step)?'step':undefined} aria-label={'Ask about '+step}>
            <span className="flex gap-3"><span aria-hidden="true" className="shrink-0 text-amber-300">{/^\s*\d+[.)]\s/.test(step)?index+1+'.':'•'}</span><span>{step.replace(/^\s*(?:[-•]|\d+[.)])\s+/, '')}</span></span>
          </button>))}
        {(cue.mode==='whiteboard_scratchpad'?cue.steps:steps).length===0&&<p className="text-sm text-white/60">{cue.mode==='whiteboard_scratchpad'?'Listening to your question…':'The tutor is preparing this visual checkpoint.'}</p>}
      </div>
      {cue.mode!=='whiteboard_scratchpad' && steps.some(note=>!cue.steps.includes(note)) && <details key={cue.id} className="mt-5 text-white/85"><summary className="cursor-pointer text-sm text-amber-200">Earlier notes</summary>{steps.filter(note=>!cue.steps.includes(note)).map(note=><button type="button" key={note} className="block py-2 text-left" onClick={()=>original.onConceptSelect?.(note,steps.indexOf(note))}>{note}</button>)}</details>}
      {cue.high_yield_pearl&&<p className="mt-6 rounded-xl border border-amber-300/25 bg-amber-400/10 p-4 text-sm font-bold text-[#ffe1a0]">
        High-yield pearl · {cue.high_yield_pearl}
      </p>}
      {citations.length>0&&<details className="mt-7 border-t border-white/10 pt-4">
        <summary className="cursor-pointer text-xs font-bold text-white/50">Source references</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          {citations.slice(0,6).map((ref,index)=><span key={ref.file_name+ref.page_number+index}
            className="rounded-full border border-white/10 px-3 py-1.5 text-[11px] text-white/70">
            {ref.file_name}{ref.page_number?' · p./slide '+ref.page_number:''}
          </span>)}
        </div>
      </details>}
    </div>
  </section>;
}
