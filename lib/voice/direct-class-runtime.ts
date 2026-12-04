import { chunkMedicalSpeech } from './medical-speech';
import { parseTeachingPacket, type TeachingPacket, type VisualCue } from '../live-class/visual-protocol';

export type DirectLessonState = { state_version: number; phase: string; cursor: number; current_node_id: string | null };
export type DirectReply = { ok: boolean; state: DirectLessonState; packet?: TeachingPacket | null; waiting?: boolean };
export type DirectAnswer = { answer: string; notes: string[]; citations: VisualCue['citations']; resumeBridge?: string; sourceMode?: 'course' | 'uploaded' };
type Dependencies = {
  request: (body: Record<string, unknown>) => Promise<DirectReply>;
  play: (text: string, key: string, signal: AbortSignal, onStarted?: () => void) => Promise<void>;
  prefetch?: (text:string,signal:AbortSignal) => Promise<void>;
  restartPassage?: (key:string) => void;
  prepareAhead?: boolean;
  teachingPauseMs?: number;
  onVisual: (cue: VisualCue, index: number, packet: TeachingPacket) => void;
  onTranscript: (role: 'user' | 'assistant', text: string) => void;
  onState?: (state: DirectLessonState) => void;
  onStatus?: (status: string) => void;
  onError?: (error: string) => void;
  onComplete?: () => void;
};

/** One delivery loop owns the cursor. Questions never change the lesson cursor. */
export class DirectClassRuntime {
  sessionId = '';
  syllabusId = '';
  state: DirectLessonState | null = null;
  packet: TeachingPacket | null = null;
  position = { cue: 0, chunk: 0 };
  paused = false;
  private stopped = true;
  private interrupted = false;
  private loop: Promise<void> | null = null;
  private audio: AbortController | null = null;
  private lifecycle = 0;
  private answerSequence = 0;
  private preparedFor: TeachingPacket | null = null;
  private preparedReply: Promise<DirectReply | null> | null = null;
  sourceMode: 'course' | 'uploaded' = 'uploaded';
  private deps: Dependencies;
  constructor(deps: Dependencies) { this.deps = deps; }

