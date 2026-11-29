'use client';
import {useEffect,useRef,type ReactNode} from 'react';
/** Follow the visible mobile viewport, including browser bars and the keyboard. */
export function ClassroomViewport({active,className,children}:{active:boolean;className:string;children:ReactNode}){
 const root=useRef<HTMLDivElement>(null);
 useEffect(()=>{
   if(!active)return;
   const viewport=window.visualViewport;
   let correctedWidth=0,layoutFactor=1;
   const update=()=>{const element=root.current;if(!element)return;
     // Some Android desktop-site modes retain a 980px layout on a 360px screen.
     // Correct that initial layout without interfering with subsequent pinch zoom.
     const touch=window.matchMedia('(pointer: coarse)').matches;
     const phone=touch&&screen.width<=600;
     if(correctedWidth!==window.innerWidth){layoutFactor=phone&&window.innerWidth>screen.width*1.35&&(viewport?.scale??1)<=1.1?window.innerWidth/screen.width:1;correctedWidth=window.innerWidth;}
     const factor=layoutFactor;
     element.dataset.phone=phone?'true':'false';
     element.style.zoom=String(factor);element.style.width=window.innerWidth/factor+'px';
     element.style.height=(viewport?.height||window.innerHeight)/factor+'px';element.style.top=(viewport?.offsetTop||0)/factor+'px';
     element.style.setProperty('--class-layout-scale',String(factor));
   };
   update();viewport?.addEventListener('resize',update);viewport?.addEventListener('scroll',update);window.addEventListener('resize',update);
   return()=>{viewport?.removeEventListener('resize',update);viewport?.removeEventListener('scroll',update);window.removeEventListener('resize',update);};
 },[active]);
 return <div ref={root} data-live-class={active?'true':undefined} className={className}>{children}</div>;
}
export function ClassroomDock({children}:{children:ReactNode}){
 const dock=useRef<HTMLElement>(null);
 useEffect(()=>{
   const element=dock.current,root=element?.closest<HTMLElement>('[data-live-class]');
   if(!element||!root)return;
   const update=()=>root.style.setProperty('--class-dock-height',(element.getBoundingClientRect().height/Number(getComputedStyle(root).getPropertyValue('--class-layout-scale')||1)+40)+'px');
   const observer=new ResizeObserver(update);observer.observe(element);update();return()=>observer.disconnect();
 },[]);
 return <section ref={dock} aria-label="Live Class controls" className="classroom-dock">{children}</section>;
}
