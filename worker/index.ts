import { Hono } from 'hono'
import { analyze, MAX_INPUT_BYTES } from '../shared/analyze'
import { SHARE_ID_RE, SHARE_TTL_SECONDS, type ShareResponse, type StoredShare } from '../shared/api'
import { ParseError, type FormatChoice } from '../shared/types'

type AppEnv = { Bindings: Env }

const FORMATS: FormatChoice[] = ['auto', 'mysql-json', 'mysql-tree', 'mysql-table', 'pg-text', 'pg-json', 'es-dsl', 'es-profile']
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** 10 random base62 chars (~59 bits). Rejection sampling keeps it unbiased. */
function newId(): string {
  let id = ''
  while (id.length < 10) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && id.length < 10) id += ALPHABET[b % 62]
    }
  }
  return id
}

/** Reads {input, format} from a JSON body, enforcing the size limit before parsing. */
async function readBody(req: Request): Promise<{ input: string; format: FormatChoice } | { error: string; status: 400 | 413 }> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  // JSON escaping can inflate the text a bit, so allow some headroom over the raw-input limit.
  if (declared > MAX_INPUT_BYTES * 2) return { error: 'too_large', status: 413 }
  const raw = await req.text()
  if (raw.length > MAX_INPUT_BYTES * 2) return { error: 'too_large', status: 413 }
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return { error: 'bad_json', status: 400 }
  }
  const b = body as { input?: unknown; format?: unknown }
  if (typeof b?.input !== 'string' || !b.input.trim()) return { error: 'missing_input', status: 400 }
  if (new TextEncoder().encode(b.input).length > MAX_INPUT_BYTES) return { error: 'too_large', status: 413 }
  const format = (b.format ?? 'auto') as FormatChoice
  if (!FORMATS.includes(format)) return { error: 'bad_format', status: 400 }
  return { input: b.input, format }
}

const app = new Hono<AppEnv>().basePath('/api')

app.use('*', async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
  c.header('X-Content-Type-Options', 'nosniff')
})

/** Parse + run the warning rules. Same code the browser runs locally. */
app.post('/analyze', async (c) => {
  const body = await readBody(c.req.raw)
  if ('error' in body) return c.json({ error: body.error }, body.status)
  try {
    return c.json(analyze(body.input, body.format))
  } catch (err) {
    if (err instanceof ParseError) return c.json({ error: 'parse_error', message: err.message }, 422)
    throw err
  }
})

/** Store the pasted input (not the result) for 30 days and return a short id. */
app.post('/share', async (c) => {
  const ip = c.req.header('cf-connecting-ip') ?? 'local'
  const { success } = await c.env.SHARE_LIMITER.limit({ key: ip })
  if (!success) return c.json({ error: 'rate_limited' }, 429)

  const body = await readBody(c.req.raw)
  if ('error' in body) return c.json({ error: body.error }, body.status)
  // Only share things that actually parse, so links never point at junk.
  try {
    analyze(body.input, body.format)
  } catch (err) {
    if (err instanceof ParseError) return c.json({ error: 'parse_error', message: err.message }, 422)
    throw err
  }

  const id = newId()
  const stored: StoredShare = { input: body.input, format: body.format, createdAt: Date.now() }
  await c.env.SHARES.put(`s:${id}`, JSON.stringify(stored), { expirationTtl: SHARE_TTL_SECONDS })
  const res: ShareResponse = { id, path: `/s/${id}`, expiresAt: stored.createdAt + SHARE_TTL_SECONDS * 1000 }
  return c.json(res, 201)
})

app.get('/share/:id', async (c) => {
  const id = c.req.param('id')
  if (!SHARE_ID_RE.test(id)) return c.json({ error: 'not_found' }, 404)
  const raw = await c.env.SHARES.get(`s:${id}`)
  if (!raw) return c.json({ error: 'not_found' }, 404)
  return c.body(raw, 200, { 'Content-Type': 'application/json' })
})

app.notFound((c) => c.json({ error: 'not_found' }, 404))
app.onError((err, c) => {
  console.error(err)
  return c.json({ error: 'internal' }, 500)
})

export default app satisfies ExportedHandler<Env>
