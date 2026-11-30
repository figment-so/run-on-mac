// Offline tests: the real main and post steps run as GitHub would run them, against the mock
// API and the fake ssh. No network, no credit, no Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi, API_KEY } from './mock-api.js';
import { POOL_LABEL, poolKey } from '../src/figment.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = "correct horse 'battery' $staple";
const SSH = { host: 'mac.test', port: 2201, username: 'macuser' };

// Read a GITHUB_OUTPUT or GITHUB_STATE file: name<<delimiter, value, delimiter.
function readCommandFile(file) {
    const out = {};
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    for (const m of text.matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) out[m[1]] = m[3];
    return out;
}

function setup(t, apiOptions = {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'run-on-mac-test-'));
    const ws = path.join(dir, 'workspace');
    const home = path.join(dir, 'mac-home');
    const bin = path.join(dir, 'bin');
    for (const d of [ws, home, bin, path.join(dir, 'runner-temp'), path.join(ws, 'src')]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(ws, 'src', 'hello.txt'), 'hello from the workspace\n');
    writeFileSync(path.join(ws, 'secret.local'), 'must not be copied\n');
    writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-ssh.js')}" "$@"\n`);
    chmodSync(path.join(bin, 'ssh'), 0o755);
    return { dir, ws, home, bin, apiOptions: { ssh: SSH, password: PASSWORD, ...apiOptions } };
}

// Run one step (main or post) like the runner: inputs as INPUT_*, state as STATE_*.
function step(script, env, { onStart } = {}) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [path.join(ROOT, 'src', script)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', c => { out += c; });
        child.stderr.on('data', c => { out += c; });
        onStart?.(child, () => out);
        child.on('close', code => resolve({ code, out }));
    });
}

