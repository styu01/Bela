// BELA 6891 (2026-11-29): an agent can follow another agent's configuration
// (agent-config.json {"followConfigOf": "<leader>"}). KISOKOS follows OKOSKA so
// that its model, effort, plan/login and the rest ALWAYS equal OKOSKA's, even
// when only OKOSKA's file is changed (dashboard model picker, a hand edit on an
// account switch). Following is resolved at read time, never copied.
//
// This suite locks: the resolution (followed vs. local fields), fail-closed on
// a broken link, the write refusals (helpers and PUT /api/agents/:name), the
// explicit on/off switch, the team self-reference filter, the delete-cleanup
// skip, the follower launch note, the watchdog's python reader, and the
// structural wiring in the launcher / restart / model-fallback paths.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

const cfg = await import('../web/agent-config.js')
const team = await import('../web/agent-team.js')
const note = await import('../web/follower-launch-note.js')
const putFields = await import('../web/agent-put-fields.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { PROJECT_ROOT, MAIN_AGENT_ID, DEFAULT_AGENT_MODEL } = await import('../config.js')
const { logger } = await import('../logger.js')

const {
  AGENTS_BASE_DIR, resolveAgentConfig, followStartRefusal, readAgentFollowTarget, writeAgentFollowConfig,
  FollowerConfigError, FollowTargetError, listFollowersOf,
} = cfg

// Names must pass the leader-name rule (alnum first), so no "__test" prefix.
const L = 'tfollow-leader-6891'
const F = 'tfollow-follower-6891'
const F2 = 'tfollow-follower2-6891'
const P = 'tfollow-plain-6891'
const X = 'tfollow-other-6891'
const ALL = [L, F, F2, P, X]

const LEADER_CFG = {
  model: 'claude-opus-5-5',
  effortLevel: 'high',
  displayName: 'LEADER',
  claudePlan: 'info',
  claudeConfigDir: '~/.claude-info',
  authMode: 'own_team',
  securityProfile: 'sub-dev',
  capabilities: ['copy', 'seo'],
  memoryIsolation: true,
  customProvider: 'my-router',
  modelProfile: 'deep',
  voice: { responseMode: 'voice', voiceModel: 'hu_HU-anna-medium' },
  team: { role: 'member', reportsTo: 'bela', delegatesTo: [F, X], autoDelegation: true, trustFrom: [F] },
  channelProvider: 'slack',
  remoteHost: 'laptop',
  remoteWorkdir: '/home/x/leader',
}

const path = (n: string) => join(AGENTS_BASE_DIR, n, 'agent-config.json')
const write = (n: string, c: unknown) => { mkdirSync(join(AGENTS_BASE_DIR, n), { recursive: true }); writeFileSync(path(n), typeof c === 'string' ? c : JSON.stringify(c, null, 2)) }
const read = (n: string) => JSON.parse(readFileSync(path(n), 'utf-8'))
const raw = (n: string) => readFileSync(path(n), 'utf-8')

beforeEach(() => {
  for (const n of ALL) rmSync(join(AGENTS_BASE_DIR, n), { recursive: true, force: true })
  write(L, LEADER_CFG)
  write(F, { followConfigOf: L, displayName: 'FOLLOWER' })
  write(P, { model: 'claude-sonnet-5-5', effortLevel: 'medium', displayName: 'PLAIN' })
})
afterAll(() => { for (const n of ALL) rmSync(join(AGENTS_BASE_DIR, n), { recursive: true, force: true }) })

describe('resolution: a follower reads its leader, only the local fields are its own', () => {
  it('model / effort / plan / login / profile / capabilities / isolation / provider / voice come from the leader', () => {
    expect(cfg.readAgentModel(F)).toBe(cfg.readAgentModel(L))
    expect(cfg.readAgentEffort(F)).toBe('high')
    expect(cfg.readAgentClaudePlan(F)).toBe('info')
    expect(cfg.readAgentClaudeConfigDir(F)).toBe(join(homedir(), '.claude-info'))
    expect(cfg.readAgentAuthMode(F)).toBe('own_team')
    expect(cfg.readAgentSecurityProfile(F)).toBe('sub-dev')
    expect(cfg.readAgentCapabilities(F)).toEqual(['copy', 'seo'])
    expect(cfg.readAgentMemoryIsolation(F)).toBe(true)
    expect(cfg.readAgentCustomProvider(F)).toBe('my-router')
    expect(cfg.readAgentVoiceConfig(F)).toEqual({ responseMode: 'voice', voiceModel: 'hu_HU-anna-medium' })
    expect(resolveAgentConfig(F).config.modelProfile).toBe('deep')
  })

  it('displayName, channelProvider and the remote binding are the follower\'s own, never the leader\'s', () => {
    expect(cfg.readAgentDisplayName(F)).toBe('FOLLOWER')
    expect(cfg.readAgentChannelProvider(F)).toBeNull()
    expect(cfg.readAgentRemoteConfig(F)).toEqual({ host: null, workdir: null })
    write(F, { followConfigOf: L })
    // no own displayName: the title-cased id, not the leader's name
    expect(cfg.readAgentDisplayName(F)).toBe(F.charAt(0).toUpperCase() + F.slice(1))
  })

  it('a change on the leader is seen at once (nothing is copied)', () => {
    write(L, { ...LEADER_CFG, model: 'claude-sonnet-5-5', effortLevel: 'low' })
    expect(cfg.readAgentModel(F)).toBe('claude-sonnet-5-5')
    expect(cfg.readAgentEffort(F)).toBe('low')
    expect(raw(F)).not.toContain('sonnet')
  })

  it('own followed fields left in a follower file are ignored', () => {
    write(F, { followConfigOf: L, model: 'claude-haiku-4-5-20251001', effortLevel: 'low' })
    expect(cfg.readAgentModel(F)).toBe('claude-opus-5-5')
    expect(cfg.readAgentEffort(F)).toBe('high')
  })

  it('an agent that follows nobody resolves exactly its own file', () => {
    expect(resolveAgentConfig(P)).toEqual({ config: read(P), followsConfigOf: null, followProblem: null })
    expect(cfg.readAgentModel(P)).toBe('claude-sonnet-5-5')
    expect(followStartRefusal(P)).toBeNull()
  })

  it('the leader\'s team, minus references to the follower itself', () => {
    expect(team.readAgentTeam(F)).toEqual({ role: 'member', reportsTo: 'bela', delegatesTo: [X], autoDelegation: true, trustFrom: [] })
    expect(team.readAgentTeam(L).delegatesTo).toEqual([F, X])
  })

  it('a custom provider on the leader lists the follower as a user too (the provider delete question)', async () => {
    const { providerUsers } = await import('../web/routes/custom-providers.js')
    expect(providerUsers().get('my-router')).toEqual(expect.arrayContaining([L, F]))
  })
})

describe('fail-closed: a broken link leaves only the local fields and refuses the start', () => {
  const cases: [string, () => void, string][] = [
    ['self_follow', () => write(F, { followConfigOf: F }), 'self_follow'],
    ['leader_is_main', () => write(F, { followConfigOf: MAIN_AGENT_ID }), 'leader_is_main'],
    ['invalid name (dot segment)', () => write(F, { followConfigOf: `${L}/.` }), 'invalid_leader'],
    ['invalid name (traversal)', () => write(F, { followConfigOf: '../etc' }), 'invalid_leader'],
    ['leader missing', () => rmSync(join(AGENTS_BASE_DIR, L), { recursive: true, force: true }), 'leader_missing'],
    ['leader dir without config', () => rmSync(path(L)), 'leader_missing'],
    ['leader unparseable', () => write(L, '{ not json'), 'leader_unreadable'],
    ['leader not an object', () => write(L, '[1,2]'), 'leader_unreadable'],
    ['leader follows another agent', () => { write(X, { model: 'claude-haiku-4-5-20251001' }); write(L, { ...LEADER_CFG, followConfigOf: X }) }, 'leader_is_follower'],
  ]
  for (const [label, setup, problem] of cases) {
    it(label, () => {
      setup()
      const r = resolveAgentConfig(F)
      expect(r.followProblem).toBe(problem)
      expect(Object.keys(r.config).sort()).toEqual(Object.keys(read(F)).filter(k => cfg.FOLLOWER_LOCAL_FIELDS.includes(k)).sort())
      expect(cfg.readAgentModel(F)).toBe(DEFAULT_AGENT_MODEL)
      expect(cfg.readAgentEffort(F)).toBe('')
      expect(followStartRefusal(F)).toMatch(new RegExp(F))
    })
  }
})

describe('writes: a follower\'s followed settings cannot be written; local fields can', () => {
  const refused: [string, () => void][] = [
    ['writeAgentModel', () => cfg.writeAgentModel(F, 'claude-sonnet-5-5')],
    ['writeAgentModelProfile', () => cfg.writeAgentModelProfile(F, null)],
    ['writeAgentAuthMode', () => cfg.writeAgentAuthMode(F, 'shared')],
    ['writeAgentClaudePlan', () => cfg.writeAgentClaudePlan(F, 'other')],
    ['writeAgentSecurityProfile', () => cfg.writeAgentSecurityProfile(F, 'default')],
    ['writeAgentCapabilities', () => cfg.writeAgentCapabilities(F, ['x'])],
    ['writeAgentCustomProvider', () => cfg.writeAgentCustomProvider(F, null)],
    ['writeAgentMemoryIsolation', () => cfg.writeAgentMemoryIsolation(F, false)],
    ['writeAgentVoiceConfig', () => cfg.writeAgentVoiceConfig(F, { responseMode: 'text' })],
    ['writeAgentTeam', () => team.writeAgentTeam(F, { role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [] })],
  ]
  for (const [label, fn] of refused) {
    it(`${label} throws FollowerConfigError and leaves the file untouched`, () => {
      const before = raw(F)
      expect(fn).toThrow(FollowerConfigError)
      expect(raw(F)).toBe(before)
    })
  }

  it('the error names the leader and the way out', () => {
    try { cfg.writeAgentModel(F, 'claude-sonnet-5-5'); expect.unreachable() } catch (e) {
      expect(e).toBeInstanceOf(FollowerConfigError)
      expect((e as InstanceType<typeof FollowerConfigError>).leader).toBe(L)
      expect((e as Error).message).toContain('"followConfigOf": null')
    }
  })

  it('displayName, channelProvider and the remote binding stay writable', () => {
    cfg.writeAgentDisplayName(F, 'KISOKOS2')
    cfg.writeAgentChannelProvider(F, 'telegram')
    expect(cfg.writeAgentRemoteConfig(F, 'box', '/home/x/f')).toMatchObject({ ok: true })
    expect(read(F)).toEqual({ followConfigOf: L, displayName: 'KISOKOS2', channelProvider: 'telegram', remoteHost: 'box', remoteWorkdir: '/home/x/f' })
    expect(cfg.writeAgentRemoteConfig(F, '', '')).toMatchObject({ ok: true })
    expect(read(F)).toEqual({ followConfigOf: L, displayName: 'KISOKOS2', channelProvider: 'telegram' })
  })

  it('writers on a plain agent are unchanged', () => {
    cfg.writeAgentModel(P, 'claude-haiku-4-5-20251001')
    cfg.writeAgentClaudePlan(P, 'x')
    team.writeAgentTeam(P, { role: 'member', reportsTo: null, delegatesTo: [], autoDelegation: false, trustFrom: [] })
    expect(read(P)).toMatchObject({ model: 'claude-haiku-4-5-20251001', claudePlan: 'x', effortLevel: 'medium' })
  })
})

describe('writeAgentFollowConfig: the explicit on/off switch', () => {
  it('off: the current effective config lands in the own file, nothing changes for the agent', () => {
    const before = resolveAgentConfig(F).config
    const modelBefore = cfg.readAgentModel(F)
    expect(writeAgentFollowConfig(F, null)).toEqual({ followsConfigOf: null, droppedFields: [] })
    const own = read(F)
    expect(own.followConfigOf).toBeUndefined()
    expect(own).toEqual(Object.fromEntries(Object.entries(before).filter(([k]) => k !== 'followConfigOf')))
    expect(own.displayName).toBe('FOLLOWER')
    expect(own.model).toBe('claude-opus-5-5')
    expect(own.channelProvider).toBeUndefined() // the leader's binding is not dragged in
    expect(cfg.readAgentModel(F)).toBe(modelBefore)
    // and now it is an ordinary agent: writes work, the leader no longer matters
    cfg.writeAgentModel(F, 'claude-sonnet-5-5')
    write(L, { ...LEADER_CFG, model: 'claude-haiku-4-5-20251001' })
    expect(cfg.readAgentModel(F)).toBe('claude-sonnet-5-5')
  })

  it('off on an agent that follows nobody is a no-op', () => {
    const before = raw(P)
    writeAgentFollowConfig(P, null)
    expect(raw(P)).toBe(before)
  })

  it('off with a broken link keeps the local fields only', () => {
    rmSync(join(AGENTS_BASE_DIR, L), { recursive: true, force: true })
    writeAgentFollowConfig(F, null)
    expect(read(F)).toEqual({ displayName: 'FOLLOWER' })
  })

  it('on: keeps local fields, drops (and reports) the rest', () => {
    write(P, { model: 'claude-sonnet-5-5', effortLevel: 'medium', displayName: 'PLAIN', channelProvider: 'telegram' })
    const r = writeAgentFollowConfig(P, L)
    expect(r.followsConfigOf).toBe(L)
    expect(r.droppedFields.sort()).toEqual(['effortLevel', 'model'])
    expect(read(P)).toEqual({ followConfigOf: L, displayName: 'PLAIN', channelProvider: 'telegram' })
    expect(cfg.readAgentModel(P)).toBe('claude-opus-5-5')
  })

  it('on: refuses a broken target, a chain in either direction, and the main agent', () => {
    expect(() => writeAgentFollowConfig(P, 'tfollow-nope-6891')).toThrow(FollowTargetError)
    expect(() => writeAgentFollowConfig(P, P)).toThrow(/its own/)
    expect(() => writeAgentFollowConfig(P, F)).toThrow(/only one level/) // F follows L itself
    expect(() => writeAgentFollowConfig(L, P)).toThrow(/followed by other agents/) // L has a follower
    expect(() => writeAgentFollowConfig(MAIN_AGENT_ID, L)).toThrow(/main agent/)
    expect(read(P).followConfigOf).toBeUndefined()
  })

  it('several followers of one leader are fine', () => {
    writeAgentFollowConfig(P, L)
    expect(listFollowersOf(L).sort()).toEqual([F, P].sort())
    expect(readAgentFollowTarget(P)).toBe(L)
  })
})

describe('cleanupTeamReferences skips followers (it used to write every agent)', () => {
  it('deleting an agent named in the leader\'s team cleans the leader and does not throw on the follower', () => {
    expect(() => team.cleanupTeamReferences(X)).not.toThrow()
    expect(read(L).team.delegatesTo).toEqual([F])
    expect(read(F)).toEqual({ followConfigOf: L, displayName: 'FOLLOWER' })
  })
})

describe('follower launch note', () => {
  let store: string
  beforeEach(() => { store = mkdtempSync(join(tmpdir(), 'follow-note-')) })
  afterAll(() => { /* tmp dirs are per-test, removed below */ })

  it('no-op for an agent that follows nobody', () => {
    expect(note.noteFollowerLaunch(P, { hasOwnApiKey: () => false, storeDir: store })).toBeNull()
    expect(existsSync(note.followerLaunchRecordPath(P, store))).toBe(false)
    rmSync(store, { recursive: true, force: true })
  })

  it('logs the launch, records it, and logs a change on the next launch', () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as never)
    try {
      const s1 = note.noteFollowerLaunch(F, { hasOwnApiKey: () => true, storeDir: store })
      expect(s1).toMatchObject({ leader: L, model: 'claude-opus-5-5', effort: 'high', claudePlan: 'info' })
      expect(JSON.parse(readFileSync(note.followerLaunchRecordPath(F, store), 'utf-8'))).toEqual(s1)
      expect(info.mock.calls.some(c => String(c[1]).includes(`${F} follows ${L}: launching with model=claude-opus-5-5 effort=high`))).toBe(true)
      expect(info.mock.calls.some(c => String(c[1]).includes('changed since its last launch'))).toBe(false)

      write(L, { ...LEADER_CFG, model: 'claude-sonnet-5-5' })
      info.mockClear()
      note.noteFollowerLaunch(F, { hasOwnApiKey: () => true, storeDir: store })
      const changed = info.mock.calls.find(c => String(c[1]).includes('changed since its last launch'))
      expect(changed).toBeTruthy()
      expect((changed![0] as { changed: string[] }).changed).toEqual(['model'])
    } finally {
      info.mockRestore()
      rmSync(store, { recursive: true, force: true })
    }
  })

  it('api mode followed without the follower\'s own key: a warning, the leader key is not touched', () => {
    write(L, { model: 'claude-opus-5-5', authMode: 'api' })
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
    const asked: string[] = []
    try {
      note.noteFollowerLaunch(F, { hasOwnApiKey: (n) => { asked.push(n); return false }, storeDir: store })
      expect(asked).toEqual([F])
      expect(warn.mock.calls.some(c => String(c[1]).includes(`agent-${F}-api-key is missing`))).toBe(true)
    } finally {
      warn.mockRestore()
      rmSync(store, { recursive: true, force: true })
    }
  })

  it('changedSnapshotKeys is a plain key diff', () => {
    const a = { leader: 'l', model: 'm', effort: 'high', claudePlan: null, claudeConfigDir: null, authMode: 'shared', customProvider: null }
    expect(note.changedSnapshotKeys(a, a)).toEqual([])
    expect(note.changedSnapshotKeys({ ...a, effort: 'low' }, a)).toEqual(['effort'])
    expect(note.changedSnapshotKeys({}, a)).toEqual(['leader', 'model', 'effort', 'authMode'])
  })
})

