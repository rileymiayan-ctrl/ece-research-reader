/**
 * Document text extraction for the ECE Research Reader plugin.
 *
 * Supported: .pdf (text layer), .docx (WordprocessingML), .txt/.md/.csv, .html/.htm.
 * Every extractor returns page-like units so that later analysis can cite a location.
 * PDF page numbers are PDF page order, which may differ from printed page numbers.
 */
import { readFile, stat } from 'node:fs/promises'
import { inflateSync, inflateRawSync } from 'node:zlib'
import path from 'node:path'

const MAX_BYTES = 48 * 1024 * 1024
const VIRTUAL_PAGE_CHARS = 4000

export async function extractDocument(inputPath, options = {}) {
  const resolved = path.resolve(String(inputPath || ''))
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new Error(`无法读取文件：${resolved}（文件不存在或没有读取权限）`)
  }
  if (!info.isFile()) throw new Error(`不是一个文件：${resolved}`)
  if (info.size > MAX_BYTES) throw new Error(`文件过大（${(info.size / 1048576).toFixed(1)} MB），请拆分后再读取。`)

  const ext = path.extname(resolved).toLowerCase()
  const buf = await readFile(resolved)
  const warnings = []

  let result
  if (ext === '.pdf') result = extractPdf(buf, { layout: Boolean(options.layout) })
  else if (ext === '.docx') result = extractDocx(buf)
  else if (ext === '.doc') throw new Error('不支持 .doc 旧格式，请在 Word 中另存为 .docx 后重试。')
  else if (ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.csv' || ext === '.text') result = extractPlain(buf)
  else if (ext === '.html' || ext === '.htm') result = extractHtml(buf)
  else throw new Error(`暂不支持的文件类型：${ext || '未知'}。支持 .pdf .docx .txt .md .html`)

  // `index` is the internal extraction sequence used by page/section/search.
  // `label` keeps the page number printed by the source (TXT page markers, for
  // example); the two are deliberately kept apart so a missing, repeated or
  // out-of-order source page number is never silently rewritten as an index.
  const pages = (result.pages || []).map((page, i) => ({
    index: i + 1,
    text: normalizeText(page.text || ''),
    ...(page.label !== undefined ? { label: page.label } : {}),
    ...(page.labelSource ? { labelSource: page.labelSource } : {}),
    ...(Array.isArray(page.runs) && page.runs.length ? { runs: page.runs } : {}),
  }))
  if (pages.length === 0) throw new Error('未能从文件中提取到文字（可能是扫描版或加密文件），请改用可复制文本的版本。')

  const totalChars = pages.reduce((sum, page) => sum + page.text.length, 0)
  if (totalChars < 200) {
    warnings.push('提取到的文字极少（少于 200 字），该文件可能是扫描件或字体编码为 CID 的 PDF，自动提取会失真，请人工核对原文。')
  }
  const cjk = (pages.map(p => p.text).join('').match(/[\u4e00-\u9fff]/g) || []).length
  if (totalChars > 2000 && cjk === 0 && /[\u4e00-\u9fff]/.test(path.basename(resolved))) {
    warnings.push('文件名为中文但正文没有提取到汉字，可能存在字体编码问题，请核对。')
  }

  return {
    path: resolved,
    kind: result.kind,
    pageCount: pages.length,
    totalChars,
    // Where the page sequence comes from: PDF page order, Word blocks, original
    // TXT page markers, or tool-made virtual pages. A virtual page is not an
    // original page number and must not be cited as one.
    pageAnchor: result.pageAnchor || 'sequence',
    ...(Array.isArray(result.pageLabels) && result.pageLabels.length ? { pageLabels: result.pageLabels } : {}),
    pages,
    tables: Array.isArray(result.tables) ? result.tables : [],
    warnings: [...warnings, ...(result.warnings || []).filter(item => !warnings.includes(item))],
  }
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

/* ------------------------------------------------------------------ PDF */

function extractPdf(buf, options = {}) {
  const layout = Boolean(options.layout)
  const raw = buf.toString('latin1')
  const objects = new Map()
  const warnings = []
  const objectRe = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/g
  let match
  while ((match = objectRe.exec(raw))) {
    const num = Number(match[1])
    const body = match[3]
    const streamAt = body.search(/\bstream\b/)
    if (streamAt < 0) {
      objects.set(num, { dict: body, data: null })
      continue
    }
    const dict = body.slice(0, streamAt)
    let dataStart = streamAt + 'stream'.length
    if (body[dataStart] === '\r') dataStart++
    if (body[dataStart] === '\n') dataStart++
    const streamEnd = body.lastIndexOf('endstream')
    const data = streamEnd > dataStart ? body.slice(dataStart, streamEnd) : ''
    objects.set(num, { dict, data })
  }

  const pages = []
  const visited = new Set()
  const pageNums = []
  const catalog = [...objects.entries()].find(([, obj]) => /\/Type\s*\/Catalog\b/.test(obj.dict))
  if (catalog) {
    const pagesRef = (catalog[1].dict.match(/\/Pages\s+(\d+)\s+\d+\s+R/) || [])[1]
    if (pagesRef) walkPageTree(Number(pagesRef), objects, pageNums, visited, 0)
  }
  if (pageNums.length === 0) {
    for (const [num, obj] of objects) {
      if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) pageNums.push(num)
    }
    if (pageNums.length) warnings.push('未能解析 PDF 页面树，页码按对象出现顺序排列，可能与实际页序不一致，请核对。')
  }

  // Font resources are parsed before content streams so that text strings are decoded
  // with their own font (ToUnicode CMap / GBK encoding), not as raw Latin-1 bytes.
  const namedFonts = collectNamedFonts(objects)
  const fontWarnings = new Set()
  for (const num of pageNums) {
    const obj = objects.get(num)
    if (!obj) continue
    const fonts = readPageFonts(obj.dict, objects)
    if (fonts.size === 0) for (const [name, info] of namedFonts) fonts.set(name, info)
    const contentNums = parseRefsFromKey(obj.dict, 'Contents')
    let text = ''
    const runs = []
    for (const contentNum of contentNums) {
      const stream = objects.get(contentNum)
      if (!stream) continue
      const parsed = decodeContentStream(stream, { layout, fonts, fontWarnings })
      if (!parsed) continue
      text += parsed.text + '\n'
      if (layout) runs.push(...(parsed.runs || []))
    }
    pages.push(layout ? { text, runs } : { text })
  }

  if (pages.length === 0) {
    // Object streams (PDF 1.5+) hide page dictionaries; fall back to content streams in order.
    const streams = [...objects.values()].filter(obj => obj.data !== null)
    for (const stream of streams) {
      const parsed = decodeContentStream(stream, { layout, fonts: namedFonts, fontWarnings })
      if (!parsed) continue
      pages.push(layout ? { text: parsed.text, runs: parsed.runs || [] } : { text: parsed.text })
    }
    if (pages.length) warnings.push('该 PDF 使用压缩对象流，页面结构无法精确解析，已按内容流顺序切分，页码仅供参考。')
  }
  if (fontWarnings.size) warnings.push(...fontWarnings)

  return { kind: 'pdf', pages, warnings, pageAnchor: 'pdf-page-order' }
}

