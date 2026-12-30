// 内网穿透的 HTTPS 终结需要一张 TLS 证书。用户不一定有域名，也不一定备好证书，
// 所以这里自带一个只用 Node 的自签名证书生成器（不调 openssl、不引第三方依赖，
// Linux / Windows / macOS 行为一致），生成出来的证书给自己用，重启复用同一张。
//
// 输出两张 PEM：
//   cert: X.509 v3，SHA-256 签名，SAN 含 localhost、主机名与本机 IPv4 地址
//   key:  PKCS#8 私钥（RSA 2048）
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { hostname, networkInterfaces } from 'node:os'

const UTF8_STRING = 0x0c
const SEQUENCE = 0x30
const SET = 0x31
const INTEGER = 0x02
const BIT_STRING = 0x03
const OCTET_STRING = 0x04
const OID = 0x06
const NULL = 0x05
const BOOLEAN = 0x01
const UTC_TIME = 0x17
const GENERALIZED_TIME = 0x18

export const SHA256_WITH_RSA = '1.2.840.113549.1.1.11'
const OID_COMMON_NAME = '2.5.4.3'
const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_SUBJECT_ALT_NAME = '2.5.29.17'
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'

function derLength(length) {
  if (length < 0x80) return Buffer.from([length])
  const bytes = []
  let n = length
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n = Math.floor(n / 256)
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

/** 一个 DER 结构单元：tag + 长度 + 内容。 */
function tlv(tag, value) {
  return Buffer.concat([Buffer.from([tag]), derLength(value.length), value])
}

function sequence(...items) {
  return tlv(SEQUENCE, Buffer.concat(items))
}

function setOf(...items) {
  return tlv(SET, Buffer.concat(items))
}

function integer(value) {
  let buf = Buffer.isBuffer(value) ? value : Buffer.from([value])
  // DER 的 INTEGER 是有符号的：最高位为 1 要补一个 0x00 才表示正数。
  if (buf.length === 0) buf = Buffer.from([0])
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf])
  return tlv(INTEGER, buf)
}

function oid(dotted) {
  const parts = dotted.split('.').map(Number)
  const bytes = [parts[0] * 40 + parts[1]]
  for (const part of parts.slice(2)) {
    const chunks = []
    let n = part
    do {
      chunks.unshift(n & 0x7f)
      n = Math.floor(n / 128)
    } while (n > 0)
    for (let i = 0; i < chunks.length - 1; i += 1) bytes.push(chunks[i] | 0x80)
    bytes.push(chunks[chunks.length - 1])
  }
  return tlv(OID, Buffer.from(bytes))
}

function utf8(text) {
  return tlv(UTF8_STRING, Buffer.from(String(text), 'utf8'))
}

function bitString(buf, unusedBits = 0) {
  return tlv(BIT_STRING, Buffer.concat([Buffer.from([unusedBits]), buf]))
}

function octetString(buf) {
  return tlv(OCTET_STRING, buf)
}

function timeValue(date) {
  const pad = (n) => String(n).padStart(2, '0')
  const year = date.getUTCFullYear()
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  if (year >= 2050) return tlv(GENERALIZED_TIME, Buffer.from(`${year}${rest}`, 'ascii'))
  return tlv(UTC_TIME, Buffer.from(`${pad(year % 100)}${rest}`, 'ascii'))
}

function nameDer(commonName) {
  return sequence(setOf(sequence(oid(OID_COMMON_NAME), utf8(commonName))))
}

function ipv4ToBuffer(text) {
  const parts = String(text).trim().split('.')
  if (parts.length !== 4) return null
  const octets = parts.map((part) => Number(part))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return Buffer.from(octets)
}

function pem(label, der) {
  const body = der.toString('base64').match(/.{1,64}/g) || []
  return `-----BEGIN ${label}-----\n${body.join('\n')}\n-----END ${label}-----\n`
}

function defaultDnsNames() {
  const names = new Set(['localhost', 'localhost.localdomain'])
  try {
    const name = hostname().trim()
    if (name) names.add(name)
  } catch {
    // 取不到主机名也不影响自签名证书本身。
  }
  return [...names]
}