describe('PUT /api/agents/:name', () => {
  async function put(name: string, body: unknown) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
    req.headers = {}
    const out: { status: number; body: any } = { status: 0, body: null }
    const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
    const p = `/api/agents/${encodeURIComponent(name)}`
    const url = new URL(`http://127.0.0.1:3420${p}`)
    expect(await tryHandleAgents({ req, res, path: p, method: 'PUT', url, auth: { kind: 'session' } } as any, join(PROJECT_ROOT, 'web'))).toBe(true)
    return out
  }

  it('a followed field on a follower is a 409 that names the leader; nothing is written', async () => {
    const before = raw(F)
    for (const body of [{ model: 'claude-sonnet-5-5' }, { claudePlan: 'x' }, { authMode: 'shared' }, { memoryIsolation: false }, { modelProfile: null }]) {
      const r = await put(F, body)
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ error: 'follows_config', followsConfigOf: L })
      expect(r.body.message).toContain('LEADER')
    }
    expect(raw(F)).toBe(before)
  })

  it('the follower\'s own files (CLAUDE.md) are not followed and stay writable', async () => {
    const r = await put(F, { claudeMd: '# F\n' })
    expect(r.status).toBe(200)
    expect(readFileSync(join(AGENTS_BASE_DIR, F, 'CLAUDE.md'), 'utf-8')).toBe('# F\n')
  })

  it('followConfigOf: null turns following off (materialized); the same body may then set a field', async () => {
    const r = await put(F, { followConfigOf: null, memoryIsolation: false })
    expect(r.status).toBe(200)
    const own = read(F)
    expect(own.followConfigOf).toBeUndefined()
    expect(own.model).toBe('claude-opus-5-5')
    expect(own.memoryIsolation).toBeUndefined()
  })

  it('followConfigOf: "<leader>" turns following on; with a followed field in the same body it is a 400', async () => {
    let r = await put(P, { followConfigOf: L, model: 'claude-sonnet-5-5' })
    expect(r.status).toBe(400)
    expect(read(P).followConfigOf).toBeUndefined()
    r = await put(P, { followConfigOf: L })
    expect(r.status).toBe(200)
    expect(read(P)).toEqual({ followConfigOf: L, displayName: 'PLAIN' })
  })

  it('turning following on reports the dropped own fields (PROGI 6909 M5)', async () => {
    const r = await put(P, { followConfigOf: L })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, followsConfigOf: L, droppedFields: expect.arrayContaining(['model', 'effortLevel']) })
  })

  it('a refused value check writes nothing: following stays on (PROGI 6909 K3)', async () => {
    const before = raw(F)
    for (const body of [
      { followConfigOf: null, claudePlan: 'tfollow-no-such-plan' },
      { followConfigOf: null, modelProfile: 'not-a-profile' },
    ]) {
      const r = await put(F, body)
      expect(r.status).toBe(400)
      expect(raw(F)).toBe(before)
    }
  })

  it('a refused value check no longer leaves earlier fields of the body on disk (PROGI 6909 K3)', async () => {
    const md = join(AGENTS_BASE_DIR, P, 'CLAUDE.md')
    writeFileSync(md, '# original\n')
    const before = raw(P)
    const r = await put(P, { claudeMd: '# changed\n', memoryIsolation: true, claudePlan: 'tfollow-no-such-plan' })
    expect(r.status).toBe(400)
    expect(readFileSync(md, 'utf-8')).toBe('# original\n')
    expect(raw(P)).toBe(before)
  })

  it('a broken target is a 409 with the problem; a non-string is a 400', async () => {
    let r = await put(P, { followConfigOf: F })
    expect(r.status).toBe(409)
    expect(r.body.problem).toBe('leader_is_follower')
    r = await put(P, { followConfigOf: 42 })
    expect(r.status).toBe(400)
  })

  it('followConfigOf is writable, owner-only, and the followed-field list matches the PUT fields', () => {
    expect(putFields.AGENT_PUT_WRITABLE_FIELDS).toContain('followConfigOf')
    expect(putFields.agentPutOwnerFields({ followConfigOf: null })).toEqual(['followConfigOf'])
    expect(putFields.agentPutFollowedFields({ model: 'x', claudeMd: 'y', followConfigOf: null })).toEqual(['model'])
    for (const f of putFields.AGENT_PUT_FOLLOWED_FIELDS) expect(putFields.AGENT_PUT_WRITABLE_FIELDS).toContain(f)
  })
})

