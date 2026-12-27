/**
 * Table extraction for ECE Research Reader (round 3, task 2).
 *
 * The rule is accuracy before completeness: a table is reconstructed only when
 * the source carries enough layout information (PDF text coordinates, DOCX
 * table XML, Markdown/tab delimiters). When the layout is lost, the table is
 * returned as `unreadable` with a raw preview, never as guessed cells.
 *
 * PDF cell reconstruction is heuristic. It is good for text-layer, single-column
 * tables with aligned columns; it cannot guarantee merged cells, cross-page
 * tables, multi-column pages, CID fonts or scanned PDFs.
 */

import { estimateTextWidth, extractDocument } from './extract.js'

const CAPTION_RE = /^\s*(表|Table)\s*([0-9]+(?:[.．\-][0-9]+)?[A-Za-z]?)\s*[.．:：]?\s*(.*)$/i
// Same shape as CAPTION_RE, but also accepts full-width digits so the original
// (un-normalized) caption text can still be recovered after a normalized match.
const CAPTION_RE_ORIGINAL = /^\s*(表|Table)\s*([0-9０-９]+(?:[.．\-][0-9０-９]+)?[A-Za-z]?)\s*[.．:：]?\s*(.*)$/i
// NFKC normalization for MATCHING ONLY. Callers must never write the result back
// to runs, cells, captions or output; original text stays exactly as extracted.
function normalizeForMatch(text) {
  return String(text ?? '').normalize('NFKC')
}
const NOTE_RE = /^\s*(注|Notes?|∗|†|‡|p\s*[<>=]|CI\b|95%\s*CI|χ²|CFI|RMSEA|SRMR)/
const PAGE_MARK_RE = /^=====\s*原文第\s*\d+\s*页\s*=====$/

export async function extractTables(inputPath, options = {}) {
  const doc = await extractDocument(inputPath, { layout: true })
  return collectTables(doc, options)
}

export function collectTables(doc, options = {}) {
  const from = Math.max(1, Number(options.pageFrom) || 1)
  const to = Math.min(doc.pageCount, Number(options.pageTo) || doc.pageCount)
  const tables = []

  if (Array.isArray(doc.tables) && doc.tables.length) {
    for (const table of doc.tables) tables.push(normalizeDocxTable(table, doc))
  } else if (doc.kind === 'pdf' && doc.pages.some(page => page.runs?.length)) {
    for (const page of doc.pages) {
      if (page.index < from || page.index > to) continue
      tables.push(...detectPdfTables(page, doc))
    }
  } else {
    for (const page of doc.pages) {
      if (page.index < from || page.index > to) continue
      tables.push(...detectTextTables(page, doc))
    }
  }

  for (const table of tables) {
    table.bodyRefs = findBodyReferences(doc, table.label)
    if (table.status !== 'parsed') {
      table.warnings = unique([...table.warnings, '视觉核查：请打开原 PDF 对应页截图逐格核对；本工具不读取页面图像。'])
    }
  }
  return { path: doc.path, tables, pageFrom: from, pageTo: to, kind: doc.kind, pageCount: doc.pageCount, warnings: doc.warnings || [] }
}

/* ------------------------------------------------------------ PDF layout */