function defaultIpAddresses() {
  const addresses = new Set(['127.0.0.1'])
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list || []) {
        if (item.family !== 'IPv4' || item.internal) continue
        if (ipv4ToBuffer(item.address)) addresses.add(item.address)
      }
    }
  } catch {
    // 同上：枚举网卡失败时只保留回环地址。
  }
  return [...addresses]
}

function cleanList(input, fallback) {
  const list = (Array.isArray(input) ? input : String(input ?? '').split(/[,\s]+/))
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  return list.length > 0 ? [...new Set(list)] : fallback
}

/**
 * 生成一张自签名证书。
 *
 * @param {object} [options]
 * @param {number} [options.days] 有效期（天），默认 3650
 * @param {string} [options.commonName] 证书主题 CN
 * @param {string[]} [options.dnsNames] SAN 里的域名，默认 localhost + 本机主机名
 * @param {string[]} [options.ipAddresses] SAN 里的 IPv4，默认 127.0.0.1 + 本机网卡地址
 * @returns {{ cert: string, key: string, fingerprint256: string }}
 */
export function generateSelfSignedCertificate(options = {}) {
  const days = Number.isFinite(Number(options.days)) && Number(options.days) > 0 ? Number(options.days) : 3650
  const commonName = String(options.commonName || 'Pilot Tunnel').slice(0, 64) || 'Pilot Tunnel'
  const dnsNames = cleanList(options.dnsNames, defaultDnsNames())
  const ipAddresses = cleanList(options.ipAddresses, defaultIpAddresses()).filter((ip) => ipv4ToBuffer(ip))

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const serial = randomBytes(16)
  serial[0] = (serial[0] & 0x7f) || 1

  const signatureAlgorithm = sequence(oid(SHA256_WITH_RSA), tlv(NULL, Buffer.alloc(0)))
  const issuer = nameDer(commonName)
  const validity = sequence(
    timeValue(new Date(Date.now() - 24 * 3600 * 1000)),
    timeValue(new Date(Date.now() + days * 24 * 3600 * 1000)),
  )
  const sanEntries = [
    ...dnsNames.map((dns) => tlv(0x82, Buffer.from(dns, 'ascii'))),
    ...ipAddresses.map((ip) => tlv(0x87, ipv4ToBuffer(ip))),
  ]
  const extensions = sequence(
    // basicConstraints: CA:FALSE（critical）
    sequence(
      oid(OID_BASIC_CONSTRAINTS),
      tlv(BOOLEAN, Buffer.from([0xff])),
      octetString(sequence()),
    ),
    // keyUsage: digitalSignature + keyEncipherment（critical），即 openssl 的 03 02 05 a0
    sequence(
      oid(OID_KEY_USAGE),
      tlv(BOOLEAN, Buffer.from([0xff])),
      octetString(bitString(Buffer.from([0xa0]), 5)),
    ),
    // extKeyUsage: serverAuth
    sequence(oid(OID_EXT_KEY_USAGE), octetString(sequence(oid(OID_SERVER_AUTH)))),
    // subjectAltName: 浏览器/Node 认名字都看它，CN 已基本被忽略
    sequence(oid(OID_SUBJECT_ALT_NAME), octetString(sequence(...sanEntries))),
  )
  const tbsCertificate = sequence(
    tlv(0xa0, integer(2)), // version: v3
    integer(serial),
    signatureAlgorithm,
    issuer,
    validity,
    issuer,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, extensions),
  )
  const signatureValue = sign('sha256', tbsCertificate, privateKey)
  const certificateDer = sequence(tbsCertificate, signatureAlgorithm, bitString(signatureValue))
  const cert = pem('CERTIFICATE', certificateDer)
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' })

  // 生成完立刻解析一遍：DER 组错时在这里就炸，不要等到 TLS 握手才报。
  const parsed = new X509Certificate(cert)
  if (!parsed.checkPrivateKey(privateKey)) {
    throw new Error('自签名证书与私钥不匹配')
  }
  return { cert, key, fingerprint256: parsed.fingerprint256 }
}
