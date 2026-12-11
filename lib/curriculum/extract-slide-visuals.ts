import JSZip from 'jszip';
import sharp from 'sharp';
import {posix} from 'node:path';

export type ExtractedSlideVisual={pageNumber:number;imageNumber:number;buffer:Buffer;contentType:'image/webp';width:number;height:number};
const MAX_PAGES=120;
const MAX_VISUALS=120;
const MAX_IMAGES_PER_PAGE=3;
const MAX_TOTAL_BYTES=12*1024*1024;
const MAX_IMAGE_PIXELS=24_000_000;
const MIN_IMAGE_PIXELS=12_000;

function relationships(xml:string,base:string){
  const map=new Map<string,string>();
  for(const match of xml.matchAll(/<Relationship\b[^>]*>/g)){
    const attrs=Object.fromEntries([...match[0].matchAll(/([\w:]+)=["']([^"']*)["']/g)].map(m=>[m[1],m[2]]));
    if(attrs.Id&&attrs.Target&&attrs.TargetMode!=='External')
      map.set(attrs.Id,attrs.Target.startsWith('/')?attrs.Target.slice(1):posix.normalize(posix.join(posix.dirname(base),attrs.Target)));
  }
  return map;
}
async function normalizeImage(input:Buffer,raw?:{width:number;height:number;channels:1|3|4}){
  const pipeline=raw?sharp(input,{raw}):sharp(input,{limitInputPixels:MAX_IMAGE_PIXELS});
  const metadata=await pipeline.metadata();
  if(!metadata.width||!metadata.height||metadata.width*metadata.height<MIN_IMAGE_PIXELS||metadata.width*metadata.height>MAX_IMAGE_PIXELS)return null;
  const result=await pipeline.rotate().resize({width:1800,height:1800,fit:'inside',withoutEnlargement:true})
    .webp({quality:90,effort:4}).toBuffer({resolveWithObject:true});
  return {buffer:result.data,width:result.info.width,height:result.info.height};
}
function rawPdfImage(value:unknown):{buffer:Buffer;raw:{width:number;height:number;channels:1|3|4}}|null{
  if(!value||typeof value!=='object')return null;
  const image=value as {width?:unknown;height?:unknown;kind?:unknown;data?:unknown};
  const width=Number(image.width),height=Number(image.height),data=image.data;
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width*height>MAX_IMAGE_PIXELS||!data)return null;
  const bytes=Buffer.from(data as ArrayLike<number>);
  if(image.kind===2&&bytes.length===width*height*3)return{buffer:bytes,raw:{width,height,channels:3}};
  if(image.kind===3&&bytes.length===width*height*4)return{buffer:bytes,raw:{width,height,channels:4}};
  if(image.kind===1&&bytes.length>=Math.ceil(width/8)*height){
    const gray=Buffer.allocUnsafe(width*height),stride=Math.ceil(width/8);
    for(let y=0;y<height;y++)for(let x=0;x<width;x++)gray[y*width+x]=(bytes[y*stride+(x>>3)]&(128>>(x&7)))?255:0;
    return{buffer:gray,raw:{width,height,channels:1}};
  }
  return null;
}
async function pdfVisuals(buffer:Buffer):Promise<ExtractedSlideVisual[]>{
  // pdf-parse pins this bundled PDF.js build; reuse its worker-backed image decoder.
  // @ts-expect-error pdf-parse 1.1.1 bundles this internal PDF.js entry point without declarations.
  const loaded=await import('pdf-parse/lib/pdf.js/v2.0.550/build/pdf.js') as {default?:Record<string,unknown>;getDocument?:unknown;OPS?:Record<string,number>};
  const pdfjs=(loaded.default||loaded) as {getDocument:(input:Record<string,unknown>)=>{promise:Promise<{numPages:number;getPage:(n:number)=>Promise<unknown>;destroy:()=>Promise<void>}>};OPS:Record<string,number>};
  const doc=await pdfjs.getDocument({data:new Uint8Array(buffer),disableFontFace:true,useSystemFonts:true,stopAtErrors:true,maxImageSize:MAX_IMAGE_PIXELS}).promise;
  const output:ExtractedSlideVisual[]=[];let total=0;
  try{
    for(let pageNumber=1;pageNumber<=Math.min(doc.numPages,MAX_PAGES)&&output.length<MAX_VISUALS&&total<MAX_TOTAL_BYTES;pageNumber++){
      const page=await doc.getPage(pageNumber) as {getOperatorList:()=>Promise<{fnArray:number[];argsArray:unknown[][]}>;objs:{getData:(id:string)=>unknown}};
      const operators=await page.getOperatorList();const candidates=new Map<string,{value:unknown;area:number}>();
      for(let i=0;i<operators.fnArray.length;i++){
        const op=operators.fnArray[i],arg=operators.argsArray[i]?.[0];
        if(op!==pdfjs.OPS.paintImageXObject&&op!==pdfjs.OPS.paintInlineImageXObject&&op!==pdfjs.OPS.paintImageXObjectRepeat)continue;
        const key=typeof arg==='string'?arg:'inline-'+i;
        let value=arg;
        if(typeof arg==='string')value=page.objs.getData(arg);
        if(!value||typeof value!=='object')continue;
        const image=value as {width?:unknown;height?:unknown};const area=Number(image.width)*Number(image.height);
        if(Number.isFinite(area)&&area>=MIN_IMAGE_PIXELS&&area<=MAX_IMAGE_PIXELS&&(!candidates.has(key)||area>candidates.get(key)!.area))candidates.set(key,{value,area});
      }
      const ordered=[...candidates.values()].sort((a,b)=>b.area-a.area);
      let imageNumber=0;
      for(const candidate of ordered){
        const raw=rawPdfImage(candidate.value);if(!raw)continue;
        let normalized:Awaited<ReturnType<typeof normalizeImage>>;try{normalized=await normalizeImage(raw.buffer,raw.raw);}catch{continue;}if(!normalized)continue;
        if(normalized.buffer.length>2*1024*1024||total+normalized.buffer.length>MAX_TOTAL_BYTES)continue;
        output.push({pageNumber,imageNumber:++imageNumber,buffer:normalized.buffer,contentType:'image/webp',width:normalized.width,height:normalized.height});
        total+=normalized.buffer.length;if(imageNumber>=MAX_IMAGES_PER_PAGE||output.length>=MAX_VISUALS||total>=MAX_TOTAL_BYTES)break;
      }
    }
  }finally{await doc.destroy();}
  return output;
}
async function pptxVisuals(buffer:Buffer):Promise<ExtractedSlideVisual[]>{
  const zip=await JSZip.loadAsync(buffer),read=async(path:string)=>zip.file(path)?.async('text')||Promise.resolve('');
  const presentation=await read('ppt/presentation.xml');
  const rels=relationships(await read('ppt/_rels/presentation.xml.rels'),'ppt/presentation.xml');
  const slides=[...presentation.matchAll(/<p:sldId\b[^>]*\br:id=["']([^"']+)["']/g)].map(m=>rels.get(m[1])).filter((path):path is string=>Boolean(path));
  const output:ExtractedSlideVisual[]=[];let total=0;
  for(const [index,path] of slides.slice(0,MAX_PAGES).entries()){
    if(output.length>=MAX_VISUALS||total>=MAX_TOTAL_BYTES)break;
    const xml=await read(path),ids=[...xml.matchAll(/<a:blip\b[^>]*\br:embed=["']([^"']+)["']/g)].map(m=>m[1]);
    const links=relationships(await read(posix.join(posix.dirname(path),'_rels',posix.basename(path)+'.rels')),path);
    const candidates=await Promise.all([...new Set(ids)].slice(0,24).map(async id=>{
      const target=links.get(id),file=target?zip.file(target):null;if(!file||! /\.(?:png|jpe?g|webp|gif|tiff?|svg)$/i.test(target!))return null;
      const size=(file as unknown as {_data?:{uncompressedSize?:number}})._data?.uncompressedSize;
      if(typeof size==='number'&&size>20*1024*1024)return null;
      try{const input=await file.async('nodebuffer');const normalized=await normalizeImage(input);return normalized?{...normalized,area:normalized.width*normalized.height}:null;}catch{return null;}
    }));
    const best=candidates.filter((item):item is NonNullable<typeof item>=>Boolean(item)).sort((a,b)=>b.area-a.area).slice(0,MAX_IMAGES_PER_PAGE);
    for(const [imageIndex,image] of best.entries()){
      if(image.buffer.length>2*1024*1024||total+image.buffer.length>MAX_TOTAL_BYTES)continue;
      output.push({pageNumber:index+1,imageNumber:imageIndex+1,buffer:image.buffer,contentType:'image/webp',width:image.width,height:image.height});total+=image.buffer.length;
      if(output.length>=MAX_VISUALS||total>=MAX_TOTAL_BYTES)break;
    }
  }
  return output;
}
export async function extractSlideVisuals(buffer:Buffer,fileName:string):Promise<ExtractedSlideVisual[]>{
  const extension=fileName.match(/\.([^.]+)$/)?.[1]?.toLowerCase()||'';
  if(extension==='pdf')return pdfVisuals(buffer);
  if(extension==='pptx')return pptxVisuals(buffer);
  return [];
}