function detectPdfTables(page, doc) {
  const lines = buildLines(page.runs || [])
  if (!lines.length) return []
  const blocks = []
  let current = null
  let pending = []

  const flush = () => {
    if (current && current.rows.filter(isTableRow).length >= 2) {
      blocks.push({ ...current, rows: [...current.rows] })
    }
    current = null
    pending = []
  }

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (isCaptionLine(line)) {
      // A new caption always ends the previous table block and is not a data row.
      flush()
      continue
    }
    const candidate = isTableRow(line)
    if (!current) {
      if (candidate) current = { rows: [line], startIndex: index, top: line.y, bottom: line.y }
      continue
    }
    if (candidate) {
      if (pending.length) {
        // All pending lines must be soft table context (header/group rows) and
        // each vertical step must stay within one row spacing.
        let chainOk = pending.length <= 2
        let prev = current.rows[current.rows.length - 1]
        for (const row of pending) {
          const gap = prev.y - row.y
          if (!(gap > 0 && gap <= 20) || !isSoftContinuation(row, current)) chainOk = false
          prev = row
        }
        if (chainOk) {
          const lastGap = prev.y - line.y
          if (!(lastGap > 0 && lastGap <= 20)) chainOk = false
        }
        if (chainOk) {
          current.rows.push(...pending)
          pending = []
        } else {
          flush()
          current = { rows: [line], startIndex: index, top: line.y, bottom: line.y }
          continue
        }
      }
      const last = current.rows[current.rows.length - 1]
      const gap = last.y - line.y
      if (gap > 0 && gap <= 34) {
        current.rows.push(line)
        current.bottom = line.y
      } else {
        flush()
        current = { rows: [line], startIndex: index, top: line.y, bottom: line.y }
      }
    } else if (pending.length < 2 && isSoftContinuation(line, current)) {
      const last = pending.length ? pending[pending.length - 1] : current.rows[current.rows.length - 1]
      const gap = last.y - line.y
      if (gap > 0 && gap <= 20) pending.push(line)
      else flush()
    } else {
      flush()
    }
  }
  flush()

  const tables = []
  for (const block of blocks) {
    if (block.rows.length < 2) continue
    // Up to two header/group rows may sit directly above the first data row.
    const pre = []
    let aboveIndex = block.startIndex - 1
    while (pre.length < 2 && aboveIndex >= 0) {
      const above = lines[aboveIndex]
      const gap = above.y - block.top
      if (!(gap > 0 && gap <= 30)) break
      if (!above.segs.length || isTableRow(above) || isCaptionLine(above)) break
      if (!isSoftContinuation(above, block)) break
      pre.unshift(above)
      block.top = above.y
      aboveIndex--
    }
    if (pre.length) block.rows.unshift(...pre)
    // Obvious non-table content (front matter, body paragraphs, references) is
    // dropped only when the block has no caption at all.
    const nearbyCaption = findCaption(block, page) || findCaption(block, page, 250)
    if (!nearbyCaption && isLikelyNonTableBlock(block, page)) continue
    // Blocks whose numeric evidence depends on NFKC (full-width digits) need a
    // real caption above them. Blocks that already qualify on ASCII digits keep
    // the previous behaviour unchanged.
    const asciiRows = block.rows.filter(isAsciiNumericRow).length
    let caption
    if (asciiRows < 2) {
      // No caption above, no table: NFKC alone must never create a table.
      caption = findCaption(block, page)
      if (!caption) {
        // A multi-row continuation fragment may sit further below its caption;
        // require both a real caption within 250pt and a continuous row block.
        if (block.rows.length < 5) continue
        caption = findCaption(block, page, 250)
        if (!caption) continue
      }
    }
    const table = buildPdfTable(block, page, doc, tables.length + 1, caption)
    if (table) tables.push(table)
  }

  markSideBySide(tables)
  return tables
}

function lowerQuartile(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) * 0.25)]
}

function clampUnit(value, fallback) {
  return Number.isFinite(value) && value >= 1 && value <= 40 ? value : fallback
}

/**
 * Collect per-character advances from adjacent same-line runs.
 * CJK/full-width and Latin runs are kept separate because one page can mix a
 * 10pt body font with a 5pt table font. Distances that look like column gaps
 * (advance outside 2..20pt) are discarded rather than treated as glyph width.
 */
function collectAdvances(lines) {
  const cjk = []
  const latin = []
  for (const line of lines) {
    const runs = [...line.runs].sort((a, b) => a.x - b.x)
    for (let i = 0; i + 1 < runs.length; i++) {
      const text = String(runs[i].text || '')
      if (!text || text.length > 20 || /\s/.test(text)) continue
      const advance = (runs[i + 1].x - runs[i].x) / text.length
      if (/^[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+$/.test(text)) {
        if (advance >= 4 && advance <= 20) cjk.push(advance)
      } else if (/^[\x20-\x7e]+$/.test(text)) {
        // Latin per-character advance is ~3-6pt; larger values are column gaps.
        if (advance >= 2 && advance <= 8) latin.push(advance)
      }
    }
  }
  return { cjk, latin }
}

/** Width of `text` using separate advances for full-width and Latin characters. */
function textWidthWithAdvances(text, cjkUnit, latinUnit) {
  let width = 0
  for (const char of String(text || '')) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char)) width += cjkUnit
    else if (char === ' ') width += latinUnit * 0.28
    else width += latinUnit
  }
  return width
}

