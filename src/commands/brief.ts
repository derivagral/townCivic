import '../util/env.ts';
import { getDb, closeDb } from '../db/index.ts';
import { generateBrief } from '../briefs.ts';
const [id, model, flag, ...extra] = process.argv.slice(2);
if (!id || model?.startsWith('-') || (flag !== undefined && flag !== '--generate') || extra.length)
  throw new Error('Usage: npm run brief -- EVENT_ID [MODEL [--generate]]');
const key = flag ? process.env.ANTHROPIC_API_KEY?.trim() : undefined;
if (flag && !key) throw new Error('Missing ANTHROPIC_API_KEY');
try {
  console.log(JSON.stringify(await generateBrief(getDb(), id, model, key), null, 2));
} finally {
  closeDb();
}
