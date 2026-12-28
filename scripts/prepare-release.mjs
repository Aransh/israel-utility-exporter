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
 * mention them.
 *
 * The goal is accurate notes, not failing the release. When the change
 * since the last tag is dependencies/tooling only (no runtime code, no
 * user-facing commits) and the hand-written notes are journal-length or
 * claim no impact while runtime dependencies actually changed, the notes
 * are replaced with a generated, accurate, concise section derived from
 * the actual diff. A contradicted no-impact claim in otherwise real
 * notes is stripped and the runtime changes are appended. Compare links
 * at the bottom are updated whenever a section is created or promoted.
 * Running it twice is a no-op the second time.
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
    if (prev[name] === cur[name]) {
      // Same resolved version can still be a real change: a widened range
      // or a move between devDependencies and dependencies.
      const wasRuntime = name in (prevPkg?.dependencies ?? {});
      const isRuntime = name in (curPkg.dependencies ?? {});
      const prevRange =
        prevPkg?.dependencies?.[name] ?? prevPkg?.devDependencies?.[name];
      const curRange =
        curPkg.dependencies?.[name] ?? curPkg.devDependencies?.[name];
      if (wasRuntime !== isRuntime && prevRange && curRange) {
        groups[isRuntime ? 'runtime' : 'dev'].push({
          name,
          change: `${name} ${cur[name]} (moved to ${isRuntime ? 'runtime' : 'dev'} dependencies)`,
        });
      } else if (prevRange && curRange && prevRange !== curRange) {
        groups[runtime.has(name) ? 'runtime' : 'dev'].push({
          name,
          change: `${name} range ${prevRange} → ${curRange} (resolved ${cur[name]})`,
        });
      }
      continue;
    }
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
  // Ordered per-stage list, not a set: in a multi-stage build one stage
  // can move to a new base while another retains the old one.
  const froms = (dockerfile) =>
    [...dockerfile.matchAll(/^FROM\s+(\S+)/gim)].map((m) => m[1]);
  let cur;
  try {
    cur = froms(readFileSync(new URL('Dockerfile', root), 'utf8'));
  } catch {
    return null;
  }
  const prevRaw = git(['show', `${prevTag}:Dockerfile`], { allowFail: true });
  if (!prevRaw) return null;
  const prev = froms(prevRaw);
  if (prev.join('\n') === cur.join('\n')) return null;
  const show = (list) => [...new Set(list)].join(', ');
  return `Docker base image: ${show(prev)} → ${show(cur)}`;
}

