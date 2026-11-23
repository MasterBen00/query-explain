import type { AnalyzeResult, FormatChoice } from './types'

export const SHARE_TTL_SECONDS = 30 * 24 * 60 * 60
export const SHARE_ID_RE = /^[A-Za-z0-9]{10}$/

export interface AnalyzeRequest {
  input: string
  format?: FormatChoice
}
export type AnalyzeResponse = AnalyzeResult

export interface ShareRequest {
  input: string
  format?: FormatChoice
}
export interface ShareResponse {
  id: string
  path: string
  expiresAt: number
}

export interface StoredShare {
  input: string
  format: FormatChoice
  createdAt: number
}

export interface ApiErrorBody {
  error: string
  message?: string
}
