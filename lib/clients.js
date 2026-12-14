'use strict';

// Client-config library: where each MCP-capable client keeps its stdio server
// list, and how to add/remove servers there without destroying user content.
//
// Every function takes home/cwd/env/platform explicitly; the real process
// values are only used when an option is omitted. Only plan()/planRemove()/
// detect() read the disk, and only apply() writes.
//
// Sources for every path and format: docs/clients.md.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

// ---------------------------------------------------------------------------
// Context helpers
// ---------------------------------------------------------------------------

function makeCtx(opts = {}) {
  const platform = opts.platform || process.platform;
  return {
    scope: opts.scope,
    home: opts.home || os.homedir(),
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    platform,
    p: platform === 'win32' ? path.win32 : path.posix,
  };
}

function absoluteEnv(ctx, name) {
  const value = ctx.env[name];
  return value && ctx.p.isAbsolute(value) ? value : null;
}

// $XDG_CONFIG_HOME or ~/.config
function xdgConfigHome(ctx) {
  return absoluteEnv(ctx, 'XDG_CONFIG_HOME') || ctx.p.join(ctx.home, '.config');
}

// Where GUI/editor apps keep per-user config: AppData\Roaming, Application Support or XDG.
function appConfigDir(ctx) {
  if (ctx.platform === 'win32') return ctx.env.APPDATA || ctx.p.join(ctx.home, 'AppData', 'Roaming');
  if (ctx.platform === 'darwin') return ctx.p.join(ctx.home, 'Library', 'Application Support');
  return xdgConfigHome(ctx);
}

// First existing file of the candidates, otherwise the first candidate.
function firstExisting(candidates) {
  return candidates.find((file) => fs.existsSync(file)) || candidates[0];
}

