#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');

// ─── Config ───────────────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(os.homedir(), '.standup.json');

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

// ─── Date helpers ─────────────────────────────────────────────────────────────
function lastWorkingDay() {
  const d = new Date();
  // Roll back until we hit Mon-Fri
  d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return d;
}

function formatDateForGit(d) {
  // git --after="YYYY-MM-DD" is inclusive of that day
  return d.toISOString().slice(0, 10);
}

function friendlyDate(d) {
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

// ─── Git helpers ──────────────────────────────────────────────────────────────
function isGitRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return r.status === 0 ? r.stdout.trim() : '';
}

function getCommits(repoDir, author, since, until) {
  const gitArgs = ['log', '--oneline', '--no-merges', `--author=${author}`, '--format=%H|||%s|||%ai'];
  if (since) gitArgs.push(`--after=${since} 00:00:00`);
  if (until) gitArgs.push(`--before=${until} 23:59:59`);
  const raw = git(repoDir, ...gitArgs);
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map(line => {
    const [, subject, date] = line.split('|||');
    return { subject: subject || '', time: date ? date.slice(11, 16) : '' };
  });
}

function getWIP(repoDir) {
  const branch = git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD');
  const status = git(repoDir, 'status', '--short');
  const staged   = (status.match(/^[MADRC]/gm) || []).length;
  const unstaged = (status.match(/^\s[MDRC]/gm) || []).length;
  const untracked = (status.match(/^\?\?/gm) || []).length;
  const total = staged + unstaged + untracked;
  return { branch, total, staged, unstaged, untracked };
}

function getGitUser(repoDir) {
  return git(repoDir, 'config', 'user.name') || git(repoDir, 'config', '--global', 'user.name');
}

// ─── Repo discovery ───────────────────────────────────────────────────────────
function findRepos(scanDirs) {
  const repos = [];
  for (const scanDir of scanDirs) {
    const abs = path.resolve(scanDir);
    if (!fs.existsSync(abs)) continue;
    if (isGitRepo(abs)) { repos.push(abs); continue; }
    // One level deep scan
    try {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const sub = path.join(abs, entry.name);
        if (isGitRepo(sub)) repos.push(sub);
      }
    } catch {}
  }
  return [...new Set(repos)];
}

// ─── Clipboard ───────────────────────────────────────────────────────────────
function copyToClipboard(text) {
  const platform = process.platform;
  let cmd, args;
  if (platform === 'win32')        { cmd = 'clip';                args = []; }
  else if (platform === 'darwin')  { cmd = 'pbcopy';              args = []; }
  else                              { cmd = 'xclip';               args = ['-selection', 'clipboard']; }

  const result = spawnSync(cmd, args, { input: text, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'] });
  return result.status === 0;
}

// ─── ANSI ─────────────────────────────────────────────────────────────────────
const isTTY = process.stdout.isTTY;
const c = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold  = t => c('1',  t);
const dim   = t => c('2',  t);
const cyan  = t => c('36', t);
const green = t => c('32', t);
const yellow = t => c('33', t);

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args        = process.argv.slice(2);
const VALUE_FLAGS  = new Set(['--author', '--since']);
const flags       = new Set(args.filter(a => a.startsWith('-')));
const positional  = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else positional.push(args[i]);
}

if (flags.has('--help') || flags.has('-h')) {
  console.log(`
${bold('standup')} — Daily standup report from your local git repos

${bold('USAGE')}
  standup [options]
  standup add <directory>    Add a directory to scan
  standup config             Show current config

${bold('OPTIONS')}
  --since <date>    Show commits since date (default: last working day)
  --today           Show today's commits instead
  --author <name>   Override author name
  --markdown        Output in markdown format (for Slack / Notion / Teams)
  --copy            Copy output to clipboard
  --version         Show version
  --help            Show this help

${bold('EXAMPLES')}
  standup                        Yesterday's work across all registered repos
  standup --today                Today so far
  standup --since 2026-05-20     Since a specific date
  standup --markdown --copy      Markdown, copied to clipboard for Slack

${bold('SETUP')}
  standup add D:/projects        Register a directory containing git repos
  standup add D:/work/my-repo    Register a single repo

  Config is saved to: ${CONFIG_PATH}
`);
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));

if (flags.has('--version') || flags.has('-v')) {
  console.log(`standup v${pkg.version}`);
  process.exit(0);
}

const cfg = loadConfig();

// Sub-commands
if (positional[0] === 'add') {
  const target = positional[1];
  if (!target) { console.error('Usage: standup add <directory>'); process.exit(1); }
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) { console.error(`Directory not found: ${abs}`); process.exit(1); }
  cfg.scan = cfg.scan || [];
  if (!cfg.scan.includes(abs)) cfg.scan.push(abs);
  saveConfig(cfg);
  console.log(green(`✓ Added: ${abs}`));
  console.log(dim(`  Config: ${CONFIG_PATH}`));
  process.exit(0);
}