function buildLines(runs) {
  const sorted = runs
    .filter(run => String(run.text || '').trim())
    .sort((a, b) => b.y - a.y || a.x - b.x)
  const lines = []
  for (const run of sorted) {
    let line = lines.find(item => Math.abs(item.y - run.y) <= 3)
    if (!line) {
      line = { y: run.y, runs: [] }
      lines.push(line)
    }
    line.runs.push(run)
  }
  // Character width comes from run geometry, not from run.size (often 1/2.83).
  // Each line may use a smaller table font than the body text on the same page.
  const pageAdv = collectAdvances(lines)
  let pageCjk = clampUnit(lowerQuartile(pageAdv.cjk), null)
  let pageLatin = clampUnit(lowerQuartile(pageAdv.latin), null)
  if (pageCjk === null) pageCjk = pageLatin !== null ? clampUnit(pageLatin / 0.52, 10) : 10
  if (pageLatin === null) pageLatin = clampUnit(pageCjk * 0.52, 5.2)
  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x)
    const own = collectAdvances([line])
    const cjkUnit = own.cjk.length >= 3 ? clampUnit(lowerQuartile(own.cjk), pageCjk) : pageCjk
    const latinUnit = own.latin.length >= 3 ? clampUnit(lowerQuartile(own.latin), pageLatin) : pageLatin
    const mergeGap = Math.max(1, Math.min(3, Math.min(cjkUnit, latinUnit) * 0.25))
    const segs = []
    for (const run of line.runs) {
      const last = segs[segs.length - 1]
      const gap = last ? run.x - (last.x + textWidthWithAdvances(last.text, cjkUnit, latinUnit)) : Infinity
      if (last && gap < mergeGap) last.text += run.text
      else segs.push({ x: run.x, y: run.y, size: run.size, text: run.text })
    }
    line.segs = segs
      .map(seg => ({ ...seg, text: String(seg.text).trim() }))
      .filter(seg => seg.text)
  }
  return lines.filter(line => line.segs.length).sort((a, b) => b.y - a.y)
}

function isTableRow(line) {
  if (!line || line.segs.length < 3) return false
  const numeric = line.segs.filter(seg => looksNumeric(seg.text)).length
  return numeric >= 2
}

function blockBounds(block) {
  const xs = block.rows.flatMap(row => row.segs.map(seg => seg.x))
  return { xMin: Math.min(...xs), xMax: Math.max(...xs) }
}

/**
 * A non-table line that may still belong to the current table block: a header
 * row, a group label, or a wrapped caption continuation. It is only accepted
 * inside detectPdfTables' short pending window and never counted as a data row.
 */
function isCaptionLine(line) {
  if (!line || !line.segs.length) return false
  const text = line.segs.map(seg => seg.text).join(' ').trim()
  return CAPTION_RE.test(normalizeForMatch(text)) || /^\s*表\s*[0-9０-９]/.test(text)
}

function isSoftContinuation(line, block) {
  if (!line || !line.segs.length || !block || !block.rows.length) return false
  const text = line.segs.map(seg => seg.text).join(' ').trim()
  if (!text || text.length > 30) return false
  if (line.segs.length > 5) return false
  if (isCaptionLine(line)) return false
  if (/[。！？；：，、]/.test(text)) return false
  if (/^(注|Note|Notes|参考文献|References|Tab\.|TABLE)\b/i.test(text)) return false
  const bounds = blockBounds(block)
  const xs = line.segs.map(seg => seg.x)
  const inRange = xs.filter(x => x >= bounds.xMin - 25 && x <= bounds.xMax + 25).length
  if (inRange / xs.length < 0.6) return false
  // Long single-segment body text starting at the block's left edge is not table context.
  if (line.segs.length <= 1 && text.length > 30 && xs[0] < bounds.xMin + 15) return false
  return true
}

function cellText(cells) {
  return cells.map(cell => String(cell || '').trim()).filter(Boolean).join(' ').trim()
}

function nonEmptyCells(cells) {
  return cells.filter(cell => String(cell || '').trim()).length
}

/**
 * Split a table block into header / group / data / annotation / fragment rows.
 * The classification is based on position (above the first data row), cell
 * occupancy and generic annotation markers; no paper-specific rules.
 */
/**
 * Reject blocks that are clearly front matter, running text or a reference
 * list. Only called for blocks without any nearby caption, so captioned tables
 * (including text tables) are never filtered here.
 */
