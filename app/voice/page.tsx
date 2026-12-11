'use client';

import { acceptTutorPacket, isSyllabusTutor } from '@/lib/live-class/tutor-identity';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Room, RoomEvent, Track } from 'livekit-client';
import type { Participant, Room as LiveKitRoom, Track as LiveKitTrack, TranscriptionSegment } from 'livekit-client';
import StudySyllabusUploader from '@/components/voice/StudySyllabusUploader';
import SyllabusNavigatorRail from '@/components/voice/SyllabusNavigatorRail';
import DynamicWhiteboardStage from '@/components/voice/DynamicWhiteboardStage';
import {ClassroomViewport,ClassroomDock} from '@/components/voice/ClassroomViewport';
import HoldToAsk from '@/components/voice/HoldToAsk';
import ClassAudioOptions from '@/components/voice/ClassAudioOptions';
import ClassroomControls from '@/components/voice/ClassroomControls';
import ClassroomAudioNotice from '@/components/voice/ClassroomAudioNotice';
import { useHybridStudyRAG } from '@/hooks/useHybridStudyRAG';
import { useVisualSyncEngine } from '@/hooks/useVisualSyncEngine';
import { useLiveClassOrchestrator } from '@/hooks/useLiveClassOrchestrator';
import { useDirectDeepgramClass } from '@/hooks/useDirectDeepgramClass';

import type { PhysiologyPreset } from '@/components/PhysiologySimulator';
import { shouldApplyTutorTranscriptVisual, getMoleculeAsset, isApprovedMedicalModelUrl, isApprovedMoleculeModelUrl, type VisualContext } from '@/lib/voice/live-class-visuals';
import {SpokenCueQueue} from '@/lib/voice/spoken-cues';
import {classroomStatus,conciseLessonPoint} from '@/lib/voice/lesson-presentation';
import type { MaterialProfile } from '@/lib/curriculum/material-profile';

type PermissionState = 'unknown' | 'granted' | 'denied';
type LiveRuntimeState = 'READY' | 'INITIALIZING' | 'SESSION_READY' | 'GREETING' | 'WAITING_FOR_TOPIC' | 'LISTENING' | 'THINKING' | 'TEACHING' | 'INTERRUPTED' | 'ANSWERING' | 'RESUMING' | 'PAUSED' | 'WRAPPING' | 'ENDING' | 'ENDED' | 'ERROR';
type Role = 'user' | 'assistant';
type Message = { id?: string; role: Role; content: string; created_at?: string };
type SessionSummary = { topic: string; durationSeconds: number; turns: number; recordingAvailable: boolean };
type Conversation = { id: string; course_name: string; title: string; session_type?: string; is_pinned?: boolean; created_at: string; updated_at: string };
type Quota = { isUnlimited: boolean; usedSessions: number | null; maxSessions: number | null; maxDurationSeconds: number | null; resetsAt: string | null };
type Soundscape = { id: string; label: string; description: string; src: string };
type RecordingBundle = { context: AudioContext; destination: MediaStreamAudioDestinationNode; recorder: MediaRecorder; sources: Map<string, MediaStreamAudioSourceNode>; chunks: Blob[] };
type MicMonitor = { context: AudioContext; source: MediaStreamAudioSourceNode; analyser: AnalyserNode; frame: number; sampleCount: number; lastUiLevel: number };
type AmbienceGraph = { context: AudioContext; source: MediaElementAudioSourceNode; gain: GainNode };

const SOUNDSCAPES: Soundscape[] = [
  { id: 'cozy-beat', label: 'Cozy Steady Beat', description: 'Warm piano and a soft, even lo-fi pulse—easy to hear, calm under the tutor, and looped for class.', src: '/audio/live-class-cozy-beat.mp3' },
  { id: 'deep-focus', label: 'Deep Focus', description: 'Low, dark, spacious tones for sustained concentration.', src: '/audio/live-class-deep-focus.wav' },
  { id: 'warm-drift', label: 'Warm Drift', description: 'Soft rounded harmony with a gentle, cosy motion.', src: '/audio/live-class-warm-drift.wav' },
  { id: 'night-library', label: 'Night Library', description: 'Quiet, slow, grounded ambience for reflective learning.', src: '/audio/live-class-night-library.wav' },
];
const COURSES = ['Pharmacology', 'Microbiology', 'Chemical Pathology', 'Anatomical Pathology', 'Haematology / Immunology'];
const directTransport = process.env.NEXT_PUBLIC_LIVE_CLASS_TRANSPORT !== 'livekit';
const directApiUrl = (path: string) => path;

// Sample wall-clock time only from playback, failure and end-session events.
function classroomEventTime() { return Date.now(); }

function permissionHelp() {
  if (typeof navigator === 'undefined') return 'Allow microphone access in your browser, then return to LenxiQ AI.';
  if (/Android/i.test(navigator.userAgent)) return 'Open Android Settings → Apps → your browser → Permissions → Microphone → Allow, then return to LenxiQ AI.';
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) return 'Open Settings → Safari → Microphone → Allow, then return to LenxiQ AI.';
  return 'Open the browser site settings for lenxiq.online and set Microphone to Allow.';
}

function friendlyError(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name?: string }).name) : '';
  if (name === 'NotAllowedError' || /permission|not allowed/i.test(message)) return 'Microphone permission is needed for Live Class. Allow it in your phone settings, return here, and try again.';
  if (name === 'NotFoundError' || /device not found|requested device/i.test(message)) return 'No microphone was found. Check the phone microphone and browser permission, then try again.';
  if (/limit_reached/i.test(message)) return message;
  if (/Failed to fetch|signal connection|websocket/i.test(message)) return 'The live classroom could not reach its audio service. Check your connection and try again.';
  return message || 'The live classroom could not be started.';
}

function formatClock(seconds: number) {
  return `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.max(0, seconds) % 60).padStart(2, '0')}`;
}

const RUNTIME_COPY: Record<LiveRuntimeState, { label: string; detail: string }> = {
  READY: { label: 'Ready', detail: 'Your private study room is ready.' },
  INITIALIZING: { label: 'Opening study room', detail: 'Connecting the secure voice room…' },
  SESSION_READY: { label: 'Voice room ready', detail: 'Waiting for the microphone signal before greeting you.' },
  GREETING: { label: 'Your tutor is joining', detail: 'LenxiQ AI is preparing your spoken lesson.' },
  WAITING_FOR_TOPIC: { label: 'Your turn', detail: 'Tell LenxiQ AI what you want to understand.' },
  LISTENING: { label: 'Listening to you', detail: 'Your tutor is listening.' },
  THINKING: { label: 'Thinking', detail: 'LenxiQ AI is organising the best explanation.' },
  TEACHING: { label: 'LenxiQ is teaching', detail: 'Follow the explanation and interrupt whenever you need.' },
  INTERRUPTED: { label: 'Go ahead', detail: 'Your tutor has yielded. Finish your question.' },
  ANSWERING: { label: 'Answering', detail: 'LenxiQ AI is answering your question.' },
  RESUMING: { label: 'Continuing', detail: 'Let’s return to the lesson.' },
  PAUSED: { label: 'Paused', detail: 'Your study room is paused.' },
  WRAPPING: { label: 'Closing the lesson', detail: 'The tutor is giving you two final puzzle questions before saving this class.' },
  ENDING: { label: 'Saving class', detail: 'Your transcript and recording are being saved.' },
  ENDED: { label: 'Class complete', detail: 'Your class is ready in History.' },
  ERROR: { label: 'Needs attention', detail: 'The live classroom needs your attention.' },
};

function Waveform({ active, level = 0, compact = false }: { active: boolean; level?: number; compact?: boolean }) {
  const intensity = Math.min(1, Math.max(0, level));
  const baseHeights = compact ? [8, 17, 11, 21, 9] : [16, 28, 42, 24, 36, 20, 32, 18, 27];
  return <div className={`flex shrink-0 items-center justify-center ${compact ? 'h-7 gap-[3px]' : 'h-10 gap-1.5'} ${active ? 'text-emerald-300' : 'text-white/30'}`} aria-hidden="true">
    {baseHeights.map((height, index) => <span key={index} className={`${compact ? 'w-[3px]' : 'w-1.5'} rounded-full bg-current transition-[height,opacity] duration-150`} style={{ height: `${Math.max(compact ? 3 : 4, height * (0.27 + intensity * 0.73))}px`, opacity: active ? 0.75 + intensity * 0.25 : 0.45 }} />)}
  </div>;
}

