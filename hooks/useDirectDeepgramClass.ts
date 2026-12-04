'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeachingPacket, VisualCue } from '@/lib/live-class/visual-protocol';
import { DirectClassRuntime, type DirectAnswer, type DirectReply } from '@/lib/voice/direct-class-runtime';

type AskPhase = 'idle' | 'holding' | 'listening' | 'processing' | 'answering' | 'empty';
type Options = {
  sessionId: string | null; syllabusId: string | null; conversationId: string | null; courseName: string;
  pace?: number; muted?: boolean;
  onVisual: (cue: VisualCue, index: number, packet: TeachingPacket) => void;
  onTranscript: (role: 'user' | 'assistant', text: string) => void;
  onPlayback?: () => void; onStatus?: (status: string) => void; onError?: (error: string) => void; onComplete?: () => void;
};
async function jsonRequest(path: string, body: unknown, signal: AbortSignal) {
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(55_000)]) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Classroom request failed (HTTP ${response.status}).`);
  return data;
}

export function useDirectDeepgramClass(options: Options) {
  const current = useRef(options); current.current = options;
  const [playing, setPlaying] = useState(false), [phase, setPhase] = useState<AskPhase>('idle');
  const [characterCount, setCharacterCount] = useState(0);
  const [mode, setMode] = useState<'max_hours' | 'studio_clarity'>('max_hours');
  const [draft,setDraft]=useState<string|null>(null);
  const turn=useRef(0);
  const answering=useRef(false);
  const modeRef = useRef(mode); modeRef.current = mode;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const inflight = useRef(new Map<string,{signal:AbortSignal;promise:Promise<string>}>());
  const questionContext = useRef<{conceptNodeId:string;spokenText:string}|null>(null);
  const cacheRef = useRef(new Map<string, string>()), offsets = useRef(new Map<string, number>());
  const requestAbort = useRef(new AbortController());
  const recorder = useRef<MediaRecorder | null>(null), microphone = useRef<MediaStream | null>(null);
  const audibleAnswer=useRef('');
  const held = useRef(false), questionBusy = useRef(false), cancelled = useRef(false);
  const captureReady = useRef<Promise<void> | null>(null), captureStopped = useRef<Promise<void> | null>(null);
  const captured = useRef<Blob[]>([]), recordingTimer = useRef<ReturnType<typeof setTimeout> | null>(null), captureStarted = useRef(0);

  const synthesize = useCallback(async (text: string, signal: AbortSignal):Promise<string> => {
    const voiceMode = modeRef.current, key = voiceMode + ':' + text;
    const combined = AbortSignal.any([signal, requestAbort.current.signal]); combined.throwIfAborted();
    let url = cacheRef.current.get(key);
    const pending=inflight.current.get(key);
    if(!url&&pending&&!pending.signal.aborted)return pending.promise;
    if (!url) {
      const task=(async()=>{
      let response: Response;
      try { response = await fetch('/api/live-class/speak', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voiceModel: `${voiceMode}:female`, mode: voiceMode, sessionId: current.current.sessionId }),
        signal: AbortSignal.any([combined, AbortSignal.timeout(35_000)]) });
      } catch (error) {
        if (combined.aborted) throw error;
        throw new Error('The tutor audio request could not connect. Your lesson position is saved. Retry audio to continue.');
      }
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `Audio synthesis failed (HTTP ${response.status}).`);
      let blob: Blob;
      try { blob = await response.blob(); }
      catch (error) {
        if (combined.aborted) throw error;
        throw new Error('The tutor audio download was interrupted. Your lesson position is saved. Retry audio to continue.');
      }
      combined.throwIfAborted();
      if (!blob.size || !blob.type.startsWith('audio/')) throw new Error('The voice service returned no playable audio.');
      setCharacterCount(count => count + Number(response.headers.get('dg-char-count') || text.length));
      url = URL.createObjectURL(blob); cacheRef.current.set(key, url);
      while (cacheRef.current.size > 24) {
        const oldest = cacheRef.current.keys().next().value!;
        URL.revokeObjectURL(cacheRef.current.get(oldest)!); cacheRef.current.delete(oldest);
      }
      return url!;
      })();
      inflight.current.set(key,{signal:combined,promise:task});
      try{return await task;}finally{if(inflight.current.get(key)?.promise===task)inflight.current.delete(key);}
    }
    combined.throwIfAborted();
    return url;
  }, []);
  const play = useCallback(async (text: string, passageKey: string, signal: AbortSignal, onStarted?:()=>void) => {
    const combined=AbortSignal.any([signal,requestAbort.current.signal]);
    const url=await synthesize(text,combined);combined.throwIfAborted();
    const audio = audioRef.current ?? new Audio(); audioRef.current = audio;
    audio.src = url; audio.preload = 'auto'; audio.muted = Boolean(current.current.muted);
    audio.playbackRate = current.current.pace ?? 0.98; audio.preservesPitch = true;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { audio.removeEventListener('ended', done); audio.removeEventListener('error', fail);
        audio.removeEventListener('playing', began); audio.removeEventListener('loadedmetadata', seek); combined.removeEventListener('abort', abort); };
      const done = () => { cleanup(); offsets.current.delete(passageKey); setPlaying(false); resolve(); };
      const fail = () => { cleanup(); setPlaying(false); reject(new Error('Classroom audio could not play. Tap Resume to continue.')); };
      const began = () => { setPlaying(true); current.current.onPlayback?.(); current.current.onStatus?.('LenxiQ is teaching…'); if(/:(?:answer|bridge):/.test(passageKey)){answering.current=true;audibleAnswer.current=text;setPhase('answering');} onStarted?.(); };
      const seek = () => { const at = offsets.current.get(passageKey) ?? 0; if (at < audio.duration) audio.currentTime = at; };
      const abort = () => { cleanup(); offsets.current.set(passageKey, audio.currentTime || 0); audio.pause(); setPlaying(false); reject(new DOMException('Playback paused', 'AbortError')); };
      audio.addEventListener('ended', done); audio.addEventListener('error', fail); audio.addEventListener('playing', began);
      audio.addEventListener('loadedmetadata', seek); combined.addEventListener('abort', abort, { once: true });
      if (combined.aborted) { abort(); return; }
      void audio.play().catch(error => { cleanup(); setPlaying(false); reject(new Error('Tap Resume to enable tutor audio. ' + (error instanceof Error ? error.message : ''))); });
    });
  }, [synthesize]);
  const runtime = useRef<DirectClassRuntime | null>(null);
  if (!runtime.current) runtime.current = new DirectClassRuntime({
    request: body => jsonRequest('/api/live-class/orchestrate', { ...body, transport: 'direct-deepgram' }, requestAbort.current.signal) as Promise<DirectReply>, play,
    teachingPauseMs:500, prepareAhead:true, prefetch:async(text,signal)=>{await synthesize(text,signal);}, restartPassage:key=>offsets.current.delete(key),
    onVisual: (...args) => current.current.onVisual(...args), onTranscript: (...args) => current.current.onTranscript(...args),
    onStatus: status => current.current.onStatus?.(status), onError: error => current.current.onError?.(error), onComplete: () => current.current.onComplete?.(),
  });
  const unlock = useCallback(() => {
    const samples = new Uint8Array(844), view = new DataView(samples.buffer);
    const put = (at: number, text: string) => [...text].forEach((char, i) => samples[at + i] = char.charCodeAt(0));
    put(0, 'RIFF'); view.setUint32(4, 836, true); put(8, 'WAVEfmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 8000, true); view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true); view.setUint16(34, 8, true); put(36, 'data'); view.setUint32(40, 800, true); samples.fill(128, 44);
    const audio = audioRef.current ?? new Audio(); audioRef.current = audio;
    if (!audio.src || audio.paused) {
      const url = URL.createObjectURL(new Blob([samples], { type: 'audio/wav' })); audio.src = url;
      void audio.play().then(() => audio.pause()).catch(() => undefined).finally(() => URL.revokeObjectURL(url));
    }
  }, []);
  const start = useCallback(async (ids: { sessionId: string; syllabusId: string; sourceMode?:'course'|'uploaded' }) => {
    requestAbort.current.abort(); requestAbort.current = new AbortController(); offsets.current.clear();
    await runtime.current!.start(ids.sessionId, ids.syllabusId, ids.sourceMode);
  }, []);
  const retry = useCallback(async () => {
    if (runtime.current!.packet) { if (audioRef.current) void audioRef.current.play().catch(() => undefined); runtime.current!.resume(); }
    else if (runtime.current!.sessionId && runtime.current!.syllabusId) await runtime.current!.start(runtime.current!.sessionId, runtime.current!.syllabusId, runtime.current!.sourceMode);
    else throw new Error('Enter a class before resuming.');
  }, []);
  const releaseMicrophone = useCallback(() => {
    if (recordingTimer.current) clearTimeout(recordingTimer.current);
    microphone.current?.getTracks().forEach(track => track.stop()); microphone.current = null;
  }, []);
  const hold = useCallback(async function captureQuestion(pressed: boolean, cancel = false) {
    if (pressed) {
      if (held.current || (questionBusy.current && !answering.current) || !runtime.current!.packet) return;
      const clarification = answering.current ? audibleAnswer.current : '';
      turn.current++; answering.current=false; questionBusy.current=false; setDraft(null);
      held.current = true; cancelled.current = false; captured.current = [];
      const packet=runtime.current!.packet!, cue=packet.visual_cues[Math.min(runtime.current!.position.cue,packet.visual_cues.length-1)];
      questionContext.current={conceptNodeId:packet.concept_node_id,spokenText:(clarification || cue.spoken_text).slice(0,1200)};
      runtime.current!.interrupt(); setPhase('holding'); current.current.onStatus?.('Listening — speak, then release.');
      captureReady.current = (async () => {
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This browser cannot record questions.');
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
        microphone.current = stream;
        if (!held.current) { releaseMicrophone(); return; }
        const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type));
        const capture = new MediaRecorder(stream, { ...(mime?{mimeType:mime}:{}), audioBitsPerSecond:24000 }); recorder.current = capture;
        capture.ondataavailable = event => { if (event.data.size) captured.current.push(event.data); };
        captureStopped.current = new Promise<void>(resolve => capture.addEventListener('stop', () => resolve(), { once: true }));
        captureStarted.current = Date.now(); capture.start(250); setPhase('listening');
        recordingTimer.current = setTimeout(() => { void captureQuestion(false); }, 60_000);
      })();
      try { await captureReady.current; }
      catch (error) { held.current = false; releaseMicrophone(); setPhase('empty'); runtime.current!.continueLesson(); current.current.onStatus?.(error instanceof Error ? error.message : 'Microphone unavailable.'); }
      return;
    }
    if (!held.current) return;
    held.current = false; cancelled.current = cancel; questionBusy.current = true; setPhase(cancel ? 'idle' : 'processing');
    try {
      await captureReady.current;
      const capture = recorder.current; recorder.current = null;
      if (capture?.state === 'recording') capture.stop(); if (capture) await captureStopped.current;
      releaseMicrophone();
      if (cancelled.current || !capture || Date.now() - captureStarted.current < 300) { runtime.current!.continueLesson(); return; }
      const audio = new Blob(captured.current, { type: capture.mimeType || 'audio/webm' });
      if (!audio.size || audio.size > 4 * 1024 * 1024) throw new Error('Record a question under 60 seconds.');
      const form = new FormData(); form.set('audio', audio, capture.mimeType.includes('mp4') ? 'question.mp4' : 'question.webm');
      form.set('courseName',current.current.courseName); form.set('concept',runtime.current!.packet?.title||'');
      current.current.onStatus?.('Transcribing your question…');
      const response = await fetch('/api/live-class/transcribe', { method: 'POST', body: form, signal: AbortSignal.any([requestAbort.current.signal, AbortSignal.timeout(35_000)]) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.transcript) throw new Error(result.error || 'No clear question was heard.');
      setDraft(String(result.transcript));
    } catch (error) {
      if (!requestAbort.current.signal.aborted) { current.current.onStatus?.((error instanceof Error ? error.message : 'Question unavailable.') + ' Your lesson will continue.'); runtime.current!.continueLesson(); }
    } finally { questionBusy.current = false; releaseMicrophone(); setPhase('idle'); }
  }, [releaseMicrophone]);
  const askText = useCallback(async (question: string, fromRecording=false) => {
    if (held.current || questionBusy.current || !runtime.current!.packet) return;
    const activeTurn=++turn.current; setDraft(null); questionBusy.current = true; setPhase('processing');
    const packet=runtime.current!.packet!, cue=packet.visual_cues[Math.min(runtime.current!.position.cue,packet.visual_cues.length-1)];
    try {
      await runtime.current!.answer(question.slice(0, 900), () => jsonRequest('/api/live-class/answer', {
        sessionId: runtime.current!.sessionId, question: question.slice(0, 900), ...(fromRecording && questionContext.current ? questionContext.current : {conceptNodeId:packet.concept_node_id, spokenText:cue.spoken_text.slice(0,1200)}),
      }, requestAbort.current.signal) as Promise<DirectAnswer>);
    } catch (error) { if (turn.current===activeTurn && !requestAbort.current.signal.aborted) current.current.onStatus?.(error instanceof Error ? error.message : 'Question unavailable.'); }
    finally { if(turn.current===activeTurn){answering.current=false;questionBusy.current = false; setPhase('idle');} }
  }, []);
  const stop = useCallback(() => {
    turn.current++; answering.current=false; setDraft(null); held.current = false; cancelled.current = true; requestAbort.current.abort(); runtime.current!.stop();
    if (recorder.current?.state === 'recording') recorder.current.stop(); releaseMicrophone();
    audioRef.current?.pause(); setPlaying(false); setPhase('idle');
    cacheRef.current.forEach(url => URL.revokeObjectURL(url)); cacheRef.current.clear(); offsets.current.clear();
  }, [releaseMicrophone]);
  useEffect(() => { if (audioRef.current) { audioRef.current.muted = Boolean(options.muted); audioRef.current.playbackRate = options.pace ?? 0.98; } }, [options.muted, options.pace]);
  useEffect(() => {
    const cancel = () => { if (held.current) void hold(false, true); }, hidden = () => { if (document.hidden) cancel(); };
    window.addEventListener('blur', cancel); document.addEventListener('visibilitychange', hidden);
    return () => { window.removeEventListener('blur', cancel); document.removeEventListener('visibilitychange', hidden); stop(); };
  }, [hold, stop]);
  return { draft,setDraft,discardDraft:()=>{setDraft(null);runtime.current!.continueLesson();},audioRef, playing, questioning: phase !== 'idle', phase, characterCount, mode, setMode, unlock, start, retry, hold, askText, stop,
    pause: () => runtime.current!.pause(), resume: () => runtime.current!.resume(),
    navigate: (action: 'jump' | 'next', id?: string) => runtime.current!.navigate(action, id) };
}