function isLikelyNonTableBlock(block, page) {
  const text = block.rows.map(row => row.segs.map(seg => seg.text).join(' ')).join('\n')
  if (!text.trim()) return false
  if (page.index === 1) return true
  if (/(https?:\/\/|\[J\]|［|］|参考文献|References|DOI)/i.test(text)) return true
  // Citation page ranges such as "225－232．" are not table content.
  if (/\d+\s*[－—–-]\s*\d+\s*[．.]/.test(text)) return true
  const sentenceEnders = (text.match(/[。；]/g) || []).length
  if (sentenceEnders >= 2) return true
  if (!/[。；]/.test(text) && (text.match(/，/g) || []).length >= 4) return true
  return false
}

function classifyTableRows(block, rows, columns, tolerance) {
  const result = { header: [], group: [], data: [], annotation: [], fragment: [], unknown: [] }
  const firstData = rows.findIndex((row, i) => isTableRow(block.rows[i]) && nonEmptyCells(row.cells) >= 2)
  // Blocks with empty rows are irregular/merged layouts; keep their row labels
  // as data rows rather than dropping them as group headers.
  const hasEmptyRow = rows.some(row => !cellText(row.cells))
  for (let index = 0; index < rows.length; index++) {
    const line = block.rows[index]
    const cells = rows[index].cells
    const text = cellText(cells)
    const filled = nonEmptyCells(cells)
    let kind
    if (!text) kind = 'unknown'
    else if (/^\s*(注\s*[:：]?|注意\s*[:：]?|Note|Notes|Tab\.|TABLE|参考文献|References)\b/i.test(text)) kind = 'annotation'
    else if (filled <= 1 && text.length === 1) kind = 'fragment'
    else if (!hasEmptyRow && firstData >= 0 && index < firstData && filled <= 1 && text.length > 3) kind = 'group'
    else if (firstData >= 0 && index < firstData) kind = 'header'
    else if (!hasEmptyRow && filled <= 1) kind = 'group'
    else if (isTableRow(line) && filled >= 2) kind = 'data'
    else kind = 'unknown'
    result[kind].push({ index, text, cells })
  }
  // If group labels dominate the block, the layout is likely irregular (merged
  // label rows are real rows in these tables); keep them as data rows.
  const structured = result.data.length + result.group.length
  if (structured && result.data.length < structured * 0.7) {
    result.data = [...result.data, ...result.group].sort((a, b) => a.index - b.index)
    result.group = []
  }
  // A one-letter fragment directly under a data cell can be appended back.
  for (const fragment of result.fragment) {
    const previousIndex = fragment.index - 1
    const previous = rows[previousIndex]
    if (!previous || !/^[A-Za-z]$/.test(fragment.text)) {
      fragment.mergedInto = null
      continue
    }
    const seg = block.rows[fragment.index].segs[0]
    if (!seg) {
      fragment.mergedInto = null
      continue
    }
    const column = nearestColumn(seg.x, columns)
    if (column >= 0 && Math.abs(seg.x - columns[column]) <= tolerance && previous.cells[column]) {
      previous.cells[column] = `${previous.cells[column]} ${fragment.text}`.trim()
      fragment.mergedInto = previousIndex
    } else {
      fragment.mergedInto = null
    }
  }
  return result
}

