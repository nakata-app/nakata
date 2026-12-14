/** One write-capable Builder may submit a proposed *source artifact*.
 * Never execute agent-authored text or interpret commands in a reply.
 */
export const BUILDER_ROOT = 'src/evolution-candidate/';
export function parseBuilderArtifact(response) {
  const body=String(response??'');
  if(body.length>70000) throw Error('Builder artifact exceeds 70 KB response limit');
  const file=body.match(/^BUILDER_FILE:\s*(src\/evolution-candidate\/[A-Za-z0-9_-]{1,55}\.(?:ts|json|md))\s*$/m);
  const start='BUILDER_SOURCE_START';
  const end='BUILDER_SOURCE_END';
  if(!file||body.split(start).length!==2||body.split(end).length!==2)throw Error('Builder must return one allowed BUILDER_FILE and exactly one source block.');
  const begin=body.indexOf(start)+start.length,finish=body.indexOf(end);
  if(finish<=begin||body.slice(0,begin).includes(end))throw Error('Invalid Builder source block.');
  const before=body.slice(begin,finish);
  let source=before.trim().replace(/\r\n/g,'\n');
  // ChatGPT frequently wraps a valid source block in one Markdown code fence.
  // Strip only a single complete outer fence; reject unmatched or nested fences.
  if(source.startsWith('```')){
    const lines=source.split('\n');
    if(!/^```(?:ts|typescript)?$/.test(lines[0]) || lines.at(-1)!=='```')
      throw Error('Builder returned a malformed source code fence.');
    source=lines.slice(1,-1).join('\n');
  }
  if(source.includes('```'))throw Error('Nested Markdown fences are not valid source artifacts.');
  if(source.trim().length<20||new TextEncoder().encode(source).length>48000)throw Error('Builder source must contain 20–48000 UTF-8 bytes.');
  if(/BUILDER_FILE:|BUILDER_SOURCE_START|BUILDER_SOURCE_END/.test(source))throw Error('Nested artifact markers are not supported.');
  return {path:file[1],source};
}

export function canStageBuilder(state,agentId) {
  return state?.status==='running' && state?.builderEnabled===true &&
    state.agents?.some(a=>a.id===agentId&&a.role==='builder') &&
    state.queue?.some(q=>q.agentId===agentId);
}