describe('DELETE /api/agents/<leader> with followers (BELA 6917, PROGI 6909 K4)', () => {
  async function del(name: string) {
    const req = Readable.from([]) as unknown as http.IncomingMessage
    req.headers = {}
    const out: { status: number; body: any } = { status: 0, body: null }
    const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
    const p = `/api/agents/${encodeURIComponent(name)}`
    const url = new URL(`http://127.0.0.1:3420${p}`)
    expect(await tryHandleAgents({ req, res, path: p, method: 'DELETE', url, auth: { kind: 'session' } } as any, join(PROJECT_ROOT, 'web'))).toBe(true)
    return out
  }

  it('a leader with followers is a 409 naming them; nothing is removed', async () => {
    write(F2, { followConfigOf: L })
    const r = await del(L)
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('has_followers')
    expect(r.body.followers.sort()).toEqual([F, F2].sort())
    expect(r.body.message).toContain('FOLLOWER')
    expect(existsSync(path(L))).toBe(true)
    expect(read(L)).toEqual(LEADER_CFG)
  })

  it('once following is off on every follower, the delete goes through', async () => {
    // The fixture leader carries a remote binding; the delete handler probes a
    // remote agent's run state over ssh. Make it a local agent first, so this
    // test never reaches out to a host (PROGI 6920: it used to wait 8 s on an
    // ssh timeout to "laptop").
    const { remoteHost: _h, remoteWorkdir: _w, ...localLeader } = LEADER_CFG
    void _h; void _w
    write(L, localLeader)
    expect(cfg.readAgentRemoteHost(L)).toBeNull()
    writeAgentFollowConfig(F, null)
    const r = await del(L)
    expect(r.status).toBe(200)
    expect(existsSync(join(AGENTS_BASE_DIR, L))).toBe(false)
    expect(cfg.readAgentModel(F)).toBe('claude-opus-5-5') // materialized before the leader went away
  })

  it('the dashboard delete button checks the answer and shows the refusal instead of "deleted"', () => {
    const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf-8')
    const i = app.indexOf("document.getElementById('deleteAgentBtn').onclick = async () => {")
    const block = app.slice(i, app.indexOf('\n  }\n', i))
    expect(block).toContain("const res = await fetch(`/api/agents/${encodeURIComponent(currentAgent.name)}`, { method: 'DELETE' })")
    const notOk = block.indexOf('if (!res.ok) {')
    expect(notOk).toBeGreaterThan(-1)
    expect(block.indexOf('return', notOk)).toBeLessThan(block.indexOf("showToast(t('agents.toast.deleted'))"))
  })
})

