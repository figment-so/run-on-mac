// Post step. GitHub runs it after the job, also when the job failed or was cancelled
// (post-if: always()). It stops the Mac of the main step if it still runs, with the same
// auto-delete time. The API cannot delete a Mac.
import * as gha from './gha.js';
import { client, ACTIVE, DEFAULT_API_URL } from './figment.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function post() {
    const macId = gha.state('mac_id');
    const label = gha.state('label');
    if (!macId && !label) return gha.info('No Mac was ordered or started. Nothing to stop.');
    const apiKey = gha.input('api-key');
    gha.mask(apiKey);
    const api = client({ baseUrl: gha.input('api-url') || DEFAULT_API_URL, apiKey });
    const saved = Number(gha.state('auto_delete'));
    const autoDelete = Number.isSafeInteger(saved) ? saved : 0;

    // The main step can stop between the order and the save of the Mac id. Then its label
    // (one label per order) finds it.
    const ids = macId ? [macId]
        : (await api.account()).macs.filter(m => m.label === label && ACTIVE.includes(m.state)).map(m => m.id);
    for (const id of ids) {
        if (gha.state('ended') === 'true') {
            const mac = await api.mac(id).catch(() => null);
            if (mac && !ACTIVE.includes(mac.state)) { gha.info(`Mac ${id} is already stopped (${mac.state}).`); continue; }
        }
        let lastError;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const ended = await api.stop(id, autoDelete);
                gha.info(`Mac ${id} stopped (${ended.state}).`);
                lastError = null;
                break;
            } catch (err) {
                lastError = err;
                if (attempt < 3) await sleep(5_000 * attempt);
            }
        }
        if (lastError) {
            gha.error(`Could not stop Mac ${id} (${lastError.message}). It is billed until it is stopped. Stop it now: `
                + `curl -X POST https://figment.so/api/agent/v1/macs/${id}/stop -H "Authorization: Bearer $FIGMENT_API_KEY", `
                + 'or write to support@figment.so.');
            process.exitCode = 1;
        }
    }
}

post().catch(err => {
    gha.error(`Post step: ${err.message}. Look at your Macs with GET https://figment.so/api/agent/v1/account and stop any that still run.`);
    process.exitCode = 1;
});