// ctx and mock: pass the ones of an earlier run to run again on the same Mac and API.
async function runAction(t, { api: apiOptions = {}, inputs = {}, env = {}, onMainStart, ctx: given, mock } = {}) {
    const ctx = given || setup(t, apiOptions);
    const api = mock || await startMockApi(ctx.apiOptions);
    if (!mock) t.after(() => api.close());
    const files = { GITHUB_OUTPUT: path.join(ctx.dir, 'output'), GITHUB_STATE: path.join(ctx.dir, 'state') };
    const base = {
        PATH: `${ctx.bin}:${process.env.PATH}`, HOME: process.env.HOME,
        GITHUB_WORKSPACE: ctx.ws, RUNNER_TEMP: path.join(ctx.dir, 'runner-temp'), ...files,
        GITHUB_RUN_ID: '4242', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: 'acme/app', FIGMENT_TEST_POLL_MS: '20',
        FAKE_MAC_HOME: ctx.home, FAKE_MAC_USER: SSH.username, FAKE_MAC_HOST: SSH.host, FAKE_MAC_PORT: String(SSH.port), FAKE_MAC_PASSWORD: PASSWORD,
        FAKE_SSH_LOG: path.join(ctx.dir, 'ssh.log'),
        ...env,
    };
    const all = { 'api-key': API_KEY, 'api-url': api.url, 'accept-terms': 'true', run: 'echo hi', ...inputs };
    for (const [name, value] of Object.entries(all)) base[`INPUT_${name.toUpperCase()}`] = value;
    const main = await step('main.js', base, { onStart: onMainStart });
    const state = readCommandFile(files.GITHUB_STATE);
    const postEnv = { ...base };
    for (const [name, value] of Object.entries(state)) postEnv[`STATE_${name}`] = value;
    const post = await step('post.js', postEnv);
    const sshLog = existsSync(base.FAKE_SSH_LOG) ? readFileSync(base.FAKE_SSH_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    return { ...ctx, api, main, post, state, outputs: readCommandFile(files.GITHUB_OUTPUT), sshLog };
}

const oneMac = api => [...api.state.macs.values()][0];
const hoursAgo = h => new Date(Date.now() - h * 3600_000).toISOString();

const KEY = poolKey('acme/app', 'apple-silicon-vm');

test('orders a Mac, runs the commands, brings files back and stops the Mac', async t => {
    const r = await runAction(t, {
        api: { available: { 'apple-silicon-vm': true } },
        inputs: {
            run: 'cat src/hello.txt\nmkdir -p build\necho "token=$SIGNING_TOKEN runner=${RUNNER_ONLY:-unset}" > build/result.txt\nls secret.local 2>/dev/null || echo "no secret.local"',
            exclude: 'secret.local', download: 'build/result.txt\nbuild/*.missing', 'forward-env': 'SIGNING_TOKEN',
        },
        env: { SIGNING_TOKEN: "it's forwarded", RUNNER_ONLY: 'stays on the runner' },
    });
    assert.equal(r.main.code, 0, r.main.out);
    assert.equal(r.post.code, 0, r.post.out);
    const mac = oneMac(r.api);
    assert.equal(r.outputs['mac-id'], mac.id);
    assert.equal(r.outputs['exit-code'], '0');
    assert.equal(r.outputs['spent-cents'], '40');

    // The order: the plan's own allocation values from the offer, and a label for this repository and plan.
    const order = r.api.calls('POST', '/macs')[0];
    const plan = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/offer.json'))).plans.find(p => p.id === 'apple-silicon-vm');
    assert.equal(order.body.allocation_revision, plan.allocation_profile.revision);
    assert.equal(order.body.allocation_disclosure_version, plan.allocation_disclosure.version);
    assert.equal(POOL_LABEL.exec(order.body.label)?.[1], KEY);
    assert.match(r.main.out, /Plan notice \(m4-shared-disclosure-[^)]+\): 4 shared vCPUs/);

    // The work: the copy, the forwarded variable, the runner-only variable not forwarded, the exclude.
    const result = readFileSync(path.join(r.ws, 'figment-mac-output', 'build', 'result.txt'), 'utf8');
    assert.equal(result, "token=it's forwarded runner=unset\n");
    const log = readFileSync(path.join(r.ws, 'figment-mac-output', 'figment-mac.log'), 'utf8');
    assert.match(log, /hello from the workspace/);
    assert.match(log, /no secret.local/);
    assert.match(r.main.out, /not on the Mac: build\/\*\.missing/);
    assert.ok(!existsSync(path.join(r.home, '.figment-env')), 'the forwarded variables are removed from the Mac');

    // Secrets: masked, and never on an ssh command line.
    assert.ok(r.main.out.includes(`::add-mask::${API_KEY}`));
    assert.ok(r.main.out.includes('::add-mask::correct horse'));
    assert.equal(r.main.out.split(PASSWORD).length - 1, 1, 'the password appears only in its mask command');
    assert.ok(r.sshLog.every(entry => !entry.args.join(' ').includes('horse')));
    assert.equal(r.sshLog.filter(entry => entry.password).length, 1, 'one password sign-in, then the key');

    // Stopped once by the main step with auto-delete 0 (deleted when its free day ends), not
    // again by the post step. The API has no delete, and the action never calls one.
    assert.equal(mac.state, 'stopped');
    assert.equal(mac.stops, 1);
    assert.equal(mac.autoDelete, 0);
    assert.equal(r.api.calls('DELETE').length, 0);
    assert.match(r.main.out, /deleted when its free 24 hours end/);
    assert.match(r.post.out, /already stopped \(stopped\)/);
});

test('a failing command fails the step, still brings files back and stops the Mac', async t => {
    const r = await runAction(t, {
        api: { available: { 'apple-silicon-vm': true } },
        inputs: { run: 'echo "partial log" > crash.txt\nexit 7', download: 'crash.txt' },
    });
    assert.equal(r.main.code, 1);
    assert.equal(r.outputs['exit-code'], '7');
    assert.match(r.main.out, /failed on the Mac with exit code 7/);
    assert.equal(readFileSync(path.join(r.ws, 'figment-mac-output', 'crash.txt'), 'utf8'), 'partial log\n');
    assert.equal(oneMac(r.api).state, 'stopped');
});

test('max-minutes stops a long command and stops the Mac', async t => {
    const r = await runAction(t, {
        api: { available: { 'apple-silicon-vm': true } },
        inputs: { run: 'echo started\nsleep 30', 'max-minutes': '0.05' },
    });
    assert.equal(r.main.code, 1);
    assert.equal(r.outputs['exit-code'], '124');
    assert.match(r.main.out, /ran past max-minutes/);
    assert.equal(oneMac(r.api).state, 'stopped');
});

