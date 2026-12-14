'use strict';

// Guards what `npm publish` would upload: no user state, no generated files, and every file the
// CLI copies into the lab directory must be in the package.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

function packedFiles() {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout)[0].files.map((f) => f.path);
}

test('the package never contains user state or generated files', () => {
  const forbidden = [/(^|\/)scope\.conf$/, /(^|\/)\.docker-host$/, /(^|\/)\.llm-kali-mcp\.conf$/, /(^|\/)build\.log$/,
    /__pycache__/, /(^|\/)\.env/, /\.bak-\d+/, /node_modules/];
  const bad = packedFiles().filter((file) => forbidden.some((re) => re.test(file)));
  assert.deepStrictEqual(bad, []);
});

test('the package contains everything the CLI copies and runs', () => {
  const files = new Set(packedFiles());
  for (const needed of ['bin/cli.js', 'lib/clients.js', 'Dockerfile', 'compose.yaml', '.dockerignore',
    'gateway/Dockerfile', 'gateway/gateway.py', 'gateway/lockdown.nft', 'gateway/resolv.conf', 'mcp/kali_lab.py',
    'mcp/kali_status.py', 'mcp/scope.py', 'scripts/setup.sh', 'scripts/doctor.sh', 'scripts/scope.sh',
    'scripts/lib.sh', 'scripts/mcp-config.sh', 'scripts/mcp_probe.py', 'scripts/uninstall.sh',
    'scripts/build_progress.py', 'scripts/install-rootless-docker.sh', 'systemd/llm-kali-docker.service.in',
    'config/scope.example.conf', 'LICENSE', 'README.md']) {
    assert.ok(files.has(needed), `${needed} is missing from the package`);
  }
});

test('the Dockerfile build context lists every file it COPYs', () => {
  const ignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split('\n');
  const allowed = new Set(ignore.filter((l) => l.startsWith('!')).map((l) => l.slice(1)));
  for (const dockerfile of ['Dockerfile', 'gateway/Dockerfile']) {
    const text = fs.readFileSync(path.join(root, dockerfile), 'utf8');
    for (const line of text.split('\n').filter((l) => l.startsWith('COPY '))) {
      for (const source of line.replace(/^COPY\s+/, '').split(/\s+/).slice(0, -1)) {
        assert.ok(allowed.has(source), `${dockerfile}: COPY ${source} is not allowed by .dockerignore`);
      }
    }
  }
});