describe('watchdog reader: scripts/agent-launch-model.py', () => {
  const SCRIPT = join(PROJECT_ROOT, 'scripts', 'agent-launch-model.py')
  let root: string
  const mk = (n: string, c: unknown) => { mkdirSync(join(root, n), { recursive: true }); writeFileSync(join(root, n, 'agent-config.json'), typeof c === 'string' ? c : JSON.stringify(c)) }
  const run = (n: string) => spawnSync('python3', ['-I', SCRIPT, join(root, n)], { encoding: 'utf8' })
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'follow-wd-')) })

  it('plain agent: its own model; no model: empty (caller default)', () => {
    mk('a', { model: 'claude-sonnet-5-5' }); mk('b', {})
    expect(run('a')).toMatchObject({ status: 0, stdout: 'claude-sonnet-5-5\n' })
    expect(run('b')).toMatchObject({ status: 0, stdout: '\n' })
    rmSync(root, { recursive: true, force: true })
  })

  it('follower: the leader\'s model', () => {
    mk('lead', { model: 'claude-opus-5-5' }); mk('f', { followConfigOf: 'lead', model: 'claude-haiku-4-5-20251001' })
    expect(run('f')).toMatchObject({ status: 0, stdout: 'claude-opus-5-5\n' })
    rmSync(root, { recursive: true, force: true })
  })

  it('broken links exit 3 with a reason; an unreadable own config exits 1 (old fallback)', () => {
    mk('self', { followConfigOf: 'self' })
    mk('bad', { followConfigOf: '../x' })
    mk('gone', { followConfigOf: 'nobody' })
    mk('junk', { model: 'x' }); writeFileSync(join(root, 'junk', 'agent-config.json'), '{ no')
    mk('tojunk', { followConfigOf: 'junk' })
    mk('mid', { followConfigOf: 'gone' })
    mk('chain', { followConfigOf: 'mid' })
    for (const n of ['self', 'bad', 'gone', 'tojunk', 'chain']) {
      const r = run(n)
      expect(r.status, n).toBe(3)
      expect(r.stderr).toContain(`${n} follows`)
      expect(r.stdout).toBe('')
    }
    expect(run('junk').status).toBe(1)
    rmSync(root, { recursive: true, force: true })
  })

  it('watchdog.sh: rc 3 skips the launch, other failures keep the old read, empty means the old default', () => {
    const wd = readFileSync(join(PROJECT_ROOT, 'scripts', 'watchdog.sh'), 'utf-8')
    const i = wd.indexOf('MODEL="$(python3 "$INSTALL_DIR/scripts/agent-launch-model.py" "$AGENT_DIR" 2>>"$LOG")"')
    expect(i).toBeGreaterThan(-1)
    const block = wd.slice(i, i + 900)
    expect(block).toMatch(/if \[ "\$_model_rc" -eq 3 \]; then[\s\S]*?continue/)
    expect(block).toContain(`d.get('model','claude-haiku-4-5-20251001')`)
    expect(block).toContain('[ -n "$MODEL" ] || MODEL="claude-haiku-4-5-20251001"')
    // the launch command still uses $MODEL after it
    expect(wd.indexOf("--model '$MODEL'")).toBeGreaterThan(i)
  })
})

