// Main step: order an hourly Mac, copy the workspace to it, run the commands over SSH,
// copy files back, and end the Mac. The post step (post.js) ends the Mac again if this
// step stops early (a crash, a cancel, a runner that dies).
import { createWriteStream, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as gha from './gha.js';
import { client, ApiError, ACTIVE, ENDED, LABEL, DEFAULT_API_URL, dollars } from './figment.js';
import { Mac, REMOTE_DIR, missingTools, shellQuote } from './mac.js';

// The guide asks for at most one read of a Mac every 30 seconds.
const POLL_MS = Number(process.env.FIGMENT_TEST_POLL_MS) || 30_000;
// A Mac of an earlier run is ended at the next run only this long after its deadline.
const SWEEP_GRACE_MS = 15 * 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class Stop extends Error {}
const stop = message => { throw new Stop(message); };

function readInputs() {
    const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
    const maxMinutes = Number(gha.input('max-minutes') || '60');
    const minCredit = Number(gha.input('min-credit-cents') || '0');
    if (gha.input('accept-terms') !== 'true') {
        stop('Set accept-terms: true. It accepts https://figment.so/terms, Apple\'s macOS software license agreement and the notice of the plan (see the README). Nothing was ordered.');
    }
    if (!(maxMinutes > 0 && maxMinutes <= 1440)) stop('max-minutes must be a number above 0 and at most 1440.');
    if (!(Number.isSafeInteger(minCredit) && minCredit >= 0)) stop('min-credit-cents must be a whole number of cents.');
    return {
        apiKey: gha.input('api-key', { required: true }),
        run: gha.input('run', { required: true }),
        plan: gha.input('plan') || 'apple-silicon-vm',
        maxMinutes, minCredit,
        upload: path.resolve(workspace, gha.input('upload') || '.'),
        exclude: gha.lines(gha.input('exclude')),
        download: gha.lines(gha.input('download')),
        downloadTo: path.resolve(workspace, gha.input('download-to') || 'figment-mac-output'),
        forwardEnv: gha.lines(gha.input('forward-env').replace(/,/g, '\n')),
        sweep: gha.input('sweep') !== 'false',
        apiUrl: gha.input('api-url') || DEFAULT_API_URL,
    };
}

// The order fields that the plan needs. accept-terms: true is the consent for all of them.
function orderBody(plan, label) {
    const body = { plan: plan.id, period: 'hourly', accept_terms: true, authorization: 'user_authorized', label };
    if ([].concat(plan.requires || []).includes('intel_compatibility_accepted')) body.intel_compatibility_accepted = true;
    if (plan.allocation_profile) {
        Object.assign(body, {
            allocation_accepted: true,
            allocation_revision: plan.allocation_profile.revision,
            power_policy_revision: plan.allocation_profile.power_policy.revision,
            allocation_disclosure_version: plan.allocation_disclosure.version,
        });
    }
    return body;
}

// End Macs that earlier runs of this action left behind (a runner that died before its
// post step). Only Macs with this action's label whose deadline passed long ago.
async function sweep(api, macs = []) {
    for (const mac of macs) {
        const deadline = Number(LABEL.exec(mac.label || '')?.[1]) * 1000;
        if (!deadline || !ACTIVE.includes(mac.state) || Date.now() < deadline + SWEEP_GRACE_MS) continue;
        gha.warning(`Mac ${mac.id} (${mac.label}) of an earlier run is still running after its deadline. Ending it.`);
        await api.end(mac.id).catch(err => gha.warning(`Could not end ${mac.id}: ${err.message}`));
    }
}

async function waitReady(api, id, deadline) {
    let last = '';
    for (;;) {
        const mac = await api.mac(id);
        const now = `${mac.state}${mac.state_reason ? ` (${mac.state_reason})` : ''}`;
        if (now !== last) gha.info(`Mac state: ${now}`);
        last = now;
        if (mac.state === 'ready') return mac;
        if (ENDED.includes(mac.state)) stop(`The Mac is ${now}. It will not become ready.`);
        if (Date.now() + POLL_MS > deadline) stop(`The Mac was not ready within max-minutes. Last state: ${now}.`);
        await sleep(POLL_MS);
    }
}

// SSH address and the Mac login. Both can lag a little behind state "ready".
async function waitAccess(api, id, deadline) {
    for (;;) {
        let why;
        try {
            const access = await api.access(id);
            if (access.login?.password) gha.mask(access.login.password);
            if (access.login?.reason === 'not_offered') stop('The API does not give the Mac login to this account, so the action cannot sign in.');
            if (access.ssh?.status === 'ready' && access.login?.available) return access;
            why = `ssh ${access.ssh?.status}, login ${access.login?.available ? 'available' : access.login?.reason}`;
        } catch (err) {
            if (!(err instanceof ApiError) || !['mac_not_ready', 'access_unavailable'].includes(err.code)) throw err;
            why = err.code;
        }
        if (Date.now() + POLL_MS > deadline) stop(`SSH was not ready within max-minutes (${why}).`);
        gha.info(`Waiting for SSH: ${why}.`);
        await sleep(POLL_MS);
    }
}

async function main() {
    const opts = readInputs();
    gha.mask(opts.apiKey);
    const missing = missingTools();
    if (missing) stop(`${missing} Nothing was ordered.`);
    const api = client({ baseUrl: opts.apiUrl, apiKey: opts.apiKey });
    const children = new Set();
    let macId = null;
    let ending = null;
    // End the Mac once, from whichever path gets here first.
    const endMac = () => ending || (ending = (async () => {
        if (!macId) return null;
        try {
            const ended = await api.end(macId);
            gha.saveState('ended', 'true');
            gha.info(`Mac ${macId} ended (${ended.state}). It cost ${dollars(ended.spent_cents || 0)}.`);
            gha.setOutput('spent-cents', ended.spent_cents || 0);
            return ended;
        } catch (err) {
            gha.warning(`Could not end Mac ${macId} now (${err.message}). The post step tries again.`);
            return null;
        }
    })());
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.on(signal, async () => {
            gha.warning(`Got ${signal}: the job was cancelled. Ending the Mac.`);
            for (const child of children) child.kill('SIGTERM');
            await Promise.race([endMac(), sleep(20_000)]);
            process.exit(1);
        });
    }

    // 1. Plan, price and availability, from the live offer.
    const offer = await api.offer();
    const plan = offer.plans.find(p => p.id === opts.plan);
    if (!plan) stop(`Plan "${opts.plan}" is not in the offer. Plans: ${offer.plans.map(p => p.id).join(', ')}.`);
    if (!plan.periods_for_agents?.includes('hourly')) stop(`Plan "${plan.id}" cannot be rented by the hour through the API.`);
    if (plan.available_now === false) {
        const free = offer.plans.filter(p => p.available_now).map(p => p.id);
        stop(`No ${plan.name} is free now. Nothing was ordered. Try again later${free.length ? `, or use plan: ${free.join(' or ')}` : ''}.`);
    }

    // 2. Account: end Macs left behind by earlier runs, then the credit guard.
    const account = await api.account();
    if (opts.sweep) await sweep(api, account.macs);
    const hour = plan.prices_cents.hour;
    const hours = Math.max(1, Math.ceil(opts.maxMinutes / 60));
    const needed = Math.max(hour * hours, opts.minCredit);
    if (account.credit_cents < needed) {
        stop(`The account has ${dollars(account.credit_cents)} of credit. This run can cost up to ${dollars(hour * hours)} `
            + `(${hours} h of ${plan.id} at ${dollars(hour)}/h), and the action needs at least ${dollars(needed)}. Nothing was ordered. `
            + 'Buy credit with POST /credit (https://figment.so/agents.md), or lower max-minutes.');
    }

    // 3. Order. The label carries the deadline, for the sweep of a later run.
    const deadline = Date.now() + opts.maxMinutes * 60_000;
    const nonce = randomBytes(12).toString('hex');
    const idempotencyKey = `gha-${process.env.GITHUB_RUN_ID || '0'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}-${nonce}`;
    const label = `gha-${process.env.GITHUB_RUN_ID || '0'}-${process.env.GITHUB_RUN_ATTEMPT || '1'}-${nonce.slice(0, 6)}-u${Math.floor(deadline / 1000)}`;
    gha.saveState('label', label);
    gha.info(`accept-terms: true accepts https://figment.so/terms and Apple's macOS software license agreement (${offer.apple_software_license?.url || 'https://www.apple.com/legal/sla/'}) for this account.`);
    if (plan.allocation_disclosure?.text) gha.info(`Plan notice (${plan.allocation_disclosure.version}): ${plan.allocation_disclosure.text}`);
    if (plan.notice) gha.info(`Plan notice: ${plan.notice}`);
    gha.info(`Ordering ${plan.name} (${plan.id}) by the hour, ${dollars(hour)}/h, first hour billed at the start. max-minutes: ${opts.maxMinutes}.`);
    let mac;
    try {
        mac = await api.order(orderBody(plan, label), idempotencyKey);
    } catch (err) {
        if (err.code === 'credit_required') stop(`Not enough credit: ${err.message}`);
        if (err.code === 'mac_limit_reached') stop(`${err.message} Each account runs at most ${offer.limits?.running_macs_per_account ?? 2} Macs at one time.`);
        throw err;
    }
    macId = mac.id;
    gha.saveState('mac_id', macId);
    gha.setOutput('mac-id', macId);
    gha.info(`Ordered Mac ${macId}.`);

    let exitCode = 1;
    const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'figment-mac-'));
    try {
        // 4. Wait for the Mac, then for SSH.
        gha.group('Wait for the Mac');
        await waitReady(api, macId, deadline);
        const access = await waitAccess(api, macId, deadline);
        gha.endGroup();

        // 5. Sign in once with the password and install a new key.
        const ssh = new Mac({ host: access.ssh.host, port: access.ssh.port, user: access.ssh.username || access.login.account_name, dir, children });
        let installed = false;
        for (let attempt = 1; attempt <= 4 && !installed; attempt++) {
            installed = await ssh.installKey(access.login.password);
            if (!installed && attempt < 4) { gha.info('SSH sign-in did not work yet. Trying again in 15 seconds.'); await sleep(Math.min(15_000, POLL_MS)); }
        }
        if (!installed || (await ssh.exec('true')).code !== 0) stop(`Could not sign in to the Mac over SSH (port ${access.ssh.port}).`);
        gha.info(`Connected: ${access.ssh.username}@${access.ssh.host}, port ${access.ssh.port}.`);
        const left = () => deadline - Date.now();

        // 6. Copy the workspace, the forwarded variables and the script.
        gha.group(`Copy ${path.relative(process.env.GITHUB_WORKSPACE || process.cwd(), opts.upload) || '.'} to the Mac`);
        if (!(await ssh.upload(opts.upload, opts.exclude, left()))) stop('Could not copy the workspace to the Mac.');
        gha.endGroup();
        const envLines = opts.forwardEnv.filter(name => {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) stop(`forward-env: "${name}" is not a variable name.`);
            if (process.env[name] === undefined) { gha.warning(`forward-env: ${name} is not set on the runner.`); return false; }
            return true;
        }).map(name => `export ${name}=${shellQuote(process.env[name])}\n`).join('');
        const putEnv = await ssh.exec('umask 077; cat > "$HOME/.figment-env"', { input: envLines });
        const putScript = await ssh.exec('umask 077; cat > "$HOME/.figment-run.sh"', { input: `${opts.run}\n` });
        if (putEnv.code !== 0 || putScript.code !== 0) stop('Could not copy the script to the Mac.');

        // 7. Run. Keep a tenth of the time (at most 2 minutes) to bring files back.
        mkdirSync(opts.downloadTo, { recursive: true });
        const log = createWriteStream(path.join(opts.downloadTo, 'figment-mac.log'));
        const reserve = Math.min(120_000, opts.maxMinutes * 6_000);
        gha.info(`Running the commands on the Mac in ${REMOTE_DIR}.`);
        const result = await ssh.exec(
            `cd "${REMOTE_DIR}" && . "$HOME/.figment-env" && rm -f "$HOME/.figment-env" && exec /bin/bash --noprofile --norc -eo pipefail "$HOME/.figment-run.sh"`,
            { onStdout: c => { process.stdout.write(c); log.write(c); }, onStderr: c => { process.stderr.write(c); log.write(c); }, timeoutMs: left() - reserve });
        await new Promise(resolve => log.end(resolve));
        exitCode = result.timedOut ? 124 : result.code;
        if (result.timedOut) gha.error(`The commands ran past max-minutes (${opts.maxMinutes}) and were stopped.`);
        else if (exitCode !== 0) gha.error(`The commands failed on the Mac with exit code ${exitCode}.`);

        // 8. Bring files back, also after a failure: a log or a crash report helps most then.
        if (opts.download.length) {
            gha.group('Copy files from the Mac');
            const got = await ssh.download(opts.download, opts.downloadTo, Math.max(15_000, left()));
            if (got === 'none') gha.warning('None of the download paths exist on the Mac.');
            if (got === 'failed') gha.warning('Could not copy all files back from the Mac.');
            gha.endGroup();
        }
        gha.setOutput('output-dir', opts.downloadTo);
    } finally {
        gha.endGroup();
        gha.setOutput('exit-code', exitCode);
        await endMac();
        rmSync(dir, { recursive: true, force: true });
    }
    if (exitCode !== 0) process.exitCode = 1;
}

main().catch(err => {
    gha.error(err instanceof Stop ? err.message : `${err.code ? `${err.code}: ` : ''}${err.message}`);
    process.exitCode = 1;
});