test('refuses to order when the credit does not cover max-minutes', async t => {
    const r = await runAction(t, { api: { credit: 70, available: { 'apple-silicon-vm': true } }, inputs: { 'max-minutes': '90' } });
    assert.equal(r.main.code, 1);
    assert.match(r.main.out, /has \$0\.70 of credit\. This run can cost up to \$0\.80 \(2 h of apple-silicon-vm at \$0\.40\/h\)/);
    assert.match(r.main.out, /Nothing was ordered/);
    assert.equal(r.api.calls('POST', '/macs').length, 0);
    assert.match(r.post.out, /No Mac was ordered/);
});

test('min-credit-cents raises the floor', async t => {
    const r = await runAction(t, { api: { credit: 500, available: { 'apple-silicon-vm': true } }, inputs: { 'min-credit-cents': '1000' } });
    assert.equal(r.main.code, 1);
    assert.match(r.main.out, /needs at least \$10\.00/);
    assert.equal(r.api.calls('POST', '/macs').length, 0);
});

test('refuses without accept-terms, and when the plan has no free Mac', async t => {
    const noTerms = await runAction(t, { inputs: { 'accept-terms': 'yes' } });
    assert.equal(noTerms.main.code, 1);
    assert.match(noTerms.main.out, /Set accept-terms: true/);
    assert.equal(noTerms.api.calls().length, 0);

    const busy = await runAction(t, { api: { available: { 'apple-silicon-vm': false, 'intel-vm': true } } });
    assert.equal(busy.main.code, 1);
    assert.match(busy.main.out, /No Apple Silicon[^.]*is free now\. Nothing was ordered\. Try again later, or use plan: intel-vm/);
    assert.equal(busy.api.calls('POST', '/macs').length, 0);
});

test('refuses before the order when the runner has an OpenSSH older than 8.4', async t => {
    const r = await runAction(t, { api: { available: { 'apple-silicon-vm': true } }, env: { FAKE_SSH_VERSION: '8.2' } });
    assert.equal(r.main.code, 1);
    assert.match(r.main.out, /OpenSSH 8\.2\. The action needs 8\.4 or later\. Nothing was ordered/);
    assert.equal(r.api.calls().length, 0);
});

test('an Intel order sends the Intel compatibility acceptance', async t => {
    const r = await runAction(t, { api: { available: { 'intel-vm': true } }, inputs: { plan: 'intel-vm' } });
    assert.equal(r.main.code, 0, r.main.out);
    assert.equal(r.api.calls('POST', '/macs')[0].body.intel_compatibility_accepted, true);
    assert.match(r.main.out, /Plan notice: This is an Intel macOS VM/);
});

test('a cancel stops the Mac at once, and the post step finds it stopped', async t => {
    const r = await runAction(t, {
        api: { available: { 'apple-silicon-vm': true } },
        inputs: { run: 'touch "$HOME/started"\necho run started\nsleep 30' },
        onMainStart: (child, out) => {
            const timer = setInterval(() => { if (/run started/.test(out())) { clearInterval(timer); child.kill('SIGINT'); } }, 20);
        },
    });
    assert.equal(r.main.code, 1);
    assert.match(r.main.out, /Got SIGINT/);
    assert.ok(existsSync(path.join(r.home, 'started')));
    const mac = oneMac(r.api);
    assert.equal(mac.state, 'stopped');
    assert.equal(mac.stops, 1);
    assert.match(r.post.out, /already stopped/);
});