function buildPdfTable(block, page, doc, index, providedCaption) {
  const dataRows = block.rows.filter(isTableRow)
  const numericXs = []
  for (const row of dataRows) {
    for (const seg of row.segs) if (looksNumeric(seg.text)) numericXs.push(seg.x)
  }
  if (numericXs.length < 4) return null
  let columns = clusterPositions(numericXs, 24)
  if (columns.length < 2) return null

  const firstRow = block.rows[0]
  const headerCandidate = firstRow && !isTableRow(firstRow) && firstRow.segs.filter(seg => !looksNumeric(seg.text)).length >= 2
  const dataStart = headerCandidate ? 1 : 0

  const labelXs = block.rows
    .slice(dataStart)
    .map(row => row.segs[0]?.x)
    .filter(x => Number.isFinite(x) && x < columns[0] - 18)
  const hasLabel = labelXs.length >= Math.max(2, (block.rows.length - dataStart) * 0.6)
  if (hasLabel) columns = [clusterPositions(labelXs, 22)[0], ...columns]
  if (columns.length < 3) return null

  const spacing = medianGap(columns)
  const tolerance = Math.max(12, Math.min(30, spacing * 0.45))
  const warnings = []
  const rows = []
  let unmapped = 0
  let merged = false

  for (let rowIndex = 0; rowIndex < block.rows.length; rowIndex++) {
    const line = block.rows[rowIndex]
    const cells = columns.map(() => '')
    for (const seg of line.segs) {
      const column = nearestColumn(seg.x, columns)
      if (column < 0 || Math.abs(seg.x - columns[column]) > tolerance) {
        unmapped++
        continue
      }
      cells[column] = cells[column] ? `${cells[column]} ${seg.text}` : seg.text
    }
    for (const seg of line.segs) {
      const column = nearestColumn(seg.x, columns)
      if (column >= 0 && column + 1 < columns.length) {
        const rightEdge = seg.x + estimateTextWidth(seg.text, seg.size)
        if (rightEdge > columns[column + 1] + 12) merged = true
      }
    }
    if (rowIndex === 0 && headerCandidate) {
      rows.push({ header: '', cells, isHeader: true })
    } else {
      const header = cells[0] || `行${rows.filter(row => !row.isHeader).length + 1}`
      rows.push({ header, cells, isHeader: false })
    }
  }

  const classified = classifyTableRows(block, rows, columns, tolerance)
  const headerRow = classified.header.length ? classified.header[classified.header.length - 1] : null
  const columnsNamed = headerRow
    ? headerRow.cells.map((cell, position) => cell || (position === 0 && hasLabel ? '行变量' : `列${position + 1}`))
    : columns.map((_, position) => (position === 0 && hasLabel ? '行变量' : `列${position + 1}`))
  const dataRowsOut = classified.data.map((row, position) => {
    const header = row.cells[0] || `行${position + 1}`
    return { header, cells: row.cells.slice(hasLabel ? 1 : 0) }
  })
  const headerRows = classified.header.map(row => ({ text: row.text, cells: row.cells }))
  const groupRows = classified.group.map(row => ({ text: row.text, cells: row.cells }))
  const annotationRows = classified.annotation.map(row => ({ text: row.text }))
  const fragmentRows = classified.fragment.map(row => ({ text: row.text, mergedInto: row.mergedInto ?? null }))
  const unknownRows = classified.unknown.map(row => ({ text: row.text, cells: row.cells }))
  const mapped = dataRowsOut.length * Math.max(1, columns.length - 1)
  const totalCells = Math.max(1, dataRowsOut.length * columns.length)
  const ratio = 1 - unmapped / Math.max(1, totalCells)

  const caption = providedCaption !== undefined ? providedCaption : findCaption(block, page)
  const footnotes = findFootnotes(block, page)
  if (!footnotes.length) warnings.push('未识别到表格脚注或统计符号注释（如 * p<.05）；引用显著性前请核对原表。')
  if (merged) warnings.push('疑似存在合并单元格或跨列文本，已按最近列放置，可能错位。')
  if (block.bottom < 90) warnings.push('表格接近页底，可能跨页；请核对下一页续表。')
  if ((doc.warnings || []).some(item => /字体编码|乱码|扫描|CID/.test(item))) {
    warnings.push('原文提取曾提示字体编码/扫描问题，表格单元格可能缺字或错字。')
  }
  if (unmapped) warnings.push(`有 ${unmapped} 个文本片段未能对齐到任何列，已在单元格中留空。`)

  let status = 'parsed'
  let confidence = 'high'
  if (!caption) {
    confidence = 'medium'
    warnings.push('未找到“表 N / Table N”题注，表号与表题待人工确认。')
  }
  if (ratio < 0.85 || merged || block.bottom < 90) {
    status = 'partial'
    confidence = 'medium'
  }
  if (ratio < 0.6) {
    status = 'partial'
    confidence = 'low'
  }

  const allXs = block.rows.flatMap(row => row.segs.map(seg => seg.x))
  return {
    id: `T${index}`,
    label: caption ? `表 ${caption.number}` : `未编号表格 ${index}`,
    bbox: {
      top: block.top,
      bottom: block.bottom,
      xMin: Math.min(...allXs),
      xMax: Math.max(...allXs),
    },
    title: caption ? caption.title : '',
    page: page.index,
    location: `第 ${page.index} 页（PDF 页序）`,
    method: 'pdf-layout',
    status,
    confidence,
    columns: columnsNamed,
    rows: dataRowsOut,
    headerRows,
    groupRows,
    annotationRows,
    fragmentRows,
    unknownRows,
    footnotes,
    warnings,
    rawPreview: block.rows.map(row => row.segs.map(seg => seg.text).join(' | ')).slice(0, 25),
    mappingRatio: Math.round(ratio * 100) / 100,
  }
}

