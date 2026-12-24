#!/usr/bin/env node
// Release preflight, publication, and production deployment verification.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSETS } from './release-assets.mjs';
import { compareVersions, isTag } from './version.mjs';

const expectedFiles = [...ASSETS.map(({ name }) => name), 'latest.json'].sort();
const sha = /^[a-f0-9]{40}$/;
const id = /^[1-9]\d*$/;
const digest = /^[a-f0-9]{64}$/;

function command(program, args) {
  return execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function readRelease(repository, tag, run = command) {
  let url;
  try {
    // The CLI can find drafts. Use the REST response for immutability and asset digests.
    url = JSON.parse(run('gh', ['release', 'view', tag, '--json', 'apiUrl'])).apiUrl;
  } catch (error) {
    if (error.status === 1 && error.stderr?.trim() === 'release not found') return null;
    throw error;
  }
  const releaseId = /\/releases\/([1-9]\d*)$/.exec(url ?? '')?.[1];
  if (!releaseId) throw new Error('GitHub returned an invalid release ID');
  const state = JSON.parse(run('gh', ['api', `repos/${repository}/releases/${releaseId}`]));
  if (state.tag_name !== tag || typeof state.draft !== 'boolean' || state.prerelease !== false) {
    throw new Error('GitHub returned an unexpected release state');
  }
  return state;
}

function checkTag(tag, commit, run = command) {
  const ref = `refs/tags/${tag}`;
  const lines = run('git', ['ls-remote', '--exit-code', 'origin', ref, `${ref}^{}`]).trimEnd().split('\n');
  const refs = new Map(lines.map((line) => {
    const [sha, name] = line.split('\t');
    return [name, sha];
  }));
  if ((refs.get(`${ref}^{}`) ?? refs.get(ref)) !== commit) {
    throw new Error('The release tag no longer points at this workflow’s commit');
  }
}

function checkLatest(repository, tag, publishing = false, run = command) {
  const releases = `repos/${repository}/releases`;
  const body = /\r?\n\r?\n([\s\S]*)$/;
  let response;
  try {
    response = run('gh', ['api', '--include', `${releases}/latest`]);
  } catch (error) {
    const notFound = /^HTTP\/\S+ 404(?: [^\r\n]*)?\r?\n/.test(error.stdout ?? '');
    if (!publishing || error.status !== 1 || !notFound) throw error;

    if (JSON.parse(body.exec(error.stdout)?.[1])?.message !== 'Not Found') throw error;
    // Verify access to this repository's releases separately. Drafts may already exist.
    const list = JSON.parse(run('gh', ['api', '--paginate', `${releases}?per_page=100`]));
    if (!Array.isArray(list) ||
        list.some((release) => typeof release?.draft !== 'boolean' || typeof release.prerelease !== 'boolean')) {
      throw new Error('GitHub returned an invalid release list');
    }
    if (list.some(({ draft, prerelease }) => !draft && !prerelease)) {
      throw new Error('GitHub returned published releases but no latest release');
    }
    return;
  }
  if (!/^HTTP\/\S+ 200(?: [^\r\n]*)?\r?\n/.test(response)) {
    throw new Error('GitHub returned an unexpected latest release status');
  }
  const { tag_name: tagName } = JSON.parse(body.exec(response)?.[1]);
  // Pre-releases are published as normal releases that become latest, so the in-app updater
  // (which reads releases/latest) carries testers from one to the next and to the release.
  if (typeof tagName !== 'string' || tagName !== tagName.trim() || !isTag(tagName) ||
      (publishing ? compareVersions(tag, tagName) < 0 : tag !== tagName)) {
    throw new Error('Latest does not permit this release');
  }
}

function checkFileNames(names) {
  if (JSON.stringify([...names].sort()) !== JSON.stringify(expectedFiles)) {
    throw new Error('Expected exactly the eight Dirac release files');
  }
}

function digestList(files) {
  const entries = files.map(([name, assetDigest]) => `${assetDigest}  ${name}`).sort();
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

export function hostedDigest(assets) {
  checkFileNames(assets.map(({ name }) => name));
  return digestList(assets.map(({ name, size, state, digest: assetDigest }) => {
    if (state !== 'uploaded' || !(size > 0) || !/^sha256:[a-f0-9]{64}$/.test(assetDigest ?? '')) {
      throw new Error(`Incomplete release asset: ${name}`);
    }
    return [name, assetDigest];
  }));
}

async function localDigest(dir) {
  const files = readdirSync(dir, { withFileTypes: true });
  checkFileNames(files.map(({ name }) => name));
  return digestList(await Promise.all(files.map(async (file) => {
    if (!file.isFile()) throw new Error(`Expected a regular release file: ${file.name}`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(dir, file.name))) hash.update(chunk);
    return [file.name, `sha256:${hash.digest('hex')}`];
  })));
}

export function releaseMarker({ commit, run, artifact, assets }) {
  if (!sha.test(commit) || !id.test(run) || !id.test(artifact) || !digest.test(assets)) {
    throw new Error('Invalid release provenance');
  }
  return `<!-- dirac-release ${commit} ${run} ${artifact} ${assets} -->`;
}

/**
 * Notes in which nothing is a mention. GitHub reads "@room" as the account of that name and
 * lists its owner as a contributor to the release; in a code span it is text.
 */
export function withoutMentions(notes) {
  return notes.split(/(`+[^`]*`+)/).map((part, index) => (index % 2 ? part
    : part.replace(/(?<![\w`/])@[A-Za-z\d][\w:.-]*(?<![:.-])/g, '`$&`'))).join('');
}

