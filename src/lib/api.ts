import type { ApiErrorBody, ShareResponse, StoredShare } from '../../shared/api'
import type { AnalyzeResult, FormatChoice } from '../../shared/types'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code)
  }
}

async function fail(res: Response): Promise<never> {
  const data = (await res.json().catch(() => ({}))) as Partial<ApiErrorBody>
  throw new ApiError(res.status, data.error ?? 'error', data.message)
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!res.ok) await fail(res)
  return res.json()
}

export const analyzeRemote = (input: string, format: FormatChoice) => post<AnalyzeResult>('/api/analyze', { input, format })
export const createShare = (input: string, format: FormatChoice) => post<ShareResponse>('/api/share', { input, format })

export async function loadShare(id: string): Promise<StoredShare | null> {
  const res = await fetch(`/api/share/${encodeURIComponent(id)}`)
  if (res.status === 404) return null
  if (!res.ok) await fail(res)
  return res.json()
}
