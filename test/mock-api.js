// A mock of the Figment agent API for the offline tests. It checks the order fields as the
// real API does and records every call. The offer is a copy of the live public offer.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const API_KEY = 'fig_test_0123456789abcdef0123456789abcdef';
const ACTIVE = ['provisioning', 'ready'];

export async function startMockApi({
    credit = 1000, available = {}, readyAfterPolls = 2, accessDelays = 1,
    ssh, password, macs = [],
} = {}) {
    const offer = JSON.parse(readFileSync(new URL('./fixtures/offer.json', import.meta.url)));
    for (const plan of offer.plans) if (plan.id in available) plan.available_now = available[plan.id];
    const state = { credit, macs: new Map(macs.map(m => [m.id, { polls: 0, accessCalls: 0, spent_cents: 0, ...m }])), orders: new Map(), calls: [] };
    const view = m => ({ id: m.id, plan: m.plan, period: 'hourly', label: m.label || null, state: m.state, state_reason: null, spent_cents: m.spent_cents,
        can_start: m.state === 'stopped' && m.can_start !== false, created_at: m.created_at || null, ready_at: m.ready_at || null,
        last_started_at: m.last_started_at || null, delete_at: m.delete_at || null, credit_cents: state.credit });

    const server = http.createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : undefined;
        const path = new URL(req.url, 'http://mock').pathname.replace(/^\/api\/agent\/v1/, '');
        state.calls.push({ method: req.method, path, body, headers: req.headers });
        const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
        const fail = (status, error) => send(status, { error, message: `mock: ${error}` });

        if (path === '/offer' && req.method === 'GET') return send(200, offer);
        if (req.headers.authorization !== `Bearer ${API_KEY}`) return fail(401, 'unauthorized');
        if (path === '/account' && req.method === 'GET') return send(200, { credit_cents: state.credit, macs: [...state.macs.values()].map(view), limits: { running_macs: 2 } });
        if (path === '/macs' && req.method === 'POST') {
            const key = req.headers['idempotency-key'];
            if (!/^[A-Za-z0-9_-]{16,80}$/.test(key || '')) return fail(400, 'idempotency_key_invalid');
            if (state.orders.has(key)) return send(200, view(state.macs.get(state.orders.get(key))));
            const plan = offer.plans.find(p => p.id === body.plan);
            if (!plan) return fail(400, 'plan_invalid');
            if (body.period !== 'hourly' && body.period !== 'daily') return fail(400, 'period_invalid');
            if (body.accept_terms !== true) return fail(400, 'terms_required');
            if (body.authorization !== 'user_authorized') return fail(400, 'authorization_required');
            if (plan.id === 'intel-vm' && body.intel_compatibility_accepted !== true) return fail(400, 'intel_compatibility_required');
            if (plan.allocation_profile && (body.allocation_accepted !== true || body.allocation_revision !== plan.allocation_profile.revision
                || body.power_policy_revision !== plan.allocation_profile.power_policy.revision
                || body.allocation_disclosure_version !== plan.allocation_disclosure.version)) return fail(400, 'allocation_acceptance_required');
            if (body.label !== undefined && !/^[A-Za-z0-9 _.-]{1,60}$/.test(body.label)) return fail(400, 'label_invalid');
            if (plan.available_now !== true) return fail(409, 'not_available_now');
            if ([...state.macs.values()].filter(m => ACTIVE.includes(m.state)).length >= 2) return fail(409, 'mac_limit_reached');
            if (state.credit < plan.prices_cents.hour) return fail(402, 'credit_required');
            state.credit -= plan.prices_cents.hour;
            const mac = { id: `rent_${randomBytes(24).toString('hex')}`, plan: plan.id, label: body.label, state: 'provisioning', polls: 0, accessCalls: 0, stops: 0, spent_cents: plan.prices_cents.hour };
            state.macs.set(mac.id, mac);
            state.orders.set(key, mac.id);
            return send(201, { ...view(mac), next: 'mock: read GET /macs/{id} until state is "ready".' });
        }
        const match = /^\/macs\/(rent_[a-f0-9]{48})(?:\/(access|stop|start))?$/.exec(path);
        if (!match) return fail(404, 'not_found');
        const mac = state.macs.get(match[1]);
        if (!mac) return fail(404, 'mac_missing');
        if (!match[2]) {
            // The real API has no delete: a person deletes a Mac in the dashboard.
            if (req.method === 'DELETE') return fail(410, 'delete_in_dashboard');
            mac.polls++;
            if (mac.state === 'provisioning' && mac.polls >= readyAfterPolls) mac.state = 'ready';
            return send(200, view(mac));
        }
        if (match[2] === 'access') {
            if (mac.state !== 'ready') return fail(409, 'mac_not_ready');
            mac.accessCalls++;
            if (mac.accessCalls <= accessDelays) return send(200, { id: mac.id, state: 'ready', ssh: { ...ssh, status: 'enable_remote_login' }, login: { available: false, reason: 'desktop_preparing' } });
            return send(200, { id: mac.id, state: 'ready', ssh: { ...ssh, status: 'ready' }, ssh_key: 'none', login: { available: true, account_name: ssh.username, password, expires_at: null } });
        }
        if (match[2] === 'start') {
            // Another caller started it first (raceStart), or it runs already: the same answer, no charge.
            if (mac.raceStart) { mac.raceStart = false; mac.state = 'ready'; }
            if (ACTIVE.includes(mac.state)) return send(200, { ...view(mac), already_running: true });
            if (mac.state !== 'stopped' || mac.can_start === false || mac.startFails) return fail(409, 'start_unavailable');
            const plan = offer.plans.find(p => p.id === mac.plan);
            if (state.credit < plan.prices_cents.hour) return fail(402, 'credit_required');
            state.credit -= plan.prices_cents.hour;
            mac.spent_cents += plan.prices_cents.hour;
            mac.starts = (mac.starts || 0) + 1;
            Object.assign(mac, { state: 'provisioning', polls: 0, accessCalls: 0, delete_at: null });
            return send(200, { ...view(mac), already_running: false });
        }
        mac.stops = (mac.stops || 0) + 1;
        mac.autoDelete = body?.auto_delete_minutes;
        if (ACTIVE.includes(mac.state)) mac.state = 'stopped';
        return send(200, { ...view(mac), next: 'mock: stopped' });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}/api/agent/v1`,
        state,
        calls: (method, path) => state.calls.filter(c => (!method || c.method === method) && (!path || (path instanceof RegExp ? path.test(c.path) : c.path === path))),
        close: () => new Promise(resolve => server.close(resolve)),
    };
}