/** Inflates one stream object for text decoding; returns null for images/unsupported filters. */
function decodeStreamData(dict, data) {
  if (!data) return null
  if (/\/Subtype\s*\/Image\b/.test(dict)) return null
  if (/\/Filter\s*\/DCTDecode\b/.test(dict)) return null
  let bytes = Buffer.from(data, 'latin1')
  if (/\/FlateDecode/.test(dict)) {
    let ok = false
    for (const fn of [inflateSync, inflateRawSync]) {
      try {
        bytes = fn(bytes)
        ok = true
        break
      } catch {
        /* try the next decoder */
      }
    }
    if (!ok) return null
  } else if (/\/Filter\b/.test(dict)) {
    return null
  }
  return bytes
}

function decodeContentStream(stream, options = {}) {
  const bytes = decodeStreamData(stream.dict, stream.data)
  if (!bytes || bytes.length === 0) return null
  const content = bytes.toString('latin1')
  if (!/\bBT\b/.test(content)) return null
  return pdfContentToText(content, {
    layout: Boolean(options.layout),
    fonts: options.fonts,
    fontWarnings: options.fontWarnings,
  })
}

/** Fallback: fonts named /F1 … but not reachable through a page resource dict. */
function collectNamedFonts(objects) {
  const fonts = new Map()
  for (const [, obj] of objects) {
    if (!/\/Type\s*\/Font\b/.test(obj.dict)) continue
    const name = (obj.dict.match(/\/Name\s*\/([^\s/>\]]+)/) || [])[1]
    if (!name) continue
    const key = '/' + decodePdfNameToken(name)
    if (!fonts.has(key)) fonts.set(key, buildFontInfo(obj, objects))
  }
  return fonts
}

function readPageFonts(pageDict, objects) {
  const fonts = new Map()
  const resRef = pageDict.match(/\/Resources\s+(\d+)\s+\d+\s+R/)
  let resources = pageDict
  if (resRef) {
    const resourceObj = objects.get(Number(resRef[1]))
    if (resourceObj) resources = resourceObj.dict
  }
  let fontDict = (resources.match(/\/Font\s*<<([\s\S]*?)>>/) || [])[1] || ''
  if (!fontDict) {
    const fontRef = resources.match(/\/Font\s+(\d+)\s+\d+\s+R/)
    if (fontRef) {
      const fontObj = objects.get(Number(fontRef[1]))
      if (fontObj) fontDict = fontObj.dict
    }
  }
  if (!fontDict) return fonts
  const refRe = /\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g
  let ref
  while ((ref = refRe.exec(fontDict))) {
    const fontObj = objects.get(Number(ref[2]))
    if (fontObj) fonts.set('/' + decodePdfNameToken(ref[1]), buildFontInfo(fontObj, objects))
  }
  return fonts
}

/**
 * Builds the decoding recipe for one font resource:
 *  - ToUnicode CMap (authoritative when present),
 *  - declared GBK/GB18030 encoding (CNKI and many Chinese typesetters),
 *  - CID system ordering hints (GB1).
 * No guessing is done for Identity-H CID fonts without a CMap: their glyph codes
 * are arbitrary and must not be reinterpreted as Chinese characters.
 */