  private record(reply: DirectReply) {
    this.state = reply.state;
    this.deps.onState?.(reply.state);
  }
  private load(packet: TeachingPacket) {
    this.packet = parseTeachingPacket(packet);
    this.position = { cue: 0, chunk: 0 };
  }
  async start(sessionId: string, syllabusId: string, sourceMode:'course'|'uploaded'='uploaded') {
    this.stop();
    await this.idle();
    const generation = this.lifecycle;
    this.sessionId = sessionId; this.syllabusId = syllabusId; this.sourceMode = sourceMode; this.preparedFor = null; this.preparedReply = null;
    this.stopped = false; this.paused = false; this.interrupted = false;
    this.packet = null; this.position = { cue: 0, chunk: 0 };
    const boot = await this.deps.request({ action: 'bootstrap', sessionId, syllabusId, sourceMode });
    if (generation !== this.lifecycle) return;
    this.record(boot);
    const opened = await this.deps.request(boot.state.phase === 'TEACHING_NODE'
      ? { action: 'state', sessionId, withPacket: true }
      : { action: 'start', sessionId, stateVersion: boot.state.state_version });
    if (generation !== this.lifecycle) return;
    this.record(opened);
    if (!opened.packet) throw new Error('The first explanation is unavailable.');
    this.load(opened.packet);
    this.drive(); // Starting the room must not await the entire 90-minute lesson.
  }
  private canTeach() { return !this.stopped && !this.paused && !this.interrupted; }
  private drive() {
    if (this.loop || !this.canTeach() || !this.packet) return;
    const generation = this.lifecycle;
    this.loop = this.deliver(generation).catch(error => {
      if (generation !== this.lifecycle || !this.canTeach() || (error instanceof Error && error.name === 'AbortError')) return;
      this.paused = true;
      this.deps.onError?.(error instanceof Error ? error.message : 'The lesson could not continue.');
    }).finally(() => {
      this.loop = null;
      if (generation !== this.lifecycle || !this.canTeach()) return;
      if (this.state?.phase === 'COMPLETED') return;
      this.drive();
    });
  }
  private prepareFollowing(packet:TeachingPacket) {
    if (!this.deps.prepareAhead || this.preparedFor === packet || !this.state || !this.canTeach()) return;
    this.preparedFor = packet;
    const index=(packet.segment_index??0)+1, segment=index<(packet.segment_count??1);
    this.preparedReply=this.deps.request({action:segment?'segment':'prepare_next',
      ...(segment?{segmentIndex:index}:{}),sessionId:this.sessionId,stateVersion:this.state.state_version})
      .then(reply=>segment?reply:null).catch(()=>null);
  }
  private passageKey(packet:TeachingPacket,cue:number,chunk:number) {
    return [this.sessionId,packet.concept_node_id,packet.segment_index??0,cue,chunk].join(':');
  }
  private warmAudio(text:string|undefined,signal:AbortSignal) {
    if(text&&this.deps.prefetch)void this.deps.prefetch(text,signal).catch(()=>undefined);
  }
  private async thinkingPause(ms:number) {
    const controller=new AbortController();this.audio=controller;
    await new Promise<void>((resolve,reject)=>{
      const abort=()=>{clearTimeout(timer);reject(new DOMException('Paused','AbortError'));};
      const timer=setTimeout(()=>{controller.signal.removeEventListener('abort',abort);resolve();},ms);
      controller.signal.addEventListener('abort',abort,{once:true});
    });
  }
  private async deliver(generation: number) {
    while (this.canTeach() && generation === this.lifecycle && this.packet) {
      const packet = this.packet;
      while (this.position.cue < packet.visual_cues.length && this.canTeach()) {
        const index = this.position.cue, cue = packet.visual_cues[index];
        let shown = false;
        const chunks = chunkMedicalSpeech(cue.spoken_text);
        while (this.position.chunk < chunks.length && this.canTeach()) {
          const controller = new AbortController(); this.audio = controller;
          const key = this.passageKey(packet,index,this.position.chunk);
          const following=chunks[this.position.chunk+1]??chunkMedicalSpeech(packet.visual_cues[index+1]?.spoken_text||'')[0];
          await this.deps.play(chunks[this.position.chunk], key, controller.signal,()=>{
            if (!shown) { this.deps.onVisual(cue,index,packet); shown=true; }
            this.warmAudio(following,controller.signal);this.prepareFollowing(packet);
          });
          if (generation !== this.lifecycle || controller.signal.aborted) return;
          this.position.chunk += 1;
          if(this.deps.teachingPauseMs && this.position.chunk < chunks.length && /[.!?]$/.test(chunks[this.position.chunk-1])) await this.thinkingPause(300);
        }
        if (!this.canTeach()) return;
        this.deps.onTranscript('assistant', cue.spoken_text);
        this.position = { cue: index + 1, chunk: 0 };
        const pause = cue.reflection_pause_ms ?? (index+1 < packet.visual_cues.length ? this.deps.teachingPauseMs : 0);
        if (pause) await this.thinkingPause(pause);
      }
      if (!this.canTeach() || !this.state) return;
      this.deps.onStatus?.('Preparing the next explanation…');
      const index = (packet.segment_index ?? 0) + 1;
      const prepared=this.preparedFor===packet?await this.preparedReply:null;
      const reply = prepared??await this.deps.request({
        action: index < (packet.segment_count ?? 1) ? 'segment' : 'next',
        ...(index < (packet.segment_count ?? 1) ? { segmentIndex: index } : {}),
        sessionId: this.sessionId, stateVersion: this.state.state_version,
      });
      if (generation !== this.lifecycle) return;
      this.record(reply);
      if (reply.waiting) {
        this.paused = true; this.deps.onStatus?.('The remaining notes are still indexing. Resume when ready.'); return;
      }
      if (reply.packet) this.load(reply.packet);
      else if (reply.state.phase === 'COMPLETED') {
        this.packet = null; this.deps.onStatus?.('Lesson complete.'); this.deps.onComplete?.(); return;
      } else throw new Error('The next explanation is unavailable. Resume to try again.');
    }
  }
  pause() { this.paused = true; this.audio?.abort(); this.deps.onStatus?.('Lesson paused.'); }
  resume() { this.paused = false; this.deps.onStatus?.('Continuing your lesson…'); this.drive(); }
  interrupt() { this.answerSequence++; this.interrupted = true; this.audio?.abort(); }
  continueLesson() { this.interrupted = false; this.drive(); }
  async idle() { await this.loop; }
  async navigate(action: 'jump' | 'next', conceptNodeId?: string) {
    this.pause(); await this.idle();
    if (this.stopped || !this.state) return;
    const generation = this.lifecycle;
    const reply = await this.deps.request({ action, conceptNodeId, sessionId: this.sessionId, stateVersion: this.state.state_version });
    if (generation !== this.lifecycle) return;
    this.record(reply);
    if (reply.packet) { this.load(reply.packet); this.resume(); }
    else if (reply.state.phase === 'COMPLETED') { this.packet = null; this.deps.onComplete?.(); }
  }
  async answer(question: string, answerer: () => Promise<DirectAnswer>) {
    this.interrupt();
    // An answer must not wait behind an in-flight preparation of the next lesson.
    const turn=this.answerSequence, generation = this.lifecycle, packet = this.packet;
    if (this.stopped || !packet) return;
    this.deps.onTranscript('user', question);
    this.deps.onStatus?.('Preparing your answer…');
    try {
      const result = await answerer();
      if (generation !== this.lifecycle || turn!==this.answerSequence) return;
      const cue: VisualCue = { id: 'answer-' + turn, mode: 'whiteboard_scratchpad',
        title: question, spoken_text: result.answer, steps: result.notes, citations: result.citations };
      const answerChunks=chunkMedicalSpeech(result.answer);
      for (const [index, text] of answerChunks.entries()) {
        const controller = new AbortController(); this.audio = controller;
        await this.deps.play(text, `${this.sessionId}:answer:${this.answerSequence}:${index}`, controller.signal,()=>{
          if(index===0)this.deps.onVisual(cue,this.position.cue,packet);
          this.warmAudio(answerChunks[index+1]??result.resumeBridge,controller.signal);
        });
        if (generation !== this.lifecycle || controller.signal.aborted) return;
      }
      this.deps.onTranscript('assistant', result.answer);
      if(result.resumeBridge&&!this.paused){
        const controller=new AbortController();this.audio=controller;
        await this.deps.play(result.resumeBridge,`${this.sessionId}:bridge:${this.answerSequence}`,controller.signal);
        this.deps.onTranscript('assistant',result.resumeBridge);
      }
      if(this.packet)this.deps.restartPassage?.(this.passageKey(this.packet,this.position.cue,this.position.chunk));
    } finally {
      if (generation === this.lifecycle && turn===this.answerSequence && !this.stopped) {
        const restored=this.packet??packet;
        const index = Math.min(this.position.cue, restored.visual_cues.length - 1);
        this.deps.onVisual(restored.visual_cues[index], index, restored);
        this.continueLesson();
      }
    }
  }
  stop() { this.stopped = true; this.lifecycle += 1; this.audio?.abort(); }
}
