// The few GitHub Actions runner commands this action needs, without @actions/core.
// Reference: https://docs.github.com/actions/reference/workflow-commands-for-github-actions
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const escapeData = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

export function input(name, { required = false } = {}) {
    const value = (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || '').trim();
    if (required && !value) throw new Error(`Input "${name}" is required.`);
    return value;
}

export const lines = text => text.split('\n').map(l => l.trim()).filter(Boolean);

// Hide a secret in every later log line. Each line of a multi-line value separately.
export function mask(value) {
    for (const line of String(value || '').split(/\r?\n/)) if (line.trim()) process.stdout.write(`::add-mask::${escapeData(line)}\n`);
}

function writeFileCommand(envName, name, value) {
    const file = process.env[envName];
    if (!file) return;
    const delimiter = `ghadelimiter_${randomUUID()}`;
    appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}
export const setOutput = (name, value) => writeFileCommand('GITHUB_OUTPUT', name, String(value));
// The post step reads saved values as STATE_<name>.
export const saveState = (name, value) => writeFileCommand('GITHUB_STATE', name, String(value));
export const state = name => (process.env[`STATE_${name}`] || '').trim();

export const info = message => process.stdout.write(`${message}\n`);
export const warning = message => process.stdout.write(`::warning::${escapeData(message)}\n`);
export const error = message => process.stdout.write(`::error::${escapeData(message)}\n`);
export const group = title => process.stdout.write(`::group::${escapeData(title)}\n`);
export const endGroup = () => process.stdout.write('::endgroup::\n');
