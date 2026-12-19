#!/usr/bin/env node
/**
 * 安卓 APK 一键发布到服务端 OTA 通道。
 *
 * 用法：
 *   HOLLY_ADMIN_PASSWORD=xxx node scripts/publish-apk.mjs \
 *     --file android/app/build/outputs/apk/phone/debug/app-phone-debug.apk \
 *     --flavor phone \
 *     --changelog "修复 xxx" [--force] \
 *     [--server http://localhost:3099] [--user admin] [--password xxx]
 *
 * 默认行为：
 * - packageName / versionCode / versionName 从 android/app/build.gradle.kts 自动读取
 *   （--flavor 决定 applicationId：phone=com.tiejiang.hollymusic / car=com.luna.music）
 * - 也可以手动传 --package / --version-code / --version-name 覆盖
 * - 服务端地址取 --server 或环境变量 HOLLY_SERVER，默认 http://localhost:3099
 * - 管理员账号取 --user/--password 或环境变量 HOLLY_ADMIN_USER（默认 admin）/ HOLLY_ADMIN_PASSWORD
 *
 * 流程：POST /api/auth/login 拿会话 cookie → POST /api/admin/app-releases（multipart）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) {
      args._.push(a)
      continue
    }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      args[key] = true
    } else {
      args[key] = next
      i++
    }
  }
  return args
}

/** 从 build.gradle.kts 读 versionCode / versionName 与 flavor 的 applicationId */
export function readAndroidBuildInfo(gradleText, flavor) {
  const versionCode = gradleText.match(/versionCode\s*=\s*(\d+)/)?.[1]
  const versionName = gradleText.match(/versionName\s*=\s*"([^"]+)"/)?.[1]
  // flavor 块：create("phone") { ... applicationId = "..." }
  let packageName = null
  if (flavor) {
    const re = new RegExp(`create\\("${flavor}"\\)\\s*\\{([\\s\\S]*?)\\}`)
    packageName = gradleText.match(re)?.[1]?.match(/applicationId\s*=\s*"([^"]+)"/)?.[1] ?? null
  }
  if (!packageName) {
    packageName = gradleText.match(/defaultConfig\s*\{[\s\S]*?applicationId\s*=\s*"([^"]+)"/)?.[1] ?? null
  }
  return {
    versionCode: versionCode ? parseInt(versionCode, 10) : null,
    versionName: versionName ?? null,
    packageName,
  }
}

function collectCookies(res) {
  const raw =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie().join('; ')
      : res.headers.get('set-cookie') || ''
  const cookies = {}
  for (const m of raw.matchAll(/(holly_[a-z_]+)=([^;,\s]+)/g)) {
    cookies[m[1]] = m[2]
  }
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const server = String(args.server || process.env.HOLLY_SERVER || 'http://localhost:3099').replace(/\/+$/, '')
  const user = String(args.user || process.env.HOLLY_ADMIN_USER || 'admin')
  const password = args.password ? String(args.password) : process.env.HOLLY_ADMIN_PASSWORD || ''
  const flavor = args.flavor ? String(args.flavor) : ''

  if (!args.file) {
    console.error('缺少 --file <apk 路径>')
    process.exit(1)
  }
  const filePath = path.resolve(process.cwd(), String(args.file))
  if (!fs.existsSync(filePath)) {
    console.error(`找不到 APK：${filePath}`)
    process.exit(1)
  }
  if (!password) {
    console.error('缺少管理员密码：传 --password 或设置环境变量 HOLLY_ADMIN_PASSWORD')
    process.exit(1)
  }

  const gradlePath = path.join(ROOT, 'android', 'app', 'build.gradle.kts')
  const gradleText = fs.existsSync(gradlePath) ? fs.readFileSync(gradlePath, 'utf8') : ''
  const info = gradleText ? readAndroidBuildInfo(gradleText, flavor) : {}

  const packageName = args.package ? String(args.package) : info.packageName
  const versionCode = args['version-code'] ? parseInt(String(args['version-code']), 10) : info.versionCode
  const versionName = args['version-name'] ? String(args['version-name']) : info.versionName
  if (!packageName) throw new Error('无法确定 packageName：传 --package 或 --flavor phone|car')
  if (!versionCode) throw new Error('无法确定 versionCode：传 --version-code')
  if (!versionName) throw new Error('无法确定 versionName：传 --version-name')

  const changelog = args.changelog ? String(args.changelog) : ''
  const force = !!args.force
  const size = fs.statSync(filePath).size

  console.log(`→ 登录 ${server} (${user})`)
  const loginRes = await fetch(`${server}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: user, password }),
  })
  const loginJson = await loginRes.json().catch(() => ({}))
  if (!loginRes.ok || !loginJson?.success) {
    throw new Error(`登录失败: ${loginJson?.error?.message || loginRes.status}`)
  }
  const cookie = collectCookies(loginRes)
  if (!cookie) throw new Error('登录成功但未拿到会话 cookie')

  console.log(`→ 上传 ${path.basename(filePath)} (${(size / 1024 / 1024).toFixed(1)}MB)`)
  console.log(`  包名=${packageName} versionName=${versionName} versionCode=${versionCode} force=${force}`)
  const form = new FormData()
  form.append('packageName', packageName)
  form.append('versionCode', String(versionCode))
  form.append('versionName', versionName)
  if (changelog) form.append('changelog', changelog)
  if (force) form.append('force', 'true')
  const buf = fs.readFileSync(filePath)
  form.append('file', new Blob([buf], { type: 'application/vnd.android.package-archive' }), path.basename(filePath))

  const upRes = await fetch(`${server}/api/admin/app-releases`, {
    method: 'POST',
    headers: { cookie },
    body: form,
  })
  const upJson = await upRes.json().catch(() => ({}))
  if (!upRes.ok || !upJson?.success) {
    throw new Error(`发布失败: ${upJson?.error?.message || upRes.status}`)
  }
  const r = upJson.data
  console.log('✓ 发布成功')
  console.log(`  id=${r.id} ${r.packageName} v${r.versionName} (${r.versionCode}) ${(r.fileSize / 1024 / 1024).toFixed(1)}MB`)
  console.log(`  sha256=${r.sha256}`)
  console.log(`  下载=${server}${r.url}`)
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((e) => {
    console.error('✗', e?.message || e)
    process.exit(1)
  })
}
