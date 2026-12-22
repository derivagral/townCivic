import '../util/env.ts';
import { checkpointRefresh, resumeRefresh } from './snapshot.ts';

const [action, base] = process.argv.slice(2);
if (!base || !/^[0-9a-f]{64}$/.test(base)) throw new Error('Expected a verified published SHA-256');
if (action === 'resume') {
  if (await resumeRefresh(base)) console.log('Restored unpublished Refresh work for ' + base);
  else console.log('Starting from the verified published database');
} else if (action === 'save') {
  await checkpointRefresh(base);
  console.log('Saved unpublished Refresh work for ' + base);
} else throw new Error('Expected resume or save');