describe('single-agent bundle export ships the effective config (PROGI 6909 M2)', () => {
  it('a follower exports as an ordinary agent configured as it ran here', async () => {
    const { stageAgentForExport } = await import('../web/agent-bundle.js')
    const stage = mkdtempSync(join(tmpdir(), 'follow-bundle-'))
    try {
      stageAgentForExport(F, join(stage, 'agent'), false)
      const shipped = JSON.parse(readFileSync(join(stage, 'agent', 'agent-config.json'), 'utf-8'))
      expect(shipped.followConfigOf).toBeUndefined()
      expect(shipped).toMatchObject({ model: 'claude-opus-5-5', effortLevel: 'high', displayName: 'FOLLOWER' })
      expect(shipped.channelProvider).toBeUndefined()
      expect(read(F)).toEqual({ followConfigOf: L, displayName: 'FOLLOWER' }) // the source is untouched
      // a plain agent ships its file byte-for-byte
      stageAgentForExport(P, join(stage, 'plain'), false)
      expect(readFileSync(join(stage, 'plain', 'agent-config.json'), 'utf-8')).toBe(raw(P))
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })
})

describe('applyFollowerLock re-enables only what it disabled (PROGI 6909 K1)', () => {
  const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf-8')
  const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); const j = s.indexOf(b, i + a.length); return i < 0 || j < 0 ? '' : s.slice(i, j) }
  const code = between(app, 'const FOLLOW_LOCKED_CONTROL_IDS = [', "\ndocument.getElementById('followDetachBtn')")

  it('opening the main agent after a follower leaves the main agent\'s read-only controls disabled', () => {
    expect(code).not.toBe('')
    const els: Record<string, any> = {}
    const document = { getElementById: (id: string) => (els[id] ??= { id, disabled: false, hidden: false, textContent: '', dataset: {} as Record<string, string> }) }
    const t = (k: string) => k
    // eslint-disable-next-line no-new-func
    const applyFollowerLock = new Function('document', 't', code + '\nreturn applyFollowerLock')(document, t)
    const readOnly = (on: boolean) => { for (const id of ['editAgentModel', 'saveModelBtn']) document.getElementById(id).disabled = on }
    // openAgentDetail(follower): readonly(false), then lock
    readOnly(false); applyFollowerLock({ role: 'member', followsConfigOf: 'okoska' })
    expect(els.editAgentModel.disabled).toBe(true)
    // openMarveenDetail: the order the source uses
    const marveen = between(app, 'function openMarveenDetail', '\n}\n')
    // the call lines themselves (the comment above them names the function too)
    const unlockAt = marveen.indexOf('\n  applyFollowerLock(null)\n')
    const readOnlyAt = marveen.indexOf('\n  applyMarveenReadonlyMode(true)\n')
    expect(unlockAt).toBeGreaterThan(-1)
    expect(readOnlyAt).toBeGreaterThan(-1)
    const unlockFirst = unlockAt < readOnlyAt
    expect(unlockFirst).toBe(true)
    applyFollowerLock(null); readOnly(true)
    expect(els.editAgentModel.disabled).toBe(true)
    expect(els.saveModelBtn.disabled).toBe(true)
    // a plain agent afterwards: readonly(false) enables, nothing stays locked
    readOnly(false); applyFollowerLock({ role: 'member', followsConfigOf: null })
    expect(els.editAgentModel.disabled).toBe(false)
    expect(els.editAgentModel.dataset.followLocked).toBeUndefined()
  })
})