function onPath(bin, ctx) {
  const separator = ctx.platform === 'win32' ? ';' : ':';
  const dirs = (ctx.env.PATH || ctx.env.Path || '').split(separator).filter(Boolean);
  const exts = ctx.platform === 'win32' ? (ctx.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  return dirs.some((dir) => exts.some((ext) => fs.existsSync(ctx.p.join(dir, bin + ext))));
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// Thrown by a format when the existing file cannot be edited safely.
class Manual extends Error {}

// ---------------------------------------------------------------------------
// JSON format
// ---------------------------------------------------------------------------

// Entry builders: neutral server -> what this client wants in its file.
const entry = {
  // { command, args, env }
  plain(server) {
    const out = { command: server.command, args: server.args };
    if (hasKeys(server.env)) out.env = server.env;
    return out;
  },
  // { type: "stdio", command, args, env }
  stdio(server) {
    return { type: 'stdio', ...entry.plain(server) };
  },
  // OpenCode: command is the full argv array, env is called "environment".
  opencode(server) {
    const out = { type: 'local', command: [server.command, ...server.args] };
    if (hasKeys(server.env)) out.environment = server.env;
    return out;
  },
};

function hasKeys(obj) {
  return Boolean(obj) && Object.keys(obj).length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function detectIndent(text) {
  const match = /^([ \t]+)\S/m.exec(text);
  if (!match) return 2;
  return match[1][0] === '\t' ? '\t' : Math.min(match[1].length, 10);
}

function serializeJson(root, before, bom) {
  const eol = before !== null && before.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(root, null, before === null ? 2 : detectIndent(before));
  if (eol !== '\n') out = out.replace(/\n/g, eol);
  const endsWithNewline = before === null || /\n$/.test(before);
  return (bom ? '\uFEFF' : '') + out + (endsWithNewline ? eol : '');
}

// keyPath: ['mcpServers'] or a function(root) -> path, for clients whose
// shape depends on what is already in the file (OpenCode).
function jsonFormat({ keyPath, toEntry }) {
  const resolveKeyPath = (root) => (typeof keyPath === 'function' ? keyPath(root) : keyPath);

  return {
    snippet(servers) {
      const out = {};
      let node = out;
      const keys = resolveKeyPath({});
      for (const key of keys) {
        node[key] = {};
        node = node[key];
      }
      for (const [name, server] of Object.entries(servers)) node[name] = toEntry(server);
      return JSON.stringify(out, null, 2);
    },

    // change: { add: {name: server} } or { remove: [name] }
    edit(before, change) {
      const bom = before !== null && before.charCodeAt(0) === 0xfeff;
      const body = before === null ? '' : before.slice(bom ? 1 : 0);
      let root = {};
      if (body.trim() !== '') {
        try {
          root = JSON.parse(body);
        } catch (error) {
          throw new Manual(
            `the file is not plain JSON (${error.message}); it may contain comments or trailing commas`
          );
        }
        if (!isPlainObject(root)) throw new Manual('the file does not contain a JSON object at the top level');
      }

      // Walk to the servers object, creating it only when adding.
      let container = root;
      for (const key of resolveKeyPath(root)) {
        if (container[key] === undefined) {
          if (!change.add) return { changed: false };
          container[key] = {};
        } else if (!isPlainObject(container[key])) {
          throw new Manual(`"${key}" exists but is not a JSON object`);
        }
        container = container[key];
      }

      let changed = false;
      if (change.add) {
        for (const [name, server] of Object.entries(change.add)) {
          const wanted = toEntry(server);
          if (!isDeepStrictEqual(container[name], wanted)) {
            container[name] = wanted;
            changed = true;
          }
        }
      } else {
        for (const name of change.remove) {
          if (Object.prototype.hasOwnProperty.call(container, name)) {
            delete container[name];
            changed = true;
          }
        }
      }
      return { changed, after: changed ? serializeJson(root, before, bom) : before };
    },
  };
}

// ---------------------------------------------------------------------------
// TOML format (Codex CLI: [mcp_servers.<name>] and [mcp_servers.<name>.env])
// ---------------------------------------------------------------------------
//
// A line-based editor, not a TOML parser. It understands table headers,
// statements (including multi-line arrays and strings) and nothing else. It
// edits only the tables of the servers being changed and keeps every other
// line as it was. Anything it cannot place with certainty throws Manual.

const OWNED_KEYS = new Set([
  'command', 'args', 'env', 'url', 'bearer_token_env_var', 'http_headers', 'env_http_headers',
]);

function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function tomlString(value) {
  return JSON.stringify(value);
}

function skipBasicString(line, i) {
  while (i < line.length) {
    if (line[i] === '\\') i += 2;
    else if (line[i] === '"') return i + 1;
    else i += 1;
  }
  return line.length;
}

// Tracks multi-line strings and bracket depth across lines.
function scanLine(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.multi) {
      const end = line.indexOf(state.multi, i);
      if (end === -1) return;
      i = end + 3;
      state.multi = null;
      continue;
    }
    const c = line[i];
    if (c === '#') return;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multi = line.slice(i, i + 3);
      i += 3;
    } else if (c === '"') {
      i = skipBasicString(line, i + 1);
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      i = end === -1 ? line.length : end + 1;
    } else {
      if (c === '[' || c === '{') state.depth += 1;
      else if (c === ']' || c === '}') state.depth -= 1;
      i += 1;
    }
  }
}

function skipSpaces(line, i) {
  while (line[i] === ' ' || line[i] === '\t') i += 1;
  return i;
}

// Parses a dotted key (a."b".c) starting at index i. Returns { parts, next } or null.
function parseKeyParts(line, start) {
  const parts = [];
  let i = start;
  for (;;) {
    i = skipSpaces(line, i);
    if (line[i] === '"') {
      const end = skipBasicString(line, i + 1);
      if (line[end - 1] !== '"' || end - 1 <= i) return null;
      try {
        parts.push(JSON.parse(line.slice(i, end)));
      } catch {
        return null;
      }
      i = end;
    } else if (line[i] === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) return null;
      parts.push(line.slice(i + 1, end));
      i = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(line.slice(i));
      if (!bare) return null;
      parts.push(bare[0]);
      i += bare[0].length;
    }
    i = skipSpaces(line, i);
    if (line[i] !== '.') return { parts, next: i };
    i += 1;
  }
}

