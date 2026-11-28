'use client';

export default function ClassroomAudioNotice({message,onRetry}:{message:string;onRetry?:()=>void}) {
  return <div role="alert" data-testid="classroom-audio-error" className="classroom-audio-notice rounded-xl border border-red-300/40 bg-red-950/90 px-4 py-3 text-xs font-semibold text-red-100">
    {message}
    {onRetry && <button type="button" onClick={onRetry} className="ml-3 rounded-lg bg-white px-3 py-2 font-bold text-slate-950">Retry audio</button>}
  </div>;
}