export function verifyPublishedRelease(state, expected) {
  if (state?.draft !== false || state.prerelease !== false) throw new Error('Expected a published release');
  const marker = /^<!-- dirac-release ([a-f0-9]{40}) ([1-9]\d*) ([1-9]\d*) ([a-f0-9]{64}) -->$/
    .exec(state.body?.trimEnd().split('\n').at(-1));
  if (!marker) throw new Error('The published release has no verifiable build provenance');
  const [, commit, run, artifact, assets] = marker;
  if (commit !== expected.commit) throw new Error('The published release was built from a different commit');
  if (expected.run !== undefined && (run !== expected.run || artifact !== expected.artifact)) {
    throw new Error('The published release belongs to a different run or web artifact');
  }
  if (assets !== hostedDigest(state.assets) || (expected.assets !== undefined && assets !== expected.assets)) {
    throw new Error('The published release asset digests do not match');
  }
  return { run, artifact };
}

function deployedInAnEarlierAttempt(repository, run, attempt, exec = command) {
  if (attempt === '1') return false;
  // GitHub prefixes the reusable job name with the caller job's display name.
  const completed = exec('gh', ['api', '--paginate',
    `repos/${repository}/actions/runs/${run}/jobs?filter=all&per_page=100`,
    '--jq', '.jobs[] | select(.name == "Web client / Deploy production" and .conclusion == "success") | .id']);
  return completed.trim() !== '';
}

export async function runPublication([operation, dir, notes], env, exec = command) {
  const gh = (...args) => exec('gh', ['release', ...args]);
  const { GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName, GITHUB_SHA: commit,
    GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_OUTPUT: output, WEB_ARTIFACT_ID: artifact } = env;
  const rehearsal = operation === 'preflight' && event === 'workflow_dispatch';
  const tag = rehearsal ? `v${env.VERSION_INPUT ?? ''}` : refName;
  if ((!rehearsal && (event !== 'push' || refType !== 'tag')) ||
      typeof tag !== 'string' || tag !== tag.trim() || !isTag(tag) || !sha.test(commit ?? '')) {
    throw new Error('Expected a release version and commit');
  }
  if (!rehearsal) checkTag(tag, commit, exec);
  let state = readRelease(repository, tag, exec);
  if (operation === 'preflight') {
    if (state?.draft === false) {
      if (rehearsal) checkTag(tag, commit, exec);
      verifyPublishedRelease(state, { commit });
      console.log(`${tag} is already published with the expected commit and asset digests.`);
      appendFileSync(output, 'build=false\n');
    } else {
      if (!rehearsal) checkLatest(repository, tag, true, exec);
      appendFileSync(output, 'build=true\n');
    }
    return;
  }
  if (!id.test(run ?? '') || !id.test(artifact ?? '')) throw new Error('Expected a run and web artifact ID');
  if (operation === 'deploy') {
    verifyPublishedRelease(state, { commit, run, artifact });
    checkLatest(repository, tag, false, exec);
    if (!id.test(attempt ?? '')) throw new Error('Expected a run attempt');
    const alreadyDeployed = deployedInAnEarlierAttempt(repository, run, attempt, exec);
    appendFileSync(output, `deploy=${!alreadyDeployed}\n`);
    return;
  }
  if (operation !== 'publish' || !notes) throw new Error('Expected publish <release-dir> <notes-file>');

  const assets = await localDigest(dir);
  const expected = { commit, run, artifact, assets };
  if (state?.draft === false) {
    // The edit may have succeeded before the previous attempt lost its runner.
    verifyPublishedRelease(state, expected);
    return;
  }
  checkLatest(repository, tag, true, exec);
  const title = `Dirac ${tag}`;
  const bodyFile = join(env.RUNNER_TEMP, 'dirac-release-notes.md');
  writeFileSync(bodyFile, `${withoutMentions(readFileSync(notes, 'utf8')).trimEnd()}\n\n${releaseMarker(expected)}\n`);
  if (!state) gh('create', tag, '--verify-tag', '--draft', '--title', title, '--notes-file', bodyFile);
  gh('upload', tag, '--clobber', ...expectedFiles.map((name) => join(dir, name)));
  state = readRelease(repository, tag, exec);
  if (state?.draft !== true || hostedDigest(state.assets) !== assets) {
    throw new Error('The uploaded draft asset digests do not match');
  }
  checkTag(tag, commit, exec);
  checkLatest(repository, tag, true, exec);
  gh('edit', tag, '--draft=false', '--latest', '--title', title, '--notes-file', bodyFile);
  checkTag(tag, commit, exec);
  verifyPublishedRelease(readRelease(repository, tag, exec), expected);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runPublication(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(`release-publication: ${error.message}`);
    process.exitCode = 1;
  }
}
