// 中继器自带的 TLS 终结：装了中继器就能直接对外提供 https / wss://，不用再在前面放 nginx。
//
// 证书有两种给法，任选其一（不能同时给）：
//   文件：TLS_CERT_FILE=/etc/letsencrypt/live/relay.example.com/fullchain.pem
//         TLS_KEY_FILE=/etc/letsencrypt/live/relay.example.com/privkey.pem
//   内联：TLS_CERT="-----BEGIN CERTIFICATE-----\n..." TLS_KEY="-----BEGIN PRIVATE KEY-----\n..."
//         （systemd 的 Environment= 写不进真实换行，所以字面量 \n 会还原成换行）
// 可选：TLS_CA_FILE 追加中间证书链、TLS_KEY_PASSPHRASE 给加密私钥。
//
// 只给一半就抛错，让中继起不来：宁可装错时立刻报出来，也不要以为开了 TLS 其实还在明文监听。
import { readFileSync } from 'node:fs'
import { createSecureContext } from 'node:tls'

/** 把「文件」或「内联」两种写法读成一段 PEM 文本；都没给返回空串 */
function readMaterial(env, fileKey, inlineKey, label) {
  const file = String(env[fileKey] ?? '').trim()
  const raw = env[inlineKey] == null ? '' : String(env[inlineKey])
  // systemd unit 里只能用一行写 PEM，所以把字面量 \n 还原成换行（普通换行不受影响）。
  const inline = raw.replace(/\\n/g, '\n').trim()
  if (file && inline) {
    throw new Error(`${fileKey} 与 ${inlineKey} 只能设置一个（${label}）`)
  }
  if (file) {
    try {
      return { text: readFileSync(file, 'utf8'), source: `${fileKey}=${file}` }
    } catch (error) {
      throw new Error(`读不到${label}文件 ${file}（${error.code || error.message}）`)
    }
  }
  if (inline) return { text: inline, source: `${inlineKey}（内联）` }
  return { text: '', source: '' }
}

/**
 * 读取 TLS 配置。
 * 返回 null = 没配证书，中继继续以明文 http 监听（放在 nginx / Caddy 后面的老用法）。
 * 返回 { cert, key, ca?, passphrase?, source, options } = 自己终结 TLS。
 * 配置写错（缺一半、文件读不到、证书与私钥不匹配）时抛错。
 */
export function loadTls(env = process.env) {
  const cert = readMaterial(env, 'TLS_CERT_FILE', 'TLS_CERT', '证书')
  const key = readMaterial(env, 'TLS_KEY_FILE', 'TLS_KEY', '私钥')
  if (!cert.text && !key.text) return null
  if (!cert.text) throw new Error('设置了私钥但没有证书：请同时给 TLS_CERT_FILE 或 TLS_CERT')
  if (!key.text) throw new Error('设置了证书但没有私钥：请同时给 TLS_KEY_FILE 或 TLS_KEY')

  const options = { cert: cert.text, key: key.text }
  const caFile = String(env.TLS_CA_FILE ?? '').trim()
  if (caFile) {
    try {
      options.ca = readFileSync(caFile, 'utf8')
    } catch (error) {
      throw new Error(`读不到证书链文件 ${caFile}（${error.code || error.message}）`)
    }
  }
  const passphrase = String(env.TLS_KEY_PASSPHRASE ?? '')
  if (passphrase) options.passphrase = passphrase

  // 启动时就把坏证书 / 不匹配的密钥挡下来，而不是等第一个客户端握手失败。
  try {
    createSecureContext(options)
  } catch (error) {
    throw new Error(`证书与私钥不可用：${error.message}`)
  }

  return {
    cert: options.cert,
    key: options.key,
    ca: options.ca,
    source: [cert.source, key.source].filter(Boolean).join(' '),
    options,
  }
}

/** 测试与排障用：一眼看出这次启动是明文还是 TLS */
export function describeTls(env = process.env) {
  try {
    const tls = loadTls(env)
    return tls ? `tls enabled (${tls.source})` : 'tls disabled (plain http)'
  } catch (error) {
    return `tls misconfigured: ${error.message}`
  }
}
