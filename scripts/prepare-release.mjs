#!/usr/bin/env node
/**
 * Makes CHANGELOG.md document a version, for the release workflow's
 * override_version path. The workflow bumps package.json/package-lock.json
 * itself (npm version); this script only touches CHANGELOG.md.
 *
 *   node scripts/prepare-release.mjs 1.0.5
 *
 * First match wins:
 *   1. A non-empty section for the version already exists — keep it, only
 *      appending dependency updates it doesn't already mention (below).
 *   2. "## [Unreleased]" has content — promote it to the version heading,
 *      body verbatim, and leave a fresh empty Unreleased above it.
 *   3. Otherwise generate a section from the net change since the last
 *      reachable tag: human commit subjects, direct-dependency version
 *      changes (package-lock.json at the tag vs now, collapsed to final
 *      versions), and the Docker base image if it changed. With nothing
 *      to report, the section is a plain "Dependency updates."
 *
 * Dependency updates since the last tag are always mentioned: appended
 * to a promoted or pre-existing section too, unless the notes already
 * mention them. Compare links at the bottom are updated whenever a
 * section is created or promoted. Running it twice is a no-op the
 * second time.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const version = (process.argv[2] ?? '').trim().replace(/^v/, '');
if (!/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('Usage: node scripts/prepare-release.mjs <version>');
  process.exit(2);
}
const today = new Date().toISOString().slice(0, 10);

const root = new URL('..', import.meta.url);

/** Write via a temp file + rename, so an interrupted run can't truncate. */
function writeChangelog(content) {
  const tmp = new URL(`CHANGELOG.md.tmp-${process.pid}`, root);
  writeFileSync(tmp, content);
  renameSync(tmp, changelogPath);
}
const changelogPath = new URL('CHANGELOG.md', root);
let text = readFileSync(changelogPath, 'utf8');
if (!text.endsWith('\n')) text += '\n';

function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw err;
  }
}

/** Sections of the changelog: heading line index, label, body lines. */
function sections(lines) {
  const found = [];
  lines.forEach((line, i) => {
    // Same heading forms scripts/changelog.mjs accepts — ## [1.2.3],
    // ## [v1.2.3], ## 1.2.3 — plus [Unreleased]. Recognizing fewer forms
    // than changelog.mjs would duplicate an existing section.
    const m =
      /^##\s+(?:\[([^\]]+)\]|(Unreleased|v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?))(?=\s|$)/.exec(
        line,
      );
    if (m) {
      found.push({ label: (m[1] ?? m[2]).replace(/^v(?=[0-9])/, ''), start: i });
    }
  });
  return found.map((s, i) => {
    const end = i + 1 < found.length ? found[i + 1].start : lines.length;
    const body = lines
      .slice(s.start + 1, end)
      .filter((l) => !/^\[[^\]]+\]:\s/.test(l))
      .join('\n')
      .trim();
    return { ...s, end, body };
  });
}

function previousTag() {
  return git(['describe', '--tags', '--abbrev=0'], { allowFail: true }) || null;
}

function jsonAt(ref, path) {
  const raw = git(['show', `${ref}:${path}`], { allowFail: true });
  return raw ? JSON.parse(raw) : null;
}

function resolvedVersions(pkg, lock) {
  const out = {};
  if (!pkg || !lock) return out;
  for (const name of [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]) {
    out[name] = lock.packages?.[`node_modules/${name}`]?.version ?? null;
  }
  return out;
}

function dependencyChanges(prevTag) {
  const curPkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const curLock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const prevPkg = jsonAt(prevTag, 'package.json');
  const prevLock = jsonAt(prevTag, 'package-lock.json');
  const cur = resolvedVersions(curPkg, curLock);
  const prev = resolvedVersions(prevPkg, prevLock);
  const runtime = new Set([
    ...Object.keys(curPkg.dependencies ?? {}),
    ...Object.keys(prevPkg?.dependencies ?? {}),
  ]);
  const groups = { runtime: [], dev: [] };
  for (const name of [...new Set([...Object.keys(prev), ...Object.keys(cur)])].sort()) {
    if (prev[name] === cur[name]) continue;
    const change =
      prev[name] == null
        ? `${name} ${cur[name]} (new)`
        : cur[name] == null
          ? `${name} (removed)`
          : `${name} ${prev[name]} → ${cur[name]}`;
    groups[runtime.has(name) ? 'runtime' : 'dev'].push({ name, change });
  }
  return groups;
}

