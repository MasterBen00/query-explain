import { idFactory, makeNode, num } from '../node'
import { ParseError, type NodeFlag, type NodeKind, type PlanNode } from '../types'

export type ExplainRow = Record<string, string | null>

const ACCESS_KIND: Record<string, NodeKind> = {
  ALL: 'full-scan',
  index: 'index-scan',
}

/** Reads the grid / tab-separated / \G vertical output of a classic EXPLAIN into rows. */
export function readExplainRows(input: string): ExplainRow[] {
  const text = input.replace(/\r\n?/g, '\n')
  const lines = text.split('\n').map((l) => l.trimEnd())

  // Vertical (\G) output: "*************************** 1. row ***************************"
  if (lines.some((l) => /^\*+\s*\d+\. row\s*\*+$/.test(l.trim()))) {
    const rows: ExplainRow[] = []
    let cur: ExplainRow | null = null
    for (const l of lines) {
      if (/^\*+\s*\d+\. row\s*\*+$/.test(l.trim())) {
        cur = {}
        rows.push(cur)
        continue
      }
      const m = l.match(/^\s*([A-Za-z_]+):\s?(.*)$/)
      if (m && cur) cur[m[1].toLowerCase()] = cleanCell(m[2])
    }
    return rows
  }

  // Grid output: | id | select_type | ...
  const pipeLines = lines.filter((l) => /^\s*\|/.test(l))
  let header: string[] | null = null
  const rows: ExplainRow[] = []
  if (pipeLines.length) {
    for (const l of pipeLines) {
      const cells = l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      if (!header) {
        if (cells.some((c) => c.toLowerCase() === 'select_type')) header = cells.map((c) => c.toLowerCase())
        continue
      }
      if (cells.every((c, i) => c.toLowerCase() === header![i])) continue // repeated header
      rows.push(Object.fromEntries(header.map((h, i) => [h, cleanCell(cells[i] ?? '')])))
    }
    return rows
  }

  // Tab-separated (mysql -B / copied from a GUI grid).
  const tabbed = lines.filter((l) => l.includes('\t'))
  for (const l of tabbed) {
    const cells = l.split('\t').map((c) => c.trim())
    if (!header) {
      if (cells.some((c) => c.toLowerCase() === 'select_type')) header = cells.map((c) => c.toLowerCase())
      continue
    }
    rows.push(Object.fromEntries(header.map((h, i) => [h, cleanCell(cells[i] ?? '')])))
  }
  return rows
}

function cleanCell(v: string): string | null {
  const t = v.trim()
  return t === '' || t.toUpperCase() === 'NULL' ? null : t
}

export function looksLikeExplainTable(input: string): boolean {
  return /\bselect_type\b/i.test(input) && (/\|/.test(input) || /\t/.test(input) || /\d+\. row/.test(input))
}

/**
 * Builds a tree from classic EXPLAIN rows: one "Select #id" per id, its tables
 * joined left-to-right in a nested loop, derived/subquery/union tables wired to
 * the select that produces them.
 */
export function parseMysqlTable(input: string): { root: PlanNode } {
  const rows = readExplainRows(input)
  if (!rows.length) throw new ParseError('Could not find an EXPLAIN grid with a "select_type" header.')

  const nextId = idFactory('r')
  const selects = new Map<string, { node: PlanNode; tables: PlanNode[] }>()
  const order: string[] = []

  for (const row of rows) {
    const id = row.id ?? '?'
    if (!selects.has(id)) {
      const st = row.select_type ?? 'SIMPLE'
      const sel = makeNode(nextId(), { op: `Select #${id}`, kind: 'select', label: st, details: { id, select_type: st } })
      if (/DEPENDENT|UNCACHEABLE/i.test(st)) sel.flags.push('dependent')
      selects.set(id, { node: sel, tables: [] })
      order.push(id)
    }
    selects.get(id)!.tables.push(rowToNode(row, nextId()))
  }

  // Cumulative rows: each table is examined once per row produced by the tables before it.
  for (const { node, tables } of selects.values()) {
    let prefix = 1
    for (const t of tables) {
      const rows = t.rows ?? 1
      const filtered = num(t.details.filtered) ?? 100
      t.metric = rows * prefix
      t.details['est. rows examined (× earlier tables)'] = Math.round(t.metric)
      prefix = Math.max(1, prefix * rows * (filtered / 100))
      t.rowsOut = prefix
    }
    if (tables.length > 1) {
      const loop = makeNode(nextId(), {
        op: 'Nested loop',
        kind: 'join',
        label: tables.map((t) => t.table).filter(Boolean).join(' ⋈ '),
        children: tables,
      })
      node.children.push(loop)
    } else node.children.push(...tables)
  }

  // Wire <derivedN>, <subqueryN>, <unionA,B> placeholders to the selects that build them.
  const attached = new Set<string>()
  for (const id of order) {
    for (const t of selects.get(id)!.tables) {
      const m = t.table?.match(/^<(derived|subquery|materialized|union)([\d,]+)>$/)
      if (!m) continue
      for (const ref of m[2].split(',')) {
        const target = selects.get(ref)
        // Skip self-references and anything that would close a cycle (malformed pastes).
        if (target && ref !== id && !attached.has(ref) && !contains(target.node, selects.get(id)!.node)) {
          t.children.push(target.node)
          attached.add(ref)
        }
      }
    }
  }

  const top = order.filter((id) => !attached.has(id))
  if (!top.length) top.push(order[0])
  const first = selects.get(top[0])!.node
  // Remaining selects (subqueries in WHERE / SELECT list) hang off the first one.
  for (const id of top.slice(1)) first.children.push(selects.get(id)!.node)
  return { root: first }
}

function contains(root: PlanNode, target: PlanNode): boolean {
  if (root === target) return true
  return root.children.some((c) => contains(c, target))
}

function rowToNode(row: ExplainRow, id: string): PlanNode {
  const type = row.type ?? undefined
  const extra = row.extra ?? ''
  const flags: NodeFlag[] = []
  if (/Using filesort/i.test(extra)) flags.push('filesort')
  if (/Using temporary/i.test(extra)) flags.push('temporary')
  if (/Using join buffer/i.test(extra)) flags.push('join-buffer')
  if (/Using index(?! condition)(?! for)/i.test(extra)) flags.push('using-index')
  if (type === 'eq_ref' || type === 'const' || type === 'system') flags.push('single-row')

  const kind: NodeKind = type ? (ACCESS_KIND[type] ?? 'index-lookup') : 'other'
  const node = makeNode(id, {
    op: type === 'ALL' ? 'Full table scan' : type === 'index' ? 'Full index scan' : type ? `Access: ${type}` : 'No table',
    kind,
    table: row.table ?? undefined,
    index: row.key ?? undefined,
    accessType: type,
    possibleKeys: row.possible_keys ? row.possible_keys.split(',').map((s) => s.trim()) : undefined,
    rows: num(row.rows ?? undefined),
    label: extra || undefined,
    flags,
    details: { ...row },
  })
  return node
}
