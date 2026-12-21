/**
 * Changelog helpers shared by the sync and promote scripts.
 *
 * Both channels prepend their own releases to `CHANGELOG.md`, so a merge
 * between them always conflicts there and taking either side would drop the
 * other channel's release notes for good. Releases are identified by
 * `## [version](...) (date)`, so both sides survive the merge and a duplicated
 * version keeps the copy from `ours` (the branch being merged into).
 */

const CHANGELOG_FILE = 'CHANGELOG.md';
const RELEASE_HEADING = /^## \[([^\]]+)\]\([^)]*\) \((\d{4}-\d{2}-\d{2})\)$/;

/**
 * Split a changelog into its release sections and the text around them.
 *
 * @param {string} content
 * @returns {{ head: string, releases: { version: string, date: string, text: string }[], tail: string }}
 */
export function readChangelog(content) {
  const lines = content.split('\n');
  const headings = [];
  let tailStart = -1;

  lines.forEach((line, index) => {
    const match = RELEASE_HEADING.exec(line);
    if (match) {
      headings.push({ index, version: match[1], date: match[2] });
    } else if (tailStart === -1 && headings.length > 0 && line.startsWith('# ')) {
      // A level-one heading after the releases is the file's own preamble
      // ("# Changelog" and its description); it does not belong to a release.
      tailStart = index;
    }
  });

  if (headings.length === 0) {
    throw new Error(`${CHANGELOG_FILE} has no release sections`);
  }

  const end = tailStart === -1 ? lines.length : tailStart;
  const releases = headings
    .filter((heading) => heading.index < end)
    .map((heading, index, visible) => ({
      version: heading.version,
      date: heading.date,
      text: lines
        .slice(heading.index, visible[index + 1]?.index ?? end)
        .join('\n')
        .trim(),
    }));

  return {
    head: lines.slice(0, headings[0].index).join('\n').trim(),
    releases,
    tail: lines.slice(end).join('\n').trim(),
  };
}

/** Compare two release versions, e.g. `2.2.0` and `2.2.0-beta.1`. */
export function compareVersions(left, right) {
  const [leftCore, leftPre = ''] = left.split('-');
  const [rightCore, rightPre = ''] = right.split('-');
  const leftParts = leftCore.split('.').map(Number);
  const rightParts = rightCore.split('.').map(Number);

  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }

  if (leftPre === '' || rightPre === '') {
    return leftPre === rightPre ? 0 : leftPre === '' ? 1 : -1;
  }

  const [leftTag, leftNumber = '0'] = leftPre.split('.');
  const [rightTag, rightNumber = '0'] = rightPre.split('.');
  if (leftTag !== rightTag) return leftTag < rightTag ? -1 : 1;
  return Number(leftNumber) - Number(rightNumber);
}

/**
 * Merge two changelogs into one list of releases, newest first.
 *
 * @param {string} ours the changelog of the branch being merged into
 * @param {string} theirs the changelog of the branch being merged in
 */
export function mergeChangelogs(ours, theirs) {
  const base = readChangelog(ours);
  const releases = new Map();

  for (const release of [...base.releases, ...readChangelog(theirs).releases]) {
    if (!releases.has(release.version)) releases.set(release.version, release);
  }

  const ordered = [...releases.values()].sort((left, right) => {
    if (left.date !== right.date) return left.date < right.date ? 1 : -1;
    return compareVersions(right.version, left.version);
  });

  return `${[base.head, ...ordered.map((release) => release.text), base.tail].filter(Boolean).join('\n\n')}\n`;
}
