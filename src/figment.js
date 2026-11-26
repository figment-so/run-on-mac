// A small client for the Figment agent API. Guide: https://figment.so/agents.md
export const DEFAULT_API_URL = 'https://figment.so/api/agent/v1';
const USER_AGENT = 'figment-run-on-mac/1 (+https://github.com/figment-so/run-on-mac)';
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
    // Every call is safe to send again: reads, an order with an Idempotency-Key, and the
    // end of a Mac. So a network error, a 5xx, a 429 or "rental_busy" is tried twice more.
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
        // End the Mac and its billing, for good. Today POST /macs/{id}/stop ends a rental.
        // When stop becomes a pause that keeps the disk, DELETE /macs/{id} ends a Mac; until
        // then the API answers DELETE with 405. So: DELETE first, and stop only after a 405.
        async end(id) {
            try {
                return { ...(await call('DELETE', `/macs/${id}`)), ended_with: 'delete' };
            } catch (err) {
                if (err.status !== 405) throw err;
            }
            return { ...(await call('POST', `/macs/${id}/stop`, { body: {} })), ended_with: 'stop' };
        },
    };
}

// States after which the Mac bills nothing more. "stopping" means the end was accepted.
export const ENDED = ['stopping', 'stopped', 'ended_before_setup', 'failed', 'deleted'];
export const ACTIVE = ['provisioning', 'ready'];
// Labels of Macs that this action orders: gha-<run>-<attempt>-<random>-u<deadline, Unix seconds>.
export const LABEL = /^gha-\d+-\d+-[0-9a-f]{6}-u(\d{9,11})$/;
export const dollars = cents => `$${(cents / 100).toFixed(2)}`;