const NO_IMPACT_CLAIM =
  /nothing (here )?(alters|changes|affects)|nothing changed for users|no (user|runtime|user-facing)( |-facing)? (impact|changes)|no user-facing|development and test changes only|(does not|doesn't) (alter|affect|change) (the )?(published|runtime|users|plugin|exporter|behaviou?r)|(published \w+|plugin|exporter|runtime|behaviou?r) is unchanged/i;

/** Files that don't change runtime behavior. */
const NON_RUNTIME_FILE =
  /^(?:package\.json|package-lock\.json|Dockerfile|renovate\.json|\.renovaterc.*|tsconfig.*\.json|eslint\..*|\.editorconfig|\.gitignore|\.npmrc|\.nvmrc|\.node-version|.*\.md|(?:\.github|scripts|test|tests|docs)\/.*)$/;

/**
 * True when everything since the last tag is dependencies, tooling, tests,
 * or docs — the case where accurate notes can be generated from the diff
 * alone, with no hand-written prose needed.
 */
function dependencyOnly(prevTag) {
  // Net diff is the truth for what ships; commit subjects can describe
  // work that later netted out, so they don't veto this.
  if (!prevTag) return false;
  const files = git(['diff', '--name-only', `${prevTag}..HEAD`], {
    allowFail: true,
  })
    .split('\n')
    .filter(Boolean);
  return files.every((f) => NON_RUNTIME_FILE.test(f));
}

function runtimeChanges(prevTag) {
  const docker = dockerBaseChange(prevTag);
  const direct = dependencyChanges(prevTag).runtime;
  // Transitive production-tree changes count as runtime changes even
  // though the notes bullet lists direct dependencies only.
  const tree = (lock) => {
    const out = {};
    for (const [path, entry] of Object.entries(lock?.packages ?? {})) {
      if (!path || entry.dev) continue;
      out[path.replace(/^node_modules\//, '')] = entry.version;
    }
    return out;
  };
  const curLock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  const prevTree = tree(jsonAt(prevTag, 'package-lock.json'));
  const curTree = tree(curLock);
  const directNames = new Set(direct.map((d) => d.name));
  const transitive = [
    ...new Set([...Object.keys(prevTree), ...Object.keys(curTree)]),
  ]
    .filter((name) => prevTree[name] !== curTree[name] && !directNames.has(name))
    .sort()
    .map((name) => `${name} ${prevTree[name] ?? '∅'} → ${curTree[name] ?? '∅'} (transitive)`);
  return [
    ...direct.map((d) => d.change),
    ...transitive,
    ...(docker ? [docker] : []),
  ];
}

/** Concise, accurate section for a dependency-only release. */
function generatedDependencyBody(prevTag) {
  const deps = dependencyChanges(prevTag);
  const docker = dockerBaseChange(prevTag);
  const bullets = [];
  const depBullet = dependencyBullet(deps);
  if (depBullet) bullets.push(depBullet);
  if (docker) bullets.push(docker);
  if (!bullets.length) return '### Changed\n\n- Dependency updates.';
  const intro = runtimeChanges(prevTag).length
    ? 'Dependency updates only.'
    : 'Development dependency updates only; no runtime changes.';
  return `${intro}\n\n### Changed\n\n${bullets.map((b) => `- ${b}`).join('\n')}`;
}

const PROSE_LIMIT = 900;
function proseLength(body) {
  return body
    .split('\n')
    .filter((line) => !/^- (Dependency updates|Docker base image)/.test(line))
    .join('\n')
    .trim().length;
}

/**
 * Make hand-written notes accurate instead of failing on them. Returns a
 * replacement body, or null to keep the original (with dependency bullets
 * appended by the caller).
 */
function accurateBody(body) {
  const prevTag = previousTag();
  if (!prevTag) return null;
  const contradicted =
    NO_IMPACT_CLAIM.test(body) && runtimeChanges(prevTag).length > 0;
  if (dependencyOnly(prevTag) && (contradicted || proseLength(body) > PROSE_LIMIT)) {
    console.log(
      'CHANGELOG.md: dependency-only change since ' +
        `${prevTag}; replacing hand-written notes with a generated accurate section.`,
    );
    return generatedDependencyBody(prevTag);
  }
  if (contradicted) {
    // Real notes with a false no-impact claim: drop the claiming
    // paragraph(s); the caller appends the runtime changes.
    console.log(
      'CHANGELOG.md: removing no-impact claim contradicted by runtime ' +
        `changes since ${prevTag}: ${runtimeChanges(prevTag).join('; ')}.`,
    );
    return body
      .split(/\n\s*\n/)
      .filter((paragraph) => !NO_IMPACT_CLAIM.test(paragraph))
      .join('\n\n')
      .trim();
  }
  return null;
}

/** Replace a section's body, preserving any link definitions after it. */
function replaceSectionBody(lines, section, body) {
  const links = lines
    .slice(section.start + 1, section.end)
    .filter((line) => /^\[[^\]]+\]:\s/.test(line));
  return [
    ...lines.slice(0, section.start + 1),
    '',
    ...body.split('\n'),
    '',
    ...links,
    ...(links.length ? [''] : []),
    ...lines.slice(section.end),
  ];
}

function generatedBody() {
  const prevTag = previousTag();
  if (prevTag && dependencyOnly(prevTag)) {
    return generatedDependencyBody(prevTag);
  }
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
  const accurate = accurateBody(existing.body);
  if (accurate !== null) {
    let out = replaceSectionBody(lines, existing, accurate);
    const section = sections(out).find((s) => s.label === version);
    out = insertBullets(out, section, dependencyBullets(accurate));
    writeChangelog(out.join('\n'));
    console.log(`CHANGELOG.md: [${version}] notes made accurate automatically.`);
    process.exit(0);
  }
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
  const accurate = accurateBody(unreleased.body);
  if (accurate !== null) {
    out = replaceSectionBody(out, promoted, accurate);
    const section = sections(out).find((s) => s.label === version);
    out = insertBullets(out, section, dependencyBullets(accurate));
  } else {
    out = insertBullets(out, promoted, dependencyBullets(unreleased.body));
  }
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