function humanCommits(prevTag) {
  const log = git(
    ['log', '--no-merges', '--format=%an%x09%s', `${prevTag}..HEAD`],
    { allowFail: true },
  );
  if (!log) return [];
  const internal = (subject) => {
    // A revert of internal work is internal too: Revert "fix(ci): …"
    const inner = /^Revert "(.+)"$/.exec(subject)?.[1] ?? subject;
    return (
      /^(chore|ci|docs|test|style|refactor|build)(\(|!?:)/i.test(inner) ||
      /^(feat|fix|perf)\((ci|release|docker-release|build|deps)\)!?:/i.test(inner) ||
      /^bump version/i.test(inner)
    );
  };
  return log
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(
      ([author, subject]) =>
        author !== 'renovate[bot]' &&
        subject &&
        // Internal-only conventional types/scopes are not release notes;
        // feat/fix/perf and unprefixed subjects are kept so a real change
        // cannot hide under "dependency updates".
        !internal(subject),
    )
    .map(([, subject]) => subject);
}

function dockerBaseChange(prevTag) {
  const froms = (dockerfile) =>
    new Set(
      [...dockerfile.matchAll(/^FROM\s+(\S+)/gim)].map((m) => m[1]),
    );
  let cur;
  try {
    cur = froms(readFileSync(new URL('Dockerfile', root), 'utf8'));
  } catch {
    return null;
  }
  const prevRaw = git(['show', `${prevTag}:Dockerfile`], { allowFail: true });
  if (!prevRaw) return null;
  const prev = froms(prevRaw);
  const removed = [...prev].filter((i) => !cur.has(i));
  const added = [...cur].filter((i) => !prev.has(i));
  if (!removed.length || !added.length) return null;
  return `Docker base image: ${removed.join(', ')} → ${added.join(', ')}`;
}

function generatedBody() {
  const prevTag = previousTag();
  const bullets = [];
  if (prevTag) {
    bullets.push(...humanCommits(prevTag));
    const deps = dependencyChanges(prevTag);
    const depBullet = dependencyBullet(deps);
    if (depBullet) bullets.push(depBullet);
    const docker = dockerBaseChange(prevTag);
    if (docker) bullets.push(docker);
  }
  if (!bullets.length) bullets.push('Dependency updates.');
  return `### Changed\n\n${bullets.map((b) => `- ${b}`).join('\n')}`;
}

/**
 * Dependency (and Docker base image) changes since the last tag, as
 * bullets. These are always mentioned in the release notes, even when the
 * notes themselves were written by hand under [Unreleased] or an existing
 * section — a dependency-update release whose notes omit the dependency
 * updates would be misleading. Empty when nothing changed, or when the
 * notes already mention dependency updates.
 */
function dependencyBullet(deps) {
  const list = (group) => group.map((d) => d.change).join(', ');
  if (deps.runtime.length && deps.dev.length) {
    return `Dependency updates: ${list(deps.runtime)}; dev: ${list(deps.dev)}`;
  }
  if (deps.runtime.length) return `Dependency updates: ${list(deps.runtime)}`;
  if (deps.dev.length) return `Dependency updates (dev): ${list(deps.dev)}`;
  return null;
}

const NO_IMPACT_CLAIM =
  /nothing (here )?(alters|changes)|no user-facing|development and test changes only|(does not|doesn't) (alter|affect|change)|is unchanged/i;

function dependencyBullets(existingBody) {
  const prevTag = previousTag();
  if (!prevTag) return [];
  const bullets = [];
  const deps = dependencyChanges(prevTag);
  if (/dependency updates/i.test(existingBody)) {
    // Notes already cover dependency updates in general; only append
    // changes they don't mention by name, so nothing current is omitted
    // and nothing is duplicated.
    for (const group of ['runtime', 'dev']) {
      deps[group] = deps[group].filter((d) => !existingBody.includes(d.name));
    }
  }
  const depBullet = dependencyBullet(deps);
  if (depBullet) bullets.push(depBullet);
  // Checked independently: mentioning dependency updates says nothing
  // about the Docker base image.
  const docker = dockerBaseChange(prevTag);
  // A hand-written "nothing changes for users" claim is only the author's
  // word; verify it against the actual diff. Runtime dependency or Docker
  // base image changes contradict it, and shipping both would be wrong.
  const runtimeChanges = [
    ...dependencyChanges(prevTag).runtime.map((d) => d.change),
    ...(docker ? [docker] : []),
  ];
  if (runtimeChanges.length && NO_IMPACT_CLAIM.test(existingBody)) {
    console.error(
      'The release notes claim no user-facing/runtime impact, but since ' +
        `${prevTag} these runtime changes landed: ${runtimeChanges.join('; ')}. ` +
        'Update the notes to describe them (or remove the claim) and re-run.',
    );
    process.exit(1);
  }
  if (docker && !/docker base image/i.test(existingBody)) bullets.push(docker);
  return bullets;
}

/** Insert bullets at the end of a section's ### Changed, or add one. */
function insertBullets(lines, section, bullets) {
  if (!bullets.length) return lines;
  const items = bullets.map((b) => `- ${b}`);
  // Link definitions may follow the final section's body; changelog.mjs
  // stops reading at the first one, so bullets must land before them.
  let limit = section.end;
  for (let i = section.start + 1; i < section.end; i++) {
    if (/^\[[^\]]+\]:\s/.test(lines[i])) {
      limit = i;
      break;
    }
  }
  let changedAt = -1;
  let insertAt = limit;
  for (let i = section.start + 1; i < limit; i++) {
    if (/^###\s+Changed\b/.test(lines[i])) changedAt = i;
    else if (changedAt !== -1 && /^###\s+/.test(lines[i])) {
      insertAt = i;
      break;
    }
  }
  if (changedAt === -1) {
    // No ### Changed yet: append one at the end of the section body,
    // before any link definitions.
    let end = limit;
    while (end > section.start + 1 && lines[end - 1] === '') end--;
    return [
      ...lines.slice(0, end),
      '',
      '### Changed',
      '',
      ...items,
      ...lines.slice(end),
    ];
  }
  let end = insertAt;
  while (end > changedAt + 1 && lines[end - 1] === '') end--;
  return [...lines.slice(0, end), ...items, ...lines.slice(end)];
}

/** Refresh [Unreleased] / [version] compare links, keeping the rest. */
function updateLinks(lines) {
  const remote = git(['remote', 'get-url', 'origin'], { allowFail: true });
  const m = /github\.com[:/](.+?)(?:\.git)?$/.exec(remote);
  if (!m) return lines;
  const repoUrl = `https://github.com/${m[1]}`;
  const prevTag = previousTag();
  const fresh = [
    `[Unreleased]: ${repoUrl}/compare/v${version}...HEAD`,
    prevTag
      ? `[${version}]: ${repoUrl}/compare/${prevTag}...v${version}`
      : `[${version}]: ${repoUrl}/releases/tag/v${version}`,
  ];
  const kept = lines.filter(
    (l) =>
      !new RegExp(`^\\[(Unreleased|v?${version.replace(/\./g, '\\.')})\\]:\\s`).test(l),
  );
  const firstLink = kept.findIndex((l) => /^\[[^\]]+\]:\s/.test(l));
  if (firstLink === -1) {
    const trimmed = [...kept];
    while (trimmed.length && trimmed[trimmed.length - 1] === '') trimmed.pop();
    return [...trimmed, '', ...fresh, ''];
  }
  return [...kept.slice(0, firstLink), ...fresh, ...kept.slice(firstLink)];
}

const lines = text.split('\n');
const secs = sections(lines);
const existing = secs.find((s) => s.label === version);
const unreleased = secs.find((s) => s.label === 'Unreleased');

if (existing?.body) {
  const bullets = dependencyBullets(existing.body);
  if (!bullets.length) {
    console.log(`CHANGELOG.md already documents ${version}; leaving it alone.`);
    process.exit(0);
  }
  writeChangelog(insertBullets(lines, existing, bullets).join('\n'));
  console.log(
    `CHANGELOG.md: [${version}] exists; appended dependency updates since the last tag.`,
  );
  process.exit(0);
}

let out;
let action;
if (existing) {
  // Heading is there but empty: fill it rather than adding a second one.
  out = [
    ...lines.slice(0, existing.start + 1),
    '',
    ...generatedBody().split('\n'),
    '',
    ...lines.slice(existing.start + 1).filter((l, i) => !(i === 0 && l === '')),
  ];
  action = `filled the empty [${version}] section`;
} else if (unreleased?.body) {
  out = [...lines];
  out[unreleased.start] = `## [${version}] - ${today}`;
  out.splice(unreleased.start, 0, '## [Unreleased]', '');
  const promoted = sections(out).find((s) => s.label === version);
  out = insertBullets(out, promoted, dependencyBullets(unreleased.body));
  action = `promoted [Unreleased] to [${version}] - ${today}`;
} else {
  const section = [`## [${version}] - ${today}`, '', ...generatedBody().split('\n'), ''];
  const firstVersion = secs.find((s) => s.label !== 'Unreleased');
  const insertAt = firstVersion ? firstVersion.start : lines.length;
  out = [
    ...lines.slice(0, insertAt),
    ...(unreleased ? [] : ['## [Unreleased]', '']),
    ...section,
    ...lines.slice(insertAt),
  ];
  action = `generated a [${version}] - ${today} section`;
}

writeChangelog(updateLinks(out).join('\n'));
console.log(`CHANGELOG.md: ${action}.`);
