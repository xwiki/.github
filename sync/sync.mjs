/*
 * See the NOTICE file distributed with this work for additional
 * information regarding copyright ownership.
 *
 * This is free software; you can redistribute it and/or modify it
 * under the terms of the GNU Lesser General Public License as
 * published by the Free Software Foundation; either version 2.1 of
 * the License, or (at your option) any later version.
 *
 * This software is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this software; if not, write to the Free
 * Software Foundation, Inc., 51 Franklin St, Fifth Floor, Boston, MA
 * 02110-1301 USA, or see the FSF site: http://www.fsf.org.
 */

// Keeps the files listed in manifest.json identical in every repository they apply to. See the README of this
// repository for the rules; this script only implements them. No dependency: Node.js 22+ only.
//
//   node sync/sync.mjs [--write] [--limit N]     sweep the organizations, report the drift, fix it with --write
//   node sync/sync.mjs --check OWNER/REPO DIR    fail when a checked-out repository differs from the shared files
//
// Tokens: GITHUB_TOKEN reads (public data is enough to report). Writing needs a token per organization, given as
// TOKEN_<ORG> (TOKEN_XWIKI, TOKEN_XWIKI_CONTRIB), so that each commit is made by the installation of that organization.

import { readFileSync, existsSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = JSON.parse(readFileSync(join(HERE, 'manifest.json'), 'utf8'));
const SOURCE_URL = 'https://github.com/xwiki/.github/tree/master/sync';

for (const entry of MANIFEST.files) {
  entry.content = readFileSync(join(HERE, entry.source), 'utf8');
  // A shared file that came out empty or truncated would be written into hundreds of repositories.
  if (entry.content.trim().length === 0) {
    throw new Error(`Shared file [${entry.source}] is empty`);
  }
}

function ownerOf(nameWithOwner)
{
  return nameWithOwner.split('/')[0];
}

// Whether an entry applies to a repository. "repo" holds what decides it: nameWithOwner, isArchived, isFork, topics
// and hasRequired (whether the entry's "requires" file exists in it).
function applies(entry, repo)
{
  if (repo.topics.includes(MANIFEST.optOutTopic) || repo.isArchived) {
    return false;
  }
  if ((entry.repos ?? []).includes(repo.nameWithOwner) || (entry.include ?? []).includes(repo.nameWithOwner)) {
    return true;
  }
  return (entry.orgs ?? []).includes(ownerOf(repo.nameWithOwner)) && !repo.isFork
    && (!entry.requires || repo.hasRequired[entry.requires]);
}

function orgsOf(entry)
{
  return [...entry.orgs ?? [], ...[...entry.repos ?? [], ...entry.include ?? []].map(ownerOf)];
}

function tokenFor(org, write)
{
  const token = process.env[`TOKEN_${org.toUpperCase().replaceAll('-', '_')}`] || (!write && process.env.GITHUB_TOKEN);
  if (!token) {
    throw new Error(write ? `No TOKEN_${org.toUpperCase().replaceAll('-', '_')} to write to [${org}]`
      : 'No GITHUB_TOKEN');
  }
  return token;
}

async function graphql(token, query, variables)
{
  for (let attempt = 1; ; attempt++) {
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({query, variables})
    });
    const json = response.ok ? await response.json() : null;
    if (json && !json.errors) {
      return json.data;
    }
    // GitHub answers a large organization query with a transient 502 now and then.
    if (attempt === 3) {
      throw new Error(`GraphQL failed (${response.status}): ${JSON.stringify(json?.errors ?? await response.text())}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5000 * attempt));
  }
}

// The public repositories of an organization, each with the content of the given paths on its default branch.
async function listRepositories(org, paths, token)
{
  const aliases = paths.map((path, index) =>
    `f${index}: object(expression: ${JSON.stringify(`HEAD:${path}`)}) { ... on Blob { text } }`).join('\n');
  const query = `query($org: String!, $cursor: String) {
    organization(login: $org) {
      repositories(first: 50, after: $cursor, privacy: PUBLIC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          nameWithOwner isArchived isFork isEmpty
          defaultBranchRef { name target { oid } }
          repositoryTopics(first: 30) { nodes { topic { name } } }
          ${aliases}
        }
      }
    }
  }`;
  const repositories = [];
  let cursor = null;
  do {
    const page = (await graphql(token, query, {org, cursor})).organization.repositories;
    for (const node of page.nodes) {
      if (node.isEmpty || !node.defaultBranchRef) {
        continue;
      }
      const files = Object.fromEntries(paths.map((path, index) => [path, node[`f${index}`]?.text ?? null]));
      repositories.push({
        nameWithOwner: node.nameWithOwner,
        isArchived: node.isArchived,
        isFork: node.isFork,
        branch: node.defaultBranchRef.name,
        head: node.defaultBranchRef.target.oid,
        topics: node.repositoryTopics.nodes.map(topic => topic.topic.name),
        files,
        hasRequired: Object.fromEntries(paths.map(path => [path, files[path] !== null]))
      });
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return repositories;
}

async function commit(repo, changes, token)
{
  const mutation = `mutation($input: CreateCommitOnBranchInput!) {
    createCommitOnBranch(input: $input) { commit { url } }
  }`;
  const data = await graphql(token, mutation, {input: {
    branch: {repositoryNameWithOwner: repo.nameWithOwner, branchName: repo.branch},
    expectedHeadOid: repo.head,
    message: {
      headline: '[Misc] Synchronize the files shared by the XWiki repositories',
      body: `Synchronized from ${SOURCE_URL}: ${changes.map(change => change.target).join(', ')}. Change them there, `
        + 'not here, since this synchronization overwrites any local change.'
    },
    fileChanges: {additions: changes.map(change =>
      ({path: change.target, contents: Buffer.from(change.content).toString('base64')}))}
  }});
  return data.createCommitOnBranch.commit.url;
}

function summary(markdown)
{
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
}

async function sweep(write, limit)
{
  const orgs = [...new Set(MANIFEST.files.flatMap(orgsOf))];
  const rows = [];
  const failures = [];
  let written = 0;
  for (const org of orgs) {
    const paths = [...new Set(MANIFEST.files.flatMap(entry => [entry.target, entry.requires].filter(Boolean)))];
    const repositories = await listRepositories(org, paths, tokenFor(org, false));
    for (const repo of repositories) {
      const changes = MANIFEST.files.filter(entry =>
        applies(entry, repo) && repo.files[entry.target] !== entry.content);
      for (const change of changes) {
        rows.push({repo: repo.nameWithOwner, target: change.target,
          state: repo.files[change.target] === null ? 'missing' : 'different'});
      }
      if (write && changes.length > 0 && written < limit) {
        try {
          console.log(`Committed ${await commit(repo, changes, tokenFor(org, true))}`);
          written++;
        } catch (error) {
          // One repository refusing the commit (branch protection, a concurrent push) must not stop the others.
          failures.push(`${repo.nameWithOwner}: ${error.message}`);
        }
      }
    }
  }

  summary(`## Shared files: ${rows.length} to synchronize${write ? `, ${written} repositories updated` : ''}\n`);
  if (rows.length > 0) {
    summary('| Repository | File | State |\n| --- | --- | --- |');
    rows.forEach(row => summary(`| ${row.repo} | \`${row.target}\` | ${row.state} |`));
  }
  if (failures.length > 0) {
    summary(`\n### Failures\n\n${failures.map(failure => `* ${failure}`).join('\n')}`);
    process.exitCode = 1;
  }
}

function check(nameWithOwner, dir)
{
  // A repository calling the check is synchronized by definition: only a repository-level opt-out would exempt it, and
  // then it would not call the check.
  const repo = {nameWithOwner, isArchived: false, isFork: false, topics: [],
    hasRequired: new Proxy({}, {get: (target, path) => existsSync(join(dir, path))})};
  const drifted = MANIFEST.files.filter(entry => applies(entry, repo) && (!existsSync(join(dir, entry.target))
    || readFileSync(join(dir, entry.target), 'utf8') !== entry.content));
  for (const entry of drifted) {
    console.log(`::error file=${entry.target}::${entry.target} is shared by the XWiki repositories and must be `
      + `identical to ${SOURCE_URL.replace('/tree/', '/blob/')}/${entry.source}: make the change there instead.`);
  }
  process.exitCode = drifted.length > 0 ? 1 : 0;
}

const args = process.argv.slice(2);
if (args[0] === '--check') {
  check(args[1], args[2]);
} else {
  const limitIndex = args.indexOf('--limit');
  await sweep(args.includes('--write'), limitIndex >= 0 ? Number(args[limitIndex + 1]) : Infinity);
}
