#!/usr/bin/env node
'use strict';

// llm-kali-mcp: install the Kali MCP lab and register it in MCP clients.
// No dependencies. The heavy lifting stays in scripts/*.sh (bash) and lib/clients.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const clients = require('../lib/clients');
const pkg = require('../package.json');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
// What `init` copies into the lab directory. User state (config/scope.conf, the saved
// settings, .docker-host, build.log) is never in this list, so re-running init keeps it.
const ASSETS = [
  'Dockerfile', 'compose.yaml', '.dockerignore', 'LICENSE', 'README.md',
  'gateway', 'mcp', 'scripts', 'systemd', 'docs', 'examples', 'config/scope.example.conf',
];

function usage() {
  return `llm-kali-mcp ${pkg.version}

Usage: npx llm-kali-mcp <command> [options]

Lab
  setup [options]        copy the lab files, build the Kali image, start it, verify it
                         (options: --everything --profile NAME --isolated --enable-shell
                          --rootless --docker-host URL --skip-build --yes; see "setup --help")
  doctor                 end-to-end health check (containers, network scope, both MCP servers)
  scope <command>        show | edit | validate | check TARGET [PORTS] | reload | logs
  down [options]         stop and remove the lab (--purge-image, --purge-rootless, --yes)
  path                   print the lab directory

MCP clients
  clients                list supported clients and which ones look installed
  install [options]      add the MCP servers to a client's config
      --client ID        repeat for several; "all" = every client detected on this machine
      --scope user|project   default: the client's own default
      --dry-run          show what would change, write nothing
      --yes              do not ask before writing
  remove --client ID     remove the MCP servers from a client's config
  config                 print the generic {"mcpServers": ...} JSON for any other client

Global options
  --lab DIR              lab directory (default: $LLM_KALI_MCP_LAB or
                         \${XDG_DATA_HOME:-~/.local/share}/llm-kali-mcp/lab)
  -v, --version, -h, --help
`;
}

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`);
  process.exit(code);
}

function labDir(flags) {
  if (flags.lab) return path.resolve(flags.lab);
  if (process.env.LLM_KALI_MCP_LAB) return path.resolve(process.env.LLM_KALI_MCP_LAB);
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'llm-kali-mcp', 'lab');
}

function needBash() {
  if (process.platform === 'win32') {
    fail('the lab scripts need bash and Docker on Linux, macOS or WSL; run this from WSL');
  }
}

function copyTree(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name === '__pycache__' || name === 'node_modules') continue;
      copyTree(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    // npm does not promise to keep the executable bit; the scripts need it.
    const executable = /(\.sh|\.py)$/.test(src) && /(^|[\\/])(scripts|gateway)[\\/]/.test(src);
    fs.chmodSync(dest, executable ? 0o755 : 0o644);
  }
}

function init(lab) {
  fs.mkdirSync(lab, { recursive: true });
  for (const asset of ASSETS) copyTree(path.join(PACKAGE_ROOT, asset), path.join(lab, asset));
  fs.writeFileSync(path.join(lab, '.package-version'), `${pkg.version}\n`);
}

function labReady(lab) {
  return fs.existsSync(path.join(lab, 'scripts', 'setup.sh'));
}

function runScript(lab, script, args) {
  needBash();
  if (!labReady(lab)) fail(`no lab in ${lab}; run "llm-kali-mcp setup" first`);
  const result = spawnSync(path.join(lab, 'scripts', script), args, { stdio: 'inherit', cwd: lab });
  if (result.error) fail(result.error.message);
  return result.status === null ? 1 : result.status;
}

// Global flags (--lab) can appear anywhere; everything else is passed through or parsed per command.
function split(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--lab') {
      if (i + 1 >= argv.length) fail('--lab needs a directory');
      flags.lab = argv[(i += 1)];
    } else if (argv[i].startsWith('--lab=')) {
      flags.lab = argv[i].slice(6);
    } else {
      rest.push(argv[i]);
    }
  }
  return { flags, rest };
}

// --- MCP server definitions ----------------------------------------------------------------------
function readServers(lab) {
  needBash();
  if (!labReady(lab)) fail(`no lab in ${lab}; run "llm-kali-mcp setup" first`);
  const result = spawnSync(path.join(lab, 'scripts', 'mcp-config.sh'), [], { cwd: lab, encoding: 'utf8' });
  if (result.status !== 0) fail(`scripts/mcp-config.sh failed: ${(result.stderr || '').trim()}`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    fail(`scripts/mcp-config.sh printed something that is not JSON: ${error.message}`);
  }
  const servers = {};
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    servers[name] = { command: entry.command, args: entry.args };
  }
  return servers;
}

// --- client commands ------------------------------------------------------------------------------
function parseClientFlags(args) {
  const out = { ids: [], scope: undefined, dryRun: false, yes: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--client') out.ids.push(...String(args[(i += 1)] || '').split(',').filter(Boolean));
    else if (arg.startsWith('--client=')) out.ids.push(...arg.slice(9).split(',').filter(Boolean));
    else if (arg === '--scope') out.scope = args[(i += 1)];
    else if (arg.startsWith('--scope=')) out.scope = arg.slice(8);
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    else fail(`unknown option: ${arg}`);
  }
  return out;
}

function detected() {
  return clients.CLIENTS.filter((c) => c.id !== 'generic' && clients.detect(c.id, {}));
}

function listClients() {
  const found = new Set(detected().map((c) => c.id));
  process.stdout.write('id               scopes          detected  name\n');
  for (const c of clients.CLIENTS) {
    const scopes = (c.scopes.length ? c.scopes.join(',') : '-').padEnd(15);
    const mark = c.id === 'generic' ? '-' : found.has(c.id) ? 'yes' : 'no';
    process.stdout.write(`${c.id.padEnd(16)} ${scopes} ${mark.padEnd(9)} ${c.name}\n`);
  }
  process.stdout.write('\nDetection looks for the client\'s config directory or binary; "no" does not mean it cannot be used.\n');
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); }));
}

async function pickClients(flags) {
  let ids = flags.ids;
  if (ids.includes('all')) {
    ids = [...new Set([...ids.filter((id) => id !== 'all'), ...detected().map((c) => c.id)])];
    if (!ids.length) fail('no supported client detected on this machine; pass --client ID (see "llm-kali-mcp clients")');
  }
  if (ids.length) return ids;
  if (!process.stdin.isTTY) {
    fail('pass --client ID (or --client all); see "llm-kali-mcp clients"');
  }
  const choices = clients.CLIENTS;
  const found = new Set(detected().map((c) => c.id));
  process.stderr.write('Which clients should get the MCP servers?\n');
  choices.forEach((c, i) => process.stderr.write(` ${String(i + 1).padStart(2)}) ${c.id.padEnd(15)} ${found.has(c.id) ? '(detected) ' : ''}${c.name}\n`));
  const answer = await ask('Numbers separated by commas (empty to cancel): ');
  const picked = answer.split(',').map((s) => choices[Number(s.trim()) - 1]).filter(Boolean);
  if (!picked.length) fail('nothing selected', 0);
  return picked.map((c) => c.id);
}

function describePlan(client, plan) {
  const out = process.stdout;
  out.write(`\n[${client}] ${plan.path || '(no file)'}: ${plan.action}\n`);
  if (plan.note) out.write(`  ${plan.note}\n`);
  if (plan.action === 'manual' || client === 'generic') {
    out.write(`${plan.snippet.replace(/^/gm, '  | ')}\n`);
  }
}

async function installOrRemove(lab, args, remove) {
  const flags = parseClientFlags(args);
  const ids = await pickClients(flags);
  const servers = remove ? null : readServers(lab);
  const names = remove ? ['kali-lab', 'kali-status'] : Object.keys(servers);
  const known = new Set(clients.CLIENTS.map((c) => c.id));
  for (const id of ids) if (!known.has(id)) fail(`unknown client "${id}"; see "llm-kali-mcp clients"`);

  const plans = [];
  for (const id of ids) {
    const meta = clients.CLIENTS.find((c) => c.id === id);
    const opts = { scope: flags.scope || meta.defaultScope };
    if (flags.scope && meta.scopes.length && !meta.scopes.includes(flags.scope)) {
      fail(`${id} has no "${flags.scope}" scope (available: ${meta.scopes.join(', ')})`);
    }
    plans.push({ id, plan: remove ? clients.planRemove(id, names, opts) : clients.plan(id, servers, opts) });
  }
  for (const { id, plan } of plans) describePlan(id, plan);

  const writable = plans.filter(({ plan }) => plan.action === 'create' || plan.action === 'update');
  if (!writable.length) {
    process.stdout.write('\nNothing to write.\n');
    return;
  }
  if (flags.dryRun) {
    process.stdout.write('\n--dry-run: nothing written.\n');
    return;
  }
  if (!flags.yes) {
    if (!process.stdin.isTTY) fail('refusing to write without --yes when not on a terminal');
    const answer = await ask(`\nWrite ${writable.length} file(s)? An existing file is copied to <file>.bak-<time> first. [y/N] `);
    if (!/^y(es)?$/i.test(answer)) fail('cancelled', 0);
  }
  for (const { id, plan } of writable) {
    const result = clients.apply(plan);
    process.stdout.write(`[${id}] wrote ${result.path}${result.backup ? ` (backup: ${result.backup})` : ''}\n`);
  }
  if (!remove) process.stdout.write('\nRestart or reconnect the client so it picks up the servers.\n');
}

// --- main -------------------------------------------------------------------------------------------
async function main() {
  const { flags, rest } = split(process.argv.slice(2));
  const [command, ...args] = rest;
  const lab = labDir(flags);

  switch (command) {
    case undefined:
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(usage());
      return 0;
    case '-v':
    case '--version':
      process.stdout.write(`${pkg.version}\n`);
      return 0;
    case 'path':
      process.stdout.write(`${lab}\n`);
      return 0;
    case 'setup':
      needBash();
      init(lab);
      process.stderr.write(`lab directory: ${lab}\n`);
      return runScript(lab, 'setup.sh', args);
    case 'doctor':
      return runScript(lab, 'doctor.sh', args);
    case 'scope':
      return runScript(lab, 'scope.sh', args);
    case 'down':
      return runScript(lab, 'uninstall.sh', args);
    case 'clients':
      listClients();
      return 0;
    case 'config': {
      process.stdout.write(`${JSON.stringify({ mcpServers: readServers(lab) }, null, 2)}\n`);
      return 0;
    }
    case 'install':
      await installOrRemove(lab, args, false);
      return 0;
    case 'remove':
      await installOrRemove(lab, args, true);
      return 0;
    default:
      process.stderr.write(usage());
      fail(`unknown command: ${command}`);
  }
  return 0;
}

main().then((code) => process.exit(code), (error) => fail(error && error.stack ? error.stack : String(error)));