if (positional[0] === 'config') {
  console.log(JSON.stringify(cfg, null, 2));
  process.exit(0);
}

// Determine date range
let sinceDate, untilDate, label;

if (flags.has('--today')) {
  const today = new Date();
  sinceDate = formatDateForGit(today);
  untilDate = formatDateForGit(today);
  label = `Today — ${friendlyDate(today)}`;
} else if (flags.has('--since')) {
  const idx = args.indexOf('--since');
  sinceDate = args[idx + 1];
  label = `Since ${sinceDate}`;
} else {
  const lwd = lastWorkingDay();
  sinceDate = formatDateForGit(lwd);
  untilDate = formatDateForGit(lwd);
  label = friendlyDate(lwd);
}

// Determine author
let author = flags.has('--author')
  ? args[args.indexOf('--author') + 1]
  : (cfg.author || '');

// Determine scan dirs
const scanDirs = cfg.scan && cfg.scan.length
  ? cfg.scan
  : [process.cwd()];

// Find repos
const repos = findRepos(scanDirs);

if (!repos.length) {
  console.log(yellow('\nNo git repositories found.'));
  console.log(dim(`Run \`standup add <directory>\` to register a directory.\n`));
  process.exit(0);
}

// Per-repo author fallback
const results = [];

for (const repoDir of repos) {
  const repoAuthor = author || getGitUser(repoDir);
  if (!repoAuthor) continue;

  const commits = getCommits(repoDir, repoAuthor, sinceDate, untilDate);
  const wip     = getWIP(repoDir);
  const name    = path.basename(repoDir);

  if (commits.length > 0 || wip.total > 0) {
    results.push({ name, repoDir, commits, wip });
  }
}

// ─── Format output ────────────────────────────────────────────────────────────
const isMarkdown = flags.has('--markdown');
const lines = [];

if (isMarkdown) {
  lines.push(`## Standup — ${label}`);
  lines.push('');
  if (results.length === 0) {
    lines.push('_Nothing committed yet._');
  } else {
    const committed = results.filter(r => r.commits.length > 0);
    const wip       = results.filter(r => r.commits.length === 0 && r.wip.total > 0);

    if (committed.length) {
      lines.push('**Yesterday:**');
      for (const { name, commits } of committed) {
        for (const { subject, time } of commits)
          lines.push(`- [${name}] ${subject}${time ? ` _(${time})_` : ''}`);
      }
      lines.push('');
    }

    if (wip.length) {
      lines.push('**In progress (uncommitted):**');
      for (const { name, wip: w } of wip)
        lines.push(`- [${name}] on \`${w.branch}\` — ${w.total} change(s)`);
      lines.push('');
    }

    lines.push('**Today:**');
    lines.push('- ');
  }
} else {
  // Terminal output
  lines.push('');
  lines.push(bold(`Standup — ${label}`));
  lines.push(dim(`Scanned ${repos.length} repo(s) across ${scanDirs.length} director(y/ies)\n`));

  if (results.length === 0) {
    lines.push(dim('  No commits or WIP found for this period.\n'));
  } else {
    const committed = results.filter(r => r.commits.length > 0);
    const wipOnly   = results.filter(r => r.commits.length === 0 && r.wip.total > 0);

    if (committed.length) {
      lines.push(bold('DONE:'));
      for (const { name, commits, wip } of committed) {
        lines.push(`  ${cyan(name)}  ${dim(`[${wip.branch}]`)}`);
        for (const { subject, time } of commits)
          lines.push(`    ${time ? dim(time + '  ') : ''}${subject}`);
      }
      lines.push('');
    }

    if (wipOnly.length) {
      lines.push(bold('IN PROGRESS (no commits yet):'));
      for (const { name, wip } of wipOnly) {
        const changes = [
          wip.staged   ? `${wip.staged} staged`     : '',
          wip.unstaged ? `${wip.unstaged} modified`  : '',
          wip.untracked ? `${wip.untracked} new`     : '',
        ].filter(Boolean).join(', ');
        lines.push(`  ${cyan(name)}  ${dim('[' + wip.branch + ']')}  ${yellow(changes)}`);
      }
      lines.push('');
    }
  }

  lines.push(dim(`Run with --markdown --copy to get a Slack-ready version.\n`));
}

const output = lines.join('\n');
console.log(output);

if (flags.has('--copy')) {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, ''); // strip ANSI for clipboard
  if (copyToClipboard(plain)) {
    console.log(green('✓ Copied to clipboard!\n'));
  } else {
    console.log(yellow('⚠ Could not copy to clipboard (install xclip on Linux).\n'));
  }
}
