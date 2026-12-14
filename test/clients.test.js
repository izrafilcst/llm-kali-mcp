'use strict';

// Run with: node --test test/
// Every test works inside a temp dir; the real HOME and PATH are never used.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const clients = require('../lib/clients');

const SERVERS = {
  'kali-offense': {
    command: 'docker',
    args: ['run', '-i', '--rm', 'llm-kali-mcp'],
    env: { TARGET: '10.0.0.1', 'WITH SPACE': 'a "quoted" value' },
  },
  'kali-docs': { command: 'node', args: ['/opt/docs.js'] },
};

let root;
let home;
let cwd;

function opts(scope, extra = {}) {
  return { scope, home, cwd, env: { PATH: '' }, platform: 'linux', ...extra };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clients-test-'));
  home = path.join(root, 'home');
  cwd = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function nest(keys, value) {
  return keys.reduceRight((inner, key) => ({ [key]: inner }), value);
}

function dig(obj, keys) {
  return keys.reduce((node, key) => (node === undefined ? undefined : node[key]), obj);
}

// ---------------------------------------------------------------------------
// JSON clients: one table drives create / update / idempotency / remove / manual.
// ---------------------------------------------------------------------------

// keyPath: where the servers live. entry: what a client wants for SERVERS['kali-offense'].
const stdioEntry = (server) => ({ type: 'stdio', command: server.command, args: server.args, ...(server.env && { env: server.env }) });
const plainEntry = (server) => ({ command: server.command, args: server.args, ...(server.env && { env: server.env }) });
const opencodeEntry = (server) => ({
  type: 'local',
  command: [server.command, ...server.args],
  ...(server.env && { environment: server.env }),
});

const JSON_CASES = [
  { id: 'claude-code', scope: 'user', file: () => path.join(home, '.claude.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'claude-code', scope: 'project', file: () => path.join(cwd, '.mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'claude-desktop', scope: 'user', file: () => path.join(home, '.config/Claude/claude_desktop_config.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'cursor', scope: 'user', file: () => path.join(home, '.cursor/mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'cursor', scope: 'project', file: () => path.join(cwd, '.cursor/mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'vscode', scope: 'project', file: () => path.join(cwd, '.vscode/mcp.json'), keyPath: ['servers'], entry: stdioEntry },
  { id: 'vscode', scope: 'user', file: () => path.join(home, '.config/Code/User/mcp.json'), keyPath: ['servers'], entry: stdioEntry },
  { id: 'windsurf', scope: 'user', file: () => path.join(home, '.config/devin/mcp_config.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'windsurf', scope: 'legacy', file: () => path.join(home, '.codeium/windsurf/mcp_config.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'cline', scope: 'user', file: () => path.join(home, '.cline/data/settings/cline_mcp_settings.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'gemini-cli', scope: 'user', file: () => path.join(home, '.gemini/settings.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'gemini-cli', scope: 'project', file: () => path.join(cwd, '.gemini/settings.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'zed', scope: 'user', file: () => path.join(home, '.config/zed/settings.json'), keyPath: ['context_servers'], entry: plainEntry },
  { id: 'opencode', scope: 'user', file: () => path.join(home, '.config/opencode/opencode.json'), keyPath: ['mcp'], entry: opencodeEntry },
  { id: 'opencode', scope: 'project', file: () => path.join(cwd, 'opencode.json'), keyPath: ['mcp'], entry: opencodeEntry },
  { id: 'continue', scope: 'project', file: () => path.join(cwd, '.continue/mcpServers/mcp.json'), keyPath: ['mcpServers'], entry: plainEntry },
  { id: 'omp', scope: 'user', file: () => path.join(home, '.omp/agent/mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'omp', scope: 'project', file: () => path.join(cwd, '.omp/mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'copilot-cli', scope: 'user', file: () => path.join(home, '.copilot/mcp-config.json'), keyPath: ['mcpServers'], entry: stdioEntry },
  { id: 'copilot-cli', scope: 'project', file: () => path.join(cwd, '.mcp.json'), keyPath: ['mcpServers'], entry: stdioEntry },
];

for (const c of JSON_CASES) {
  describe(`${c.id} (${c.scope})`, () => {
    test('resolvePath points at the documented file', () => {
      assert.equal(clients.resolvePath(c.id, opts(c.scope)), c.file());
    });

    test('creates the file with every server in the client format', () => {
      const p = clients.plan(c.id, SERVERS, opts(c.scope));
      assert.equal(p.action, 'create');
      assert.equal(p.exists, false);
      assert.equal(p.before, null);
      assert.equal(p.path, c.file());

      const result = clients.apply(p);
      assert.equal(result.backup, null);
      const written = JSON.parse(fs.readFileSync(c.file(), 'utf8'));
      assert.deepEqual(dig(written, c.keyPath), {
        'kali-offense': c.entry(SERVERS['kali-offense']),
        'kali-docs': c.entry(SERVERS['kali-docs']),
      });
      assert.ok(fs.readFileSync(c.file(), 'utf8').endsWith('\n'));
    });

    test('snippet is valid JSON holding the same entries', () => {
      const p = clients.plan(c.id, SERVERS, opts(c.scope));
      assert.deepEqual(dig(JSON.parse(p.snippet), c.keyPath)['kali-docs'], c.entry(SERVERS['kali-docs']));
    });

    test('update keeps unrelated keys and servers, replaces only the same name, backs up', () => {
      const original = {
        theme: 'dark',
        nested: { keep: [1, 2, 3] },
        ...nest(c.keyPath, {
          'my-other-server': { command: 'echo', args: ['hi'] },
          'kali-offense': { command: 'old', args: [] },
        }),
      };
      const text = JSON.stringify(original, null, 4) + '\n';
      write(c.file(), text);

      const p = clients.plan(c.id, SERVERS, opts(c.scope));
      assert.equal(p.action, 'update');
      assert.equal(p.before, text);

      const result = clients.apply(p);
      assert.match(path.basename(result.backup), /\.bak-\d{14}/);
      assert.equal(fs.readFileSync(result.backup, 'utf8'), text, 'backup holds the original bytes');

      const raw = fs.readFileSync(c.file(), 'utf8');
      const written = JSON.parse(raw);
      assert.equal(written.theme, 'dark');
      assert.deepEqual(written.nested, { keep: [1, 2, 3] });
      const servers = dig(written, c.keyPath);
      assert.deepEqual(servers['my-other-server'], { command: 'echo', args: ['hi'] });
      assert.deepEqual(servers['kali-offense'], c.entry(SERVERS['kali-offense']));
      assert.deepEqual(servers['kali-docs'], c.entry(SERVERS['kali-docs']));
      assert.ok(raw.includes('\n    "'), 'keeps the 4-space indent of the original');
    });

    test('is idempotent', () => {
      clients.apply(clients.plan(c.id, SERVERS, opts(c.scope)));
      const again = clients.plan(c.id, SERVERS, opts(c.scope));
      assert.equal(again.action, 'unchanged');
      assert.equal(again.after, again.before);
      assert.deepEqual(clients.apply(again), { path: c.file(), backup: null });
    });

    test('remove deletes only the named servers', () => {
      write(c.file(), JSON.stringify({ keepMe: true, ...nest(c.keyPath, { 'my-other-server': { command: 'echo' } }) }));
      clients.apply(clients.plan(c.id, SERVERS, opts(c.scope)));

      const p = clients.planRemove(c.id, ['kali-offense', 'kali-docs'], opts(c.scope));
      assert.equal(p.action, 'update');
      clients.apply(p);

      const written = JSON.parse(fs.readFileSync(c.file(), 'utf8'));
      assert.equal(written.keepMe, true);
      assert.deepEqual(dig(written, c.keyPath), { 'my-other-server': { command: 'echo' } });
      assert.equal(clients.planRemove(c.id, ['kali-offense'], opts(c.scope)).action, 'unchanged');
    });

    test('remove on a missing file is a no-op', () => {
      const p = clients.planRemove(c.id, ['kali-offense'], opts(c.scope));
      assert.equal(p.action, 'unchanged');
      assert.equal(p.exists, false);
      assert.equal(fs.existsSync(c.file()), false);
      clients.apply(p);
      assert.equal(fs.existsSync(c.file()), false);
    });

    test('commented JSON falls back to manual and is never written', () => {
      const text = '{\n  // my comment\n  "theme": "dark"\n}\n';
      write(c.file(), text);
      const p = clients.plan(c.id, SERVERS, opts(c.scope));
      assert.equal(p.action, 'manual');
      assert.equal(p.after, null);
      assert.match(p.note, /comments|JSON/);
      assert.ok(p.snippet.includes('kali-offense'));
      assert.throws(() => clients.apply(p), /manual/i);
      assert.equal(fs.readFileSync(c.file(), 'utf8'), text);
      assert.deepEqual(fs.readdirSync(path.dirname(c.file())).filter((f) => f.includes('.bak-')), []);
    });

    test('broken JSON, a non-object root and a non-object servers key fall back to manual', () => {
      for (const text of ['{ "a": ', '[1, 2]', JSON.stringify(nest(c.keyPath.slice(0, 1), 'a string'))]) {
        write(c.file(), text);
        const p = clients.plan(c.id, SERVERS, opts(c.scope));
        assert.equal(p.action, 'manual', text);
        assert.equal(p.after, null);
        assert.equal(fs.readFileSync(c.file(), 'utf8'), text);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Client-specific details
// ---------------------------------------------------------------------------

describe('claude-code', () => {
  test('keeps unrelated state in ~/.claude.json and honors CLAUDE_CONFIG_DIR', () => {
    const state = { numStartups: 3, projects: { '/x': { mcpServers: { local: { command: 'a' } } } } };
    write(path.join(home, '.claude.json'), JSON.stringify(state, null, 2) + '\n');
    clients.apply(clients.plan('claude-code', SERVERS, opts('user')));
    const written = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    assert.deepEqual(written.projects, state.projects);
    assert.equal(written.numStartups, 3);

    const configDir = path.join(root, 'custom-claude');
    assert.equal(
      clients.resolvePath('claude-code', opts('user', { env: { CLAUDE_CONFIG_DIR: configDir } })),
      path.join(configDir, '.claude.json')
    );
  });
});

describe('vscode', () => {
  test('uses "servers", not "mcpServers", and keeps "inputs"', () => {
    write(path.join(cwd, '.vscode/mcp.json'), JSON.stringify({ inputs: [{ id: 'k', type: 'promptString' }], servers: {} }));
    const p = clients.plan('vscode', SERVERS, opts('project'));
    clients.apply(p);
    const written = JSON.parse(fs.readFileSync(path.join(cwd, '.vscode/mcp.json'), 'utf8'));
    assert.equal(written.mcpServers, undefined);
    assert.deepEqual(written.inputs, [{ id: 'k', type: 'promptString' }]);
    assert.equal(written.servers['kali-docs'].type, 'stdio');
    assert.match(p.note, /servers/);
  });

  test('user path follows the platform', () => {
    assert.equal(clients.resolvePath('vscode', opts('user', { platform: 'darwin' })), path.join(home, 'Library/Application Support/Code/User/mcp.json'));
    assert.equal(
      clients.resolvePath('vscode', opts('user', { platform: 'win32', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' } })),
      'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\mcp.json'
    );
    assert.equal(
      clients.resolvePath('vscode', opts('user', { env: { XDG_CONFIG_HOME: '/xdg' } })),
      '/xdg/Code/User/mcp.json'
    );
  });
});

describe('opencode', () => {
  test('command is one array and env is "environment"', () => {
    clients.apply(clients.plan('opencode', SERVERS, opts('project')));
    const written = JSON.parse(fs.readFileSync(path.join(cwd, 'opencode.json'), 'utf8'));
    assert.deepEqual(written.mcp['kali-offense'].command, ['docker', 'run', '-i', '--rm', 'llm-kali-mcp']);
    assert.equal(written.mcp['kali-offense'].environment.TARGET, '10.0.0.1');
    assert.equal(written.mcp['kali-offense'].args, undefined);
  });

  test('edits the 2.x mcp.servers layout in place', () => {
    const file = path.join(cwd, 'opencode.json');
    write(file, JSON.stringify({ mcp: { servers: { other: { type: 'local', command: ['x'] } } }, model: 'm' }));
    clients.apply(clients.plan('opencode', SERVERS, opts('project')));
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(written.mcp), ['servers']);
    assert.deepEqual(Object.keys(written.mcp.servers).sort(), ['kali-docs', 'kali-offense', 'other']);
    assert.equal(written.model, 'm');
  });

  test('uses an existing opencode.jsonc and falls back to manual when it has comments', () => {
    const file = path.join(cwd, 'opencode.jsonc');
    write(file, '{\n  // keep\n  "model": "m",\n}\n');
    assert.equal(clients.resolvePath('opencode', opts('project')), file);
    assert.equal(clients.plan('opencode', SERVERS, opts('project')).action, 'manual');
  });
});

describe('windsurf', () => {
  test('user scope follows XDG_CONFIG_HOME and Windows AppData', () => {
    assert.equal(clients.resolvePath('windsurf', opts('user', { env: { XDG_CONFIG_HOME: '/xdg' } })), '/xdg/devin/mcp_config.json');
    assert.equal(
      clients.resolvePath('windsurf', opts('user', { platform: 'win32', env: { APPDATA: 'C:\\R' } })),
      'C:\\R\\devin\\mcp_config.json'
    );
  });
});

describe('cline', () => {
  test('CLINE_MCP_SETTINGS_PATH overrides the default file', () => {
    const custom = path.join(root, 'cline-mcp.json');
    assert.equal(clients.resolvePath('cline', opts('user', { env: { CLINE_MCP_SETTINGS_PATH: custom } })), custom);
  });
});

describe('claude-desktop', () => {
  test('per-platform paths', () => {
    assert.equal(clients.resolvePath('claude-desktop', opts('user', { platform: 'darwin' })), path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json'));
    assert.equal(
      clients.resolvePath('claude-desktop', opts('user', { platform: 'win32', env: { APPDATA: 'C:\\R' } })),
      'C:\\R\\Claude\\claude_desktop_config.json'
    );
  });
});

describe('zed', () => {
  test('a settings.json with comments (the Zed default) needs a manual paste', () => {
    write(path.join(home, '.config/zed/settings.json'), '// Zed settings\n{\n  "theme": "One Dark",\n}\n');
    const p = clients.plan('zed', SERVERS, opts('user'));
    assert.equal(p.action, 'manual');
    assert.ok(JSON.parse(p.snippet).context_servers['kali-docs']);
  });
});

// ---------------------------------------------------------------------------
// Codex CLI (TOML)
// ---------------------------------------------------------------------------

describe('codex-cli', () => {
  const user = () => path.join(home, '.codex/config.toml');

  test('creates [mcp_servers.<name>] tables with an env subtable', () => {
    const p = clients.plan('codex-cli', SERVERS, opts('user'));
    assert.equal(p.action, 'create');
    clients.apply(p);
    const text = fs.readFileSync(user(), 'utf8');
    assert.equal(
      text,
      [
        '[mcp_servers.kali-offense]',
        'command = "docker"',
        'args = ["run", "-i", "--rm", "llm-kali-mcp"]',
        '',
        '[mcp_servers.kali-offense.env]',
        'TARGET = "10.0.0.1"',
        '"WITH SPACE" = "a \\"quoted\\" value"',
        '',
        '[mcp_servers.kali-docs]',
        'command = "node"',
        'args = ["/opt/docs.js"]',
        '',
      ].join('\n')
    );
    assert.equal(p.snippet, text.trimEnd());
  });

  test('update keeps every other line, comment, table and the server\'s own extra settings', () => {
    const original = [
      '# my codex config',
      'model = "gpt-5"',
      'notes = """',
      '[mcp_servers.fake]',
      '"""',
      '',
      '[mcp_servers.other]',
      'command = "a"',
      'args = [',
      '  "b",',
      '  "[mcp_servers.fake2]",',
      ']',
      '',
      '[mcp_servers.kali-offense]',
      '# why I use this',
      'startup_timeout_sec = 20',
      'command = "old"',
      'args = ["old"]',
      'env = { Z = "1" }',
      '',
      '[mcp_servers.kali-offense.tools.nmap_scan]',
      'approval_mode = "approve"',
      '',
      '[tui]',
      'theme = "dark"',
      '',
    ].join('\n');
    write(user(), original);

    const p = clients.plan('codex-cli', SERVERS, opts('user'));
    assert.equal(p.action, 'update');
    const result = clients.apply(p);
    assert.equal(fs.readFileSync(result.backup, 'utf8'), original);

    const text = fs.readFileSync(user(), 'utf8');
    for (const kept of [
      '# my codex config', 'model = "gpt-5"', '[mcp_servers.fake]', '[mcp_servers.other]', '"[mcp_servers.fake2]",',
      '# why I use this', 'startup_timeout_sec = 20', '[mcp_servers.kali-offense.tools.nmap_scan]',
      'approval_mode = "approve"', '[tui]', 'theme = "dark"',
    ]) {
      assert.ok(text.includes(kept), `missing: ${kept}`);
    }
    assert.ok(!text.includes('"old"'), 'old command and args are replaced');
    assert.ok(!text.includes('Z = "1"'), 'old inline env is replaced');
    assert.equal(text.match(/^\[mcp_servers\.kali-offense\]$/gm).length, 1);
    assert.equal(text.match(/^\[mcp_servers\.kali-offense\.env\]$/gm).length, 1);
    assert.ok(text.includes('[mcp_servers.kali-docs]'));
  });

  test('is idempotent, also after an in-place update', () => {
    write(user(), 'model = "x"\n\n[mcp_servers.kali-offense]\ncommand = "old"\n\n[tui]\na = 1\n');
    clients.apply(clients.plan('codex-cli', SERVERS, opts('user')));
    assert.equal(clients.plan('codex-cli', SERVERS, opts('user')).action, 'unchanged');
  });

  test('appends after a file that has no trailing newline or blank line', () => {
    write(user(), 'model = "x"');
    clients.apply(clients.plan('codex-cli', SERVERS, opts('user')));
    const text = fs.readFileSync(user(), 'utf8');
    assert.ok(text.startsWith('model = "x"\n\n[mcp_servers.kali-offense]\n'));
    assert.equal(clients.plan('codex-cli', SERVERS, opts('user')).action, 'unchanged');
  });

  test('remove drops the whole server (env and tool subtables) and nothing else', () => {
    write(
      user(),
      '[mcp_servers.other]\ncommand = "a"\n\n[mcp_servers.kali-docs]\ncommand = "x"\n\n[mcp_servers.kali-docs.tools.t]\na = 1\n\n[tui]\ntheme = "dark"\n'
    );
    const p = clients.planRemove('codex-cli', ['kali-docs', 'not-there'], opts('user'));
    assert.equal(p.action, 'update');
    assert.equal(p.after, '[mcp_servers.other]\ncommand = "a"\n\n[tui]\ntheme = "dark"\n');
    clients.apply(p);
    assert.equal(clients.planRemove('codex-cli', ['kali-docs'], opts('user')).action, 'unchanged');
  });

  test('removing the last table leaves no stray blank line at the end', () => {
    write(user(), 'model = "x"\n\n[mcp_servers.kali-docs]\ncommand = "x"\n');
    const p = clients.planRemove('codex-cli', ['kali-docs'], opts('user'));
    assert.equal(p.after, 'model = "x"\n');
  });

  test('server names that are not bare TOML keys are quoted', () => {
    const p = clients.plan('codex-cli', { 'my.server': { command: 'x' } }, opts('user'));
    assert.ok(p.after.startsWith('[mcp_servers."my.server"]\n'));
    clients.apply(p);
    assert.equal(clients.planRemove('codex-cli', ['my.server'], opts('user')).after, '');
  });

  test('project scope and CODEX_HOME', () => {
    assert.equal(clients.resolvePath('codex-cli', opts('project')), path.join(cwd, '.codex/config.toml'));
    const codexHome = path.join(root, 'codex-home');
    assert.equal(clients.resolvePath('codex-cli', opts('user', { env: { CODEX_HOME: codexHome } })), path.join(codexHome, 'config.toml'));
  });

  test('falls back to manual when it cannot edit safely', () => {
    const cases = {
      'inline table': 'mcp_servers = { kali-docs = { command = "x" } }\n',
      'dotted keys': 'mcp_servers.kali-docs.command = "x"\n',
      'unterminated string': 'notes = """\nnever closed\n',
      'inline server in [mcp_servers]': '[mcp_servers]\nkali-docs = { command = "x" }\n',
      'array of tables': '[[mcp_servers.kali-docs]]\ncommand = "x"\n',
      'bad header': '[mcp_servers.kali-docs\ncommand = "x"\n',
    };
    for (const [label, text] of Object.entries(cases)) {
      write(user(), text);
      const p = clients.plan('codex-cli', SERVERS, opts('user'));
      assert.equal(p.action, 'manual', label);
      assert.equal(p.after, null, label);
      assert.ok(p.snippet.includes('[mcp_servers.kali-docs]'), label);
      assert.equal(fs.readFileSync(user(), 'utf8'), text, label);
      assert.throws(() => clients.apply(p), /manual/i, label);
    }
  });
});

// ---------------------------------------------------------------------------
// generic, unsupported scopes, apply() guards, detect()
// ---------------------------------------------------------------------------

describe('generic', () => {
  test('prints the standard mcpServers JSON and has no path', () => {
    assert.equal(clients.resolvePath('generic', opts()), null);
    const p = clients.plan('generic', SERVERS, opts());
    assert.equal(p.path, null);
    assert.equal(p.action, 'manual');
    assert.equal(p.after, null);
    assert.deepEqual(JSON.parse(p.snippet), {
      mcpServers: {
        'kali-offense': { command: 'docker', args: SERVERS['kali-offense'].args, env: SERVERS['kali-offense'].env },
        'kali-docs': { command: 'node', args: ['/opt/docs.js'] },
      },
    });
    assert.throws(() => clients.apply(p), /manual/i);
  });
});

describe('scopes and API guards', () => {
  test('a scope the client does not have yields a manual plan without a path', () => {
    assert.equal(clients.resolvePath('zed', opts('project')), null);
    const p = clients.plan('zed', SERVERS, opts('project'));
    assert.equal(p.action, 'manual');
    assert.equal(p.path, null);
    assert.match(p.note, /scope "project"/);
  });

  test('scope defaults to the client default', () => {
    for (const client of clients.CLIENTS) {
      if (client.id === 'generic') continue;
      assert.ok(client.scopes.includes(client.defaultScope), client.id);
      assert.equal(clients.resolvePath(client.id, { home, cwd, env: {}, platform: 'linux' }), clients.resolvePath(client.id, opts(client.defaultScope)));
    }
  });

  test('CLIENTS ids are unique lowercase kebab-case and cover the supported set', () => {
    const ids = clients.CLIENTS.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, /^[a-z]+(-[a-z]+)*$/);
    for (const wanted of ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'windsurf', 'cline', 'gemini-cli', 'codex-cli', 'zed', 'opencode', 'continue', 'omp', 'generic']) {
      assert.ok(ids.includes(wanted), wanted);
    }
  });

  test('unknown clients and malformed servers throw', () => {
    assert.throws(() => clients.plan('nope', SERVERS, opts()), /Unknown client/);
    assert.throws(() => clients.resolvePath('__proto__', opts()), /Unknown client/);
    assert.throws(() => clients.plan('cursor', { x: { args: [] } }, opts('user')), /command/);
    const ownProto = JSON.parse('{"__proto__": {"command": "x"}}');
    assert.throws(() => clients.plan('cursor', ownProto, opts('user')), /invalid server name/);
    assert.throws(() => clients.planRemove('cursor', [], opts('user')), /names/);
  });

  test('apply refuses a plan whose file changed after planning', () => {
    const file = path.join(home, '.cursor/mcp.json');
    write(file, '{}\n');
    const p = clients.plan('cursor', SERVERS, opts('user'));
    fs.writeFileSync(file, '{"edited":true}\n');
    assert.throws(() => clients.apply(p), /changed since/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"edited":true}\n');
  });

  test('apply writes through a symlink and keeps it', () => {
    const real = path.join(root, 'dotfiles/mcp.json');
    write(real, '{"keep":1}\n');
    const link = path.join(home, '.cursor/mcp.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(real, link);
    clients.apply(clients.plan('cursor', SERVERS, opts('user')));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).keep, 1);
    assert.ok(JSON.parse(fs.readFileSync(real, 'utf8')).mcpServers['kali-docs']);
  });

  test('keeps CRLF line endings, a BOM and the lack of a trailing newline', () => {
    const file = path.join(home, '.cursor/mcp.json');
    write(file, '\uFEFF{\r\n  "keep": 1\r\n}');
    clients.apply(clients.plan('cursor', SERVERS, opts('user')));
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.startsWith('\uFEFF{\r\n'));
    assert.ok(!raw.replace(/\r\n/g, '').includes('\n'));
    assert.ok(raw.endsWith('}'));
    assert.equal(JSON.parse(raw.slice(1)).keep, 1);
  });

  test('an empty existing file is treated as an empty object', () => {
    const file = path.join(home, '.cursor/mcp.json');
    write(file, '');
    const p = clients.plan('cursor', SERVERS, opts('user'));
    assert.equal(p.action, 'update');
    clients.apply(p);
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['kali-docs']);
  });
});

describe('detect', () => {
  test('is false on an empty home and true once the config dir or a binary exists', () => {
    assert.equal(clients.detect('cursor', opts()), false);
    fs.mkdirSync(path.join(home, '.cursor'));
    assert.equal(clients.detect('cursor', opts()), true);

    assert.equal(clients.detect('gemini-cli', opts()), false);
    const bin = path.join(root, 'bin');
    write(path.join(bin, 'gemini'), '#!/bin/sh\n');
    assert.equal(clients.detect('gemini-cli', opts('user', { env: { PATH: bin } })), true);
  });

  test('never throws and never reports generic', () => {
    assert.equal(clients.detect('no-such-client', opts()), false);
    assert.equal(clients.detect('generic', opts()), false);
    for (const client of clients.CLIENTS) assert.equal(typeof clients.detect(client.id, opts()), 'boolean');
  });
});
