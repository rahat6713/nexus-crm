import { env } from '../config/env.js'
import multer from 'multer'
import { safeAttachmentName } from '../../../shared/attachmentName.mjs'
export { safeAttachmentName } from '../../../shared/attachmentName.mjs'
import { ProviderError } from '../providers/http.js'
import { StoredEmailAttachment } from '../models/index.js'

export const emailAttachmentLimit = 5 * 1024 * 1024
export const attachmentPartPattern = /^[\w.-]{1,100}$/
const formats = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', txt: 'text/plain', csv: 'text/csv'
}
export const documentTypes = ['application/pdf', 'image/png', 'image/jpeg']

function validPng(bytes) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return false
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false
  let imageData = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + length + 12
    if (end > bytes.length) return false
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') imageData = true
    if (type === 'IEND') return imageData && length === 0 && end === bytes.length
    offset = end
  }
  return false
}

function validText(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return Boolean(text.trim()) &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text) &&
      !/^\s*<(?:!doctype\b|\?xml\b|html\b|script\b|svg\b|iframe\b|object\b)/i.test(text)
  } catch { return false }
}

const checks = {
  'application/pdf': bytes => /^%PDF-[12]\.\d[\r\n]/.test(bytes.subarray(0, 12).toString('ascii')) &&
    /startxref\s+\d+\s+%%EOF\s*$/.test(bytes.subarray(-2048).toString('latin1')),
  'image/png': validPng,
  'image/jpeg': bytes => bytes.length >= 20 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 &&
    bytes.at(-2) === 255 && bytes.at(-1) === 217 && bytes.indexOf(Buffer.from([255, 218])) > 2,
  'image/gif': bytes => bytes.length >= 20 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) &&
    bytes.readUInt16LE(6) > 0 && bytes.readUInt16LE(8) > 0 && bytes.at(-1) === 0x3b,
  'image/webp': bytes => bytes.length >= 20 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.readUInt32LE(4) + 8 === bytes.length && bytes.toString('ascii', 8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16)),
  'text/plain': validText, 'text/csv': validText
}

export function validateAttachment(bytes, filename, declaredType, allowed = Object.values(formats)) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new ProviderError('The attachment is empty or unreadable.', 400)
  if (bytes.length > emailAttachmentLimit) throw new ProviderError('Attachment exceeds the 5 MiB limit.', 413)
  const name = safeAttachmentName(filename)
  const mime = formats[name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase()]
  const declared = declaredType?.split(';')[0].trim().toLowerCase()
  const compatible = !declared || declared === 'application/octet-stream' || declared === mime ||
    (mime === 'text/csv' && declared === 'text/plain')
  if (!mime || !allowed.includes(mime) || !compatible || !checks[mime](bytes)) {
    throw new ProviderError('The attachment type or contents are unsupported. Use a valid ' +
      (allowed === documentTypes ? 'PDF, PNG, or JPEG file.' : 'PDF, PNG, JPEG, GIF, WebP, UTF-8 text, or CSV file.'), 415)
  }
  return { name, bytes, mime }
}

export function attachmentUpload(field, fields, allowed) {
  const fileSize = env.PUBLIC_DEMO === 'true' ? 256 * 1024 : emailAttachmentLimit + 1
  const upload = multer({ limits: { files: 1, fileSize, fields, fieldSize: 8192, parts: fields + 2 } }).single(field)
  return (req, res, next) => upload(req, res, error => {
    if (error || !req.file) return next(error)
    try {
      const file = validateAttachment(req.file.buffer, req.file.originalname, req.file.mimetype, allowed)
      req.file = { ...req.file, submittedName: req.file.originalname, originalname: file.name, mimetype: file.mime }
      next()
    } catch (failure) { next(failure) }
  })
}

export function sendAttachment(res, file) {
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' })
    .attachment(safeAttachmentName(file.name)).type('application/octet-stream').send(file.bytes)
}

export async function storedEmailAttachment(tenant, source, messageId, part) {
  const record = await StoredEmailAttachment.findOne({ ...tenant, source, messageId, part }).select('+bytes')
  return record ? validateAttachment(Buffer.from(record.bytes), record.name, record.mime) : null
}
