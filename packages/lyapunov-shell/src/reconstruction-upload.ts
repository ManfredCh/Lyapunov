import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'

type Entry = Readonly<{ index: number; name: string; size: number; filename: string }>
const photo = new Set(['jpg', 'png', 'webp'])
const video = new Set(['mp4', 'mov', 'mkv', 'webm'])
const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
function manifestFor(files: unknown): readonly Entry[] {
  if (!Array.isArray(files) || files.length > 4096 || (files.length !== 1 && files.length < 8))
    throw Error('RECONSTRUCTION_MEDIA_COUNT')
  let total = 0
  const entries = Array.from(files, (file, index) => {
    const { name, size } = file ?? {}
    if (typeof name !== 'string' || /[\\/:\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 255)
      throw Error('RECONSTRUCTION_MEDIA_NAME')
    const ext = extname(name).slice(1).toLowerCase().replace(/^jpeg$/, 'jpg')
    if (!(files.length === 1 ? video : photo).has(ext)) throw Error('RECONSTRUCTION_MEDIA_TYPE')
    if (!Number.isSafeInteger(size) || size <= 0 || (total += size) > 4 * 1024 ** 3)
      throw Error('RECONSTRUCTION_MEDIA_SIZE')
    return { index, name, size, filename: ext }
  })
  // 客户端始终按原始索引发包。相同文件名也有不同编号。
  entries.slice().sort((a, b) => order.compare(a.name, b.name) || a.index - b.index)
    .forEach((entry, i) => { entry.filename = String(i + 1).padStart(6, '0') + '.' + entry.filename })
  return Object.freeze(entries.map(entry => Object.freeze(entry)))
}

// 只做容器签名快检。解码、实际帧数和重建结果由后续工具判定。
function signature(filename: string, head: Buffer): boolean {
  const starts = (hex: string) => head.subarray(0, hex.length / 2).toString('hex') === hex
  const box = head.toString('latin1', 4, 8)
  switch (extname(filename)) {
    case '.jpg': return starts('ffd8ff')
    case '.png': return starts('89504e470d0a1a0a')
    case '.webp': return head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP'
    case '.mkv': case '.webm': return starts('1a45dfa3')
    case '.mov': return ['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(box)
    case '.mp4': return box === 'ftyp'
    default: return false
  }
}

function same(a: Stats, b: Stats) { return a.dev === b.dev && a.ino === b.ino }
type Part = { offset: number; head: Buffer; owner?: Stats }

/** 宿主提供受信、独占的任务根；原始文件名仅用于展示和排序，不拼入路径。 */
export class ReconstructionUpload {
  private readonly parts: Part[]
  private state: 'open' | 'finished' | 'cancelled' = 'open'
  private pending?: Promise<unknown>
  private cleanup?: Promise<void>

  private constructor(readonly directory: string, readonly manifest: readonly Entry[], private readonly owner: Stats) {
    this.parts = manifest.map(() => ({ offset: 0, head: Buffer.alloc(0) }))
  }

  static async create(root: string, files: unknown): Promise<ReconstructionUpload> {
    const manifest = manifestFor(files)
    if (!isAbsolute(root)) throw Error('RECONSTRUCTION_ROOT')
    const path = resolve(root)
    if (path === dirname(path) || await realpath(dirname(path)) !== dirname(path)) throw Error('RECONSTRUCTION_ROOT')
    try { await mkdir(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!(await lstat(path)).isDirectory()) throw Error('RECONSTRUCTION_ROOT')
    const directory = join(path, 'input')
    await mkdir(directory, { mode: 0o700 })
    const owner = await lstat(directory)
    if (!owner.isDirectory()) throw Error('RECONSTRUCTION_INPUT_CHANGED')
    return new ReconstructionUpload(directory, manifest, owner)
  }

  private async checkDirectory() {
    if (await realpath(this.directory) !== this.directory || !same(this.owner, await lstat(this.directory)))
      throw Error('RECONSTRUCTION_INPUT_CHANGED')
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.state !== 'open') throw Error('RECONSTRUCTION_UPLOAD_CLOSED')
    if (this.pending) throw Error('RECONSTRUCTION_UPLOAD_BUSY')
    const task = work()
    this.pending = task
    try { return await task } finally { this.pending = undefined }
  }

  async append(index: number, offset: number, data: Buffer): Promise<number> {
    return this.exclusive(async () => {
      if (!Number.isSafeInteger(index) || index < 0 || index >= this.parts.length) throw Error('RECONSTRUCTION_INDEX')
      const part = this.parts[index]!, entry = this.manifest[index]!
      if (offset !== part.offset) throw Error('RECONSTRUCTION_OFFSET')
      if (!Buffer.isBuffer(data) || !data.length || data.length > 4 * 1024 ** 2 || offset + data.length > entry.size)
        throw Error('RECONSTRUCTION_CHUNK_SIZE')
      const chunk = Buffer.from(data)
      const head = Buffer.concat([part.head, chunk.subarray(0, 12 - part.head.length)])
      if ((head.length === 12 || offset + chunk.length === entry.size) && !signature(entry.filename, head))
        throw Error('RECONSTRUCTION_SIGNATURE')
      await this.checkDirectory()
      const path = join(this.directory, entry.filename)
      const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      const file = await open(path, flags | (part.owner ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size !== offset || (part.owner && !same(part.owner, info)))
          throw Error('RECONSTRUCTION_FILE_CHANGED')
        part.owner = info
        let at = 0
        while (at < chunk.length) {
          if (this.state !== 'open') throw Error('RECONSTRUCTION_UPLOAD_CLOSED')
          const { bytesWritten } = await file.write(chunk, at, chunk.length - at, offset + at)
          if (!bytesWritten) throw Error('RECONSTRUCTION_WRITE')
          at += bytesWritten
        }
      } finally { await file.close() }
      if (this.state !== 'open') throw Error('RECONSTRUCTION_UPLOAD_CLOSED')
      part.head = head
      return part.offset += chunk.length
    })
  }

  async finish(): Promise<void> {
    return this.exclusive(async () => {
      await this.checkDirectory()
      if ((await readdir(this.directory)).length !== this.parts.length) throw Error('RECONSTRUCTION_INCOMPLETE')
      for (const entry of this.manifest) {
        const part = this.parts[entry.index]!
        if (!part.owner || part.offset !== entry.size) throw Error('RECONSTRUCTION_INCOMPLETE')
        const info = await lstat(join(this.directory, entry.filename))
        if (!info.isFile() || info.nlink !== 1 || info.size !== entry.size || !same(part.owner, info))
          throw Error('RECONSTRUCTION_FILE_CHANGED')
      }
      if (this.state !== 'open') throw Error('RECONSTRUCTION_UPLOAD_CLOSED')
      this.state = 'finished'
    })
  }

  async cancel(): Promise<void> {
    this.state = 'cancelled'
    return this.cleanup ??= this.removeInputs()
  }

  private async removeInputs() {
    await this.pending?.catch(() => {})
    await this.checkDirectory()
    for (const entry of this.manifest) {
      const { owner } = this.parts[entry.index]!
      if (!owner) continue
      const path = join(this.directory, entry.filename)
      const info = await lstat(path)
      if (!info.isFile() || !same(owner, info)) throw Error('RECONSTRUCTION_FILE_CHANGED')
      await unlink(path)
    }
    await rmdir(this.directory)
  }
}