function parseHeader(line) {
  const open = /^\s*(\[\[?)/.exec(line);
  const array = open[1] === '[[';
  const keys = parseKeyParts(line, open[0].length);
  if (!keys || !line.startsWith(array ? ']]' : ']', keys.next)) return null;
  return { path: keys.parts, array };
}

// The first key of a "key = value" line, or null for blank/comment lines.
function statementKey(line) {
  const keys = parseKeyParts(line, 0);
  return keys && line[keys.next] === '=' ? keys.parts[0] : null;
}

// Groups body lines into statements so multi-line values move as one unit.
function splitStatements(lines) {
  const state = { multi: null, depth: 0 };
  const statements = [];
  let current = null;
  for (const line of lines) {
    if (!state.multi && state.depth === 0) {
      current = { key: statementKey(line), lines: [line] };
      statements.push(current);
    } else {
      current.lines.push(line);
    }
    scanLine(line, state);
  }
  return statements;
}

// sections[0] is the preamble (no header). `gap` counts the blank lines that
// follow a section, kept apart so sections can be inserted and removed cleanly.
function parseToml(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const sections = [{ header: null, path: [], array: false, lines: [], gap: 0 }];
  const state = { multi: null, depth: 0 };
  for (const line of lines) {
    if (!state.multi && state.depth === 0 && /^\s*\[/.test(line)) {
      const header = parseHeader(line);
      if (!header) throw new Manual(`cannot parse the TOML table header: ${line.trim()}`);
      sections.push({ header: line, path: header.path, array: header.array, lines: [], gap: 0 });
    } else {
      sections[sections.length - 1].lines.push(line);
    }
    scanLine(line, state);
  }
  if (state.multi || state.depth !== 0) throw new Manual('the TOML file has an unterminated string, array or inline table');

  for (const section of sections) {
    while (section.lines.length > 0 && section.lines[section.lines.length - 1].trim() === '') {
      section.lines.pop();
      section.gap += 1;
    }
  }
  return { eol, sections };
}

function emitToml(doc) {
  const out = [];
  for (const section of doc.sections) {
    if (section.header !== null) out.push(section.header);
    out.push(...section.lines);
    for (let i = 0; i < section.gap; i += 1) out.push('');
  }
  return out.length === 0 ? '' : out.join(doc.eol) + doc.eol;
}

const isServerTable = (name, suffix) => (section) =>
  section.path[0] === 'mcp_servers' &&
  section.path[1] === name &&
  section.path.length === 2 + suffix.length &&
  suffix.every((part, i) => section.path[2 + i] === part);

function assertEditable(doc, names) {
  const [preamble, ...tables] = doc.sections;
  if (splitStatements(preamble.lines).some((s) => s.key === 'mcp_servers')) {
    throw new Manual('mcp_servers is defined with dotted keys or an inline table at the top level of the file');
  }
  for (const table of tables) {
    if (table.array && table.path[0] === 'mcp_servers' && names.includes(table.path[1])) {
      throw new Manual(`mcp_servers.${table.path[1]} is defined as an array of tables`);
    }
    if (!table.array && table.path.length === 1 && table.path[0] === 'mcp_servers') {
      const clash = splitStatements(table.lines).find((s) => names.includes(s.key));
      if (clash) throw new Manual(`mcp_servers.${clash.key} is defined inline inside the [mcp_servers] table`);
    }
  }
}

function hasContent(section) {
  return section.header !== null || section.lines.length > 0;
}

function removeSection(doc, index) {
  const [removed] = doc.sections.splice(index, 1);
  if (index === doc.sections.length) doc.sections[index - 1].gap = removed.gap;
}

function tomlServerLines(name, server) {
  const header = `[mcp_servers.${tomlKey(name)}]`;
  const command = [`command = ${tomlString(server.command)}`];
  if (server.args.length > 0) command.push(`args = [${server.args.map(tomlString).join(', ')}]`);
  const env = Object.entries(server.env || {}).map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`);
  return { header, command, envHeader: `[mcp_servers.${tomlKey(name)}.env]`, env };
}

function upsertServer(doc, name, server) {
  const lines = tomlServerLines(name, server);
  let mainIndex = doc.sections.findIndex(isServerTable(name, []));

  if (mainIndex === -1) {
    const last = doc.sections[doc.sections.length - 1];
    if (hasContent(last)) last.gap = Math.max(last.gap, 1);
    doc.sections.push({ header: lines.header, path: ['mcp_servers', name], array: false, lines: lines.command, gap: 0 });
    mainIndex = doc.sections.length - 1;
  } else {
    const main = doc.sections[mainIndex];
    const kept = splitStatements(main.lines)
      .filter((statement) => !OWNED_KEYS.has(statement.key))
      .flatMap((statement) => statement.lines);
    main.lines = [...lines.command, ...kept];
  }

  const envIndex = doc.sections.findIndex(isServerTable(name, ['env']));
  if (envIndex !== -1 && lines.env.length === 0) {
    removeSection(doc, envIndex);
  } else if (envIndex !== -1) {
    doc.sections[envIndex].lines = lines.env;
  } else if (lines.env.length > 0) {
    const main = doc.sections[mainIndex];
    const isLast = mainIndex === doc.sections.length - 1;
    const envSection = { header: lines.envHeader, path: ['mcp_servers', name, 'env'], array: false, lines: lines.env, gap: isLast ? main.gap : 1 };
    main.gap = Math.max(main.gap, 1);
    doc.sections.splice(mainIndex + 1, 0, envSection);
  }
}

function removeServer(doc, name) {
  let removed = false;
  for (let i = doc.sections.length - 1; i > 0; i -= 1) {
    const { path: p } = doc.sections[i];
    if (p[0] === 'mcp_servers' && p[1] === name && p.length >= 2) {
      removeSection(doc, i);
      removed = true;
    }
  }
  return removed;
}

const tomlFormat = {
  snippet(servers) {
    return Object.entries(servers)
      .map(([name, server]) => {
        const lines = tomlServerLines(name, server);
        const env = lines.env.length > 0 ? ['', lines.envHeader, ...lines.env] : [];
        return [lines.header, ...lines.command, ...env].join('\n');
      })
      .join('\n\n');
  },

  edit(before, change) {
    const doc = parseToml(before === null ? '' : before);
    const names = change.add ? Object.keys(change.add) : change.remove;
    assertEditable(doc, names);

    let changed = false;
    if (change.add) {
      for (const [name, server] of Object.entries(change.add)) upsertServer(doc, name, server);
      changed = true;
    } else {
      for (const name of change.remove) changed = removeServer(doc, name) || changed;
    }
    if (!changed) return { changed: false };

    const after = emitToml(doc);
    // Same content, only whitespace at the end differs: leave the file alone.
    if (before !== null && after.trimEnd() === before.trimEnd()) return { changed: false, after: before };
    return { changed: true, after };
  },
};

// ---------------------------------------------------------------------------
// Client table
// ---------------------------------------------------------------------------
//
// paths:  scope -> (ctx) -> absolute file path. The keys are the supported scopes.
// format: how the file is read and written (jsonFormat/tomlFormat), or null (generic).
// detect: (ctx) -> { paths: [existing means "installed"], bins: [on PATH means "installed"] }
// note:   shown to the user with the plan (restart hints, format quirks).

const mcpServersJson = (toEntry) => jsonFormat({ keyPath: ['mcpServers'], toEntry });

// Zed: %APPDATA%\Zed on Windows, $XDG_CONFIG_HOME/zed or ~/.config/zed elsewhere (macOS too).
function zedConfigDir(ctx) {
  return ctx.platform === 'win32' ? ctx.p.join(appConfigDir(ctx), 'Zed') : ctx.p.join(xdgConfigHome(ctx), 'zed');
}

const DEFS = {
  'claude-code': {
    name: 'Claude Code',
    defaultScope: 'user',
    note: 'Project-scoped servers in .mcp.json ask for approval the first time Claude Code starts in the project.',
    paths: {
      user: (c) => {
        const configDir = absoluteEnv(c, 'CLAUDE_CONFIG_DIR');
        return configDir ? c.p.join(configDir, '.claude.json') : c.p.join(c.home, '.claude.json');
      },
      project: (c) => c.p.join(c.cwd, '.mcp.json'),
    },
    format: mcpServersJson(entry.stdio),
    detect: (c) => ({ paths: [c.p.join(c.home, '.claude'), c.p.join(c.home, '.claude.json')], bins: ['claude'] }),
  },

  'claude-desktop': {
    name: 'Claude Desktop',
    defaultScope: 'user',
    note: 'Restart Claude Desktop after the change. Use absolute paths for commands it cannot find on its own PATH.',
    paths: {
      user: (c) => c.p.join(appConfigDir(c), 'Claude', 'claude_desktop_config.json'),
    },
    format: mcpServersJson(entry.plain),
    detect: (c) => ({ paths: [c.p.join(appConfigDir(c), 'Claude')], bins: [] }),
  },

  cursor: {
    name: 'Cursor',
    defaultScope: 'user',
    note: 'Check that the server is enabled in the MCP section of Cursor\'s settings.',
    paths: {
      user: (c) => c.p.join(c.home, '.cursor', 'mcp.json'),
      project: (c) => c.p.join(c.cwd, '.cursor', 'mcp.json'),
    },
    format: mcpServersJson(entry.stdio),
    detect: (c) => ({ paths: [c.p.join(c.home, '.cursor')], bins: ['cursor'] }),
  },

  vscode: {
    name: 'VS Code (editor-managed mcp.json)',
    defaultScope: 'project',
    note:
      'VS Code uses the top-level key "servers", not "mcpServers". Its docs now steer new GitHub Copilot setups to ' +
      'workspace .mcp.json or ~/.copilot/mcp-config.json (client "copilot-cli"); .vscode/mcp.json is still read by the editor.',
    paths: {
      project: (c) => c.p.join(c.cwd, '.vscode', 'mcp.json'),
      user: (c) => c.p.join(appConfigDir(c), 'Code', 'User', 'mcp.json'),
    },
    format: jsonFormat({ keyPath: ['servers'], toEntry: entry.stdio }),
    detect: (c) => ({ paths: [c.p.join(appConfigDir(c), 'Code')], bins: ['code'] }),
  },

  windsurf: {
    name: 'Windsurf',
    defaultScope: 'user',
    note:
      'Scope "user" is the file Cascade\'s "Open MCP config file" action edits according to the current Windsurf docs ' +
      '(Devin config directory). Scope "legacy" is the older ~/.codeium/windsurf/mcp_config.json. Press refresh in the Cascade MCP panel afterwards.',
    paths: {
      user: (c) => c.p.join(c.platform === 'win32' ? appConfigDir(c) : xdgConfigHome(c), 'devin', 'mcp_config.json'),
      legacy: (c) => c.p.join(c.home, '.codeium', 'windsurf', 'mcp_config.json'),
    },
    format: mcpServersJson(entry.plain),
    detect: (c) => ({
      paths: [c.p.join(c.home, '.codeium', 'windsurf'), c.p.join(c.platform === 'win32' ? appConfigDir(c) : xdgConfigHome(c), 'devin')],
      bins: ['windsurf'],
    }),
  },

  cline: {
    name: 'Cline',
    defaultScope: 'user',
    note: 'Cline 4.x shares one settings file between the VS Code extension and the CLI. Older extension versions read a copy under VS Code globalStorage instead.',
    paths: {
      user: (c) =>
        absoluteEnv(c, 'CLINE_MCP_SETTINGS_PATH') || c.p.join(c.home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
    },
    format: mcpServersJson(entry.plain),
    detect: (c) => ({ paths: [c.p.join(c.home, '.cline')], bins: ['cline'] }),
  },

  'gemini-cli': {
    name: 'Gemini CLI',
    defaultScope: 'user',
    paths: {
      user: (c) => c.p.join(c.home, '.gemini', 'settings.json'),
      project: (c) => c.p.join(c.cwd, '.gemini', 'settings.json'),
    },
    format: mcpServersJson(entry.plain),
    detect: (c) => ({ paths: [c.p.join(c.home, '.gemini')], bins: ['gemini'] }),
  },

  'codex-cli': {
    name: 'Codex CLI',
    defaultScope: 'user',
    note: 'Codex reads project .codex/config.toml only for trusted projects.',
    paths: {
      user: (c) => c.p.join(absoluteEnv(c, 'CODEX_HOME') || c.p.join(c.home, '.codex'), 'config.toml'),
      project: (c) => c.p.join(c.cwd, '.codex', 'config.toml'),
    },
    format: tomlFormat,
    detect: (c) => ({ paths: [absoluteEnv(c, 'CODEX_HOME') || c.p.join(c.home, '.codex')], bins: ['codex'] }),
  },

  zed: {
    name: 'Zed',
    defaultScope: 'user',
    note: 'Zed\'s settings.json is JSON with comments; if yours has any, the installer prints the snippet for you to paste into the "context_servers" object instead.',
    paths: {
      user: (c) => c.p.join(zedConfigDir(c), 'settings.json'),
    },
    format: jsonFormat({ keyPath: ['context_servers'], toEntry: entry.plain }),
    detect: (c) => ({ paths: [zedConfigDir(c)], bins: ['zed'] }),
  },

  opencode: {
    name: 'OpenCode',
    defaultScope: 'user',
    note:
      'New files use the flat "mcp": { "<name>": ... } layout, which OpenCode 1.x and 2.x both read. A file that already ' +
      'uses the 2.x "mcp": { "servers": ... } layout is edited in that layout. opencode.jsonc with comments is not edited automatically.',
    paths: {
      user: (c) => {
        const dir = c.p.join(xdgConfigHome(c), 'opencode');
        return firstExisting([c.p.join(dir, 'opencode.json'), c.p.join(dir, 'opencode.jsonc')]);
      },
      project: (c) => firstExisting([c.p.join(c.cwd, 'opencode.json'), c.p.join(c.cwd, 'opencode.jsonc')]),
    },
    format: jsonFormat({
      keyPath: (root) => (root && isPlainObject(root.mcp) && isPlainObject(root.mcp.servers) ? ['mcp', 'servers'] : ['mcp']),
      toEntry: entry.opencode,
    }),
    detect: (c) => ({ paths: [c.p.join(xdgConfigHome(c), 'opencode')], bins: ['opencode'] }),
  },

  continue: {
    name: 'Continue',
    defaultScope: 'project',
    note: 'Continue loads every file in .continue/mcpServers/ in the workspace; MCP tools only work in agent mode.',
    paths: {
      project: (c) => c.p.join(c.cwd, '.continue', 'mcpServers', 'mcp.json'),
    },
    format: mcpServersJson(entry.plain),
    detect: (c) => ({ paths: [c.p.join(c.home, '.continue')], bins: [] }),
  },

  omp: {
    name: 'oh-my-pi (omp)',
    defaultScope: 'user',
    note: 'Start a new omp session to pick up the change.',
    paths: {
      user: (c) => c.p.join(c.home, '.omp', 'agent', 'mcp.json'),
      project: (c) => c.p.join(c.cwd, '.omp', 'mcp.json'),
    },
    format: mcpServersJson(entry.stdio),
    detect: (c) => ({ paths: [c.p.join(c.home, '.omp')], bins: ['omp'] }),
  },

  'copilot-cli': {
    name: 'GitHub Copilot CLI / VS Code Copilot harness (native)',
    defaultScope: 'user',
    note: 'Native Copilot user file; VS Code reads it for Copilot sessions on the same host. Workspace-root .mcp.json is the project-level equivalent.',
    paths: {
      user: (c) => c.p.join(absoluteEnv(c, 'COPILOT_HOME') || c.p.join(c.home, '.copilot'), 'mcp-config.json'),
      project: (c) => c.p.join(c.cwd, '.mcp.json'),
    },
    format: mcpServersJson(entry.stdio),
    detect: (c) => ({ paths: [absoluteEnv(c, 'COPILOT_HOME') || c.p.join(c.home, '.copilot')], bins: ['copilot'] }),
  },

  generic: {
    name: 'Generic (standard mcpServers JSON)',
    defaultScope: null,
    note: 'Paste this into the MCP configuration of any client that uses the standard mcpServers format.',
    paths: {},
    format: mcpServersJson(entry.plain),
    detect: () => ({ paths: [], bins: [] }),
  },
};

const CLIENTS = Object.entries(DEFS).map(([id, def]) => {
  const client = { id, name: def.name, scopes: Object.keys(def.paths), defaultScope: def.defaultScope };
  if (def.note) client.note = def.note;
  return client;
});

function getDef(clientId) {
  const def = Object.prototype.hasOwnProperty.call(DEFS, clientId) ? DEFS[clientId] : null;
  if (!def) throw new Error(`Unknown client "${clientId}". Known clients: ${Object.keys(DEFS).join(', ')}`);
  return def;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function resolvePath(clientId, opts) {
  const def = getDef(clientId);
  const ctx = makeCtx(opts);
  const scope = ctx.scope || def.defaultScope;
  const resolver = Object.prototype.hasOwnProperty.call(def.paths, scope) ? def.paths[scope] : null;
  return resolver ? resolver(ctx) : null;
}

function detect(clientId, opts) {
  try {
    const def = getDef(clientId);
    const ctx = makeCtx(opts);
    const { paths, bins } = def.detect(ctx);
    return paths.some((p) => fs.existsSync(p)) || bins.some((bin) => onPath(bin, ctx));
  } catch {
    return false;
  }
}

function normalizeServers(servers) {
  if (!isPlainObject(servers) || Object.keys(servers).length === 0) {
    throw new TypeError('servers must be an object with at least one server');
  }
  const out = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new TypeError(`invalid server name "${name}"`);
    if (!server || typeof server.command !== 'string' || server.command === '') {
      throw new TypeError(`server "${name}" needs a command`);
    }
    const args = server.args === undefined ? [] : server.args;
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
      throw new TypeError(`server "${name}": args must be an array of strings`);
    }
    out[name] = { command: server.command, args, env: server.env };
  }
  return out;
}

function validateNames(names) {
  if (!Array.isArray(names) || names.length === 0) throw new TypeError('names must be a non-empty array');
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new TypeError(`invalid server name "${name}"`);
  }
  return names;
}

function manualPlan(filePath, exists, before, snippet, note) {
  return { path: filePath, exists, before, after: null, action: 'manual', snippet, note };
}

function buildPlan(clientId, change, snippet, opts) {
  const def = getDef(clientId);
  const ctx = makeCtx(opts);
  const scope = ctx.scope || def.defaultScope;
  const filePath = resolvePath(clientId, opts);

  if (!def.format || !filePath) {
    const why =
      clientId === 'generic'
        ? def.note
        : `${def.name} has no config file for scope "${scope}" on ${ctx.platform}` +
          ` (supported scopes: ${Object.keys(def.paths).join(', ') || 'none'}).`;
    return manualPlan(null, false, null, snippet, why);
  }

  let before = null;
  try {
    if (fs.existsSync(filePath)) before = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return manualPlan(filePath, true, null, snippet, `Could not read ${filePath}: ${error.message}`);
  }
  const exists = before !== null;

  let result;
  try {
    result = def.format.edit(before, change);
  } catch (error) {
    if (!(error instanceof Manual)) throw error;
    return manualPlan(filePath, exists, before, snippet, `${filePath} was not modified: ${error.message}.`);
  }

  let action = 'unchanged';
  if (result.changed) action = exists ? 'update' : 'create';
  return {
    path: filePath,
    exists,
    before,
    after: result.changed ? result.after : before,
    action,
    snippet,
    note: def.note || '',
  };
}

function plan(clientId, servers, opts) {
  const def = getDef(clientId);
  const normalized = normalizeServers(servers);
  const snippet = def.format.snippet(normalized);
  return buildPlan(clientId, { add: normalized }, snippet, opts);
}

function planRemove(clientId, names, opts) {
  getDef(clientId);
  return buildPlan(clientId, { remove: validateNames(names) }, '', opts);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function backupPath(file) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  let candidate = `${file}.bak-${stamp}`;
  for (let n = 1; fs.existsSync(candidate); n += 1) candidate = `${file}.bak-${stamp}-${n}`;
  return candidate;
}

function apply(planObj) {
  if (planObj.action === 'manual') {
    throw new Error(`Refusing to write: this plan needs manual action. ${planObj.note}`);
  }
  if (planObj.action === 'unchanged') return { path: planObj.path, backup: null };

  // Write through symlinks (dotfile managers) instead of replacing them.
  const target = planObj.exists ? fs.realpathSync(planObj.path) : planObj.path;
  if (planObj.exists) {
    if (fs.readFileSync(target, 'utf8') !== planObj.before) {
      throw new Error(`${planObj.path} changed since the plan was made; run the install again.`);
    }
  } else if (fs.existsSync(planObj.path)) {
    throw new Error(`${planObj.path} appeared since the plan was made; run the install again.`);
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  let backup = null;
  let mode;
  if (planObj.exists) {
    backup = backupPath(planObj.path);
    fs.copyFileSync(target, backup);
    mode = fs.statSync(target).mode & 0o777;
  }

  const temp = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(temp, planObj.after, { mode });
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return { path: planObj.path, backup };
}

module.exports = { CLIENTS, resolvePath, detect, plan, planRemove, apply };
