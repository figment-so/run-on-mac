// A stand-in for ssh in the offline tests. It checks the address and the sign-in as the
// Mac would (password through SSH_ASKPASS, or a key in authorized_keys), then runs the
// remote command here, in a folder that plays the home of the Mac user.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const env = process.env;
const args = process.argv.slice(2);
if (args[0] === '-V') {
    process.stderr.write(`OpenSSH_${env.FAKE_SSH_VERSION || '9.6'}p1, OpenSSL 3.0.13 30 Jan 2024\n`);
    process.exit(0);
}
const WITH_VALUE = new Set(['-p', '-i', '-o', '-l', '-F', '-E', '-b', '-c', '-D', '-L', '-R', '-W', '-J']);
const opts = { o: {} };
let i = 0;
for (; i < args.length && args[i].startsWith('-'); i++) {
    if (!WITH_VALUE.has(args[i])) continue;
    const value = args[++i];
    if (args[i - 1] === '-o') {
        const [key, ...rest] = value.split('=');
        opts.o[key.toLowerCase()] = rest.join('=');
    } else opts[args[i - 1]] = value;
}
const dest = args[i];
const command = args.slice(i + 1).join(' ');
appendFileSync(env.FAKE_SSH_LOG, `${JSON.stringify({ args, password: opts.o.pubkeyauthentication === 'no' })}\n`);

const refuse = message => { process.stderr.write(`${message}\n`); process.exit(255); };
if (dest !== `${env.FAKE_MAC_USER}@${env.FAKE_MAC_HOST}` || opts['-p'] !== env.FAKE_MAC_PORT) refuse('ssh: connect to host: Connection refused');
if (opts.o.pubkeyauthentication === 'no') {
    if (env.SSH_ASKPASS_REQUIRE !== 'force' || !env.SSH_ASKPASS) refuse('Permission denied (no askpass).');
    const given = execFileSync(env.SSH_ASKPASS, ['Password:'], { encoding: 'utf8' }).replace(/\n$/, '');
    if (given !== env.FAKE_MAC_PASSWORD) refuse('Permission denied (password).');
} else {
    if (opts.o.batchmode !== 'yes') refuse('The test expects BatchMode=yes for a key sign-in.');
    const file = `${env.FAKE_MAC_HOME}/.ssh/authorized_keys`;
    const pub = readFileSync(`${opts['-i']}.pub`, 'utf8').trim();
    if (!existsSync(file) || !readFileSync(file, 'utf8').split('\n').includes(pub)) refuse('Permission denied (publickey).');
}

// Like sshd: a shell runs the command in the home folder, without the runner's variables.
const child = spawn('/bin/sh', ['-c', command], {
    cwd: env.FAKE_MAC_HOME, env: { PATH: env.PATH, HOME: env.FAKE_MAC_HOME }, stdio: 'inherit', detached: true,
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* gone */ } process.exit(255); });
child.on('close', code => process.exit(code ?? 255));