function buildFontInfo(obj, objects) {
  const dict = obj.dict || ''
  const info = { name: '', gbk: false, gb18030: false, identity: false, cmap: null, type0: /\/Subtype\s*\/Type0\b/.test(dict) }
  const base = (dict.match(/\/BaseFont\s*\/([^\s/>\]]+)/) || [])[1]
  if (base) {
    info.name = decodePdfNameToken(base)
    if (/_?GBK|GB18030|GB-EUC|GBpc|GBK2K/i.test(info.name)) info.gbk = true
    if (/GB18030/i.test(info.name)) info.gb18030 = true
  }
  const enc = (dict.match(/\/Encoding\s*\/([^\s/>\]]+)/) || [])[1]
  if (enc) {
    const name = decodePdfNameToken(enc)
    if (/GBK|GB-EUC|GBpc|GBK2K|GB18030/i.test(name)) info.gbk = true
    if (/GB18030/i.test(name)) info.gb18030 = true
    if (/Identity-[HV]/i.test(name)) info.identity = true
  }
  const descRef = (dict.match(/\/DescendantFonts\s*\[\s*(\d+)\s+\d+\s+R/) || [])[1]
  if (descRef) {
    const desc = objects.get(Number(descRef))
    if (desc) {
      const ordering = (desc.dict.match(/\/Ordering\s*\(([^)]*)\)/) || [])[1]
      if (ordering && /GB1|GBK|GB18030/i.test(ordering)) info.gbk = true
      if (ordering && /GB18030/i.test(ordering)) info.gb18030 = true
      const descBase = (desc.dict.match(/\/BaseFont\s*\/([^\s/>\]]+)/) || [])[1]
      if (descBase && /_?GBK|GB18030/i.test(decodePdfNameToken(descBase))) info.gbk = true
      if (/\/Subtype\s*\/CIDFontType2\b/.test(desc.dict)) info.cidType2 = true
    }
  }
  const tuRef = (dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/) || [])[1]
  if (tuRef) {
    const cmapObj = objects.get(Number(tuRef))
    const cmapBytes = cmapObj ? decodeStreamData(cmapObj.dict, cmapObj.data) : null
    if (cmapBytes && cmapBytes.length) info.cmap = parseToUnicodeCMap(cmapBytes.toString('latin1'))
  }
  return info
}

function decodePdfNameToken(name) {
  return String(name || '').replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/** Parses ToUnicode bfchar/bfrange tables into a code→Unicode map plus code widths. */
function parseToUnicodeCMap(text) {
  const map = new Map()
  const lengths = new Set()
  const codeSpace = text.match(/begincodespacerange([\s\S]*?)endcodespacerange/)
  if (codeSpace) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
    let m
    while ((m = re.exec(codeSpace[1]))) lengths.add(Math.ceil(m[1].length / 2))
  }
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g
    let m
    while ((m = re.exec(block[1]))) {
      lengths.add(Math.ceil(m[1].length / 2))
      map.set(m[1].toUpperCase(), hexToString(m[2]))
    }
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]*)>|\[([\s\S]*?)\])/g
    let m
    while ((m = re.exec(block[1]))) {
      const width = m[1].length
      lengths.add(Math.ceil(width / 2))
      const lo = parseInt(m[1], 16)
      const hi = parseInt(m[2], 16)
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 65535) continue
      if (m[3] !== undefined) {
        const dst = m[3].replace(/[^0-9a-fA-F]/g, '')
        if (!dst) continue
        const base = parseInt(dst.slice(-4) || '0', 16)
        const prefix = dst.length > 4 ? hexToString(dst.slice(0, -4)) : ''
        for (let code = lo; code <= hi; code++) {
          map.set(code.toString(16).toUpperCase().padStart(width, '0'), prefix + String.fromCharCode(base + (code - lo)))
        }
      } else {
        const items = [...String(m[4]).matchAll(/<([0-9A-Fa-f]*)>/g)].map(item => item[1])
        for (let index = 0; index < items.length; index++) {
          const code = lo + index
          if (code > hi) break
          map.set(code.toString(16).toUpperCase().padStart(width, '0'), hexToString(items[index]))
        }
      }
    }
  }
  return { map, lengths: [...lengths].sort((a, b) => b - a) }
}

function hexToString(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '')
  let out = ''
  for (let i = 0; i < clean.length; i += 4) {
    const chunk = clean.slice(i, i + 4)
    if (chunk.length === 4) out += String.fromCharCode(parseInt(chunk, 16))
    else if (chunk.length === 2) out += String.fromCharCode(parseInt(chunk, 16))
  }
  return out
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '')
  const even = clean.length % 2 ? clean + '0' : clean
  const bytes = Buffer.alloc(even.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(even.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

let gbkDecoder = null
let gb18030Decoder = null
function decodeGbkBytes(bytes, gb18030 = false) {
  try {
    if (gb18030) {
      if (!gb18030Decoder) gb18030Decoder = new TextDecoder('gb18030', { fatal: false })
      return gb18030Decoder.decode(bytes)
    }
    if (!gbkDecoder) gbkDecoder = new TextDecoder('gbk', { fatal: false })
    return gbkDecoder.decode(bytes)
  } catch {
    return null
  }
}

function decodePdfFallback(bytes) {
  if (!bytes || bytes.length === 0) return ''
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1])
    return out
  }
  return bytes.toString('latin1')
}

