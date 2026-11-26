// SSH to the rented Mac. One password sign-in installs a new key; every later connection
// uses only that key. The password reaches ssh through SSH_ASKPASS from an environment
// variable of that one ssh process. It is never on a command line or in a file.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// The copy of the workspace lives here on the Mac, under the home of the Mac user.
export const REMOTE_DIR = '$HOME/workspace';

export const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Run a program. Resolves with { code, timedOut }. input is a string, a Buffer or a stream.
export function run(cmd, args, { env, input, onStdout, onStderr, timeoutMs, children } = {}) {
    return new Promise(resolve => {
        const child = spawn(cmd, args, { env: env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
        children?.add(child);
        let timedOut = false;
        const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, Math.max(1, timeoutMs)) : null;
        const done = code => {
            if (timer) clearTimeout(timer);
            children?.delete(child);
            resolve({ code, timedOut });
        };
        child.stdout.on('data', chunk => (onStdout ? onStdout(chunk) : null));
        child.stderr.on('data', chunk => (onStderr ? onStderr(chunk) : process.stderr.write(chunk)));
        child.stdin.on('error', () => {});
        if (input && typeof input.pipe === 'function') input.pipe(child.stdin);
        else child.stdin.end(input || '');
        child.on('error', err => { process.stderr.write(`${cmd}: ${err.message}\n`); done(127); });
        child.on('close', code => done(code ?? 1));
    });
}

// The runner programs the action needs. Checked before the order, so a runner without them costs nothing.
export function missingTools() {
    if (process.platform === 'win32') return 'Windows runners are not supported. Use runs-on: ubuntu-latest.';
    for (const [cmd, args] of [['tar', ['--version']], ['ssh-keygen', ['-?']], ['ssh', ['-V']]]) {
        if (spawnSync(cmd, args).error) return `The runner has no ${cmd}.`;
    }
    const version = /OpenSSH_(\d+)\.(\d+)/.exec(spawnSync('ssh', ['-V'], { encoding: 'utf8' }).stderr || '');
    if (version && Number(version[1]) * 100 + Number(version[2]) < 804) return `The runner has OpenSSH ${version[1]}.${version[2]}. The action needs 8.4 or later.`;
    return null;
}

export class Mac {
    constructor({ host, port, user, dir, children }) {
        Object.assign(this, { host, port, user, dir, children });
        this.key = path.join(dir, 'key');
        this.dest = `${user}@${host}`;
        this.common = ['-p', String(port), '-o', `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`,
            '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=30',
            '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=4', '-o', 'LogLevel=ERROR'];
    }

    // Sign in one time with the password and add a new key to ~/.ssh/authorized_keys. A key of
    // an earlier run (same comment) is replaced, so a prepared Mac does not collect old keys.
    async installKey(password) {
        const keygen = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'figment-run-on-mac', '-f', this.key]);
        if (keygen.code !== 0) throw new Error('ssh-keygen could not make a key.');
        const askpass = path.join(this.dir, 'askpass.sh');
        writeFileSync(askpass, '#!/bin/sh\nprintf \'%s\\n\' "$FIGMENT_MAC_PASSWORD"\n');
        chmodSync(askpass, 0o700);
        const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || ':0', FIGMENT_MAC_PASSWORD: password };
        const args = [...this.common, '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
            '-o', 'NumberOfPasswordPrompts=1', this.dest,
            'umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; grep -v " figment-run-on-mac$" ~/.ssh/authorized_keys > ~/.ssh/authorized_keys.new; cat >> ~/.ssh/authorized_keys.new && mv ~/.ssh/authorized_keys.new ~/.ssh/authorized_keys'];
        const result = await run('ssh', args, { env, input: readFileSync(`${this.key}.pub`), children: this.children });
        return result.code === 0;
    }

    // A command on the Mac over the key. The remote login shell runs it.
    exec(command, options = {}) {
        return run('ssh', [...this.common, '-i', this.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', this.dest, command],
            { ...options, children: this.children });
    }

    // Copy a local folder to REMOTE_DIR (replaced) with tar over SSH.
    async upload(localDir, excludes = [], timeoutMs) {
        const tarArgs = ['-czf', '-', ...excludes.map(p => `--exclude=${p}`), '-C', localDir, '.'];
        const tar = spawn('tar', tarArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
        this.children.add(tar);
        const tarDone = new Promise(resolve => tar.on('close', code => { this.children.delete(tar); resolve(code); }));
        const ssh = await this.exec(`rm -rf "${REMOTE_DIR}" && mkdir -p "${REMOTE_DIR}" && tar -xzf - -C "${REMOTE_DIR}"`, { input: tar.stdout, timeoutMs });
        const tarCode = await tarDone;
        return tarCode === 0 && ssh.code === 0 && !ssh.timedOut;
    }

    // Copy paths (or globs, expanded by the Mac shell) from REMOTE_DIR into a local folder.
    // Returns 'ok', 'none' when no path exists, or 'failed'.
    async download(patterns, localDir, timeoutMs) {
        const script = [
            `cd "${REMOTE_DIR}" || exit 1`,
            'set --',
            `for p in ${patterns.join(' ')}; do`,
            '  if [ -e "$p" ]; then set -- "$@" "$p"; else echo "figment: not on the Mac: $p" >&2; fi',
            'done',
            '[ $# -gt 0 ] || exit 3',
            'COPYFILE_DISABLE=1 exec tar --no-xattrs -czf - "$@"',
        ].join('\n');
        const untar = spawn('tar', ['-xzf', '-', '-C', localDir], { stdio: ['pipe', 'inherit', 'inherit'] });
        this.children.add(untar);
        const untarDone = new Promise(resolve => untar.on('close', code => { this.children.delete(untar); resolve(code); }));
        untar.stdin.on('error', () => {});
        const ssh = await this.exec(`/bin/sh -c ${shellQuote(script)}`, { onStdout: chunk => untar.stdin.write(chunk), timeoutMs });
        untar.stdin.end();
        const untarCode = await untarDone;
        if (ssh.code === 3) return 'none';
        return ssh.code === 0 && untarCode === 0 ? 'ok' : 'failed';
    }
}
