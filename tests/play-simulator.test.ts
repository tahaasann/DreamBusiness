import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs'
import path from 'path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clearPlayTokenCache, getPlayAccessToken } from '@/lib/play/auth'
import { listPlayReviews, replyToPlayReview } from '@/lib/play/client'
import { parseServiceAccount, type ServiceAccountKey } from '@/lib/play/service-account'
import { syncPlayApp } from '@/lib/play/sync'
import { createFakeDb } from './helpers/fake-db'

// The same Play code the app runs, over real HTTP, against tools/play-simulator.
const PORT = 4100 + (process.pid % 800)
const URL_BASE = `http://127.0.0.1:${PORT}`
const TOOL = path.resolve(import.meta.dirname, '../tools/play-simulator')
const PKG = 'com.example.pocketgarden'

let server: ChildProcess
let key: ServiceAccountKey
const control = (name: string, body: unknown) =>
    fetch(`${URL_BASE}/__sim/${name}`, { method: 'POST', body: JSON.stringify(body) })

beforeAll(async () => {
    process.env.PLAY_SIMULATOR_URL = URL_BASE
    server = spawn(process.execPath, [path.join(TOOL, 'server.mjs')], {
        env: { ...process.env, PLAY_SIM_PORT: String(PORT) },
        stdio: 'ignore',
    })
    for (let i = 0; i < 100; i++) {
        if (await fetch(`${URL_BASE}/__sim/state`).then((r) => r.ok, () => false)) break
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const parsed = parseServiceAccount(fs.readFileSync(path.join(TOOL, '.generated/service-account.json'), 'utf8'))
    if (!parsed.ok) throw new Error(parsed.problem)
    key = parsed.key
})
afterAll(() => {
    server?.kill()
    delete process.env.PLAY_SIMULATOR_URL
})
beforeEach(() => clearPlayTokenCache())

describe('Google Play flow against the simulator', () => {
    it('returns only production reviews with text from the last 7 days', async () => {
        const accessToken = await getPlayAccessToken(key)
        const { reviews } = await listPlayReviews(PKG, {}, { accessToken })
        const ids = reviews.map((review) => review.reviewId)
        expect(ids).toContain('gp:crash')
        expect(ids).not.toContain('gp:old')
        expect(ids).not.toContain('gp:beta')
        expect(ids).not.toContain('gp:notext')
    })

    it('publishes a reply that the next sync reads back', async () => {
        const accessToken = await getPlayAccessToken(key)
        await replyToPlayReview(PKG, 'gp:de', 'Danke, Version 4.2.1 behebt das.', { accessToken })
        const db = createFakeDb()
        await syncPlayApp(db.client as never, { id: 'a', user_id: 'u', package_name: PKG }, accessToken)
        const rows = db.find('app_reviews', 'upsert').flatMap((q) => q.values as Array<Record<string, unknown>>)
        expect(rows.find((row) => row.store_review_id === 'gp:de')).toMatchObject({
            status: 'replied',
            developer_reply_text: 'Danke, Version 4.2.1 behebt das.',
        })
    })

    it('stops using a token once Google rejects it and then reports the deleted key', async () => {
        const accessToken = await getPlayAccessToken(key)
        await control('key', { revoked: true })
        await expect(listPlayReviews(PKG, {}, { accessToken })).rejects.toMatchObject({ code: 'token_rejected' })
        await expect(getPlayAccessToken(key)).rejects.toMatchObject({ code: 'invalid_key' })
        await control('key', { revoked: false })
        await expect(getPlayAccessToken(key)).resolves.toMatch(/^ya29\.sim-/)
    })

    it('refuses the wrong package, missing permission and long replies like Google does', async () => {
        const accessToken = await getPlayAccessToken(key)
        await expect(listPlayReviews('com.example.nope', {}, { accessToken })).rejects.toMatchObject({ code: 'app_not_found' })
        await expect(replyToPlayReview(PKG, 'gp:tr', 'x'.repeat(351), { accessToken })).rejects.toMatchObject({ code: 'invalid_request' })
        await control('permission', { packageName: PKG, canReply: false })
        await expect(listPlayReviews(PKG, {}, { accessToken })).rejects.toMatchObject({ code: 'no_permission' })
        await control('permission', { packageName: PKG, canReply: true })
    })
})
