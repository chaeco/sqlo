#!/usr/bin/env node
/**
 * README contract check.
 *
 * The five @chaeco packages share one README template so that a reader (or an
 * LLM) can open any of them and know where things are. This script keeps that
 * promise enforceable instead of aspirational: it validates README.md and the
 * Chinese edition against the same rule set and exits non-zero on any drift.
 *
 *   node scripts/check-readme.mjs
 *
 * Rules:
 *   1. `# <package name>` exactly once, no other H1.
 *   2. Intro block: one-line definition, optional badges, then the bold nav
 *      line linking README / Chinese edition / CHANGELOG / llms.txt / AGENTS.md
 *      in that order. No bullet list, no horizontal rule, no placeholder prose.
 *   3. Exactly these H2, in this order:
 *      Install, Quick start, API, Behavior, Errors, Compatibility, Docs, License
 *      (安装, 快速开始, API, 行为, 错误, 兼容性, 文档, 许可证)
 *   4. Install and Quick start carry no H3; Install opens with a bash block
 *      running `npm install <package name>`.
 *   5. API holds only `### Options`, `### Types` and backticked signatures, and
 *      the signatures form one contiguous block. Every signature that takes
 *      parameters is followed by a five-column parameter table.
 *   6. Behavior holds at least two semantic H3.
 *   7. Errors, Compatibility and Docs each hold exactly one table with the
 *      fixed header for that section; Docs lists at least two files.
 *   8. License is a paragraph: no H3, no table.
 *   9. English and Chinese editions agree on H2 count, H3 count, Behavior H3
 *      count, the code-fence language sequence and the table header sequence.
 *
 * Zero dependencies; runs on Node 18+.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const ZH_FILE = ['README.zh-CN.md', 'README-zh.md'].find((f) => fs.existsSync(path.join(root, f)))
if (!ZH_FILE) {
  console.error('check-readme: no Chinese README (README.zh-CN.md or README-zh.md)')
  process.exit(1)
}

const EN_H2 = ['Install', 'Quick start', 'API', 'Behavior', 'Errors', 'Compatibility', 'Docs', 'License']
const ZH_H2 = ['安装', '快速开始', 'API', '行为', '错误', '兼容性', '文档', '许可证']
const HEADERS = {
  en: {
    errors: ['Code / message', 'When it is raised', 'How to handle'],
    compatibility: ['Item', 'Value', 'Notes'],
    docs: ['File', 'Contents'],
    params: ['Param', 'Type', 'Required', 'Default', 'Description']
  },
  zh: {
    errors: ['报错 / 消息', '触发条件', '处理方式'],
    compatibility: ['项目', '取值', '说明'],
    docs: ['文件', '内容'],
    params: ['参数', '类型', '必填', '默认值', '说明']
  }
}
// H3 allowed inside API besides signatures
const API_EXTRA_H3 = ['Options', 'Types', '选项', '类型']
const errors = []

function report(file, line, message) {
  errors.push(`${file}:${line}  ${message}`)
}

/** Split a markdown file into headings with their body lines (fences skipped). */
function outline(text) {
  const nodes = []
  let current = null
  let fence = false
  const lines = text.split('\n')
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      fence = !fence
      if (current) current.body.push(line)
      return
    }
    const heading = !fence && line.match(/^(#{1,6})\s+(.+?)\s*$/)
    if (heading) {
      current = { level: heading[1].length, text: heading[2], line: index + 1, body: [] }
      nodes.push(current)
      return
    }
    if (current) current.body.push(line)
  })
  return nodes
}

/** Tables inside a markdown fragment: header cells plus body row count. */
function tables(text) {
  const found = []
  let fence = false
  const lines = text.split('\n')
  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) {
      fence = !fence
      continue
    }
    if (fence) continue
    if (/^\s*\|/.test(lines[i]) && /^\s*\|[\s:|-]+\|?\s*$/.test(lines[i + 1] || '')) {
      let rows = 0
      let j = i + 2
      while (j < lines.length && /^\s*\|/.test(lines[j])) {
        rows++
        j++
      }
      found.push({ header: cells(lines[i]), rows })
      i = j - 1
    }
  }
  return found
}

const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index])

/** Locate an H2 section: its heading node and every node nested under it. */
function section(nodes, title) {
  const start = nodes.findIndex((n) => n.level === 2 && n.text === title)
  if (start < 0) return null
  const nested = []
  for (let i = start + 1; i < nodes.length && nodes[i].level > 2; i++) nested.push(nodes[i])
  return { node: nodes[start], nested, body: nodes[start].body.join('\n') }
}

