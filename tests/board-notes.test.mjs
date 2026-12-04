import test from 'node:test';import assert from 'node:assert/strict';
import {progressiveAnchors} from '../lib/live-class/board-notes.ts';
test('recap duplicates do not masquerade as board progression',()=>{
 assert.deepEqual(progressiveAnchors(['Male predominance','Age >50 years'],['Recap: Male, >50','High-risk profile']),['Male predominance','Age >50 years','High-risk profile']);
 assert.deepEqual(progressiveAnchors(['Avoid below 15 mL/min'],['Use above 15 mL/min']),['Avoid below 15 mL/min','Use above 15 mL/min']);
});

test('later points retain the foundation and mechanism for review',()=>{
 const first=['The first note defines the clinical concept.', 'The second note explains why it develops.'];
 const rest=Array.from({length:8},(_,i)=>'Further explanation '+i);
 const result=progressiveAnchors(first,rest);
 assert.deepEqual(result,[...first,...rest]);
});