function VoiceTutorContent() {
  const searchParams = useSearchParams();
  const topicFocus = searchParams.get('topic')?.trim() ?? '';
  const liveClassMode = true;
  const [visualContext, setVisualContext] = useState<VisualContext>({ type: 'whiteboard', topic: topicFocus || 'Live Class' });
  const [selectedStructure, setSelectedStructure] = useState('');
  const [courseName, setCourseName] = useState(searchParams.get('course')?.trim() || 'Pharmacology');
  const rag = useHybridStudyRAG();
  const courseSyllabusRef = useRef<string | null>(null);
  const clearRag=rag.clear;
  const validateRag=rag.validate;
  const [uploadedFileUrls, setUploadedFileUrls] = useState<string[]>([]);
  const approvedBucketModelUrlsRef = useRef<Set<string>>(new Set());
  const [liveStorageModelCount, setLiveStorageModelCount] = useState<number | null>(null);
  const [liveStorageNotice, setLiveStorageNotice] = useState('');
  const [uploadedMapUrls, setUploadedMapUrls] = useState<string[]>([]);
  const [materialProfiles, setMaterialProfiles] = useState<MaterialProfile[]>([]);
  const [focusText, setFocusText] = useState('');
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [status, setStatus] = useState('Your private study room is ready.');
  const [error, setError] = useState('');
  const [runtimeState, setRuntimeState] = useState<LiveRuntimeState>('READY');
  const [micLevel, setMicLevel] = useState(0);
  const [agentAudioSubscribed, setAgentAudioSubscribed] = useState(false);
  const [sessionSummary, setSessionSummary] = useState<SessionSummary | null>(null);
  const [permissionState, setPermissionState] = useState<PermissionState>('unknown');
  const [micState, setMicState] = useState<'waiting' | 'live' | 'silent' | 'error'>('waiting');
  const [audioState, setAudioState] = useState<'waiting' | 'ready' | 'playing' | 'blocked'>('waiting');
  const [tutorMuted, setTutorMuted] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [quota, setQuota] = useState<Quota | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number | null>(null);
  const remainingSecondsRef = useRef<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [liveStarted, setLiveStarted] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [pressToTalk, setPressToTalk] = useState(true);
  const [pressPhase, setPressPhase] = useState<'idle'|'holding'|'listening'|'processing'|'empty'>('idle');
  const [teachingPace,setTeachingPace]=useState(0.90);
  const teachingPaceRef=useRef(0.90);
  const visualExploreAtRef=useRef(0);
  useEffect(()=>{const saved=Number(localStorage.getItem('lensiq.teaching-pace'));if(saved>=0.8&&saved<=1.15){teachingPaceRef.current=saved;queueMicrotask(()=>setTeachingPace(saved));}},[]);
  const pressTurnRef = useRef<string | null>(null);
  const spokenCuesRef = useRef<SpokenCueQueue | null>(null);
  if (spokenCuesRef.current == null) { spokenCuesRef.current = new SpokenCueQueue(180); }
  const microphoneQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pressHeldRef = useRef(false);
  const [showTranscript, setShowTranscript] = useState(false);
  useEffect(() => {
    const handleMaterials = (event: Event) => {
      const urls = (event as CustomEvent<unknown>).detail;
      if (Array.isArray(urls)) setUploadedFileUrls(urls.filter((value): value is string => typeof value === 'string'));
    };
    window.addEventListener('lensiq:uploaded-materials', handleMaterials);
    return () => window.removeEventListener('lensiq:uploaded-materials', handleMaterials);
  }, []);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [ambienceEnabled, setAmbienceEnabled] = useState(false);
  const [ambienceOpen, setAmbienceOpen] = useState(false);
  const [ambienceId, setAmbienceId] = useState('cozy-beat');
  const [ambienceNotice, setAmbienceNotice] = useState('');
  const [ambienceVolume, setAmbienceVolume] = useState(0.26);
  const [recordingDownloadUrl, setRecordingDownloadUrl] = useState<string | null>(null);
  const [recordingReady, setRecordingReady] = useState(false);
  const roomRef = useRef<LiveKitRoom | null>(null);
  const [currentLiveRoom, setCurrentLiveRoom] = useState<LiveKitRoom | null>(null);
  const lesson = useLiveClassOrchestrator();
  const visualSync = useVisualSyncEngine(currentLiveRoom,sessionId);
  const [tutorFailure,setTutorFailure]=useState('');
  const [reconnectingTutor,setReconnectingTutor]=useState(false);
  const [boardPending,setBoardPending]=useState(true);
  const { begin: beginSyllabusLesson, navigate: navigateSyllabusLesson,
    finalize: finalizeSyllabusLesson, status: syllabusLessonStatus } = lesson;
  useEffect(() => {
    if (!connected || !sessionId || !currentLiveRoom) return;
    let active=true;
    void beginSyllabusLesson(sessionId,rag.ready?rag.syllabusId:null,currentLiveRoom)
      .catch(failure=>{if(active)setTutorFailure(failure instanceof Error?failure.message:'Tutor handshake failed');});
    return ()=>{active=false;};
  }, [connected, sessionId, currentLiveRoom, rag.ready, rag.syllabusId, beginSyllabusLesson]);
  useEffect(()=>{
    if(directTransport||!connected||!rag.ready||!boardPending||tutorFailure)return;
    const timer=window.setTimeout(()=>setTutorFailure('The lesson has not started yet.'),45000);
    return ()=>window.clearTimeout(timer);
  },[connected,rag.ready,boardPending,tutorFailure]);
  useEffect(()=>{
    if(directTransport||!connected||liveStarted||tutorMuted||audioState==='blocked'||tutorFailure||reconnectingTutor)return;
    const timer=window.setTimeout(()=>setTutorFailure('The tutor audio has not started yet.'),30000);
    return ()=>window.clearTimeout(timer);
  },[connected,liveStarted,tutorMuted,audioState,tutorFailure,reconnectingTutor]);
  const recoveryAttemptsRef=useRef(0);
  const [recoveryAttempts,setRecoveryAttempts]=useState(0);
  const reconnectTutor=useCallback(async()=>{
    if(directTransport||!sessionId||!currentLiveRoom||reconnectingTutor)return;
    setReconnectingTutor(true);
    try{
      setTutorFailure('');setBoardPending(!visualSync.cue);
      try{await beginSyllabusLesson(sessionId,rag.ready?rag.syllabusId:null,currentLiveRoom,true);}
      catch{
        const response=await fetch('/api/voice/reconnect',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId})});
        if(!response.ok)throw new Error((await response.json()).error||'Audio reconnection failed');
        await beginSyllabusLesson(sessionId,rag.ready?rag.syllabusId:null,currentLiveRoom,true);
      }
    }catch(e){setTutorFailure(e instanceof Error?e.message:'Unable to reconnect tutor');}
    finally{setReconnectingTutor(false);}
  },[sessionId,currentLiveRoom,reconnectingTutor,beginSyllabusLesson,rag.ready,rag.syllabusId,visualSync.cue]);
  useEffect(()=>{
    if(!connected){recoveryAttemptsRef.current=0;queueMicrotask(()=>setRecoveryAttempts(0));return;}
    const providerPreparationBlocked=/could not authorize|rate-limited|did not pass LenxiQ’s medical\/source checks/i.test(tutorFailure);
    if(!tutorFailure||providerPreparationBlocked||reconnectingTutor||recoveryAttemptsRef.current>=2)return;
    const timer=window.setTimeout(()=>{recoveryAttemptsRef.current++;setRecoveryAttempts(recoveryAttemptsRef.current);void reconnectTutor();},recoveryAttemptsRef.current?4000:1000);
    return()=>window.clearTimeout(timer);
  },[connected,tutorFailure,reconnectingTutor,reconnectTutor]);
  useEffect(()=>{if(connected&&voiceActive){recoveryAttemptsRef.current=0;queueMicrotask(()=>setRecoveryAttempts(0));}},[connected,voiceActive]);
  const conversationIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const modelDiscoveryAbortRef = useRef<AbortController | null>(null);
  const startingRef = useRef(false);
  const messagesRef = useRef<Message[]>([]);
  const transcriptIdsRef = useRef(new Set<string>());
  const audioContainerRef = useRef<HTMLDivElement>(null);
  const inputDuckedRef=useRef(false);
  const audioElementsRef = useRef(new Map<string, HTMLAudioElement>());
  const ambienceAudioRef = useRef<HTMLAudioElement>(null);
  const ambienceGraphRef = useRef<AmbienceGraph | null>(null);
  const playbackContextRef = useRef<AudioContext | null>(null);
  const micMonitorRef = useRef<MicMonitor | null>(null);
  const sessionStartedAtRef = useRef<number | null>(null);
  const sessionDeadlineAtRef = useRef<number | null>(null);
  const elapsedSecondsRef = useRef(0);
  const runtimeStateRef = useRef<LiveRuntimeState>('READY');
  const runtimeStateBeforeReconnectRef = useRef<LiveRuntimeState>('READY');
  const tutorMutedRef = useRef(false);
  const setInputDucked=useCallback((ducked:boolean)=>{inputDuckedRef.current=ducked;audioElementsRef.current.forEach(el=>{el.muted=ducked||tutorMutedRef.current;});},[]);
  const agentAudioSubscribedRef = useRef(false);
  const recordingRef = useRef<RecordingBundle | null>(null);
  const recordingDownloadUrlRef = useRef<string | null>(null);
  const endingRef = useRef(false);
  const wrapupTimeoutRef = useRef<number | null>(null);
  const endSessionRef = useRef<(message?: string) => Promise<void>>(async () => undefined);
  const uploadedMaterialPathsRef = useRef<string[]>([]);
  const visualContextRef = useRef<VisualContext>(visualContext);
  const explicitVisualThisTurnRef = useRef(false);
  const teachingStepsRef = useRef<string[]>([]);
  const workerContinuationRef = useRef(false);
  const [autoLesson, setAutoLesson] = useState(true);
  const autoLessonRef = useRef(true);
  const lessonSegmentCompleteRef = useRef(false);
  const lessonSegmentCountRef = useRef(0);
  const tutorSpeakingRef = useRef(false);
  const lastTutorActivityAtRef = useRef(0);
  const tutorSpokeThisSegmentRef = useRef(false);
  const lastLearnerSpeechAtRef = useRef(0);
  const [lastHeard, setLastHeard] = useState('');
  const lessonContinueTimerRef = useRef<number | null>(null);
  const visualRevisionRef = useRef(0);
  const pendingHighlightRef = useRef<{ structureId: string; color?: string } | null>(null);
  const learnerModelFocusUntilRef = useRef(0);
  const unrelatedVisualStepsRef = useRef(0);
  const historyRef = useRef<HTMLDivElement>(null);
  const ambience = useMemo(() => SOUNDSCAPES.find((item) => item.id === ambienceId) ?? SOUNDSCAPES[0], [ambienceId]);

  const startWrapupGrace = useCallback((message: string) => {
    if (endingRef.current || wrapupTimeoutRef.current !== null) return;
    runtimeStateRef.current = 'WRAPPING';
    setRuntimeState('WRAPPING');
    setStatus('The tutor is closing with the final puzzle questions.');
    setError('');
    wrapupTimeoutRef.current = window.setTimeout(() => {
      wrapupTimeoutRef.current = null;
      if (!endingRef.current) void endSessionRef.current(message);
    }, 35_000);
  }, [setError]);

  const updateVisualContext = (next: VisualContext) => {
    visualContextRef.current = next;
    visualRevisionRef.current += 1;
    setVisualContext(next);
    if (next.type === 'media' && roomRef.current) {
      void roomRef.current.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'visual_displayed', mediaUrl:next.mediaUrl, caption:next.caption || ''})), {reliable:true, topic:'lensiq.live_class.visual_feedback'}).catch(() => undefined);
    }
  };

  useEffect(() => {
    const handleUploadedMaterials = (event: Event) => {
      const detail = (event as CustomEvent<{ urls?: string[]; mapUrls?: string[]; paths?: string[]; profiles?: MaterialProfile[] } | string[]>).detail;
      setUploadedFileUrls(Array.isArray(detail) ? detail : detail?.urls ?? []);
      setUploadedMapUrls(Array.isArray(detail) ? [] : detail?.mapUrls ?? []);
      uploadedMaterialPathsRef.current = Array.isArray(detail) ? [] : detail?.paths ?? [];
      setMaterialProfiles(Array.isArray(detail) ? [] : detail?.profiles ?? []);
    };
    window.addEventListener('lensiq:uploaded-materials', handleUploadedMaterials);
    return () => window.removeEventListener('lensiq:uploaded-materials', handleUploadedMaterials);
  }, []);

  useEffect(() => { conversationIdRef.current = conversationId; }, [conversationId]);
  useEffect(() => { runtimeStateRef.current = runtimeState; }, [runtimeState]);
  useEffect(() => { tutorMutedRef.current = tutorMuted; }, [tutorMuted]);
  useEffect(() => { agentAudioSubscribedRef.current = agentAudioSubscribed; }, [agentAudioSubscribed]);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { recordingDownloadUrlRef.current = recordingDownloadUrl; }, [recordingDownloadUrl]);
  useEffect(() => {
    autoLessonRef.current = autoLesson;
    if (!autoLesson && lessonContinueTimerRef.current !== null) {
      window.clearTimeout(lessonContinueTimerRef.current);
      lessonContinueTimerRef.current = null;
    }
  }, [autoLesson]);

  // A fixed response timer is unsafe for long spoken lessons: LLM generation,
  // synthesis and WebRTC playback are distinct asynchronous stages. Only offer
  // non-destructive status guidance if *no* activity is observed.
  useEffect(() => {
    if (!connected || (runtimeState !== 'THINKING' && runtimeState !== 'GREETING')) return;
    const timer = window.setTimeout(() => {
      if (runtimeStateRef.current !== runtimeState || endingRef.current || tutorSpeakingRef.current) return;
      if (Date.now() - lastTutorActivityAtRef.current < 40_000) return;
      setStatus(runtimeState === 'GREETING'
        ? 'Your tutor is joining the voice room. Keep the class open while the connection completes.'
        : 'The tutor is preparing the next explanation. You can speak or interrupt at any time.');
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [connected, runtimeState]);

  useEffect(() => {
    if (directTransport || !connected || studioOpen) return;
    const timer = window.setTimeout(() => {
      setStudioOpen(true);
      setStatus('Your private studio is open. The tutor is still reconnecting its voice path; tap Enable tutor audio when the room settles.');
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [connected, studioOpen]);

  const loadHistory = useCallback(async () => {
    const response = await fetch('/api/teaching/conversations?sessionType=live_class');
    if (!response.ok) return;
    const data = await response.json();
    setConversations(data.conversations ?? []);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetch('/api/teaching/conversations?sessionType=live_class').then((response) => response.ok ? response.json() : null).then((data) => { if (data) setConversations(data.conversations ?? []); });
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    const outside = (event: PointerEvent) => { if (historyRef.current && !historyRef.current.contains(event.target as Node)) setHistoryOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setHistoryOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [historyOpen]);

  useEffect(() => {
    if (!connected || !sessionId || !liveStarted) return;
    const heartbeat = window.setInterval(() => {
      void fetch('/api/voice/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, action: 'heartbeat', durationSeconds: elapsedSecondsRef.current }),
      }).then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (typeof data.remainingVoiceMinutes === 'number') {
          const remaining = Math.max(0, data.remainingVoiceMinutes * 60 - (elapsedSecondsRef.current % 60));
          remainingSecondsRef.current = remaining;
          setRemainingSeconds(remaining);
        }
        if (data.shouldEnd && !endingRef.current) {
          if (data.reason === 'session_time_limit' || data.reason === 'voice_balance_empty') {
            startWrapupGrace(data.message || 'The Live Class has ended after its final puzzle questions.');
          } else {
            void endSessionRef.current(data.message || 'Your Live Class access has ended.');
          }
        }
      }).catch(() => undefined);
    }, 30000);
    return () => window.clearInterval(heartbeat);
  }, [connected, liveStarted, sessionId, startWrapupGrace]);

  useEffect(() => {
    if (!connected) return;
    const timer = window.setInterval(() => {
      if (sessionStartedAtRef.current) {
        // Background mobile tabs throttle intervals; derive from real time.
        elapsedSecondsRef.current = Math.max(0, Math.floor((Date.now() - sessionStartedAtRef.current) / 1000));
        setElapsedSeconds(elapsedSecondsRef.current);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [connected, liveStarted]);

  useEffect(() => {
    if (!connected || !liveStarted || sessionDeadlineAtRef.current === null) return;
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((sessionDeadlineAtRef.current! - Date.now()) / 1000));
      remainingSecondsRef.current = next;
      setRemainingSeconds(next);
      if (next === 0) startWrapupGrace('Your Live Class has ended after its final puzzle questions. The session is saved in History.');
    }, 1000);
    return () => window.clearInterval(timer);
  }, [connected, liveStarted, startWrapupGrace]);

  const persistMessage = async (id: string, message: Message) => {
    await fetch('/api/teaching/messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId: id, role: message.role, content: message.content }) });
  };

  const publishVisualFeedback = (feedback: Record<string, unknown>) => {
    if (directTransport) {
      const type = feedback.type;
      const question = type === 'concept_selected' ? 'Explain this teaching point: ' + String(feedback.concept || '')
        : type === 'structure_selected' ? 'Explain the selected structure in this lesson: ' + String(feedback.structureId || '')
        : type === 'simulation_result' ? 'Explain this simulation result and its clinical meaning: ' + JSON.stringify(feedback).slice(0, 700)
        : type === 'media_selected' ? 'Explain this selected part of the current diagram: ' + JSON.stringify(feedback).slice(0, 700) : '';
      if (question) void directClass.askText(question);
      return;
    }
    const room = roomRef.current;
    if (!room) return;
    const payload = new TextEncoder().encode(JSON.stringify({ version: 1, ...feedback }));
    void room.localParticipant.publishData(payload, { reliable: true, topic: 'lensiq.live_class.visual_feedback' })
      .catch(() => {
        if (feedback.type !== 'simulation_state') setStatus('Your selection could not reach the tutor. Please try again.');
      });
  };

  const applyTutorTranscript = (content: string) => {
    const spokenText = content.trim();
    if (!spokenText || /(?:Resume the current medical lesson from exactly where you stopped|Develop the NEXT important subtopic|Do not restart the introduction|Keep teaching naturally until the learner interrupts)/i.test(spokenText)) return;
    const boardVisual: VisualContext = {type:'whiteboard',topic:topicFocus||courseName};
    if (!shouldApplyTutorTranscriptVisual(spokenText, boardVisual)) return;
    const point = conciseLessonPoint(spokenText);
    if (!point || teachingStepsRef.current.at(-1)===point) return;
    const current = visualContextRef.current;
    // eslint-disable-next-line react-hooks/purity -- Invoked only from remote playback events.
    const modelFocusLocked = current.type === 'model' && Date.now() < learnerModelFocusUntilRef.current;
    if (current.type !== 'whiteboard') {
      unrelatedVisualStepsRef.current += 1;
      if (modelFocusLocked || unrelatedVisualStepsRef.current < 2) return;
      unrelatedVisualStepsRef.current = 0;
      teachingStepsRef.current = [];
    }
    teachingStepsRef.current = [...teachingStepsRef.current,point].slice(-48);
    updateVisualContext({type:'whiteboard',topic:topicFocus||courseName,markdown:teachingStepsRef.current.map(step=>'- '+step).join('\n')});
  };

  // Cues now travel in the same output queue as the corresponding speech.
  // Keep this reset for older worker compatibility; no estimated reading timer.
  const clearVisualSpeechQueue = () => { unrelatedVisualStepsRef.current = 0; };

  const clearLessonContinueTimer = () => {
    if (lessonContinueTimerRef.current !== null) {
      window.clearTimeout(lessonContinueTimerRef.current);
      lessonContinueTimerRef.current = null;
    }
  };

  const requestNextLessonSegment = () => {
    if (workerContinuationRef.current || !autoLessonRef.current || !lessonSegmentCompleteRef.current
      || !tutorSpokeThisSegmentRef.current || tutorSpeakingRef.current
      || lessonSegmentCountRef.current >= 180) return;
    if (lessonContinueTimerRef.current !== null) return;
    lessonContinueTimerRef.current = window.setTimeout(() => {
      lessonContinueTimerRef.current = null;
      const room = roomRef.current;
      if (!room || workerContinuationRef.current || !autoLessonRef.current || !lessonSegmentCompleteRef.current
        || tutorSpeakingRef.current || room.localParticipant.isSpeaking
        || runtimeStateRef.current === 'ERROR' || runtimeStateRef.current === 'ENDING'
        || runtimeStateRef.current === 'WRAPPING') return;
      if (Date.now()-lastLearnerSpeechAtRef.current < 900) {requestNextLessonSegment();return;}
      lessonSegmentCompleteRef.current = false;
      tutorSpokeThisSegmentRef.current = false;
      lessonSegmentCountRef.current += 1;
      const payload = new TextEncoder().encode(JSON.stringify({ type: 'lesson_continue', segment: lessonSegmentCountRef.current }));
      void room.localParticipant.publishData(payload, { reliable: true, topic: 'lensiq.live_class.lesson_control' })
        .catch(() => { lessonSegmentCompleteRef.current = true; });
    }, 1100);
  };

  const materialBranches = Array.from(new Set(materialProfiles.flatMap((profile) => profile.detectedBranches)));
  const materialPrimaryBranch = materialProfiles.find((profile) => profile.primaryBranch)?.primaryBranch ?? null;
  const materialContext = materialProfiles.length > 0
    ? { primaryBranch: materialPrimaryBranch, branches: materialBranches, sources: materialProfiles.map((profile) => profile.sourceFileName).slice(0, 20) }
    : null;
  const directClass = useDirectDeepgramClass({
    sessionId, syllabusId: rag.ready ? rag.syllabusId : null, conversationId, courseName, pace: teachingPace, muted: tutorMuted,
    onVisual: (cue, index, packet) => {
      visualSync.applyDirectCue(cue, index, packet);
      if (cue.mode === 'anatomy_3d' && cue.asset_url && isApprovedMedicalModelUrl(cue.asset_url)) updateVisualContext({ type: 'model', modelUrl: cue.asset_url, title: cue.title, structureId: cue.structure_id });
      else if (cue.mode === 'molecule_3d' && cue.asset_url && isApprovedMoleculeModelUrl(cue.asset_url)) { const molecule = getMoleculeAsset(cue.asset_url); if (molecule) updateVisualContext({ type: 'molecule', ...molecule }); }
      else if (cue.mode === 'physiology_sim') updateVisualContext({ type: 'simulation', preset: cue.structure_id as PhysiologyPreset, title: cue.title });
      else updateVisualContext({ type: 'whiteboard', topic: cue.title, markdown: cue.steps.map(step => '- ' + step).join('\n') });
    },
    onTranscript: (role, content) => { if (!content.trim()) return; const message: Message = { role, content: content.trim() }; setMessages(previous => [...previous, message]); messagesRef.current = [...messagesRef.current, message]; if (conversationId) void persistMessage(conversationId, message); },
    onPlayback: () => {
      if (endingRef.current) return;
      if (!sessionStartedAtRef.current) sessionStartedAtRef.current = classroomEventTime() - elapsedSecondsRef.current * 1000;
      setBoardPending(false); setLiveStarted(true); setStudioOpen(true); setAudioState('playing'); setRuntimeState('TEACHING'); setError('');
    },
    onStatus: setStatus, onError: (message) => directFailure(new Error(message)), onComplete: () => { void endSessionRef.current('Lesson complete. Your class is saved in History.'); },
  });

  const stopDirectClass = directClass.stop;
  const directFailure = (failure: unknown) => {
    if (endingRef.current) return;
    if (sessionStartedAtRef.current) elapsedSecondsRef.current = Math.floor((classroomEventTime() - sessionStartedAtRef.current) / 1000);
    sessionStartedAtRef.current = null;
    setElapsedSeconds(elapsedSecondsRef.current); setLiveStarted(false); setBoardPending(false); setAudioState('waiting');
    setError(failure instanceof Error ? failure.message : 'Direct classroom audio failed');
    setStatus('Class paused · retry audio'); setRuntimeState('ERROR'); setConnecting(false);
  };
  const retryDirectAudio = async () => {
    if (startingRef.current) return;
    startingRef.current = true; setError(''); setBoardPending(true); setStatus('Retrying classroom audio…');
    try { await directClass.retry(); } catch (failure) { directFailure(failure); } finally { startingRef.current = false; }
  };
  const createConversation = async () => {
    const title = topicFocus ? `Live Class · ${topicFocus}` : `Live Class · ${courseName}`;
    const response = await fetch('/api/teaching/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ courseName, title, sessionType: 'live_class' }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Unable to create the Live Class history. Please sign in again and retry.');
    setConversationId(data.conversation.id);
    conversationIdRef.current = data.conversation.id;
    setConversations((previous) => [data.conversation, ...previous]);
    return data.conversation as Conversation;
  };

  const toggleHistoryPin = async (conversation: Conversation) => {
    const action = conversation.is_pinned ? 'unpin' : 'pin';
    const response = await fetch(`/api/teaching/conversations/${conversation.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
    if (!response.ok) { setError('Unable to update the pinned state.'); return; }
    const data = await response.json();
    setConversations((previous) => previous.map((item) => item.id === conversation.id ? data.conversation : item).sort((left, right) => Number(Boolean(right.is_pinned)) - Number(Boolean(left.is_pinned)) || new Date(right.updated_at).getTime() - new Date(left.updated_at).getTime()));
  };

  const deleteHistoryConversation = async (conversation: Conversation) => {
    if (!window.confirm(`Delete ${conversation.title}? Its saved transcript will leave History.`)) return;
    const response = await fetch(`/api/teaching/conversations/${conversation.id}`, { method: 'DELETE' });
    if (!response.ok) { setError('Unable to delete this Live Class history.'); return; }
    setConversations((previous) => previous.filter((item) => item.id !== conversation.id));
    if (conversationIdRef.current === conversation.id) { setConversationId(null); conversationIdRef.current = null; setMessages([]); setReplaying(false); setStatus('History item deleted. Start a new Live Class when you are ready.'); }
    setHistoryOpen(false);
  };

  const loadConversation = async (id: string) => {
    if (connected) return;
    const response = await fetch(`/api/teaching/conversations/${id}`);
    if (!response.ok) { setError('Unable to reopen this Live Class history.'); return; }
    const data = await response.json();
    setConversationId(data.conversation.id);
    conversationIdRef.current = data.conversation.id;
    setCourseName(data.conversation.course_name);
    setMessages((data.messages ?? []).filter((message: Message) => message.role === 'assistant'));
    const recordingResponse = await fetch(`/api/voice/recording?conversationId=${encodeURIComponent(id)}`);
    const recordingData = recordingResponse.ok ? await recordingResponse.json().catch(() => ({})) : {};
    if (recordingData.recording?.signedUrl) { setRecordingDownloadUrl(recordingData.recording.signedUrl); setRecordingReady(true); } else { setRecordingDownloadUrl(null); setRecordingReady(false); }
    setReplaying(true);
    setHistoryOpen(false);
    setStatus('Saved class replay. Start a new room when you want to continue aloud.');
  };

  const addRecordingTrack = (track: LiveKitTrack) => {
    const bundle = recordingRef.current;
    if (!bundle || track.kind !== 'audio') return;
    const mediaTrack = track.mediaStreamTrack;
    if (bundle.sources.has(mediaTrack.id)) return;
    const source = bundle.context.createMediaStreamSource(new MediaStream([mediaTrack]));
    source.connect(bundle.destination);
    bundle.sources.set(mediaTrack.id, source);
  };

  const startRecording = async (localTrack: LiveKitTrack | undefined) => {
    if (typeof MediaRecorder === 'undefined' || recordingRef.current) return;
    const AudioContextConstructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextConstructor) return;
    const context = new AudioContextConstructor();
    await context.resume();
    const destination = context.createMediaStreamDestination();
    const mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((candidate) => MediaRecorder.isTypeSupported(candidate));
    const recorder = new MediaRecorder(destination.stream, mimeType ? { mimeType } : undefined);
    const bundle: RecordingBundle = { context, destination, recorder, sources: new Map(), chunks: [] };
    recorder.ondataavailable = (event) => { if (event.data.size) bundle.chunks.push(event.data); };
    recordingRef.current = bundle;
    if (localTrack) addRecordingTrack(localTrack);
    roomRef.current?.remoteParticipants.forEach((participant) => participant.audioTrackPublications.forEach((publication) => {
      if (publication.track) addRecordingTrack(publication.track);
    }));
    recorder.start(1000);
  };

  const stopRecording = useCallback(async (): Promise<Blob | null> => {
    const bundle = recordingRef.current;
    if (!bundle) return null;
    recordingRef.current = null;
    await new Promise<void>((resolve) => {
      if (bundle.recorder.state === 'inactive') { resolve(); return; }
      bundle.recorder.addEventListener('stop', () => resolve(), { once: true });
      bundle.recorder.stop();
    });
    bundle.sources.forEach((source) => source.disconnect());
    await bundle.context.close().catch(() => undefined);
    const blob = new Blob(bundle.chunks, { type: bundle.recorder.mimeType || 'audio/webm' });
    if (blob.size) {
      if (recordingDownloadUrlRef.current) URL.revokeObjectURL(recordingDownloadUrlRef.current);
      setRecordingDownloadUrl(URL.createObjectURL(blob));
      setRecordingReady(true);
      return blob;
    }
    return null;
  }, []);

  const stopMicMonitor = () => {
    const monitor = micMonitorRef.current;
    if (!monitor) return;
    cancelAnimationFrame(monitor.frame);
    monitor.source.disconnect();
    void monitor.context.close().catch(() => undefined);
    micMonitorRef.current = null;
    setMicLevel(0);
  };

  useEffect(() => () => {
    audioElementsRef.current.forEach((element) => {
      element.pause();
      element.remove();
    });
    audioElementsRef.current.clear();
    roomRef.current?.disconnect();
    spokenCuesRef.current?.clear();
    stopMicMonitor();
    ambienceAudioRef.current?.pause();
    void ambienceGraphRef.current?.context.close().catch(() => undefined);
    ambienceGraphRef.current = null;
    void playbackContextRef.current?.close().catch(() => undefined);
    if (recordingDownloadUrlRef.current) URL.revokeObjectURL(recordingDownloadUrlRef.current);
  }, []);

  useEffect(() => {
    const gain = ambienceGraphRef.current?.gain;
    if (gain) gain.gain.setTargetAtTime(ambienceEnabled ? ambienceVolume * (voiceActive ? 0.55 : 1) : 0, gain.context.currentTime, 0.08);
  }, [ambienceEnabled, ambienceVolume, voiceActive]);

  const startMicMonitor = async (track: MediaStreamTrack) => {
    stopMicMonitor();
    const AudioContextConstructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextConstructor) return;
    const context = new AudioContextConstructor();
    await context.resume();
    const source = context.createMediaStreamSource(new MediaStream([track]));
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const monitor: MicMonitor = { context, source, analyser, frame: 0, sampleCount: 0, lastUiLevel: 0 };
    micMonitorRef.current = monitor;
    clientStage('MIC_SIGNAL_MONITOR_STARTED', { trackId: track.id, contextState: context.state });
    const sample = () => {
      if (micMonitorRef.current !== monitor) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const value of data) { const centered = (value - 128) / 128; sum += centered * centered; }
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(1, rms * 5);
      if (level > 0.09 && !micMuted) {
        lastLearnerSpeechAtRef.current = Date.now();
        clearLessonContinueTimer();
      }
      monitor.sampleCount += 1;
      if (monitor.sampleCount % 6 === 0 && Math.abs(level - monitor.lastUiLevel) > 0.025) {
        monitor.lastUiLevel = level;
        setMicLevel(level);
      }
      monitor.frame = requestAnimationFrame(sample);
    };
    sample();
  };

  const unlockPlaybackAudio = async () => {
    const AudioContextConstructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextConstructor) return null;
    const context = playbackContextRef.current ?? new AudioContextConstructor();
    playbackContextRef.current = context;
    if (context.state === 'suspended') await context.resume();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.01);
    return context;
  };

  const startTutorPcmProbe = (track: LiveKitTrack) => {
    const mediaTrack = track.mediaStreamTrack;
    type BrowserAudioFrame = { numberOfFrames: number; numberOfChannels: number; copyTo: (destination: Float32Array, options: { planeIndex: number }) => void; close: () => void };
    type BrowserTrackProcessor = new (options: { track: MediaStreamTrack }) => { readable: ReadableStream<BrowserAudioFrame> };
    const Processor = (window as unknown as { MediaStreamTrackProcessor?: BrowserTrackProcessor }).MediaStreamTrackProcessor;
    if (track.kind !== 'audio' || !mediaTrack || !Processor || (window as typeof window & { __lensiqRemotePcmProbeStarted?: boolean }).__lensiqRemotePcmProbeStarted) return;
    Object.defineProperty(window, '__lensiqRemotePcmProbeStarted', { configurable: true, value: true });
    const clone = mediaTrack.clone();
    const processor = new Processor({ track: clone });
    const reader = processor.readable.getReader();
    let windows = 0;
    let sumRms = 0;
    let maxRms = 0;
    Object.defineProperty(window, '__lensiqRemotePcmProbe', { configurable: true, value: { windows, maxRms, avgRms: 0, nonSilent: false, status: 'running' } });
    void (async () => {
      const started = performance.now();
      try {
        while (performance.now() - started < 7000 && windows < 350) {
          const result = await reader.read();
          if (result.done) break;
          const frame = result.value;
          const buffer = new Float32Array(frame.numberOfFrames * frame.numberOfChannels);
          frame.copyTo(buffer, { planeIndex: 0 });
          let sumSquares = 0;
          for (const sample of buffer) sumSquares += sample * sample;
          const rms = Math.sqrt(sumSquares / Math.max(1, buffer.length));
          windows += 1;
          sumRms += rms;
          maxRms = Math.max(maxRms, rms);
          Object.defineProperty(window, '__lensiqRemotePcmProbe', { configurable: true, value: { windows, maxRms, avgRms: sumRms / windows, nonSilent: maxRms > 0.001, status: 'running' } });
          frame.close();
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        clone.stop();
        Object.defineProperty(window, '__lensiqRemotePcmProbe', { configurable: true, value: { windows, maxRms, avgRms: windows ? sumRms / windows : 0, nonSilent: maxRms > 0.001, status: 'complete' } });
      }
    })();
  };

  // Only confirmed remote speech may start the class, not a silent audio track.
  const markFirstTutorSpeech = () => {
    if (sessionStartedAtRef.current || endingRef.current || !roomRef.current) return;
    // eslint-disable-next-line react-hooks/purity -- First remote speech event, never render.
    sessionStartedAtRef.current = Date.now();
    elapsedSecondsRef.current = 0;
    setElapsedSeconds(0);
    setLiveStarted(true);
    setTutorFailure(previous=>previous.startsWith('No tutor audio')?'':previous);
    setStudioOpen(true);
    runtimeStateRef.current = 'TEACHING';
    setRuntimeState('TEACHING');
    setError('');
    setStatus('LenxiQ AI is speaking. You can interrupt at any time.');
    clientStage('FIRST_TUTOR_SPEECH_CONFIRMED');
  };

  const tutorTrackKey = (track: LiveKitTrack) => track.sid ?? track.mediaStreamTrack.id;

  const playTutorAudioElements = async () => {
    const room = roomRef.current;
    if (room && !room.canPlaybackAudio) await room.startAudio();
    await playbackContextRef.current?.resume();
    await Promise.all(Array.from(audioElementsRef.current.values()).map(async (element) => {
      element.muted = tutorMutedRef.current || inputDuckedRef.current;
      element.volume = tutorMutedRef.current ? 0 : 1;
      await element.play();
    }));
  };

  const attachAudioTrack = (track: LiveKitTrack) => {
    if (track.kind !== 'audio') return;
    const key = tutorTrackKey(track);
    const existingElement = audioElementsRef.current.get(key);
    if (existingElement?.isConnected) {
      void existingElement.play().catch(() => undefined);
      return;
    }
    startTutorPcmProbe(track);
    addRecordingTrack(track);
    const element = track.attach();
    clientStage('AGENT_AUDIO_TRACK_SUBSCRIBED', { trackId: track.sid ?? track.mediaStreamTrack.id, elementKind: element.tagName });
    element.autoplay = true;
    element.muted = tutorMutedRef.current || inputDuckedRef.current;
    element.volume = tutorMutedRef.current ? 0 : 1;
    if ('setVolume' in track && typeof track.setVolume === 'function') track.setVolume(tutorMutedRef.current ? 0 : 1);
    element.setAttribute('playsinline', 'true');
    element.setAttribute('aria-hidden', 'true');
    audioContainerRef.current?.appendChild(element);
    audioElementsRef.current.set(key, element);
    void element.play().then(() => {
      element.muted = tutorMutedRef.current || inputDuckedRef.current;
      element.volume = tutorMutedRef.current ? 0 : 1;
      clientStage('AGENT_AUDIO_PLAYBACK_STARTED');
      setError('');
      setAudioState(tutorMutedRef.current ? 'ready' : 'playing');
      // Track playback can succeed while the tutor is still silent.
      // Wait for remote speaking activity before showing Listening or time.
    }).catch((playbackError) => {
      // The remote track can arrive after the original button gesture on
      // mobile browsers. Keep the room healthy and let the explicit audio
      // button retry playback in a user gesture.
      clientStage('AGENT_AUDIO_PLAYBACK_BLOCKED', { error: String(playbackError) });
      setAudioState('blocked');
      setStatus('Your tutor is connected, but your browser blocked playback. Tap Enable tutor audio to hear the lesson.');
    });
  };

  const requestMicrophone = async (): Promise<MediaStreamTrack | null> => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser does not provide microphone access.');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: { ideal: 1 } }, video: false });
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('No microphone track was returned by the phone.');
      setPermissionState('granted');
      clientStage('MIC_PERMISSION_GRANTED');
      clientStage('MIC_TRACK_CREATED', { trackId: track.id, enabled: track.enabled, readyState: track.readyState });
      return track;
    } catch (permissionError) {
      setPermissionState('denied');
      setError(friendlyError(permissionError));
      return null;
    }
  };

  const playAmbience = async (selected: Soundscape = ambience) => {
    const audio = ambienceAudioRef.current;
    if (!audio) return;
    audio.pause();
    audio.src = selected.src;
    audio.volume = 1;
    audio.muted = false;
    const AudioContextConstructor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextConstructor) throw new Error('This browser does not provide a Web Audio output.');
    const ambienceGraph = ambienceGraphRef.current ?? (() => {
      const context = new AudioContextConstructor();
      const source = context.createMediaElementSource(audio);
      const gain = context.createGain();
      source.connect(gain).connect(context.destination);
      const graph = { context, source, gain };
      ambienceGraphRef.current = graph;
      return graph;
    })();
    await ambienceGraph.context.resume();
    ambienceGraph.gain.gain.setTargetAtTime(ambienceVolume, ambienceGraph.context.currentTime, 0.04);
    await audio.play();
    setAmbienceEnabled(true);
    clientStage('AMBIENCE_PLAYBACK_STARTED', { soundscape: selected.id, volume: ambienceVolume });
    setAmbienceNotice(`${selected.label} is on at a gentle volume. It automatically ducks while LenxiQ AI speaks.`);
  };

  const toggleAmbience = async () => {
    const audio = ambienceAudioRef.current;
    if (!audio) return;
    if (ambienceEnabled) {
      audio.pause();
      setAmbienceEnabled(false);
      setAmbienceNotice('Ambience is off.');
      return;
    }
    try { await playAmbience(); } catch (ambienceError) { clientStage('AMBIENCE_PLAYBACK_BLOCKED', { error: String(ambienceError) }); setAmbienceNotice('Ambience could not start. Tap again, then raise phone media volume and check Bluetooth output.'); }
  };

  const selectAmbience = async (id: string) => {
    const selected = SOUNDSCAPES.find((item) => item.id === id) ?? SOUNDSCAPES[0];
    setAmbienceId(selected.id);
    setAmbienceOpen(false);
    try { await playAmbience(selected); } catch { setAmbienceNotice('Tap Ambience again to enable this sound.'); }
  };

  const endSession = useCallback(async (message = 'Live Class ended. Your spoken lesson is saved in History.') => {
    if (endingRef.current) return;
    endingRef.current = true;
    spokenCuesRef.current?.clear();
    pressHeldRef.current = false;
    pressTurnRef.current = null;
    setPressPhase('idle');
    modelDiscoveryAbortRef.current?.abort();
    if (wrapupTimeoutRef.current !== null) {
      window.clearTimeout(wrapupTimeoutRef.current);
      wrapupTimeoutRef.current = null;
    }
    setRuntimeState('ENDING');
    clearLessonContinueTimer();
    clearVisualSpeechQueue();
    lessonSegmentCompleteRef.current = false;
    const activeSessionId = sessionIdRef.current;
    const activeConversationId = conversationIdRef.current;
    const durationSeconds = sessionStartedAtRef.current ? Math.max(1, Math.floor((classroomEventTime()-sessionStartedAtRef.current)/1000)) : elapsedSecondsRef.current;
    if (directTransport) stopDirectClass();
    stopMicMonitor();
    audioElementsRef.current.forEach((element) => {
      element.pause();
      element.remove();
    });
    audioElementsRef.current.clear();
    roomRef.current?.disconnect();
    roomRef.current = null;
    setCurrentLiveRoom(null);
    clearRag();
    // Release the class and purge its sources even if a mobile recording upload stalls.
    const endRequest=activeSessionId?fetch(directTransport ? '/api/live-class/session' : '/api/voice/session',{method:directTransport?'DELETE':'POST',headers:{'Content-Type':'application/json'},
      keepalive:true,body:JSON.stringify({sessionId:activeSessionId,action:'end',durationSeconds})}).catch(()=>null):null;
    const recordingBlob = await stopRecording();
    let recordingUploadNotice = '';
    if (activeConversationId && recordingBlob) {
      // Vercel Function payloads are capped at 4.5 MB. Upload the full recording
      // straight to the learner-owned Supabase bucket with a short-lived token.
      try {
        const mimeType = recordingBlob.type || 'audio/webm';
        const prepare = await fetch('/api/voice/recording', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'prepare', conversationId: activeConversationId, mimeType }),
        });
        if (!prepare.ok) throw new Error('Unable to prepare the recording upload');
        const signed = await prepare.json() as { bucket?: string; path?: string; token?: string };
        if (!signed.path || !signed.token || signed.bucket !== 'live-class-recordings') {
          throw new Error('The recording upload authorization was incomplete');
        }
        const { createClient } = await import('@/lib/supabase/client');
        const storage = createClient().storage.from('live-class-recordings');
        const fileName = signed.path.split('/').pop() || 'recording.webm';
        const upload = await storage.uploadToSignedUrl(
          signed.path, signed.token,
          new File([recordingBlob], fileName, { type: mimeType }),
          { contentType: mimeType },
        );
        if (upload.error) throw upload.error;
        const complete = await fetch('/api/voice/recording', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'complete', conversationId: activeConversationId, path: signed.path }),
        });
        if (!complete.ok) throw new Error('Unable to attach the uploaded recording to History');
      } catch (uploadError) {
        console.warn('Live Class recording was retained locally but not saved to History',
          uploadError instanceof Error ? uploadError.name : 'unknown_error');
        recordingUploadNotice = 'Your class recording is available to download on this device, but the cloud copy could not be saved. Please download it before leaving this page.';
      }
    }
    if (uploadedMaterialPathsRef.current.length > 0) {
      const paths = uploadedMaterialPathsRef.current;
      uploadedMaterialPathsRef.current = [];
      try {
        const { createClient } = await import('@/lib/supabase/client');
        await createClient().storage.from('ephemeral_class_materials').remove(paths);
      } catch (cleanupError) {
        console.warn('Ephemeral Live Class material cleanup failed:', cleanupError);
      }
    }
    setUploadedFileUrls([]);
    setUploadedMapUrls([]);
    window.dispatchEvent(new CustomEvent('lensiq:clear-uploaded-materials'));
    setSessionSummary({ topic: topicFocus || courseName, durationSeconds, turns: messagesRef.current.filter((item) => item.role === 'user').length, recordingAvailable: Boolean(recordingBlob?.size) });
    sessionStartedAtRef.current = null;
    sessionDeadlineAtRef.current = null;
    setLiveStarted(false);
    lastTutorActivityAtRef.current = 0;
    setStudioOpen(false);
    ambienceAudioRef.current?.pause();
    setAmbienceEnabled(false);
    setConnected(false);
    setVoiceActive(false);
    setSessionId(null);
    sessionIdRef.current = null;
    remainingSecondsRef.current = null;
    setRemainingSeconds(null);
    setRuntimeState('ENDED');
    setStatus(message);
    if (recordingUploadNotice) setError(recordingUploadNotice);
    setAudioState('waiting');
    setAgentAudioSubscribed(false);
    agentAudioSubscribedRef.current = false;
    if (activeSessionId) {
      const completed = await endRequest;
      if (!completed?.ok) setError('Class history was saved but source-material cleanup needs retry.');
      else await finalizeSyllabusLesson();
    }
    await fetch('/api/voice/materials', { method: 'DELETE' }).catch(() => undefined);
    await loadHistory().catch(() => undefined);
    endingRef.current = false;
  }, [courseName, loadHistory, stopRecording, topicFocus, finalizeSyllabusLesson, clearRag, stopDirectClass]);
  useEffect(() => {
    endSessionRef.current = endSession;
  }, [endSession]);

  useEffect(()=>{
    if(connected||!rag.ready)return;
    const check=()=>{if(!document.hidden)void validateRag().catch(()=>undefined);};
    document.addEventListener('visibilitychange',check);
    window.addEventListener('focus',check);
    return()=>{document.removeEventListener('visibilitychange',check);window.removeEventListener('focus',check);};
  },[connected,rag.ready,validateRag]);

  useEffect(()=>{
    if(!connected)return;
    let hiddenAt=0;
    let timer:number|undefined;
    const visibility=()=>{
      const hidden=document.hidden;
      if(hidden&&!hiddenAt)hiddenAt=Date.now();
      if(!hidden&&hiddenAt&&Date.now()-hiddenAt>=120000){
        void endSessionRef.current('Class closed after two minutes away. Start a new class when you are ready.');return;
      }
      window.clearTimeout(timer);
      void roomRef.current?.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'browser_presence',hidden})),
        {reliable:true,topic:'lensiq.live_class.lesson_control'}).catch(()=>undefined);
      if(hidden)timer=window.setTimeout(()=>void endSessionRef.current('Class closed after two minutes away.'),120000);
      else hiddenAt=0;
    };
    document.addEventListener('visibilitychange',visibility);
    return()=>{window.clearTimeout(timer);document.removeEventListener('visibilitychange',visibility);};
  },[connected]);

  const startSession = async () => {
    if (startingRef.current || connecting || connected || rag.selecting || ((rag.files.length || rag.resumeId) && !rag.ready)) return;
    startingRef.current=true;
    if (!ambienceEnabled) void playAmbience().catch((ambienceError) => {
      clientStage('AMBIENCE_PLAYBACK_BLOCKED', { error: String(ambienceError) });
      setAmbienceNotice('Background ambience is ready but your browser needs a playback tap. Use Choose sound or Turn ambience on.');
    });
    if (directTransport) directClass.unlock();
    try{
      if(!await rag.validate()){
        startingRef.current=false;setError('Your previous class has ended and its temporary notes have been cleared. Select your files again, or enter using the course bank.');return;
      }
    }catch(failure){startingRef.current=false;setError(friendlyError(failure));return;}
    setTutorFailure('');setBoardPending(true);visualSync.reset();lesson.reset();
    startingRef.current = true;
    setConnecting(true);
    setError('');
    setSessionSummary(null);
    setLiveStarted(false);
    setStudioOpen(false);
    sessionStartedAtRef.current = null;
    updateVisualContext({ type: 'whiteboard', topic: courseName });
    setSelectedStructure('');
    explicitVisualThisTurnRef.current = false;
    teachingStepsRef.current = [];
    workerContinuationRef.current = rag.ready;
    clearVisualSpeechQueue();
    setLastHeard('');
    lessonSegmentCountRef.current = 0;
    lessonSegmentCompleteRef.current = false;
    tutorSpokeThisSegmentRef.current = false;
    clearLessonContinueTimer();
    pendingHighlightRef.current = null;
    elapsedSecondsRef.current = 0;
    sessionDeadlineAtRef.current = null;
    setElapsedSeconds(0);
    setRuntimeState('INITIALIZING');
    setRecordingReady(false);
    setRecordingDownloadUrl(null);
    setStatus('Opening your private live classroom…');
    if (directTransport) {
      try {
        const healthResponse = await fetch('/api/live-class/speak', { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
        const health = await healthResponse.json().catch(() => ({}));
        if (!healthResponse.ok) throw new Error(health.error || 'Sign in to enter Live Class.');
        if (!health.deepgramConfigured || !health.groqConfigured) throw new Error('The live tutor voice or teaching provider is not configured.');
        let openingSyllabus = rag.ready ? rag.syllabusId : null;
        const sourceMode = openingSyllabus && openingSyllabus !== courseSyllabusRef.current ? 'uploaded' : 'course';
        if (!openingSyllabus) {
          setStatus('Preparing a lesson from your selected course…');
          const response = await fetch('/api/rag/ingest-batch', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'course', course: courseName, focus: focusText || topicFocus }), signal: AbortSignal.timeout(40_000) });
          const source = await response.json().catch(() => ({}));
          if (!response.ok || typeof source.text !== 'string') throw new Error(source.error || 'The course lesson is unavailable.');
          openingSyllabus = await rag.uploadAndCompile([new File([source.text], courseName + ' course bank.txt', { type: 'text/plain' })]) || null;
          if (!openingSyllabus) throw new Error('The first explanation could not be prepared.');
          courseSyllabusRef.current = openingSyllabus;
        }
        const conversation = await createConversation();
        const reservationResponse = await fetch(directApiUrl('/api/live-class/session'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ syllabusId: openingSyllabus, courseName, conversationId: conversation.id }), signal: AbortSignal.timeout(30_000) }).catch((failure: unknown) => { throw new Error('Session route: ' + (failure instanceof Error ? failure.message : 'network failure')); });
        const reservation = await reservationResponse.json().catch(() => ({}));
        if (!reservationResponse.ok) { if (reservation.resetSyllabus) clearRag(); throw new Error('Session HTTP ' + reservationResponse.status + ': ' + (reservation.message || reservation.error || 'Unable to reserve a Direct HTTPS class session.')); }
        setConversationId(conversation.id); conversationIdRef.current = conversation.id;
        setSessionId(reservation.sessionId); sessionIdRef.current = reservation.sessionId;
        setQuota(reservation.quota ?? null);
        const deadline = typeof reservation.expiresAt === 'string' ? Date.parse(reservation.expiresAt) : NaN;
        sessionDeadlineAtRef.current = Number.isFinite(deadline) ? deadline : null;
        setConnected(true); setStudioOpen(true); setLiveStarted(false); setConnecting(false); setRuntimeState('INITIALIZING'); setStatus('LenxiQ is preparing your lesson…');
        await directClass.start({ sessionId: reservation.sessionId, syllabusId: openingSyllabus, sourceMode });
        startingRef.current = false;
        return;
      } catch (directError) {
        directFailure(directError); startingRef.current = false; return;
      }
    }
    const playbackReady = unlockPlaybackAudio().catch(() => undefined);
    const microphoneReady = requestMicrophone();
    // Sweep abandoned uploads before creating another session. The server
    // checks ownership and TTL; failures never block a functioning class.
    void rag.sweepStale().catch(() => undefined);
    const room = new Room({
      adaptiveStream: true,
      dynacast: true,
      webAudioMix: false,
    });
    void room.startAudio().catch(()=>setAudioState('blocked'));
    void playbackReady;
    Object.defineProperty(window, '__lensiqLiveRoom', { configurable: true, value: room });
    const microphoneTrack = await microphoneReady;
    if (!microphoneTrack) { room.disconnect(); setRuntimeState('ERROR'); startingRef.current = false; setConnecting(false); return; }
    let activeConversation: Conversation | null = null;
    try {
      await startMicMonitor(microphoneTrack).catch(() => undefined);
      setStatus('Preparing your visual medical workspace…');
      modelDiscoveryAbortRef.current?.abort();
      const modelDiscovery = new AbortController();
      modelDiscoveryAbortRef.current = modelDiscovery;
      // Confirm the actual existing Supabase objects before accepting any
      // worker-sent model URL. Discovery runs beside session creation so a
      // slow storage catalogue cannot hold the first greeting.
      void (async () => {
        try {
          const libraryResponse = await fetch('/api/voice/models', {
            cache: 'no-store', signal: AbortSignal.any([modelDiscovery.signal, AbortSignal.timeout(12000)]),
          });
          if (!libraryResponse.ok) throw new Error('Supabase catalogue not available');
          const library = await libraryResponse.json() as {
            count?: number;
            truncated?: boolean;
            models?: Array<{ url?: string; title?: string; category?: string }>;
          };
          const models = new Set<string>();
          for (const entry of library.models || []) {
            if (typeof entry.url === 'string' &&
                entry.url.startsWith('https://hixvbcrrklyajhkyliay.supabase.co/storage/v1/object/public/medical-models/') &&
                entry.url.toLowerCase().endsWith('.glb')) {
              models.add(entry.url);
            }
          }
          if (modelDiscovery.signal.aborted) return;
          approvedBucketModelUrlsRef.current = models;
          setLiveStorageModelCount(models.size);
          setLiveStorageNotice(library.truncated
            ? 'Your medical 3D library exceeds the current catalogue limit.'
            : models.size === 0 ? 'No GLB models were found in the configured medical-models bucket.' : '');
          console.info('[LenxiQ Live Class] Real Supabase models indexed:', models.size);
        } catch {
          if (modelDiscovery.signal.aborted) return;
          approvedBucketModelUrlsRef.current = new Set();
          setLiveStorageModelCount(null);
          setLiveStorageNotice('Real model discovery unavailable. Existing curated 3D models remain accessible.');
        }
      })();
      let openingSyllabus=rag.ready?rag.syllabusId:null;
      if(!openingSyllabus){
        setStatus('Preparing your first explanation before opening class…');
          let sources:File[];
          if(uploadedFileUrls.length){
            sources=await Promise.all(uploadedFileUrls.map(async(url,i)=>{
              const response=await fetch(url);
              if(!response.ok)throw new Error('One of your lecture uploads expired. Select it again.');
              const blob=await response.blob(), name=decodeURIComponent(new URL(url).pathname.split('/').pop()||('Lecture '+(i+1)+'.txt'));
              return new File([blob],name,{type:blob.type});
            }));
          }else{
            const response=await fetch('/api/rag/ingest-batch',{method:'POST',headers:{'content-type':'application/json'},
              body:JSON.stringify({action:'course',course:courseName,focus:focusText||topicFocus})});
            const source=await response.json();
            if(!response.ok)throw new Error(source.error||'Course sources unavailable');
            sources=[new File([source.text],courseName+' course bank.txt',{type:'text/plain'})];
          }
          openingSyllabus=await rag.uploadAndCompile(sources)||null;
          if(!openingSyllabus)throw new Error('Your first lesson is not ready. Please retry preparation.');
      }
      activeConversation = await createConversation();
      const tokenResponse = await fetch('/api/voice/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ teachingPace:teachingPaceRef.current, syllabusId:openingSyllabus, courseName, topicFocus, focusText, conversationId: activeConversation.id, inputMode: 'press_to_talk', fileUrls: uploadedFileUrls, materialMapUrls: uploadedMapUrls, materialContext }) });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok) {
        if(tokenData.resetSyllabus)clearRag();
        throw new Error(tokenData.message || tokenData.error || 'Unable to create a secure Live Class session.');
      }
      setSessionId(tokenData.sessionId);
      sessionIdRef.current = tokenData.sessionId;
      const conversation = activeConversation;
      if (!conversation) throw new Error('Unable to create Live Class history.');
      // Linking history is important, but should not hold the microphone or
      // first audio connection hostage. It is saved asynchronously below.
      setQuota(tokenData.quota ?? null);
      const parsedDeadline = typeof tokenData.quota?.expiresAt === 'string' ? Date.parse(tokenData.quota.expiresAt) : NaN;
      sessionDeadlineAtRef.current = Number.isFinite(parsedDeadline) ? parsedDeadline : null;
      const initialRemainingSeconds = Math.max(0, Number(tokenData.quota?.maxDurationSeconds ?? 90 * 60));
      remainingSecondsRef.current = initialRemainingSeconds;
      setRemainingSeconds(initialRemainingSeconds);
      setMessages([]);
      messagesRef.current = [];
      transcriptIdsRef.current.clear();
      setReplaying(false);
      const trustedTutor = (participant: import('livekit-client').RemoteParticipant | undefined) => isSyllabusTutor(participant, tokenData.sessionId);
      const subscribeTutor = (participant: import('livekit-client').RemoteParticipant) => {
        for (const publication of participant.audioTrackPublications.values()) publication.setSubscribed(trustedTutor(participant));
      };
      room.on(RoomEvent.TrackPublished, (_publication, participant) => subscribeTutor(participant));
      room.on(RoomEvent.ParticipantConnected, subscribeTutor);
      room.on(RoomEvent.ParticipantAttributesChanged, (_changed, participant) => {
        const remote=room.remoteParticipants.get(participant.identity);
        if(remote)subscribeTutor(remote);
      });
      room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if(!trustedTutor(participant)){publication.setSubscribed(false);return;}
        if (track.kind === 'audio') lastTutorActivityAtRef.current = Date.now();
        if (track.kind !== 'audio') return;
        agentAudioSubscribedRef.current = true;
        setAgentAudioSubscribed(true);
        attachAudioTrack(track);
      });
      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        if (track.kind !== 'audio') return;
        const key = tutorTrackKey(track);
        audioElementsRef.current.get(key)?.remove();
        audioElementsRef.current.delete(key);
        track.detach();
        const hasAudio = Array.from(room.remoteParticipants.values()).some((participant) => Array.from(participant.audioTrackPublications.values()).some((publication) => Boolean(publication.track)));
        agentAudioSubscribedRef.current = hasAudio;
        setAgentAudioSubscribed(hasAudio);
        if (!hasAudio) setAudioState('waiting');
      });
      room.on(RoomEvent.LocalTrackPublished, (publication) => { if (publication.source === Track.Source.Microphone) { setMicState('live'); clientStage('MIC_TRACK_PUBLISHED_EVENT'); if (!sessionStartedAtRef.current) setStatus('Microphone ready. Your tutor is joining; class time is paused.'); } });
      room.on(RoomEvent.LocalAudioSilenceDetected, () => { setMicState('silent'); clientStage('MIC_INPUT_SILENCE_DETECTED'); });
      room.on(RoomEvent.MediaDevicesError, (mediaError) => { setMicState('error'); setError(friendlyError(mediaError)); });
      room.on(RoomEvent.AudioPlaybackStatusChanged, (playing: boolean) => { if (agentAudioSubscribedRef.current) setAudioState(playing && !tutorMutedRef.current ? 'playing' : 'blocked'); });
      room.on(RoomEvent.Reconnecting, () => { runtimeStateBeforeReconnectRef.current = runtimeStateRef.current; setRuntimeState('PAUSED'); setStatus('Connection interrupted. Reconnecting your study room…'); });
      room.on(RoomEvent.Reconnected, () => {
        const nextState = runtimeStateBeforeReconnectRef.current === 'PAUSED' ? 'LISTENING' : runtimeStateBeforeReconnectRef.current;
        const restoredVisual = visualContextRef.current;
        setVisualContext({ ...restoredVisual });
        setRuntimeState(nextState);
        setStatus(nextState === 'TEACHING' ? 'Study room reconnected. LenxiQ AI can continue your lesson.' : 'Study room reconnected. Your lesson visual is synchronized.');
        clientStage('LIVEKIT_VISUAL_STATE_RESYNCED', { revision: visualRevisionRef.current, type: restoredVisual.type });
        void playTutorAudioElements().catch(() => undefined);
        for (const participant of room.remoteParticipants.values()) {
          subscribeTutor(participant);
          if(!trustedTutor(participant))continue;
          for (const publication of participant.trackPublications.values()) {
            if (publication.track?.kind === 'audio') {
              agentAudioSubscribedRef.current = true;
              setAgentAudioSubscribed(true);
              attachAudioTrack(publication.track);
            }
          }
        }
      });
      const receiveClassData = (payload: Uint8Array, _participant: import('livekit-client').RemoteParticipant | undefined, _kind: import('livekit-client').DataPacket_Kind | undefined, topic?: string, delayed = false) => {
        try {
          let data = JSON.parse(new TextDecoder().decode(payload)) as {turnId?:string;phase?:'listening'|'processing'|'released'|'empty'; visual?:Record<string, unknown>; playbackSynchronized?:boolean; continuationOwner?:string; awaitingQuestion?:boolean; type?: string; state?: LiveRuntimeState | 'TTS_AUDIO_FRAME' | 'TTS_AUDIO_SUMMARY'; message?: string; role?: Role; content?: string; id?: string | null; source?: string; modelUrl?: string; category?: string; structureId?: string; note?: string; color?: string; mediaUrl?: string; imageUrl?: string; bucket?: string; path?: string; alt?: string; topic?: string; title?: string; markdown?: string; cardId?: string; preset?: PhysiologyPreset; caption?: string; rms?: number; maxAbs?: number; nonSilent?: boolean; providerFrames?: number; providerSamples?: number; providerMaxAbs?: number; providerNonSilent?: boolean; sinkFrames?: number; sinkSamples?: number; sinkMaxAbs?: number; sinkNonSilent?: boolean };
          if(topic==='lk-lesson-state'){
            if(!acceptTutorPacket(_participant,tokenData.sessionId,topic,data))return;
            if(_participant)subscribeTutor(_participant);
            if(data.type==='ANSWER_UNAVAILABLE'){setInputDucked(false);setPressPhase('empty');setStatus('Your question could not be answered. Please retry.');}
            if(data.type==='ANSWER_STARTED'){setInputDucked(false);setPressPhase('idle');}
            if(data.type==='TUTOR_RECOVERY_REQUIRED'){setInputDucked(false);setBoardPending(false);setTutorFailure('The tutor is temporarily unavailable. Your class is paused and your lecture is saved.');setPressPhase('idle');return;}
            if(data.type==='SYNC_VISUAL_STAGE'){setBoardPending(false);setStudioOpen(true);setTutorFailure('');workerContinuationRef.current=true;}
            if(data.type==='WORKER_READY'){void room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'teaching_pace',pace:teachingPaceRef.current})),{reliable:true,topic:'lensiq.live_class.lesson_control'}).catch(()=>undefined);workerContinuationRef.current=true;setTutorFailure(previous=>previous.includes('acknowledge')?'':previous);}
            if(data.type==='TUTOR_JOINED'){setStudioOpen(true);updateVisualContext({type:'whiteboard',topic:courseName,
              markdown:rag.ready?'Starting your lesson…':'Preparing your first explanation…'});}
          }
          if (!trustedTutor(_participant)) return;
          if (data.type === 'live_class_policy_ack') {workerContinuationRef.current=true;clearLessonContinueTimer();return;}
          if (data.type === 'live_class_ptt_state') {
            if (data.turnId !== pressTurnRef.current) return;
            if (data.phase === 'listening' && pressHeldRef.current) { setPressPhase('listening'); runtimeStateRef.current='LISTENING'; setRuntimeState('LISTENING'); }
            if (data.phase === 'processing') { setPressPhase('processing'); runtimeStateRef.current='THINKING'; setRuntimeState('THINKING'); }
            if (data.phase === 'released') { if (pressHeldRef.current) setPressMicrophone(false, true); }
            if (data.phase === 'empty') { setInputDucked(false); setPressPhase('empty'); setStatus('No clear question heard. Hold to ask again.'); }
            return;
          }
          if (data.type === 'live_class_spoken_cue' && !delayed) {
            const cue = payload.slice();
            spokenCuesRef.current?.schedule(() => { if (roomRef.current === room && !pressHeldRef.current) receiveClassData(cue, _participant, _kind, topic, true); });
            return;
          }
          if (data.type === 'live_class_spoken_cue') {
            setPressPhase('idle');
            lastTutorActivityAtRef.current=Date.now();
            if (!data.visual) {if(data.note)applyTutorTranscript(data.note);return;}
            data={...data.visual,...(data.visual.type === 'show_whiteboard' ? {markdown:data.visual.markdown || data.note || ''} : {}),playbackSynchronized:true} as typeof data;
          }
          if (data.type === 'live_class_user_transcript' && data.content?.trim()) {
            learnerModelFocusUntilRef.current = 0;
            lastLearnerSpeechAtRef.current = Date.now();
            clearLessonContinueTimer();
            setLastHeard(data.content.trim().slice(0, 220));
            return;
          }
          if (data.type === 'live_class_interaction_ack') {
            setError('');
            if (data.awaitingQuestion) { setStatus('Selection marked. Ask a question, then point to the part you mean.'); return; }
            setStatus('Your question and selection reached the tutor.');
            return;
          }
          if (data.type === 'live_class_visual_step' && data.content?.trim()) {
            lastTutorActivityAtRef.current = Date.now();
            setError('');
            if(tutorSpeakingRef.current)applyTutorTranscript(data.content.trim());
            return;
          }
          if (data.type === 'live_class_segment_complete') {
            if(data.continuationOwner==='worker'){workerContinuationRef.current=true;clearLessonContinueTimer();return;}
            lessonSegmentCompleteRef.current = true;
            requestNextLessonSegment();
            return;
          }
          if (data.type === 'show_3d_model' && data.modelUrl && (isApprovedMedicalModelUrl(data.modelUrl) || approvedBucketModelUrlsRef.current.has(data.modelUrl))) {
            const active = visualContextRef.current;
            if (active.type === 'model' && data.modelUrl !== active.modelUrl &&
                Date.now() < learnerModelFocusUntilRef.current) return;
            unrelatedVisualStepsRef.current = 0;
            clearVisualSpeechQueue();
            explicitVisualThisTurnRef.current = true;
            const pendingHighlight = pendingHighlightRef.current;
            pendingHighlightRef.current = null;
            setSelectedStructure(pendingHighlight?.structureId ?? '');
            updateVisualContext({ type: 'model', modelUrl: data.modelUrl, note: data.note, ...(data.title ? { title: data.title } : {}), ...(typeof data.category === 'string' ? { category: data.category } : {}), ...(pendingHighlight ? { structureId: pendingHighlight.structureId, highlightColor: pendingHighlight.color } : {}) });
            return;
          }
          if (data.type === 'show_molecular_model' && data.modelUrl && isApprovedMoleculeModelUrl(data.modelUrl)) {
            const molecule = getMoleculeAsset(data.modelUrl);
            if (!molecule) return;
            explicitVisualThisTurnRef.current = true;
            pendingHighlightRef.current = null;
            setSelectedStructure('');
            updateVisualContext({ type: 'molecule', ...molecule });
            return;
          }
          if (data.type === 'highlight_structure' && data.structureId) {
            explicitVisualThisTurnRef.current = true;
            setSelectedStructure(data.structureId);
            const current = visualContextRef.current;
            if (current.type === 'model') updateVisualContext({ ...current, structureId: data.structureId, highlightColor: data.color });
            else pendingHighlightRef.current = { structureId: data.structureId, color: data.color };
            return;
          }
          if (data.type === 'show_physiology_simulation' && data.preset && ['cardiac_output', 'mean_arterial_pressure', 'alveolar_ventilation', 'acid_base_balance', 'anion_gap', 'drug_half_life', 'competitive_antagonism', 'oxygen_content', 'renal_clearance'].includes(data.preset)) {
            explicitVisualThisTurnRef.current = true;
            pendingHighlightRef.current = null;
            setSelectedStructure('');
            updateVisualContext({ type: 'simulation', preset: data.preset, title: data.title || courseName });
            return;
          }
          if (data.type === 'show_medical_media' || data.type === 'show_supabase_image') {
            explicitVisualThisTurnRef.current = true;
            pendingHighlightRef.current = null;
            const mediaUrl = data.mediaUrl || data.imageUrl;
            if (mediaUrl) updateVisualContext({ type: 'media', mediaUrl, caption: data.caption || data.alt || data.title });
            else if (data.bucket && data.path) {
              const bucket = data.bucket;
              const path = data.path;
              void (async () => {
                try {
                  if (!/^[a-z0-9_-]{1,64}$/i.test(bucket) || path.split('/').includes('..')) return;
                  const { createClient } = await import('@/lib/supabase/client');
                  const storage = createClient().storage.from(bucket);
                  const { data: signedData } = await storage.createSignedUrl(path, 60 * 60);
                  const resolvedUrl = signedData?.signedUrl || storage.getPublicUrl(path).data.publicUrl;
                  if (resolvedUrl) updateVisualContext({ type: 'media', mediaUrl: resolvedUrl, caption: data.caption || data.alt || data.title });
                } catch { /* An unavailable medical image must not interrupt the voice session. */ }
              })();
            }
            return;
          }
          if (data.type === 'show_concept_card' || data.type === 'show_whiteboard') {
            const boardText = [data.title, data.topic, data.markdown].filter(Boolean).join(' ');
            if (!boardText || !shouldApplyTutorTranscriptVisual(boardText, { type: 'whiteboard', topic: data.title || data.topic || courseName, markdown: data.markdown })) return;
            explicitVisualThisTurnRef.current = true;
            pendingHighlightRef.current = null;
            setSelectedStructure('');
            teachingStepsRef.current=data.markdown?[conciseLessonPoint(data.markdown)].filter(Boolean):[];
            updateVisualContext({ type: 'whiteboard', topic: data.title || data.topic || courseName, markdown: data.markdown });
            return;
          }
          if (topic === 'lensiq.live_class.state' || data.type === 'live_class_state') {
            if (data.type !== 'live_class_state' || !data.state) return;
            if (data.state === 'TTS_AUDIO_FRAME' || data.state === 'TTS_AUDIO_SUMMARY') {
              (window as typeof window & { __lensiqAgentTtsPcm?: Record<string, unknown> }).__lensiqAgentTtsPcm = { ...data };
              clientStage(data.state === 'TTS_AUDIO_FRAME' ? 'AGENT_TTS_PCM_MEASURED' : 'AGENT_TTS_PCM_SUMMARY', { ...data });
              return;
            }
            if (data.state === 'INTERRUPTED' || data.state === 'THINKING' || data.state === 'ENDING') spokenCuesRef.current?.clear();
            if (data.state === 'ERROR') {
              if (pressHeldRef.current) setPressMicrophone(false, true);
              setPressPhase('empty');
              const message = data.message || 'The tutor could not complete that response. Please try speaking again.';
              if (/usage allowance|temporarily paused/i.test(message)) {
                startWrapupGrace('The lesson ended gracefully after the protected AI segment. Your puzzle questions are saved in History.');
                return;
              }
              runtimeStateRef.current = 'ERROR';
              setRuntimeState('ERROR');
              setStatus(message);
              setError(message);
              return;
            }
            if (!(data.state in RUNTIME_COPY)) return;
            // Some worker states arrive before speech. Suppress premature
            // "Listening" and "Teaching" while tutor audio is not yet audible.
            if (!sessionStartedAtRef.current &&
                ['WAITING_FOR_TOPIC', 'LISTENING', 'THINKING', 'TEACHING', 'INTERRUPTED', 'ANSWERING', 'RESUMING'].includes(data.state)) {
              runtimeStateRef.current = 'GREETING';
              setRuntimeState('GREETING');
              setStatus('Your tutor is joining. Class time is paused until the tutor speaks.');
              return;
            }
            runtimeStateRef.current = data.state;
            lastTutorActivityAtRef.current = Date.now();
            setRuntimeState(data.state);
            if (data.state === 'WRAPPING') {
              setError('');
              setStatus(data.message || RUNTIME_COPY.WRAPPING.detail);
              startWrapupGrace('The lesson ended gracefully after its final puzzle questions. Your session is saved in History.');
              return;
            }
            if (data.state === 'THINKING') {
              setError('');
              if (data.source !== 'autocontinue') {
                lessonSegmentCountRef.current = 0;
                clearVisualSpeechQueue();
              }
              lessonSegmentCompleteRef.current = false;
              clearLessonContinueTimer();
              // A new learner turn may choose a new model, simulation, or board.
              // Without this reset, one explicit visual command permanently
              // suppressed all later transcript-driven visual updates.
              if (data.source !== 'autocontinue') explicitVisualThisTurnRef.current = false;
            }
            setStatus(RUNTIME_COPY[data.state].detail);
            return;
          }
          if (topic !== 'lensiq.live_class.transcript' && data.type !== 'live_class_transcript') return;
          if (data.role !== 'assistant' || !data.content?.trim()) return;
          const content = data.content.trim();
          lastTutorActivityAtRef.current = Date.now();
          if (/^(?:i(?:'m| am)\\s+)?listening(?:\\s+to\\s+you)?[.!\\s]*$/i.test(content)) return;
          const key = `content:${data.role}:${content.toLowerCase()}`;
          if (transcriptIdsRef.current.has(key)) return;
          transcriptIdsRef.current.add(key);
          const message: Message = { id: data.id ?? undefined, role: data.role, content };
          // Visual packets are synchronized to TTS; text transcript alone must
          // not advance the stage ahead of audible speech.
          if (sessionStartedAtRef.current) {
            runtimeStateRef.current = 'TEACHING';
            setRuntimeState('TEACHING');
          }
          setError('');
          setMessages((previous) => [...previous, message]);
          messagesRef.current = [...messagesRef.current, message];
          void persistMessage(conversation.id, message);
          setStatus('LenxiQ AI is teaching…');
        } catch { /* Ignore malformed diagnostic packets. */ }
      };
      room.on(RoomEvent.DataReceived, (payload, participant, kind, topic) => receiveClassData(payload, participant, kind, topic));
      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const tutorSpeaking = speakers.some((speaker) => isSyllabusTutor(speaker,tokenData.sessionId));
        if (tutorSpeaking) {
          lastTutorActivityAtRef.current = Date.now();
          setError('');
          if (room.canPlaybackAudio && !tutorMutedRef.current) markFirstTutorSpeech();
        }
        tutorSpeakingRef.current = tutorSpeaking;
        if (tutorSpeaking) {
          tutorSpokeThisSegmentRef.current = true;
          clearLessonContinueTimer();
        } else {
          requestNextLessonSegment();
        }
        setVoiceActive(tutorSpeaking);
      });
      room.on(RoomEvent.TranscriptionReceived, (segments: TranscriptionSegment[], participant?: Participant) => {
        for (const segment of segments) {
          if (!isSyllabusTutor(participant,tokenData.sessionId) || !segment.final || !segment.text.trim()) continue;
          const message: Message = { role: 'assistant', content: segment.text.trim() };
          if (/^(?:i(?:'m| am)\\s+)?listening(?:\\s+to\\s+you)?[.!\\s]*$/i.test(message.content)) continue;
          // WebRTC transcript packets are history only; TTS visual packets
          // independently control the displayed teaching concept.
          if (sessionStartedAtRef.current) {
            runtimeStateRef.current = 'TEACHING';
            setRuntimeState('TEACHING');
          }
          setError('');
          const key = `content:${message.role}:${message.content.toLowerCase()}`;
          if (transcriptIdsRef.current.has(key)) continue;
          transcriptIdsRef.current.add(key);
          setMessages((previous) => [...previous, message]);
          void persistMessage(conversation.id, message);
          setStatus(participant?.isLocal ? 'LenxiQ AI is following your question…' : 'LenxiQ AI is teaching…');
        }
      });
      room.on(RoomEvent.Disconnected, () => { if (!endingRef.current) void endSession(); });
      const livekitUrl = String(tokenData.url || '').trim();
      // Capture first speech even if it arrives during connection setup.
      roomRef.current = room;
      setCurrentLiveRoom(room);
      await room.connect(livekitUrl, tokenData.token, {autoSubscribe:false});
      for(const participant of room.remoteParticipants.values())subscribeTutor(participant);
      void room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'lesson_policy',autoContinue:autoLessonRef.current})),{reliable:true,topic:'lensiq.live_class.lesson_control'}).catch(()=>undefined);
      clientStage('LIVEKIT_ROOM_CONNECTED', { roomName: tokenData.roomName });
      await room.startAudio().catch((playbackError) => { clientStage('AGENT_AUDIO_PLAYBACK_BLOCKED', { error: String(playbackError) }); setAudioState('blocked'); });
      for (const participant of room.remoteParticipants.values()) {
        if(!trustedTutor(participant))continue;
        for (const publication of participant.trackPublications.values()) {
          if (publication.track?.kind === 'audio') {
            agentAudioSubscribedRef.current = true;
            setAgentAudioSubscribed(true);
            attachAudioTrack(publication.track);
          }
        }
      }
      void playTutorAudioElements().catch(() => undefined);
      const microphonePublication = await room.localParticipant.publishTrack(microphoneTrack, { source: Track.Source.Microphone, dtx: false, red: true });
      if (!microphonePublication?.track) throw new Error('Live Class could not publish the microphone track.');
      clientStage('MIC_TRACK_PUBLISHED', { trackId: microphonePublication.trackSid, enabled: microphoneTrack.enabled, readyState: microphoneTrack.readyState });
      setMicState('live');
      // Do not clear a start already confirmed during microphone publishing.
      setConnected(true);
      void startRecording(microphonePublication.track).catch(() => {
        setAmbienceNotice('Live Class is active, but this browser cannot record the session locally.');
      });
      void fetch('/api/voice/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: tokenData.sessionId, action: 'link', conversationId: conversation.id }),
      }).then((response) => {
        if (!response.ok) console.warn('Live Class history linking will need retry');
      }).catch(() => console.warn('Live Class history linking connection interrupted'));
      // Keep the premium preparation screen in place until the greeting is
      // audible, with a strict ten-second escape hatch above for diagnostics
      // and mobile autoplay recovery.
      await room.localParticipant.setMicrophoneEnabled(false);
      setPressToTalk(true);
      pressHeldRef.current = false;
      pressTurnRef.current = null;
      setPressPhase('idle');
      setMicMuted(true);
      setAudioState(room.canPlaybackAudio ? (agentAudioSubscribedRef.current ? 'playing' : 'ready') : 'blocked');
      if (runtimeStateRef.current === 'INITIALIZING' || runtimeStateRef.current === 'READY') {
        runtimeStateRef.current = 'GREETING';
        setRuntimeState('GREETING');
        setStatus('Your live teaching studio is open. Your tutor is warming the first greeting; class time starts when tutor audio begins.');
      }
    } catch (sessionError) {
      modelDiscoveryAbortRef.current?.abort();
      microphoneTrack.stop();
      setError(friendlyError(sessionError));
      setRuntimeState('ERROR');
      setStatus('The live classroom could not be opened.');
      roomRef.current?.disconnect();
      roomRef.current = null;
      setCurrentLiveRoom(null);
      Reflect.deleteProperty(window, '__lensiqLiveRoom');
      const activeSessionId = sessionIdRef.current;
      if (activeSessionId) await fetch('/api/voice/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: activeSessionId, action: 'end' }) }).catch(() => undefined);
      if (activeConversation && !sessionStartedAtRef.current) {
        await fetch(`/api/teaching/conversations/${activeConversation.id}`, { method: 'DELETE' }).catch(() => undefined);
      }
      setSessionId(null);
      sessionIdRef.current = null;
      remainingSecondsRef.current = null;
      setRemainingSeconds(null);
      setMicState('error');
    } finally {
      startingRef.current = false;
      setConnecting(false);
    }
  };

  const toggleTutorAudio = async () => {
    if (directTransport) {
      const muted = !tutorMutedRef.current; tutorMutedRef.current = muted; setTutorMuted(muted);
      if (!muted && audioState === 'blocked') await retryDirectAudio();
      return;
    }
    const nextMuted = audioState==='blocked'?false:!tutorMutedRef.current;
    if(!nextMuted)void unlockPlaybackAudio().catch(()=>undefined);
    tutorMutedRef.current = nextMuted;
    setTutorMuted(nextMuted);
    const elements = Array.from(audioContainerRef.current?.querySelectorAll('audio') ?? []);
    elements.forEach((element) => { element.muted = nextMuted || inputDuckedRef.current; element.volume = nextMuted ? 0 : 1; });
    roomRef.current?.remoteParticipants.forEach((participant) => participant.audioTrackPublications.forEach((publication) => {
      if (publication.track && 'setVolume' in publication.track && typeof publication.track.setVolume === 'function') publication.track.setVolume(nextMuted ? 0 : 1);
    }));
    if (nextMuted) {
      setAudioState(agentAudioSubscribedRef.current ? 'ready' : 'waiting');
      setStatus('Tutor audio muted. Your microphone remains live.');
      return;
    }
    try {
      await playTutorAudioElements();
      setAudioState(agentAudioSubscribedRef.current ? 'playing' : 'waiting');
      // Audio unblocking is not speech; check the remote speaker instead.
      const tutorSpeakingNow = Array.from(roomRef.current?.remoteParticipants.values() ?? [])
        .some((participant) => isSyllabusTutor(participant,sessionIdRef.current)&&participant.isSpeaking);
      if (tutorSpeakingNow && roomRef.current?.canPlaybackAudio) markFirstTutorSpeech();
      if (sessionStartedAtRef.current) setStatus('Tutor audio is live again.');
      else setStatus('Tutor audio is enabled; your tutor is joining the room.');
    } catch {
      setAudioState('blocked');
      setRuntimeState('ERROR');
      setStatus('Your tutor audio is not connected yet. Tap again after the tutor joins.');
    }
  };

  const setPressMicrophone = useCallback((enabled: boolean, cancel = false) => {
    const room = roomRef.current;
    if (!room || (enabled && pressHeldRef.current) || (!enabled && !pressHeldRef.current)) return;
    const turnId = enabled ? crypto.randomUUID() : pressTurnRef.current;
    if (!turnId) return;
    pressTurnRef.current = turnId;
    pressHeldRef.current = enabled;
    setPressPhase(enabled ? 'holding' : cancel ? 'idle' : 'processing');
    if(enabled)setInputDucked(true);
    else if(cancel)setInputDucked(false);
    if (enabled) { setLastHeard(''); spokenCuesRef.current?.clear(); setRuntimeState('LISTENING'); setStatus('Holding — your tutor is listening. Release to send your question.'); }
    else setStatus(cancel ? 'Question cancelled.' : 'Released — preparing your answer.');
    microphoneQueueRef.current = microphoneQueueRef.current.catch(() => undefined).then(async () => {
      if (roomRef.current !== room) return;
      const publish = (type: string) => room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type,turnId})), {reliable:true,topic:'lensiq.live_class.lesson_control'});
      if (enabled) await publish('ptt_start');
      // Unmute the already published track. On release, keep its final audio
      // flowing briefly before committing STT so mobile WebRTC cannot clip it.
      if(!enabled&&!cancel)await new Promise(resolve=>setTimeout(resolve,120));
      await room.localParticipant.setMicrophoneEnabled(enabled, {echoCancellation:true, noiseSuppression:true, autoGainControl:true});
      setMicMuted(!enabled);
      if (!enabled) await publish(cancel ? 'ptt_cancel' : 'ptt_end');
    }).catch(() => { pressHeldRef.current = false; setInputDucked(false); setPressPhase('empty'); setError('Unable to send your question. Hold to try again.'); });
  }, [setInputDucked]);

  useEffect(()=>{
    if(pressPhase!=='processing')return;
    const timeout=window.setTimeout(()=>{setInputDucked(false);setPressPhase('empty');setStatus('Your question timed out. Hold to try again.');},20000);
    return()=>window.clearTimeout(timeout);
  },[pressPhase,setInputDucked]);

  useEffect(() => {
    if (!pressToTalk) return;
    const release = () => { if (pressHeldRef.current) setPressMicrophone(false, true); };
    const visibility = () => { if (document.hidden) release(); };
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', visibility);
    return () => { window.removeEventListener('blur', release); document.removeEventListener('visibilitychange', visibility); };
  }, [pressToTalk, setPressMicrophone]);

  const changePace=(pace:number)=>{setTeachingPace(pace);teachingPaceRef.current=pace;localStorage.setItem('lensiq.teaching-pace',String(pace));const room=roomRef.current;if(room)void room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'teaching_pace',pace})),{reliable:true,topic:'lensiq.live_class.lesson_control'}).catch(()=>setError('Unable to change pace. Try again.'));};

  const changeMicrophoneMode = () => {
    const next = !pressToTalk;
    if (pressHeldRef.current) setPressMicrophone(false, true);
    setPressToTalk(next);
    setPressPhase('idle');
    const room = roomRef.current;
    microphoneQueueRef.current = microphoneQueueRef.current.catch(() => undefined).then(async () => {
      if (!room || roomRef.current !== room) return;
      await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({type:'ptt_mode',enabled:next})), {reliable:true,topic:'lensiq.live_class.lesson_control'});
      await room.localParticipant.setMicrophoneEnabled(!next, {echoCancellation:true,noiseSuppression:true,autoGainControl:false});
      setMicMuted(next);
    }).catch(() => setError('Unable to change microphone mode.'));
  };

  const toggleMicrophone = async () => {
    if (!roomRef.current) return;
    const enabled = !micMuted;
    await roomRef.current.localParticipant.setMicrophoneEnabled(enabled);
    setMicMuted(!enabled);
    setStatus(enabled ? 'Microphone live. Continue speaking naturally.' : 'Microphone muted. Tap again when you want to continue.');
  };

  const clientStage = (stage: string, details: Record<string, unknown> = {}) => {
    console.info(`[LenxiQ Live Class] ${stage}`, details);
  };
  const runtimeCopy = RUNTIME_COPY[runtimeState];
  const tutorAudioLive = directTransport ? directClass.playing : liveStarted && agentAudioSubscribed && audioState === 'playing' && !tutorMuted;
  const micHearing = connected && !micMuted && micLevel > 0.035;
  const latestMessage = messages[messages.length - 1];
  const sessionElapsed = elapsedSeconds;

  const sessionActive = connected || replaying;

  return <ClassroomViewport active={liveClassMode} className={`${liveClassMode ? 'fixed inset-0 z-[60] h-[100dvh] w-full overflow-hidden bg-[#070b13] text-white' : sessionActive ? 'h-screen w-full overflow-hidden' : 'min-h-[calc(100vh-4.5rem)]'} ${liveClassMode ? '' : 'bg-[#F4F1EA] text-[#172033]'}`}>
    {!connected && <header className={`${liveClassMode || sessionActive ? 'absolute left-0 right-0 top-0 z-30 border-b border-white/10 bg-[#172033]/45 text-white' : 'sticky top-[4.5rem] z-30 border-b border-[#DED9CC] bg-[#F8F6F0]/95'} px-4 py-3 backdrop-blur sm:px-6`}>
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-3">
        <Link href="/teach" className={`text-xs font-black uppercase tracking-[0.14em] ${liveClassMode || sessionActive ? 'text-white/80 hover:text-white' : 'text-[#8B8578] hover:text-[#172033]'}`}>← Text Tutor</Link>
        <div className="text-center"><p className={`text-sm font-black ${liveClassMode || sessionActive ? 'text-white' : 'text-[#172033]'}`}>AI Tutor</p><p className={`text-[11px] font-bold ${liveClassMode || sessionActive ? 'text-white/65' : 'text-[#9A9386]'}`}>{courseName} · medical mastery workspace</p><span className={`mt-2 inline-flex items-center rounded-full border px-3 py-1 text-[10px] font-black uppercase tracking-[0.16em] ${liveClassMode || sessionActive ? 'border-[#E8A23D]/40 bg-[#E8A23D]/10 text-[#FFE2A8]' : 'border-slate-200 bg-white text-slate-600'}`}>Visual Live Class</span></div>
        <div ref={historyRef} className="relative"><button type="button" onClick={() => setHistoryOpen((value) => !value)} className={liveClassMode ? "rounded-xl border border-white/10 bg-[#101827]/70 px-3 py-2 text-xs font-black text-white" : "rounded-xl border border-[#D9D3C5] bg-white px-3 py-2 text-xs font-black text-[#514D45]"} aria-expanded={historyOpen}>History{conversations.length ? ` · ${conversations.length}` : ''}</button>{historyOpen && <div className={liveClassMode ? "absolute right-0 top-11 z-50 max-h-[min(72vh,38rem)] w-[min(92vw,26rem)] overflow-y-auto overscroll-contain rounded-2xl border border-white/10 bg-[#101827]/95 p-2 text-white shadow-2xl backdrop-blur-2xl" : "absolute right-0 top-11 z-50 max-h-[min(72vh,38rem)] w-[min(92vw,26rem)] overflow-y-auto overscroll-contain rounded-2xl border border-[#D9D3C5] bg-white p-2 shadow-2xl"}><div className={liveClassMode ? "sticky top-0 z-10 flex items-center justify-between bg-[#101827]/95 px-3 py-2" : "sticky top-0 z-10 flex items-center justify-between bg-white px-3 py-2"}><p className={liveClassMode ? "text-[11px] font-black uppercase tracking-[0.14em] text-white/45" : "text-[11px] font-black uppercase tracking-[0.14em] text-[#9A9386]"}>Revisit a class</p><button type="button" onClick={() => setHistoryOpen(false)} className={liveClassMode ? "text-xs font-bold text-white/60" : "text-xs font-bold text-[#8B8578]"}>Close</button></div>{conversations.length === 0 && <p className={liveClassMode ? "p-3 text-sm leading-6 text-white/55" : "p-3 text-sm leading-6 text-[#6F6A60]"}>Completed spoken classes will appear here.</p>}{conversations.map((conversation) => <div key={conversation.id} className={liveClassMode ? "flex items-center gap-2 rounded-xl px-2 py-2 hover:bg-white/[0.06]" : "flex items-center gap-2 rounded-xl px-2 py-2 hover:bg-[#F8F6F0]"}><button type="button" onClick={() => void loadConversation(conversation.id)} className="min-w-0 flex-1 text-left"><span className={liveClassMode ? "block truncate text-sm font-black text-white" : "block truncate text-sm font-black text-[#27231D]"}>{conversation.is_pinned ? '★ ' : ''}{conversation.title}</span><span className={liveClassMode ? "mt-1 block text-xs font-bold text-white/40" : "mt-1 block text-xs font-bold text-[#9A9386]"}>{new Date(conversation.updated_at).toLocaleDateString()}</span></button><button type="button" onClick={() => void toggleHistoryPin(conversation)} className="rounded-lg px-2 py-2 text-xs font-black text-[#ffd68d]" aria-label={conversation.is_pinned ? 'Unpin Live Class' : 'Pin Live Class'}>{conversation.is_pinned ? 'Unpin' : 'Pin'}</button><button type="button" onClick={() => void deleteHistoryConversation(conversation)} className="rounded-lg px-2 py-2 text-xs font-black text-rose-300" aria-label="Delete Live Class">Delete</button></div>)}</div>}</div>
      </div>
    </header>}
    {connected && <header className="pointer-events-none absolute inset-x-0 top-0 z-40 flex items-center justify-between gap-2 bg-gradient-to-b from-[#070b13]/95 to-transparent px-3 pb-6 pt-3 text-white sm:px-6">
      <div className="min-w-0"><p className="truncate text-sm font-black">LenxiQ <span className="font-medium text-[#ffd080]">· Live Class</span></p><p className="truncate text-[11px] font-medium text-white/60">{courseName} · {liveStarted ? formatClock(elapsedSeconds) : 'Timer paused'}{liveStorageModelCount !== null ? ` · ${liveStorageModelCount} stored 3D models available` : ''}</p>{rag.progress&&rag.status!=='ready'&&<p className="text-[11px] text-amber-200">{rag.progress.stage} · {rag.progress.current}/{rag.progress.total}</p>}
      {rag.flagged.length>0&&<p className="text-[11px] text-amber-200">Using original notes for {rag.flagged.length} concepts</p>}
      {rag.error&&<p className="text-[11px] text-amber-200">{rag.error} {rag.resumeId&&<button className="pointer-events-auto underline" onClick={()=>void rag.uploadAndCompile().catch(()=>undefined)}>Resume indexing</button>}</p>}
      {liveStorageNotice && <p className="max-w-xs text-[10px] font-semibold text-amber-200">{liveStorageNotice}</p>}</div>
      <ClassroomControls microphoneActive={directTransport ? directClass.phase === 'listening' : !micMuted} vadDetected={micHearing} purgeStatus={syllabusLessonStatus} onEnd={() => void endSession()} />
    </header>}

    {connected && ((tutorFailure&&(recoveryAttempts>=2||/could not authorize|rate-limited|did not pass LenxiQ’s medical\/source checks/i.test(tutorFailure)))||audioState==='blocked')&&<aside role="alert" className="absolute inset-x-3 top-28 z-50 mx-auto max-w-lg rounded-xl border border-amber-300/40 bg-slate-950 p-3 text-sm text-amber-100">
      {tutorFailure&&<div><p>{tutorFailure}</p><button type="button" disabled={reconnectingTutor} onClick={()=>{recoveryAttemptsRef.current=2;setRecoveryAttempts(2);void reconnectTutor();}} className="mt-2 rounded-lg bg-white px-3 py-2 font-bold text-slate-950 disabled:opacity-50">{reconnectingTutor?'Retrying…':'Retry tutor preparation'}</button></div>}
      {audioState==='blocked'&&<button className="ml-2 rounded-lg bg-white px-3 py-2 font-bold text-slate-950" onClick={()=>void toggleTutorAudio()}>Tap to enable audio</button>}
    </aside>}
    {connected && rag.ready && <SyllabusNavigatorRail nodes={rag.tree}
      activeNodeId={visualSync.conceptId??lesson.state?.current_node_id}
      onJump={(id) => void (directTransport ? directClass.navigate('jump', id) : navigateSyllabusLesson('jump', id)).catch((failure) => setError(failure instanceof Error ? failure.message : 'Unable to jump to concept'))} />}
    {connected && !studioOpen && <main className="fixed inset-0 z-20 flex h-[100dvh] w-full items-center justify-center overflow-hidden bg-[radial-gradient(circle_at_50%_35%,rgba(232,162,61,.16),transparent_30%),linear-gradient(145deg,#101827,#070b13)] px-6 pb-10 pt-24 text-white sm:px-10">
      <div className="absolute inset-0 opacity-40 [background-image:linear-gradient(rgba(255,255,255,.045)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.045)_1px,transparent_1px)] [background-size:48px_48px]" />
      <div className="relative z-10 mx-auto flex w-full max-w-2xl flex-col items-center text-center">
        <div className="relative flex h-28 w-28 items-center justify-center rounded-full border border-[#E8A23D]/50 bg-[#E8A23D]/10 shadow-[0_0_0_18px_rgba(232,162,61,.05),0_0_80px_rgba(232,162,61,.18)]">
          <span className="absolute inset-3 animate-ping rounded-full border border-[#E8A23D]/30" />
          <span className="text-3xl font-black text-[#FFD68D]">LQ</span>
        </div>
        <p className="mt-10 text-xs font-black uppercase tracking-[.28em] text-[#E8A23D]">Private Live Class · preparation</p>
        <h1 className="mt-5 text-4xl font-black tracking-[-.06em] sm:text-6xl">Your tutor is setting up the room.</h1>
        <p className="mt-6 max-w-xl text-base leading-8 text-white/65 sm:text-lg">Microphone connected. The tutor is warming the voice and visual lesson now. Your class time is paused until the first tutor greeting is audible.</p>
        <div className="mt-10 w-full max-w-md rounded-3xl border border-white/10 bg-white/[.06] p-5 text-left shadow-2xl backdrop-blur-xl">
          <div className="flex items-center justify-between text-xs font-black uppercase tracking-[.16em] text-white/55"><span>Preparing {courseName}</span><span className="text-[#FFD68D]">Please stay here</span></div>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full w-2/3 animate-pulse rounded-full bg-gradient-to-r from-[#E8A23D] to-[#FFD68D]" /></div>
          <p className="mt-4 text-sm font-bold text-white/70">As soon as the tutor says hello, this screen will transition into the live teaching studio.</p>
        </div>
        <button type="button" onClick={() => void endSession('Live Class closed before the tutor started.')} className="mt-8 rounded-xl border border-white/15 bg-white/10 px-5 py-3 text-sm font-black text-white hover:bg-white/15">Leave preparation</button>
      </div>
    </main>}
    <main className={`${connected && !studioOpen ? 'hidden' : 'relative flex'} h-full w-full items-center justify-center px-4 pb-8 pt-20 sm:px-8`}>
      {/* eslint-disable-next-line react-hooks/purity -- Model focus changes only in pointer callbacks. */}
      {(connected || replaying || liveClassMode) && <div key={(visualContext.type === 'model' || visualContext.type === 'molecule') ? visualContext.modelUrl : visualContext.type === 'media' ? visualContext.mediaUrl : visualContext.type === 'simulation' ? visualContext.preset : visualContext.topic} className={liveClassMode ? 'absolute inset-0 animate-[lab-reveal_650ms_cubic-bezier(.2,.75,.2,1)_both]' : undefined} onPointerMoveCapture={()=>{if(visualSync.cue&&['anatomy_3d','molecule_3d','physiology_sim'].includes(visualSync.cue.mode)&&Date.now()-visualExploreAtRef.current>1000){visualExploreAtRef.current=Date.now();publishVisualFeedback({type:'explore_visual'});}}} onPointerDownCapture={()=>{if(visualSync.cue&&['anatomy_3d','molecule_3d','physiology_sim'].includes(visualSync.cue.mode))publishVisualFeedback({type:'explore_visual'});}}><DynamicWhiteboardStage cueIndex={visualSync.cueIndex} cueCount={visualSync.cueCount} cue={visualSync.cue} steps={visualSync.steps} citations={visualSync.citations} visualContext={visualContext} selectedStructure={selectedStructure} onStructureSelect={(structureId) => { setSelectedStructure(structureId); learnerModelFocusUntilRef.current = Date.now() + 22000; const current = visualContextRef.current; if (current.type === 'model') updateVisualContext({ ...current, structureId }); publishVisualFeedback({ type: 'structure_selected', modelUrl: visualSync.cue?.asset_url || (current.type === 'model' ? current.modelUrl : undefined), structureId, interaction: 'touch_or_click' }); }} onConceptSelect={(concept, index) => publishVisualFeedback({ type: 'concept_selected', topic: visualContext.type === 'whiteboard' ? visualContext.topic : courseName, concept: concept.slice(0, 420), index })} onMediaSelect={(point)=>{learnerModelFocusUntilRef.current=Date.now()+22000;publishVisualFeedback({type:'media_selected',...point});}} onSimulationState={(snapshot) => publishVisualFeedback({ type: 'simulation_state', ...snapshot })} onSimulationResult={(snapshot) => publishVisualFeedback({ type: 'simulation_result', ...snapshot })} /></div>}
      {!connected && !replaying ? <section className={`relative z-20 mx-auto max-h-[min(88dvh,54rem)] w-full max-w-3xl overflow-y-auto rounded-[2rem] border shadow-[0_24px_80px_rgba(0,0,0,0.42)] ${liveClassMode ? 'border-white/15 bg-[#101827]/88 text-white backdrop-blur-2xl animate-[lab-badge-in_720ms_cubic-bezier(.18,.76,.22,1)_both]' : 'border-[#DED9CC] bg-[#FBFAF7]'}`}><div className="bg-gradient-to-br from-[#1E2A3D] via-[#26364C] to-[#3A4B5B] px-6 py-10 text-center text-white sm:px-12 sm:py-14"><div className="mx-auto flex h-20 w-20 items-center justify-center rounded-full border border-[#E8A23D]/50 bg-[#E8A23D]/10 text-2xl font-black text-[#E8A23D] shadow-[0_0_42px_rgba(232,162,61,.18)]">LQ</div><p className="mt-6 text-xs font-black uppercase tracking-[0.22em] text-[#E8A23D]">Medical mastery lab</p><h1 className="mt-3 text-3xl font-black tracking-[-0.05em] sm:text-5xl">Badge in to Live Class.</h1><p className="mx-auto mt-4 max-w-xl text-sm leading-7 text-slate-200">Bring your slides, choose a medical branch, and enter a visual study room. LenxiQ AI will stage anatomy, concept media, or a whiteboard strictly around the concept being taught.</p><Waveform active={false} /></div><div className={`space-y-6 px-6 py-8 sm:px-12 sm:py-10 ${liveClassMode ? 'bg-[#111827]/75' : ''}`}>{sessionSummary && <div className={liveClassMode ? "rounded-2xl border border-[#E8A23D]/20 bg-[#E8A23D]/[0.07] p-5" : "rounded-2xl border border-[#E8D7B7] bg-[#FFF8E9] p-5"}><p className={liveClassMode ? "text-xs font-black uppercase tracking-[0.16em] text-[#ffd68d]" : "text-xs font-black uppercase tracking-[0.16em] text-[#9A5D00]"}>Class complete</p><h2 className={liveClassMode ? "mt-2 text-2xl font-black tracking-[-0.04em] text-white" : "mt-2 text-2xl font-black tracking-[-0.04em] text-[#27231D]"}>Nice work.</h2><p className={liveClassMode ? "mt-2 text-sm leading-6 text-white/65" : "mt-2 text-sm leading-6 text-[#6E501E]"}>You spent {formatClock(sessionSummary.durationSeconds)} on {sessionSummary.topic} and asked {sessionSummary.turns} question{sessionSummary.turns === 1 ? '' : 's'}.</p>{sessionSummary.recordingAvailable && recordingDownloadUrl && <><audio controls preload="metadata" src={recordingDownloadUrl} className="mt-4 w-full" aria-label="Saved Live Class recording" /><a href={recordingDownloadUrl} download="lenxiq-live-class.webm" className="mt-3 inline-flex rounded-xl bg-[#E8A23D] px-4 py-3 text-xs font-black text-[#172033]">Download session audio</a></>}</div>}<StudySyllabusUploader rag={rag} focusText={focusText} onFocusTextChange={setFocusText} /><div><label htmlFor="course" className="text-xs font-black uppercase tracking-[0.16em] text-[#FFE2A8]">Course context</label><select id="course" value={courseName} onChange={(event) => setCourseName(event.target.value)} className={liveClassMode ? "mt-2 w-full rounded-xl border border-white/12 bg-[#080D16]/75 px-4 py-3 font-semibold text-white outline-none focus:border-[#E8A23D]" : "mt-2 w-full rounded-xl border border-[#D9D3C5] bg-white px-4 py-3 font-semibold text-[#27231D] outline-none focus:border-[#E8A23D]"}>{COURSES.map((course) => <option key={course} value={course}>{course}</option>)}</select><p className="mt-2 text-xs leading-5 text-white/55">The tutor uses your lecture notes, or the selected course bank when you enter without files.</p></div><button type="button" onClick={() => void startSession()} disabled={Boolean(!rag.interactive || connecting || rag.selecting || ((rag.files.length || rag.resumeId) && !rag.ready))} className="w-full rounded-xl bg-[#E8A23D] px-5 py-4 text-base font-black text-[#172033] shadow-md hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50">{connecting ? 'Opening your live classroom…' : sessionSummary ? 'Start another Live Class' : 'Enter Live Class'}</button><p className="text-center text-xs font-bold text-white/60">Live Class is included in Scholar, Scholar Plus and Mastery, within your plan’s monthly minutes.</p>{error && <div className={liveClassMode ? "rounded-xl border border-rose-300/20 bg-rose-500/[0.09] p-4 text-sm font-bold leading-6 text-rose-200" : "rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-bold leading-6 text-red-800"}>{error}{error.includes('Sign in') && <Link href={`/login?next=${encodeURIComponent(liveClassMode ? '/voice?mode=class' : '/voice')}`} className="mt-3 inline-flex rounded-lg bg-[#0B1220] px-4 py-2 text-xs font-black text-white">Sign in to continue</Link>}{permissionState === 'denied' && <p className="mt-2 font-medium">{permissionHelp()}</p>}</div>}{recordingReady && recordingDownloadUrl && <div className={liveClassMode ? "mt-5 rounded-2xl border border-white/10 bg-[#101827]/80 p-4" : "mt-5 rounded-2xl border border-[#E8D7B7] bg-[#FFF8E9] p-4"}><p className={liveClassMode ? "text-sm font-black text-white" : "text-sm font-black text-[#5B3B0C]"}>Your spoken class is ready to keep.</p><p className={liveClassMode ? "mt-1 text-xs leading-5 text-white/55" : "mt-1 text-xs leading-5 text-[#6E501E]"}>Download the audio recording now. Your transcript remains available in History.</p><a href={recordingDownloadUrl} download="lenxiq-live-class.webm" className="mt-3 inline-flex rounded-xl bg-[#E8A23D] px-4 py-3 text-xs font-black text-[#172033]">Download session audio</a></div>}</div></section> : <section className={connected ? "hidden" : liveClassMode ? "absolute bottom-4 left-1/2 z-20 live-class-dock max-h-[34dvh] w-[calc(100%-1.25rem)] max-w-5xl -translate-x-1/2 overflow-y-auto rounded-[1.75rem] border border-white/15 bg-[#101827]/70 p-3 text-white shadow-[0_24px_90px_rgba(0,0,0,.42)] backdrop-blur-2xl sm:p-4 sm:bottom-6 sm:p-4" : "mx-auto max-w-3xl overflow-hidden rounded-[2rem] border border-[#DED9CC] bg-[#FBFAF7] shadow-[0_24px_80px_rgba(65,57,43,0.11)]"}><div className={liveClassMode ? "bg-transparent px-2 py-1 text-white sm:px-3" : "bg-gradient-to-br from-[#1E2A3D] via-[#26364C] to-[#3A4B5B] px-6 py-8 text-white sm:px-12 sm:py-10"}><div className="flex items-center justify-between gap-3"><div><p className="text-xs font-black uppercase tracking-[0.18em] text-[#E8A23D]">{replaying ? 'SAVED CLASS' : runtimeCopy.label.toUpperCase()}</p><p className="mt-2 text-sm font-bold text-slate-300">{topicFocus || courseName} · {liveStarted ? formatClock(sessionElapsed) : 'Timer paused'}</p></div>{connected && <div className="flex items-center gap-2">{liveStarted && quota && !quota.isUnlimited && remainingSeconds !== null && <span className="rounded-full border border-white/15 bg-white/10 px-3 py-2 text-xs font-black text-white">{formatClock(remainingSeconds)}</span>}<button type="button" onClick={() => void endSession()} className="rounded-xl bg-[#B44134] px-3 py-2 text-xs font-black text-white">End class</button></div>}</div><div className={liveClassMode ? "flex flex-wrap items-center justify-center gap-x-5 gap-y-2 px-2 py-2 text-center sm:py-3" : "py-12 text-center sm:py-16"}><div className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full border-2 sm:h-20 sm:w-20 ${voiceActive ? 'border-[#E8A23D] bg-[#E8A23D]/15 shadow-[0_0_0_18px_rgba(232,162,61,0.08)]' : micLevel > 0.04 ? 'border-emerald-300/70 bg-emerald-300/10' : 'border-white/20 bg-white/5'} transition`}><div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#E8A23D] p-1 text-[#172033] sm:h-14 sm:w-14"><Waveform active={voiceActive || micLevel > 0.04} level={voiceActive ? 1 : micLevel} /></div></div><h1 className="mt-2 w-full text-lg font-black tracking-[-0.04em] sm:text-xl">{replaying ? 'Your saved class' : runtimeCopy.label}</h1><p className="mx-auto mt-1 max-w-lg text-xs leading-5 text-slate-200">{status || runtimeCopy.detail}</p><div className="mx-auto mt-4 flex flex-wrap items-center justify-center gap-2 text-[11px] font-black uppercase tracking-[0.12em] text-slate-300"><span className={`rounded-full px-3 py-1.5 ${micLevel > 0.04 ? 'bg-emerald-400/20 text-emerald-200' : micState === 'silent' ? 'bg-amber-400/20 text-amber-200' : 'bg-white/10 text-slate-300'}`}>{micLevel > 0.04 ? 'Mic active' : micState === 'live' ? 'Mic ready' : micState === 'silent' ? 'Mic ready' : micState === 'error' ? 'Mic error' : 'Mic starting'}</span><span className={`rounded-full px-3 py-1.5 ${tutorAudioLive ? 'bg-emerald-400/20 text-emerald-200' : audioState === 'blocked' ? 'bg-red-400/20 text-red-200' : 'bg-white/10 text-slate-300'}`}>{tutorAudioLive ? 'Tutor audio live' : audioState === 'blocked' ? 'Tutor audio blocked' : agentAudioSubscribed ? 'Tutor audio ready' : 'Waiting for tutor audio'}</span><span className={`rounded-full px-3 py-1.5 ${liveStarted ? 'bg-emerald-400/20 text-emerald-200' : 'bg-[#E8A23D]/20 text-[#FFE2A8]'}`}>{liveStarted ? 'Class live · time counting' : 'Tutor preparing · time paused'}</span></div><div className="mt-2 flex items-center justify-center gap-3"><button type="button" onClick={() => void toggleMicrophone()} disabled={!connected} className={`flex h-12 w-12 items-center justify-center rounded-full shadow-lg ${micMuted ? 'bg-white/15 text-white' : 'bg-[#E8A23D] text-[#172033]'}`} aria-label={micMuted ? 'Unmute microphone' : 'Mute microphone'}>{micMuted ? '×' : '●'}</button><span className="text-left text-xs font-bold text-slate-300">{micMuted ? 'Microphone muted' : 'Speak naturally'}<br />Interrupt whenever you need.</span></div></div><div className="flex flex-wrap items-center justify-center gap-2 border-t border-white/10 pt-3"><button type="button" onClick={() => setShowTranscript((value) => !value)} className="rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-black text-white">{showTranscript ? 'Hide transcript' : 'Show live transcript'}</button><button type="button" onClick={() => void toggleTutorAudio()} className={`rounded-xl border px-3 py-2 text-xs font-black ${tutorMuted ? 'border-white/15 bg-white/10 text-white' : tutorAudioLive ? 'border-emerald-300/30 bg-emerald-300/10 text-emerald-100' : 'border-[#E8A23D]/60 bg-[#E8A23D]/15 text-[#FFE2A8]'}`}>{tutorMuted ? 'Turn tutor audio on' : tutorAudioLive ? 'Tutor audio on' : 'Enable tutor audio'}</button><div className="relative"><button type="button" onClick={() => void toggleAmbience()} className={`rounded-xl border px-3 py-2 text-xs font-black ${ambienceEnabled ? 'border-emerald-300/30 bg-emerald-300/10 text-emerald-100' : 'border-[#E8A23D]/60 bg-[#E8A23D]/15 text-[#FFE2A8]'}`}>{ambienceEnabled ? 'Ambience on · stop' : 'Turn ambience on'}</button><button type="button" onClick={() => setAmbienceOpen((value) => !value)} className="rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-black text-white">Choose sound</button>{ambienceOpen && <div className="absolute bottom-11 left-1/2 z-20 w-64 -translate-x-1/2 rounded-2xl border border-white/10 bg-[#172033] p-2 text-left shadow-2xl">{SOUNDSCAPES.map((item) => <button key={item.id} type="button" onClick={() => void selectAmbience(item.id)} className={`w-full rounded-xl px-3 py-3 ${item.id === ambienceId ? 'bg-white/10' : 'hover:bg-white/5'}`}><span className="block text-xs font-black text-white">{item.label}</span><span className="mt-1 block text-[11px] leading-4 text-slate-300">{item.description}</span></button>)}<button type="button" onClick={() => void toggleAmbience()} className="mt-1 w-full rounded-xl bg-[#E8A23D] px-3 py-2 text-xs font-black text-[#172033]">{ambienceEnabled ? 'Turn ambience off' : 'Turn ambience on'}</button></div>}</div>{recordingReady && recordingDownloadUrl && <a href={recordingDownloadUrl} download="lenxiq-live-class.webm" className="rounded-xl border border-[#E8A23D]/60 bg-[#E8A23D]/15 px-3 py-2 text-xs font-black text-[#FFF2D4]">Download session audio</a>}{replaying && <button type="button" onClick={() => { setReplaying(false); setMessages([]); setStatus('Ready when you are. Say what you want to understand.'); }} className="rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs font-black text-white">Start new class</button>}</div></div>{connected && <div className="border-t border-white/10 px-1 pt-4"><label htmlFor="ambience-volume" className="flex items-center justify-between text-xs font-black text-slate-300"><span>Ambience volume</span><span>{Math.round(ambienceVolume * 100)}%</span></label><input id="ambience-volume" type="range" min="0" max="0.42" step="0.01" value={ambienceVolume} onChange={(event) => setAmbienceVolume(Number(event.target.value))} disabled={!ambienceEnabled} className="mt-3 w-full accent-[#E8A23D]" /></div>}{ambienceNotice && connected && <p className="bg-[#FFF8E9] px-6 py-3 text-center text-xs font-bold text-[#6E501E]">{ambienceNotice} If you cannot hear it, raise phone media volume and check Bluetooth output.</p>}{showTranscript && <div className="max-h-72 space-y-3 overflow-y-auto bg-[#101827]/90 px-5 py-5 sm:px-8">{messages.length === 0 && <p className={liveClassMode ? "text-center text-sm font-bold text-white/45" : "text-center text-sm font-bold text-[#8B8578]"}>Your spoken lesson will appear here as it unfolds.</p>}{messages.map((message, index) => <div key={message.id ?? `${message.role}-${index}`} className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}><div className={`max-w-[88%] rounded-2xl px-4 py-3 text-sm leading-6 ${message.role === 'user' ? 'bg-[#1E2A3D] text-white' : 'border border-white/10 bg-white/[0.06] text-white'}`}>{message.content}</div></div>)}</div>}{!showTranscript && latestMessage && <div className={liveClassMode ? "border-t border-white/10 bg-[#101827]/80 px-6 py-4 text-center text-sm leading-6 text-white/65" : "border-t border-[#E7E2D7] bg-[#FBFAF7] px-6 py-4 text-center text-sm leading-6 text-[#6F6A60]"}><span className={liveClassMode ? "font-black text-[#ffd68d]" : "font-black text-[#9A5D00]"}>Live transcript</span> · {latestMessage.content}</div>}{error && <div className="m-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-bold leading-6 text-red-800">{error}</div>}</section>}
    </main>
    {connected && studioOpen && <>
      {showTranscript && <aside style={{bottom:'calc(var(--class-dock-height, 160px) + 8px)'}} className="absolute left-3 right-3 z-40 mx-auto max-h-[36dvh] max-w-3xl overflow-y-auto rounded-2xl border border-white/15 bg-[#0c1423]/95 p-4 text-white shadow-2xl backdrop-blur-xl" aria-label="Live lesson transcript">
        <div className="mb-3 flex items-center justify-between"><p className="text-xs font-black uppercase tracking-[.16em] text-[#ffd080]">Lesson transcript</p><button type="button" onClick={() => setShowTranscript(false)} className="rounded-lg px-3 py-1 text-xs text-white/80">Close ×</button></div>
        {messages.length === 0 ? <p className="text-sm text-white/65">The transcript appears as the tutor speaks.</p> : messages.slice(-12).map((message, index) =>
          <p key={message.id ?? index} className="mb-2 rounded-lg bg-white/[.05] p-2 text-sm leading-6"><span className="mr-2 text-xs font-black text-[#ffd080]">{message.role === 'assistant' ? 'Tutor' : 'You'}</span>{message.content}</p>
        )}
      </aside>}
      {error && <ClassroomAudioNotice message={error} onRetry={directTransport ? ()=>void retryDirectAudio() : undefined}/>}
      <ClassroomDock>
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${!liveStarted ? 'animate-pulse bg-[#e8a23d]' : voiceActive ? 'animate-pulse bg-[#e8a23d]' : micMuted ? 'bg-rose-400' : micHearing ? 'bg-emerald-300' : 'bg-emerald-500/70'}`} />
          <Waveform active={micHearing} level={micMuted ? 0 : micLevel} compact />
          <div className="min-w-0" aria-live="polite">
            <p className="truncate text-[11px] font-bold sm:text-xs">{directTransport ? (error ? 'Class paused · retry audio' : directClass.phase === 'holding' || directClass.phase === 'listening' ? 'Listening — release to send' : directClass.phase === 'processing' ? status : directClass.playing ? 'Tutor speaking' : boardPending ? 'Preparing your first explanation' : status) : reconnectingTutor?'Continuing your lesson…':tutorFailure?(recoveryAttempts<2?'Continuing your lesson…':'Class paused · tutor unavailable'):pressToTalk && (pressPhase === 'holding' || pressPhase === 'listening') ? (micHearing?'Hearing you — release when finished':'Listening — speak, then release') : pressToTalk && pressPhase === 'processing' ? (lastHeard?'Preparing your answer':'Transcribing your question') : !autoLesson?'Paused':boardPending&&rag.ready?'Preparing your first explanation':voiceActive?'Tutor speaking': pressToTalk && !voiceActive ? 'Hold to ask your tutor' : classroomStatus({started:liveStarted,blocked:audioState==='blocked',muted:micMuted,hearing:micHearing,speaking:voiceActive,paused:!autoLesson,state:runtimeState})}</p>
            <p className="hidden truncate text-[10px] text-white/55 sm:block">{pressToTalk ? 'Hold → speak → release for an answer' : micMuted ? 'Tap mic to unmute' : micHearing ? 'Your voice is reaching the class' : lastHeard ? `Heard: ${lastHeard}` : 'Speak anytime · interrupt naturally'}</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 sm:gap-2">
          <button type="button" onClick={() => {
            const next = !autoLessonRef.current;
            if (directTransport) { autoLessonRef.current = next; setAutoLesson(next); if (next) directClass.resume(); else directClass.pause(); return; }
            if(rag.ready){
              void navigateSyllabusLesson(next?'resume':'pause').then(reply=>{
                const running=reply.state.phase==='TEACHING_NODE';
                autoLessonRef.current=running;setAutoLesson(running);
              }).catch(e=>setError(e.message));return;
            }
            autoLessonRef.current = next;
            setAutoLesson(next);
            publishVisualFeedback({type:'lesson_policy',autoContinue:next});
            if (next) requestNextLessonSegment();
            else clearLessonContinueTimer();
          }} aria-label={autoLesson ? 'Pause after this teaching segment' : 'Continue teaching automatically'} aria-pressed={autoLesson} className="min-h-10 rounded-xl border border-white/15 bg-white/10 px-2 py-2 text-[11px] font-bold sm:px-3">{autoLesson ? 'Pause' : 'Resume'}</button>
          <button type="button" onClick={() => setShowTranscript((value) => !value)} aria-label={showTranscript ? 'Hide transcript' : 'Show transcript'} aria-pressed={showTranscript} className="min-h-10 rounded-xl border border-white/15 bg-white/10 px-2 py-2 text-[11px] font-bold sm:px-3">Notes</button>
<ClassAudioOptions pace={teachingPace} onPaceChange={changePace} muted={tutorMuted} blocked={audioState==='blocked'} onSound={()=>void toggleTutorAudio()} pressToTalk={pressToTalk} onMode={directTransport ? undefined : changeMicrophoneMode} voiceMode={directClass.mode} onVoiceMode={directClass.setMode}/>
          {directTransport && directClass.draft!==null && <form className="col-span-full rounded-xl bg-slate-800 p-3" onSubmit={event=>{event.preventDefault();if(directClass.draft?.trim())void directClass.askText(directClass.draft.trim(),true);}}>
            <label className="block text-sm font-bold">Your question<textarea autoFocus rows={2} maxLength={900} className="mt-2 w-full rounded-lg bg-slate-950 p-2 text-base text-white" value={directClass.draft} onChange={event=>directClass.setDraft(event.target.value)}/></label>
            <button type="submit" disabled={!directClass.draft.trim()} className="rounded-lg bg-amber-300 px-4 py-2 text-slate-950">Ask tutor</button><button type="button" className="ml-3" onClick={directClass.discardDraft}>Continue lesson</button>
          </form>}
          {directTransport || pressToTalk ? <HoldToAsk phase={directTransport ? directClass.phase : pressPhase} onHold={(held, cancel)=>{ if (directTransport) void directClass.hold(held, cancel); else setPressMicrophone(held, cancel); }}/> : <button type="button" onClick={()=>void toggleMicrophone()} aria-label={micMuted?'Unmute microphone':'Mute microphone'} className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#e8a23d] text-[#0b1422]">{micMuted?'×':'●'}</button>}

        </div>
      </ClassroomDock>
    </>}
    <audio ref={ambienceAudioRef} loop playsInline preload="auto" className="fixed bottom-0 left-0 z-0 h-px w-px opacity-0 pointer-events-none" aria-label="Live Class ambience" />
    <div ref={audioContainerRef} className="fixed bottom-0 left-0 z-0 h-px w-px overflow-visible opacity-0 pointer-events-none" aria-live="polite" />
  </ClassroomViewport>;
}

export default function VoicePage() {
  return <Suspense fallback={<div className="min-h-screen bg-[#080d16]" />}><VoiceTutorContent /></Suspense>;
}