describe('structural wiring', () => {
  const src = (p: string) => readFileSync(join(PROJECT_ROOT, 'src', ...p.split('/')), 'utf-8')
  const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); const j = s.indexOf(b, i + a.length); return i < 0 || j < 0 ? '' : s.slice(i, j) }

  it('startAgentProcess refuses a broken link before the remote branch, and notes follower launches', () => {
    const start = between(src('web/agent-process.ts'), 'export async function startAgentProcess(', '\nexport ')
    const refusal = start.indexOf('const followRefusal = followStartRefusal(name)')
    expect(refusal).toBeGreaterThan(-1)
    expect(refusal).toBeLessThan(start.indexOf('startRemoteAgentProcess(name'))
    expect(start).toContain('noteFollowerLaunch(name,')
    expect(start.indexOf('noteFollowerLaunch(name,')).toBeGreaterThan(start.indexOf("if (isAgentRunning(name)) return { ok: false, error: 'Agent is already running' }"))
  })

  it('restartAgentProcess refuses a broken link BEFORE stopping the running session', () => {
    const restart = between(src('web/agent-process.ts'), 'export async function restartAgentProcess(', '\n}\n')
    const refusal = restart.indexOf('followStartRefusal(name)')
    expect(refusal).toBeGreaterThan(-1)
    expect(refusal).toBeLessThan(restart.indexOf('await stopAgentProcess(name)'))
  })

  it('stop->start paths outside restartAgentProcess refuse a broken link before the stop (PROGI 6909 K2)', () => {
    const mon = src('web/channel-monitor.ts')
    const cm = mon.indexOf("'Agent channel plugin down -- auto-restarting'")
    const cmRefusal = mon.lastIndexOf('const followRefusal = followStartRefusal(t.agentName!)', cm)
    expect(cmRefusal).toBeGreaterThan(-1)
    expect(cmRefusal).toBeLessThan(mon.indexOf('await stopAgentProcess(t.agentName!)', cmRefusal))
    const route = src('web/routes/agents.ts')
    for (const [refuse, stop] of [
      ['gcRestartRefused = gcWasRunning ? followStartRefusal(name) : null', "if (gcWasRunning && !gcRestartRefused) {\n          const stopRes = await stopAgentProcess(name)"],
      ['restartRefused = wasRunning ? followStartRefusal(name) : null', "if (wasRunning && !restartRefused) {\n        const stopRes = await stopAgentProcess(name)"],
    ]) {
      const a = route.indexOf(refuse)
      expect(a, refuse).toBeGreaterThan(-1)
      expect(route.indexOf(stop, a), stop).toBeGreaterThan(a)
    }
  })

  it('model fallback warns when a follower is at a limit and its leader is not running (PROGI 6909 K5)', () => {
    const check = between(src('web/model-fallback-runner.ts'), 'async function checkAgent(', '\n}\n')
    expect(check).toMatch(/if \(action\.kind === 'downgrade' && !leaderRunning\) \{\s*logger\.warn/)
  })

  it('model fallback leaves a follower alone before it writes any model', () => {
    const check = between(src('web/model-fallback-runner.ts'), 'async function checkAgent(', '\n}\n')
    const skip = check.indexOf('readAgentFollowTarget(name)')
    expect(skip).toBeGreaterThan(-1)
    expect(skip).toBeLessThan(check.indexOf('writeModelFor(name, action.model)'))
  })

  it('the web server maps FollowerConfigError to a 409', () => {
    const web = src('web.ts')
    expect(web).toMatch(/if \(err instanceof FollowerConfigError\) \{\s*json\(res, \{ error: err\.message, followsConfigOf: err\.leader \}, 409\)/)
  })

  it('the agent summary carries followsConfigOf / followError from the effective config', () => {
    const route = src('web/routes/agents.ts')
    expect(route).toContain('const configResolution = resolveAgentConfig(name)')
    expect(route).toContain('followsConfigOf: configResolution.followsConfigOf,')
    expect(route).not.toContain("JSON.parse(readFileOr(join(dir, 'agent-config.json'), '{}'))")
  })

  it('the dashboard locks the followed controls and offers turning following off', () => {
    const app = readFileSync(join(PROJECT_ROOT, 'web', 'app.js'), 'utf-8')
    const html = readFileSync(join(PROJECT_ROOT, 'web', 'index.html'), 'utf-8')
    expect(app).toContain('applyFollowerLock(currentAgent)')
    expect(app).toContain('applyFollowerLock(null)')
    expect(app).toContain("body: JSON.stringify({ followConfigOf: null })")
    expect(html).toContain('id="followConfigNote" hidden')
    expect(html).toContain('id="followDetachBtn"')
  })
})
