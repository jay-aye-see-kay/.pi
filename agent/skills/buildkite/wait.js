// Loaded by the Buildkite skill in codemode. Keep the build pinned across polls.
return async function wait(pipeline, number, step) {
  if (!pipeline || !/^[1-9]\d*$/.test(String(number)) || (step !== undefined && !step?.trim())) {
    throw new Error('Expected pipeline, build number and optional nonempty step key');
  }
  const build = { org_slug: 'culture-amp', pipeline_slug: pipeline, build_number: String(number) };
  async function unpack(call) {
    const r = await call;
    if (r.isError) throw new Error(r.content[0]?.text || 'Buildkite MCP error');
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  }

  if (!step) {
    for (let i = 1; i <= 10; i++) {
      const { finished, state, build_elapsed_seconds } = await unpack(tools.mcp__buildkite__wait_for_build(build));
      if (typeof finished !== 'boolean' || !state) throw new Error('Invalid wait_for_build response');
      if (finished || i === 10) return { finished, state, build_elapsed_seconds };
    }
  }

  const pending = new Set(['pending', 'scheduled', 'assigned', 'accepted', 'running', 'waiting',
    'limiting', 'limited', 'canceling', 'timing_out']);
  for (let i = 1; i <= 20; i++) {
    const { items, links } = await unpack(tools.mcp__buildkite__list_jobs({
      ...build, step_key: step, include_retried_jobs: false, per_page: 100,
    }));
    if (!Array.isArray(items) || !items.length) throw new Error('Step not found yet; check the key and pipeline upload');
    if (links?.next) throw new Error('Step spans multiple pages; inspect all shards with list_jobs');
    if (items.some(j => j.step_key !== step || !j.state)) throw new Error('Unexpected step response');
    const states = [...new Set(items.map(j => j.state))];
    const result = { step, states, jobs: items.length };
    if (states.every(s => s === 'passed')) return { ...result, outcome: 'passed' };
    if (states.some(s => s !== 'passed' && !pending.has(s))) return { ...result, outcome: 'inspect' };
    if (i === 20) return { ...result, outcome: 'timeout' };
    const delay = await tools.bash({ command: 'sleep 15', timeout: 20 });
    if (delay.exit_code !== 0) throw new Error('Polling delay interrupted');
  }
};
