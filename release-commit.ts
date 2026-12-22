import { isDeepStrictEqual } from 'node:util'

export type Run = (file: string, args: string[]) => Promise<string>
export type ReleaseCommit = { sha: string; parent: string; version: string }
export type TagRef = { object: string; commit: string }
export type RemoteRefs = { branch?: string; tag?: TagRef }
export type Candidate = { sha: string; labels: string[]; release?: ReleaseCommit }
export type ReleaseState = { branch: string; tag: string; remote: RemoteRefs; candidates: Candidate[] }
export type RefUpdate = { ref: string; source: string; observed?: string }

const releaseFiles = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']

function normalized(contents: string, file: string, version?: string) {
  const value = JSON.parse(contents)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid JSON object in ${file}.`)
  }
  if (version !== undefined && value.version !== version) return undefined
  delete value.version
  if (file === 'package.json') {
    if (value.publishConfig && typeof value.publishConfig === 'object') {
      delete value.publishConfig.tag
      if (Object.keys(value.publishConfig).length === 0) delete value.publishConfig
    }
  } else if (value.packages?.['']) {
    if (version !== undefined && value.packages[''].version !== version) return undefined
    delete value.packages[''].version
  }
  return value
}

// Runs a git predicate command: exit status 1 means false, any other failure throws.
async function gitTest(run: Run, args: string[]): Promise<boolean> {
  try {
    await run('git', args)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return false
    throw error
  }
}

export const isAncestor = (run: Run, ancestor: string, descendant: string) =>
  gitTest(run, ['merge-base', '--is-ancestor', ancestor, descendant])

const hasCommit = (run: Run, sha: string) => gitTest(run, ['rev-parse', '--verify', '-q', `${sha}^{commit}`])

export async function generatedRelease(run: Run, commit: string, version: string): Promise<ReleaseCommit | undefined> {
  const git = (...args: string[]) => run('git', args)
  const sha = (await git('rev-parse', '--verify', `${commit}^{commit}`)).trim()
  const [parents, ...message] = (await git('show', '-s', '--format=%P%n%B', sha)).trim().split('\n')
  if (!parents || parents.split(' ').length !== 1 || message.join('\n').trim() !== `v${version}`) return undefined
  const entries = (await git('diff-tree', '--no-commit-id', '--raw', '-r', sha)).trim().split('\n').filter(Boolean).map(line => {
    const [metadata, file] = line.split('\t')
    return { fields: metadata.slice(1).split(/\s+/), file }
  })
  if (entries.length === 0) {
    const pkg = JSON.parse(await git('show', `${sha}:package.json`))
    return pkg.version === version ? { sha, parent: parents, version } : undefined
  }
  if (entries.some(({ fields }) => fields[0] !== fields[1] || fields[4] !== 'M')) return undefined
  const files = entries.map(entry => entry.file)
  if (files.some(file => !releaseFiles.includes(file))) return undefined
  const sameVersion = JSON.parse(await git('show', `${parents}:package.json`)).version === version
  if (!sameVersion && !files.includes('package.json')) return undefined
  for (const file of files) {
    const before = await git('show', `${parents}:${file}`)
    const after = await git('show', `${sha}:${file}`)
    if (sameVersion) {
      if (!isDeepStrictEqual(JSON.parse(before), JSON.parse(after))) return undefined
      continue
    }
    if (file === 'package.json') {
      const tag = JSON.parse(after).publishConfig?.tag
      if (tag !== undefined && typeof tag !== 'string') return undefined
    }
    const expected = normalized(before, file)
    const actual = normalized(after, file, version)
    if (actual === undefined || !isDeepStrictEqual(expected, actual)) return undefined
  }
  return { sha, parent: parents, version }
}

// Reads origin's refs without trusting local remote-tracking refs. Fetches any observed commit that is missing locally.
export async function observeRemote(run: Run, branch: string | undefined, tag: string): Promise<RemoteRefs> {
  const tagRef = `refs/tags/${tag}`
  const branchRef = branch === undefined ? undefined : `refs/heads/${branch}`
  // The peeled ^{} line is only listed when requested. It gives the commit of an annotated tag.
  const peeledRef = `${tagRef}^{}`
  const lines = (await run('git', ['ls-remote', 'origin', ...(branchRef ? [branchRef] : []), tagRef, peeledRef])).trim().split('\n').filter(Boolean)
  const refs = new Map(lines.map(line => {
    const [sha, ref] = line.split('\t')
    return [ref, sha] as const
  }))
  const object = refs.get(tagRef)
  const remote: RemoteRefs = {
    branch: branchRef === undefined ? undefined : refs.get(branchRef),
    tag: object === undefined ? undefined : { object, commit: refs.get(peeledRef) ?? object },
  }
  if (branchRef !== undefined && remote.branch !== undefined && !await hasCommit(run, remote.branch)) {
    await run('git', ['fetch', '--no-tags', 'origin', branchRef])
  }
  if (remote.tag && !await hasCommit(run, remote.tag.commit)) {
    await run('git', ['fetch', '--no-tags', 'origin', tagRef])
  }
  return remote
}

export async function releaseState(run: Run, branch: string, head: string, version: string): Promise<ReleaseState> {
  const tag = `v${version}`
  const remote = await observeRemote(run, branch, tag)
  const entries = [
    { sha: head, label: 'HEAD' },
    ...(remote.tag ? [{ sha: remote.tag.commit, label: `origin tag ${tag}` }] : []),
  ]
  const candidates = new Map<string, Candidate>()
  for (const { sha, label } of entries) {
    const candidate = candidates.get(sha) ?? { sha, labels: [] }
    candidate.labels.push(label)
    candidates.set(sha, candidate)
  }
  for (const candidate of candidates.values()) {
    candidate.release = await generatedRelease(run, candidate.sha, version)
  }
  if (!remote.tag && remote.branch && remote.branch !== head) {
    const release = await generatedRelease(run, remote.branch, version)
    if (release) candidates.set(remote.branch, { sha: remote.branch, labels: [`origin/${branch}`], release })
  }
  return { branch, tag, remote, candidates: [...candidates.values()] }
}

// Returns the number of commits that would be replayed above the release commit. Throws before any mutation when unsupported.
export async function relocationPlan(run: Run, release: ReleaseCommit, head: string): Promise<number> {
  if (!await isAncestor(run, release.sha, head)) {
    throw new Error(`Release commit ${release.sha} is not an ancestor of HEAD. Nothing changed.`)
  }
  if ((await run('git', ['rev-list', '--min-parents=2', `${release.parent}..HEAD`])).trim()) {
    throw new Error('The release history contains merge commits. Automatic relocation would not preserve that history. Nothing changed.')
  }
  return Number((await run('git', ['rev-list', '--count', `${release.sha}..${head}`])).trim())
}

// Moves the release commit to HEAD. Does not push or tag. Returns the new HEAD.
export async function relocateRelease(run: Run, release: ReleaseCommit): Promise<string> {
  const git = (...args: string[]) => run('git', args)
  const tree = (await git('rev-parse', 'HEAD^{tree}')).trim()
  try {
    await git('rebase', '--empty=keep', '--reapply-cherry-picks', '--onto', release.parent, release.sha)
    await git('cherry-pick', '--allow-empty', release.sha)
  } catch (error) {
    throw new Error(`History relocation stopped before any push. Resolve or abort the current rebase/cherry-pick before retrying.\n${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if ((await git('rev-parse', 'HEAD^{tree}')).trim() !== tree) {
    throw new Error('Reordering changed the final file tree. Nothing was pushed or retagged.')
  }
  return (await git('rev-parse', 'HEAD')).trim()
}

// Every update is guarded by the remote value observed before confirmation. Any moved ref rejects the whole push.
export async function pushAtomically(run: Run, updates: RefUpdate[]) {
  if (updates.length === 0) return
  await run('git', [
    'push', '--atomic',
    ...updates.map(update => `--force-with-lease=${update.ref}:${update.observed ?? ''}`),
    'origin',
    ...updates.map(update => `${update.source}:${update.ref}`),
  ])
}
