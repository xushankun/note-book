#!/usr/bin/env node
/**
 * 最小 zip 解包器，纯 Node 内置模块（zlib），零依赖。
 *
 * 为什么需要它：
 *   备份文件是 zip 格式，但扩展名是 .nbbackup。Windows 的 Expand-Archive
 *   按扩展名判类型，会直接拒绝；原来用 python zipfile 解，但 CI 的 Windows
 *   runner 没有 python。
 *
 * 只实现用到的那部分：中央目录解析 + stored/deflate 两种压缩方式。
 * 不支持 zip64、加密、分卷 —— 备份文件不会用到这些。
 *
 * 用法：
 *   node scripts/unzip.mjs <src.nbbackup> <dstDir>
 *   node scripts/unzip.mjs <src.nbbackup> --list
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50

/** 从尾部往前找 End Of Central Directory */
function findEocd(buf) {
  // EOCD 固定 22 字节，注释最长 65535
  const min = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

/** 解析中央目录，返回条目数组 */
export function listZip(buf) {
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('不是合法的 zip：找不到 EOCD')

  const count = buf.readUInt16LE(eocd + 10)
  const cenSize = buf.readUInt32LE(eocd + 12)
  const cenOff = buf.readUInt32LE(eocd + 16)

  if (cenOff + cenSize > buf.length) {
    throw new Error('中央目录越界，文件可能被截断')
  }

  const entries = []
  let p = cenOff
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== CEN_SIG) {
      throw new Error(`第 ${i} 个中央目录项签名不对（偏移 ${p}）`)
    }
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)

    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      uncompSize: buf.readUInt32LE(p + 24),
      crc32: buf.readUInt32LE(p + 16),
      localOff,
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** 取出单个条目的内容 */
export function readEntry(buf, entry) {
  const p = entry.localOff
  if (buf.readUInt32LE(p) !== LOC_SIG) {
    throw new Error(`${entry.name}: 本地文件头签名不对`)
  }
  // 本地头的 name/extra 长度可能与中央目录不同，必须重新读
  const nameLen = buf.readUInt16LE(p + 26)
  const extraLen = buf.readUInt16LE(p + 28)
  const dataOff = p + 30 + nameLen + extraLen
  const raw = buf.subarray(dataOff, dataOff + entry.compSize)

  if (entry.method === 0) return Buffer.from(raw) // stored
  if (entry.method === 8) return zlib.inflateRawSync(raw) // deflate
  throw new Error(`${entry.name}: 不支持的压缩方式 ${entry.method}`)
}

/* ---------------- CLI ---------------- */

function main() {
  const [src, dst] = process.argv.slice(2)
  if (!src || !dst) {
    console.error('用法: node scripts/unzip.mjs <src> <dstDir|--list>')
    process.exit(2)
  }

  const buf = fs.readFileSync(src)
  const entries = listZip(buf).filter((e) => !e.name.endsWith('/'))

  if (dst === '--list') {
    for (const e of entries) {
      console.log(`${String(e.uncompSize).padStart(9)}  ${e.name}`)
    }
    return
  }

  fs.mkdirSync(dst, { recursive: true })
  for (const e of entries) {
    const out = path.join(dst, e.name)
    // 防目录穿越
    if (!out.startsWith(path.resolve(dst))) {
      throw new Error(`拒绝写入目录外路径：${e.name}`)
    }
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, readEntry(buf, e))
  }
  console.log(`解出 ${entries.length} 个文件到 ${dst}`)
}

// Windows 下 process.argv[1] 是盘符路径，import.meta.url 是 file:///C:/...
// 直接比较不可靠，改为用 pathToFileURL 归一化。
const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  } catch {
    return false
  }
})()

if (isMain) {
  main()
}