function findCaption(block, page, maxDistance = 140) {
  const runs = page.runs || []
  const lines = buildLines(runs)
  const above = lines
    .filter(line => line.y > block.top - 2 && line.y <= block.top + maxDistance)
    .sort((a, b) => a.y - b.y)
  for (const line of above) {
    const text = line.segs.map(seg => seg.text).join(' ').trim()
    const match = normalizeForMatch(text).match(CAPTION_RE)
    if (match) {
      const original = text.match(CAPTION_RE_ORIGINAL)
      let title = ((original ? original[3] : match[3]) || '').trim()
      if (!title) {
        const next = lines.find(item => Math.abs(item.y - (line.y - 18)) <= 12 && item !== line)
        if (next) {
          const candidate = next.segs.map(seg => seg.text).join(' ').trim()
          if (candidate && candidate.length <= 120 && !CAPTION_RE.test(normalizeForMatch(candidate))) title = candidate
        }
      }
      return { number: original ? original[2] : match[2], title }
    }
  }
  return null
}

function findFootnotes(block, page) {
  const lines = buildLines(page.runs || [])
  const below = lines
    .filter(line => line.y < block.bottom + 2 && line.y >= block.bottom - 110)
    .sort((a, b) => b.y - a.y)
  const notes = []
  for (const line of below) {
    const text = line.segs.map(seg => seg.text).join(' ').trim()
    if (NOTE_RE.test(text) && text.length <= 200) notes.push(text)
    if (notes.length >= 6) break
  }
  return notes
}

/* ----------------------------------------------------------- text tables */

export function detectTextTables(page, doc) {
  const lines = page.text.split('\n')
  const tables = []
  for (let index = 0; index < lines.length; index++) {
    let match = lines[index].trim().match(CAPTION_RE)
    let splitCaption = false
    if (!match && /^(表|Table)$/i.test(lines[index].trim())) {
      // Vertical/typeset captions can put “表” and “2” dozens of lines apart.
      const offset = lines.slice(index + 1, index + 81).findIndex(line => /^\d{1,2}$/.test(line.trim()))
      if (offset >= 0) {
        const number = lines[index + 1 + offset].trim()
        match = [lines[index], '表', number, '']
        splitCaption = true
      }
    }
    if (!match) continue
    const start = index
    let end = lines.length
    for (let next = index + 1; next < lines.length; next++) {
      const candidate = lines[next].trim()
      if (CAPTION_RE.test(candidate) || PAGE_MARK_RE.test(candidate)) {
        end = next
        break
      }
    }
    const block = lines.slice(start + 1, end).filter(line => line.trim())
    if (!block.length) continue
    const pipe = parsePipeTable(block)
    const tabbed = pipe ? null : parseTabTable(block)
    const numericLines = block.filter(line => /^[\s\d.,%<>∗*†‡()（）\-−–—]+$/.test(line) && /\d/.test(line)).length
    const label = `表 ${match[2]}`
    const title = (match[3] || '').trim()
    const captionWarning = splitCaption ? ['表号由竖排“表”+数字推断，需回原页核对题注。'] : []
    const base = {
      id: `T${tables.length + 1}`,
      label,
      title,
      page: page.index,
      location: `第 ${page.index} 页（文本页序）`,
      method: 'text',
      footnotes: [],
      warnings: captionWarning,
      bodyRefs: [],
    }

    if (pipe) {
      tables.push({
        ...base,
        status: 'partial',
        confidence: 'medium',
        columns: pipe.columns,
        rows: pipe.rows,
        warnings: [...captionWarning, '表格由 Markdown 竖线分隔符识别；列宽与合并单元格无法从纯文本确认。'],
        rawPreview: block.slice(0, 20),
      })
    } else if (tabbed) {
      tables.push({
        ...base,
        status: 'partial',
        confidence: 'medium',
        columns: tabbed.columns,
        rows: tabbed.rows,
        warnings: [...captionWarning, '表格由制表符分隔识别；列含义需回原文确认。'],
        rawPreview: block.slice(0, 20),
      })
    } else if (numericLines >= 2 || block.filter(line => /\d/.test(line)).length >= 4 || splitCaption) {
      tables.push({
        ...base,
        status: 'unreadable',
        confidence: 'low',
        columns: [],
        rows: [],
        warnings: [
          ...captionWarning,
          '连续文本已丢失行列坐标，无法可靠还原单元格；不得把数字流按顺序猜成表格。',
          '请打开原 PDF 对应页面截图，按行标题与列标题逐格核对。',
          ...(block.some(line => /\d/.test(line)) ? [] : ['题注后未发现数字，表格数据可能跨页；请同时核对下一页。']),
        ],
        rawPreview: block.slice(0, 40),
        numericLineCount: numericLines,
      })
    }
    index = Math.max(index, end - 1)
  }
  return tables
}

