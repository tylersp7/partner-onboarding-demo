/**
 * A worker process: opens the database, picks up every run a previous
 * process left unfinished, finishes them, and exits.
 *
 *   DB_PATH=... CRM_URL=... BILLING_URL=... KEYS_URL=... npm run worker
 *
 * The crash-recovery test starts this as a child process and kills it with
 * SIGKILL in the middle of a downstream call.
 */
import { realClock } from './clock.ts';
import { DEFAULT_RETRY } from './stack.ts';
import { Store } from './store.ts';
import { Orchestrator } from './workflow.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return v;
};

const store = new Store(env('DB_PATH'), realClock);
const orchestrator = new Orchestrator({
  store,
  clock: realClock,
  systemUrls: { crm: env('CRM_URL'), billing: env('BILLING_URL'), api_keys: env('KEYS_URL') },
  retry: DEFAULT_RETRY,
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? 1000),
});

const ids = orchestrator.resumeInterrupted();
console.log(`worker: picked up ${ids.length} run(s)${ids.length ? ': ' + ids.join(', ') : ''}`);
await orchestrator.settle();
for (const id of ids) console.log(`worker: ${id} is ${store.getSignup(id)?.status}`);
store.close();