function decodeBytesWithFont(bytes, font) {
  if (!bytes || bytes.length === 0) return ''
  if (font && font.cmap && font.cmap.map.size) return decodeWithCMap(bytes, font)
  if (font && font.gbk) {
    const gbk = decodeGbkBytes(bytes, font.gb18030)
    if (gbk !== null) return gbk
  }
  return decodePdfFallback(bytes)
}

function decodeWithCMap(bytes, font) {
  const { map, lengths } = font.cmap
  const widths = lengths.length ? lengths : [1]
  let out = ''
  let i = 0
  while (i < bytes.length) {
    let matched = false
    for (const width of widths) {
      if (i + width > bytes.length) continue
      const key = bytes.subarray(i, i + width).toString('hex').toUpperCase()
      if (map.has(key)) {
        out += map.get(key)
        i += width
        matched = true
        break
      }
    }
    if (matched) continue
    // Some typesetters declare a 2-byte codespace (<0000> <FFFF>) but emit
    // 1-byte codes in the content stream. Try the zero-padded short code before
    // giving up, otherwise Latin names/abbreviations stay as raw bytes.
    for (const width of widths) {
      if (width <= 1) continue
      const padded = bytes[i].toString(16).toUpperCase().padStart(width * 2, '0')
      if (map.has(padded)) {
        out += map.get(padded)
        i += 1
        matched = true
        break
      }
    }
    if (matched) continue
    // Unmapped code: for a GBK font, decode the remainder as GBK; otherwise keep the
    // raw byte (never reinterpret an arbitrary CID as a Chinese character).
    if (font.gbk) {
      const rest = decodeGbkBytes(bytes.subarray(i), font.gb18030)
      if (rest !== null) return out + rest
    }
    out += decodePdfFallback(bytes.subarray(i, i + 1))
    i += 1
  }
  return out
}

function decodePdfLiteralToBytes(rawStr) {
  const out = []
  for (let i = 0; i < rawStr.length; i++) {
    const ch = rawStr[i]
    if (ch !== '\\') {
      out.push(ch.charCodeAt(0) & 0xff)
      continue
    }
    const next = rawStr[++i]
    if (next === undefined) break
    if (next === 'n') out.push(10)
    else if (next === 'r') out.push(13)
    else if (next === 't') out.push(9)
    else if (next === 'b') out.push(8)
    else if (next === 'f') out.push(12)
    else if (next === '(' || next === ')' || next === '\\') out.push(next.charCodeAt(0))
    else if (next >= '0' && next <= '7') {
      let oct = next
      while (oct.length < 3 && rawStr[i + 1] >= '0' && rawStr[i + 1] <= '7') oct += rawStr[++i]
      out.push(parseInt(oct, 8) & 0xff)
    } else if (next === '\n') {
      /* line continuation */
    } else if (next === '\r') {
      if (rawStr[i + 1] === '\n') i++
    } else out.push(next.charCodeAt(0) & 0xff)
  }
  return Buffer.from(out)
}

function walkPageTree(num, objects, out, visited, depth) {
  if (depth > 64 || visited.has(num)) return
  visited.add(num)
  const obj = objects.get(num)
  if (!obj) return
  if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
    out.push(num)
    return
  }
  const kids = obj.dict.match(/\/Kids\s*\[([\s\S]*?)\]/)
  if (!kids) return
  const kidNums = kids[1].match(/(\d+)\s+\d+\s+R/g) || []
  for (const kid of kidNums) walkPageTree(Number(kid.split(/\s+/)[0]), objects, out, visited, depth + 1)
}

