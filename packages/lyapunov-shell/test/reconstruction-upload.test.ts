import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReconstructionUpload } from '../src/reconstruction-upload.ts'

const roots: string[] = []
async function root() {
  const path = await mkdtemp(join(tmpdir(), 'reconstruction-test-'))
  roots.push(path)
  return path
}
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }) })
const mp4 = Buffer.from('000000146674797069736f6d', 'hex')
const movie = [{name:'video.MP4',size:mp4.length}]
const create = ReconstructionUpload.create

test('分片签名跨包、自然排序和同名映射，完成后拒绝写入，仅清理输入', async () => {
  const task = await root()
  const jpg = Buffer.from('ffd8ffe0', 'hex')
  const files = [10,2,1,1,3,4,5,6].map(n => ({name:'帧'+n+'.JPEG',size:jpg.length}))
  const upload = await create(task,files)
  expect(upload.manifest.map(e => e.filename)).toEqual([8,3,1,2,4,5,6,7].map(n=>'00000'+n+'.jpg'))
  await writeFile(join(task,'other'),'keep')
  for (const {index,filename} of upload.manifest) {
    const data = Buffer.concat([jpg.subarray(0,3),Buffer.from([index])])
    expect(await upload.append(index,0,data.subarray(0,1))).toBe(1)
    expect(await upload.append(index,1,data.subarray(1))).toBe(4)
    expect(await readFile(join(upload.directory,filename))).toEqual(data)
  }
  await upload.finish()
  await expect(upload.append(0,4,jpg)).rejects.toThrow('CLOSED')
  await Promise.all([upload.cancel(),upload.cancel()])
  expect(await readdir(task)).toEqual(['other'])
})

test('拒绝非法清单、路径、批量和格式，未创建输入', async () => {
  const task = await root()
  for (const files of [null,[],Array(4097).fill(movie[0]),Array(8).fill(movie[0]),Array(7).fill({name:'x.png',size:8}),
    ...['../x.mp4','a\\x.mp4','a:x.mp4','a\0.mp4','x.jpg','x.exe'].map(name=>[{name,size:20}]),
    ...[0,-1,1.2,NaN,2**32+1].map(size=>[{name:'x.mp4',size}]),
    Array(8).fill({name:'x.png',size:2**29+1})]) {
    await expect(create(task,files)).rejects.toThrow('RECONSTRUCTION')
  }
  expect(await readdir(task)).toEqual([])
})

test('乱序、空包、超量、重放、并发及签名不符不能改变偏移', async () => {
  const upload = await create(await root(),movie)
  await expect(upload.append(-1,0,mp4)).rejects.toThrow('INDEX')
  await expect(upload.append(0,1,mp4)).rejects.toThrow('OFFSET')
  await expect(upload.append(0,0,Buffer.alloc(0))).rejects.toThrow('CHUNK_SIZE')
  await expect(upload.append(0,0,Buffer.alloc(13))).rejects.toThrow('CHUNK_SIZE')
  await expect(upload.append(0,0,Buffer.alloc(12))).rejects.toThrow('SIGNATURE')
  const first = upload.append(0,0,mp4.subarray(0,6))
  await expect(upload.append(0,0,mp4)).rejects.toThrow('BUSY')
  expect(await first).toBe(6)
  await expect(upload.finish()).rejects.toThrow('INCOMPLETE')
  await expect(upload.append(0,0,mp4)).rejects.toThrow('OFFSET')
  await upload.append(0,6,mp4.subarray(6))
  await truncate(join(upload.directory,'000001.mp4'),9)
  await expect(upload.finish()).rejects.toThrow('FILE_CHANGED')
})

test('4 GiB 清单边界与 4 MiB 包边界、并发取消和取消后写入', async () => {
  const task = await root()
  const upload = await create(task,[{name:'movie.mp4',size:2**32}])
  await expect(upload.append(0,0,Buffer.alloc(2**22+1))).rejects.toThrow('CHUNK_SIZE')
  const packet = Buffer.alloc(2**22)
  mp4.copy(packet)
  expect(await upload.append(0,0,packet)).toBe(packet.length)
  const writing = upload.append(0,packet.length,packet)
  const cancelling = upload.cancel()
  await expect(writing).rejects.toThrow('CLOSED')
  await cancelling
  await expect(upload.append(0,0,mp4)).rejects.toThrow('CLOSED')
  expect(await readdir(task)).toEqual([])
})

test('拒绝任务根、输入目录、目标文件软链接，取消不递归删除替换目标', async () => {
  const task = await root(), other = await root()
  await symlink(other,join(task,'alias'),'dir')
  await expect(create(join(task,'alias'),movie)).rejects.toThrow('ROOT')
  const upload = await create(task,movie)
  await expect(create(task,movie)).rejects.toThrow()
  const out = join(other,'keep')
  await writeFile(out,'unchanged')
  await symlink(out,join(upload.directory,'000001.mp4'))
  await expect(upload.append(0,0,mp4)).rejects.toThrow()
  await rename(upload.directory,join(task,'moved'))
  await symlink(other,upload.directory,'dir')
  await expect(upload.append(0,0,mp4)).rejects.toThrow('INPUT_CHANGED')
  await expect(upload.cancel()).rejects.toThrow('INPUT_CHANGED')
  expect(await readFile(out,'utf8')).toBe('unchanged')
  expect(await readdir(other)).toEqual(['keep'])
})

test('单个容器及混合图像按静态签名接收，附加文件不可混入', async () => {
  for (const [ext,hex] of Object.entries({mov:'000000086d6f6f76',mp4:mp4.toString('hex'),webm:'1a45dfa3',mkv:'1a45dfa3'})) {
    const data = Buffer.from(hex,'hex')
    const upload = await create(await root(),[{name:'clip.'+ext,size:data.length}])
    await upload.append(0,0,data)
    await upload.finish()
    expect(await readFile(join(upload.directory,'000001.'+ext))).toEqual(data)
  }
  const png = Buffer.from('89504e470d0a1a0a','hex'), webp = Buffer.from('RIFF1234WEBP')
  const inputs = Array.from({length:8},(_,i)=>i%2?png:webp)
  const upload = await create(await root(),inputs.map((data,i)=>({name:i+(i%2?'.png':'.webp'),size:data.length})))
  for (const [index,data] of inputs.entries()) await upload.append(index,0,data)
  await writeFile(join(upload.directory,'unowned'),'keep')
  await expect(upload.finish()).rejects.toThrow('INCOMPLETE')
  await expect(upload.cancel()).rejects.toThrow()
  expect(await readdir(upload.directory)).toEqual(['unowned'])
})
