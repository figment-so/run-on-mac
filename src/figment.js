// A small client for the Figment agent API. Guide: https://figment.so/agents.md
import { createHash } from 'node:crypto';
export const DEFAULT_API_URL = 'https://figment.so/api/agent/v1';
const USER_AGENT = 'figment-run-on-mac/1.2 (+https://github.com/figment-so/run-on-mac)';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class ApiError extends Error {
    constructor(status, body = {}) {
        super(body.message || `The Figment API answered HTTP ${status}.`);
        this.status = status;
        this.code = body.error || `http_${status}`;
        this.body = body;
    }
}

export function client({ baseUrl = DEFAULT_API_URL, apiKey, retryMs = 3000 }) {
    // Every call is safe to send again: reads, an order with an Idempotency-Key, a start and
    // a stop. So a network error, a 5xx, a 429 or "rental_busy" is tried twice more.
    async function call(method, path, { body, idempotencyKey, tries = 3 } = {}) {
        for (let attempt = 1; ; attempt++) {
            let res;
            try {
                res = await fetch(baseUrl + path, {
                    method,
                    headers: {
                        'User-Agent': USER_AGENT,
                        Accept: 'application/json',
                        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
                    },
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal: AbortSignal.timeout(60_000),
                });
            } catch (err) {
                if (attempt < tries) { await sleep(retryMs * attempt); continue; }
                throw new ApiError(0, { error: 'network_error', message: `The Figment API did not answer (${err.message}).` });
            }
            const data = await res.json().catch(() => ({}));
            if (res.ok) return data;
            const again = res.status >= 500 || res.status === 429 || data.error === 'rental_busy';
            if (again && attempt < tries) { await sleep(retryMs * attempt); continue; }
            throw new ApiError(res.status, data);
        }
    }

    return {
        offer: () => call('GET', '/offer'),
        account: () => call('GET', '/account'),
        order: (body, idempotencyKey) => call('POST', '/macs', { body, idempotencyKey }),
        mac: id => call('GET', `/macs/${id}`),
        access: id => call('POST', `/macs/${id}/access`, { body: { login: true } }),
        // Stop keeps the Mac and its files and stops the running charge. The API cannot delete a
        // Mac. autoDeleteMinutes (optional): the Mac is deleted that many minutes after the stop,
        // never before its free 24 hours end (0 = when they end). Omitted: kept until deleted in
        // the dashboard, at 1/4 of the plan's daily price per day after the free 24 hours.
        stop: (id, autoDeleteMinutes) => call('POST', `/macs/${id}/stop`,
            { body: Number.isSafeInteger(autoDeleteMinutes) && autoDeleteMinutes >= 0 ? { auto_delete_minutes: autoDeleteMinutes } : {} }),
        start: id => call('POST', `/macs/${id}/start`, { body: {} }),
    };
}

// States after which the Mac bills nothing more. "stopping" means the end was accepted.
export const ENDED = ['stopping', 'stopped', 'ended_before_setup', 'failed', 'deleted'];
export const ACTIVE = ['provisioning', 'ready'];
// Labels of Macs that action 1.0 ordered: gha-<run>-<attempt>-<random>-u<deadline, Unix seconds>.
export const LABEL = /^gha-\d+-\d+-[0-9a-f]{6}-u(\d{9,11})$/;
// Labels of Macs that this action orders now and uses again: gha-r-<key>-<random>, where the key
// is a short hash of the repository and the plan (poolKey). One label per order.
export const POOL_LABEL = /^gha-r-([0-9a-f]{8})-[0-9a-f]{6}$/;
export const poolKey = (repository, plan) => createHash('sha256').update(`${repository}\n${plan}`).digest('hex').slice(0, 8);
export const dollars = cents => `$${(cents / 100).toFixed(2)}`;