function parseRefsFromKey(dict, key) {
  const direct = dict.match(new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`))
  if (direct) return [Number(direct[1])]
  const array = dict.match(new RegExp(`/${key}\\s*\\[([\\s\\S]*?)\\]`))
  if (!array) return []
  return (array[1].match(/(\d+)\s+\d+\s+R/g) || []).map(ref => Number(ref.split(/\s+/)[0]))
}

/** Minimal PDF content-stream reader: tracks text matrix Y to rebuild lines. */
function pdfContentToText(content, options = {}) {
  const layout = Boolean(options.layout)
  const fonts = options.fonts instanceof Map ? options.fonts : new Map()
  const fontWarnings = options.fontWarnings
  const undecodedFonts = new Set()
  const lines = []
  const runs = []
  let current = ''
  let currentFont = null
  let operandStack = []
  let lastLineY = null
  let i = 0
  let tm = [1, 0, 0, 1, 0, 0]
  let tlm = [1, 0, 0, 1, 0, 0]
  let ctm = [1, 0, 0, 1, 0, 0]
  const ctmStack = []
  let leading = 0
  let fontSize = 11

  const pushText = str => {
    if (!str) return
    // Decide line breaks from the actual baseline position of this run. Td/TD in
    // Chinese typeset PDFs is often re-issued for every run on the same line, so
    // "ty !== 0" is not a line break; only a vertical move is.
    const y = tlm[4] * ctm[1] + tlm[5] * ctm[3] + ctm[5]
    if (lastLineY !== null && Math.abs(y - lastLineY) > 2) newline()
    lastLineY = y
    current += str
    if (!layout) return
    const x = tm[4] * ctm[0] + tm[5] * ctm[2] + ctm[4]
    const runY = tm[4] * ctm[1] + tm[5] * ctm[3] + ctm[5]
    const scale = Math.hypot(ctm[0], ctm[1]) || 1
    runs.push({
      x: Math.round(x * 100) / 100,
      y: Math.round(runY * 100) / 100,
      size: Math.round(Math.abs(fontSize) * scale * 100) / 100,
      text: str,
    })
    tm[4] += estimateTextWidth(str, fontSize) * (tm[0] || 1)
  }
  const pushBytes = bytes => {
    if (!bytes || bytes.length === 0) return
    const font = currentFont ? fonts.get(currentFont) : null
    if (currentFont && !font) {
      undecodedFonts.add(currentFont)
      pushText(decodePdfFallback(bytes))
      return
    }
    pushText(decodeBytesWithFont(bytes, font))
  }
  const newline = () => {
    const line = current.replace(/[ \t]+$/g, '')
    if (line.trim()) lines.push(line)
    current = ''
  }
  const maybeSpace = amount => {
    if (amount >= -60) return
    const last = current.slice(-1)
    if (/[A-Za-z0-9]/.test(last)) current += ' '
  }

  while (i < content.length) {
    const ch = content[i]
    if (ch === '(') {
      let depth = 1
      let rawStr = ''
      i++
      while (i < content.length) {
        const c = content[i]
        if (c === '\\') {
          rawStr += c + (content[i + 1] ?? '')
          i += 2
          continue
        }
        if (c === '(') depth++
        else if (c === ')') {
          depth--
          if (depth === 0) {
            i++
            break
          }
        }
        rawStr += c
        i++
      }
      pushBytes(decodePdfLiteralToBytes(rawStr))
      continue
    }
    if (ch === '/') {
      let name = '/'
      i++
      while (i < content.length && !/[\s/<>[\](){}%]/.test(content[i])) {
        name += content[i]
        i++
      }
      operandStack.push(name)
      continue
    }
    if (ch === '[') {
      // Scan the TJ array while skipping literal/hex strings: brackets inside a
      // string (e.g. `(/[)`) must not change array depth, otherwise the array
      // swallows the following Tf and the rest of the page decodes with the
      // wrong font.
      let depth = 1
      let j = i + 1
      let body = ''
      while (j < content.length) {
        const c = content[j]
        if (c === '(') {
          let parens = 1
          body += c
          j++
          while (j < content.length && parens > 0) {
            const d = content[j]
            if (d === '\\') {
              body += d + (content[j + 1] ?? '')
              j += 2
              continue
            }
            if (d === '(') parens++
            else if (d === ')') parens--
            body += d
            j++
          }
          continue
        }
        if (c === '<') {
          const end = content.indexOf('>', j + 1)
          if (end < 0) {
            body += content.slice(j)
            j = content.length
            break
          }
          body += content.slice(j, end + 1)
          j = end + 1
          continue
        }
        if (c === '[') depth++
        else if (c === ']') {
          depth--
          if (depth === 0) break
        }
        body += c
        j++
      }
      i = j + 1
      const tokenRe = /\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]*>|-?\d+(?:\.\d+)?/g
      let token
      while ((token = tokenRe.exec(body))) {
        if (token[0].startsWith('(')) pushBytes(decodePdfLiteralToBytes(token[0].slice(1, -1)))
        else if (token[0].startsWith('<')) pushBytes(hexToBytes(token[0].slice(1, -1)))
        else maybeSpace(Number(token[0]))
      }
      continue
    }
    if (ch === '<' && content[i + 1] === '<') {
      // Inline dictionary (usually marked-content properties): skip it as a whole.
      // Treating its second '<' as a hex-string opener used to emit a stray byte.
      let depth = 0
      let j = i
      while (j < content.length) {
        if (content[j] === '<' && content[j + 1] === '<') {
          depth++
          j += 2
          continue
        }
        if (content[j] === '>' && content[j + 1] === '>') {
          depth--
          j += 2
          if (depth === 0) break
          continue
        }
        j++
      }
      i = j
      continue
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const end = content.indexOf('>', i + 1)
      if (end < 0) break
      pushBytes(hexToBytes(content.slice(i + 1, end)))
      i = end + 1
      continue
    }
    if (/[A-Za-z'"*]/.test(ch)) {
      let op = ch
      i++
      while (i < content.length && /[A-Za-z*'"]/.test(content[i])) {
        op += content[i]
        i++
      }
      if (op === 'BT') {
        tm = [1, 0, 0, 1, 0, 0]
        tlm = [1, 0, 0, 1, 0, 0]
      } else if (op === 'Td' || op === 'TD') {
        const tx = Number(operandStack[operandStack.length - 2])
        const ty = Number(operandStack[operandStack.length - 1])
        if (Number.isFinite(tx) && Number.isFinite(ty)) {
          tlm = translateMatrix(tlm, tx, ty)
          tm = [...tlm]
          if (op === 'TD') leading = -ty
          if (ty === 0 && tx > 200) maybeSpace(-1000)
        }
      } else if (op === 'Tm') {
        const values = operandStack.slice(-6)
        if (values.length === 6) {
          tm = [...values]
          tlm = [...values]
        }
      } else if (op === 'T*') {
        tlm = translateMatrix(tlm, 0, -leading)
        tm = [...tlm]
        newline()
      } else if (op === 'TL') {
        const value = Number(operandStack[operandStack.length - 1])
        if (Number.isFinite(value)) leading = value
      } else if (op === 'Tf') {
        const value = Number(operandStack[operandStack.length - 1])
        if (Number.isFinite(value)) fontSize = value
        for (let k = operandStack.length - 2; k >= 0; k--) {
          if (typeof operandStack[k] === 'string') {
            currentFont = operandStack[k]
            break
          }
        }
      } else if (op === 'cm') {
        const values = operandStack.slice(-6)
        if (values.length === 6) ctm = multiplyMatrix(values, ctm)
      } else if (op === 'q') {
        ctmStack.push([...ctm])
      } else if (op === 'Q') {
        if (ctmStack.length) ctm = ctmStack.pop()
      } else if (op === 'ET') {
        newline()
      } else if (op === "'" || op === '"') {
        newline()
      }
      operandStack = []
      continue
    }
    if (ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) {
      let numStr = ''
      while (i < content.length && /[-+.\d]/.test(content[i])) {
        numStr += content[i]
        i++
      }
      const value = Number(numStr)
      if (Number.isFinite(value)) operandStack.push(value)
      continue
    }
    i++
  }
  newline()
  if (undecodedFonts.size && fontWarnings) {
    fontWarnings.add(`PDF 中有 ${undecodedFonts.size} 个字体资源未能匹配（${[...undecodedFonts].slice(0, 4).join('、')}），相关文字按原字节保留，可能失真，请核对原文。`)
  }
  return layout ? { text: lines.join('\n'), runs } : { text: lines.join('\n') }
}

function translateMatrix(matrix, tx, ty) {
  return [
    matrix[0],
    matrix[1],
    matrix[2],
    matrix[3],
    matrix[4] + tx * matrix[0] + ty * matrix[2],
    matrix[5] + tx * matrix[1] + ty * matrix[3],
  ]
}

function multiplyMatrix(a, b) {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ]
}

export function estimateTextWidth(text, size = 11) {
  let width = 0
  for (const char of String(text || '')) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(char)) width += size
    else if (char === ' ') width += size * 0.28
    else width += size * 0.52
  }
  return width
}

/* ----------------------------------------------------------------- DOCX */

function extractDocx(buf) {
  const warnings = []
  const files = readZipEntries(buf)
  const xml = files.get('word/document.xml')
  if (!xml) throw new Error('未能解析 .docx：缺少 word/document.xml，文件可能已损坏或加密。')
  const source = xml.toString('utf8')

  const blocks = []
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p\s*\/>/g
  let match
  while ((match = paraRe.exec(source))) {
    const inner = match[1] || ''
    const styleMatch = inner.match(/<w:pStyle[^>]*w:val="([^"]+)"/)
    let text = ''
    const runRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g
    let run
    while ((run = runRe.exec(inner))) {
      if (run[1] !== undefined) text += decodeXmlEntities(run[1])
      else if (run[0].startsWith('<w:tab')) text += '\t'
      else text += '\n'
    }
    if (!text.trim()) continue
    blocks.push({ text: text.trim(), heading: styleMatch ? styleMatch[1] : '' })
  }

  if (blocks.length === 0) throw new Error('未能从 .docx 提取文字，文件可能是扫描图片或仅含图形内容。')

  const tables = extractDocxTables(source)

  const pages = []
  let current = ''
  for (const block of blocks) {
    const isHeading = /^(heading|title|subtitle)/i.test(block.heading) || /^\d+(\.\d+)*\s*[、.．]?\s*\S{1,30}$/.test(block.text)
    if (current.length > VIRTUAL_PAGE_CHARS && (isHeading || block.text.length > 40)) {
      pages.push({ text: current })
      current = ''
    }
    current += block.text + '\n'
  }
  if (current.trim()) pages.push({ text: current })

  warnings.push('Word 文档没有固定页码，已按章节标题与约 4000 字切分为“段块”，引用时请标注章节名或段块编号。')
  if (tables.length) warnings.push(`检测到 ${tables.length} 个 Word 表格；表格按 OOXML 单元格还原，合并单元格会单独标记。`)
  return { kind: 'docx', pages, warnings, tables, pageAnchor: 'docx-block' }
}

function extractDocxTables(source) {
  const tables = []
  const tableRe = /<w:tbl(?:\s[^>]*)?>([\s\S]*?)<\/w:tbl>/g
  let tableMatch
  while ((tableMatch = tableRe.exec(source))) {
    const tableSource = tableMatch[1]
    const before = source.slice(Math.max(0, tableMatch.index - 4000), tableMatch.index)
    const captions = [...before.matchAll(/表\s*(\d+[A-Za-z]?)\s*([^\n<]{0,100})/g)]
    const caption = captions.length ? captions[captions.length - 1] : null
    const rows = []
    const rowRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g
    let rowMatch
    while ((rowMatch = rowRe.exec(tableSource))) {
      const rowSource = rowMatch[1]
      const cells = []
      const cellRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g
      let cellMatch
      while ((cellMatch = cellRe.exec(rowSource))) {
        const cellSource = cellMatch[1]
        let text = ''
        const runRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g
        let run
        while ((run = runRe.exec(cellSource))) {
          if (run[1] !== undefined) text += decodeXmlEntities(run[1])
          else if (run[0].startsWith('<w:tab')) text += '\t'
          else text += '\n'
        }
        const gridSpan = /<w:gridSpan[^>]*w:val="(\d+)"/.exec(cellSource)
        const vMerge = /<w:vMerge(?:\s+w:val="([^"]+)")?\s*\/?>/.exec(cellSource)
        cells.push({
          text: text.trim(),
          merged: gridSpan ? `gridSpan=${gridSpan[1]}` : vMerge ? `vMerge=${vMerge[1] || 'continue'}` : '',
        })
      }
      if (cells.length) rows.push({ cells })
    }
    if (!rows.length) continue
    const width = Math.max(...rows.map(row => row.cells.length))
    const columns = rows[0].cells.map((cell, index) => cell.text || `列${index + 1}`)
    const bodyRows = rows.slice(1).map((row, index) => ({
      header: row.cells[0]?.text || `行${index + 1}`,
      cells: row.cells.slice(1).map(cell => cell.text),
    }))
    tables.push({
      id: `T${tables.length + 1}`,
      label: caption ? `表 ${caption[1]}` : `未编号表格 ${tables.length + 1}`,
      title: caption ? (caption[2] || '').trim() : '',
      page: null,
      location: 'Word 文档（无固定页码，请用表号/章节定位）',
      method: 'docx-xml',
      status: bodyRows.length ? 'parsed' : 'partial',
      confidence: bodyRows.length && width >= 2 ? 'high' : 'medium',
      columns,
      rows: bodyRows,
      footnotes: [],
      warnings: rows.some(row => row.cells.some(cell => cell.merged)) ? ['存在合并单元格，已按 OOXML 标记，跨格内容未拆分到每一列。'] : [],
      rawWidth: width,
    })
  }
  return tables
}

function readZipEntries(buf) {
  const entries = new Map()
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) throw new Error('文件不是有效的 ZIP/OOXML 容器。')
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen
    if (compressedSize === 0) continue
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const data = buf.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) entries.set(name, Buffer.from(data))
    else if (method === 8) {
      try {
        entries.set(name, inflateRawSync(data))
      } catch {
        /* ignore corrupt entries */
      }
    }
  }
  return entries
}

/* ------------------------------------------------------------ plain/HTML */

/*
 * TXT page markers are only recognised as standalone lines in an explicit form.
 * A phrase like “见第 3 页” inside running text is never a page break: the whole
 * line must consist of the marker (optionally wrapped in decoration).
 * Supported:
 *   【第 1 页】   【原文第 1 页】   ===== 【第 1 页】 =====
 *   ===== 原文第 1 页 =====   ===== 第 1 页 =====   --- 第 1 页 ---
 *   --- page 1 ---
 * Full-width digits are accepted; Chinese numerals are not (no real sample uses
 * them, and accepting them would widen the false-positive surface).
 */
const PAGE_MARKER_PATTERNS = [
  /^(?:[=\-—_{}*~]{3,}\s*)?【\s*(?:原文)?\s*第\s*([0-9０-９]+)\s*页\s*】(?:\s*[=\-—_{}*~]{3,})?$/,
  /^[=\-—_{}*~]{3,}\s*(?:原文)?\s*第\s*([0-9０-９]+)\s*页\s*[=\-—_{}*~]{3,}$/,
  /^[=\-—_{}*~]{3,}\s*page\s*([0-9０-９]+)\s*[=\-—_{}*~]{3,}$/i,
]

/** A line that resembles a page marker but is not in a supported form (kept as body text). */
const PAGE_MARKER_HINT = /^(?:[=\-—_{}*~【\[]\s*)*(?:原文)?\s*第\s*[0-9０-９一二三四五六七八九十百零〇两]+\s*页(?:[\s=\-—_{}*~】\]]*)$/

const FULLWIDTH_DIGITS = '０１２３４５６７８９'

function matchPageMarker(line) {
  const value = String(line || '').trim()
  if (!value || value.length > 120) return null
  for (const pattern of PAGE_MARKER_PATTERNS) {
    const match = value.match(pattern)
    if (!match) continue
    const label = [...match[1]].map(ch => {
      const index = FULLWIDTH_DIGITS.indexOf(ch)
      return index >= 0 ? String(index) : ch
    }).join('')
    return { label, raw: value }
  }
  return null
}

function looksLikePageMarker(line) {
  const value = String(line || '').trim()
  return value.length > 0 && value.length <= 120 && PAGE_MARKER_HINT.test(value)
}

function extractPlain(buf) {
  const warnings = []
  // Normalise line endings before any splitting: CRLF used to defeat both the page
  // marker regex (`$` sits before \r) and the blank-line paragraph splitter.
  const text = buf.toString('utf8').replace(/\r\n?/g, '\n')
  const marked = splitMarkedPages(text)
  if (marked.pages.length > 0) {
    warnings.push(`已按原文页标记切分：识别到 ${marked.labels.length} 个页面标记，页码来自原文标记，不是工具生成的页码。`)
    if (marked.styles.size > 1) warnings.push('文本中混用了多种页面标记格式，均按原文出现顺序识别，未改写原文页码。')
    if (marked.preambleChars > 0) {
      warnings.push(`第一个页标记之前有 ${marked.preambleChars} 字，原文未标注其页码；已单独列为“卷首”块并保留原文，引用时请核对。`)
    }
    warnings.push(...pageLabelWarnings(marked.labels))
    if (marked.emptyLabels.length) {
      warnings.push(`以下页面标记之后没有正文：第 ${marked.emptyLabels.join('、')} 页。该页在文本中为空，请核对原文。`)
    }
    if (marked.hints.length) warnings.push(markerHintWarning(marked.hints))
    return { kind: 'text', pages: marked.pages, warnings, pageAnchor: 'marker', pageLabels: marked.labels }
  }
  const pages = splitVirtualPages(text)
  warnings.push('纯文本没有原文页码标记，原文页码无法确认；已按约 4000 字切分为虚拟页（不是原文页码），引用时请说明是“虚拟页”。')
  if (marked.hints.length) warnings.push(markerHintWarning(marked.hints))
  return { kind: 'text', pages, warnings, pageAnchor: 'virtual' }
}

function markerHintWarning(hints) {
  const sample = hints.slice(0, 5).join(' / ')
  return `以下行疑似页面标记但不符合受支持的格式，未作为分页依据（原文仍保留在正文中）：${sample}${hints.length > 5 ? ` 等 ${hints.length} 行` : ''}`
}

/**
 * Splits plain text on full-line page markers, keeping the source page label.
 * Pages are kept in source order. Content before the first marker has no source
 * page number, so it becomes an explicitly marked “卷首” block instead of being
 * silently called page 1; empty marked pages are kept so page counts stay honest.
 */
function splitMarkedPages(text) {
  const lines = text.split('\n')
  const pages = []
  const labels = []
  const styles = new Set()
  const hints = []
  const emptyLabels = []
  let buffer = []
  let pending = null
  let preamble = null
  let markerCount = 0

  for (const line of lines) {
    const marker = matchPageMarker(line)
    if (!marker) {
      if (looksLikePageMarker(line)) hints.push(line.trim())
      buffer.push(line)
      continue
    }
    markerCount++
    if (markerCount === 1) {
      preamble = buffer
      buffer = []
    } else {
      pages.push({ text: buffer.join('\n').trim(), label: pending.label, labelSource: 'marker' })
      buffer = []
    }
    pending = marker
    labels.push(marker.label)
    styles.add(marker.raw.replace(/[0-9０-９]+/g, 'N'))
  }
  if (pending) pages.push({ text: buffer.join('\n').trim(), label: pending.label, labelSource: 'marker' })

  const preambleText = (preamble || []).join('\n').trim()
  if (preambleText) {
    pages.unshift({
      text: `〔工具说明：以下内容位于第一个页标记之前，原文未标注页码〕\n${preambleText}`,
      label: null,
      labelSource: 'preamble',
    })
  }
  for (const page of pages) {
    if (page.labelSource === 'marker' && !page.text) emptyLabels.push(page.label)
  }
  return { pages, labels, styles, hints, emptyLabels, preambleChars: preambleText.length }
}

/** Duplicated, skipped or descending source page numbers are reported, never rewritten. */
function pageLabelWarnings(labels) {
  const warnings = []
  const counts = new Map()
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1)
  const duplicates = [...counts.entries()].filter(([, count]) => count > 1)
  if (duplicates.length) {
    warnings.push(`原文页码标记重复：${duplicates.map(([label, count]) => `第 ${label} 页出现 ${count} 次`).join('；')}。工具保留原文顺序与原始页码，不自动重编号。`)
  }
  const numbers = labels.map(label => Number(label))
  const gaps = []
  const reverses = []
  for (let i = 1; i < numbers.length; i++) {
    const previous = numbers[i - 1]
    const current = numbers[i]
    if (!Number.isFinite(previous) || !Number.isFinite(current) || current === previous) continue
    if (current < previous) reverses.push(`第 ${i + 1} 个标记由第 ${previous} 页回到第 ${current} 页`)
    else if (current !== previous + 1) gaps.push(`第 ${i} 个到第 ${i + 1} 个标记由第 ${previous} 页跳到第 ${current} 页`)
  }
  if (gaps.length) warnings.push(`原文页码标记不连续：${gaps.join('；')}。可能缺页或标记格式不同；工具不补造缺失页，请核对原文。`)
  if (reverses.length) warnings.push(`原文页码标记倒序：${reverses.join('；')}。工具保持原文出现顺序，不重排。`)
  return warnings
}

function extractHtml(buf) {
  let text = buf.toString('utf8')
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  text = text.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, '\n')
  text = text.replace(/<br\s*\/?>/gi, '\n')
  text = text.replace(/<[^>]+>/g, ' ')
  text = decodeXmlEntities(text)
  const pages = splitVirtualPages(text)
  return { kind: 'html', pages, warnings: ['HTML 文档没有固定页码，已按约 4000 字切分为虚拟页。'], pageAnchor: 'virtual' }
}

function splitVirtualPages(text) {
  // Normalise CRLF first: “\r\n\r\n” did not match /\n{2,}/, so a Windows text file
  // was treated as one giant paragraph and the whole document collapsed into 1 page.
  const paragraphs = String(text || '').replace(/\r\n?/g, '\n').split(/\n{2,}/)
  const pages = []
  let current = ''
  for (const paragraph of paragraphs) {
    if (current.length + paragraph.length > VIRTUAL_PAGE_CHARS && current.length > 0) {
      pages.push({ text: current })
      current = ''
    }
    current += paragraph + '\n\n'
  }
  if (current.trim()) pages.push({ text: current })
  return pages.length ? pages : [{ text }]
}

function decodeXmlEntities(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}
