import test from 'node:test';
import assert from 'node:assert/strict';
import { assignmentState } from '../src/assignment-state.js';
import type { Execution } from '../src/execution.js';

test('assignment state is scoped to the sole accepted input, bounded and text-free',()=>{
  const parent='plugin:workspaces:alpha', id='a'.repeat(36), input=parent+':'+id;
  const row={parent,status:'paused',question:{text:'private'},dependency:{anchor:{inputIds:[input]}}} as Execution;
  assert.equal(assignmentState(parent,id,[]),undefined);
  assert.equal(assignmentState(parent,id,Array(65).fill(row)),undefined);
  const mixed={...row,dependency:{anchor:{inputIds:[input,'second']}}} as Execution;
  const state=assignmentState(parent,id,[row,mixed,{...row,parent:'foreign'}, {...row,status:'running'}, {...row,status:'blocked',diagnosticCode:'assessment-stalled'}]);
  assert.deepEqual(state,{version:1,counts:{running:1,ready:0,paused:1,blocked:1,completed:0,cancelled:0},questions:1,held:0,assessments:1});
  assert.equal(assignmentState(parent,'b'.repeat(36),[row]),undefined);
});