test('a prepared Mac (mac-id) is started, used, and stopped again with its files, with no auto-delete', async t => {
    const id = `rent_${'c'.repeat(48)}`;
    const ctx = setup(t, { macs: [{ id, plan: 'apple-silicon-vm-8gb', label: 'xcode mac', state: 'stopped', spent_cents: 500 }] });
    writeFileSync(path.join(ctx.home, 'xcode-installed'), 'yes\n');
    const mock = await startMockApi(ctx.apiOptions);
    t.after(() => mock.close());
    const inputs = { 'mac-id': id, run: 'cat "$HOME/xcode-installed"\nls' };
    const first = await runAction(t, { ctx, mock, inputs });
    assert.equal(first.main.code, 0, first.main.out);
    assert.equal(first.post.code, 0, first.post.out);
    const mac = mock.state.macs.get(id);
    assert.equal(mac.state, 'stopped');
    assert.deepEqual([mac.starts, mac.stops], [1, 1]);
    assert.equal(mac.autoDelete, undefined, 'the stop sends no auto_delete_minutes: kept until deleted in the dashboard');
    assert.equal(first.outputs['mac-id'], id);
    assert.equal(first.outputs['spent-cents'], '80', 'only this run, not the earlier spend of the Mac');
    assert.equal(mock.calls('POST', '/macs').length, 0, 'nothing is ordered');
    assert.match(first.main.out, /kept until you delete it in the dashboard/);
    assert.match(readFileSync(path.join(ctx.ws, 'figment-mac-output', 'figment-mac.log'), 'utf8'), /^yes$/m);

    // A second run on the same Mac: the files stay, and the action's old SSH key is replaced.
    const second = await runAction(t, { ctx, mock, inputs });
    assert.equal(second.main.code, 0, second.main.out);
    assert.deepEqual([mac.starts, mac.stops], [2, 2]);
    const keys = readFileSync(path.join(ctx.home, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n');
    assert.equal(keys.filter(k => k.endsWith(' figment-run-on-mac')).length, 1);
});

test('a prepared Mac that cannot start is refused before anything is billed', async t => {
    const id = `rent_${'d'.repeat(48)}`;
    const r = await runAction(t, { api: { macs: [{ id, plan: 'apple-silicon-vm', state: 'stopped', can_start: false }] }, inputs: { 'mac-id': id } });
    assert.equal(r.main.code, 1);
    assert.match(r.main.out, /cannot start again/);
    assert.equal(r.api.calls('POST', /\/start$/).length, 0);
    assert.match(r.post.out, /No Mac was ordered/);
});

test('the post step stops a prepared Mac that the main step left running, with no auto-delete', async t => {
    const ctx = setup(t);
    const id = `rent_${'e'.repeat(48)}`;
    const api = await startMockApi({ ...ctx.apiOptions, macs: [{ id, plan: 'apple-silicon-vm', state: 'ready' }] });
    t.after(() => api.close());
    const post = await step('post.js', { PATH: process.env.PATH, 'INPUT_API-KEY': API_KEY, 'INPUT_API-URL': api.url, STATE_mac_id: id, STATE_mode: 'prepared', STATE_auto_delete: '-1' });
    assert.equal(post.code, 0, post.out);
    assert.equal(api.state.macs.get(id).state, 'stopped');
    assert.equal(api.state.macs.get(id).autoDelete, undefined);
});

test('the post step finds a Mac by its label when the main step died before saving its id', async t => {
    const ctx = setup(t);
    const label = `gha-r-${KEY}-abcdef`;
    const id = `rent_${'a'.repeat(48)}`;
    const other = `rent_${'b'.repeat(48)}`;
    const api = await startMockApi({ ...ctx.apiOptions, macs: [
        { id, plan: 'apple-silicon-vm', label, state: 'provisioning' },
        { id: other, plan: 'apple-silicon-vm', label: 'someone else', state: 'ready' },
    ] });
    t.after(() => api.close());
    const post = await step('post.js', { PATH: process.env.PATH, 'INPUT_API-KEY': API_KEY, 'INPUT_API-URL': api.url, STATE_label: label });
    assert.equal(post.code, 0, post.out);
    assert.equal(api.state.macs.get(id).state, 'stopped');
    assert.equal(api.state.macs.get(id).autoDelete, 0);
    assert.equal(api.state.macs.get(other).state, 'ready');
});

test('the sweep stops only Macs of this action that are long past their deadline', async t => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    const future = Math.floor(Date.now() / 1000) + 3600;
    const macs = [
        { id: `rent_${'1'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-1-1-aaaaaa-u${past}`, state: 'ready' },
        { id: `rent_${'2'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-2-1-bbbbbb-u${future}`, state: 'ready' },
        { id: `rent_${'3'.repeat(48)}`, plan: 'apple-silicon-vm', label: 'my dev mac', state: 'ready' },
        { id: `rent_${'4'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-r-${KEY}-cccccc`, state: 'ready', last_started_at: hoursAgo(25) },
        { id: `rent_${'5'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-r-${KEY}-dddddd`, state: 'ready', last_started_at: hoursAgo(1) },
        { id: `rent_${'6'.repeat(48)}`, plan: 'apple-silicon-vm', label: 'gha-r-00000000-eeeeee', state: 'ready', last_started_at: hoursAgo(25) },
    ];
    // Credit too low for a new order: the run stops after the sweep.
    const r = await runAction(t, { api: { macs, credit: 10, available: { 'apple-silicon-vm': true } } });
    assert.equal(r.main.code, 1);
    assert.deepEqual([...r.api.state.macs.values()].map(m => m.state), ['stopped', 'ready', 'ready', 'stopped', 'ready', 'ready']);
    assert.deepEqual([...r.api.state.macs.values()].map(m => m.autoDelete), [0, undefined, undefined, 0, undefined, undefined]);
    assert.match(r.main.out, /of an earlier run is still running after its deadline/);
});

test('a later run of the same repository starts the kept Mac again instead of ordering', async t => {
    const ctx = setup(t, { available: { 'apple-silicon-vm': true } });
    const mock = await startMockApi(ctx.apiOptions);
    t.after(() => mock.close());
    const first = await runAction(t, { ctx, mock, inputs: { run: 'echo one > "$HOME/marker"' } });
    assert.equal(first.main.code, 0, first.main.out);
    const second = await runAction(t, { ctx, mock, inputs: { run: 'cat "$HOME/marker"' } });
    assert.equal(second.main.code, 0, second.main.out);
    assert.equal(mock.calls('POST', '/macs').length, 1, 'one order for both runs');
    const mac = oneMac(mock);
    assert.deepEqual([mac.starts, mac.stops, mac.state], [1, 2, 'stopped']);
    assert.equal(second.outputs['mac-id'], first.outputs['mac-id']);
    assert.match(second.main.out, /Starting the kept Mac/);
    assert.match(readFileSync(path.join(ctx.ws, 'figment-mac-output', 'figment-mac.log'), 'utf8'), /^one$/m);
});

test('a kept Mac of another plan, or one that another run started first, is not used', async t => {
    const intelKept = { id: `rent_${'7'.repeat(48)}`, plan: 'intel-vm', label: `gha-r-${poolKey('acme/app', 'intel-vm')}-aaaaaa`, state: 'stopped' };
    const raced = { id: `rent_${'8'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-r-${KEY}-bbbbbb`, state: 'stopped', raceStart: true };
    const r = await runAction(t, { api: { available: { 'apple-silicon-vm': true }, macs: [intelKept, raced] } });
    assert.equal(r.main.code, 0, r.main.out);
    assert.match(r.main.out, /Another run started Mac rent_8+ first\. Ordering a new Mac\./);
    assert.equal(r.api.calls('POST', '/macs').length, 1);
    assert.equal(r.api.state.macs.get(intelKept.id).starts || 0, 0);
    assert.equal(r.api.state.macs.get(raced.id).stops || 0, 0, 'the other run stops its own Mac');
});

test('a kept Mac that cannot start any more is replaced by a new order', async t => {
    const gone = { id: `rent_${'9'.repeat(48)}`, plan: 'apple-silicon-vm', label: `gha-r-${KEY}-cccccc`, state: 'stopped', startFails: true };
    const r = await runAction(t, { api: { available: { 'apple-silicon-vm': true }, macs: [gone] } });
    assert.equal(r.main.code, 0, r.main.out);
    assert.match(r.main.out, /cannot start again\. Ordering a new Mac/);
    assert.equal(r.api.calls('POST', '/macs').length, 1);
});

test('auto-delete-minutes: -1 keeps the Mac, a number is sent, a bad value orders nothing', async t => {
    const keep = await runAction(t, { api: { available: { 'apple-silicon-vm': true } }, inputs: { 'auto-delete-minutes': '-1' } });
    assert.equal(keep.main.code, 0, keep.main.out);
    assert.equal(oneMac(keep.api).autoDelete, undefined);
    assert.match(keep.main.out, /kept until you delete it in the dashboard/);

    const week = await runAction(t, { api: { available: { 'apple-silicon-vm': true } }, inputs: { 'auto-delete-minutes': '10080' } });
    assert.equal(week.main.code, 0, week.main.out);
    assert.equal(oneMac(week.api).autoDelete, 10080);
    assert.match(week.main.out, /deleted 10080 minutes after the stop/);

    const bad = await runAction(t, { inputs: { 'auto-delete-minutes': 'soon' } });
    assert.equal(bad.main.code, 1);
    assert.match(bad.main.out, /auto-delete-minutes must be a whole number/);
    assert.equal(bad.api.calls('POST', '/macs').length, 0);
});