function parsePipeTable(lines) {
  const rows = lines
    .filter(line => line.trim().startsWith('|'))
    .map(line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim()))
  if (rows.length < 3) return null
  const separator = rows.findIndex(row => row.every(cell => /^:?-{2,}:?$/.test(cell)))
  if (separator < 1) return null
  const columns = rows[0]
  const body = rows.slice(separator + 1).map(row => ({
    header: row[0] || '',
    cells: row.slice(1),
  }))
  return { columns, rows: body }
}

function parseTabTable(lines) {
  const rows = lines
    .filter(line => (line.match(/\t/g) || []).length >= 2)
    .map(line => line.split('\t').map(cell => cell.trim()))
  if (rows.length < 3) return null
  return {
    columns: rows[0],
    rows: rows.slice(1).map(row => ({ header: row[0] || '', cells: row.slice(1) })),
  }
}

/* ---------------------------------------------------------------- DOCX */

function normalizeDocxTable(table, doc) {
  const warnings = [...(table.warnings || [])]
  if (!table.title) warnings.push('未识别到表题，表号与表题待人工确认。')
  return {
    ...table,
    location: table.location || 'Word 文档（无固定页码）',
    footnotes: table.footnotes || [],
    warnings,
    bodyRefs: findBodyReferences(doc, table.label),
  }
}

/* ------------------------------------------------------------- helpers */