function main() {
  const langs = [
    { key: 'en', file: 'README.md', h2: EN_H2 },
    { key: 'zh', file: ZH_FILE, h2: ZH_H2 }
  ]
  const facts = {}

  for (const lang of langs) {
    const text = fs.readFileSync(path.join(root, lang.file), 'utf8')
    const nodes = outline(text)
    const rules = HEADERS[lang.key]
    const lines = text.split('\n')

    // 1. single H1 carrying the package name
    const h1 = nodes.filter((n) => n.level === 1)
    if (h1.length !== 1) report(lang.file, 1, `expected exactly one H1, found ${h1.length}`)
    else if (h1[0].text !== pkg.name) report(lang.file, h1[0].line, `H1 should be "${pkg.name}", found "${h1[0].text}"`)

    // 2. intro block
    const firstH2Line = lines.findIndex((line) => /^##\s/.test(line))
    const intro = lines.slice(1, firstH2Line).filter((line) => line.trim())
    if (intro.length === 0) report(lang.file, 2, 'missing definition line')
    else {
      const definition = intro[0].trim()
      if (/^[-*+]\s|^\d+\.\s/.test(definition)) report(lang.file, 2, 'definition line is a bullet')
      if (definition.startsWith('>')) report(lang.file, 2, 'definition line must not be a blockquote')
      if (/one sentence[:：]/i.test(definition)) report(lang.file, 2, 'definition line leaks template prose ("One sentence:")')
      if (definition.length > 240) report(lang.file, 2, `definition line is ${definition.length} chars (max 240)`)
    }
    if (intro.some((line) => /^[-*+]\s|^\d+\.\s/.test(line.trim()))) {
      report(lang.file, 2, 'intro block contains a bullet list')
    }
    if (intro.some((line) => /^---+\s*$/.test(line.trim()))) report(lang.file, 2, 'intro block contains a horizontal rule')
    const navIndex = intro.findIndex((line) => line.includes('[AGENTS.md]') && line.trim().startsWith('**'))
    if (navIndex < 0) {
      report(lang.file, 2, 'missing bold nav line linking AGENTS.md')
    } else {
      const targets = [...intro[navIndex].matchAll(/\]\(([^)#\s]+)/g)].map((m) => m[1].replace(/^\.\//, ''))
      const wanted = ['README.md', ZH_FILE, 'CHANGELOG.md', 'llms.txt', 'AGENTS.md']
      if (!same(targets, wanted)) report(lang.file, 2, `nav line targets [${targets.join(', ')}], expected [${wanted.join(', ')}]`)
      if (intro.slice(navIndex + 1).length) report(lang.file, 2, 'content after the nav line (move it into a section)')
      if (navIndex !== intro.length - 1) report(lang.file, 2, 'nav line must be the last line of the intro block')
    }

    // 3. H2 skeleton
    const h2 = nodes.filter((n) => n.level === 2).map((n) => n.text)
    if (!same(h2, lang.h2)) report(lang.file, 1, `H2 sequence: [${h2.join(' | ')}]`)

    // 4. Install / Quick start
    const install = section(nodes, lang.h2[0])
    if (install) {
      if (install.nested.length) report(lang.file, install.node.line, 'Install must not contain H3')
      const fence = install.body.match(/^\s*```(\S*)/m)
      if (!fence || fence[1] !== 'bash') report(lang.file, install.node.line, 'Install must open with a ```bash block')
      else if (!/npm install\s+(\S+)/.test(install.body) || !install.body.includes(pkg.name)) {
        report(lang.file, install.node.line, `Install example should run "npm install ${pkg.name}"`)
      }
    }
    const quick = section(nodes, lang.h2[1])
    if (quick && quick.nested.length) report(lang.file, quick.node.line, 'Quick start must not contain H3')

    // 5. API
    const api = section(nodes, lang.h2[2])
    let symbolCount = 0
    if (api) {
      const h3 = api.nested.filter((n) => n.level === 3)
      for (const node of h3) {
        const isSignature = /^`[^`]+`$/.test(node.text)
        if (!isSignature && !API_EXTRA_H3.includes(node.text)) {
          report(lang.file, node.line, `API heading "${node.text}" is neither Options/Types nor a backticked signature`)
        }
        if (isSignature) {
          symbolCount++
          if (/^`[^`]*\([^)]+\)/.test(node.text) && !tables(node.body.join('\n')).some((t) => same(t.header, rules.params))) {
            report(lang.file, node.line, `signature "${node.text}" is missing its ${rules.params.length}-column parameter table`)
          }
        }
      }
      const symbolIndexes = h3.map((n, i) => (/^`/.test(n.text) ? i : -1)).filter((i) => i >= 0)
      const contiguous = symbolIndexes.every((value, i) => i === 0 || value === symbolIndexes[i - 1] + 1)
      if (!contiguous) report(lang.file, api.node.line, 'API signatures must form one contiguous block')
      const optionsAt = h3.findIndex((n) => n.text === 'Options' || n.text === '选项')
      if (optionsAt >= 0 && symbolIndexes.length && optionsAt > symbolIndexes[0]) {
        report(lang.file, h3[optionsAt].line, '### Options must come before the signatures')
      }
    }

    // 6. Behavior
    const behavior = section(nodes, lang.h2[3])
    const behaviorH3 = behavior ? behavior.nested.filter((n) => n.level === 3).length : 0
    if (behaviorH3 < 2) report(lang.file, behavior ? behavior.node.line : 1, `Behavior needs at least 2 H3, found ${behaviorH3}`)

    // 7. three single-table sections
    for (const [index, key] of [
      [4, 'errors'],
      [5, 'compatibility'],
      [6, 'docs']
    ]) {
      const part = section(nodes, lang.h2[index])
      if (!part) continue
      const found = tables(part.body)
      const matches = found.filter((t) => same(t.header, rules[key]))
      if (matches.length === 0) {
        report(lang.file, part.node.line, `missing table with header [${rules[key].join(' | ')}]; found ${JSON.stringify(found.map((t) => t.header.join('|')))}`)
      } else {
        if (found.length > 1) report(lang.file, part.node.line, `${found.length} tables found, expected exactly 1`)
        if (key === 'docs' && matches[0].rows < 2) report(lang.file, part.node.line, 'Docs table needs at least 2 rows')
        if (key === 'docs') {
          for (const required of ['AGENTS.md', 'llms.txt']) {
            if (!part.body.includes(required)) report(lang.file, part.node.line, `Docs section should mention ${required}`)
          }
        }
      }
    }

    // 8. License
    const license = section(nodes, lang.h2[7])
    if (license) {
      if (license.nested.length) report(lang.file, license.node.line, 'License must not contain H3')
      if (tables(license.body).length) report(lang.file, license.node.line, 'License must not contain a table')
    }

    facts[lang.key] = {
      h2: h2.length,
      h3: nodes.filter((n) => n.level === 3).length,
      behaviorH3,
      symbols: symbolCount,
      fences: [...text.matchAll(/^\s*```(\S+)/gm)].map((m) => m[1]),
      // header text is translated, so parity compares the table shape only: columns x body rows
      tableShapes: tables(text).map((t) => `${t.header.length}x${t.rows}`)
    }
  }

  // 9. English / Chinese parity
  const en = facts.en
  const zh = facts.zh
  const parity = [
    ['H2 count', en.h2, zh.h2],
    ['H3 count', en.h3, zh.h3],
    ['Behavior H3 count', en.behaviorH3, zh.behaviorH3],
    ['API symbol count', en.symbols, zh.symbols]
  ]
  for (const [label, a, b] of parity) {
    if (a !== b) report(`${'README.md ↔ ' + ZH_FILE}`, 1, `${label}: ${a} vs ${b}`)
  }
  if (en.fences.join(',') !== zh.fences.join(',')) {
    report('README.md ↔ ' + ZH_FILE, 1, `code-fence language sequence differs:\n    en: ${en.fences.join(',')}\n    zh: ${zh.fences.join(',')}`)
  }
  if (en.tableShapes.join(',') !== zh.tableShapes.join(',')) {
    report(
      'README.md ↔ ' + ZH_FILE,
      1,
      `table shapes differ (columns x rows):\n    en: ${en.tableShapes.join(', ')}\n    zh: ${zh.tableShapes.join(', ')}`
    )
  }

  if (errors.length) {
    console.error(`check-readme: ${errors.length} problem(s) in ${pkg.name}`)
    for (const line of errors) console.error('  ' + line)
    process.exit(1)
  }
  console.log(
    `check-readme: ${pkg.name} ok — ${en.h2} sections, ${en.symbols} signatures, ${zh.h3} H3 per language, ${en.fences.length} code blocks`
  )
}

main()
