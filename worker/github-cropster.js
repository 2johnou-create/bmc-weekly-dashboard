import { validSyncJobId } from './cropster-reader.js';

const dispatchUrl = 'https://api.github.com/repos/2johnou-create/bmc-weekly-dashboard/actions/workflows/cropster-refresh.yml/dispatches';
const cooldown = 6 * 60_000;

export async function dispatchCropsterWorker(env, sync, {now = new Date(), fetcher = fetch} = {}) {
  if (sync?.phase !== 'warming' || !validSyncJobId(sync.jobId)) return null;
  const token = env.CROPSTER_GITHUB_ACTIONS_TOKEN;
  if (typeof token !== 'string' || !/^github_pat_[A-Za-z0-9_]{32,220}$/.test(token)) return 'not-connected';

  // Multiple cloud checks and browser refreshes share the same queue row.
  // Reserve the dispatch while leaving native runners free to claim it.
  const reservation = await env.DB.prepare(`UPDATE dashboard_source_jobs SET next_attempt_at=?
    WHERE id=? AND week_start=? AND provider='pull' AND phase='warming' AND next_attempt_at<=?
    RETURNING id`).bind(now.getTime() + cooldown, sync.jobId, sync.weekStart, now.getTime()).first();
  if (!reservation) return 'recently-requested';
  try {
    const response = await fetcher(dispatchUrl, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8_000),
      headers:{Authorization:'Bearer ' + token, Accept:'application/vnd.github+json',
        'Content-Type':'application/json', 'User-Agent':'BMC-Weekly-Dashboard'},
      body:JSON.stringify({ref:'main', inputs:{refresh_now:'false'}}),
    });
    await response.body?.cancel();
    return response.ok ? 'accepted' : 'failed';
  } catch {
    return 'failed';
  }
}