function looksNumeric(text) {
  // Normalize a copy only: full-width digits must be recognized without ever
  // replacing the original cell text.
  const value = normalizeForMatch(text).trim()
  if (!value || !/\d/.test(value)) return false
  if (/^[（(]?\s*[A-Za-z\u4e00-\u9fff]{3,}/.test(value)) return false
  return /^[<>=]?\s*[（(]?[-−–—]?\d/.test(value) || /^[（(]?[-−–—]?\.\d/.test(value)
}

/** Same numeric test as looksNumeric, but on the raw text (ASCII digits only). */
function looksNumericAsciiOnly(text) {
  const value = String(text || '').trim()
  if (!value || !/[0-9]/.test(value)) return false
  if (/^[（(]?\s*[A-Za-z\u4e00-\u9fff]{3,}/.test(value)) return false
  return /^[<>=]?\s*[（(]?[-−–—]?\d/.test(value) || /^[（(]?[-−–—]?\.\d/.test(value)
}

/** A row that already satisfied the original ASCII-only table-row rule. */
function isAsciiNumericRow(line) {
  if (!line || line.segs.length < 3) return false
  return line.segs.filter(seg => looksNumericAsciiOnly(seg.text)).length >= 2
}

function clusterPositions(values, tolerance) {
  const sorted = [...values].sort((a, b) => a - b)
  const groups = []
  for (const value of sorted) {
    const last = groups[groups.length - 1]
    if (!last || value - last[last.length - 1] > tolerance) groups.push([value])
    else last.push(value)
  }
  return groups.map(group => Math.round((group.reduce((sum, value) => sum + value, 0) / group.length) * 100) / 100)
}

function nearestColumn(x, columns) {
  let best = -1
  let distance = Infinity
  for (let index = 0; index < columns.length; index++) {
    const current = Math.abs(x - columns[index])
    if (current < distance) {
      distance = current
      best = index
    }
  }
  return best
}

function medianGap(columns) {
  const gaps = []
  for (let index = 1; index < columns.length; index++) gaps.push(columns[index] - columns[index - 1])
  if (!gaps.length) return 40
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)] || 40
}

function markSideBySide(tables) {
  for (let i = 0; i < tables.length; i++) {
    for (let j = i + 1; j < tables.length; j++) {
      const a = tables[i]
      const b = tables[j]
      if (a.page !== b.page || !a.bbox || !b.bbox) continue
      const yOverlap = Math.min(a.bbox.top, b.bbox.top) - Math.max(a.bbox.bottom, b.bbox.bottom)
      const xOverlap = Math.min(a.bbox.xMax, b.bbox.xMax) - Math.max(a.bbox.xMin, b.bbox.xMin)
      if (yOverlap > 20 && xOverlap < -10) {
        a.warnings.push('同一页检测到左右并排的多个表格块，可能为双栏排版；请对照原 PDF 确认表号与列归属。')
        b.warnings.push('同一页检测到左右并排的多个表格块，可能为双栏排版；请对照原 PDF 确认表号与列归属。')
      }
    }
  }
}

function findBodyReferences(doc, label) {
  const number = String(label || '').replace(/[^0-9]/g, '')
  if (!number) return []
  const patterns = [new RegExp(`表\\s*${number}(?![0-9])`), new RegExp(`Table\\s*${number}(?![0-9])`, 'i')]
  const refs = []
  for (const page of doc.pages) {
    for (const line of page.text.split('\n')) {
      const text = line.trim()
      if (!text || CAPTION_RE.test(text)) continue
      if (patterns.some(pattern => pattern.test(text))) {
        refs.push({ page: page.index, line: text.slice(0, 160) })
        if (refs.length >= 8) return refs
      }
    }
  }
  return refs
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

/* -------------------------------------------------------------- render */

export function renderTables(result) {
  const lines = []
  const tables = result.tables || []
  lines.push(`文件：${result.path || ''}`)
  lines.push(`表格数：${tables.length}｜扫描页：第 ${result.pageFrom}–${result.pageTo} 页｜文档类型：${result.kind}`)
  if (result.warnings?.length) lines.push(`解析提示：${result.warnings.join('；')}`)
  lines.push('')
  if (!tables.length) {
    lines.push('未检测到表格题注或可识别的表格结构。')
    lines.push('')
    lines.push('> 这不等于论文没有表格：表格可能以图片形式嵌入、缺少“表 N”题注，或 PDF 无文字层。请翻看原 PDF 对应页确认。')
    return lines.join('\n')
  }

  for (const table of tables) {
    const statusLabel =
      table.status === 'parsed' ? '已重建（仍建议抽查）' : table.status === 'partial' ? '部分可读' : '无法可靠提取'
    lines.push(`### ${table.label}｜${table.location}｜${statusLabel}`)
    if (table.title) lines.push(`**表题**：${table.title}`)
    lines.push(`**方法**：${methodLabel(table.method)}｜**置信度**：${confidenceLabel(table.confidence)}`)
    if (table.status === 'unreadable') {
      lines.push('')
      lines.push('**无法可靠提取**：连续文本中没有行列坐标或分隔符。以下仅为原始文本预览，数字顺序不代表单元格位置：')
      lines.push('```text')
      lines.push(...(table.rawPreview || []).slice(0, 30))
      lines.push('```')
    } else {
      lines.push('')
      lines.push(`| ${escapeCell(table.columns[0] || '行变量')} | ${table.columns.slice(1).map(escapeCell).join(' | ')} |`)
      lines.push(`| --- | ${table.columns.slice(1).map(() => '---').join(' | ')} |`)
      for (const row of table.rows) {
        lines.push(`| ${escapeCell(row.header)} | ${row.cells.map(cell => escapeCell(cell || '无法可靠提取')).join(' | ')} |`)
      }
    }
    if (table.footnotes?.length) {
      lines.push('')
      lines.push(`**表注/统计符号**：${table.footnotes.join('；')}`)
    }
    if (table.bodyRefs?.length) {
      lines.push('')
      lines.push('**正文提及**：')
      for (const ref of table.bodyRefs) lines.push(`- 第 ${ref.page} 页：${ref.line}`)
    }
    if (table.warnings?.length) {
      lines.push('')
      lines.push('**核查提醒**：')
      for (const warning of unique(table.warnings)) lines.push(`- ${warning}`)
    }
    lines.push('')
  }

  lines.push('> 视觉核查：本插件只解析文字层，不渲染或读取 PDF 页面图像。上表来自文本坐标/文档结构重建；遇到多栏、合并单元格、跨页、字体编码或 OCR 问题时，请打开原 PDF 对应页截图逐格核对。')
  return lines.join('\n')
}

function methodLabel(method) {
  if (method === 'pdf-layout') return 'PDF 文本坐标重建'
  if (method === 'docx-xml') return 'Word 表格 XML 还原'
  if (method === 'text') return '纯文本分隔符/题注识别'
  return method
}

function confidenceLabel(confidence) {
  if (confidence === 'high') return '高（结构对齐，仍建议抽查）'
  if (confidence === 'medium') return '中（需人工核对）'
  return '低（不可直接引用）'
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}
