/** Format teaching notes without cutting away the explanation or its qualifications. */
export function conciseLessonPoint(value: string): string {
  const core=value.replace(/```[\s\S]*?```/g,' ').replace(/\*\*|__|`/g,'')
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/,'').replace(/\s+/g,' ').trim();
  if(!core||/^#{1,6}\s/.test(core)||/^(?:hello|welcome|what would you like|you can interrupt)\b/i.test(core))return '';
  return core.charAt(0).toUpperCase()+core.slice(1);
}
export function lessonPoints(markdown: string): string[] {
  // A bullet is a complete learning unit. Sentence splitting separates examples
  // and explanations from the statements they qualify.
  return markdown.split(/\n+/).map(line => conciseLessonPoint(line)).filter(Boolean).slice(-48);
}
export function visibleFlowIndexes(active: number): number[] {
  return Array.from({length:Math.min(3,active+1)},(_,index)=>Math.max(0,active-2)+index);
}
export function classroomStatus(input:{started:boolean;blocked:boolean;muted:boolean;hearing:boolean;speaking:boolean;paused:boolean;state:string}):string {
  if(input.blocked)return 'Enable sound';
  if(!input.started)return 'Tutor is joining';
  if(input.hearing&&!input.muted)return 'Hearing you';
  if(input.speaking)return 'Tutor speaking';
  if(input.paused)return 'Lesson paused';
  if(input.state==='THINKING'||input.state==='ANSWERING')return 'Thinking';
  if(input.state==='RESUMING')return 'Continuing lesson';
  if(input.state==='INTERRUPTED')return 'Go ahead';
  if(input.state==='ERROR')return 'Needs attention';
  if(input.muted)return 'Mic muted';
  return 'Listening';
}
